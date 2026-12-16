"""The plan-line interpreter: feeds rev 9 lines to a :class:`~sense.Machine`
and runs their actions through an :class:`Executor` (a browser, a dry run, or
nothing)."""

from __future__ import annotations

import asyncio
import contextlib
import logging
import re
import time
from collections.abc import AsyncIterator, Awaitable, Callable
from dataclasses import dataclass, field
from typing import Any

from ._core import Question, QuestionKind, Wave
from ._lines import fill_slots, format_line, format_when, name_pattern, parse_line
from ._machine import (
    MISS_MS,
    POLL_MS,
    ActionContext,
    CheckGuard,
    Machine,
    MachineOptions,
    Outcome,
    after,
    heard,
    seen,
)

__all__ = [
    "CONFIRM_GATE",
    "ActResult",
    "Executor",
    "Interpreter",
    "InterpreterOptions",
    "dry_run_executor",
    "noop_executor",
    "question_name",
]

log = logging.getLogger("sense")

Line = dict[str, Any]

#: A click on a control named like this needs a ``confirm`` yes first.
CONFIRM_GATE = re.compile(r"send|delete|pay|buy|post|submit", re.IGNORECASE)
_LOOK_TIMEOUT_S = 10.0
#: The lines an executor runs (``say`` is reported, not run).
_EXEC_OPS = frozenset({"c", "f", "t", "k", "go", "s", "drag", "dx", "say", "w"})


@dataclass(frozen=True)
class ActResult:
    ok: bool
    error: str | None = None
    #: What the action read back (``w``: the page digest).
    answer: str | None = None
    #: The action changed the page: guards held back since before it count again.
    page_changed: bool = False


class Executor:
    """Where actions happen. The base class acts on nothing and its page
    guards never hold (the ``noop`` executor); subclasses override what they
    can do. Cancelling :meth:`act` (an ``any!`` transition) aborts the action."""

    #: A dry run: in each state, the first page guard that leaves it holds.
    dry_run = False

    async def act(self, line: Line, *, confirmed: bool, match: Any) -> ActResult:
        """Run a screen action, ``w`` (read the page) or ``say``."""
        return ActResult(True)

    async def url(self) -> str | None:
        """The page's URL, for ``url`` guards; None: they never hold."""
        return None

    async def find(self, role: str, name: str | re.Pattern[str], value: str | None = None) -> Any:
        """Truthy when a control with this role and name (and value) is on the
        page; the value reaches the action as ``match``."""
        return False

    def frames(self, fps: float) -> AsyncIterator[bytes] | None:
        """JPEG frames of the screen, for Sense screen guards; None: no screen."""
        return None

    def on_page_change(self, cb: Callable[[], None]) -> None:
        """Calls ``cb`` when the page navigates."""

    async def close(self) -> None:
        pass


class _DryRun(Executor):
    dry_run = True


def noop_executor() -> Executor:
    """Acts on nothing, and page guards never hold: watch Sense guards alone, or test a plan's wiring."""
    return Executor()


def dry_run_executor() -> Executor:
    """A dry run: acts on nothing, and in each state the first page guard that
    leaves it holds, so the run walks the plan's path."""
    return _DryRun()


@dataclass
class InterpreterOptions:
    executor: Executor = field(default_factory=Executor)
    #: Sense guards, ``said`` guards and ``look`` need a session; without one they never hold.
    session: Any = None
    #: ``ask``: a ``confirm`` line asks ``ask``; ``always`` says yes; ``never`` says no.
    confirm: str = "ask"
    #: Answers a ``confirm`` line in ``ask`` mode (a TTY prompt). Without it, the answer is no.
    ask: Callable[[str], Awaitable[bool]] | None = None
    #: ``$name`` values for transition programs.
    slots: dict[str, str] = field(default_factory=dict)
    miss_ms: float = MISS_MS
    poll_ms: float = POLL_MS
    #: Frames per second sent to Sense while a screen guard is armed.
    fps: float = 2
    on_event: Callable[[dict[str, Any]], None] | None = None


def _act_event(line: str, res: ActResult, ms: int) -> dict[str, Any]:
    event: dict[str, Any] = {"type": "act", "line": line, "ok": res.ok}
    if res.error:
        event["error"] = res.error
    if res.answer:
        event["answer"] = res.answer
    event["ms"] = ms
    return event


class Interpreter:
    """Runs plan lines as they arrive: actions queue in order, ``in`` lines arm
    transitions, ``done`` (or :meth:`end`) says the plan is written. While the
    input is open, a miss clears the plan and waits for new lines. Needs a
    running event loop."""

    def __init__(self, options: InterpreterOptions) -> None:
        self.options = options
        #: The canonical text of every action that ran, in order (a recording).
        self.ran: list[str] = []
        #: The ``? <ask>`` line's question, when the plan had one.
        self.ask: str | None = None
        self._first_exit: dict[str, object] = {}
        self._open = True
        self._confirmed = False
        self._frames: Any = None
        self.machine = Machine(
            options.session,
            MachineOptions(
                miss_ms=options.miss_ms, poll_ms=options.poll_ms, on_miss=self._on_miss, on_event=self._emit
            ),
        )
        options.executor.on_page_change(self.machine.changed)
        self.machine.settled().add_done_callback(lambda _f: self._detach_frames())

    def feed(self, src: str) -> None:
        """One plan line. A line that does not parse is reported and skipped, never run."""
        text = src.strip()
        if not text or text.startswith("#"):
            return
        line = parse_line(text)
        if isinstance(line, str):
            self._emit({"type": "skip", "line": text, "error": line})
            return
        self.machine.touch()
        self._apply(line, text)

    def touch(self) -> None:
        """The plan's writer is still writing: the miss clock restarts."""
        self.machine.touch()

    def end(self) -> None:
        """The input ended: the plan is written."""
        self._open = False
        self.machine.finish()

    def settled(self) -> asyncio.Future[Outcome]:
        return self.machine.settled()

    def _on_miss(self, _miss: dict[str, Any]) -> None:
        if self._open:
            self.machine.clear()
        else:
            self.machine.stop(None, "missed")

    def _apply(self, line: Line, text: str) -> None:
        op = line["op"]
        if op == "in":
            self._transition(line)
        elif op == "at":
            self.machine.at(line["state"])
        elif op == "off":
            self._off(line, text)
        elif op == "done":
            self.machine.finish()
        elif op == "ask":
            self.ask = line["question"]
        else:
            self.machine.action(lambda ctx: self._run(line, ctx), line.get("enter"))

    def _off(self, line: Line, text: str) -> None:
        if "state" in line:
            self.machine.remove(line["state"])
            self._first_exit.pop(line["state"], None)
        else:
            self._emit({"type": "skip", "line": text, "error": "modules are not loaded here"})

    def _transition(self, line: Line) -> None:
        frm = line["from"] if line["from"] is not None else ("any!" if line.get("interrupt") else "any")
        to = line["to"] if isinstance(line["to"], str) else line["to"]["state"]
        program = line["program"]
        when = line.get("when")
        guard = self._guard(when, line["from"], to) if when else None
        act = (lambda ctx: self._program(program, ctx)) if program else None
        self.machine.transition(frm, when=guard, do=act, to=to)

    def _guard(self, when: dict[str, Any], frm: str | None, to: str) -> Any:
        """A line's guard as a machine guard."""
        kind = when["kind"]
        label = format_when(when)
        if kind in ("url", "has"):
            return self._page_guard(when, frm, to)
        if kind == "sense":
            return seen(self._question(when["question"]).eq(True), label=label)
        if kind == "said":
            return heard(self._question(when["question"]).eq(True), label=label)
        return after(when["seconds"])

    def _page_guard(self, when: dict[str, Any], frm: str | None, to: str) -> CheckGuard:
        label = format_when(when)
        ex = self.options.executor
        if ex.dry_run:
            return self._dry_guard(frm, to, label)
        if when["kind"] == "url":

            async def url_holds() -> bool:
                url = await ex.url()
                return url is not None and when["text"] in url

            return CheckGuard(url_holds, label=label)
        return CheckGuard(lambda: ex.find(when["role"], name_pattern(when["name"]), when.get("value")), label=label)

    def _dry_guard(self, frm: str | None, to: str, label: str) -> CheckGuard:
        """A dry run walks the plan: in each state, the first page guard that leaves it holds."""
        token = object()
        if frm is not None and to != frm and frm not in self._first_exit:
            self._first_exit[frm] = token
        return CheckGuard(
            lambda: frm is not None and self.machine.state == frm and self._first_exit.get(frm) is token,
            label=label,
        )

    def _question(self, text: str) -> Question:
        """A machine-owned yes/no question; its frames start flowing when the first one is armed."""
        self._start_frames()
        return self.machine.noul(question_name(text), instructions=text)

    def _start_frames(self) -> None:
        session = self.options.session
        if self._frames is not None or session is None:
            return
        frames = self.options.executor.frames(self.options.fps)
        if frames is None:
            return
        self._frames = session.attach(video=frames)

    def _detach_frames(self) -> None:
        if self._frames is not None:
            self._frames.detach()

    async def _program(self, program: list[str], ctx: ActionContext) -> None:
        """A transition's program: each line in order, ``$slots`` filled."""
        for src in program:
            line = parse_line(fill_slots(src, self.options.slots))
            if isinstance(line, str):
                raise ValueError(f"{src}: {line}")
            await self._run(line, ctx)

    async def _run(self, line: Line, ctx: ActionContext) -> None:
        """One line of a program or a bare action. A failed action raises (the run ends ``failed``)."""
        op = line["op"]
        if op in _EXEC_OPS:
            await self._act(line, ctx)
        elif op == "confirm":
            await self._confirm(line["question"])
        elif op == "look":
            await self._look(line)
        elif op == "esc":
            self.machine.stop(line["reason"], "escalated")
        else:
            raise ValueError(f"{format_line(line)} cannot run as an action")

    async def _act(self, line: Line, ctx: ActionContext) -> None:
        text = format_line(line)
        if line["op"] == "say":
            self._emit({"type": "say", "text": line["text"]})
            return
        t0 = time.monotonic()
        res = await self._execute(line, ctx)
        self._emit(_act_event(text, res, round((time.monotonic() - t0) * 1000)))
        if not res.ok:
            raise RuntimeError(f"{text}: {res.error or 'failed'}")
        self.ran.append(text)
        if res.page_changed:
            self.machine.changed()

    async def _execute(self, line: Line, ctx: ActionContext) -> ActResult:
        """The executor runs the line, behind the confirm gate: a click on a
        send/delete/pay… control needs a ``confirm`` yes first."""
        target = line.get("target") or {}
        gated = line["op"] == "c" and "role" in target and CONFIRM_GATE.search(target["name"]) is not None
        confirmed = self.options.confirm == "always" or self._confirmed
        if gated:
            self._confirmed = False
            if not confirmed:
                return ActResult(False, "needs a confirm yes first")
        return await self.options.executor.act(line, confirmed=confirmed, match=ctx.match)

    async def _confirm(self, question: str) -> None:
        mode = self.options.confirm
        yes = mode == "always" or (mode == "ask" and self.options.ask is not None and await self.options.ask(question))
        if not yes:
            self.machine.stop(f"not confirmed: {question}")
            return
        self._confirmed = True

    async def _look(self, line: Line) -> None:
        """``look``: one Sense answer about the screen, reported as an event."""
        session = self.options.session
        if session is None:
            raise RuntimeError("look needs a Sense session")
        self._start_frames()
        name = question_name(line["question"])
        answer: asyncio.Future[Any] = asyncio.get_running_loop().create_future()

        def on_wave(c: Any) -> None:
            wave: Wave | None = c.latest()
            if wave is None or name not in wave.results or answer.done():
                return
            r = wave.result(name)
            answer.set_result(r.value is True if r.kind == QuestionKind.NOUL else r.top)

        sub = session.context.on_wave(on_wave)
        latch = session.add_questions([_look_question(name, line)])

        def refused(f: asyncio.Future) -> None:
            if f.cancelled() or f.exception() is not None:
                _settle(answer, None)

        latch.add_done_callback(refused)
        try:
            result = await asyncio.wait_for(answer, _LOOK_TIMEOUT_S)
        except asyncio.TimeoutError:
            result = None
        finally:
            sub.cancel()
            session.remove_questions([name])
        self._emit({"type": "look", "question": line["question"], "answer": result})

    def _emit(self, e: dict[str, Any]) -> None:
        if self.options.on_event is None:
            return
        try:
            self.options.on_event(e)
        except Exception:
            log.exception("[sense] interpreter on_event failed")


def _settle(fut: asyncio.Future, value: Any) -> None:
    with contextlib.suppress(asyncio.InvalidStateError):
        fut.set_result(value)


def question_name(text: str) -> str:
    """A stable question name for a guard's text: a slug, and a hash so two
    long questions never share one (the same name the TypeScript SDK gives)."""
    h = 0x811C9DC5
    for ch in text:
        h = ((h ^ ord(ch)) * 0x01000193) & 0xFFFFFFFF
    slug = re.sub(r"[^a-z0-9]+", "_", text.lower()).strip("_")[:40]
    return f"q_{slug}_{h:08x}"[:-2]


def _look_question(name: str, look: Line) -> Question:
    """A ``look`` line's question: yes/no, one of its options, or a point on its ordered options."""
    options = look.get("options") or []
    kind = look["kind"]
    criteria: Any = None
    if kind == "choice":
        criteria = {o: o for o in options}
    elif kind == "score":
        criteria = list(options)
    return Question(name, QuestionKind(kind), instructions=look["question"], criteria=criteria)
