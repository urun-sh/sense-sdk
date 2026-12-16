#!/usr/bin/env bun
/**
 * TypeScript conformance runner: replays recorded fixtures through `@urun-sh/sense`.
 * Mirrors conformance/python_runner.py coverage against the SAME fixtures —
 * decode all 8 waves, all predicate_cases per-wave expectations, when_cases
 * edge + hysteresis firing, coalescing, onWave, the incomplete-wave protocol
 * error, unknown-qid error, and session defaults. Offline and deterministic.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  Context,
  MachineCore,
  MISS_MS,
  Predicate,
  ProtocolError,
  Question,
  QuestionRevisions,
  Score,
  STABLE_WAVES,
  formatLine,
  instructionsEnvelope,
  parseLine,
  Session,
  Wave,
  sessionEvent,
  type CoreHooks,
  type CoreLeaf,
  type CoreNode,
  type Line,
  type Op,
  type Subject,
} from "../typescript/src/index.ts";

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures");

// -- fixture shapes (the fixtures are the validated boundary) ---------------

interface QuestionJson {
  type: string;
  instructions?: string;
  criteria?: Record<string, string> | string[];
}
interface SubjectJson {
  type: string;
  id?: string;
  question?: string;
  option?: string;
  level?: string;
}
interface AstJson {
  and?: { of: AstJson[] };
  or?: { of: AstJson[] };
  not?: { of: AstJson };
  truthy?: { subject: SubjectJson };
  between?: { subject: SubjectJson; enter: number; exit: number };
  op?: string;
  subject?: SubjectJson;
  value?: string | number | boolean;
}
interface CaseJson {
  name: string;
  predicate: AstJson;
  expected: boolean[];
}
interface CasesJson {
  predicate_cases: CaseJson[];
  when_cases: { name: string; predicate: AstJson; fires: number[]; per_wave?: boolean[] }[];
}
interface IncompleteJson {
  waves: { wave_id: number; t_ms: number; results: Record<string, unknown> }[];
  error_on_wave_id: number;
}
interface WavePayload {
  wave_id: number;
  t_ms: number;
  results: Record<string, unknown>;
}

function parseJson<T>(name: string, check: (v: unknown) => v is T): T {
  const v: unknown = JSON.parse(readFileSync(join(FIXTURES, name), "utf8"));
  if (!check(v)) throw new Error(`fixture ${name} has an unexpected shape`);
  return v;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function isQuestionsJson(v: unknown): v is { questions: Record<string, QuestionJson> } {
  return isRecord(v) && isRecord(v.questions) && Object.values(v.questions).every(isRecord);
}

function isCasesJson(v: unknown): v is CasesJson {
  return isRecord(v) && Array.isArray(v.predicate_cases) && Array.isArray(v.when_cases);
}

function isIncompleteJson(v: unknown): v is IncompleteJson {
  return isRecord(v) && Array.isArray(v.waves);
}

const readFixtureLines = (name: string): string[] =>
  readFileSync(join(FIXTURES, name), "utf8")
    .split("\n")
    .filter((l) => l.trim());

// -- builders ----------------------------------------------------------------

function qFromJson(d: QuestionJson & { id: string }): Question {
  return new Question({
    name: d.id,
    kind: d.type as "noul" | "choice" | "score",
    instructions: d.instructions,
    criteria: d.criteria,
  });
}

function subjectFromJson(d: SubjectJson): Subject {
  switch (d.type) {
    case "question":
      return { type: "q", id: d.id as string };
    case "p":
      return { type: "p", question: d.question as string, option: d.option };
    case "top":
      return { type: "top", question: d.question as string };
    case "value":
      return { type: "value", question: d.question as string };
    case "p_at_least":
      return { type: "p_at_least", question: d.question as string, level: d.level as string };
    default:
      throw new Error(`unknown subject ${JSON.stringify(d)}`);
  }
}

function astFromJson(d: AstJson): Predicate {
  if (d.and) return Predicate.allOf(...d.and.of.map(astFromJson));
  if (d.or) return Predicate.anyOf(...d.or.of.map(astFromJson));
  if (d.not) return astFromJson(d.not.of).not();
  if (d.truthy) return Predicate(subjectFromJson(d.truthy.subject));
  if (d.between) return Predicate.between(subjectFromJson(d.between.subject), d.between.enter, d.between.exit);
  return Predicate(d.op as Op, subjectFromJson(d.subject as SubjectJson), d.value as string | number | boolean);
}

function loadQuestions(): Question[] {
  // Fixture values carry no name — the map key IS the name.
  return Object.entries(parseJson("questions.json", isQuestionsJson).questions).map(([id, d]) =>
    qFromJson({ ...d, id }),
  );
}

function loadWavePayloads(): WavePayload[] {
  return readFixtureLines("waves.jsonl").map((l) => JSON.parse(l) as WavePayload);
}

function loadWaves(questions: Question[]): Wave[] {
  return loadWavePayloads().map((p) => Wave.decode(questions, p));
}

// -- tests -------------------------------------------------------------------

describe("session event envelope", () => {
  test("event roundtrip", () => {
    for (const raw of ["session.created", "session.ready", "session.closed"]) {
      expect(sessionEvent({ type: raw }).type).toBe(raw);
    }
    const ev = sessionEvent({ type: "error", code: "bad_question", message: "no" });
    expect(ev.type).toBe("error");
    expect(ev.code).toBe("bad_question");
  });
});

describe("wave decoding", () => {
  const waves = loadWaves(loadQuestions());

  test("eight waves with monotonic t", () => {
    expect(waves.length).toBe(8);
    const ts = waves.map((w) => w.tMs);
    expect(ts).toEqual([...ts].sort((a, b) => a - b));
    expect(waves.map((w) => w.waveId)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });

  test("kind shapes", () => {
    for (const w of waves) {
      const f = w.result("finished");
      expect(typeof f.value).toBe("boolean");
      expect(typeof f.p).toBe("number");
      expect(f.confidence).toBeGreaterThanOrEqual(0);
      const i = w.result("intent");
      expect(["support", "sales", "other"]).toContain(i.value as string);
      const u = w.result("urgency") as Score;
      expect(["routine, can wait", "time sensitive today", "blocking, act now"]).toContain(u.top);
      expect(u.pAtLeast(0)).toBeCloseTo(1.0);
      expect(u.pAtLeast("routine, can wait")).toBeCloseTo(1.0);
    }
  });

  test("noul bare value is bool", () => {
    for (const qid of ["finished", "user_speaking"]) {
      expect(typeof waves[0]!.result(qid).value).toBe("boolean");
    }
  });
});

describe("predicates", () => {
  const cases = parseJson("cases.json", isCasesJson);
  const waves = loadWaves(loadQuestions());

  test("per-wave expectations", () => {
    for (const c of cases.predicate_cases) {
      const pred = astFromJson(c.predicate);
      expect(waves.map((w) => pred(w))).toEqual(c.expected);
    }
  });

  test("predicate subjects cover the spec", () => {
    const text = readFileSync(join(FIXTURES, "cases.json"), "utf8");
    for (const name of ["question", "p", "top", "value", "p_at_least"]) {
      expect(text).toContain(`"type": "${name}"`);
    }
  });
});

describe("context", () => {
  const questions = loadQuestions();
  const payloads = loadWavePayloads();
  const feed = (ctx: Context): void => {
    for (const p of payloads) ctx.ingest(Wave.decode(questions, p));
  };

  test("latest and waves", () => {
    const ctx = new Context();
    feed(ctx);
    expect(ctx.latest()!.waveId).toBe(7);
    expect(ctx.waves().length).toBe(8);
    // w2/w3 agree on every argmax, so the coalesced run keeps only w3.
    expect(ctx.waves(true).map((w) => w.waveId)).toEqual([0, 1, 3, 4, 5, 6, 7]);
    expect(ctx.latest()!.result("intent").value).toBe("support");
  });

  test("when fires on edges", () => {
    const ctx = new Context();
    const fired: number[] = [];
    ctx.when(Predicate({ type: "q", id: "finished" } satisfies Subject), (c) => fired.push(c.latest()!.waveId));
    feed(ctx);
    expect(fired).toEqual([2, 5, 7]);
  });

  test("when hysteresis", () => {
    const ctx = new Context();
    const fired: number[] = [];
    const pred = Predicate.between({ type: "p", question: "finished" } satisfies Subject, 0.8, 0.6);
    ctx.when(pred, (c) => fired.push(c.latest()!.waveId));
    feed(ctx);
    expect(fired).toEqual([2, 5, 7]);
    // Same per-wave values, replayed with one fresh between() instance —
    // between is stateful, so the latch carries across waves.
    const fresh = Predicate.between({ type: "p", question: "finished" } satisfies Subject, 0.8, 0.6);
    const perWave = loadWavePayloads().map((p) => fresh(Wave.decode(questions, p)));
    expect(perWave).toEqual([false, false, true, true, false, true, false, true]);
  });

  test("when cancellable", () => {
    const ctx = new Context();
    const fired: number[] = [];
    const handle = ctx.when(Predicate({ type: "q", id: "finished" } satisfies Subject), (c) => fired.push(c.latest()!.waveId));
    handle.cancel();
    feed(ctx);
    expect(fired).toEqual([]);
  });

  test("onWave", () => {
    const ctx = new Context();
    const seen: number[] = [];
    ctx.onWave((c) => seen.push(c.latest()!.waveId));
    feed(ctx);
    expect(seen).toEqual(ctx.waves().map((w) => w.waveId));
  });
});

describe("protocol errors", () => {
  test("missing answer raises", () => {
    const incomplete = parseJson("incomplete.json", isIncompleteJson);
    expect(() => {
      for (const w of incomplete.waves) Wave.decode(loadQuestions(), w);
    }).toThrow(ProtocolError);
  });

  test("unknown question raises", () => {
    const incomplete = parseJson("incomplete.json", isIncompleteJson);
    const w = structuredClone(incomplete.waves[0]!);
    w.results["bogus"] = { kind: "noul", choice: true };
    expect(() => Wave.decode(loadQuestions(), w)).toThrow(ProtocolError);
  });
});

describe("session", () => {
  test("session defaults", () => {
    const s = new Session({ apiKey: "sk-test" });
    expect(s.questions).toEqual([]);
    expect(s.closed).toBe(false);
    expect(s.baseUrl).toBe(Session.DEFAULT_BASE_URL);
  });

  test("question registration shape (0.2.0: name-first, no addQuestion)", () => {
    const s = new Session({ apiKey: "sk-test" });
    const q = new Question({ name: "finished", kind: "noul", instructions: "did they finish?" });
    s.setQuestions([q]);
    expect(q.name).toBe("finished");
    expect(s.questions).toEqual([q]);
  });

  test("instructions envelope wire shape (Jev keys only)", () => {
    const questions = loadQuestions();
    const env = instructionsEnvelope(questions, 12.5);
    for (const entry of Object.values(env.questions)) {
      expect(Object.keys(entry).every((k) => ["type", "instructions", "criteria"].includes(k))).toBe(true);
    }
    expect(Object.keys(env.questions).sort()).toEqual(["actions", "finished", "intent", "urgency", "user_speaking"]);
    expect(env.questions["finished"]).toEqual({ type: "noul", instructions: "Did the current speaker just finish their turn?" });
    expect(env.hz).toBe(12.5);
    const frame = { type: "input.audio", audio: "UklGRg==", sample_rate: 16000, source: "mic" };
    expect(Object.keys(frame).sort()).toEqual(["audio", "sample_rate", "source", "type"]);
  });
});

// when_cases from the fixture (same edge + hysteresis contract, driven by data).
describe("fixture when_cases", () => {
  const questions = loadQuestions();
  const payloads = loadWavePayloads();
  const cases = parseJson("cases.json", isCasesJson);

  test("edge + hysteresis firing", () => {
    for (const c of cases.when_cases) {
      const ctx = new Context();
      const fired: number[] = [];
      ctx.when(astFromJson(c.predicate), (x) => fired.push(x.latest()!.waveId));
      for (const p of payloads) ctx.ingest(Wave.decode(questions, p));
      expect(fired).toEqual(c.fires);
      if (c.per_wave) {
        // One fresh instance across all waves: between() latches across waves.
        const pred = astFromJson(c.predicate);
        expect(payloads.map((p) => pred(Wave.decode(questions, p)))).toEqual(c.per_wave);
      }
    }
  });
});

// -- plan lines (grammar rev 9) ------------------------------------------------

interface LinesJson {
  cases: { src: string; line?: unknown; text?: string; error?: true }[];
}
function isLinesJson(v: unknown): v is LinesJson {
  return isRecord(v) && Array.isArray(v.cases) && v.cases.every((c) => isRecord(c) && typeof c.src === "string");
}

describe("fixture lines", () => {
  const fixture = parseJson("lines.json", isLinesJson);
  for (const c of fixture.cases) {
    test(c.error ? `refuses ${JSON.stringify(c.src)}` : c.src, () => {
      const line = parseLine(c.src);
      if (c.error) {
        expect(typeof line).toBe("string");
        return;
      }
      expect(line).toEqual(c.line as Line);
      if (typeof line === "string") return;
      expect(formatLine(line)).toBe(c.text!);
      expect(parseLine(c.text!)).toEqual(line);
    });
  }
});

// -- question-set revisions ----------------------------------------------------

interface RevisionStepJson {
  commit?: string[];
  wave?: string[];
  rev?: number;
  answered?: string[];
  error?: string;
  refuse?: number;
  current?: string[];
}
interface RevisionsJson {
  cases: { name: string; initial: string[]; steps: RevisionStepJson[] }[];
}
function isRevisionsJson(v: unknown): v is RevisionsJson {
  return isRecord(v) && Array.isArray(v.cases) && v.cases.every((c) => isRecord(c) && Array.isArray(c.initial) && Array.isArray(c.steps));
}

const revisionQuestion = (name: string): Question => new Question({ name, kind: "noul", instructions: `${name}?` });

function revisionStep(revs: QuestionRevisions, s: RevisionStepJson, waveId: number): void {
  if (s.commit) revs.commit(s.commit.map(revisionQuestion));
  if (s.refuse !== undefined) {
    revs.refuse(s.refuse, new ProtocolError("question_invalid", "refused"));
    expect(revs.current.map((q) => q.name)).toEqual(s.current!);
  }
  if (!s.wave) return;
  const results = Object.fromEntries(s.wave.map((id) => [id, { choice: true, probabilities: { true: 0.9, false: 0.1 }, confidence: 0.9 }]));
  const decode = (): Wave => revs.decode({ wave_id: waveId, t_ms: 0, results }, s.rev);
  if (s.error) {
    expect(decode).toThrow(ProtocolError);
    try {
      decode();
    } catch (err) {
      if (err instanceof ProtocolError) expect(err.code).toBe(s.error as ProtocolError["code"]);
    }
    return;
  }
  decode();
  expect(revs.answered.map((q) => q.name)).toEqual(s.answered!);
}

describe("fixture revisions", () => {
  const fixture = parseJson("revisions.json", isRevisionsJson);
  for (const c of fixture.cases) {
    test(c.name, () => {
      const revs = new QuestionRevisions(c.initial.map(revisionQuestion));
      c.steps.forEach((s, i) => revisionStep(revs, s, i));
    });
  }
});

// -- the state machine core ----------------------------------------------------

interface GuardJson {
  check?: string;
  sense?: string;
  via?: "said";
  stable?: number;
  after?: number;
  all?: GuardJson[];
  any?: GuardJson[];
  not?: GuardJson;
}
interface MachineStepJson {
  t: number;
  add?: { from: string; when: GuardJson | null; acts: boolean; to: string | null; label: string };
  read?: Record<string, unknown>;
  wave?: Record<string, boolean>;
  done?: true;
  fail?: string;
  action?: { enter: string | null };
  at?: string;
  remove?: string;
  clear?: true;
  finish?: true;
  touch?: true;
  changed?: true;
  step?: true;
}
interface MachineJson {
  cases: { name: string; steps: MachineStepJson[]; events: unknown[] }[];
}
function isMachineJson(v: unknown): v is MachineJson {
  return isRecord(v) && Array.isArray(v.cases) && v.cases.every((c) => isRecord(c) && Array.isArray(c.steps));
}

const unread = (): { value: undefined; streak: number } => ({ value: undefined, streak: 0 });

function coreNode(g: GuardJson, checks: Map<string, CoreLeaf[]>): CoreNode {
  if (g.check !== undefined) {
    const leaf: CoreLeaf = { kind: "check", stable: g.stable ?? 1, label: g.check, r: unread(), stale: false };
    checks.set(g.check, [...(checks.get(g.check) ?? []), leaf]);
    return leaf;
  }
  if (g.sense !== undefined) {
    const qid = g.sense;
    const test = (wave: unknown): boolean | undefined => (isRecord(wave) && typeof wave[qid] === "boolean" ? wave[qid] : undefined);
    return { kind: "sense", via: g.via ?? "sense", test, stable: g.stable ?? STABLE_WAVES, label: qid, r: unread() };
  }
  if (g.after !== undefined) return { kind: "after", ms: g.after * 1000, label: `after ${g.after}s` };
  if (g.not) return { kind: "not", of: coreNode(g.not, checks) };
  const of = g.all ?? g.any ?? [];
  return { kind: g.all ? "all" : "any", of: of.map((x) => coreNode(x, checks)) };
}

interface Replay {
  core: MachineCore;
  checks: Map<string, CoreLeaf[]>;
  /** The running action's id (`done`/`fail` end it). */
  run: { id: number };
}

const MACHINE_STEPS: Record<string, (r: Replay, s: MachineStepJson) => void> = {
  add: (r, s) => {
    const a = s.add!;
    const from = a.from === "any" || a.from === "any!" ? null : a.from;
    const guard = a.when ? coreNode(a.when, r.checks) : null;
    r.core.add({ from, interrupt: a.from === "any!", guard, act: a.label, acts: a.acts, to: a.to, label: a.label }, s.t);
  },
  read: (r, s) => {
    for (const [name, v] of Object.entries(s.read!)) for (const leaf of r.checks.get(name) ?? []) r.core.read(leaf, v);
  },
  wave: (r, s) => r.core.wave(s.wave),
  done: (r, s) => r.core.done(r.run.id, s.t),
  fail: (r, s) => r.core.done(r.run.id, s.t, s.fail),
  action: (r, s) => r.core.queueAction("action", s.action!.enter, s.t),
  at: (r, s) => r.core.at(s.at!, s.t),
  remove: (r, s) => r.core.remove(s.remove!, s.t),
  clear: (r, s) => r.core.clear(s.t),
  finish: (r, s) => r.core.finish(s.t),
  touch: (r, s) => r.core.touch(s.t),
  changed: (r) => r.core.changed(),
  step: () => {},
};

function replayMachine(steps: MachineStepJson[]): unknown[] {
  const events: unknown[] = [];
  const run = { id: 0 };
  const hooks: CoreHooks = {
    run: (id, act, info) => {
      run.id = id;
      events.push({ type: "run", act, from: info.from, to: info.to });
    },
    abort: () => events.push({ type: "abort" }),
    miss: () => {},
    event: (e) => {
      if (e.type !== "armed") events.push(e);
    },
  };
  const replay: Replay = { core: new MachineCore(hooks, { missMs: MISS_MS, now: 0 }), checks: new Map(), run };
  for (const s of steps) {
    for (const key of Object.keys(s)) if (key !== "t") MACHINE_STEPS[key]!(replay, s);
    replay.core.step(s.t);
  }
  return events;
}

describe("fixture machine", () => {
  const fixture = parseJson("machine.json", isMachineJson);
  for (const c of fixture.cases) {
    test(c.name, () => {
      const events = replayMachine(c.steps);
      expect(events).toEqual(c.events);
    });
  }
});
