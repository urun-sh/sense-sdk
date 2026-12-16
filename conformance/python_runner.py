#!/usr/bin/env python3
"""Python conformance runner: replays recorded fixtures through the `sense` SDK.

Covers: session event envelope, question registration, wave decoding,
latest()/waves() coalescing, predicate evaluation (and/or/not/comparisons/
between), edge-triggered when(), and the protocol-error contract for
missing answers. Wire-level behavior is additionally covered by the live
examples; this runner is offline and deterministic.
"""

import asyncio
import base64
import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "python"))
from sense import (
    MISS_MS,
    STABLE_WAVES,
    AfterLeaf,
    CheckLeaf,
    Context,
    CoreGroup,
    CoreSpec,
    MachineCore,
    Predicate,
    ProtocolError,
    Question,
    QuestionKind,
    QuestionRevisions,
    Score,
    SenseLeaf,
    Session,
    Wave,
    format_line,
    parse_line,
    session_event,
)

FIXTURES = Path(__file__).resolve().parent / "fixtures"


def load_questions():
    """questions.json keys ARE the names (the map key is the answer key)."""
    raw = json.loads((FIXTURES / "questions.json").read_text())["questions"]
    return [
        Question(
            name=qid,
            kind=QuestionKind(q["type"]),
            instructions=q["instructions"],
            criteria=q.get("criteria"),
        )
        for qid, q in raw.items()
    ]


def ast_from_json(d):  # noqa: PLR0911 - one return per AST node kind
    if "type" in d:  # a subject dict
        return subj_from_json(d)
    if "and" in d:
        return Predicate.all_of(*(ast_from_json(n) for n in d["and"]["of"]))
    if "or" in d:
        return Predicate.any_of(*(ast_from_json(n) for n in d["or"]["of"]))
    if "not" in d:
        return ~ast_from_json(d["not"]["of"])
    if "truthy" in d:
        return Predicate(ast_from_json(d["truthy"]["subject"]))
    if "between" in d:
        b = d["between"]
        return Predicate.between(ast_from_json(b["subject"]), enter=b["enter"], exit=b["exit"])
    return Predicate(d["op"], ast_from_json(d["subject"]), d["value"])


def subj_from_json(d):
    t = d["type"]
    if t == "question":
        return ("q", d["id"], None)
    if t == "p":
        return ("p", d["question"], d.get("option"))
    if t == "top":
        return ("top", d["question"], None)
    if t == "value":
        return ("value", d["question"], None)
    if t == "p_at_least":
        return ("p_at_least", d["question"], d["level"])
    raise AssertionError(f"unknown subject {d}")


class TestSessionEnvelope(unittest.TestCase):
    def test_event_roundtrip(self):
        for raw in ("session.created", "session.ready", "session.closed"):
            ev = session_event(json.loads(json.dumps({"type": raw})))
            self.assertEqual(ev.type, raw)
        ev = session_event({"type": "error", "code": "bad_question", "message": "no"})
        self.assertEqual(ev.type, "error")
        self.assertEqual(ev.code, "bad_question")


class TestWaveDecoding(unittest.TestCase):
    """Decode the recorded waves and assert the shape of every wave."""

    @classmethod
    def setUpClass(cls):
        cls.questions = load_questions()
        cls.waves = [
            Wave.decode(cls.questions, json.loads(line))
            for line in (FIXTURES / "waves.jsonl").read_text().splitlines()
            if line.strip()
        ]

    def test_eight_waves_with_monotonic_t(self):
        self.assertEqual(len(self.waves), 8)
        ts = [w.t_ms for w in self.waves]
        self.assertEqual(ts, sorted(ts))
        self.assertEqual([w.wave_id for w in self.waves], list(range(8)))

    def test_kind_shapes(self):
        for w in self.waves:
            f = w.result("finished")
            self.assertIsInstance(f.value, bool)
            self.assertIsInstance(f.p, float)
            self.assertGreaterEqual(f.confidence, 0.0)
            i = w.result("intent")
            self.assertIn(i.value, ("support", "sales", "other"))
            u = w.result("urgency")
            self.assertIsInstance(u, Score)
            self.assertIn(
                u.top,
                ("routine, can wait", "time sensitive today", "blocking, act now"),
            )
            self.assertAlmostEqual(u.p_at_least(0), 1.0)


class TestPredicates(unittest.TestCase):
    """Per-wave predicate values must match the recorded expectations."""

    def test_cases(self):
        cases = json.loads((FIXTURES / "cases.json").read_text())
        questions = load_questions()
        waves = [
            Wave.decode(questions, json.loads(line))
            for line in (FIXTURES / "waves.jsonl").read_text().splitlines()
            if line.strip()
        ]
        for case in cases["predicate_cases"]:
            with self.subTest(case=case["name"]):
                pred = ast_from_json(case["predicate"])
                got = [pred(w) for w in waves]
                self.assertEqual(got, case["expected"], f"got {got} want {case['expected']}")

    def test_predicate_subjects_cover_the_spec(self):
        # All five subject kinds must appear across the recorded cases.
        text = (FIXTURES / "cases.json").read_text()
        for name in ("question", "p", "top", "value", "p_at_least"):
            self.assertIn(f'"type": "{name}"', text)

    def test_noul_bare_value_is_bool(self):
        questions = load_questions()
        w = Wave.decode(
            questions, json.loads((FIXTURES / "waves.jsonl").read_text().splitlines()[0])
        )
        self.assertIsInstance(w.result("finished").value, bool)
        self.assertIsInstance(w.result("user_speaking").value, bool)


class TestContext(unittest.TestCase):
    """latest/waves/when behavior over the recorded wave stream."""

    @classmethod
    def setUpClass(cls):
        cls.questions = load_questions()
        cls.payloads = [
            json.loads(line)
            for line in (FIXTURES / "waves.jsonl").read_text().splitlines()
            if line.strip()
        ]

    def test_latest_and_waves(self):
        ctx = Context()
        for p in self.payloads:
            ctx._ingest(Wave.decode(self.questions, p))
        self.assertEqual(ctx.latest().wave_id, 7)
        self.assertEqual(len(ctx.waves()), 8)
        # Coalescing: latest-wins within a run of consecutive waves sharing
        # the same argmax values — w2/w3 agree on every argmax, so the run
        # keeps only the LAST wave (w3). 8 -> 7 waves.
        co = ctx.waves(coalesce=True)
        self.assertEqual([w.wave_id for w in co], [0, 1, 3, 4, 5, 6, 7])
        self.assertEqual(ctx.latest().result("intent").value, "support")

    def test_when_fires_on_edges(self):
        ctx = Context()
        fired = []
        ctx.when(Predicate(("q", "finished", None)), lambda ctx: fired.append(ctx.latest().wave_id))
        for p in self.payloads:
            ctx._ingest(Wave.decode(self.questions, p))
        self.assertEqual(fired, [2, 5, 7])

    def test_when_hysteresis(self):
        ctx = Context()
        fired = []
        ctx.when(
            Predicate.between(("p", "finished", None), enter=0.8, exit=0.6),
            lambda ctx: fired.append(ctx.latest().wave_id),
        )
        for p in self.payloads:
            ctx._ingest(Wave.decode(self.questions, p))
        self.assertEqual(fired, [2, 5, 7])

    def test_when_cancellable(self):
        ctx = Context()
        fired = []
        when = ctx.when(
            Predicate(("q", "finished", None)), lambda ctx: fired.append(ctx.latest().wave_id)
        )
        when.cancel()
        for p in self.payloads:
            ctx._ingest(Wave.decode(self.questions, p))
        self.assertEqual(fired, [])

    def test_onwave(self):
        ctx = Context()
        seen = []
        ctx.on_wave(lambda ctx: seen.append(ctx.latest().wave_id))
        for p in self.payloads:
            ctx._ingest(Wave.decode(self.questions, p))
        self.assertEqual(seen, [w.wave_id for w in ctx.waves()])


class TestProtocolErrors(unittest.TestCase):
    def test_missing_answer_raises(self):
        q = load_questions()
        incomplete = json.loads((FIXTURES / "incomplete.json").read_text())
        with self.assertRaises(ProtocolError):
            for w in incomplete["waves"]:
                Wave.decode(q, w)

    def test_unknown_question_raises(self):
        q = load_questions()
        w = json.loads(
            json.dumps(json.loads((FIXTURES / "incomplete.json").read_text())["waves"][0])
        )
        w["results"]["bogus"] = {"kind": "noul", "choice": True}
        with self.assertRaises(ProtocolError):
            Wave.decode(q, w)


class TestSession(unittest.TestCase):
    def test_session_defaults(self):
        s = Session(api_key="sk-test")
        self.assertEqual(s.questions, [])
        self.assertFalse(s._closed)
        self.assertEqual(s.base_url, Session.DEFAULT_BASE_URL)
        self.assertEqual(s.hz, 12.5)

    def test_hz_ceiling(self):
        with self.assertRaises(ValueError):
            Session(api_key="sk-test", hz=25.0)
        with self.assertRaises(ValueError):
            Session(api_key="sk-test", hz=0)

    def test_question_registration_shape(self):
        s = Session(api_key="sk-test")
        q = Question(name="finished", kind=QuestionKind.NOUL, instructions="did they finish?")
        s.set_questions([q])
        self.assertEqual(s.questions, [q])

    def test_streaming_wire_shape(self):
        # REAL wire assertions (protocol.md §2/§4): the session.update
        # instructions envelope the SDK registers, and the
        # input_audio_buffer.append frame a fake lane receives.
        async def go():
            s = Session(api_key="sk-test")
            s.set_questions(
                [
                    Question(name="finished", kind=QuestionKind.NOUL, instructions="did they finish?"),
                    Question(
                        name="intent",
                        kind=QuestionKind.CHOICE,
                        instructions="want?",
                        criteria={"support": "Technical help", "sales": "Buying questions"},
                    ),
                    Question(
                        name="urgency",
                        kind=QuestionKind.SCORE,
                        instructions="how urgent?",
                        criteria=["low — routine", "high — blocking right now"],
                    ),
                ]
            )
            frames = []

            class FakeWS:
                async def send(self, payload):
                    frames.append(payload)

            await s._hello(FakeWS())
            # the session.update envelope: real JSON, real shape — exactly
            # Jev's keys (type/instructions/criteria), nothing invented.
            self.assertEqual(frames[0]["type"], "session.update")
            env = json.loads(frames[0]["session"]["instructions"])
            self.assertEqual(env["hz"], s.hz)
            fin = env["questions"]["finished"]
            self.assertEqual(sorted(fin.keys()), ["instructions", "type"])
            self.assertEqual(fin["type"], "noul")
            intent = env["questions"]["intent"]
            self.assertEqual(
                intent,
                {
                    "type": "choice",
                    "instructions": "want?",
                    "criteria": {"support": "Technical help", "sales": "Buying questions"},
                },
            )
            self.assertEqual(
                env["questions"]["urgency"],
                {
                    "type": "score",
                    "instructions": "how urgent?",
                    "criteria": ["low — routine", "high — blocking right now"],
                },
            )
            # the input_audio_buffer.append frame a fake lane receives for one
            # PCM16 chunk (no commit, no response.create while the turn is open)
            s._turn_open = True
            s._audio_in.push(b"\x00\x00")
            frames.clear()
            ok = await s._drain_outbound(FakeWS())
            self.assertTrue(ok)
            self.assertEqual(len(frames), 1)
            self.assertEqual(frames[0]["type"], "input_audio_buffer.append")
            self.assertEqual(frames[0]["audio"], base64.b64encode(b"\x00\x00").decode())
            self.assertNotIn("sample_rate", frames[0])
            self.assertNotIn("source", frames[0])

        asyncio.run(go())


# -- plan lines (grammar rev 9) ------------------------------------------------


class TestLines(unittest.TestCase):
    def test_fixture(self):
        cases = json.loads((FIXTURES / "lines.json").read_text())["cases"]
        for c in cases:
            with self.subTest(src=c["src"]):
                line = parse_line(c["src"])
                if c.get("error"):
                    self.assertIsInstance(line, str)
                    continue
                self.assertEqual(line, c["line"])
                self.assertEqual(format_line(line), c["text"])
                self.assertEqual(parse_line(c["text"]), line)


# -- question-set revisions ----------------------------------------------------

#: The fixture's error codes, as the Python SDK words them (its ProtocolError has no code).
REVISION_ERRORS = {"missing_answer": "missing answer", "unknown_question": "unknown question"}


def revision_question(name):
    return Question(name, QuestionKind.NOUL, instructions=f"{name}?")


def revision_step(test, revs, s, wave_id):
    if "commit" in s:
        revs.commit([revision_question(n) for n in s["commit"]])
    if "refuse" in s:
        revs.refuse(s["refuse"], ProtocolError("refused"))
        test.assertEqual([q.name for q in revs.current], s["current"])
    if "wave" not in s:
        return
    answer = {"choice": True, "probabilities": {"true": 0.9, "false": 0.1}, "confidence": 0.9}
    payload = {"wave_id": wave_id, "t_ms": 0, "results": {qid: answer for qid in s["wave"]}}
    if "error" in s:
        with test.assertRaisesRegex(ProtocolError, REVISION_ERRORS[s["error"]]):
            revs.decode(payload, s.get("rev"))
        return
    revs.decode(payload, s.get("rev"))
    test.assertEqual([q.name for q in revs.answered], s["answered"])


class TestRevisions(unittest.TestCase):
    def test_fixture(self):
        cases = json.loads((FIXTURES / "revisions.json").read_text())["cases"]
        for c in cases:
            with self.subTest(name=c["name"]):
                revs = QuestionRevisions([revision_question(n) for n in c["initial"]])
                for i, s in enumerate(c["steps"]):
                    revision_step(self, revs, s, i)


# -- the state machine core ----------------------------------------------------


def core_node(g, checks):
    if "check" in g:
        leaf = CheckLeaf(g.get("stable", 1), g["check"])
        checks.setdefault(g["check"], []).append(leaf)
        return leaf
    if "sense" in g:
        qid = g["sense"]

        def test(wave):
            v = wave.get(qid) if isinstance(wave, dict) else None
            return v if isinstance(v, bool) else None

        return SenseLeaf(g.get("via", "sense"), test, g.get("stable", STABLE_WAVES), qid)
    if "after" in g:
        return AfterLeaf(g["after"] * 1000, f"after {g['after']}s")
    if "not" in g:
        return CoreGroup("not", (core_node(g["not"], checks),))
    kind = "all" if "all" in g else "any"
    return CoreGroup(kind, tuple(core_node(x, checks) for x in g[kind]))


class Replay:
    """The core's hooks, recording what the fixture compares."""

    def __init__(self):
        self.events = []
        self.run_id = 0
        self.checks = {}
        self.core = MachineCore(self, miss_ms=MISS_MS, now=0)

    def run(self, run_id, act, info):
        self.run_id = run_id
        self.events.append({"type": "run", "act": act, "from": info["from"], "to": info["to"]})

    def abort(self, _run_id):
        self.events.append({"type": "abort"})

    def miss(self, _event):
        pass

    def event(self, event):
        if event["type"] != "armed":
            self.events.append(event)

    def add(self, s):
        a = s["add"]
        guard = core_node(a["when"], self.checks) if a["when"] else None
        spec = CoreSpec(
            from_state=None if a["from"] in ("any", "any!") else a["from"],
            guard=guard,
            to=a["to"],
            label=a["label"],
            interrupt=a["from"] == "any!",
            act=a["label"],
            acts=a["acts"],
        )
        self.core.add(spec, s["t"])

    def read(self, s):
        for name, v in s["read"].items():
            for leaf in self.checks.get(name, []):
                self.core.read(leaf, v)


#: Each step key's effect on a replay.
MACHINE_STEPS = {
    "add": Replay.add,
    "read": Replay.read,
    "wave": lambda r, s: r.core.wave(s["wave"]),
    "done": lambda r, s: r.core.done(r.run_id, s["t"]),
    "fail": lambda r, s: r.core.done(r.run_id, s["t"], s["fail"]),
    "action": lambda r, s: r.core.queue_action("action", s["action"]["enter"], s["t"]),
    "at": lambda r, s: r.core.at(s["at"], s["t"]),
    "remove": lambda r, s: r.core.remove(s["remove"], s["t"]),
    "clear": lambda r, s: r.core.clear(s["t"]),
    "finish": lambda r, s: r.core.finish(s["t"]),
    "touch": lambda r, s: r.core.touch(s["t"]),
    "changed": lambda r, _s: r.core.changed(),
    "step": lambda _r, _s: None,
}


class TestMachine(unittest.TestCase):
    def test_fixture(self):
        cases = json.loads((FIXTURES / "machine.json").read_text())["cases"]
        for c in cases:
            with self.subTest(name=c["name"]):
                replay = Replay()
                for s in c["steps"]:
                    for key in s:
                        if key != "t":
                            MACHINE_STEPS[key](replay, s)
                    replay.core.step(s["t"])
                self.assertEqual(replay.events, c["events"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
