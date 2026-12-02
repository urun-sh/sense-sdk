"""Compiled side questions (docs/side-questions.md): the loader, the
combiner, the gate, and the session wiring over the fake lane. The artifact
format v1 contract is normative; these tests pin it."""

import asyncio
import hashlib
import json
import math

import pytest
from aiohttp import WSMsgType, web
from sense import (
    Predicate,
    ProtocolError,
    Question,
    QuestionKind,
    Session,
    SideQuestionsError,
    Wave,
)
from sense._sideq import instructions_fingerprint, load, loads

CORE_INSTRUCTIONS = "Has the speaker finished their thought?"
CORE_SHA = instructions_fingerprint(CORE_INSTRUCTIONS)


def artifact(**over):
    doc = {
        "v": 1,
        "model": "sense-latest:bf16",
        "core": {"name": "finished", "kind": "noul", "instructions_sha256": CORE_SHA},
        "side": [
            {"name": "mentions_a_time", "kind": "noul", "instructions": "Does the caller name a time?", "weight": 0.83},
            {"name": "starts_goodbye", "kind": "noul", "instructions": "Does the caller say goodbye?", "weight": 0.61},
        ],
        "bias": -0.40,
        "gate": {"mode": "band", "lo": 0.35, "hi": 0.65},
        "score": {"n_train": 0, "n_heldout": 0, "baseline": 0.0, "combined": 0.0, "fit_at": "2026-12-02T00:00:00Z"},
    }
    doc.update(over)
    return doc


def _write(tmp_path, doc, name="finished.json"):
    p = tmp_path / name
    p.write_text(json.dumps(doc))
    return str(p)


# ---------------------------------------------------------------------------
# loader
# ---------------------------------------------------------------------------


def test_fingerprint_is_sha256_of_the_instructions_string():
    assert instructions_fingerprint(CORE_INSTRUCTIONS) == hashlib.sha256(
        CORE_INSTRUCTIONS.encode("utf-8")
    ).hexdigest()


def test_loader_happy_path(tmp_path):
    program = load(_write(tmp_path, artifact()))
    assert program.core_name == "finished"
    assert program.bias == -0.40
    assert program.gate.mode == "band" and program.gate.lo == 0.35 and program.gate.hi == 0.65
    assert [s.weight for s in program.sides] == [0.83, 0.61]
    assert [s.name for s in program.sides] == ["mentions_a_time", "starts_goodbye"]
    assert program.wire_name(0) == "sq.finished.0"
    assert program.wire_name(1) == "sq.finished.1"
    # score is informational only: loaded, never acted on
    assert program.mismatch(Question(name="finished", kind=QuestionKind.NOUL, instructions=CORE_INSTRUCTIONS), "sense-latest:bf16") is None


def test_loader_missing_file_names_the_path(tmp_path):
    with pytest.raises(SideQuestionsError, match=r"not found: .*nope\.json"):
        load(str(tmp_path / "nope.json"))


def test_loader_bad_v(tmp_path):
    with pytest.raises(SideQuestionsError, match=r"^v must be 1"):
        loads(json.dumps(artifact(v=2)))
    with pytest.raises(SideQuestionsError, match=r"^v must be 1"):
        loads(json.dumps({k: v for k, v in artifact().items() if k != "v"}))


def test_loader_rejects_choice_and_score_cores():
    with pytest.raises(SideQuestionsError, match=r'core\.kind must be "noul"'):
        loads(json.dumps(artifact(core={"name": "intent", "kind": "choice", "instructions_sha256": CORE_SHA})))
    with pytest.raises(SideQuestionsError, match=r'core\.kind must be "noul"'):
        loads(json.dumps(artifact(core={"name": "urgency", "kind": "score", "instructions_sha256": CORE_SHA})))


def test_loader_rejects_non_noul_sides():
    doc = artifact(side=[
        {"name": "a", "kind": "noul", "instructions": "a?", "weight": 1.0},
        {"name": "b", "kind": "choice", "instructions": "b?", "weight": 1.0},
    ])
    with pytest.raises(SideQuestionsError, match=r'side\[1\]\.kind must be "noul"'):
        loads(json.dumps(doc))


def test_loader_fingerprint_mismatch_is_reported():
    program = loads(json.dumps(artifact()))
    q = Question(name="finished", kind=QuestionKind.NOUL, instructions="A different question entirely")
    assert "core.instructions_sha256 mismatch" in program.mismatch(q, "sense-latest:bf16")


def test_loader_applicability_name_kind_and_model():
    program = loads(json.dumps(artifact(model="sense-latest:bf16")))
    other = Question(name="other", kind=QuestionKind.NOUL, instructions=CORE_INSTRUCTIONS)
    assert "core.name" in program.mismatch(other, "sense-latest:bf16")
    choice = Question(name="finished", kind=QuestionKind.CHOICE, instructions=CORE_INSTRUCTIONS, criteria={"a": "A"})
    assert "not noul" in program.mismatch(choice, "sense-latest:bf16")
    assert "does not match the session model" in program.mismatch(
        Question(name="finished", kind=QuestionKind.NOUL, instructions=CORE_INSTRUCTIONS), "sense-latest:bf32"
    )


def test_loader_side_bounds():
    with pytest.raises(SideQuestionsError, match=r"^side must have"):
        loads(json.dumps(artifact(side=[])))
    with pytest.raises(SideQuestionsError, match=r"must have 1\.\.16"):
        loads(json.dumps(artifact(side=[{"name": f"s{i}", "kind": "noul", "instructions": f"s{i}?", "weight": 0.1} for i in range(17)])))


def test_loader_rejects_bad_side_fields():
    with pytest.raises(SideQuestionsError, match=r"side\[0\]\.weight must be a finite number"):
        loads(json.dumps(artifact(side=[{"name": "a", "kind": "noul", "instructions": "a?", "weight": "high"}])))
    with pytest.raises(SideQuestionsError, match=r"side\[0\]\.weight must be a finite number"):
        loads(json.dumps(artifact(side=[{"name": "a", "kind": "noul", "instructions": "a?", "weight": None}])))
    with pytest.raises(SideQuestionsError, match=r"side\[0\]\.instructions"):
        loads(json.dumps(artifact(side=[{"name": "a", "kind": "noul", "instructions": "", "weight": 1.0}])))
    with pytest.raises(SideQuestionsError, match=r"side\[1\]\.name collides"):
        loads(json.dumps(artifact(side=[
            {"name": "same", "kind": "noul", "instructions": "a?", "weight": 1.0},
            {"name": "same", "kind": "noul", "instructions": "b?", "weight": 1.0},
        ])))
    with pytest.raises(SideQuestionsError, match=r"side\[0\]\.criteria"):
        loads(json.dumps(artifact(side=[{"name": "a", "kind": "noul", "instructions": "a?", "weight": 1.0, "criteria": {"yes": "y"}}])))


def test_loader_rejects_bad_bias_and_gate():
    with pytest.raises(SideQuestionsError, match=r"^bias must be a finite number"):
        loads(json.dumps(artifact(bias="low")))
    with pytest.raises(SideQuestionsError, match=r'^gate\.mode must be "always" or "band"'):
        loads(json.dumps(artifact(gate={"mode": "sometimes"})))
    with pytest.raises(SideQuestionsError, match=r"band mode needs"):
        loads(json.dumps(artifact(gate={"mode": "band"})))
    with pytest.raises(SideQuestionsError, match=r"band mode needs"):
        loads(json.dumps(artifact(gate={"mode": "band", "lo": 0.65, "hi": 0.35})))
    with pytest.raises(SideQuestionsError, match=r"band mode needs"):
        loads(json.dumps(artifact(gate={"mode": "band", "lo": 0.0, "hi": 1.5})))
    # always mode ignores lo/hi presence
    loads(json.dumps(artifact(gate={"mode": "always", "lo": 0.1, "hi": 0.2})))


def test_loader_score_must_be_informational_object():
    with pytest.raises(SideQuestionsError, match=r"^score must be an object"):
        loads(json.dumps(artifact(score="high")))


def test_loader_invalid_json():
    with pytest.raises(SideQuestionsError, match="not valid JSON"):
        loads("{not json")
    with pytest.raises(SideQuestionsError, match="must be a JSON object"):
        loads("[1, 2, 3]")


# ---------------------------------------------------------------------------
# combiner and gate
# ---------------------------------------------------------------------------


def test_combine_hand_computed():
    program = loads(json.dumps(artifact()))
    # sigmoid(-0.40 + logit(0.9) + 0.83*logit(0.8) + 0.61*logit(0.7))
    assert program.combine(0.9, [0.8, 0.7]) == pytest.approx(0.9696665325398381, abs=1e-12)


def test_combine_length_mismatch():
    program = loads(json.dumps(artifact()))
    with pytest.raises(SideQuestionsError, match="2 side probabilities"):
        program.combine(0.9, [0.8])


def test_combine_clamps_inputs_away_from_0_and_1():
    program = loads(json.dumps(artifact()))
    eps = 1e-6
    for p_core in (0.0, 1.0):
        for p_side in (0.0, 1.0):
            p = program.combine(p_core, [p_side, p_side])
            z = -0.40
            z += math.log(max(p_core, eps) / (1 - max(p_core, eps))) if p_core < 0.5 else math.log(
                min(p_core, 1 - eps) / (1 - min(p_core, 1 - eps))
            )
            for w in (0.83, 0.61):
                if p_side < 0.5:
                    z += w * math.log(eps / (1 - eps))
                else:
                    z += w * math.log((1 - eps) / (1 - (1 - eps)))
            assert p == pytest.approx(1 / (1 + math.exp(-z)), abs=1e-12)
            assert 0.0 < p < 1.0


def test_gate_band_passthrough_outside_apply_inside():
    program = loads(json.dumps(artifact()))
    applied, p = program.apply(0.9, [0.8, 0.7])
    assert applied is False and p == 0.9
    applied, p = program.apply(0.1, [0.8, 0.7])
    assert applied is False and p == 0.1
    applied, p = program.apply(0.5, [0.8, 0.7])
    z = -0.40 + 0.83 * math.log(0.8 / 0.2) + 0.61 * math.log(0.7 / 0.3)  # logit(0.5) = 0
    assert applied is True and p == pytest.approx(1 / (1 + math.exp(-z)), abs=1e-12)
    # the band is inclusive: lo and hi apply
    applied, _ = program.apply(0.35, [0.8, 0.7])
    assert applied is True
    applied, _ = program.apply(0.65, [0.8, 0.7])
    assert applied is True


def test_gate_always_applies_every_wave():
    program = loads(json.dumps(artifact(gate={"mode": "always"})))
    for p_core in (0.0, 0.35, 0.9, 1.0):
        applied, p = program.apply(p_core, [0.8, 0.7])
        assert applied is True
        assert 0.0 < p < 1.0


# ---------------------------------------------------------------------------
# wiring over the fake lane
# ---------------------------------------------------------------------------


def dec(qid, t_ms, choice, probs, conf):
    return json.dumps(
        {
            "event": "sense.decision",
            "id": qid,
            "t_ms": t_ms,
            "choice": choice,
            "probabilities": probs,
            "confidence": conf,
        }
    )


def _update_handler(state, delta_lines):
    """A fake lane: records the session.update envelope in ``state`` and
    answers every response.create with ``delta_lines`` (pre-joined)."""

    async def handler(request):
        ws = web.WebSocketResponse()
        await ws.prepare(request)
        async for msg in ws:
            if msg.type is not WSMsgType.TEXT:
                break
            ev = json.loads(msg.data)
            if ev["type"] == "session.update":
                state["update"] = ev
            elif ev["type"] == "response.create":
                await ws.send_json({"type": "response.output_text.delta", "delta": delta_lines})
                await ws.send_json({"type": "response.completed"})
        return ws

    return handler


async def _start_fake(handler):
    app = web.Application()
    app.router.add_get("/v1/realtime", handler)
    runner = web.AppRunner(app)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", 0)
    await site.start()
    return runner, runner.addresses[0][1]


async def _wait_until(condition, attempts=500):
    for _ in range(attempts):
        if condition():
            return
        await asyncio.sleep(0.01)


def _register(s):
    s.set_questions(
        [
            Question(name="finished", kind=QuestionKind.NOUL, instructions=CORE_INSTRUCTIONS),
            Question(name="intent", kind=QuestionKind.CHOICE, instructions="want?", criteria={"support": "Technical help", "other": "Anything else"}),
        ]
    )


def test_wire_program_active_replaces_the_core_result(tmp_path):
    async def go():
        state = {"update": None}
        lines = "\n".join(
            [
                dec("sq.finished.0", 0, "true", {"true": 0.8, "false": 0.2}, 0.9),
                dec("sq.finished.1", 0, "false", {"true": 0.3, "false": 0.7}, 0.9),
                dec("finished", 0, "true", {"true": 0.9, "false": 0.1}, 0.9),
                dec("intent", 0, "other", {"support": 0.3, "other": 0.7}, 0.7),
            ]
        ) + "\n"
        runner, port = await _start_fake(_update_handler(state, lines))
        try:
            s = Session(
                api_key="sk-test",
                base_url=f"http://127.0.0.1:{port}",
                side_questions=_write(tmp_path, artifact(gate={"mode": "always"})),
            )
            _register(s)
            events = []
            s.on_event(events.append)
            fired = []
            s._ctx.when(Predicate(("p", "finished", None)), lambda c: fired.append(round(c.latest().result("finished").p, 6)))
            s._ctx.when(Predicate(("top", "finished", None)), lambda c: fired.append(c.latest().result("finished").top))
            s._ctx.when(s.questions[-1] == "other", lambda c: fired.append("intent-other"))
            got = []
            task = asyncio.ensure_future(_consume(s, got))
            s._audio_in.push(b"\x00\x00" * 48)
            await _wait_until(lambda: len(got) >= 1)
            task.cancel()
            await s.close()

            # The envelope carries the side questions BEFORE the core, with
            # their own instructions; the core entry is unchanged.
            env = json.loads(state["update"]["session"]["instructions"])
            assert list(env["questions"]) == ["sq.finished.0", "sq.finished.1", "finished", "intent"]
            assert env["questions"]["sq.finished.0"] == {
                "type": "noul",
                "instructions": "Does the caller name a time?",
            }
            assert env["questions"]["sq.finished.1"]["instructions"] == "Does the caller say goodbye?"
            assert env["questions"]["finished"] == {"type": "noul", "instructions": CORE_INSTRUCTIONS}
            assert env["hz"] == 12.5

            # The core result was replaced: q.p/q.top see the combined value.
            combined = 1 / (1 + math.exp(-(-0.40 + math.log(0.9 / 0.1) + 0.83 * math.log(0.8 / 0.2) + 0.61 * math.log(0.3 / 0.7))))
            r = got[0].result("finished")
            assert r.p == pytest.approx(combined, abs=1e-12)
            assert r.top == "true" and r.value is True
            assert r.distribution["true"] == pytest.approx(combined, abs=1e-12)
            # side results stay as decoded
            assert got[0].result("sq.finished.0").p == pytest.approx(0.8)
            assert got[0].result("sq.finished.1").value is False
            # predicates saw the combined value
            assert fired == [round(combined, 6), "true", "intent-other"]
            # one event per wave
            ev = [e for e in events if e.type == "side_questions"]
            assert len(ev) == 1
            assert ev[0].raw["applied"] is True
            assert ev[0].raw["n"] == 2
            assert ev[0].raw["p_core"] == pytest.approx(0.9)
            assert ev[0].raw["p"] == pytest.approx(combined, abs=1e-12)
        finally:
            await runner.cleanup()

    asyncio.run(go())


async def _consume(s, got):
    async for w in s.run():
        got.append(w)


def test_wire_gate_band_outside_leaves_the_core_alone(tmp_path):
    async def go():
        state = {"update": None}

        async def handler(request):
            ws = web.WebSocketResponse()
            await ws.prepare(request)
            async for msg in ws:
                if msg.type is not WSMsgType.TEXT:
                    break
                ev = json.loads(msg.data)
                if ev["type"] == "session.update":
                    state["update"] = ev
                elif ev["type"] == "response.create":
                    delta = "\n".join(
                        [
                            dec("sq.finished.0", 0, "true", {"true": 0.9, "false": 0.1}, 0.9),
                            dec("sq.finished.1", 0, "true", {"true": 0.9, "false": 0.1}, 0.9),
                            dec("finished", 0, "true", {"true": 0.9, "false": 0.1}, 0.9),
                            dec("intent", 0, "other", {"support": 0.3, "other": 0.7}, 0.7),
                        ]
                    ) + "\n"
                    await ws.send_json({"type": "response.output_text.delta", "delta": delta})
                    await ws.send_json({"type": "response.completed"})
            return ws

        runner, port = await _start_fake(handler)
        try:
            s = Session(
                api_key="sk-test",
                base_url=f"http://127.0.0.1:{port}",
                side_questions=_write(tmp_path, artifact()),  # band [0.35, 0.65]
            )
            _register(s)
            events = []
            s.on_event(events.append)
            got = []
            task = asyncio.ensure_future(_consume(s, got))
            s._audio_in.push(b"\x00\x00" * 48)
            await _wait_until(lambda: len(got) >= 1)
            task.cancel()
            await s.close()
            # p_core 0.9 is outside [0.35, 0.65]: the core passes through
            r = got[0].result("finished")
            assert r.p == pytest.approx(0.9) and r.top == "true"
            ev = [e for e in events if e.type == "side_questions"]
            assert len(ev) == 1 and ev[0].raw["applied"] is False
            assert ev[0].raw["n"] == 0 and ev[0].raw["p_core"] == pytest.approx(0.9)
            assert ev[0].raw["p"] == pytest.approx(0.9)
        finally:
            await runner.cleanup()

    asyncio.run(go())


def test_wire_default_off_leaves_the_envelope_byte_identical():
    async def capture(explicit_off):
        state = {"instructions": None}

        async def handler(request):
            ws = web.WebSocketResponse()
            await ws.prepare(request)
            async for msg in ws:
                if msg.type is not WSMsgType.TEXT:
                    break
                ev = json.loads(msg.data)
                if ev["type"] == "session.update":
                    state["instructions"] = ev["session"]["instructions"]
                    await ws.send_json({"type": "response.completed"})
            return ws

        runner, port = await _start_fake(handler)
        try:
            s = Session(
                api_key="sk-test",
                base_url=f"http://127.0.0.1:{port}",
                side_questions="off" if explicit_off else None,
            )
            _register(s)
            task = asyncio.ensure_future(_consume(s, []))
            s._audio_in.push(b"\x00\x00" * 48)
            await _wait_until(lambda: state["instructions"] is not None)
            task.cancel()
            await s.close()
        finally:
            await runner.cleanup()
        return state["instructions"]

    async def go():
        plain_env = await capture(False)
        off_env = await capture(True)
        assert plain_env == off_env
        # and it is exactly the pre-side-questions envelope
        expected = {
            "questions": {
                "finished": {"type": "noul", "instructions": CORE_INSTRUCTIONS},
                "intent": {
                    "type": "choice",
                    "instructions": "want?",
                    "criteria": {"support": "Technical help", "other": "Anything else"},
                },
            },
            "hz": 12.5,
        }
        assert off_env == json.dumps(expected)
        assert "sq." not in off_env

    asyncio.run(go())


def test_wire_auto_without_a_file_behaves_as_off(monkeypatch, tmp_path):
    async def go():
        monkeypatch.chdir(tmp_path)
        async def handler(request):
            ws = web.WebSocketResponse()
            await ws.prepare(request)
            async for msg in ws:
                if msg.type is not WSMsgType.TEXT:
                    break
                if json.loads(msg.data)["type"] == "session.update":
                    state["instructions"] = json.loads(msg.data)["session"]["instructions"]
                    await ws.send_json({"type": "response.completed"})
            return ws

        state = {"instructions": None}
        runner, port = await _start_fake(handler)
        try:
            s = Session(api_key="sk-test", base_url=f"http://127.0.0.1:{port}", side_questions="auto")
            _register(s)
            got = []
            task = asyncio.ensure_future(_consume(s, got))
            s._audio_in.push(b"\x00\x00" * 48)
            await _wait_until(lambda: state["instructions"] is not None)
            task.cancel()
            await s.close()
            env = json.loads(state["instructions"])
            assert set(env["questions"]) == {"finished", "intent"}
        finally:
            await runner.cleanup()

    asyncio.run(go())


def test_wire_auto_with_a_matching_file_registers(tmp_path, monkeypatch):
    async def go():
        monkeypatch.chdir(tmp_path)
        (tmp_path / ".sense" / "side-questions").mkdir(parents=True)
        (tmp_path / ".sense" / "side-questions" / "finished.json").write_text(json.dumps(artifact(gate={"mode": "always"})))

        async def handler(request):
            ws = web.WebSocketResponse()
            await ws.prepare(request)
            async for msg in ws:
                if msg.type is not WSMsgType.TEXT:
                    break
                if json.loads(msg.data)["type"] == "session.update":
                    state["instructions"] = json.loads(msg.data)["session"]["instructions"]
                    await ws.send_json({"type": "response.completed"})
            return ws

        state = {"instructions": None}
        runner, port = await _start_fake(handler)
        try:
            s = Session(api_key="sk-test", base_url=f"http://127.0.0.1:{port}", side_questions="auto")
            _register(s)
            got = []
            task = asyncio.ensure_future(_consume(s, got))
            s._audio_in.push(b"\x00\x00" * 48)
            await _wait_until(lambda: state["instructions"] is not None)
            task.cancel()
            await s.close()
            env = json.loads(state["instructions"])
            assert list(env["questions"]) == ["sq.finished.0", "sq.finished.1", "finished", "intent"]
        finally:
            await runner.cleanup()

    asyncio.run(go())


def test_wire_auto_fingerprint_mismatch_registers_nothing(tmp_path, monkeypatch):
    async def go():
        monkeypatch.chdir(tmp_path)
        (tmp_path / ".sense" / "side-questions").mkdir(parents=True)
        bad = artifact(core={"name": "finished", "kind": "noul", "instructions_sha256": "0" * 64})
        (tmp_path / ".sense" / "side-questions" / "finished.json").write_text(json.dumps(bad))

        async def handler(request):
            ws = web.WebSocketResponse()
            await ws.prepare(request)
            async for msg in ws:
                if msg.type is not WSMsgType.TEXT:
                    break
                if json.loads(msg.data)["type"] == "session.update":
                    state["instructions"] = json.loads(msg.data)["session"]["instructions"]
                    await ws.send_json({"type": "response.completed"})
            return ws

        state = {"instructions": None}
        runner, port = await _start_fake(handler)
        try:
            s = Session(api_key="sk-test", base_url=f"http://127.0.0.1:{port}", side_questions="auto")
            _register(s)
            got = []
            task = asyncio.ensure_future(_consume(s, got))
            s._audio_in.push(b"\x00\x00" * 48)
            await _wait_until(lambda: state["instructions"] is not None)
            task.cancel()
            await s.close()
            env = json.loads(state["instructions"])
            assert set(env["questions"]) == {"finished", "intent"}
        finally:
            await runner.cleanup()

    asyncio.run(go())


def test_wire_explicit_path_with_unregistered_core_raises(tmp_path):
    async def go():
        async def handler(request):
            ws = web.WebSocketResponse()
            await ws.prepare(request)
            async for msg in ws:
                if msg.type is not WSMsgType.TEXT:
                    break
            return ws

        runner, port = await _start_fake(handler)
        try:
            s = Session(
                api_key="sk-test",
                base_url=f"http://127.0.0.1:{port}",
                side_questions=_write(tmp_path, artifact(core={"name": "absent", "kind": "noul", "instructions_sha256": CORE_SHA})),
            )
            _register(s)
            with pytest.raises(SideQuestionsError, match="core.name 'absent' is not registered"):
                async for _ in s.run():
                    pass
        finally:
            await runner.cleanup()

    asyncio.run(go())


def test_wire_explicit_path_with_wrong_instructions_sha_raises(tmp_path):
    async def go():
        async def handler(request):
            ws = web.WebSocketResponse()
            await ws.prepare(request)
            async for msg in ws:
                if msg.type is not WSMsgType.TEXT:
                    break
            return ws

        runner, port = await _start_fake(handler)
        try:
            s = Session(
                api_key="sk-test",
                base_url=f"http://127.0.0.1:{port}",
                side_questions=_write(tmp_path, artifact(core={"name": "finished", "kind": "noul", "instructions_sha256": "b" * 64})),
            )
            _register(s)
            with pytest.raises(SideQuestionsError, match="core.instructions_sha256 mismatch"):
                async for _ in s.run():
                    pass
        finally:
            await runner.cleanup()

    asyncio.run(go())


def test_env_supplies_the_default(monkeypatch):
    monkeypatch.delenv("SENSE_SIDE_QUESTIONS", raising=False)
    assert Session(api_key="k").side_questions == "off"
    monkeypatch.setenv("SENSE_SIDE_QUESTIONS", "auto")
    assert Session(api_key="k").side_questions == "auto"
    # the argument wins over the environment
    assert Session(api_key="k", side_questions="off").side_questions == "off"
    assert Session(api_key="k", side_questions="/tmp/prog.json").side_questions == "/tmp/prog.json"
    with pytest.raises(TypeError):
        Session(api_key="k", side_questions=1.5)


def test_auto_without_a_registered_noul_core_logs_once(caplog):
    s = Session(api_key="k", side_questions="auto")
    s.set_questions([Question(name="intent", kind=QuestionKind.CHOICE, instructions="want?", criteria={"a": "A"})])
    caplog.clear()
    with caplog.at_level("INFO", logger="sense"):
        s._envelope()
    env = s._envelope()
    assert set(env["questions"]) == {"intent"}
    assert any("side questions" in r.message for r in caplog.records)
    # resolution is once-only: no second log on the next envelope
    caplog.clear()
    s._envelope()
    assert not caplog.records


def test_protocol_error_when_a_side_answer_is_missing():
    """A wave missing an sq.* answer is a protocol error like any other
    incomplete wave (the completeness invariant), not a silent default."""
    s = Session(api_key="k")
    _register(s)
    program = loads(json.dumps(artifact()))
    s._sideq_program = program
    s._sideq_resolved = True
    s._sideq_register(program, s.questions[0])
    with pytest.raises(ProtocolError, match="missing answer"):
        Wave.decode(
            s.questions,
            {
                "wave_id": 0,
                "t_ms": 0,
                "results": {
                    "sq.finished.0": {"choice": "true", "probabilities": {"true": 0.8, "false": 0.2}, "confidence": 0.9},
                    "sq.finished.1": {"choice": "true", "probabilities": {"true": 0.9, "false": 0.1}, "confidence": 0.9},
                    # "finished" and "intent" are missing
                },
            },
        )
