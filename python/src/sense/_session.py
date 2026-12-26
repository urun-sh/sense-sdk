"""Wire layer: the aiohttp realtime loop (protocol.md §1–§7).

One standing websocket per session: ``session.update`` registers questions,
``commit + response.create(max_output_tokens=250_000)`` opens a cadence turn,
``response.output_text.delta`` lines are ``sense.decision`` events assembled
into waves client-side (§6.3), turns re-open on ``response.completed``.
"""

from __future__ import annotations

import asyncio
import base64
import inspect
import json
import logging
import math
import os
import random
import re
import time
import urllib.parse
import uuid
from collections import deque
from collections.abc import AsyncIterator, Callable, Iterable, Mapping
from dataclasses import dataclass
from typing import Any

import aiohttp

from ._core import (
    WAVE_KINDS,
    Context,
    Latch,
    OutOfCreditsError,
    ProtocolError,
    Question,
    QuestionRevisions,
    SessionEvent,
    Wave,
    WaveAssembler,
    _settle_quietly,
)
from ._transport import (
    MAX_INBOUND_MESSAGE_BYTES,
    MAX_LINE_BYTES,
    TRANSPORT_DIAL_TIMEOUTS_S,
    QuicWire,
    RtcWire,
    TransportFailed,
    Wire,
    WsWire,
    _client_ssl_context,
    check_base_url,
    post_call,
)


class _NoRedirectSession(aiohttp.ClientSession):
    """aiohttp session that never follows redirects.

    ``ws_connect()`` offers no ``allow_redirects`` switch, and aiohttp's
    request default would replay the Authorization bearer to a redirect
    target (TS parity: ``followRedirects: false`` on every lane). The /calls
    POSTs already pass ``allow_redirects=False`` explicitly; this makes the
    refusal global.
    """

    async def _request(self, method: str, str_or_url: Any, **kwargs: Any) -> aiohttp.ClientResponse:
        kwargs["allow_redirects"] = False
        return await super()._request(method, str_or_url, **kwargs)


def _http_session() -> aiohttp.ClientSession:
    """aiohttp session whose connections verify TLS against the OS trust
    store, so a bare Python install without a usable CA bundle still dials."""
    return _NoRedirectSession(connector=aiohttp.TCPConnector(ssl=_client_ssl_context()))

log = logging.getLogger("sense")

REALTIME_PATH = "/v1/realtime"
TURN_TOKEN_BUDGET = 250_000
MAX_FRAME_BYTES = 256_000
RETRY_FLOOR_S = 5.0
RETRY_CAP_S = 30.0
RETRY_MAX_ATTEMPTS = 600
#: How long an abandoned QUIC dial waits for its hangup before the next transport.
HANGUP_TIMEOUT_S = 2.0

#: Reconnect pacing for wires that die young (relay/GS churn): the same
#: ladder the TS SDK runs. A wire that lived resets the ladder; a wire that
#: dies young backs off (jittered, so co-tenants do not retry in lockstep)
#: and consecutive young deaths are BOUNDED — past the bound the drive ends
#: fatally instead of storming the hub with instant redials.
REDIAL_BASE_S = 1.0
YOUNG_WIRE_S = 10.0
MAX_CONSECUTIVE_YOUNG_DEATHS = 10

#: Per-source outbound audio held while the lane is down (~60 s of 40 ms
#: chunks). Older chunks are dropped first so a long outage cannot grow
#: memory without bound; stale audio is worthless to a realtime lane.
MAX_PENDING_AUDIO_CHUNKS = 1500
#: Text items held for the next send; the oldest is dropped beyond this.
MAX_PENDING_TEXT_ITEMS = 256

#: Explicit presence (owner GO 2026-11-16, hub-primary): the proxy holds a
#: pooled seat only while the client says it is present. The signal is the
#: ``{"type": "session.presence"}`` frame on the realtime lane, sent every
#: ``PRESENCE_CADENCE_S`` while ``monotonic() - _last_activity`` is inside the
#: idle window; an idle lapse stops the frames (an explicit detach — the
#: runtime's #3439 governor then PARKS the seat, it never dies), and the next
#: app-level send re-asserts it. A visible browser tab is NOT activity (owner
#: ruling): only real app sends and ``keepalive()`` count.
PRESENCE_IDLE_S = 60.0
PRESENCE_CADENCE_S = 10.0

#: Keepalive event types the SDK itself sends on the realtime lane. An
#: adapter that rejects one with ``unknown_event`` gets it muted for the
#: rest of that connection (liveness still comes from audio frames).
_KEEPALIVE_EVENTS = frozenset({"session.presence", "ping"})

# The five OpenAI Realtime turn terminals (see _handle_wire_event for why each
# must close the turn and which surface to the app).
_RESPONSE_TERMINALS = frozenset({
    "response.completed",
    "response.done",
    "response.failed",
    "response.cancelled",
    "response.incomplete",
})
_UNKNOWN_EVENT_RE = re.compile(r"event type\s+(\S+)\s+is not supported")
#: Session info events that may carry the server's capabilities.
_SESSION_INFO = frozenset({"session.created", "session.updated"})
#: Without live question changes, a removal waits this long for an add to ride along with (one re-latch, not two).
REMOVE_DELAY_S = 3.0

__all__ = ["AttachHandle", "Session", "SessionStats"]


class SenseUnavailable(RuntimeError):
    """The Sense lane is unreachable after sustained retries."""


class _LaneDead(Exception):
    """`session_gone` (close 1011): discard local session state, reconnect fresh.
    Its message, when set, names the error event that ended the lane."""


@dataclass
class SessionStats:
    waves: int = 0
    decisions: int = 0
    errors: int = 0
    protocol_errors: int = 0
    reconnects: int = 0


class _AudioInput:
    __slots__ = ("_s",)

    def __init__(self, session: Session) -> None:
        self._s = session

    def push(self, pcm_bytes: bytes, source: str = "default") -> None:
        """Queue base64 PCM16 24 kHz mono audio. Sources other than the
        default are queued client-side and pushed round-robin over the
        shared audio stream."""
        if not pcm_bytes:
            return
        self._s._enqueue_audio(source, base64.b64encode(bytes(pcm_bytes)).decode("ascii"))


class _VideoInput:
    __slots__ = ("_s",)

    def __init__(self, session: Session) -> None:
        self._s = session

    def push(self, jpeg_bytes: bytes) -> None:
        if len(jpeg_bytes) > MAX_FRAME_BYTES:
            raise ValueError(
                f"video frame is {len(jpeg_bytes)} bytes; the lane refuses frames over {MAX_FRAME_BYTES}"
            )
        self._s._enqueue_video(base64.b64encode(bytes(jpeg_bytes)).decode("ascii"))


class _TextInput:
    __slots__ = ("_s",)

    def __init__(self, session: Session) -> None:
        self._s = session

    def push(self, text: str, mode: str = "append") -> None:
        """append (default) maintains a rolling transcript re-sent each turn;
        replace resets it; event rides the next turn only. On today's wire the
        conversation is append-only, so replace/event are client-side
        conventions with documented degradation."""
        if mode == "append":
            self._s._transcript += text
        elif mode == "replace":
            self._s._transcript = text
        elif mode == "event":
            pass  # not folded into the rolling transcript; sent as one item
        else:
            raise ValueError(f"unknown text mode {mode!r}; expected append|replace|event")
        if not self._s._append_text(text):
            self._s._enqueue_text(text)


class AttachHandle:
    """Cancels the input pumps one :meth:`Session.attach` call started."""

    __slots__ = ("_tasks",)

    def __init__(self, tasks: list[asyncio.Task]) -> None:
        self._tasks = tasks

    def detach(self) -> None:
        for t in self._tasks:
            t.cancel()


class Session:
    DEFAULT_BASE_URL = "https://inference.urun.sh"
    #: One seat's sustained floor on the serving GPU is ~12.5 Hz (<80 ms/tick
    #: is the owner's ruling); a faster request coalesces to the newest media
    #: and just realizes fewer waves. 12.5 is the default AND the ceiling.
    MAX_HZ = 12.5

    def __init__(  # noqa: PLR0913, PLR0915 - public options and initialization state
        self,
        api_key: str | None = None,
        base_url: str | None = None,
        model: str = "sense-latest:bf16",
        # One seat's sustained floor on the serving GPU is ~12.5 Hz (<80 ms/tick
        # is the owner's ruling); a faster request coalesces to the newest media
        # and just realizes fewer waves. 12.5 is the default the lane can keep.
        hz: float = 12.5,
        transport: str = "auto",
        *,
        allow_insecure: bool = False,
        params: Mapping[str, Any] | None = None,
    ) -> None:
        if transport not in ("auto", "quic", "webrtc", "ws"):
            raise ValueError(f"unknown transport {transport!r}; expected auto|quic|webrtc|ws")
        self.transport = transport
        self.api_key = api_key or os.environ.get("URUN_API_KEY")
        self.base_url = check_base_url(
            base_url or os.environ.get("SENSE_BASE_URL") or self.DEFAULT_BASE_URL,
            allow_insecure=allow_insecure,
        )
        self.model = model
        #: The model's own session settings (``session.params``, protocol §2), sent with
        #: every ``session.update``; the server validates them against the model's
        #: advertised params_schema. Sense: ``{"visual_frames": 1}`` answers video
        #: questions on every wave from the newest changed frame (§6.5).
        self.params = dict(params) if params is not None else None
        self.hz = float(hz)
        if not math.isfinite(self.hz) or not 0 < self.hz <= self.MAX_HZ:
            raise ValueError(
                f"hz must be in (0, {self.MAX_HZ}] waves per second, got {hz!r}: 12.5 is one"
                " seat's sustained floor; a faster request coalesces to the newest media"
                " and just realizes fewer waves"
            )
        #: The question registry: the set the next revision carries.
        self.questions: list[Question] = []
        #: The question sets sent and not yet seen answered (protocol §2.1).
        self._qrev = QuestionRevisions()
        #: Adds and removals waiting for this tick's revision.
        self._pending_add: dict[str, Question] = {}
        self._pending_remove: dict[str, None] = {}
        self._pending_latches: list[Callable[[int], None]] = []
        self._flush_queued = False
        self._remove_timer: asyncio.TimerHandle | None = None
        #: The running turn takes a question change without a cancel (protocol §2.1).
        self._live_questions = False
        #: The running turn accepts typed ``input_text`` items without a reopen.
        self._live_text = False
        self._closed = False
        self.stats = SessionStats()
        self._ctx = Context(session=self)
        self._onwave_handlers: list[tuple[Callable, bool]] = []
        self._event_handlers: list[Callable[[SessionEvent], None]] = []
        #: Restarts the running non-ws dial's budget, plus the given wait in
        #: seconds (set by _dial_within_budget).
        self._dial_bump: Callable[[float], None] | None = None
        #: Lane state behind :attr:`state`: the current lane has delivered a
        #: wave / when a lane last ended with no answers since / how its wire closed.
        self._live = False
        self._lane_ended_at: float | None = None
        self._last_close: tuple[int | None, str | None] = (None, None)
        self._transcript = ""
        self._audio: dict[str, deque] = {}
        self._active_source = "default"  # last input source drained (labeling)
        self._video: deque = deque(maxlen=1)  # latest frame wins
        self._text_out: deque = deque(maxlen=MAX_PENDING_TEXT_ITEMS)
        self._wake: asyncio.Event | None = None
        self._out_lock = asyncio.Lock()  # one writer at a time on the wire
        self._turn_open = False
        self._pumps: list[asyncio.Task] = []  # attach()ed input pumps
        #: The ONE session drive (dial + cadence + wave assembly), started by
        #: whichever of attach()/run() runs first. Waves land in ``_wave_q``
        #: for run() consumers; handlers fire in _accept either way.
        self._drive_task: asyncio.Task | None = None
        self._fatal: BaseException | None = None
        self._wave_q: asyncio.Queue = asyncio.Queue(maxsize=512)
        self._loop: asyncio.AbstractEventLoop | None = None
        self._wire: Wire | None = None
        #: Client-chosen sticky id for /v1/realtime/calls dials (?dcid): stable
        #: per session so a reconnect re-binds to the same member ("first
        #: caller binds" — the edge's own contract).
        self._dcid = uuid.uuid4().hex
        #: Keepalive event types the current adapter has rejected with
        #: ``unknown_event`` (per connection; reset on every dial).
        self._muted_keepalive: set[str] = set()
        #: Young-death ladder: monotonic time the current wire went live,
        #: consecutive young deaths, and the next redial delay.
        self._connected_at: float | None = None
        self._young_deaths = 0
        self._redial_delay = 0.0
        self._audio_in = _AudioInput(self)
        self._video_in = _VideoInput(self)
        self._text_in = _TextInput(self)
        #: Last app-level send (audio/video/text push, barge-in, keepalive).
        #: A freshly created session is present until this lapses.
        self._last_activity = time.monotonic()

    # -- registration ------------------------------------------------------

    def _register(self, q: Question) -> Question:
        # Replacing a duplicate name keeps registration idempotent — the last
        # registration wins.
        for i, old in enumerate(self.questions):
            if old.name == q.name:
                self.questions[i] = q
                return q
        self.questions.append(q)
        return q

    def set_questions(self, questions: Iterable[Question]) -> None:
        """Replace the whole question registry (adds, edits AND removals). A
        server that takes question changes into its running turn (protocol
        §2.1) answers the old set until the wave that answers the new one. Any
        other server reads questions only at a turn open, so there this barges
        in and re-latches: no waves until the reopened turn answers. Call from
        async code (inside the run loop or before ``run()`` with a running loop)."""
        self.questions = []
        for q in questions:
            self._register(q)
        self._pending_add.clear()
        self._pending_remove.clear()
        self._push_revision()

    def add_questions(self, questions: Iterable[Question]) -> asyncio.Future[Latch]:
        """Add (or replace, by name) questions without dropping the others.
        Every add and remove made in one loop tick goes out as one revision,
        the way :meth:`set_questions` sends it. The future resolves at the
        first wave that answers the revision carrying them (``ms``: the
        re-latch cost) and fails if the server refuses it
        (``question_invalid``) or the session closes. Needs a running loop."""
        for q in questions:
            self._pending_add[q.name] = q
            self._pending_remove.pop(q.name, None)
        latch = self._wait_revision()
        self._queue_flush()
        return latch

    def add_question(self, question: Question) -> asyncio.Future[Latch]:
        return self.add_questions([question])

    def remove_questions(self, names: Iterable[str]) -> asyncio.Future[Latch]:
        """Remove questions by name. A server that takes changes into the
        running turn gets the removal this tick; else it waits for the next
        add or ``REMOVE_DELAY_S`` (3 s), so it costs no re-latch of its own.
        Resolves at the first wave of a revision without them."""
        for name in names:
            self._pending_remove[name] = None
            self._pending_add.pop(name, None)
        latch = self._wait_revision()
        if self._live_questions or self._pending_add:
            self._queue_flush()
        elif self._remove_timer is None:
            self._remove_timer = asyncio.get_running_loop().call_later(
                REMOVE_DELAY_S, self._flush_questions, True
            )
        return latch

    @property
    def answered(self) -> list[Question]:
        """The questions the last delivered wave answered (the revision it decoded against)."""
        return list(self._qrev.answered)

    @property
    def closed(self) -> bool:
        """Whether :meth:`close` ran."""
        return self._closed

    @property
    def context(self) -> Context:
        """The session's :class:`Context`: wave history, ``when`` and ``on_wave``."""
        return self._ctx

    def _wait_revision(self) -> asyncio.Future[Latch]:
        fut: asyncio.Future[Latch] = asyncio.get_running_loop().create_future()
        fut.add_done_callback(_settle_quietly)

        def assign(rev: int) -> None:
            def settle(src: asyncio.Future[Latch]) -> None:
                if fut.done():
                    return
                if src.exception() is not None:
                    fut.set_exception(src.exception())
                else:
                    fut.set_result(src.result())

            self._qrev.latch(rev).add_done_callback(settle)

        self._pending_latches.append(assign)
        return fut

    def _queue_flush(self) -> None:
        if self._flush_queued:
            return
        self._flush_queued = True
        asyncio.get_running_loop().call_soon(self._flush_questions, False)

    def _flush_questions(self, remove_now: bool) -> None:
        """Apply this tick's adds (and removals, when they may go now) as one revision."""
        self._flush_queued = False
        removing = remove_now or self._live_questions or bool(self._pending_add)
        add = [q for q in self._pending_add.values() if not self._same_question(q)]
        self._pending_add.clear()
        remove = self._take_removals() if removing else []
        if not add and not remove:
            # Nothing changes: the latches settle on the revision already out.
            if not self._pending_remove:
                self._settle_latches(self._qrev.rev)
            return
        self._last_activity = time.monotonic()
        for q in add:
            self._register(q)
        self.questions = [q for q in self.questions if q.name not in remove]
        self._push_revision()

    def _take_removals(self) -> list[str]:
        """The pending removals of registered questions, taken (the lazy-removal timer cancelled)."""
        if self._remove_timer is not None:
            self._remove_timer.cancel()
            self._remove_timer = None
        names = {q.name for q in self.questions}
        out = [n for n in self._pending_remove if n in names]
        self._pending_remove.clear()
        return out

    def _same_question(self, q: Question) -> bool:
        old = next((x for x in self.questions if x.name == q.name), None)
        return old is not None and old.to_envelope() == q.to_envelope()

    def _push_revision(self) -> None:
        """Send the registry as the next revision: into the running turn when
        the server takes it there, else a barge-in and a new turn (a live
        cadence turn never ends on its own, and an envelope sent mid-response
        wedges the lane). An empty set always barges in: no turn runs without
        questions."""
        wire = self._wire
        if wire is None or self._closed or wire.closed:
            # No wire: the next dial sends the whole set as a new revision.
            self._settle_latches(self._qrev.rev + 1)
            return
        loop = self._loop
        if loop is None or not loop.is_running():
            raise RuntimeError("changing questions on a live session needs a running event loop")
        self._settle_latches(self._qrev.commit(self.questions))
        if self._live_questions and self.questions:
            params = {"questions": json.dumps(self._envelope())}
            loop.create_task(self._send(wire, {"type": "session.update", "session": {"params": params}}))
            return
        self._barge_in()
        loop.create_task(self._send(wire, self._session_update()))

    def _settle_latches(self, rev: int) -> None:
        assigns, self._pending_latches = self._pending_latches, []
        for assign in assigns:
            assign(rev)

    def _session_update(self) -> dict:
        session: dict[str, Any] = {
            "model": self.model,
            "modalities": ["text"],
            "instructions": json.dumps(self._envelope()),
        }
        if self.params is not None:
            session["params"] = self.params
        return {"type": "session.update", "session": session}

    def _envelope(self) -> dict:
        """The whole set. A server whose running turn takes question changes also gets its revision (protocol §2.1)."""
        envelope: dict[str, Any] = {"questions": {q.name: q.to_envelope() for q in self.questions}, "hz": self.hz}
        if self._live_questions:
            envelope["rev"] = self._qrev.rev
        return envelope

    # -- lane state ----------------------------------------------------------

    @property
    def state(self) -> str:
        """Where the lane is right now: ``connecting``, ``live`` (Sense has
        answered on the current connection), ``reconnecting`` (a lane ended
        and a fresh one is being dialed or has not answered yet; questions
        kept, not a failure), ``closed``, or ``failed`` (terminal: the SDK has
        stopped redialing; :meth:`run` raises the cause)."""
        if self._fatal is not None:
            return "failed"
        if self._closed:
            return "closed"
        if self._live:
            return "live"
        return "reconnecting" if self._lane_ended_at is not None else "connecting"

    def on_event(self, handler: Callable[[SessionEvent], None]) -> Callable[[SessionEvent], None]:
        """Observe lane transitions (usable as a decorator). ``handler`` is a
        plain function called with a :class:`SessionEvent` whose ``type`` is
        ``lane_ended`` (``code``/``message`` are the close code and reason; a
        redial follows), ``reconnected`` (``raw["down_ms"]`` is how long Sense
        was away), ``redial_failed`` (terminal), or ``session.queued`` (the
        dial is waiting for a seat: ``raw`` carries the hub's queue status, and
        a QUIC/WebRTC dial adds ``ticket``, ``expires_at`` and ``transport``)."""
        self._event_handlers.append(handler)
        return handler

    def _call_queued(self, transport: str, status: dict) -> None:
        """A calls POST answered 202 ``session.queued``: queued is progress, so
        the dial budget restarts (covering the Retry-After wait before the
        re-POST, ``retry_after_ms``) and the app sees the status. A closed
        session stops re-POSTing here."""
        if self._closed:
            raise ProtocolError("session closed while dialing")
        if self._dial_bump is not None:
            self._dial_bump(status.get("retry_after_ms", 0) / 1000)
        self._emit(**{**status, "transport": transport})

    def _emit(self, **fields: Any) -> None:
        ev = SessionEvent(fields)
        for handler in list(self._event_handlers):
            try:
                handler(ev)
            except Exception:
                log.exception("[sense] on_event handler raised")

    # -- wave handlers (the facade registers; see Sense.when / Sense.on_wave) --

    def _on_wave(
        self, handler: Callable, coalesce: bool = False, *, source: str | None = None
    ) -> None:
        """Observe waves. ``coalesce=True`` skips consecutive same-argmax
        waves (latest wins); ``source=`` restricts to one input source."""
        self._onwave_handlers.append((handler, coalesce, source))

    def _accept(self, wave: Wave) -> None:
        if self._closed:
            return  # close() began: no handler may start a reply the teardown no longer sweeps
        if not self._live:
            self._live = True
            # The first answers on a lane dialed after another ended: Sense is back.
            ended, self._lane_ended_at = self._lane_ended_at, None
            if ended is not None:
                self._emit(
                    type="reconnected",
                    down_ms=int((time.monotonic() - ended) * 1000),
                    transport=getattr(self._wire, "kind", None),
                    reconnects=self.stats.reconnects,
                )
        # When the server omits a source label, attribute the wave to the
        # input source last drained. This does not isolate sources server-side.
        if wave.source == "default" and self._active_source != "default":
            wave.source = self._active_source
        prev = self._ctx.wave
        self._ctx._ingest(wave)
        for handler, coalesce, src in self._onwave_handlers:
            if src is not None and src != wave.source:
                continue
            if coalesce and prev is not None and prev._argmax == wave._argmax:
                continue
            self._ctx._fire(handler)
        self.stats.waves += 1

    # -- outbound queues -----------------------------------------------------

    def _enqueue_audio(self, source: str, b64: str) -> None:
        self._last_activity = time.monotonic()
        queue = self._audio.get(source)
        if queue is None:
            queue = self._audio[source] = deque(maxlen=MAX_PENDING_AUDIO_CHUNKS)
        elif len(queue) == queue.maxlen:
            log.warning("[sense] audio backlog full for source %r; dropping oldest chunk", source)
        queue.append(b64)
        self._wake_up()

    def _enqueue_video(self, b64: str) -> None:
        self._last_activity = time.monotonic()
        self._video.append(b64)
        self._wake_up()

    def _enqueue_text(self, text: str) -> None:
        self._last_activity = time.monotonic()
        self._text_out.append(text)
        self._wake_up()

    def _append_text(self, text: str) -> bool:
        """Send typed text into the running turn when the server supports it."""
        wire, loop = self._wire, self._loop
        if not self._live_text or not self._turn_open or wire is None or wire.closed or loop is None:
            return False
        self._last_activity = time.monotonic()
        loop.create_task(self._send(wire, self._text_item(text)))
        return True

    def point_at(self, instruction: str) -> bool:
        """Name what the point questions point at (protocol §6.6), sent now:
        they answer it on the newest frame, and on each changed frame after
        it, until the next call. An answer's ``point.target`` and
        ``point.frame`` say which instruction and frame it is for. Returns
        False, sending nothing, when the running turn does not read typed text."""
        target = " ".join(instruction.split())
        if not target:
            raise ValueError("point_at needs a non-empty instruction")
        return self._append_text(f"[point] {target}")

    def _wake_up(self) -> None:
        wake, loop = self._wake, self._loop
        if wake is None or loop is None or not loop.is_running():
            return
        try:
            current = asyncio.get_running_loop()
        except RuntimeError:
            current = None
        if current is loop:
            wake.set()
        else:
            loop.call_soon_threadsafe(wake.set)

    def _text_item(self, text: str) -> dict:
        return {
            "type": "conversation.item.create",
            "item": {
                "type": "message",
                "role": "user",
                "content": [{"type": "input_text", "text": text}],
            },
        }

    def _image_item(self, b64: str) -> dict:
        return {
            "type": "conversation.item.create",
            "item": {
                "type": "message",
                "role": "user",
                "content": [{"type": "input_image", "image_url": f"data:image/jpeg;base64,{b64}"}],
            },
        }

    def _has_pending(self) -> bool:
        return any(self._audio.values()) or bool(self._video) or bool(self._text_out)

    async def _open_turn_on_first_audio(self, wire) -> bool:
        """Pop the first buffered audio item and open the cadence turn with it
        (commit must follow buffered audio). Returns False on
        send failure, requeueing the item."""
        src_with_audio = next((s for s, q in self._audio.items() if q), None)
        first_append = None
        if src_with_audio is not None:
            first_append = self._audio[src_with_audio].popleft()
            self._active_source = src_with_audio
        try:
            if first_append is not None:
                await self._send(wire, {"type": "input_audio_buffer.append", "audio": first_append})
            await self._open_turn(wire, audio_pending=first_append is not None)
        except Exception:
            if first_append is not None:
                self._audio[src_with_audio].appendleft(first_append)
            return False
        return True

    async def _try_send_audio(self, wire, queue, b64: str) -> bool:
        """Send one buffered audio chunk; on failure requeue it and return False."""
        try:
            await self._send(wire, {"type": "input_audio_buffer.append", "audio": b64})
            return True
        except Exception:
            queue.appendleft(b64)
            return False

    async def _try_send_item(self, wire, queue, item, build) -> bool:
        """Send one built wire message; on failure requeue the item and return False."""
        try:
            await self._send(wire, build(item))
            return True
        except Exception:
            queue.appendleft(item)
            return False

    async def _drain_audio_queues(self, wire) -> bool:
        """Round-robin every buffered audio source. Returns False on send failure."""
        for q in list(self._audio.values()):
            if q:
                b64 = q.popleft()
                self._active_source = next(
                    (s for s, qq in self._audio.items() if qq is q), self._active_source
                )
                if not await self._try_send_audio(wire, q, b64):
                    return False
        return True

    async def _drain_pending_queues(self, wire) -> bool:
        """Drain audio, then video (latest frame), then text. Returns False
        on send failure (payloads requeued)."""
        if not await self._drain_audio_queues(wire):
            return False
        if self._video:
            b64 = self._video.popleft()
            if not await self._try_send_item(wire, self._video, b64, self._image_item):
                return False
        if self._text_out:
            text = self._text_out.popleft()
            if not await self._try_send_item(wire, self._text_out, text, self._text_item):
                return False
        return True

    async def _drain_outbound(self, wire) -> bool:
        """Round-robin audio sources, then video (latest frame), then text.
        Opens the cadence turn on the first media item (the audio
        commit must follow buffered audio). Returns False if a send failed
        (payloads requeued)."""
        if not self._turn_open and self._has_pending():
            if not await self._open_turn_on_first_audio(wire):
                return False
        while True:
            if not self._has_pending():
                return True
            if not await self._drain_pending_queues(wire):
                return False

    async def _sender(self) -> None:
        """Background drain of the outbound queues while the lane is live."""
        assert self._wake is not None
        while not self._closed:
            wire = self._wire
            if wire is None or wire.closed or not self._has_pending():
                self._wake.clear()
                if self._wire is not None and not self._wire.closed and self._has_pending():
                    continue
                await self._wake.wait()
                continue
            ok = await self._drain_outbound(wire)
            if not ok:
                await asyncio.sleep(0.1)

    # -- input pumps ---------------------------------------------------------

    async def _pump_chunks(self, src: Any) -> AsyncIterator[Any]:
        """Yield chunks from any supported input source type."""
        if callable(src):
            while True:
                chunk = src()
                if inspect.isawaitable(chunk):
                    chunk = await chunk
                if chunk is None:
                    return
                yield chunk
        elif hasattr(src, "__anext__"):
            async for chunk in src:
                yield chunk
        elif hasattr(src, "__iter__"):
            for chunk in src:
                yield chunk
        else:
            raise TypeError(f"cannot pump input from {src!r}")

    async def _pump_one(self, src: Any, push: Callable) -> None:
        try:
            async for chunk in self._pump_chunks(src):
                push(chunk)
        except asyncio.CancelledError:
            raise
        except Exception:
            self.stats.errors += 1
            log.exception("[sense] input pump failed")

    def attach(self, audio: Any = None, video: Any = None, text: Any = None) -> AttachHandle:
        """The ONE canonical way to stream inputs into the session.

        Each source accepts an async iterable, a sync iterable, or a
        zero-arg callable returning the next chunk (``None`` ends): audio
        chunks are raw PCM16 24 kHz mono bytes, video chunks are JPEG bytes,
        text chunks are strings. Chunks are queued and drained onto the wire
        while the lane is live; ``run()`` consumes the waves.

        Call it from async code (before or during ``run()``); the pumps stop
        when the session closes or the returned handle is ``detach()``ed."""
        if self._closed:
            raise RuntimeError("session is closed")
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError as exc:
            raise RuntimeError(
                "attach() needs a running event loop — call it from async code "
                "(before or during session.run())"
            ) from exc
        # attach IS starting the session: the drive (dial + cadence + wave
        # assembly) begins now, so app.when/app.on_wave handlers fire whether
        # or not anyone iterates run(). Idempotent — run() shares this drive.
        self._ensure_drive()
        tasks = [
            loop.create_task(self._pump_one(src, push), name=f"sense-attach-{what}")
            for what, src, push in (
                ("audio", audio, self._audio_in.push),
                ("video", video, self._video_in.push),
                ("text", text, self._text_in.push),
            )
            if src is not None
        ]
        self._pumps.extend(tasks)
        return AttachHandle(tasks)

    # -- connect / reconnect ---------------------------------------------------

    def _realtime_url(self) -> str:
        p = urllib.parse.urlsplit(self.base_url)
        scheme = {"https": "wss", "http": "ws"}.get(p.scheme.lower(), p.scheme.lower())
        base = urllib.parse.urlunsplit((scheme, p.netloc, p.path, "", "")).rstrip("/")
        return base + REALTIME_PATH + "?model=" + urllib.parse.quote(self.model, safe=":")

    def _transport_order(self) -> list[str]:
        """Dial order. Auto = quic -> webrtc -> ws, skipping transports whose
        client stack is not installed. Explicit overrides dial exactly one."""
        if self.transport != "auto":
            return [self.transport]
        order: list[str] = []
        try:
            import aioquic  # noqa: F401

            order.append("quic")
        except ImportError:
            pass
        try:
            import aiortc  # noqa: F401

            order.append("webrtc")
        except ImportError:
            pass
        return order + ["ws"]

    def _calls_url(self) -> str:
        """URL of the /v1/realtime/calls endpoint on the session's base."""
        return self.base_url.rstrip("/") + "/v1/realtime/calls"

    async def _dial_quic(self) -> QuicWire:
        """POST the calls endpoint for a quic answer and connect the QuicWire."""
        http = _http_session()
        wire: QuicWire | None = None
        call_id: object = None
        try:
            status, body = await post_call(
                http,
                self._calls_url(),
                params={"model": self.model, "transport": "quic", "dcid": self._dcid},
                headers={"Authorization": f"Bearer {self.api_key}"},
                on_queued=lambda q: self._call_queued("quic", q),
            )
            if status == 402:
                raise OutOfCreditsError()  # admission gate: terminal, never retried
            if status != 201:
                raise TransportFailed(
                    f"POST /v1/realtime/calls?transport=quic -> {status}: {body[:200]}"
                )
            try:
                answer = json.loads(body)
            except ValueError as exc:
                raise TransportFailed("calls answer is not JSON") from exc
            call_id = answer.get("call_id") if isinstance(answer, dict) else None
            wire = QuicWire(answer, http)
            await wire.connect()
            return wire
        except BaseException:
            # Covers CancelledError from the dial budget (asyncio.wait_for),
            # which is a BaseException — else the UDP-blocked path leaks the
            # session and QUIC connection on every auto reconnect.
            try:
                if isinstance(call_id, str) and call_id:
                    # The hub holds a seat for an opened call until it is hung
                    # up: before the next transport dials, or this client holds two.
                    await asyncio.shield(self._hangup_call(http, call_id))
            finally:
                if wire is not None:
                    await asyncio.shield(wire.close())  # closes http too
                else:
                    try:
                        await http.close()
                    except Exception:
                        pass
            raise

    async def _hangup_call(self, http: aiohttp.ClientSession, call_id: str) -> None:
        """Hang up a call this client opened and gave up: the hub frees its seat
        before it answers. Best effort: a call that is not hung up ends by
        itself once its connect token expires."""
        try:
            res = await http.delete(
                f"{self._calls_url()}/{urllib.parse.quote(call_id, safe='')}",
                headers={"Authorization": f"Bearer {self.api_key}"},
                timeout=aiohttp.ClientTimeout(total=HANGUP_TIMEOUT_S),
            )
            res.release()
            log.debug("hangup of the abandoned call -> %s", res.status)
        except Exception as exc:  # noqa: BLE001 - the next transport dials regardless
            log.debug("hangup of the abandoned call failed: %s", exc)

    async def _dial_webrtc(self) -> RtcWire:
        """Create an RtcWire, run its connect, and clean up on failure."""
        http = _http_session()
        wire = RtcWire()
        try:
            await wire.connect(
                http,
                self._calls_url(),
                self.api_key,
                self.model,
                dcid=self._dcid,
                on_queued=lambda q: self._call_queued("webrtc", q),
            )
            return wire
        except BaseException:
            await asyncio.shield(wire.close())
            raise
        finally:
            try:
                await http.close()  # only needed for the SDP POST
            except Exception:
                pass

    async def _dial_ws(self) -> WsWire:
        """The original websocket wire with the §7 dial policy (503/429 ->
        backoff and redial)."""
        attempt = 0
        while True:
            http = _http_session()  # owned by the WsWire once dialed
            try:
                wire = await http.ws_connect(
                    self._realtime_url(),
                    headers={"Authorization": f"Bearer {self.api_key}"},
                    max_msg_size=MAX_INBOUND_MESSAGE_BYTES,
                )
                return WsWire(wire, http)
            except aiohttp.WSServerHandshakeError as exc:
                try:
                    await http.close()
                except Exception:
                    pass
                if exc.status == 402:
                    raise OutOfCreditsError(
                        "the organization is out of credits — top up to continue"
                    ) from exc
                if exc.status in (401, 404):
                    raise SenseUnavailable(
                        f"sense endpoint refused the connection (HTTP {exc.status})"
                    ) from exc
                attempt += 1
                retry_after = exc.headers.get("Retry-After") if exc.status in (429, 503) else None
                await self._backoff(attempt, retry_after, exc)
                if self._closed:
                    raise ProtocolError("session closed while dialing") from None
            except (OSError, asyncio.TimeoutError, aiohttp.ClientError) as exc:
                try:
                    await http.close()
                except Exception:
                    pass
                attempt += 1
                await self._backoff(attempt, None, exc)
                if self._closed:
                    raise ProtocolError("session closed while dialing") from None

    async def _backoff(self, attempt: int, retry_after: str | None, exc: Exception) -> None:
        if attempt > RETRY_MAX_ATTEMPTS:
            raise SenseUnavailable(
                f"sense lane unreachable after {attempt} attempts: {exc}"
            ) from exc
        delay = RETRY_FLOOR_S * 2 ** (attempt - 1)
        if retry_after:
            try:
                delay = max(delay, float(retry_after))
            except ValueError:
                pass
        delay = min(delay, RETRY_CAP_S)
        log.warning(
            "[sense] dial %d refused (%s: %s) — retrying in %.0fs",
            attempt,
            type(exc).__name__,
            exc,
            delay,
        )
        await asyncio.sleep(delay)

    async def _dial_within_budget(self, name: str, dial: Callable[[], Any]) -> Wire:
        """Run one non-ws dial under its budget. Each 202 ``session.queued``
        restarts it (queued is progress, not a hang); expiry cancels the dial,
        which aborts its calls POST so the hub withdraws the queued row."""
        loop = asyncio.get_running_loop()
        budget = TRANSPORT_DIAL_TIMEOUTS_S[name]
        deadline = loop.time() + budget

        def bump(wait_s: float) -> None:
            nonlocal deadline
            deadline = loop.time() + budget + wait_s

        self._dial_bump = bump
        task = asyncio.ensure_future(dial())
        try:
            while True:
                done, _ = await asyncio.wait({task}, timeout=max(0.0, deadline - loop.time()))
                if done:
                    return task.result()
                if loop.time() >= deadline:
                    raise asyncio.TimeoutError(f"transport={name} dial timed out after {budget}s")
        finally:
            self._dial_bump = None
            if not task.done():
                task.cancel()
                try:
                    await task
                except BaseException:  # noqa: BLE001 - the cancelled dial's own exit
                    pass

    async def _connect(self) -> Wire:
        if not self.api_key:
            raise ProtocolError("no API key: pass api_key= or set URUN_API_KEY")
        dialers = {"quic": self._dial_quic, "webrtc": self._dial_webrtc}
        for name in self._transport_order():
            if name == "ws":
                log.info("[sense] transport=ws")
                return await self._dial_ws()
            try:
                wire = await self._dial_within_budget(name, dialers[name])
            except Exception as exc:
                if self.transport != "auto" or self._closed:
                    raise
                log.info(
                    "[sense] transport=%s failed (%s: %s) — falling back",
                    name,
                    type(exc).__name__,
                    exc,
                )
                continue
            log.info("[sense] transport=%s live", name)
            return wire
        raise SenseUnavailable("no usable transport (auto order exhausted)")

    async def _send(self, wire, payload: dict) -> None:
        async with self._out_lock:
            await wire.send(payload)

    async def _hello(self, wire) -> None:
        await self._send(wire, self._session_update())
        if self._transcript:
            await self._send(wire, self._text_item(self._transcript))

    async def _open_turn(self, wire, *, audio_pending: bool) -> None:
        # The commit must follow buffered audio — an empty commit is refused
        # (empty_buffer) and the turn opens with no audio bound. Later appends sit in
        # the held buffer and waves answer with NO audio at all. The turn
        # opens on the first media item: [append] -> commit -> response.create;
        # further appends ride live.
        if audio_pending:
            await self._send(wire, {"type": "input_audio_buffer.commit"})
        await self._send(
            wire,
            {
                "type": "response.create",
                "response": {
                    "instructions": json.dumps(self._envelope()),
                    "max_output_tokens": TURN_TOKEN_BUDGET,
                },
            },
        )
        self._turn_open = True

    def _barge_in(self) -> None:
        """ctx cancel / barge-in: preempt the active turn's cadence."""
        wire, loop = self._wire, self._loop
        if wire is None or wire.closed or loop is None or not loop.is_running():
            return
        self._last_activity = time.monotonic()
        loop.create_task(self._send(wire, {"type": "response.cancel"}))

    # -- wave assembly --------------------------------------------------------

    def _protocol_error(self, exc: ProtocolError) -> None:
        self.stats.protocol_errors += 1
        log.error("[sense] PROTOCOL ERROR: %s", exc)

    def _feed_line(self, asm: WaveAssembler, line: str) -> Wave | None:
        try:
            return asm.feed_line(line)
        except ProtocolError as exc:
            self._protocol_error(exc)
            return None

    def _flush(self, asm: WaveAssembler, kind: str) -> Wave | None:
        try:
            return asm.flush(kind=kind)
        except ProtocolError as exc:
            self._protocol_error(exc)
            return None

    # -- the wire loop ----------------------------------------------------------

    def _ensure_drive(self) -> asyncio.Task | None:
        """Start the ONE session drive (dial + cadence + wave assembly), unless
        it is already running or the session is closed. Whoever needs the
        session alive — :meth:`attach` (so handlers fire without a run loop)
        or :meth:`run` (the wave iterator) — starts it; the second caller is a
        no-op. Waves land in ``_wave_q``; handlers fire in :meth:`_accept`
        either way."""
        if self._drive_task is not None or self._closed:
            return self._drive_task
        self._wake = asyncio.Event()
        self._loop = asyncio.get_running_loop()
        sender = self._loop.create_task(self._sender())
        presence = self._loop.create_task(self._presence_loop())
        self._drive_task = self._loop.create_task(
            self._drive(sender, presence), name="sense-drive"
        )
        return self._drive_task

    async def _drive(self, sender: asyncio.Task, presence: asyncio.Task) -> None:
        """The session's drive: connect, register questions, keep a cadence
        turn open, and assemble waves into ``_wave_q`` (handlers fire in
        :meth:`_accept`). Runs until :meth:`close`; a lane death reconnects
        fresh — paced by the young-death ladder: a wire that lived resets the
        ladder, a wire that died young backs off (jittered exponential,
        bounded) and past the bound the drive ends fatally instead of
        storming the hub; a fatal error (out of credits, the young-death
        bound) surfaces through :meth:`run`."""
        try:
            while not self._closed:
                lane_dead = False
                cause = ""
                try:
                    await self._serve_once()
                except _LaneDead as dead:
                    lane_dead = True
                    cause = str(dead)
                if self._closed:
                    break
                # The lane is gone and a fresh dial follows (or, at the young-
                # death bound below, a redial_failed).
                code, reason = self._last_close
                self.stats.reconnects += 1
                if self._lane_ended_at is None:  # a lane that never answered keeps the outage's start
                    self._lane_ended_at = time.monotonic()
                self._emit(
                    type="lane_ended",
                    code=None if code is None else str(code),
                    message=reason or cause or None,
                    self_heal=cause == "response_in_progress",
                )
                # A connection cycle just ended. A wire that went live and
                # died within YOUNG_WIRE_S is churn (relay/GS restart, an
                # adapter refusing us), not a fresh start: back off.
                young = (
                    self._connected_at is not None
                    and time.monotonic() - self._connected_at < YOUNG_WIRE_S
                )
                if young:
                    self._young_deaths += 1
                    if self._young_deaths >= MAX_CONSECUTIVE_YOUNG_DEATHS:
                        raise SenseUnavailable(
                            f"the wire died young {self._young_deaths}x in a row — "
                            "the session appears ended by the hub"
                        )
                    await self._redial_backoff()
                else:
                    self._young_deaths = 0
                    self._redial_delay = 0.0
                    if lane_dead:
                        # An old wire's death is an explicit session_gone:
                        # reconnect immediately, no backoff (TS parity).
                        log.warning("[sense] session_gone — reconnecting fresh")
        except Exception as exc:
            self._fatal = exc  # surfaces through run(); handlers stop here
            self._emit(type="redial_failed", code=getattr(exc, "code", None), message=str(exc))
        finally:
            await self._reap(sender, presence)

    async def _redial_backoff(self) -> None:
        """Jittered exponential backoff after a young wire death: base 1 s,
        doubling, capped at ``RETRY_CAP_S``; jittered so co-tenants do not
        retry in lockstep."""
        delay = max(self._redial_delay, REDIAL_BASE_S)
        self._redial_delay = min(delay * 2, RETRY_CAP_S)
        delay *= 0.5 + random.random()  # ±50% jitter
        code, reason = self._last_close
        log.warning(
            "[sense] wire died young (close_code=%s reason=%r, %d in a row) — redialing in %.1fs",
            code,
            reason,
            self._young_deaths,
            delay,
        )
        await asyncio.sleep(delay)

    async def _serve_once(self) -> None:
        """One connect → hello → wire-loop cycle. Raises ``_LaneDead`` when
        the session is gone (the drive reconnects fresh); any other error
        escapes to :meth:`_drive` as fatal."""
        self._turn_open = False
        wire = await self._connect()
        self._wire = wire
        self._connected_at = time.monotonic()
        self._muted_keepalive.clear()  # new connection: the adapter may speak them now
        self._wake_up()  # the sender may hold queued audio
        try:
            # A fresh server session: it says anew what its running turn takes, gets the
            # whole set as a new revision, and no wave of an older one can still arrive.
            self._live_questions = False
            self._live_text = False
            self._qrev.reset(self.questions)
            await self._hello(wire)
            asm = WaveAssembler(self._qrev)
            asm.on_decision = self._count_decision
            asm.on_refused = self._on_questions_refused
            self._line_buf = ""
            async for wave in self._run_wire_loop(asm, wire):
                self._queue_wave(wave)
        finally:
            self._live = False
            self._last_close = (getattr(wire, "close_code", None), getattr(wire, "close_reason", None))
            self._wire = None
            try:
                await wire.close()
            except Exception:
                pass

    async def _reap(self, sender: asyncio.Task, presence: asyncio.Task) -> None:
        """Cancel and settle the drive's support tasks, then send the queue
        sentinel that ends any run() consumer."""
        pumps, self._pumps = self._pumps, []
        for t in pumps:
            t.cancel()
        sender.cancel()
        presence.cancel()
        self._wake = None
        for t in [*pumps, sender, presence]:
            try:
                await t
            except (asyncio.CancelledError, Exception):
                pass
        self._queue_wave(None)  # sentinel: end any run() consumer

    def _queue_wave(self, wave: Wave | None) -> None:
        """Hand a wave to run() consumers (drop-oldest at 512); ``None`` is
        the end sentinel. Handlers have already fired in :meth:`_accept`."""
        if self._wave_q.full():
            try:
                self._wave_q.get_nowait()
            except asyncio.QueueEmpty:
                pass
        self._wave_q.put_nowait(wave)

    async def run(self) -> AsyncIterator[Wave]:
        """Iterate the session's waves. Starts the ONE session drive if
        :meth:`attach` has not already (attach starts it too, so handler-only
        apps never need run(); whoever is first dials). Stream inputs in with
        :meth:`attach` — the one canonical input path."""
        if self._closed:
            return
        self._ensure_drive()
        while True:
            wave = await self._wave_q.get()
            if wave is None:
                if self._fatal is not None:
                    raise self._fatal
                return
            yield wave

    async def _run_wire_loop(self, asm: WaveAssembler, wire) -> AsyncIterator[Wave]:
        """Consume wire messages until the lane ends; yield assembled waves."""
        while not self._closed:
            msg = await wire.receive()
            if msg is None:  # wire closed
                if wire.close_code == 1011:
                    # A credits cut closes 1011 with the reason carrying the
                    # verdict; that is an end, not a reconnect (never _LaneDead).
                    if getattr(wire, "close_reason", None) in (
                        "insufficient_credits",
                        "credits_exhausted",
                    ):
                        raise OutOfCreditsError()
                    raise _LaneDead()
                return  # stream ended; reconnect below
            try:
                data = json.loads(msg)
            except ValueError:
                data = None
            if isinstance(data, dict) and "type" in data:
                async for wave in self._handle_wire_event(asm, data, wire):
                    yield wave
            else:
                self._line_buf += msg
            self._check_line_buf()
            async for wave in self._drain_line_buf(asm):
                yield wave

    def _check_line_buf(self) -> None:
        """Bound the partial-line buffer: a server that streams without
        newlines is a protocol error, not a reason to grow memory forever."""
        tail = self._line_buf.rsplit("\n", 1)[-1]
        # Cheap char-count pre-check; a str char is at most 4 UTF-8 bytes.
        if len(tail) * 4 > MAX_LINE_BYTES and len(tail.encode("utf-8", "replace")) > MAX_LINE_BYTES:
            self._line_buf = self._line_buf[: len(self._line_buf) - len(tail)]
            self._protocol_error(
                ProtocolError(f"decision line exceeds {MAX_LINE_BYTES} bytes; discarded")
            )

    async def _handle_wire_event(self, asm: WaveAssembler, data: dict, wire) -> AsyncIterator[Wave]:
        """Dispatch one JSON wire event on its ``type``."""
        kind = data["type"]
        if kind in ("response.output_text.delta", "response.text.delta"):
            self._line_buf += str(data.get("delta") or "")
        elif kind in _RESPONSE_TERMINALS:
            # ALL five are terminals (OpenAI Realtime wire contract). An
            # unhandled `response.incomplete` (the member ends a long-lived
            # cadence response at its 300 s lifetime bound with status
            # incomplete, lax prod 2026-11-20) left the turn open forever:
            # the run loop never re-opened, the server had no open response
            # to put waves into, and the session sat silent with the socket
            # healthy — no error event, nothing to redial on.
            async for wave in self._complete_turn(asm):
                yield wave
            self._turn_open = False
        elif kind == "error":
            await self._handle_wire_error(asm, data, wire)
        elif kind == "session.queued":
            # The WS lane's queue status (a QUIC/WebRTC dial reports its 202s
            # through _call_queued): the app sees where the dial stands.
            self._emit(**data)
        elif kind in _SESSION_INFO:
            self._read_capabilities(data)
        # everything else (response.created, ...) is ignored

    def _read_capabilities(self, data: dict) -> None:
        """Read what the server's running turn takes: question changes and typed text."""
        session = data.get("session")
        inputs = session.get("input_modalities") if isinstance(session, dict) else None
        if isinstance(inputs, list):
            self._live_questions = "questions" in inputs
            self._live_text = "text" in inputs

    def _on_questions_refused(self, rev: int | None, message: str | None) -> None:
        """The server refused a question revision: it keeps the previous one,
        so the registry rolls back to it and the revision's latches fail."""
        self.stats.errors += 1
        rev = self._qrev.rev if rev is None else rev
        message = message or f"question revision {rev} refused"
        kept = self._qrev.refuse(rev, ProtocolError(f"question_invalid: {message}"))
        if kept is not None:
            self.questions = list(kept)
        log.error("[sense] question revision %s refused: %s", rev, message)

    async def _complete_turn(self, asm: WaveAssembler) -> AsyncIterator[Wave]:
        """Flush any pending decision line, then every wave the assembler still holds."""
        if self._line_buf.strip():
            wave = self._feed_line(asm, self._line_buf)
            self._line_buf = ""
            if wave is not None:
                self._accept(wave)
                yield wave
        for kind in WAVE_KINDS:
            wave = self._flush(asm, kind)
            if wave is not None:
                self._accept(wave)
                yield wave

    async def _handle_wire_error(self, asm: WaveAssembler, data: dict, wire) -> None:
        """Handle an error event from the server. Raises ``_LaneDead`` on session_gone."""
        err = data.get("error") or {}
        code = err.get("code") if isinstance(err, dict) else None
        if code == "insufficient_credits":
            # Terminal (wire contract): ONE error event, then close 1011.
            # Propagates out of run() — no reconnect; only a top-up helps.
            self.stats.errors += 1
            message = err.get("message") if isinstance(err, dict) else None
            raise OutOfCreditsError(
                str(message) if message else "the organization is out of credits — top up to continue"
            )
        if code in ("empty_buffer", "audio_input_transcript_unavailable"):
            return  # benign (§5.1, §7): no ASR leg; the model still hears audio
        if code == "buffer_full":
            await self._send(wire, {"type": "input_audio_buffer.commit"})
            return
        if code == "session_gone":
            raise _LaneDead("session_gone")
        if code == "unknown_event":
            # An adapter that doesn't speak our keepalive events rejects each
            # one once and only once matters: the first rejection mutes that
            # event type for the rest of the connection. Benign — liveness
            # still comes from audio frames — so: debug log, no stats.errors,
            # no turn reopen, and the muted type is never sent again.
            message = err.get("message") if isinstance(err, dict) else ""
            match = _UNKNOWN_EVENT_RE.search(str(message))
            event = match.group(1) if match is not None else None
            if event is not None and event in _KEEPALIVE_EVENTS:
                self._muted_keepalive.add(event)
                log.debug(
                    "[sense] adapter does not support keepalive event %s; muted for this connection",
                    event,
                )
                return
        if code == "response_in_progress":
            # A cancelled cadence turn the server never settles bricks the
            # lane: every reopened turn is refused with response_in_progress
            # and commits bind nothing (empty_buffer) — TS self-heals by
            # dropping the wire after 3 refusals; here a single refusal
            # reconnects fresh, which is the same recovery one step sooner
            # and keeps the loop from hammering response.create (no 2 s
            # backoff on this lane).
            raise _LaneDead("response_in_progress")
        self.stats.errors += 1
        log.warning("[sense] lane error: %s", err)
        self._turn_open = False

    async def _drain_line_buf(self, asm: WaveAssembler) -> AsyncIterator[Wave]:
        """Split complete newline-delimited lines off the buffer, yield waves."""
        while "\n" in self._line_buf:
            line, self._line_buf = self._line_buf.split("\n", 1)
            wave = self._feed_line(asm, line)
            if wave is not None:
                self._accept(wave)
                yield wave

    def _count_decision(self) -> None:
        self.stats.decisions += 1

    def keepalive(self) -> None:
        """App-level presence assertion: refreshes the activity window without
        a media payload. Call this when the app is alive but sending nothing."""
        self._last_activity = time.monotonic()

    async def _presence_loop(self) -> None:
        """Send ``{"type": "session.presence"}`` every cadence while the app is
        active (inside the idle window); the idle lapse stops the frames."""
        while not self._closed:
            wire = self._wire
            if (
                wire is not None
                and not wire.closed
                and "session.presence" not in self._muted_keepalive
                and time.monotonic() - self._last_activity < PRESENCE_IDLE_S
            ):
                try:
                    await self._send(wire, {"type": "session.presence"})
                except Exception:
                    pass  # a failed presence frame rides the next tick; the wire loop owns reconnects
            await asyncio.sleep(PRESENCE_CADENCE_S)

    async def _tell_server_ended(self, wire: Wire | None) -> None:
        """The app said end: tell the server, so the seat frees now instead of
        being held ~120 s for a re-attach. Best effort and bounded; an adapter
        without the verb answers unknown_event to a socket we are closing."""
        if wire is None or wire.closed:
            return
        try:
            await asyncio.wait_for(self._send(wire, {"type": "urun.session.end"}), 1.0)
        except Exception:
            pass

    async def close(self) -> None:
        """Stop streams, tasks, session: cancel every tracked ctx task
        (firing its ``on_cancel`` hook) BEFORE tearing down the wire, so a
        reply never completes after the app believes the session is dead."""
        self._closed = True
        if self._remove_timer is not None:
            self._remove_timer.cancel()
            self._remove_timer = None
        self._qrev.close(ProtocolError("session closed"))
        pumps, self._pumps = self._pumps, []
        for t in pumps:
            t.cancel()
        for key in list(self._ctx._tasks):
            self._ctx.cancel(key, barge_in=False)
        wire, self._wire = self._wire, None
        drive, self._drive_task = self._drive_task, None
        try:
            await self._tell_server_ended(wire)
        finally:
            # Runs even when the caller cancels close() during the send above.
            if drive is not None:
                drive.cancel()
            wake = self._wake
            if wake is not None:
                wake.set()
            if wire is not None:
                try:
                    await wire.close()
                except Exception:
                    pass
            if drive is not None:
                # The drive's own finally reaps pumps/sender/presence and sends
                # the queue sentinel; await it so nothing outlives close().
                try:
                    await drive
                except (asyncio.CancelledError, Exception):
                    pass
