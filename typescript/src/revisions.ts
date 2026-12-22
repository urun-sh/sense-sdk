/** Question-set revisions (protocol §2.1): which question set each wave answers. */
import { ProtocolError } from "./errors.ts";
import type { Question } from "./question.ts";
import { Wave } from "./wave.ts";

/** A settled question-set change: `rev` is the revision that carried it,
 * `ms` the time from sending it to the first wave that answered it. */
export interface Latch {
  rev: number;
  ms: number;
}

interface Revision {
  rev: number;
  questions: readonly Question[];
  /** When it went out (ms epoch); 0 for a revision never sent on a wire. */
  sentAt: number;
}

interface Waiter {
  rev: number;
  resolve: (latch: Latch) => void;
  reject: (err: Error) => void;
}

/** Which wave a decision record belongs to: its `wave` tag, or the audio cadence without one. */
export type WaveKind = "audio" | "visual" | "point";

/** The question sets one wave of a revision may answer: a point wave answers
 * the point questions (protocol §6.6) and a visual wave the
 * `modality: "video"` questions (§6.5); an audio wave the others, or every
 * question but the point ones on a server that does not split by modality. */
export function waveSets(questions: readonly Question[], wave: WaveKind): (readonly Question[])[] {
  if (wave === "point") return [questions.filter((q) => q.kind === "point")];
  const decided = questions.filter((q) => q.kind !== "point");
  const video = decided.filter((q) => q.modality === "video");
  if (wave === "visual") return [video];
  return video.length ? [decided, decided.filter((q) => q.modality !== "video")] : [decided];
}

/**
 * The revisions a session has sent and not yet seen answered, newest last.
 * A wave decodes against the revision it answers: the one the server tags
 * (`rev`), else the newest with a wave set (`waveSets`) whose names equal the
 * wave's answer ids. Completeness (protocol §6.2) holds per wave set: a wave
 * that answers no pending revision's set completely is still a protocol error.
 */
export class QuestionRevisions {
  private revs: Revision[];
  private waiters: Waiter[] = [];
  private answeredRev = -1;
  /** The last number given out; a refused one stays used. */
  private lastRev = 0;

  constructor(questions: readonly Question[] = []) {
    this.revs = [{ rev: 0, questions: questions.slice(), sentAt: 0 }];
  }

  /** The newest revision number. */
  get rev(): number {
    return this.revs[this.revs.length - 1]!.rev;
  }

  /** The newest revision's questions. */
  get current(): readonly Question[] {
    return this.revs[this.revs.length - 1]!.questions;
  }

  /** The questions of the revision the last decoded wave answered. */
  get answered(): readonly Question[] {
    return this.revs.find((r) => r.rev === this.answeredRev)?.questions ?? [];
  }

  /** A new revision went out: older ones stay decodable until a wave of this one arrives. */
  commit(questions: readonly Question[], now = Date.now()): number {
    const rev = ++this.lastRev;
    this.revs.push({ rev, questions: questions.slice(), sentAt: now });
    return rev;
  }

  /** The questions of revision `rev`, while a wave of it can still arrive. */
  sent(rev: number | undefined): readonly Question[] | undefined {
    return this.revs.find((r) => r.rev === rev)?.questions;
  }

  /** A fresh wire got the whole set: nothing older can still arrive. */
  reset(questions: readonly Question[], now = Date.now()): number {
    const rev = ++this.lastRev;
    this.revs = [{ rev, questions: questions.slice(), sentAt: now }];
    return rev;
  }

  /** Resolves at the first wave of revision `rev` or later. */
  latch(rev: number): Promise<Latch> {
    if (rev <= this.answeredRev) return Promise.resolve({ rev, ms: 0 });
    const { promise, resolve, reject } = Promise.withResolvers<Latch>();
    this.waiters.push({ rev, resolve, reject });
    const p = promise;
    // A caller may never await it (a machine arming a guard): mark it handled
    // so a rejection (question_invalid, close) never becomes unhandled.
    p.catch(() => {});
    return p;
  }

  /** Decode one assembled wave of the given kind. `tag` is the server's `rev`, when it
   * sent one; a tag that names no pending revision (a server that numbers its own) falls back to matching the answer ids. */
  decode(payload: { wave_id: number; t_ms: number; results: Record<string, unknown> }, tag?: number, now = Date.now(), kind: WaveKind = "audio"): Wave {
    const ids = Object.keys(payload.results);
    const exact = (qs: readonly Question[]) => qs.length === ids.length && qs.every((q) => q.name in payload.results);
    const tagged = tag === undefined ? [] : this.revs.filter((r) => r.rev === tag);
    const candidates = tagged.length ? tagged : this.revs.filter((r) => waveSets(r.questions, kind).some(exact)).reverse();
    // Each candidate revision's wave sets, the ones these ids answer exactly first.
    const tries = candidates.flatMap((r) => {
      const sets = waveSets(r.questions, kind);
      return [...sets.filter(exact), ...sets.filter((s) => !exact(s))].map((qs) => ({ r, qs }));
    });
    let firstErr: unknown;
    for (const { r, qs } of tries) {
      try {
        const wave = Wave.decode(qs, payload);
        this.answer(r, now);
        return wave;
      } catch (err) {
        if (!(err instanceof ProtocolError)) throw err;
        firstErr ??= err;
      }
    }
    if (firstErr !== undefined) throw firstErr;
    // No revision has exactly these ids: report against the newest.
    return Wave.decode(waveSets(this.current, kind)[0]!, payload);
  }

  private answer(r: Revision, now: number): void {
    this.answeredRev = Math.max(this.answeredRev, r.rev);
    // Everything older than the answered revision can no longer arrive.
    this.revs = this.revs.filter((x) => x.rev >= r.rev);
    const ms = r.sentAt > 0 ? Math.max(0, now - r.sentAt) : 0;
    for (const w of this.waiters.filter((x) => x.rev <= r.rev)) w.resolve({ rev: w.rev, ms });
    this.waiters = this.waiters.filter((x) => x.rev > r.rev);
  }

  /** The server refused revision `rev`: it keeps the previous one. Returns the
   * questions now current, or null if `rev` is unknown. The number is never
   * used again, so a server can tell the next set from the refused one. */
  refuse(rev: number, err: Error): readonly Question[] | null {
    const i = this.revs.findIndex((r) => r.rev === rev);
    if (i < 0) return null;
    this.revs.splice(i, 1);
    for (const w of this.waiters.filter((x) => x.rev === rev)) w.reject(err);
    this.waiters = this.waiters.filter((x) => x.rev !== rev);
    return this.revs.length ? this.current : null;
  }

  /** The session closed: pending latches reject. */
  close(err: Error): void {
    for (const w of this.waiters.splice(0)) w.reject(err);
  }
}
