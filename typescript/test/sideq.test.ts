/** Compiled side questions (docs/side-questions.md): loader, combiner, gate,
 * and the session wiring over a fake wire. The artifact format v1 contract
 * is normative; these tests pin it. */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Session } from "../src/session.ts";
import type { WireDialer } from "../src/transport.ts";
import { Question } from "../src/question.ts";
import { instructionsFingerprint, parseSideQuestions, loadSideQuestions } from "../src/sideq.ts";
import type { SessionEvent } from "../src/session.ts";
import type { Wave } from "../src/wave.ts";

const CORE_INSTRUCTIONS = "Has the speaker finished their thought?";
const CORE_SHA = "6564235eb9ac347cfe99be1c820622e90af3079a7aa9282591a5c9a3af20370c";

function artifact(over: Record<string, unknown> = {}): string {
  const doc: Record<string, unknown> = {
    v: 1,
    model: "sense-latest:bf16",
    core: { name: "finished", kind: "noul", instructions_sha256: CORE_SHA },
    side: [
      { name: "mentions_a_time", kind: "noul", instructions: "Does the caller name a time?", weight: 0.83 },
      { name: "starts_goodbye", kind: "noul", instructions: "Does the caller say goodbye?", weight: 0.61 },
    ],
    bias: -0.40,
    gate: { mode: "band", lo: 0.35, hi: 0.65 },
    score: { n_train: 0, n_heldout: 0, baseline: 0, combined: 0, fit_at: "2026-12-02T00:00:00Z" },
    ...over,
  };
  return JSON.stringify(doc);
}

function tmpArtifact(name: string, content: string): string {
  const dir = mkdtempSync(join(tmpdir(), "sense-sideq-"));
  const p = join(dir, name);
  writeFileSync(p, content);
  return p;
}

// ---------------------------------------------------------------------------
// fingerprint (cross-runtime: Python hashlib is the reference)
// ---------------------------------------------------------------------------

describe("fingerprint", () => {
  test("matches the known sha256 of the exact instructions string", () => {
    expect(instructionsFingerprint(CORE_INSTRUCTIONS)).toBe(CORE_SHA);
    expect(instructionsFingerprint("finished?")).toBe("fbc295f243fe49dc9f734e26ab91abd4b6fcb2cca3f80c300e4caf481294e956");
  });

  test("sha256Hex matches the classic abc vector", () => {
    expect(instructionsFingerprint("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
});

// ---------------------------------------------------------------------------
// loader
// ---------------------------------------------------------------------------

describe("loader", () => {
  test("happy path", async () => {
    const p = tmpArtifact("finished.json", artifact());
    const program = await loadSideQuestions(p);
    expect(program.coreName).toBe("finished");
    expect(program.bias).toBe(-0.4);
    expect(program.gate).toEqual({ mode: "band", lo: 0.35, hi: 0.65 });
    expect(program.sides.map((s) => s.weight)).toEqual([0.83, 0.61]);
    expect(program.sides.map((s) => s.name)).toEqual(["mentions_a_time", "starts_goodbye"]);
    expect(program.wireName(0)).toBe("sq.finished.0");
    expect(program.wireName(1)).toBe("sq.finished.1");
    expect(
      program.mismatch({ name: "finished", kind: "noul", instructions: CORE_INSTRUCTIONS }, "sense-latest:bf16"),
    ).toBeNull();
  });

  test("missing file names the path", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sense-sideq-"));
    try {
      await expect(loadSideQuestions(join(dir, "nope.json"))).rejects.toThrow("not found");
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  test("bad v", () => {
    expect(() => parseSideQuestions(artifact({ v: 2 }))).toThrow(/^v must be 1/);
    expect(() => parseSideQuestions(JSON.stringify({ core: { name: "finished", kind: "noul", instructions_sha256: CORE_SHA } }))).toThrow(/^v must be 1/);
  });

  test("choice and score cores are an error at load", () => {
    expect(() => parseSideQuestions(artifact({ core: { name: "intent", kind: "choice", instructions_sha256: CORE_SHA } }))).toThrow(/core\.kind must be "noul"/);
    expect(() => parseSideQuestions(artifact({ core: { name: "urgency", kind: "score", instructions_sha256: CORE_SHA } }))).toThrow(/core\.kind must be "noul"/);
  });

  test("non-noul sides are an error", () => {
    const doc = JSON.parse(artifact()) as Record<string, unknown>;
    doc.side = [
      { name: "a", kind: "noul", instructions: "a?", weight: 1 },
      { name: "b", kind: "choice", instructions: "b?", weight: 1 },
    ];
    expect(() => parseSideQuestions(JSON.stringify(doc))).toThrow(/side\[1\]\.kind must be "noul"/);
  });

  test("fingerprint mismatch is reported by mismatch()", () => {
    const program = parseSideQuestions(artifact());
    expect(program.mismatch({ name: "finished", kind: "noul", instructions: "A different question entirely" }, "sense-latest:bf16")).toContain("core.instructions_sha256 mismatch");
  });

  test("applicability: name, kind, and model", () => {
    const program = parseSideQuestions(artifact());
    expect(program.mismatch({ name: "other", kind: "noul", instructions: CORE_INSTRUCTIONS }, "sense-latest:bf16")).toContain("core.name");
    expect(program.mismatch({ name: "finished", kind: "choice", instructions: CORE_INSTRUCTIONS }, "sense-latest:bf16")).toContain("not noul");
    expect(program.mismatch({ name: "finished", kind: "noul", instructions: CORE_INSTRUCTIONS }, "sense-latest:bf32")).toContain("does not match the session model");
  });

  test("side bounds: empty and 17 entries", () => {
    const empty = JSON.parse(artifact()) as Record<string, unknown>;
    empty.side = [];
    expect(() => parseSideQuestions(JSON.stringify(empty))).toThrow(/^side must have/);
    const many = JSON.parse(artifact()) as Record<string, unknown>;
    many.side = Array.from({ length: 17 }, (_, i) => ({ name: `s${i}`, kind: "noul", instructions: `s${i}?`, weight: 0.1 }));
    expect(() => parseSideQuestions(JSON.stringify(many))).toThrow(/must have 1\.\.16/);
  });

  test("bad side fields are named", () => {
    const entry = (weight: unknown) => {
      const doc = JSON.parse(artifact()) as Record<string, unknown>;
      doc.side = [{ name: "a", kind: "noul", instructions: "a?", weight }];
      return JSON.stringify(doc);
    };
    expect(() => parseSideQuestions(entry("high"))).toThrow(/side\[0\]\.weight must be a finite number/);
    expect(() => parseSideQuestions(entry(null))).toThrow(/side\[0\]\.weight must be a finite number/);
    const emptyInstructions = JSON.parse(artifact()) as Record<string, unknown>;
    emptyInstructions.side = [{ name: "a", kind: "noul", instructions: "", weight: 1 }];
    expect(() => parseSideQuestions(JSON.stringify(emptyInstructions))).toThrow(/side\[0\]\.instructions/);
    const collision = JSON.parse(artifact()) as Record<string, unknown>;
    collision.side = [
      { name: "same", kind: "noul", instructions: "a?", weight: 1 },
      { name: "same", kind: "noul", instructions: "b?", weight: 1 },
    ];
    expect(() => parseSideQuestions(JSON.stringify(collision))).toThrow(/side\[1\]\.name collides/);
    const badCriteria = JSON.parse(artifact()) as Record<string, unknown>;
    badCriteria.side = [{ name: "a", kind: "noul", instructions: "a?", weight: 1, criteria: { yes: "y" } }];
    expect(() => parseSideQuestions(JSON.stringify(badCriteria))).toThrow(/side\[0\]\.criteria/);
  });

  test("bias and gate rules", () => {
    expect(() => parseSideQuestions(artifact({ bias: "low" }))).toThrow(/^bias must be a finite number/);
    expect(() => parseSideQuestions(artifact({ gate: { mode: "sometimes" } }))).toThrow(/gate\.mode must be "always" or "band"/);
    expect(() => parseSideQuestions(artifact({ gate: { mode: "band" } }))).toThrow(/band mode needs/);
    expect(() => parseSideQuestions(artifact({ gate: { mode: "band", lo: 0.65, hi: 0.35 } }))).toThrow(/band mode needs/);
    expect(() => parseSideQuestions(artifact({ gate: { mode: "band", lo: 0, hi: 1.5 } }))).toThrow(/band mode needs/);
    // always ignores lo/hi presence
    parseSideQuestions(artifact({ gate: { mode: "always", lo: 0.1, hi: 0.2 } }));
  });

  test("score stays informational", () => {
    expect(() => parseSideQuestions(artifact({ score: "high" }))).toThrow(/^score must be an object/);
    parseSideQuestions(artifact({ score: { anything: 1 } }));
  });

  test("invalid JSON", () => {
    expect(() => parseSideQuestions("{not json")).toThrow(/not valid JSON/);
    expect(() => parseSideQuestions("[1, 2, 3]")).toThrow(/must be a JSON object/);
  });
});

// ---------------------------------------------------------------------------
// combiner and gate
// ---------------------------------------------------------------------------

describe("combiner and gate", () => {
  const program = parseSideQuestions(artifact());

  test("known weights produce the hand-computed p", () => {
    // sigmoid(-0.40 + logit(0.9) + 0.83*logit(0.8) + 0.61*logit(0.7))
    expect(program.combine(0.9, [0.8, 0.7])).toBeCloseTo(0.9696665325398381, 10);
  });

  test("length mismatch is an error", () => {
    expect(() => program.combine(0.9, [0.8])).toThrow(/2 side probabilities/);
  });

  test("inputs are clamped away from 0/1 (finite logits)", () => {
    for (const pCore of [0, 1]) {
      for (const pSide of [0, 1]) {
        const p = program.combine(pCore, [pSide, pSide]);
        expect(Number.isFinite(p)).toBe(true);
        expect(p).toBeGreaterThan(0);
        expect(p).toBeLessThan(1);
      }
    }
  });

  test("band gate passes through outside, applies inside, inclusive bounds", () => {
    expect(program.apply(0.9, [0.8, 0.7])).toEqual([false, 0.9]);
    expect(program.apply(0.1, [0.8, 0.7])).toEqual([false, 0.1]);
    const [applied, p] = program.apply(0.5, [0.8, 0.7]);
    expect(applied).toBe(true);
    expect(p).toBeCloseTo(1 / (1 + Math.exp(0.4 - 0.83 * Math.log(4) - 0.61 * Math.log(7 / 3))), 10);
    expect(program.apply(0.35, [0.8, 0.7])[0]).toBe(true);
    expect(program.apply(0.65, [0.8, 0.7])[0]).toBe(true);
  });

  test("always gate applies every wave", () => {
    const always = parseSideQuestions(artifact({ gate: { mode: "always" } }));
    for (const pCore of [0, 0.35, 0.9, 1]) {
      const [applied, p] = always.apply(pCore, [0.8, 0.7]);
      expect(applied).toBe(true);
      expect(p).toBeGreaterThan(0);
      expect(p).toBeLessThan(1);
    }
  });
});

// ---------------------------------------------------------------------------
// wiring over a fake wire
// ---------------------------------------------------------------------------

class FakeWire {
  sent: unknown[] = [];
  private messageCbs: ((raw: string) => void)[] = [];
  private closeCbs: ((code?: number, reason?: string) => void)[] = [];
  readonly kind = "ws" as const;
  closed = false;
  sendJson(obj: unknown): void {
    this.sent.push(obj);
  }
  onMessage(cb: (raw: string) => void): void {
    this.messageCbs.push(cb);
  }
  onClose(cb: (code?: number, reason?: string) => void): void {
    this.closeCbs.push(cb);
  }
  drop(code: number, reason?: string): void {
    for (const cb of this.closeCbs) cb(code, reason);
  }
  async close(): Promise<void> {
    this.closed = true;
  }
  emit(event: unknown): void {
    for (const cb of this.messageCbs) cb(JSON.stringify(event));
  }
}

function fakeFactory(wires: FakeWire[]): WireDialer {
  return () => {
    const w = new FakeWire();
    wires.push(w);
    return Promise.resolve(w as never);
  };
}

function updateEnvelope(w: FakeWire): Record<string, unknown> | undefined {
  const update = w.sent.find(
    (m) => typeof m === "object" && m !== null && "type" in m && m.type === "session.update",
  ) as { session?: { instructions?: string } } | undefined;
  const s = update?.session?.instructions;
  return typeof s === "string" ? (JSON.parse(s) as Record<string, unknown>) : undefined;
}

const dec = (qid: string, choice: string, probs: Record<string, number>): string =>
  JSON.stringify({ event: "sense.decision", id: qid, t_ms: 0, choice, probabilities: probs, confidence: 0.9 });

describe("side questions wiring: explicit path", () => {
  test("envelope carries sq.* before the core; the core result is replaced", async () => {
    const p = tmpArtifact("finished.json", artifact({ gate: { mode: "always" } }));
    const wires: FakeWire[] = [];
    const s = new Session({
      apiKey: "k",
      questions: [
        new Question({ name: "finished", kind: "noul", instructions: CORE_INSTRUCTIONS }),
        new Question({ name: "intent", kind: "choice", instructions: "want?", criteria: { support: "Technical help", other: "Anything else" } }),
      ],
      sideQuestions: p,
      wireFactory: fakeFactory(wires),
    });
    const events: SessionEvent[] = [];
    s.onEvent((ev) => events.push(ev));;
    const waves: Wave[] = [];
    s.context.onWave((c) => waves.push(c.latest()!));
    try {
      await s.connect();
      const env = updateEnvelope(wires[0]!) as { questions: Record<string, { type: string; instructions: string; criteria?: unknown }>; hz: number };
      expect(Object.keys(env.questions)).toEqual(["sq.finished.0", "sq.finished.1", "finished", "intent"]);
      expect(env.questions["sq.finished.0"]).toEqual({ type: "noul", instructions: "Does the caller name a time?" });
      expect(env.questions["sq.finished.1"]!["instructions"]).toBe("Does the caller say goodbye?");
      expect(env.questions["finished"]).toEqual({ type: "noul", instructions: CORE_INSTRUCTIONS });
      expect(env.hz).toBe(12.5);

      wires[0]!.emit({
        type: "response.output_text.delta",
        delta: [
          dec("sq.finished.0", "true", { true: 0.8, false: 0.2 }),
          dec("sq.finished.1", "false", { true: 0.3, false: 0.7 }),
          dec("finished", "true", { true: 0.9, false: 0.1 }),
          dec("intent", "other", { support: 0.3, other: 0.7 }),
        ].join("\n") + "\n",
      });
      wires[0]!.emit({ type: "response.completed" });
      await drain();
      expect(waves.length).toBe(1);

      // The core result was replaced: p/top/value see the combined value.
      const z = -0.4 + Math.log(0.9 / 0.1) + 0.83 * Math.log(0.8 / 0.2) + 0.61 * Math.log(0.3 / 0.7);
      const combined = 1 / (1 + Math.exp(-z));
      const r = waves[0]!.result("finished");
      expect(r.p).toBeCloseTo(combined, 10);
      expect(r.top).toBe("true");
      expect(r.value).toBe(true);
      expect(r.distribution["true"]).toBeCloseTo(combined, 10);
      // side results stay as decoded
      expect(waves[0]!.result("sq.finished.0").p).toBeCloseTo(0.8, 10);
      expect(waves[0]!.result("sq.finished.1").value).toBe(false);
      // one event per wave
      const ev = events.filter((e) => e.type === "side_questions");
      expect(ev.length).toBe(1);
      expect(ev[0]!.raw).toEqual({ type: "side_questions", applied: true, n: 2, p_core: 0.9, p: combined });
      await s.close();
    } finally {
      rmSync(p, { force: true });
    }
  });
});

describe("side questions wiring: gate and auto", () => {
  test("band gate outside leaves the core alone and reports applied=false", async () => {
    const p = tmpArtifact("finished.json", artifact());
    const wires: FakeWire[] = [];
    const s = new Session({
      apiKey: "k",
      questions: [new Question({ name: "finished", kind: "noul", instructions: CORE_INSTRUCTIONS })],
      sideQuestions: p,
      wireFactory: fakeFactory(wires),
    });
    const events: SessionEvent[] = [];
    s.onEvent((ev) => events.push(ev));
    const waves: Wave[] = [];
    s.context.onWave((c) => waves.push(c.latest()!));
    try {
      await s.connect();
      wires[0]!.emit({
        type: "response.output_text.delta",
        delta: [
          dec("sq.finished.0", "true", { true: 0.9, false: 0.1 }),
          dec("sq.finished.1", "true", { true: 0.9, false: 0.1 }),
          dec("finished", "true", { true: 0.9, false: 0.1 }),
        ].join("\n") + "\n",
      });
      wires[0]!.emit({ type: "response.completed" });
      await drain();
      const r = waves[0]!.result("finished");
      expect(r.p).toBeCloseTo(0.9, 10);
      expect(r.top).toBe("true");
      const ev = events.filter((e) => e.type === "side_questions");
      expect(ev.length).toBe(1);
      expect(ev[0]!.raw).toEqual({ type: "side_questions", applied: false, n: 0, p_core: 0.9, p: 0.9 });
      await s.close();
    } finally {
      rmSync(p, { force: true });
    }
  });

  test("default off leaves the envelope byte-identical", async () => {
    const wires: FakeWire[] = [];
    const s = new Session({
      apiKey: "k",
      questions: [new Question({ name: "finished", kind: "noul", instructions: CORE_INSTRUCTIONS })],
      wireFactory: fakeFactory(wires),
    });
    await s.connect();
    const env = updateEnvelope(wires[0]!);
    expect(env).toEqual({
      questions: { finished: { type: "noul", instructions: CORE_INSTRUCTIONS } },
      hz: 12.5,
    });
    expect(JSON.stringify(env)).not.toContain("sq.");
    await s.close();
  });
});

describe("side questions wiring: auto", () => {
  test("auto without a file behaves as off (one log line)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sense-sideq-cwd-"));
    const cwd = process.cwd();
    process.chdir(dir);
    const wires: FakeWire[] = [];
    const s = new Session({
      apiKey: "k",
      questions: [new Question({ name: "finished", kind: "noul", instructions: CORE_INSTRUCTIONS })],
      sideQuestions: "auto",
      wireFactory: fakeFactory(wires),
    });
    try {
      await s.connect();
      const env = updateEnvelope(wires[0]!);
      expect(Object.keys(env!.questions as Record<string, unknown>)).toEqual(["finished"]);
      await s.close();
    } finally {
      process.chdir(cwd);
      rmSync(dir, { recursive: true });
    }
  });

  test("auto with a matching file registers the sides", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sense-sideq-cwd-"));
    process.chdir(dir);
    const wires: FakeWire[] = [];
    const s = new Session({
      apiKey: "k",
      questions: [new Question({ name: "finished", kind: "noul", instructions: CORE_INSTRUCTIONS })],
      sideQuestions: "auto",
      wireFactory: fakeFactory(wires),
    });
    try {
      const sqDir = join(dir, ".sense", "side-questions");
      mkdirSync(sqDir, { recursive: true });
      writeFileSync(join(sqDir, "finished.json"), artifact({ gate: { mode: "always" } }));
      await s.connect();
      const env = updateEnvelope(wires[0]!);
      expect(Object.keys(env!.questions as Record<string, unknown>)).toEqual(["sq.finished.0", "sq.finished.1", "finished"]);
      await s.close();
    } finally {
      process.chdir(tmpdir());
      rmSync(dir, { recursive: true });
    }
  });

  test("auto with a fingerprint mismatch registers nothing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sense-sideq-cwd-"));
    process.chdir(dir);
    const wires: FakeWire[] = [];
    const s = new Session({
      apiKey: "k",
      questions: [new Question({ name: "finished", kind: "noul", instructions: CORE_INSTRUCTIONS })],
      sideQuestions: "auto",
      wireFactory: fakeFactory(wires),
    });
    try {
      const sqDir = join(dir, ".sense", "side-questions");
      mkdirSync(sqDir, { recursive: true });
      writeFileSync(
        join(sqDir, "finished.json"),
        artifact({ core: { name: "finished", kind: "noul", instructions_sha256: "0".repeat(64) } }),
      );
      await s.connect();
      const env = updateEnvelope(wires[0]!);
      expect(Object.keys(env!.questions as Record<string, unknown>)).toEqual(["finished"]);
      await s.close();
    } finally {
      process.chdir(tmpdir());
      rmSync(dir, { recursive: true });
    }
  });
});

describe("side questions wiring: explicit-path errors and env", () => {
  test("explicit path with an unregistered core rejects connect()", async () => {
    const p = tmpArtifact("absent.json", artifact({ core: { name: "absent", kind: "noul", instructions_sha256: CORE_SHA } }));
    const wires: FakeWire[] = [];
    const s = new Session({
      apiKey: "k",
      questions: [new Question({ name: "finished", kind: "noul", instructions: CORE_INSTRUCTIONS })],
      sideQuestions: p,
      wireFactory: fakeFactory(wires),
    });
    try {
      await expect(s.connect()).rejects.toThrow(/core\.name "absent" is not registered/);
    } finally {
      rmSync(p, { force: true });
    }
  });

  test("explicit path with a wrong instructions hash rejects connect()", async () => {
    const p = tmpArtifact("bad.json", artifact({ core: { name: "finished", kind: "noul", instructions_sha256: "b".repeat(64) } }));
    const wires: FakeWire[] = [];
    const s = new Session({
      apiKey: "k",
      questions: [new Question({ name: "finished", kind: "noul", instructions: CORE_INSTRUCTIONS })],
      sideQuestions: p,
      wireFactory: fakeFactory(wires),
    });
    try {
      await expect(s.connect()).rejects.toThrow(/core\.instructions_sha256 mismatch/);
    } finally {
      rmSync(p, { force: true });
    }
  });

  test("env var supplies the default", () => {
    const prev = process.env["SENSE_SIDE_QUESTIONS"];
    try {
      delete process.env["SENSE_SIDE_QUESTIONS"];
      expect(new Session({ apiKey: "k" }).sideQuestions).toBe("off");
      process.env["SENSE_SIDE_QUESTIONS"] = "auto";
      expect(new Session({ apiKey: "k" }).sideQuestions).toBe("auto");
      expect(new Session({ apiKey: "k", sideQuestions: "off" }).sideQuestions).toBe("off");
      expect(new Session({ apiKey: "k", sideQuestions: "/tmp/prog.json" }).sideQuestions).toBe("/tmp/prog.json");
    } finally {
      if (prev === undefined) delete process.env["SENSE_SIDE_QUESTIONS"];
      else process.env["SENSE_SIDE_QUESTIONS"] = prev;
    }
  });
});

async function drain(n = 8): Promise<void> {
  for (let i = 0; i < n; i++) await Promise.resolve();
}
