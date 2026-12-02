/** Compiled side questions (Cmpnd SideQuestions artifact format v1): the
 * loader, the core-question fingerprint, the logistic combiner, and the
 * gate. The artifact format is specified in docs/side-questions.md.
 *
 * A side-question artifact refines ONE core noul question's P(true) with a
 * logistic combination over extra registered noul questions ("side
 * questions"). Nothing on the wire changes: side questions are ordinary
 * registered questions; the combination replaces the core question's result
 * client-side after each wave is decoded. */

import type * as NodeFs from "node:fs";

/** sha256 hex over UTF-8 bytes, pure TypeScript: the SDK runs in browsers,
 * where there is no synchronous crypto and no new dependency is allowed.
 * Python's hashlib.sha256 is the reference (cross-checked in the tests). */
export function sha256Hex(data: Uint8Array): string {
  const K = SHA256_K;
  const h = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  // Padding: the message, 0x80, zeros to ≡56 mod 64, then the 64-bit bit length.
  const len = data.length;
  const blocks = Math.ceil((len + 9) / 64);
  const buf = new Uint8Array(blocks * 64);
  buf.set(data);
  buf[len] = 0x80;
  new DataView(buf.buffer).setBigUint64(blocks * 64 - 8, BigInt(len) * 8n, false);
  const view = new DataView(buf.buffer);
  const w = new Uint32Array(64);
  for (let b = 0; b < blocks; b++) {
    const o = b * 64;
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(o + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let [a, b2, c, d, e, f, g, hh] = [h[0]!, h[1]!, h[2]!, h[3]!, h[4]!, h[5]!, h[6]!, h[7]!];
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (hh + S1 + ch + K[i]! + w[i]!) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b2) ^ (a & c) ^ (b2 & c);
      const t2 = (S0 + maj) >>> 0;
      hh = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b2;
      b2 = a;
      a = (t1 + t2) >>> 0;
    }
    h[0] = (h[0]! + a) >>> 0;
    h[1] = (h[1]! + b2) >>> 0;
    h[2] = (h[2]! + c) >>> 0;
    h[3] = (h[3]! + d) >>> 0;
    h[4] = (h[4]! + e) >>> 0;
    h[5] = (h[5]! + f) >>> 0;
    h[6] = (h[6]! + g) >>> 0;
    h[7] = (h[7]! + hh) >>> 0;
  }
  let out = "";
  for (const v of h) out += v.toString(16).padStart(8, "0");
  return out;
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const rotr = (x: number, n: number): number => ((x >>> n) | (x << (32 - n))) >>> 0;

/** Inputs are clamped this far from 0/1 so the logit stays finite. */
export const SIDEQ_EPSILON = 1e-6;
/** Side-entry count bounds (v1): 1..MAX_SIDES entries. */
export const SIDEQ_MAX_SIDES = 16;

export class SideQuestionsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SideQuestionsError";
  }
}

const bad = (field: string, detail: string): SideQuestionsError =>
  new SideQuestionsError(`${field} ${detail}`);

const numberOr = (v: unknown, field: string): number => {
  if (typeof v !== "number" || !Number.isFinite(v)) throw bad(field, "must be a finite number");
  return v;
};

/** The v1 fingerprint: sha256 hex of the core question's exact
 * `instructions` string (UTF-8, no normalization). Criteria are NOT part of
 * the v1 fingerprint. */
export function instructionsFingerprint(instructions: string): string {
  return sha256Hex(new TextEncoder().encode(instructions));
}

/** One artifact side question: a human label, its instructions, and its
 * combination weight. The wire name is index-derived, not the label. */
export interface SideEntry {
  name: string;
  instructions: string;
  weight: number;
  /** Optional {true, false} descriptions (v1 artifacts do not supply them;
   * the wire registration then omits criteria). */
  criteria?: Record<string, string>;
}

export interface SideGate {
  mode: "always" | "band";
  lo?: number;
  hi?: number;
}

/** One loaded artifact v1: the core question it refines, its side entries,
 * the bias, and the gate. Applicability against a registered question and a
 * session model lives in `mismatch`. */
export class SideQuestions {
  readonly coreName: string;
  readonly coreInstructionsSha256: string;
  readonly model?: string;
  readonly sides: SideEntry[];
  readonly bias: number;
  readonly gate: SideGate;

  constructor(init: {
    coreName: string;
    coreInstructionsSha256: string;
    model?: string;
    sides: SideEntry[];
    bias: number;
    gate: SideGate;
  }) {
    this.coreName = init.coreName;
    this.coreInstructionsSha256 = init.coreInstructionsSha256;
    this.model = init.model;
    this.sides = init.sides;
    this.bias = init.bias;
    this.gate = init.gate;
  }

  /** The wire name of side question i (0-based, exactly that spelling). */
  wireName(i: number): string {
    return `sq.${this.coreName}.${i}`;
  }

  /** Why this artifact does not apply to registered question `q` on a
   * session with `model` configured; null when it applies. */
  mismatch(
    q: { name: string; kind: string; instructions?: string },
    model: string,
  ): string | null {
    if (q.name !== this.coreName) {
      return `core.name ${JSON.stringify(this.coreName)} is not the registered question ${JSON.stringify(q.name)}`;
    }
    if (q.kind !== "noul") {
      return `core question ${JSON.stringify(q.name)} is ${JSON.stringify(q.kind)}, not noul`;
    }
    if (instructionsFingerprint(q.instructions ?? "") !== this.coreInstructionsSha256) {
      return `core.instructions_sha256 mismatch for question ${JSON.stringify(q.name)}`;
    }
    if (this.model !== undefined && this.model !== model) {
      return `artifact model ${JSON.stringify(this.model)} does not match the session model ${JSON.stringify(model)}`;
    }
    return null;
  }

  /** Gate, then combine: [false, pCore] when the gate skips, else
   * [true, combined]. */
  apply(pCore: number, pSides: number[]): [boolean, number] {
    if (!this.gateApplies(pCore)) return [false, pCore];
    return [true, this.combine(pCore, pSides)];
  }

  private gateApplies(pCore: number): boolean {
    if (this.gate.mode !== "band") return true;
    return this.gate.lo! <= pCore && pCore <= this.gate.hi!;
  }

  /** `sigmoid(bias + logit(pCore) + Σ wᵢ·logit(pᵢ))` — the core weight is
   * fixed at 1.0 in v1 (no artifact field for it). Inputs are clamped away
   * from 0/1 (SIDEQ_EPSILON) so every logit stays finite. */
  combine(pCore: number, pSides: number[]): number {
    if (pSides.length !== this.sides.length) {
      throw new SideQuestionsError(
        `combine needs ${this.sides.length} side probabilities, got ${pSides.length}`,
      );
    }
    let z = this.bias + logit(pCore);
    for (let i = 0; i < this.sides.length; i++) z += this.sides[i]!.weight * logit(pSides[i]!);
    return sigmoid(z);
  }
}

/** Load one artifact from `path`. A missing or unreadable file throws
 * SideQuestionsError naming the path; every field violation names the
 * offending field.
 *
 * node:fs is a runtime-selected import (the exception to static imports):
 * browsers have no filesystem, and side questions stay off there — the same
 * platform split as transport.ts's dynamic `ws` load. */
export async function loadSideQuestions(path: string): Promise<SideQuestions> {
  let data: string;
  try {
    const fs: typeof NodeFs = await import("node:fs");
    data = fs.readFileSync(path, "utf8");
  } catch (err) {
    // fs errors are outside-controlled: read the errno off the object once.
    const code = err !== null && typeof err === "object" && "code" in err ? String((err as { code: unknown }).code) : undefined;
    if (code === "ENOENT") {
      throw new SideQuestionsError(`side questions artifact not found: ${path}`);
    }
    const message = err instanceof Error ? err.message : String(err);
    throw new SideQuestionsError(`side questions artifact unreadable: ${path}: ${message}`);
  }
  return parseSideQuestions(data);
}

export function parseSideQuestions(data: string): SideQuestions {
  let doc: unknown;
  try {
    doc = JSON.parse(data);
  } catch (err) {
    throw new SideQuestionsError(`artifact is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  return fromObject(doc);
}

/** A JSON object typed as a field map, or a `field`-naming error. Shared by
 * the artifact, `core`, and `gate` shape checks. */
function requireObject(doc: unknown, field: string): Record<string, unknown> {
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) {
    throw bad(field, "must be a JSON object");
  }
  return doc as Record<string, unknown>;
}

/** The artifact `model` field: informational, absent or null when unset. */
function parseModel(d: Record<string, unknown>): string | undefined {
  if (d.model === undefined || d.model === null) return undefined;
  if (typeof d.model !== "string") throw bad("model", "must be a string when present");
  return d.model;
}

function parseCoreName(c: Record<string, unknown>): string {
  const coreName = c.name;
  if (typeof coreName !== "string" || coreName.trim() === "") {
    throw bad("core.name", "must be a non-empty string");
  }
  return coreName;
}

/** The 64-lowercase-hex core fingerprint (criteria are NOT in it). */
function parseCoreFingerprint(c: Record<string, unknown>): string {
  const fp = c.instructions_sha256;
  if (typeof fp !== "string" || fp.length !== 64 || /[^0-9a-f]/.test(fp)) {
    throw bad("core.instructions_sha256", "must be a 64-character lowercase hex sha256");
  }
  return fp;
}

/** `score` is informational only: the loader never acts on it, it only
 * checks that a present value is an object. */
function checkScore(score: unknown): void {
  if (score === undefined || score === null) return;
  if (typeof score !== "object" || Array.isArray(score)) {
    throw bad("score", "must be an object when present (informational; the loader never acts on it)");
  }
}

function fromObject(doc: unknown): SideQuestions {
  const d = requireObject(doc, "artifact");
  if (d.v !== 1 || typeof d.v !== "number") throw bad("v", `must be 1, got ${JSON.stringify(d.v ?? null)}`);
  const c = requireObject(d.core, "core");
  if (c.kind !== "noul") {
    throw bad("core.kind", `must be "noul" (v1 supports noul cores only), got ${JSON.stringify(c.kind ?? null)}`);
  }
  checkScore(d.score);
  return new SideQuestions({
    coreName: parseCoreName(c),
    coreInstructionsSha256: parseCoreFingerprint(c),
    model: parseModel(d),
    sides: parseSides(d.side),
    bias: numberOr(d.bias, "bias"),
    gate: parseGate(d.gate),
  });
}

function parseSides(raw: unknown): SideEntry[] {
  if (!Array.isArray(raw)) throw bad("side", `must be an array of 1..${SIDEQ_MAX_SIDES} entries`);
  if (raw.length < 1 || raw.length > SIDEQ_MAX_SIDES) {
    throw bad("side", `must have 1..${SIDEQ_MAX_SIDES} entries, got ${raw.length}`);
  }
  const seen = new Map<string, number>();
  return raw.map((entry, i) => parseSideEntry(i, entry, seen));
}

function parseSideEntry(i: number, entry: unknown, seen: Map<string, number>): SideEntry {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
    throw bad(`side[${i}]`, "must be an object");
  }
  const e = entry as Record<string, unknown>;
  const name = parseSideName(i, e, seen);
  if (e.kind !== "noul") throw bad(`side[${i}].kind`, `must be "noul", got ${JSON.stringify(e.kind ?? null)}`);
  const instructions = e.instructions;
  if (typeof instructions !== "string" || instructions.trim() === "") {
    throw bad(`side[${i}].instructions`, "must be a non-empty string");
  }
  const weight = numberOr(e.weight, `side[${i}].weight`);
  const criteria = parseSideCriteria(i, e.criteria);
  return { name, instructions, weight, ...(criteria !== undefined ? { criteria } : {}) } as SideEntry;
}

/** The side label: non-empty and unique across the artifact (human label
 * only — the wire name is index-derived). */
function parseSideName(i: number, e: Record<string, unknown>, seen: Map<string, number>): string {
  const name = e.name;
  if (typeof name !== "string" || name.trim() === "") throw bad(`side[${i}].name`, "must be a non-empty string");
  const prior = seen.get(name);
  if (prior !== undefined) throw bad(`side[${i}].name`, `collides with side[${prior}].name ${JSON.stringify(name)}`);
  seen.set(name, i);
  return name;
}

/** An optional {true, false} criteria map with non-empty descriptions. */
function parseSideCriteria(i: number, raw: unknown): Record<string, string> | undefined {
  if (raw === undefined || raw === null) return undefined;
  const cr = raw;
  const ok =
    typeof cr === "object" && cr !== null && !Array.isArray(cr) &&
    Object.keys(cr).sort().join() === "false,true" &&
    Object.values(cr).every((d) => typeof d === "string" && (d as string).trim() !== "");
  if (!ok) {
    throw bad(`side[${i}].criteria`, 'must be a {"true", "false"} description map with non-empty descriptions');
  }
  // Runtime-validated above: keys are exactly true/false, values strings.
  return cr as Record<string, string>;
}

/** The optional lo/hi bounds, absent-preserving for the SideGate shape. */
function parseGateBounds(g: Record<string, unknown>): { lo?: number; hi?: number } {
  const lo = optionalBound(g.lo, "gate.lo");
  const hi = optionalBound(g.hi, "gate.hi");
  return { ...(lo !== undefined ? { lo } : {}), ...(hi !== undefined ? { hi } : {}) };
}

function bandRangeOk(gate: SideGate): boolean {
  return gate.lo! < gate.hi! && 0 <= gate.lo! && gate.hi! <= 1;
}

function parseGate(raw: unknown): SideGate {
  const g = requireObject(raw, "gate");
  if (g.mode !== "always" && g.mode !== "band") {
    throw bad("gate.mode", `must be "always" or "band", got ${JSON.stringify(g.mode ?? null)}`);
  }
  const gate: SideGate = { mode: g.mode, ...parseGateBounds(g) };
  if (g.mode === "band" && !bandRangeOk(gate)) {
    throw bad("gate", "band mode needs finite lo/hi with 0 <= lo < hi <= 1");
  }
  return gate;
}

/** An optional gate bound: absent/null passes as undefined, anything else
 * must be a finite number. */
function optionalBound(v: unknown, field: string): number | undefined {
  if (v === undefined || v === null) return undefined;
  return numberOr(v, field);
}

function logit(p: number): number {
  const x = Math.min(Math.max(p, SIDEQ_EPSILON), 1 - SIDEQ_EPSILON);
  return Math.log(x / (1 - x));
}

function sigmoid(z: number): number {
  // Overflow-safe logistic: Math.exp of a huge magnitude underflows to 0
  // instead of returning Infinity.
  if (z >= 0) return 1 / (1 + Math.exp(-z));
  const e = Math.exp(z);
  return e / (1 + e);
}
