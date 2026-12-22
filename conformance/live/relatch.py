"""Live acceptance check for question changes (protocol §2.1). Sends media to
Sense and incurs charges: run it only on purpose, with URUN_API_KEY set.

    uv run --project python python conformance/live/relatch.py [--out relatch.jsonl]

One session plays the bundled speech sample on a loop for 40 s, then 20 s of
silence. Two questions answer throughout; a third is added, then removed,
with ``add_question``/``remove_questions``: every 2 s, or once the previous
change has latched and settled, while the audio lasts. For each change it
measures:

- the old-question gap: the longest interval between waves from the change
  until 1 s after its latch settled (questions that stay must keep answering);
- the latch: the time from sending the revision to the first wave that answers
  it, which for an add is the new question's first-answer latency.

It prints p50 and p95 per phase (speech, silence) and change (add, remove).
A server that lists ``"questions"`` in ``input_modalities`` applies changes
without a cancel; otherwise every change is a full re-latch, and the numbers
show it.
"""

import argparse
import array
import asyncio
import json
import statistics
import sys
import time
import wave
from itertools import pairwise
from pathlib import Path

from sense import Question, QuestionKind, Session

SPEECH = Path(__file__).resolve().parents[2] / "examples" / "assets" / "mic-question-48k-mono.wav"
CHUNK_S = 0.04
CHUNK_BYTES = 1920  # 40 ms of 24 kHz PCM16 mono, the SDK's audio format
SPEECH_S, SILENCE_S = 40, 20
TOGGLE_S = 2.0
SETTLE_S = 1.0
LATCH_TIMEOUT_S = 10.0

BASE = [
    Question("speaking", QuestionKind.NOUL, instructions="Is a person speaking in this audio right now?"),
    Question("question", QuestionKind.NOUL, instructions="Is the person asking a question?"),
]
TOGGLED = Question("cheese", QuestionKind.NOUL, instructions="Did the person mention cheese?")


def speech_pcm() -> bytes:
    """The sample at 24 kHz: every other 48 kHz sample, with a 200 ms pause after it."""
    with wave.open(str(SPEECH), "rb") as w:
        if w.getframerate() != 48000 or w.getnchannels() != 1 or w.getsampwidth() != 2:
            raise SystemExit(f"{SPEECH} is not 48 kHz mono PCM16")
        samples = array.array("h", w.readframes(w.getnframes()))
    if sys.byteorder == "big":
        samples.byteswap()
    return samples[::2].tobytes() + b"\0" * 9600


async def audio(speech: bytes, rec: "Recorder"):
    """Real-time audio: speech on a loop, then silence. Its start is the run's media clock."""
    start = rec.audio_start = time.monotonic()
    total = int((SPEECH_S + SILENCE_S) / CHUNK_S)
    for n in range(total):
        await asyncio.sleep(max(0.0, start + n * CHUNK_S - time.monotonic()))
        if n * CHUNK_S < SPEECH_S:
            off = (n * CHUNK_BYTES) % (len(speech) - CHUNK_BYTES)
            yield speech[off : off + CHUNK_BYTES]
        else:
            yield b"\0" * CHUNK_BYTES


def pct(values: list[float], q: float) -> float:
    if len(values) == 1:
        return values[0]
    return statistics.quantiles(values, n=100, method="inclusive")[round(q * 100) - 1]


class Recorder:
    def __init__(self, out) -> None:
        self.out = out
        self.t0 = time.monotonic()
        self.wave_times: list[float] = []
        #: When the audio started: phases and the end of the run count from here.
        self.audio_start: float | None = None

    def media_s(self) -> float:
        """Seconds of audio sent so far."""
        return 0.0 if self.audio_start is None else time.monotonic() - self.audio_start

    def log(self, **row) -> None:
        row["t"] = round((time.monotonic() - self.t0) * 1000)
        self.out.write(json.dumps(row) + "\n")
        self.out.flush()

    def max_gap(self, start: float, end: float) -> float:
        times = [t for t in self.wave_times if start <= t <= end]
        if not times:
            return (end - start) * 1000
        edges = [start, *times, end]
        return max(b - a for a, b in pairwise(edges)) * 1000


async def change(s: Session, rec: Recorder, add: bool, timeout: float) -> dict:
    sent = time.monotonic()
    phase = "speech" if rec.media_s() < SPEECH_S else "silence"
    latch = s.add_question(TOGGLED) if add else s.remove_questions([TOGGLED.name])
    try:
        settled = await asyncio.wait_for(latch, timeout)
        latch_ms = settled.ms
    except Exception as exc:  # a refusal or a timeout is a result here, not a crash
        rec.log(ev="latch_failed", op="add" if add else "remove", error=repr(exc))
        latch_ms = None
    await asyncio.sleep(SETTLE_S)
    gap = rec.max_gap(sent, time.monotonic())
    row = {"ev": "change", "op": "add" if add else "remove", "phase": phase, "latch_ms": latch_ms, "gap_ms": round(gap)}
    rec.log(**row)
    return row


async def run(out) -> list[dict]:
    rec = Recorder(out)
    s = Session()
    s.set_questions(BASE)
    s.attach(audio=audio(speech_pcm(), rec))

    async def read() -> None:
        async for w in s.run():
            rec.wave_times.append(time.monotonic())
            rec.log(ev="wave", ids=sorted(w.results))

    reader = asyncio.create_task(read())
    rows = []
    try:
        await asyncio.wait_for(s.add_questions([]), LATCH_TIMEOUT_S * 3)  # the first wave
        added = False
        total_s = SPEECH_S + SILENCE_S
        # A change needs the media to outlast its latch wait and settle, or its numbers measure the end of the audio.
        while (left := total_s - rec.media_s() - SETTLE_S) > TOGGLE_S:
            sent = time.monotonic()
            rows.append(await change(s, rec, not added, min(LATCH_TIMEOUT_S, left)))
            added = not added
            await asyncio.sleep(max(0.0, sent + TOGGLE_S - time.monotonic()))
    finally:
        reader.cancel()
        await asyncio.gather(reader, return_exceptions=True)
        await s.close()
        rec.log(ev="end", waves=len(rec.wave_times), protocol_errors=s.stats.protocol_errors)
    return rows


def report(rows: list[dict]) -> None:
    print(f"{'phase':8} {'change':7} {'n':>3} {'latch p50':>10} {'latch p95':>10} {'gap p50':>8} {'gap p95':>8}")
    for phase in ("speech", "silence"):
        for op in ("add", "remove"):
            group = [r for r in rows if r["phase"] == phase and r["op"] == op]
            latches = [r["latch_ms"] for r in group if r["latch_ms"] is not None]
            gaps = [r["gap_ms"] for r in group]
            if not gaps:
                continue
            latch = f"{pct(latches, 0.5):>10.0f} {pct(latches, 0.95):>10.0f}" if latches else f"{'-':>10} {'-':>10}"
            print(f"{phase:8} {op:7} {len(group):>3} {latch} {pct(gaps, 0.5):>8.0f} {pct(gaps, 0.95):>8.0f}")
    failed = sum(r["latch_ms"] is None for r in rows)
    if failed:
        print(f"{failed} change(s) never latched (see the log)")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--out", default="relatch.jsonl", help="the event log (JSON lines)")
    args = parser.parse_args()
    with open(args.out, "w", encoding="utf-8") as out:
        rows = asyncio.run(run(out))
    report(rows)


if __name__ == "__main__":
    main()
