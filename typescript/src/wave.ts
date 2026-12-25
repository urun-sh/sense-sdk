/** Wave + results: the decoded answer set for one cadence tick (protocol §6). */
import type { Question, QuestionKind } from "./question.ts";
import { ProtocolError } from "./errors.ts";

/** Where a point question points (protocol §6.6). Coordinates are fractions of the frame from its top left; on a
 * frame that is not 16:9 the model also sees the padding around it, so one can fall just outside 0..1. */
export interface PointAnswer {
  readonly x: number;
  readonly y: number;
  /** The element's box: left, top, right, bottom. */
  readonly bbox: readonly [number, number, number, number];
  /** P(the target is on the screen), when the server scores it. */
  readonly visible: number | null;
  /** The instruction this answers. */
  readonly target: string;
  /** The frame this answers: the sha1 (hex) of its JPEG bytes as sent. */
  readonly frame: string;
}

/** One question's answer in a wave. */
export class Result {
  readonly id: string;
  readonly kind: QuestionKind;
  readonly waveId: number;
  /** noul: boolean; choice: top option name; score: expected ordinal Σi·p; point: the confidence. */
  readonly value: boolean | string | number;
  /** noul: P(true); choice: P(top); score: P(top level). */
  readonly p: number;
  readonly confidence: number;
  /** Label-keyed probabilities (score: level names). */
  readonly distribution: Record<string, number>;
  /** Text-head output and its member revision, when this is a text result. */
  readonly text?: string;
  readonly textRev?: number;
  /** argmax label ("true"/"false" for noul, option name, level name); "" for a point. */
  readonly top: string;
  /** Where a point question points, when this is a point result. */
  readonly point?: PointAnswer;
  /** The newest video frame this answer decided on: the sha1 (hex) of its JPEG bytes as sent; undefined when the server names none. */
  readonly frame?: string;

  constructor(init: {
    id: string;
    kind: QuestionKind;
    waveId: number;
    value: boolean | string | number;
    p: number;
    confidence: number;
    distribution: Record<string, number>;
    top: string;
    text?: string;
    textRev?: number;
    point?: PointAnswer;
    frame?: string;
  }) {
    this.id = init.id;
    this.kind = init.kind;
    this.waveId = init.waveId;
    this.value = init.value;
    this.p = init.p;
    this.confidence = init.confidence;
    this.distribution = init.distribution;
    this.top = init.top;
    this.text = init.text;
    this.textRev = init.textRev;
    this.point = init.point;
    this.frame = init.frame;
  }

  pOption(name: string): number {
    if (this.kind === "score") {
      throw new ProtocolError("protocol", `pOption(${name}) on score question ${this.id}`);
    }
    return this.distribution[name] ?? 0;
  }

  /** Only valid on score results: Σ p over levels >= the given level
   * (a zero-based index or the exact level description). */
  pAtLeast(level: number | string): number {
    throw new ProtocolError("protocol", `pAtLeast(${level}) on non-score question ${this.id}`);
  }
}

/** Score result: ordinal distribution over ordered levels. */
export class Score extends Result {
  declare readonly kind: "score";
  declare readonly value: number;
  readonly levels: string[];
  /** argmax level name. */
  readonly level: string;

  constructor(init: {
    id: string;
    waveId: number;
    probs: Record<string, number>;
    levels: string[];
    confidence: number;
    /** The level description the server echoed back as the choice, when given. */
    echo?: string;
    frame?: string;
  }) {
    const byName: Record<string, number> = {};
    let expected = 0;
    let bestIdx = 0;
    init.levels.forEach((name, i) => {
      const p = init.probs[String(i)] ?? 0;
      byName[name] = p;
      expected += i * p;
      if (p > (init.probs[String(bestIdx)] ?? 0)) bestIdx = i;
    });
    // The level label is the DESCRIPTION text: the server echoes the chosen
    // description back as the choice; without an echo it is the argmax level.
    const level = init.echo ?? init.levels[bestIdx] ?? "";
    super({
      id: init.id,
      kind: "score",
      waveId: init.waveId,
      value: expected,
      p: byName[level] ?? 0,
      confidence: init.confidence,
      distribution: byName,
      top: level,
      frame: init.frame,
    });
    this.levels = init.levels;
    this.level = level;
  }

  override pAtLeast(level: number | string): number {
    const idx = typeof level === "number" ? level : this.levels.indexOf(level);
    if (!Number.isInteger(idx) || idx < 0 || idx >= this.levels.length) {
      throw new ProtocolError("protocol", `unknown level ${JSON.stringify(level)} for ${this.id}`);
    }
    let sum = 0;
    for (let i = idx; i < this.levels.length; i++) {
      sum += this.distribution[this.levels[i] as string] ?? 0;
    }
    return sum;
  }
}

const noulTop = (choice: boolean) => (choice ? "true" : "false");

/** One wave: exactly one answer per registered question (§6). */
export class Wave {
  readonly waveId: number;
  readonly tMs: number;
  private readonly results: Record<string, Result>;

  constructor(waveId: number, tMs: number, results: Record<string, Result>) {
    this.waveId = waveId;
    this.tMs = tMs;
    this.results = results;
  }

  result(qid: string): Result {
    const r = this.results[qid];
    if (!r) {
      throw new ProtocolError("unknown_question", `no result for question "${qid}"`);
    }
    return r;
  }

  has(qid: string): boolean {
    return qid in this.results;
  }

  questionIds(): string[] {
    return Object.keys(this.results);
  }

  /** Decode one wire payload ({wave_id, t_ms, results}) against registered questions. */
  static decode(questions: readonly Question[], payload: unknown): Wave {
    if (typeof payload !== "object" || payload === null) {
      throw new ProtocolError("protocol", "wave payload must be an object");
    }
    const raw = payload as { wave_id?: unknown; t_ms?: unknown; results?: unknown };
    if (typeof raw.results !== "object" || raw.results === null) {
      throw new ProtocolError("protocol", "wave payload is missing results");
    }
    const incoming = raw.results as Record<string, unknown>;
    const results: Record<string, Result> = {};
    for (const q of questions) {
      const ans = incoming[q.name];
      if (ans === undefined) {
        throw new ProtocolError("missing_answer", `wave has no answer for registered question "${q.name}"`);
      }
      results[q.name] = decodeResult(q, ans, numOr(raw.wave_id, 0));
    }
    for (const qid of Object.keys(incoming)) {
      if (!questions.some((q) => q.name === qid)) {
        throw new ProtocolError("unknown_question", `wave carries unknown question "${qid}"`);
      }
    }
    return new Wave(numOr(raw.wave_id, 0), numOr(raw.t_ms, 0), results);
  }
}

/** An optional wire number: absent/non-numeric falls back; a present but
 * non-finite number (e.g. JSON 1e400) is a protocol error (Python parity). */
function numOr(v: unknown, fallback: number): number {
  if (typeof v !== "number") return fallback;
  if (!Number.isFinite(v)) throw new ProtocolError("protocol", `wave field is not finite: ${v}`);
  return v;
}

/** Slack for float rounding when range-checking probabilities. */
const P_EPS = 1e-6;

/** A wire number as a finite number; numeric strings are tolerated
 * (model-emitted lines), booleans/NaN/Infinity are protocol errors. */
function finite(v: unknown, what: string): number {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  if (!Number.isFinite(n)) throw new ProtocolError("protocol", `${what} is not a finite number: ${JSON.stringify(v)}`);
  return n;
}

function prob(v: unknown, what: string): number {
  const n = finite(v, what);
  if (n < -P_EPS || n > 1 + P_EPS) throw new ProtocolError("protocol", `${what} is outside [0, 1]: ${n}`);
  return n;
}

/** The wire fields the kinds read, each checked where it is used. */
type WireAnswer = Partial<
  Record<"choice" | "probabilities" | "confidence" | "noul" | "text" | "text_rev" | "point" | "bbox" | "visible" | "instructions" | "media_ref", unknown>
>;

function decodeAnswerEnvelope(q: Question, ans: unknown): {
  a: WireAnswer;
  probs: Record<string, number>;
  confidence: number;
} {
  if (typeof ans !== "object" || ans === null || Array.isArray(ans)) {
    throw new ProtocolError("protocol", `answer for "${q.name}" must be an object`);
  }
  const a = ans as WireAnswer;
  // A skipped answer is a protocol error, never a silent zero (Python parity).
  if (a.confidence === undefined || a.confidence === null) {
    throw new ProtocolError("missing_answer", `null answer for question "${q.name}"`);
  }
  const confidence = finite(a.confidence, `confidence for "${q.name}"`);
  const rawProbs = a.probabilities ?? {};
  if (typeof rawProbs !== "object" || rawProbs === null || Array.isArray(rawProbs)) {
    throw new ProtocolError("protocol", `probabilities for "${q.name}" must be an object`);
  }
  // fromEntries defines own properties, so a "__proto__" key stays data.
  const probs = Object.fromEntries(
    Object.entries(rawProbs).map(([k, v]) => [k, prob(v, `P(${JSON.stringify(k)}) for "${q.name}"`)]),
  ) as Record<string, number>;
  return { a, probs, confidence };
}

/** The frame an answer names (protocol §6.5, §6.6), if any. */
function frameOf(a: WireAnswer): string | undefined {
  return typeof a.media_ref === "string" ? a.media_ref : undefined;
}

function decodeNoulResult(
  q: Question,
  a: WireAnswer,
  probs: Record<string, number>,
  confidence: number,
  waveId: number,
): Result {
  let choice: boolean;
  if (typeof a.choice === "boolean") {
    choice = a.choice;
  } else if (a.choice === "true" || a.choice === "false") {
    choice = a.choice === "true";
  } else {
    throw new ProtocolError("protocol", `noul answer for "${q.name}" has bad choice ${JSON.stringify(a.choice)}`);
  }
  const rawP = Object.hasOwn(probs, "true") ? probs["true"] : a.noul;
  if (rawP === undefined || rawP === null) {
    throw new ProtocolError("protocol", `noul answer for "${q.name}" has no P(true)`);
  }
  const pTrue = prob(rawP, `P(true) for "${q.name}"`);
  return new Result({
    id: q.name,
    kind: "noul",
    waveId,
    value: choice,
    p: pTrue,
    confidence,
    distribution: probs,
    top: noulTop(choice),
    frame: frameOf(a),
  });
}

function decodeChoiceResult(
  q: Question,
  a: WireAnswer,
  probs: Record<string, number>,
  confidence: number,
  waveId: number,
): Result {
  const top = typeof a.choice === "string" ? a.choice : argmax(probs);
  if (top === undefined) {
    throw new ProtocolError("protocol", `choice answer for "${q.name}" has no choice`);
  }
  // Only registered labels are valid answers: an unregistered label would
  // otherwise flow into application logic and UI unchecked.
  if (q.options?.length && !q.options.includes(top)) {
    throw new ProtocolError("protocol", `choice answer for "${q.name}" is not a registered option: ${JSON.stringify(top)}`);
  }
  return new Result({
    id: q.name,
    kind: "choice",
    waveId,
    value: top,
    p: probs[top] ?? 0,
    confidence,
    distribution: probs,
    top,
    frame: frameOf(a),
  });
}

function decodeTextResult(
  q: Question,
  a: WireAnswer,
  confidence: number,
  waveId: number,
): Result {
  if (typeof a.text !== "string" || a.text.trim() === "") {
    throw new ProtocolError("protocol", `text answer for "${q.name}" has no text`);
  }
  const textRev = finite(a.text_rev, `text_rev for "${q.name}"`);
  if (!Number.isInteger(textRev) || textRev < 0) {
    throw new ProtocolError("protocol", `text_rev for "${q.name}" is not a non-negative integer`);
  }
  return new Result({
    id: q.name,
    kind: "text",
    waveId,
    value: a.text,
    p: confidence,
    confidence,
    distribution: {},
    top: a.text,
    text: a.text,
    textRev,
    frame: frameOf(a),
  });
}

/** An array of `n` finite numbers. */
function numbers(v: unknown, n: number, what: string): number[] {
  if (!Array.isArray(v) || v.length !== n) throw new ProtocolError("protocol", `${what} is not ${n} numbers: ${JSON.stringify(v)}`);
  return v.map((x) => finite(x, what));
}

function decodePointResult(q: Question, a: WireAnswer, confidence: number, waveId: number): Result {
  if (typeof a.instructions !== "string" || typeof a.media_ref !== "string") {
    throw new ProtocolError("protocol", `point answer for "${q.name}" does not name its target and frame`);
  }
  const [x, y] = numbers(a.point, 2, `point for "${q.name}"`) as [number, number];
  return new Result({
    id: q.name,
    kind: "point",
    waveId,
    value: confidence,
    p: confidence,
    confidence,
    distribution: {},
    top: "",
    point: {
      x,
      y,
      bbox: numbers(a.bbox, 4, `bbox for "${q.name}"`) as [number, number, number, number],
      visible: a.visible === undefined || a.visible === null ? null : prob(a.visible, `visible for "${q.name}"`),
      target: a.instructions,
      frame: a.media_ref,
    },
    frame: a.media_ref,
  });
}

function decodeResult(q: Question, ans: unknown, waveId: number): Result {
  const { a, probs, confidence } = decodeAnswerEnvelope(q, ans);
  if (q.kind === "text") return decodeTextResult(q, a, confidence, waveId);
  if (q.kind === "point") return decodePointResult(q, a, confidence, waveId);
  if (q.kind === "noul") {
    return decodeNoulResult(q, a, probs, confidence, waveId);
  }
  if (q.kind === "choice") {
    return decodeChoiceResult(q, a, probs, confidence, waveId);
  }
  return decodeScoreResult(q, a, probs, confidence, waveId);
}

function decodeScoreResult(
  q: Question,
  a: WireAnswer,
  probs: Record<string, number>,
  confidence: number,
  waveId: number,
): Score {
  if (!q.levels?.length) {
    throw new ProtocolError("bad_question", `score question "${q.name}" has no levels`);
  }
  for (const k of Object.keys(probs)) {
    const idx = /^\d+$/.test(k) ? Number(k) : -1;
    if (idx < 0 || idx >= q.levels.length) {
      throw new ProtocolError("protocol", `score answer for "${q.name}" has bad level index ${JSON.stringify(k)}`);
    }
  }
  const missing = q.levels.map((_, i) => i).filter((i) => !Object.hasOwn(probs, String(i)));
  if (missing.length) {
    throw new ProtocolError("missing_answer", `score answer for "${q.name}" is missing level(s) ${missing.join(", ")}`);
  }
  // The server echoes the chosen level DESCRIPTION back as the choice; an
  // unknown echo is a protocol error, never a silent rename.
  let echo: string | undefined;
  if (typeof a.choice === "string") {
    if (!q.levels.includes(a.choice)) {
      throw new ProtocolError("protocol", `score answer for "${q.name}" echoes unregistered level ${JSON.stringify(a.choice)}`);
    }
    echo = a.choice;
  }
  return new Score({
    id: q.name,
    frame: frameOf(a),
    waveId,
    probs,
    levels: q.levels,
    confidence,
    echo,
  });
}

function argmax(probs: Record<string, number>): string | undefined {
  let best: string | undefined;
  for (const [k, v] of Object.entries(probs)) {
    if (best === undefined || v > (probs[best as string] ?? -Infinity)) best = k;
  }
  return best;
}
