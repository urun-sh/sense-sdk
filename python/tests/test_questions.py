"""Question-set revisions on a live session: hot add/remove, deltas, re-latch (protocol §2.1)."""

import asyncio
import functools
import json

import pytest
import sense._session as sess_mod
from sense import ProtocolError, Question, QuestionKind, Session
from sense._core import WaveAssembler
from sense._transport import Wire


class QueueWire(Wire):
    """Records what the session sends; the test plays server events into it."""

    def __init__(self) -> None:
        super().__init__()
        self.kind = "ws"
        self.sent: list[dict] = []
        self.got_send = asyncio.Event()
        self._inbox: asyncio.Queue[str | None] = asyncio.Queue()

    async def send(self, payload: dict) -> None:
        self.sent.append(payload)
        self.got_send.set()

    async def receive(self) -> str | None:
        return await self._inbox.get()

    async def close(self) -> None:
        self.closed = True

    def emit(self, event: dict) -> None:
        self._inbox.put_nowait(json.dumps(event))

    def types(self) -> list[str]:
        return [m["type"] for m in self.sent]


def noul(name: str) -> Question:
    return Question(name, QuestionKind.NOUL, instructions=f"{name}?")


def in_loop(fn):
    """Run an async test on a fresh event loop (fixtures pass through)."""

    @functools.wraps(fn)
    def run(*args, **kwargs):
        asyncio.run(fn(*args, **kwargs))

    return run


async def ticks(n: int = 6) -> None:
    for _ in range(n):
        await asyncio.sleep(0)


class Live:
    """A session on a fake wire, its waves collected as sorted question-name lists."""

    def __init__(self, names: list[str], capabilities: list[str] | None = None) -> None:
        self.s = Session(api_key="k")
        self.s.set_questions([noul(n) for n in names])
        self.w = QueueWire()
        self.waves: list[list[str]] = []
        self.capabilities = capabilities
        self._pump: asyncio.Task | None = None

    async def __aenter__(self) -> "Live":
        s = self.s
        s._loop = asyncio.get_running_loop()
        s._wire = self.w
        s._line_buf = ""
        s._qrev.reset(s.questions)
        asm = WaveAssembler(s._qrev)

        async def pump() -> None:
            async for wave in s._run_wire_loop(asm, self.w):
                self.waves.append(sorted(wave.results))

        self._pump = asyncio.get_running_loop().create_task(pump())
        if self.capabilities is not None:
            self.w.emit({"type": "session.created", "session": {"capabilities": self.capabilities}})
        await ticks()
        self.w.sent.clear()
        return self

    async def __aexit__(self, *exc: object) -> None:
        assert self._pump is not None
        self._pump.cancel()
        await self.s.close()

    def wave(self, names: list[str], rev: int | None = None) -> None:
        """One wave answering ``names`` (all true), closed by a ``sense.wave`` boundary carrying ``rev``."""
        lines = [
            json.dumps({"event": "sense.decision", "id": n, "t_ms": 0, "choice": True,
                        "probabilities": {"true": 0.9, "false": 0.1}, "confidence": 0.9})
            for n in names
        ]
        lines.append(json.dumps({"event": "sense.wave", **({} if rev is None else {"rev": rev})}))
        self.w.emit({"type": "response.output_text.delta", "delta": "\n".join(lines) + "\n"})


@in_loop
async def test_old_set_wave_after_add_is_delivered_and_the_add_latches_on_the_new_set():
    async with Live(["a"]) as live:
        latch = live.s.add_question(noul("b"))
        await ticks()
        assert live.w.types() == ["response.cancel", "session.update"]
        live.wave(["a"])
        await ticks()
        assert live.waves == [["a"]]
        assert live.s.stats.protocol_errors == 0
        assert not latch.done()
        live.wave(["a", "b"])
        await ticks()
        assert live.waves == [["a"], ["a", "b"]]
        assert latch.result().rev > 0
        assert [q.name for q in live.s.answered] == ["a", "b"]
        # The old set can no longer arrive once the new one answered.
        live.wave(["a"])
        await ticks()
        assert live.s.stats.protocol_errors == 1


@in_loop
async def test_a_wave_missing_an_answer_of_every_pending_revision_is_a_protocol_error():
    async with Live(["a", "b"]) as live:
        live.wave(["a"])
        await ticks()
        assert live.waves == []
        assert live.s.stats.protocol_errors == 1


@in_loop
async def test_with_deltas_adds_and_removes_in_one_tick_go_out_as_one_update_with_no_cancel():
    async with Live(["a", "b"], ["questions.delta"]) as live:
        live.s.add_question(noul("c"))
        live.s.remove_questions(["a"])
        await ticks()
        assert live.w.types() == ["session.questions.update"]
        update = live.w.sent[0]
        assert update["add"] == {"c": {"type": "noul", "instructions": "c?"}}
        assert update["remove"] == ["a"]
        assert [q.name for q in live.s.questions] == ["b", "c"]
        # A tagged wave decodes against the revision it names, even while a newer one is out.
        live.wave(["a", "b"], update["rev"] - 1)
        live.wave(["b", "c"], update["rev"])
        await ticks()
        assert live.waves == [["a", "b"], ["b", "c"]]


@in_loop
async def test_without_deltas_a_removal_waits_for_the_next_add_or_the_delay():
    async with Live(["a", "b"]) as live:
        live.s.remove_questions(["b"])
        await ticks()
        assert live.w.types() == []
        assert live.s._remove_timer is not None
        assert live.s._remove_timer.when() - asyncio.get_running_loop().time() == pytest.approx(
            sess_mod.REMOVE_DELAY_S, abs=0.5
        )
        live.s.remove_questions(["a"])
        live.s.add_question(noul("c"))
        await ticks()
        # One re-latch carries both removals and the add.
        assert live.w.types() == ["response.cancel", "session.update"]
        assert [q.name for q in live.s.questions] == ["c"]
        assert live.s._remove_timer is None


@in_loop
async def test_a_lone_removal_goes_out_when_the_delay_ends(monkeypatch):
    monkeypatch.setattr(sess_mod, "REMOVE_DELAY_S", 0.01)
    async with Live(["a", "b"]) as live:
        live.s.remove_questions(["b"])
        await asyncio.wait_for(live.w.got_send.wait(), 5)
        await ticks()
        assert live.w.types() == ["response.cancel", "session.update"]
        assert [q.name for q in live.s.questions] == ["a"]


@in_loop
async def test_question_invalid_rolls_the_set_back_and_fails_the_latch():
    async with Live(["a"], ["questions.delta"]) as live:
        latch = live.s.add_question(noul("bad"))
        await ticks()
        rev = live.w.sent[0]["rev"]
        live.w.emit({"type": "error", "error": {"code": "question_invalid", "message": "bad criteria", "rev": rev}})
        with pytest.raises(ProtocolError, match="question_invalid"):
            await asyncio.wait_for(latch, 5)
        assert [q.name for q in live.s.questions] == ["a"]


@in_loop
async def test_an_unchanged_re_add_sends_nothing_and_settles_on_the_next_wave():
    async with Live(["a"], ["questions.delta"]) as live:
        latch = live.s.add_question(noul("a"))
        await ticks()
        assert live.w.types() == []
        live.wave(["a"])
        assert (await asyncio.wait_for(latch, 5)).rev == live.s._qrev.rev


@in_loop
async def test_session_update_carries_the_revision_once_the_server_takes_deltas():
    async with Live(["a"], ["questions.delta"]) as live:
        live.s.set_questions([noul("b")])
        await ticks()
        update = live.w.sent[-1]
        assert update["type"] == "session.update"
        assert update["rev"] == live.s._qrev.rev
