"""A state machine whose guards are Sense questions, the caller's words, and app checks (a DOM read).

The machine is always in one named state. A transition is from-state + guard + actions + to-state, and it
fires only while the machine is in its from-state (or from ``any``/``any!``, which are armed in every
state). The deterministic rules live in :class:`MachineCore` (no timers, no I/O: replayable from fixtures);
the :class:`Machine` drives it from a session's waves, a poll of ``check`` guards, and the actions it runs.

Events are plain dicts with the same fields as the TypeScript SDK's (``leadMs``, ``sinceMs``): one JSON
shape for both SDKs and the ``sense`` CLI's output.
"""

from __future__ import annotations

import asyncio
import inspect
import json
import logging
import time
from collections.abc import Callable, Iterable
from dataclasses import dataclass, field
from typing import Any, Literal, Protocol

from ._core import Predicate, Question, QuestionKind, Wave, _Accessor, _as_predicate

__all__ = [
    "MISS_MS",
    "POLL_MS",
    "STABLE_WAVES",
    "ActionContext",
    "AfterGuard",
    "CheckGuard",
    "GroupGuard",
    "Machine",
    "MachineCore",
    "MachineOptions",
    "Outcome",
    "SenseGuard",
    "after",
    "all_",
    "any_",
    "check",
    "describe_event",
    "heard",
    "not_",
    "seen",
]

log = logging.getLogger("sense")

#: How long the machine waits with nothing firing before it checks for a jump or reports a miss (ms).
MISS_MS = 4_000
#: How often ``check`` guards are read (ms).
POLL_MS = 100
#: Consecutive true waves a Sense guard needs to hold.
STABLE_WAVES = 2

#: The to-states that are not state names.
_RESERVED = frozenset({"back", "done", "stopped"})

Event = dict[str, Any]

# ── guards ────────────────────────────────────────────────────────────────────────────────────────────


@dataclass(frozen=True)
class CheckGuard:
    """A guard read by polling an app function (sync or async): true/false,
    or a value (truthy holds, passed on as ``ctx.match``)."""

    fn: Callable[[], Any]
    #: Poll period, ms (default: the machine's ``poll_ms``).
    every: float | None = None
    #: Consecutive true reads it needs (default 1).
    stable: int | None = None
    #: A short label for logs and miss reports (``url "x"``, ``has link "y"``).
    label: str | None = None


@dataclass(frozen=True)
class SenseGuard:
    """A Sense predicate: about the screen (``via="sense"``) or the caller's words (``via="said"``)."""

    pred: Predicate
    via: Literal["sense", "said"] = "sense"
    #: Consecutive true waves it needs (default: the machine's ``stable``).
    stable: int | None = None
    label: str | None = None


@dataclass(frozen=True)
class AfterGuard:
    """Holds once the machine has been in the from-state this long."""

    seconds: float


@dataclass(frozen=True)
class GroupGuard:
    """``all_``, ``any_`` (several guards) or ``not_`` (one)."""

    kind: Literal["all", "any", "not"]
    of: tuple[Any, ...]


def check(
    fn: Callable[[], Any], *, every: float | None = None, stable: int | None = None, label: str | None = None
) -> CheckGuard:
    """An app check, polled (a DOM read, a URL test)."""
    return CheckGuard(fn, every, stable, label)


def heard(pred: Any, *, stable: int | None = None, label: str | None = None) -> SenseGuard:
    """A Sense predicate about the caller's words."""
    return SenseGuard(_as_predicate(pred), "said", stable, label)


def seen(pred: Any, *, stable: int | None = None, label: str | None = None) -> SenseGuard:
    """A Sense predicate about the screen, with a stability or a label. A bare
    predicate (or question) is the same with defaults."""
    return SenseGuard(_as_predicate(pred), "sense", stable, label)


def after(seconds: float) -> AfterGuard:
    """Holds ``seconds`` after the machine entered the from-state."""
    if not seconds > 0:
        raise ValueError("after() needs a positive number of seconds")
    return AfterGuard(seconds)


def all_(*of: Any) -> GroupGuard:
    return GroupGuard("all", of)


def any_(*of: Any) -> GroupGuard:
    return GroupGuard("any", of)


def not_(of: Any) -> GroupGuard:
    return GroupGuard("not", (of,))


# ── the deterministic core ────────────────────────────────────────────────────────────────────────────


@dataclass(eq=False)
class Reading:
    """A guard leaf's last reading: unknown until read."""

    value: bool | None = None
    streak: int = 0
    #: A check's truthy value (G3: the action gets what the guard saw).
    match: Any = None


@dataclass(eq=False)
class SenseLeaf:
    """Reads waves: ``test`` returns None while its question is unanswered."""

    via: Literal["sense", "said"]
    test: Callable[[Any], bool | None]
    stable: int
    label: str
    qids: tuple[str, ...] = ()
    r: Reading = field(default_factory=Reading)


@dataclass(eq=False)
class CheckLeaf:
    """Fed by :meth:`MachineCore.read`."""

    stable: int
    label: str
    every: float | None = None
    fn: Callable[[], Any] | None = None
    stale: bool = False
    r: Reading = field(default_factory=Reading)


@dataclass(eq=False)
class AfterLeaf:
    ms: float
    label: str


@dataclass(eq=False)
class CoreGroup:
    """``all``/``any`` over ``of``, or ``not`` of its one node."""

    kind: Literal["all", "any", "not"]
    of: tuple[Any, ...]


CoreLeaf = SenseLeaf | CheckLeaf | AfterLeaf
CoreNode = SenseLeaf | CheckLeaf | AfterLeaf | CoreGroup


@dataclass(frozen=True)
class CoreSpec:
    """A transition to add to the core. ``act`` is opaque: the driver runs it."""

    from_state: str | None
    guard: CoreNode | None
    to: str | None
    label: str
    interrupt: bool = False
    act: Any = None
    acts: bool = False


@dataclass(eq=False)
class CoreTransition:
    spec: CoreSpec
    id: int
    added_at: float
    latched: bool = False
    met_at: float | None = None

    @property
    def from_state(self) -> str | None:
        return self.spec.from_state

    @property
    def guard(self) -> CoreNode | None:
        return self.spec.guard


class CoreHooks(Protocol):
    """The driver's side of the core: run an action, abort one, report a miss."""

    def run(self, run_id: int, act: Any, info: dict[str, Any]) -> None: ...
    def abort(self, run_id: int) -> None: ...
    def miss(self, event: Event) -> None: ...
    def event(self, event: Event) -> None: ...


@dataclass
class _Run:
    id: int
    tr: CoreTransition | None
    enter: str | None


@dataclass
class _EvalCtx:
    """How a guard is read: ``level`` ignores G1 (a miss's one-time check); the ``after`` clock runs only ``in_state``."""

    in_state_ms: float
    level: bool
    in_state: bool


_LEVEL = _EvalCtx(0, True, False)
_RUN_STEP = _EvalCtx(0, False, False)


class MachineCore:
    """The machine's rules, with time passed in (ms): the same inputs give the
    same events in TypeScript and Python (conformance/fixtures/machine.json).
    The driver feeds waves, check readings, action ends and clock steps."""

    def __init__(self, hooks: CoreHooks, *, miss_ms: float, initial: str | None = None, now: float = 0) -> None:
        self.hooks = hooks
        self.miss_ms = miss_ms
        self.state: str | None = None
        self.end: str | None = None
        self.path: list[dict[str, Any]] = []
        self._transitions: list[CoreTransition] = []
        self._order: list[str] = []
        self._entered_at: float = 0
        self._history: str | None = None
        self._detour = False
        self._running: _Run | None = None
        self._queue: list[tuple[Any, str | None]] = []
        self._next_id = 1
        self._last_progress = now
        self._finished = False
        self._snapshot: set[int] = set()
        if initial:
            self._enter(initial, now, False, "start")

    @property
    def all(self) -> list[CoreTransition]:
        """Every transition, in written order."""
        return list(self._transitions)

    @property
    def busy(self) -> bool:
        """Whether an action runs or waits."""
        return self._running is not None or bool(self._queue)

    def leaves(self) -> list[CoreLeaf]:
        """Every leaf of every transition (the driver polls the check leaves)."""
        out: dict[int, CoreLeaf] = {}
        for t in self._transitions:
            for leaf in _leaves(t.guard):
                out.setdefault(id(leaf), leaf)
        return list(out.values())

    def add(self, spec: CoreSpec, now: float) -> CoreTransition:
        if spec.interrupt and spec.from_state is not None:
            raise ValueError("only an any transition can interrupt")
        tr = CoreTransition(spec, self._next_id, now)
        self._next_id += 1
        self._transitions.append(tr)
        self.hooks.event({"type": "armed", "from": _from_name(tr), "guard": spec.label, "at": now})
        # Plan order is the order states are first named: a from-state before its to-state.
        if spec.from_state is not None:
            self._name(spec.from_state)
        if spec.to is not None and spec.to not in _RESERVED:
            self._name(spec.to)
        self._last_progress = now
        # With no `at` and no entering action, the machine starts in the first transition's from-state.
        if spec.from_state is not None and self.state is None and self.end is None and not self._entering():
            self._enter(spec.from_state, now, False, "start")
        return tr

    def _entering(self) -> bool:
        """Whether a queued or running action will enter a state."""
        if self._running is not None and self._running.enter is not None:
            return True
        return any(enter is not None for _act, enter in self._queue)

    def drop(self, tr: CoreTransition) -> None:
        """Drop one transition."""
        self._transitions = [t for t in self._transitions if t is not tr]

    def remove(self, state: str, now: float) -> None:
        """``off "<state>"``: drop the transitions out of ``state``."""
        self._transitions = [t for t in self._transitions if t.from_state != state]
        self._last_progress = now

    def clear(self, now: float) -> None:
        """Drop every transition except ``any``/``any!`` ones (a replan keeps the standing interrupts)."""
        self._transitions = [t for t in self._transitions if t.from_state is None]
        self._order = [self.state] if self.state else []
        self._finished = False
        self._last_progress = now

    def at(self, state: str, now: float) -> None:
        """``at "<state>"``: the screen is in ``state`` now."""
        if self.end:
            return
        self._name(state)
        self._detour = False
        self._enter(state, now, False, "at")
        self._last_progress = now

    def queue_action(self, act: Any, enter: str | None, now: float) -> None:
        """A bare action: runs after the actions before it, in the current state; ``enter`` then moves the machine."""
        if self.end:
            return
        if enter:
            self._name(enter)
        self._queue.append((act, enter))
        self._last_progress = now

    def finish(self, now: float) -> None:
        """``done``: the plan is written."""
        self._finished = True
        self._last_progress = now

    def touch(self, now: float) -> None:
        """Progress the driver saw (the writer is still writing): the miss clock restarts."""
        self._last_progress = now

    def changed(self) -> None:
        """The page changed: G1 holds no guard back any more."""
        for leaf in self.leaves():
            if isinstance(leaf, CheckLeaf):
                leaf.stale = False

    def wave(self, wave: Any) -> None:
        """A wave: every Sense leaf reads it."""
        for leaf in self.leaves():
            if isinstance(leaf, SenseLeaf):
                _update(leaf.r, leaf.test(wave))

    def read(self, leaf: CoreLeaf, value: Any) -> None:
        """A check leaf's reading: true/false, a value (truthy holds), or None (could not read)."""
        if not isinstance(leaf, CheckLeaf):
            return
        v = None if value is None else bool(value)
        _update(leaf.r, v)
        leaf.r.match = value if v else None
        if v is False:
            leaf.stale = False

    def stop(self, end: str, now: float, reason: str | None = None) -> None:
        """End the run now."""
        if self.end:
            return
        if self._running is not None:
            self.hooks.abort(self._running.id)
            self._running = None
        self._queue = []
        self.end = end
        event: Event = {"type": "ended", "end": end, "state": self.state}
        if reason:
            event["reason"] = reason
        event["at"] = now
        self.hooks.event(event)

    def done(self, run_id: int, now: float, error: str | None = None) -> None:
        """An action ended. A failed one ends the run ``failed``."""
        run = self._running
        if run is None or run.id != run_id or self.end:
            return
        self._running = None
        self._last_progress = now
        if error is not None:
            self.stop("failed", now, error)
        elif run.tr is not None:
            self._move(run.tr, now, True)
        elif run.enter:
            self._enter(run.enter, now, True, "action")

    def step(self, now: float) -> None:
        """One evaluation: fire what holds, start the next queued action, end, jump or report a miss."""
        if self.end or self._interrupted(now):
            return
        # While an action runs, guards that come true are marked met (their act time counts from there).
        fire = self._first_ready(now)
        if self._running is not None or self._start_queued():
            return
        if fire is not None:
            self._fire(fire[0], fire[1], now)
        else:
            self._idle(now)

    def _first_ready(self, now: float) -> tuple[CoreTransition, str] | None:
        """The first armed transition that may fire; every armed one that may is marked met."""
        fire = None
        for t in self._armed():
            via = self._ready(t, now)
            if via and fire is None:
                fire = (t, via)
        return fire

    def _idle(self, now: float) -> None:
        """Nothing fired: end at ``done``, or report a miss once nothing fired for ``miss_ms``."""
        if self._finished and not any(t.from_state == self.state for t in self._transitions):
            self.stop("done", now)
        elif not self._detour and self.state is not None and now - self._last_progress >= self.miss_ms:
            self._on_miss(now)

    def _interrupted(self, now: float) -> bool:
        """``any!`` fires at once, aborting the running action and dropping the queued ones."""
        for t in self._transitions:
            via = self._ready(t, now) if t.spec.interrupt else None
            if not via:
                continue
            if self._running is not None:
                self.hooks.abort(self._running.id)
            self._running = None
            self._queue = []
            self._fire(t, via, now)
            return True
        return False

    def _start_queued(self) -> bool:
        if not self._queue:
            return False
        act, enter = self._queue.pop(0)
        self._snap()
        run_id = self._next_id
        self._next_id += 1
        self._running = _Run(run_id, None, enter)
        self.hooks.run(run_id, act, {"from": self.state, "to": enter, "match": None})
        return True

    def _ready(self, t: CoreTransition, now: float) -> str | None:
        """Whether a transition may fire now (its guard holds and was seen false since it last fired): its via, or None."""
        v, via = self._holds(t, now)
        if v == "F":
            t.latched = False
            t.met_at = None
        if v != "T" or t.latched:
            return None
        if t.met_at is None:
            t.met_at = now
            self.hooks.event({"type": "met", "from": _from_name(t), "guard": t.spec.label, "via": via, "at": now})
        return via

    def _armed(self) -> list[CoreTransition]:
        """The armed transitions, in firing order: ``any`` ones first, then the current state's, each as written."""
        anys = [t for t in self._transitions if t.from_state is None and not t.spec.interrupt]
        own = [t for t in self._transitions if t.from_state is not None and t.from_state == self.state]
        return anys + own

    def _holds(self, t: CoreTransition, now: float) -> tuple[str, str]:
        """Whether a transition holds now (latch aside): its guard, or for none, not yet fired since entry."""
        if t.guard is None:
            return "T", "entry"
        return _evaluate(t.guard, _EvalCtx(now - self._entered_at, False, True))

    def _fire(self, t: CoreTransition, via: str, now: float) -> None:
        frm = self.state or ""
        if t.from_state is None and not self._detour:
            self._history = self.state
        t.latched = True
        to = t.spec.to
        dest = frm if to is None else (self._history or frm) if to == "back" else to
        armed_at = max(t.added_at, t.added_at if t.from_state is None else self._entered_at)
        met_at = now if t.met_at is None else t.met_at
        self.hooks.event({
            "type": "fired",
            "from": frm,
            "to": dest,
            "any": t.from_state is None,
            "via": via,
            "guard": t.spec.label,
            "leadMs": max(0, met_at - armed_at),
            "actMs": max(0, now - met_at),
            "at": now,
        })
        t.met_at = None
        self._last_progress = now
        if not t.spec.acts:
            self._move(t, now, False)
            return
        self._snap()
        run_id = self._next_id
        self._next_id += 1
        self._running = _Run(run_id, t, None)
        self.hooks.run(run_id, t.spec.act, {"from": self.state, "to": dest, "match": _match_of(t.guard)})

    def _move(self, t: CoreTransition, now: float, acted: bool) -> None:
        """After a transition's actions (or none): go to its to-state."""
        to = t.spec.to
        if to in ("done", "stopped"):
            self.stop(to, now)
        elif to is None:
            # Stays: a self-loop with no to-state. G1 still holds back what held before the action.
            if acted and self.state:
                self._stale(self.state)
        elif to == "back":
            back = self._history or self.state
            self._detour = False
            self._history = None
            if back:
                self._enter(back, now, acted, "transition")
        else:
            # An `any` transition to a named state starts a detour: `back` returns from it, and it holds the miss clock.
            self._detour = t.from_state is None
            self._enter(to, now, acted, "transition")

    def _enter(self, state: str, now: float, acted: bool, how: str) -> None:
        prev = self.state
        self.state = state
        self._entered_at = now
        self._name(state)
        if prev != state:
            for t in self._transitions:
                if t.from_state == state:
                    t.latched = False
                    t.met_at = None
        if acted:
            self._stale(state)
        self._snapshot.clear()
        if how != "transition" or prev != state:
            self.hooks.event({"type": "entered", "state": state, "from": prev, "at": now})
        via = how if how in ("start", "at", "jump") else "entry"
        self.path.append({"from": prev, "to": state, "via": via, "at": now})

    def _stale(self, state: str) -> None:
        """G1: a DOM leaf of ``state``'s transitions that held before the action counts once seen false or the page changes."""
        for t in self._transitions:
            if t.from_state != state:
                continue
            for leaf in _leaves(t.guard):
                if isinstance(leaf, CheckLeaf) and id(leaf) in self._snapshot:
                    leaf.stale = True

    def _snap(self) -> None:
        """The DOM leaves that hold as an action starts (G1's "digest read before those actions")."""
        self._snapshot = {
            id(leaf)
            for leaf in self.leaves()
            if isinstance(leaf, CheckLeaf) and _leaf_value(leaf, _RUN_STEP) == "T"
        }

    def _jump_target(self) -> CoreTransition | None:
        """The furthest transition, at or after this state in plan order, whose guard holds (as a level)."""
        here = self._order.index(self.state) if self.state in self._order else -1
        best = None
        best_at = -1
        for t in self._transitions:
            if t.from_state is None:
                continue
            at = self._order.index(t.from_state) if t.from_state in self._order else -1
            # Levels: latches and G1 aside; `after` and guardless transitions do not count.
            if at < here or at <= best_at or t.guard is None or _evaluate(t.guard, _LEVEL)[0] != "T":
                continue
            best = t
            best_at = at
        return best

    def _on_miss(self, now: float) -> None:
        """Miss: jump to the furthest state, at or after this one in plan order, with a transition that holds."""
        best = self._jump_target()
        frm = self.state or ""
        if best is not None and best.from_state is not None and best.guard is not None:
            target = best.from_state
            self.hooks.event({"type": "jump", "from": frm, "to": target, "at": now})
            if target != frm:
                self._enter(target, now, False, "jump")
            best.latched = False
            self._fire(best, _via_of(best.guard, True), now)
            return
        pending = [t.spec.label or "(entry)" for t in self._armed()]
        event = {"type": "miss", "state": frm, "pending": pending, "sinceMs": now - self._last_progress, "at": now}
        self._last_progress = now
        self.hooks.event(event)
        self.hooks.miss(event)

    def _name(self, state: str) -> None:
        if state not in self._order:
            self._order.append(state)


def _from_name(t: CoreTransition) -> str:
    if t.from_state is not None:
        return t.from_state
    return "any!" if t.spec.interrupt else "any"


def _update(r: Reading, v: bool | None) -> None:
    if v is None:
        r.value = None
        r.streak = 0
    elif v:
        r.value = True
        r.streak += 1
    else:
        r.value = False
        r.streak = 0


def _leaves(n: CoreNode | None) -> Iterable[CoreLeaf]:
    if n is None:
        return
    if isinstance(n, CoreGroup):
        for x in n.of:
            yield from _leaves(x)
    else:
        yield n


def _leaf_value(leaf: CoreLeaf, e: _EvalCtx) -> str:
    if isinstance(leaf, AfterLeaf):
        return "T" if e.in_state and e.in_state_ms >= leaf.ms else "F"
    if isinstance(leaf, CheckLeaf) and leaf.stale and not e.level:
        return "U"
    r = leaf.r
    if r.value is None:
        return "U"
    if not r.value:
        return "F"
    return "T" if r.streak >= leaf.stable else "U"


def _evaluate(n: CoreNode, e: _EvalCtx) -> tuple[str, str]:
    """Kleene logic over leaves; the via is the first leaf that made it true."""
    if not isinstance(n, CoreGroup):
        return _leaf_value(n, e), _leaf_via(n)
    if n.kind == "all":
        return _all_of(n.of, e)
    if n.kind == "any":
        return _any_of(n.of, e)
    v = _evaluate(n.of[0], e)[0]
    return {"T": "F", "F": "T"}.get(v, "U"), _via_of(n.of[0], False)


def _all_of(of: tuple[CoreNode, ...], e: _EvalCtx) -> tuple[str, str]:
    v = "T"
    via = "entry"
    for x in of:
        rv, rvia = _evaluate(x, e)
        if rv == "F":
            return "F", via
        if rv == "U":
            v = "U"
        elif via == "entry":
            via = rvia
    return v, via


def _any_of(of: tuple[CoreNode, ...], e: _EvalCtx) -> tuple[str, str]:
    v = "F"
    for x in of:
        r = _evaluate(x, e)
        if r[0] == "T":
            return r
        if r[0] == "U":
            v = "U"
    return v, "entry"


def _leaf_via(leaf: CoreLeaf) -> str:
    if isinstance(leaf, CheckLeaf):
        return "dom"
    if isinstance(leaf, AfterLeaf):
        return "after"
    return leaf.via


def _via_of(n: CoreNode, first_true: bool) -> str:
    for leaf in _leaves(n):
        if not first_true or _leaf_value(leaf, _LEVEL) == "T":
            return _leaf_via(leaf)
    return "entry"


def _match_of(n: CoreNode | None) -> Any:
    for leaf in _leaves(n):
        if isinstance(leaf, CheckLeaf) and leaf.r.value:
            return leaf.r.match
    return None


# ── the driver ────────────────────────────────────────────────────────────────────────────────────────


@dataclass(frozen=True)
class ActionContext:
    """What an action gets. An ``any!`` transition or :meth:`Machine.stop` cancels the action's task."""

    #: The value the firing ``check`` guard returned (G3: the read the guard saw).
    match: Any
    from_state: str | None
    to_state: str | None


Action = Callable[[ActionContext], Any]


@dataclass(frozen=True)
class Outcome:
    """How a run ended: ``end`` is done, stopped, missed, failed or escalated."""

    end: str
    state: str | None
    path: list[dict[str, Any]]
    ms: float
    reason: str | None = None


@dataclass
class MachineOptions:
    #: The state the machine starts in (else ``at``, an entering action, or the first transition's from-state).
    initial: str | None = None
    miss_ms: float = MISS_MS
    poll_ms: float = POLL_MS
    #: Consecutive true waves a Sense guard needs.
    stable: int = STABLE_WAVES
    #: A miss nothing could jump from (``{state, pending, sinceMs}``). Without it, the run ends ``missed``.
    on_miss: Callable[[dict[str, Any]], None] | None = None
    on_event: Callable[[Event], None] | None = None
    #: An action raised. Return True to go on as if it ended; without it, the run ends ``failed``.
    on_error: Callable[[BaseException, dict[str, Any]], bool | None] | None = None
    #: Test seam: the clock, ms.
    now: Callable[[], float] | None = None


class _TransitionHandle:
    def __init__(self, machine: Machine, tr: CoreTransition, qids: set[str]) -> None:
        self._machine = machine
        self._tr = tr
        self._qids = qids

    def remove(self) -> None:
        core = self._machine.core
        if not any(t is self._tr for t in core.all):
            return
        core.drop(self._tr)
        self._machine._release(self._qids)


class _Builder:
    def __init__(self, machine: Machine, from_state: str) -> None:
        self._machine = machine
        self._from = from_state
        self._when: Any = None
        self._do: Action | None = None

    def when(self, guard: Any = None, action: Action | None = None) -> _Builder:
        self._when = guard
        self._do = action
        return self

    def to(self, to: str | None = None) -> _TransitionHandle:
        return self._machine.transition(self._from, when=self._when, do=self._do, to=to)


class Machine:
    """The machine, driven live. Sense guards read the session's waves; the
    questions they use are added to the session (one revision per loop tick)
    when their transition is added, and removed when the last transition using
    them goes. Needs a running event loop."""

    def __init__(self, session: Any = None, options: MachineOptions | None = None) -> None:
        self.session = session
        self.options = options or MachineOptions()
        # Epoch ms, as the TypeScript SDK's Date.now(): event times read the same from both.
        self._now = self.options.now or (lambda: time.time_ns() // 1_000_000)
        self._owned: dict[str, Question] = {}
        self._refs: dict[str, int] = {}
        self._runs: dict[int, asyncio.Task] = {}
        self._aborted: set[int] = set()
        self._last_poll: dict[int, float] = {}
        self._polling = False
        self._started_at = self._now()
        loop = asyncio.get_running_loop()
        self._settled: asyncio.Future[Outcome] = loop.create_future()
        self.core = MachineCore(
            _Hooks(self), miss_ms=self.options.miss_ms, initial=self.options.initial, now=self._started_at
        )
        ctx = getattr(session, "context", None)
        self._wave_sub = ctx.on_wave(lambda c: self._on_wave(c.latest())) if ctx is not None else None
        self._timer: asyncio.Task | None = loop.create_task(self._poll_loop())

    @property
    def state(self) -> str | None:
        """The current state's name."""
        return self.core.state

    def noul(self, name: str, *, instructions: str, criteria: Any = None) -> Question:
        """A yes/no Sense question the machine owns: added to the session when
        a transition uses it. A name the app registered itself cannot be owned
        (removing it with the last transition would take it from the app)."""
        registered = getattr(self.session, "questions", [])
        if name not in self._owned and any(q.name == name for q in registered):
            raise ValueError(f'question "{name}" is registered by the app; the machine cannot own it')
        q = Question(name, QuestionKind.NOUL, instructions=instructions, criteria=criteria)
        self._owned[name] = q
        return q

    def in_(self, from_state: str) -> _Builder:
        """Builder: ``m.in_("inbox open").when(guard, action).to("composing")``."""
        return _Builder(self, from_state)

    def transition(
        self, from_state: str, *, when: Any = None, do: Action | None = None, to: str | None = None
    ) -> _TransitionHandle:
        """Add a transition. ``from_state`` is a state, ``"any"`` (waits for the
        running action) or ``"any!"`` (cancels it). No ``when``: it fires on
        entering ``from_state``. ``to`` is a state, ``back``, ``done`` or
        ``stopped``; None stays. Its Sense questions join the session now, so
        they warm up before the state is reached."""
        interrupt = from_state == "any!"
        qids: set[str] = set()
        guard = None if when is None else self._compile(when, qids)
        spec = CoreSpec(
            from_state=None if from_state in ("any", "any!") else from_state,
            guard=guard,
            to=to,
            label="" if when is None else _label_of(when),
            interrupt=interrupt,
            act=do,
            acts=do is not None,
        )
        tr = self.core.add(spec, self._now())
        self._retain(qids)
        self._step()
        return _TransitionHandle(self, tr, qids)

    def action(self, act: Action, enter: str | None = None) -> None:
        """A bare action, run after the ones before it; ``enter`` then moves the machine."""
        self.core.queue_action(act, enter, self._now())
        self._step()

    def at(self, state: str) -> None:
        """The screen is in ``state`` now."""
        self.core.at(state, self._now())
        self._step()

    def remove(self, from_state: str) -> None:
        """Drop the transitions out of ``from_state``."""
        gone = [t for t in self.core.all if t.from_state == from_state]
        self.core.remove(from_state, self._now())
        for t in gone:
            self._release(_qids_of(t.guard, self._owned))

    def clear(self) -> None:
        """Drop every transition except ``any``/``any!`` ones."""
        gone = [t for t in self.core.all if t.from_state is not None]
        self.core.clear(self._now())
        for t in gone:
            self._release(_qids_of(t.guard, self._owned))

    def changed(self) -> None:
        """The page changed (navigation, a new view): G1 holds nothing back any more."""
        self.core.changed()
        self._step()

    def poke(self) -> None:
        """Re-read the check guards now instead of at the next poll."""
        self._last_poll.clear()
        asyncio.get_running_loop().create_task(self._poll())

    def touch(self) -> None:
        """The plan's writer is still writing: restart the miss clock."""
        self.core.touch(self._now())

    def finish(self) -> None:
        """The plan is written: the run ends at ``done``, or in a state with no transitions of its own."""
        self.core.finish(self._now())
        self._step()

    def stop(self, reason: str | None = None, end: str = "stopped") -> None:
        """End the run as ``stopped`` (or another end), cancelling the running action."""
        self.core.stop(end, self._now(), reason)

    def settled(self) -> asyncio.Future[Outcome]:
        """Resolves when the run ends."""
        return self._settled

    def _compile(self, g: Any, qids: set[str]) -> CoreNode:
        if isinstance(g, CheckGuard):
            return CheckLeaf(g.stable or 1, _label_of(g), every=g.every, fn=g.fn)
        if isinstance(g, AfterGuard):
            return AfterLeaf(g.seconds * 1000, _label_of(g))
        if isinstance(g, GroupGuard):
            return CoreGroup(g.kind, tuple(self._compile(x, qids) for x in g.of))
        if isinstance(g, SenseGuard):
            return self._sense_leaf(g, qids)
        if isinstance(g, Predicate | Question | _Accessor):
            return self._sense_leaf(seen(g), qids)
        raise TypeError(f"not a guard: {g!r} (use check(fn) for an app function)")

    def _sense_leaf(self, g: SenseGuard, qids: set[str]) -> SenseLeaf:
        ids = tuple(sorted(g.pred.qids))
        qids.update(ids)
        pred = g.pred

        def test(wave: Any) -> bool | None:
            if not isinstance(wave, Wave) or any(i not in wave.results for i in ids):
                return None
            try:
                return bool(pred(wave))
            except Exception:
                return None

        return SenseLeaf(g.via, test, g.stable or self.options.stable, _label_of(g), ids)

    def _retain(self, qids: set[str]) -> None:
        add = []
        for qid in sorted(qids):
            q = self._owned.get(qid)
            if q is None:
                continue
            n = self._refs.get(qid, 0)
            self._refs[qid] = n + 1
            if n == 0:
                add.append(q)
        if not add or self.session is None:
            return
        fut = self.session.add_questions(add)

        def warm(f: asyncio.Future) -> None:
            if f.cancelled() or f.exception() is not None:
                return
            for q in add:
                self._event({"type": "warm", "question": q.name, "ms": f.result().ms, "at": self._now()})

        fut.add_done_callback(warm)

    def _release(self, qids: Iterable[str]) -> None:
        remove = []
        for qid in qids:
            n = self._refs.get(qid)
            if n is None:
                continue
            if n <= 1:
                del self._refs[qid]
                remove.append(qid)
            else:
                self._refs[qid] = n - 1
        if remove and self.session is not None:
            self.session.remove_questions(remove)

    def _on_wave(self, wave: Wave | None) -> None:
        if wave is None or self.core.end:
            return
        self.core.wave(wave)
        self._step()

    async def _poll_loop(self) -> None:
        while not self.core.end:
            await asyncio.sleep(self.options.poll_ms / 1000)
            await self._poll()

    async def _poll(self) -> None:
        if self._polling or self.core.end:
            return
        self._polling = True
        try:
            now = self._now()
            due = [leaf for leaf in self.core.leaves() if self._due(leaf, now)]
            values = await asyncio.gather(*(self._read(leaf, now) for leaf in due))
            for leaf, value in zip(due, values, strict=True):
                self.core.read(leaf, value)
        finally:
            self._polling = False
        self._step()

    def _due(self, leaf: CoreLeaf, now: float) -> bool:
        if not isinstance(leaf, CheckLeaf) or leaf.fn is None:
            return False
        last = self._last_poll.get(id(leaf))
        return last is None or now - last >= (leaf.every or self.options.poll_ms)

    async def _read(self, leaf: CheckLeaf, now: float) -> Any:
        self._last_poll[id(leaf)] = now
        try:
            value = leaf.fn() if leaf.fn else None
            return await value if inspect.isawaitable(value) else value
        except Exception:
            return None

    def _step(self) -> None:
        self.core.step(self._now())

    def _run(self, run_id: int, act: Action | None, info: dict[str, Any]) -> None:
        ctx = ActionContext(info["match"], info["from"], info["to"])
        task = asyncio.get_running_loop().create_task(self._act(run_id, act, ctx, info))
        self._runs[run_id] = task

    async def _act(self, run_id: int, act: Action | None, ctx: ActionContext, info: dict[str, Any]) -> None:
        error: BaseException | None = None
        try:
            result = act(ctx) if act is not None else None
            if inspect.isawaitable(result):
                await result
        except asyncio.CancelledError:
            if run_id not in self._aborted:
                raise
        except Exception as exc:
            error = exc
        self._runs.pop(run_id, None)
        if run_id in self._aborted:
            self._aborted.discard(run_id)
            return
        self._finish(run_id, error, info)

    def _finish(self, run_id: int, error: BaseException | None, info: dict[str, Any]) -> None:
        message = None
        if error is not None and not (self.options.on_error and self.options.on_error(error, info)):
            message = str(error) or type(error).__name__
        self.core.done(run_id, self._now(), message)
        self._step()

    def _abort(self, run_id: int) -> None:
        task = self._runs.pop(run_id, None)
        self._aborted.add(run_id)
        if task is not None and not task.done():
            task.cancel()

    def _miss(self, e: Event) -> None:
        if self.options.on_miss:
            self.options.on_miss({"state": e["state"], "pending": e["pending"], "sinceMs": e["sinceMs"]})
        else:
            self.core.stop("missed", self._now())

    def _event(self, e: Event) -> None:
        if self.options.on_event:
            try:
                self.options.on_event(e)
            except Exception:
                log.exception("[sense] machine on_event failed")
        if e["type"] == "ended":
            self._close(e)

    def _close(self, e: Event) -> None:
        if self._timer is not None:
            self._timer.cancel()
            self._timer = None
        if self._wave_sub is not None:
            self._wave_sub.cancel()
        owned = list(self._refs)
        self._refs.clear()
        if owned and self.session is not None and not self.session.closed:
            self.session.remove_questions(owned)
        if not self._settled.done():
            outcome = Outcome(e["end"], e["state"], list(self.core.path), e["at"] - self._started_at, e.get("reason"))
            self._settled.set_result(outcome)


class _Hooks:
    """The core's hooks, bound to a :class:`Machine`."""

    def __init__(self, machine: Machine) -> None:
        self._m = machine

    def run(self, run_id: int, act: Any, info: dict[str, Any]) -> None:
        self._m._run(run_id, act, info)

    def abort(self, run_id: int) -> None:
        self._m._abort(run_id)

    def miss(self, event: Event) -> None:
        self._m._miss(event)

    def event(self, event: Event) -> None:
        self._m._event(event)


def describe_event(e: Event) -> str | None:
    """The log line for a fired transition, a jump or a miss:
    ``"inbox open" -> "composing" (dom), lead 320 ms, act 140 ms after met``."""
    if e["type"] == "fired":
        to = e["to"] if e["to"] in _RESERVED else json.dumps(e["to"], ensure_ascii=False)
        return (
            f"{json.dumps(e['from'], ensure_ascii=False)} -> {to} ({e['via']}), "
            f"lead {round(e['leadMs'])} ms, act {round(e['actMs'])} ms after met"
        )
    if e["type"] == "jump":
        return f"miss in {json.dumps(e['from'], ensure_ascii=False)}: jumped to {json.dumps(e['to'], ensure_ascii=False)}"
    if e["type"] == "miss":
        return f"miss in {json.dumps(e['state'], ensure_ascii=False)}: replanned"
    return None


def _qids_of(n: CoreNode | None, owned: dict[str, Question]) -> list[str]:
    """The machine-owned questions a node's Sense leaves read."""
    return [qid for leaf in _leaves(n) if isinstance(leaf, SenseLeaf) for qid in leaf.qids if qid in owned]


def _sense_label(g: SenseGuard) -> str:
    return ("said " if g.via == "said" else "") + " & ".join(sorted(g.pred.qids))


def _group_label(g: GroupGuard) -> str:
    if g.kind == "not":
        return f"not {_label_of(g.of[0])}"
    return (" and " if g.kind == "all" else " or ").join(_label_of(x) for x in g.of)


#: Each guard type's default label.
_LABELS: dict[type, Callable[[Any], str]] = {
    CheckGuard: lambda _g: "check",
    SenseGuard: _sense_label,
    AfterGuard: lambda g: f"after {g.seconds:g}s",
    GroupGuard: _group_label,
}


def _label_of(g: Any) -> str:
    label = getattr(g, "label", None)
    if label:
        return label
    labeler = _LABELS.get(type(g))
    return labeler(g) if labeler else " & ".join(sorted(_as_predicate(g).qids))
