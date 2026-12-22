"""Question-set revisions on a live session: hot add/remove, deltas, re-latch (protocol §2.1)."""

import asyncio
import functools
import json

import pytest
import sense._session as sess_mod
from sense import PointAnswer, ProtocolError, Question, QuestionKind, Session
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


# -- video questions: per-frame visual waves (protocol §6.5) ---------------------

SCREEN = Question("screen", QuestionKind.NOUL, instructions="Is the dialog shown?", modality="video")


def decisions(names: list[str], p: float, visual: bool) -> list[str]:
    """Decision lines (no boundary) answering ``names`` with P(true) ``p``."""
    extra = {"wave": "visual"} if visual else {}
    return [
        json.dumps({"event": "sense.decision", "id": n, "t_ms": 0, "choice": p > 0.5,
                    "probabilities": {"true": p, "false": 1 - p}, "confidence": 0.9, **extra})
        for n in names
    ]


def test_envelope_marks_only_the_video_question():
    assert SCREEN.to_envelope()["modality"] == "video"
    assert "modality" not in noul("said").to_envelope()
    with pytest.raises(ValueError):
        Question("x", QuestionKind.NOUL, instructions="x?", modality="audio")


def test_a_visual_wave_is_delivered_on_its_own_line_and_audio_waves_answer_the_rest():
    asm = WaveAssembler([noul("said"), SCREEN])
    assert asm.feed_line(decisions(["said"], 0.1, False)[0]) is None
    wave = asm.feed_line(decisions(["screen"], 0.9, True)[0])
    assert wave is not None and sorted(wave.results) == ["screen"]
    wave = asm.feed_line(decisions(["said"], 0.1, False)[0])
    assert wave is not None and sorted(wave.results) == ["said"]


def test_a_when_on_a_video_question_fires_once_across_the_audio_waves_between_frames():
    from sense._core import Context

    asm = WaveAssembler([noul("said"), SCREEN])
    ctx = Context()
    fired: list[int] = []
    ctx.when(SCREEN.p >= 0.5, lambda _c: fired.append(1))
    lines = decisions(["screen"], 0.9, True) + decisions(["said"], 0.1, False) * 4 + decisions(["screen"], 0.9, True)
    for line in lines:
        wave = asm.feed_line(line)
        if wave is not None:
            ctx._ingest(wave)
    assert fired == [1]


def test_a_server_that_does_not_split_answers_every_question_on_one_wave():
    asm = WaveAssembler([noul("said"), SCREEN])
    assert asm.feed_line(decisions(["said"], 0.9, False)[0]) is None
    assert asm.feed_line(decisions(["screen"], 0.9, False)[0]) is None
    wave = asm.feed_line(decisions(["said"], 0.1, False)[0])
    assert wave is not None and sorted(wave.results) == ["said", "screen"]


# -- point questions: point waves (protocol §6.6) --------------------------------


def test_each_point_answer_is_delivered_at_once_and_audio_waves_answer_the_rest():
    where = Question("where", QuestionKind.POINT, instructions="Click Save")
    assert where.to_envelope() == {"type": "point", "instructions": "Click Save"}
    asm = WaveAssembler([noul("said"), where])
    answer = {"event": "sense.decision", "id": "where", "t_ms": 0, "wave": "point", "choice": None, "probabilities": {},
              "confidence": 0.8, "point": [0.25, 0.5], "bbox": [0.2, 0.4, 0.3, 0.6], "visible": 0.9,
              "instructions": "Click Save", "media_ref": "ab12"}
    said = decisions(["said"], 0.9, False)[0]
    assert asm.feed_line(said) is None
    wave = asm.feed_event(answer)
    assert wave is not None and sorted(wave.results) == ["where"]
    assert wave.results["where"].point == PointAnswer(0.25, 0.5, (0.2, 0.4, 0.3, 0.6), 0.9, "Click Save", "ab12")
    wave = asm.feed_event({**answer, "instructions": "Click Cancel", "visible": None})
    assert wave is not None
    point = wave.results["where"].point
    assert (point.target, point.visible) == ("Click Cancel", None)
    wave = asm.feed_line(said)
    assert wave is not None and sorted(wave.results) == ["said"]
    with pytest.raises(ProtocolError):  # a failed point question is an error, never a point
        asm.feed_event({**answer, "confidence": None, "skipped": True})


def test_point_at_sends_one_control_line_into_the_running_turn():
    async def go() -> None:
        s = Session(api_key="k")
        assert s.point_at("Click Cancel") is False
        wire = QueueWire()
        s._wire, s._loop, s._live_text, s._turn_open = wire, asyncio.get_running_loop(), True, True
        assert s.point_at(" Click\n Cancel ") is True
        await asyncio.wait_for(wire.got_send.wait(), 1)
        assert wire.sent[0]["item"]["content"] == [{"type": "input_text", "text": "[point] Click Cancel"}]

    asyncio.run(go())


def test_the_models_own_settings_ride_session_update_only_when_given():
    from sense import Sense

    sense = Sense(api_key="k", params={"visual_frames": 1})
    assert sense._s()._session_update()["session"]["params"] == {"visual_frames": 1}
    assert "params" not in Session(api_key="k")._session_update()["session"]
