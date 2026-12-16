/**
 * A state machine whose guards are Sense questions, the caller's words, and app checks (a DOM read).
 *
 * The machine is always in one named state. A transition is from-state + guard + actions + to-state, and it
 * fires only while the machine is in its from-state (or from `any`/`any!`, which are armed in every state).
 * The deterministic rules live in {@link MachineCore} (no timers, no I/O: replayable from fixtures); the
 * {@link Machine} drives it from a session's waves, a poll of `check` guards, and the actions it runs.
 */
import type { Predicate, Subject } from "./predicate.ts";
import { Question, type NoulCriteria } from "./question.ts";
import type { Session } from "./session.ts";
import { Wave } from "./wave.ts";

/** How long the machine waits with nothing firing before it checks for a jump or reports a miss. */
export const MISS_MS = 4_000;
/** How often `check` guards are read. */
export const POLL_MS = 100;
/** Consecutive true waves a Sense guard needs to hold. */
export const STABLE_WAVES = 2;

/** Where a transition leads: a named state, back to the state an `any` transition interrupted, or the end. */
export type Destination = string | "back" | "done" | "stopped";
/** How a machine run ended. */
export type End = "done" | "stopped" | "missed" | "failed" | "escalated";
/** What made a transition fire. */
export type Via = "dom" | "sense" | "said" | "after" | "entry";

// ── guards ────────────────────────────────────────────────────────────────────────────────────────────────

/** A guard read by polling an app function: true/false, or a value (truthy holds, passed on as `ctx.match`). */
export interface CheckGuard {
  readonly kind: "check";
  readonly fn: () => unknown;
  /** Poll period, ms (default: the machine's pollMs). */
  readonly every?: number;
  /** Consecutive true reads it needs (default 1). */
  readonly stable?: number;
  /** A short label for logs and miss reports (`url "x"`, `has link "y"`). */
  readonly label?: string;
}

/** A Sense predicate: about the screen (`via: "sense"`) or the caller's words (`via: "said"`, from {@link heard}). */
export interface SenseGuard {
  readonly kind: "sense";
  readonly via: "sense" | "said";
  readonly pred: Predicate;
  /** Consecutive true waves it needs (default: the machine's `stable`). */
  readonly stable?: number;
  readonly label?: string;
}

/** Holds once the machine has been in the from-state this long. */
export interface AfterGuard {
  readonly kind: "after";
  readonly seconds: number;
}

export interface AllGuard {
  readonly kind: "all";
  readonly of: readonly Guard[];
}
export interface AnyGuard {
  readonly kind: "any";
  readonly of: readonly Guard[];
}
export interface NotGuard {
  readonly kind: "not";
  readonly of: Guard;
}

/** A guard: an SDK predicate over waves (a Sense guard), or one of the guard builders. */
export type Guard = Predicate | CheckGuard | SenseGuard | AfterGuard | AllGuard | AnyGuard | NotGuard;

/** An app check, polled (a DOM read, a URL test). */
export function check(fn: () => unknown, opts: { every?: number; stable?: number; label?: string } = {}): CheckGuard {
  return { kind: "check", fn, ...opts };
}
/** A Sense predicate about the caller's words. */
export function heard(pred: Predicate, opts: { stable?: number; label?: string } = {}): SenseGuard {
  return { kind: "sense", via: "said", pred, ...opts };
}
/** A Sense predicate about the screen, with a stability or a label. A bare predicate is the same with defaults. */
export function seen(pred: Predicate, opts: { stable?: number; label?: string } = {}): SenseGuard {
  return { kind: "sense", via: "sense", pred, ...opts };
}
/** Holds `seconds` after the machine entered the from-state. */
export function after(seconds: number): AfterGuard {
  if (!(seconds > 0)) throw new RangeError("after() needs a positive number of seconds");
  return { kind: "after", seconds };
}
export function all(...of: Guard[]): AllGuard {
  return { kind: "all", of };
}
export function any(...of: Guard[]): AnyGuard {
  return { kind: "any", of };
}
export function not(of: Guard): NotGuard {
  return { kind: "not", of };
}

// ── the deterministic core ────────────────────────────────────────────────────────────────────────────────

/** A guard leaf's last reading: unknown until read. */
interface Reading {
  value: boolean | undefined;
  streak: number;
  /** A check's truthy value (G3: the action gets what the guard saw). */
  match?: unknown;
}

/** A leaf the core evaluates. Sense leaves read waves; check leaves are fed by {@link MachineCore.read}. */
export type CoreLeaf =
  | { kind: "sense"; via: "sense" | "said"; test: (wave: unknown) => boolean | undefined; qids?: readonly string[]; stable: number; label: string; r: Reading }
  | { kind: "check"; stable: number; label: string; r: Reading; stale: boolean; every?: number; fn?: () => unknown }
  | { kind: "after"; ms: number; label: string };

export type CoreNode = CoreLeaf | { kind: "all" | "any"; of: CoreNode[] } | { kind: "not"; of: CoreNode };

/** A transition as the core holds it. `act` is opaque: the driver runs it. */
export interface CoreTransition {
  readonly id: number;
  readonly from: string | null;
  readonly interrupt: boolean;
  readonly guard: CoreNode | null;
  readonly act: unknown;
  readonly acts: boolean;
  readonly to: Destination | null;
  readonly label: string;
  latched: boolean;
  metAt: number | null;
  addedAt: number;
}

export type MachineEvent =
  | { type: "entered"; state: string; from: string | null; at: number }
  | { type: "armed"; from: string; guard: string; at: number }
  | { type: "met"; from: string; guard: string; via: Via; at: number }
  /** A machine-owned question the server now answers, `ms` after it was sent. */
  | { type: "warm"; question: string; ms: number; at: number }
  | { type: "fired"; from: string; to: string; any: boolean; via: Via; guard: string; leadMs: number; actMs: number; at: number }
  | { type: "jump"; from: string; to: string; at: number }
  | { type: "miss"; state: string; pending: string[]; sinceMs: number; at: number }
  | { type: "ended"; end: End; state: string | null; reason?: string; at: number };

/** The driver's side of the core: run an action, abort one, report a miss. */
export interface CoreHooks {
  run(runId: number, act: unknown, info: { from: string | null; to: string | null; match: unknown }): void;
  abort(runId: number): void;
  miss(event: Extract<MachineEvent, { type: "miss" }>): void;
  event(event: MachineEvent): void;
}

type Tri = "T" | "F" | "U";

interface Run {
  id: number;
  tr: CoreTransition | null;
  enter: string | null;
}

interface Queued {
  act: unknown;
  enter: string | null;
}

/**
 * The machine's rules, with time passed in: the same inputs give the same events in TypeScript and Python
 * (conformance/fixtures/machine). The driver feeds waves, check readings, action ends and clock steps.
 */
export class MachineCore {
  state: string | null = null;
  end: End | null = null;
  readonly path: { from: string | null; to: string; via: Via | "start" | "at" | "jump"; at: number }[] = [];

  private transitions: CoreTransition[] = [];
  private order: string[] = [];
  private enteredAt = 0;
  private history: string | null = null;
  private detour = false;
  private running: Run | null = null;
  private queue: Queued[] = [];
  private nextId = 1;
  private lastProgress: number;
  private finished = false;
  private snapshot = new Set<CoreLeaf>();

  constructor(
    private readonly hooks: CoreHooks,
    readonly opts: { missMs: number; initial?: string | null; now: number },
  ) {
    this.lastProgress = opts.now;
    if (opts.initial) this.enter(opts.initial, opts.now, false, "start");
  }

  /** Every transition, in written order. */
  get all(): readonly CoreTransition[] {
    return this.transitions;
  }

  /** Whether an action runs. */
  get busy(): boolean {
    return this.running !== null || this.queue.length > 0;
  }

  /** Every leaf of every transition (the driver polls the check leaves). */
  leaves(): CoreLeaf[] {
    const out = new Set<CoreLeaf>();
    for (const t of this.transitions) forLeaves(t.guard, (leaf) => out.add(leaf));
    return [...out];
  }

  add(t: { from: string | null; interrupt: boolean; guard: CoreNode | null; act: unknown; acts: boolean; to: Destination | null; label: string }, now: number): CoreTransition {
    if (t.interrupt && t.from !== null) throw new Error("only an any transition can interrupt");
    const tr: CoreTransition = { ...t, id: this.nextId++, latched: false, metAt: null, addedAt: now };
    this.transitions.push(tr);
    this.hooks.event({ type: "armed", from: fromName(tr), guard: tr.label, at: now });
    // Plan order is the order states are first named: a from-state before its to-state.
    if (tr.from !== null) this.name(tr.from);
    if (tr.to !== null && !RESERVED[tr.to]) this.name(tr.to);
    this.lastProgress = now;
    // With no `at` and no entering action, the machine starts in the first transition's from-state.
    if (tr.from !== null && this.state === null && this.end === null && !this.entering()) this.enter(tr.from, now, false, "start");
    return tr;
  }

  /** Whether a queued or running action will enter a state. */
  private entering(): boolean {
    return (this.running?.enter ?? null) !== null || this.queue.some((q) => q.enter !== null);
  }

  /** Drop one transition. */
  drop(tr: CoreTransition): void {
    this.transitions = this.transitions.filter((t) => t !== tr);
  }

  /** `off "<state>"`: drop the transitions out of `state`. */
  remove(state: string, now: number): void {
    this.transitions = this.transitions.filter((t) => t.from !== state);
    this.lastProgress = now;
  }

  /** Drop every transition except `any`/`any!` ones (a replan keeps the standing interrupts). */
  clear(now: number): void {
    this.transitions = this.transitions.filter((t) => t.from === null);
    this.order = this.state ? [this.state] : [];
    this.finished = false;
    this.lastProgress = now;
  }

  /** `at "<state>"`: the screen is in `state` now. */
  at(state: string, now: number): void {
    if (this.end) return;
    this.name(state);
    this.detour = false;
    this.enter(state, now, false, "at");
    this.lastProgress = now;
  }

  /** A bare action: runs after the actions before it, in the current state; `enter` then moves the machine. */
  queueAction(act: unknown, enter: string | null, now: number): void {
    if (this.end) return;
    if (enter) this.name(enter);
    this.queue.push({ act, enter });
    this.lastProgress = now;
  }

  /** `done`: the plan is written. */
  finish(now: number): void {
    this.finished = true;
    this.lastProgress = now;
  }

  /** Progress the driver saw (the writer is still writing): the miss clock restarts. */
  touch(now: number): void {
    this.lastProgress = now;
  }

  /** The page changed: G1 holds no guard back any more. */
  changed(): void {
    for (const leaf of this.leaves()) if (leaf.kind === "check") leaf.stale = false;
  }

  /** A wave: every Sense leaf reads it. `test` returns undefined while its question is unanswered. */
  wave(wave: unknown): void {
    for (const leaf of this.leaves()) {
      if (leaf.kind !== "sense") continue;
      update(leaf.r, leaf.test(wave));
    }
  }

  /** A check leaf's reading: true/false, a value (truthy holds), or undefined (could not read). */
  read(leaf: CoreLeaf, value: unknown): void {
    if (leaf.kind !== "check") return;
    const v = value === undefined ? undefined : Boolean(value);
    update(leaf.r, v);
    leaf.r.match = v ? value : undefined;
    if (v === false) leaf.stale = false;
  }

  /** End the run now. */
  stop(end: End, now: number, reason?: string): void {
    if (this.end) return;
    if (this.running) {
      this.hooks.abort(this.running.id);
      this.running = null;
    }
    this.queue = [];
    this.end = end;
    this.hooks.event({ type: "ended", end, state: this.state, ...(reason ? { reason } : {}), at: now });
  }

  /** An action ended. A failed one ends the run `failed` unless the driver handles it. */
  done(runId: number, now: number, error?: string): void {
    const run = this.running;
    if (!run || run.id !== runId || this.end) return;
    this.running = null;
    this.lastProgress = now;
    if (error !== undefined) {
      this.stop("failed", now, error);
      return;
    }
    if (run.tr) this.move(run.tr, now, true);
    else if (run.enter) this.enter(run.enter, now, true, "action");
  }

  /** One evaluation: fire what holds, start the next queued action, end, jump or report a miss. */
  step(now: number): void {
    if (this.end || this.interrupted(now)) return;
    // While an action runs, guards that come true are marked met (their act time counts from there).
    const fire = this.firstReady(now);
    if (this.running || this.startQueued()) return;
    if (fire) this.fire(fire.t, fire.via, now);
    else this.idle(now);
  }

  /** The first armed transition that may fire; every armed one that may is marked met. */
  private firstReady(now: number): { t: CoreTransition; via: Via } | null {
    let fire: { t: CoreTransition; via: Via } | null = null;
    for (const t of this.armed()) {
      const via = this.ready(t, now);
      if (via) fire ??= { t, via };
    }
    return fire;
  }

  /** Nothing fired: end at `done`, or report a miss once nothing fired for missMs. */
  private idle(now: number): void {
    if (this.finished && !this.transitions.some((t) => t.from === this.state)) this.stop("done", now);
    else if (!this.detour && this.state !== null && now - this.lastProgress >= this.opts.missMs) this.onMiss(now);
  }

  /** `any!` fires at once, aborting the running action and dropping the queued ones. */
  private interrupted(now: number): boolean {
    for (const t of this.transitions) {
      const via = t.interrupt ? this.ready(t, now) : null;
      if (!via) continue;
      if (this.running) this.hooks.abort(this.running.id);
      this.running = null;
      this.queue = [];
      this.fire(t, via, now);
      return true;
    }
    return false;
  }

  private startQueued(): boolean {
    const queued = this.queue.shift();
    if (!queued) return false;
    this.snap();
    const id = this.nextId++;
    this.running = { id, tr: null, enter: queued.enter };
    this.hooks.run(id, queued.act, { from: this.state, to: queued.enter, match: undefined });
    return true;
  }

  /** Whether a transition may fire now (its guard holds and was seen false since it last fired): its via, or null. */
  private ready(t: CoreTransition, now: number): Via | null {
    const { v, via } = this.holds(t, now);
    if (v === "F") {
      t.latched = false;
      t.metAt = null;
    }
    if (v !== "T" || t.latched) return null;
    this.met(t, via, now);
    return via;
  }

  private met(t: CoreTransition, via: Via, now: number): void {
    if (t.metAt !== null) return;
    t.metAt = now;
    this.hooks.event({ type: "met", from: fromName(t), guard: t.label, via, at: now });
  }

  /** The armed transitions, in firing order: `any` ones first, then the current state's, each as written. */
  private armed(): CoreTransition[] {
    return [...this.transitions.filter((t) => t.from === null && !t.interrupt), ...this.transitions.filter((t) => t.from !== null && t.from === this.state)];
  }

  /** Whether a transition holds now (latch aside): its guard, or for none, not yet fired since entry. */
  private holds(t: CoreTransition, now: number): { v: Tri; via: Via } {
    if (!t.guard) return { v: "T", via: "entry" };
    return evaluate(t.guard, { inStateMs: now - this.enteredAt, level: false, inState: true });
  }

  private fire(t: CoreTransition, via: Via, now: number): void {
    const from = this.state ?? "";
    if (t.from === null && !this.detour) this.history = this.state;
    t.latched = true;
    const to = t.to === null ? from : t.to === "back" ? (this.history ?? from) : t.to;
    const armedAt = Math.max(t.addedAt, t.from === null ? t.addedAt : this.enteredAt);
    const metAt = t.metAt ?? now;
    this.hooks.event({
      type: "fired",
      from,
      to,
      any: t.from === null,
      via,
      guard: t.label,
      leadMs: Math.max(0, metAt - armedAt),
      actMs: Math.max(0, now - metAt),
      at: now,
    });
    t.metAt = null;
    this.lastProgress = now;
    if (t.acts) {
      this.snap();
      const id = this.nextId++;
      this.running = { id, tr: t, enter: null };
      this.hooks.run(id, t.act, { from: this.state, to, match: matchOf(t.guard) });
      return;
    }
    this.move(t, now, false);
  }

  /** After a transition's actions (or none): go to its to-state. */
  private move(t: CoreTransition, now: number, acted: boolean): void {
    const to = t.to;
    if (to === "done" || to === "stopped") {
      this.stop(to, now);
      return;
    }
    if (to === null) {
      // Stays: a self-loop with no to-state. G1 still holds back what held before the action.
      if (acted && this.state) this.stale(this.state);
      return;
    }
    if (to === "back") {
      const back = this.history ?? this.state;
      this.detour = false;
      this.history = null;
      if (back) this.enter(back, now, acted, "transition");
      return;
    }
    // An `any` transition to a named state starts a detour: `back` returns from it, and it holds the miss clock.
    this.detour = t.from === null;
    this.enter(to, now, acted, "transition");
  }

  private enter(state: string, now: number, acted: boolean, how: "start" | "at" | "transition" | "action" | "jump"): void {
    const prev = this.state;
    this.state = state;
    this.enteredAt = now;
    this.name(state);
    if (prev !== state) {
      for (const t of this.transitions) {
        if (t.from !== state) continue;
        t.latched = false;
        t.metAt = null;
      }
    }
    if (acted) this.stale(state);
    this.snapshot.clear();
    if (how !== "transition" || prev !== state) this.hooks.event({ type: "entered", state, from: prev, at: now });
    this.path.push({ from: prev, to: state, via: how === "start" || how === "at" || how === "jump" ? how : "entry", at: now });
  }

  /** G1: a DOM leaf of `state`'s transitions that held before the action counts once seen false or the page changes. */
  private stale(state: string): void {
    for (const t of this.transitions) {
      if (t.from !== state) continue;
      forLeaves(t.guard, (leaf) => {
        if (leaf.kind === "check" && this.snapshot.has(leaf)) leaf.stale = true;
      });
    }
  }

  /** The DOM leaves that hold as an action starts (G1's "digest read before those actions"). */
  private snap(): void {
    this.snapshot.clear();
    for (const leaf of this.leaves()) {
      if (leaf.kind === "check" && leafValue(leaf, { ...LEVEL, level: false }) === "T") this.snapshot.add(leaf);
    }
  }

  /** Miss: jump to the furthest state, at or after this one in plan order, with a transition that holds. */
  private onMiss(now: number): void {
    const here = this.order.indexOf(this.state!);
    let best: CoreTransition | null = null;
    let bestAt = -1;
    for (const t of this.transitions) {
      if (t.from === null) continue;
      const at = this.order.indexOf(t.from);
      if (at < here || at <= bestAt) continue;
      // Levels: latches and G1 aside; `after` and guardless transitions do not count.
      if (!t.guard || evaluate(t.guard, LEVEL).v !== "T") continue;
      best = t;
      bestAt = at;
    }
    if (best) {
      const from = this.state!;
      const target = best.from!;
      this.hooks.event({ type: "jump", from, to: target, at: now });
      if (target !== from) this.enter(target, now, false, "jump");
      best.latched = false;
      this.fire(best, viaOf(best.guard!, true), now);
      return;
    }
    const pending = this.armed().map((t) => t.label || "(entry)");
    const event = { type: "miss" as const, state: this.state!, pending, sinceMs: now - this.lastProgress, at: now };
    this.lastProgress = now;
    this.hooks.event(event);
    this.hooks.miss(event);
  }

  private name(state: string): void {
    if (!this.order.includes(state)) this.order.push(state);
  }
}

const RESERVED: Record<string, true> = { back: true, done: true, stopped: true };

function fromName(t: CoreTransition): string {
  return t.from ?? (t.interrupt ? "any!" : "any");
}

function update(r: Reading, v: boolean | undefined): void {
  if (v === undefined) {
    r.value = undefined;
    r.streak = 0;
  } else if (v) {
    r.value = true;
    r.streak += 1;
  } else {
    r.value = false;
    r.streak = 0;
  }
}

function forLeaves(n: CoreNode | null, f: (leaf: CoreLeaf) => void): void {
  if (!n) return;
  if (n.kind === "not") forLeaves(n.of, f);
  else if ("of" in n) n.of.forEach((x) => forLeaves(x, f));
  else f(n);
}

/** How a guard is read: `level` ignores G1 (a miss's one-time check); the `after` clock runs only `inState`. */
interface EvalCtx {
  inStateMs: number;
  level: boolean;
  inState: boolean;
}

const LEVEL: EvalCtx = { inStateMs: 0, level: true, inState: false };

function leafValue(leaf: CoreLeaf, e: EvalCtx): Tri {
  if (leaf.kind === "after") return e.inState && e.inStateMs >= leaf.ms ? "T" : "F";
  if (leaf.kind === "check" && leaf.stale && !e.level) return "U";
  return readingValue(leaf.r, leaf.stable);
}

function readingValue(r: Reading, stable: number): Tri {
  if (r.value === undefined) return "U";
  if (!r.value) return "F";
  return r.streak >= stable ? "T" : "U";
}

/** Kleene logic over leaves; `via` is the first leaf that made it true. */
function evaluate(n: CoreNode, e: EvalCtx): { v: Tri; via: Via } {
  switch (n.kind) {
    case "all":
      return allOf(n.of, e);
    case "any":
      return anyOf(n.of, e);
    case "not": {
      const v = evaluate(n.of, e).v;
      return { v: v === "T" ? "F" : v === "F" ? "T" : "U", via: viaOf(n.of, false) };
    }
    default:
      return { v: leafValue(n, e), via: leafVia(n) };
  }
}

function allOf(of: CoreNode[], e: EvalCtx): { v: Tri; via: Via } {
  let v: Tri = "T";
  let via: Via = "entry";
  for (const x of of) {
    const r = evaluate(x, e);
    if (r.v === "F") return { v: "F", via };
    if (r.v === "U") v = "U";
    else if (via === "entry") via = r.via;
  }
  return { v, via };
}

function anyOf(of: CoreNode[], e: EvalCtx): { v: Tri; via: Via } {
  let v: Tri = "F";
  for (const x of of) {
    const r = evaluate(x, e);
    if (r.v === "T") return r;
    if (r.v === "U") v = "U";
  }
  return { v, via: "entry" };
}

function leafVia(leaf: CoreLeaf): Via {
  return leaf.kind === "check" ? "dom" : leaf.kind === "after" ? "after" : leaf.via;
}

function viaOf(n: CoreNode, firstTrue: boolean): Via {
  let out: Via | null = null;
  forLeaves(n, (leaf) => {
    if (out) return;
    if (!firstTrue || leafValue(leaf, LEVEL) === "T") out = leafVia(leaf);
  });
  return out ?? "entry";
}

function matchOf(n: CoreNode | null): unknown {
  let out: unknown;
  forLeaves(n, (leaf) => {
    if (out === undefined && leaf.kind === "check" && leaf.r.value) out = leaf.r.match;
  });
  return out;
}

// ── the driver ────────────────────────────────────────────────────────────────────────────────────────────

/** What an action gets. */
export interface ActionContext {
  /** Aborts when an `any!` transition interrupts it or the machine stops. */
  signal: AbortSignal;
  /** The value the firing `check` guard returned (G3: the read the guard saw). */
  match: unknown;
  from: string | null;
  to: string | null;
}

export type Action = (ctx: ActionContext) => unknown;

export interface TransitionSpec {
  /** A state name, `any` (waits for the running action) or `any!` (aborts it). */
  from: string;
  /** No guard: fires on entering `from`. */
  when?: Guard;
  do?: Action;
  /** A state name, `back`, `done` or `stopped`; none stays in `from`. */
  to?: Destination;
  /** Log label for the guard (`url "…"`). */
  label?: string;
}

export interface MissInfo {
  state: string;
  pending: string[];
  sinceMs: number;
}

export interface Outcome {
  end: End;
  state: string | null;
  reason?: string;
  path: { from: string | null; to: string; via: string; at: number }[];
  ms: number;
}

export interface MachineOptions {
  /** The state the machine starts in (else `at`, an entering action, or the first transition's from-state). */
  initial?: string;
  missMs?: number;
  pollMs?: number;
  /** Consecutive true waves a Sense guard needs (default 2). */
  stable?: number;
  /** A miss nothing could jump from. Without it, the run ends `missed`. */
  onMiss?: (miss: MissInfo) => void;
  onEvent?: (event: MachineEvent) => void;
  /** An action threw. Return true to go on as if it ended; without it, the run ends `failed`. */
  onError?: (error: unknown, ctx: { from: string | null; to: string | null }) => boolean | void;
  /** @internal test seam */
  now?: () => number;
}

/** A transition handle. */
export interface TransitionHandle {
  remove(): void;
}

/**
 * The machine, driven live. Sense guards read the session's waves; the questions they use are added to the
 * session (as one revision per tick) when their transition is added, and removed when the last transition
 * using them goes.
 */
export class Machine {
  readonly core: MachineCore;
  private readonly session: Session | null;
  private readonly opts: MachineOptions;
  private readonly now: () => number;
  private readonly stable: number;
  private readonly pollMs: number;
  private readonly owned = new Map<string, Question>();
  private readonly refs = new Map<string, number>();
  private readonly runs = new Map<number, AbortController>();
  private readonly lastPoll = new Map<CoreLeaf, number>();
  private readonly startedAt: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private polling = false;
  private waveSub: { cancel(): void } | null = null;
  private readonly settledP: Promise<Outcome>;
  private resolveSettled!: (o: Outcome) => void;

  constructor(session: Session | null, opts: MachineOptions = {}) {
    this.session = session;
    this.opts = opts;
    this.now = opts.now ?? Date.now;
    this.stable = opts.stable ?? STABLE_WAVES;
    this.pollMs = opts.pollMs ?? POLL_MS;
    this.startedAt = this.now();
    const { promise, resolve } = Promise.withResolvers<Outcome>();
    this.settledP = promise;
    this.resolveSettled = resolve;
    this.core = new MachineCore(
      {
        run: (id, act, info) => this.run(id, act as Action | undefined, info),
        abort: (id) => this.runs.get(id)?.abort(new Error("interrupted")),
        miss: (e) => this.miss(e),
        event: (e) => this.event(e),
      },
      { missMs: opts.missMs ?? MISS_MS, initial: opts.initial ?? null, now: this.startedAt },
    );
    this.waveSub = session?.context.onWave((ctx) => this.onWave(ctx.latest())) ?? null;
    this.timer = setInterval(() => void this.poll(), this.pollMs);
  }

  /** The current state's name. */
  get state(): string | null {
    return this.core.state;
  }

  /** A yes/no Sense question the machine owns: added to the session when a transition uses it. A name the app
   * registered itself cannot be owned (removing it with the last transition would take it from the app). */
  noul(name: string, init: { instructions: string; criteria?: NoulCriteria }): Question {
    if (!this.owned.has(name) && this.session?.questions.some((q) => q.name === name)) {
      throw new Error(`question "${name}" is registered by the app; the machine cannot own it`);
    }
    const q = new Question({ name, kind: "noul", instructions: init.instructions, criteria: init.criteria });
    this.owned.set(name, q);
    return q;
  }

  /** Builder: `m.in("inbox open").when(guard, action).to("composing")`. */
  in(from: string): { when(guard?: Guard, action?: Action): { to(to?: Destination): TransitionHandle } } {
    return {
      when: (guard, action) => ({ to: (to) => this.transition({ from, when: guard, do: action, to }) }),
    };
  }

  /** Add a transition. Its Sense questions join the session now, so they warm up before the state is reached. */
  transition(spec: TransitionSpec): TransitionHandle {
    const interrupt = spec.from === "any!";
    const from = spec.from === "any" || interrupt ? null : spec.from;
    const qids = new Set<string>();
    const guard = spec.when === undefined ? null : this.compile(spec.when, qids);
    const label = spec.label ?? (spec.when ? labelOf(spec.when) : "");
    const tr = this.core.add({ from, interrupt, guard, act: spec.do, acts: spec.do !== undefined, to: spec.to ?? null, label }, this.now());
    this.retain(qids);
    this.step();
    return {
      remove: () => {
        if (!this.core.all.includes(tr)) return;
        this.core.drop(tr);
        this.release(qids);
      },
    };
  }

  /** A bare action, run after the ones before it; `enter` then moves the machine. */
  action(act: Action, enter?: string): void {
    this.core.queueAction(act, enter ?? null, this.now());
    this.step();
  }

  /** The screen is in `state` now. */
  at(state: string): void {
    this.core.at(state, this.now());
    this.step();
  }

  /** Drop the transitions out of `from`. */
  remove(from: string): void {
    const gone = this.core.all.filter((t) => t.from === from);
    this.core.remove(from, this.now());
    for (const t of gone) this.release(qidsOf(t.guard, this.owned));
  }

  /** Drop every transition except `any`/`any!` ones. */
  clear(): void {
    const gone = this.core.all.filter((t) => t.from !== null);
    this.core.clear(this.now());
    for (const t of gone) this.release(qidsOf(t.guard, this.owned));
  }

  /** The page changed (navigation, a new view): G1 holds nothing back any more. */
  changed(): void {
    this.core.changed();
    this.step();
  }

  /** Re-read the check guards now instead of at the next poll. */
  poke(): void {
    this.lastPoll.clear();
    void this.poll();
  }

  /** The plan's writer is still writing: restart the miss clock. */
  touch(): void {
    this.core.touch(this.now());
  }

  /** The plan is written: the run ends at `done`, or in a state with no transitions of its own. */
  finish(): void {
    this.core.finish(this.now());
    this.step();
  }

  /** End the run as `stopped` (or another end), aborting the running action. */
  stop(reason?: string, end: End = "stopped"): void {
    this.core.stop(end, this.now(), reason);
  }

  /** Resolves when the run ends. */
  settled(): Promise<Outcome> {
    return this.settledP;
  }

  private compile(g: Guard, qids: Set<string>): CoreNode {
    if (typeof g === "function") return this.senseLeaf(seen(g), qids);
    switch (g.kind) {
      case "check":
        return { kind: "check", stable: g.stable ?? 1, label: labelOf(g), r: { value: undefined, streak: 0 }, stale: false, every: g.every, fn: g.fn };
      case "sense":
        return this.senseLeaf(g, qids);
      case "after":
        return { kind: "after", ms: g.seconds * 1000, label: labelOf(g) };
      case "not":
        return { kind: "not", of: this.compile(g.of, qids) };
      default:
        return { kind: g.kind, of: g.of.map((x) => this.compile(x, qids)) };
    }
  }

  private senseLeaf(g: SenseGuard, qids: Set<string>): CoreLeaf {
    const ids = predicateQids(g.pred);
    for (const id of ids) qids.add(id);
    const pred = g.pred;
    const test = (wave: unknown): boolean | undefined => {
      if (!(wave instanceof Wave) || !ids.every((id) => wave.has(id))) return undefined;
      try {
        return pred(wave);
      } catch {
        return undefined;
      }
    };
    return { kind: "sense", via: g.via, test, qids: ids, stable: g.stable ?? this.stable, label: labelOf(g), r: { value: undefined, streak: 0 } };
  }

  private retain(qids: Set<string>): void {
    const add: Question[] = [];
    for (const id of qids) {
      const q = this.owned.get(id);
      if (!q) continue;
      const n = this.refs.get(id) ?? 0;
      this.refs.set(id, n + 1);
      if (n === 0) add.push(q);
    }
    if (!add.length || !this.session) return;
    this.session.addQuestions(add).then(
      (latch) => {
        for (const q of add) this.event({ type: "warm", question: q.name, ms: latch.ms, at: this.now() });
      },
      () => {},
    );
  }

  private release(qids: Iterable<string>): void {
    const remove: string[] = [];
    for (const id of qids) {
      const n = this.refs.get(id);
      if (n === undefined) continue;
      if (n <= 1) {
        this.refs.delete(id);
        remove.push(id);
      } else this.refs.set(id, n - 1);
    }
    if (remove.length && this.session) void this.session.removeQuestions(remove);
  }

  private onWave(wave: Wave | null): void {
    if (!wave || this.core.end) return;
    this.core.wave(wave);
    this.step();
  }

  private async poll(): Promise<void> {
    if (this.polling || this.core.end) return;
    this.polling = true;
    try {
      const now = this.now();
      const due = this.core.leaves().filter((l): l is Extract<CoreLeaf, { kind: "check" }> => {
        if (l.kind !== "check" || !l.fn) return false;
        return now - (this.lastPoll.get(l) ?? -Infinity) >= (l.every ?? this.pollMs);
      });
      const values = await Promise.all(
        due.map(async (leaf) => {
          this.lastPoll.set(leaf, now);
          try {
            return await leaf.fn!();
          } catch {
            return undefined;
          }
        }),
      );
      due.forEach((leaf, i) => this.core.read(leaf, values[i]));
    } finally {
      this.polling = false;
    }
    this.step();
  }

  private step(): void {
    this.core.step(this.now());
  }

  private run(id: number, act: Action | undefined, info: { from: string | null; to: string | null; match: unknown }): void {
    const controller = new AbortController();
    this.runs.set(id, controller);
    const finish = (error?: unknown): void => {
      this.runs.delete(id);
      if (controller.signal.aborted) return;
      let message: string | undefined;
      if (error !== undefined && !this.opts.onError?.(error, info)) message = error instanceof Error ? error.message : String(error);
      this.core.done(id, this.now(), message);
      this.step();
    };
    queueMicrotask(() => {
      try {
        Promise.resolve(act?.({ signal: controller.signal, match: info.match, from: info.from, to: info.to })).then(
          () => finish(),
          (err: unknown) => finish(err ?? new Error("action failed")),
        );
      } catch (err) {
        finish(err ?? new Error("action failed"));
      }
    });
  }

  private miss(e: Extract<MachineEvent, { type: "miss" }>): void {
    if (this.opts.onMiss) this.opts.onMiss({ state: e.state, pending: e.pending, sinceMs: e.sinceMs });
    else this.core.stop("missed", this.now());
  }

  private event(e: MachineEvent): void {
    try {
      this.opts.onEvent?.(e);
    } catch (err) {
      console.error(`[sense] machine onEvent threw: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (e.type === "ended") this.close(e);
  }

  private close(e: Extract<MachineEvent, { type: "ended" }>): void {
    clearInterval(this.timer ?? undefined);
    this.timer = null;
    this.waveSub?.cancel();
    const owned = [...this.refs.keys()];
    this.refs.clear();
    if (owned.length && this.session && !this.session.closed) void this.session.removeQuestions(owned);
    this.resolveSettled({
      end: e.end,
      state: e.state,
      ...(e.reason ? { reason: e.reason } : {}),
      path: this.core.path.slice(),
      ms: e.at - this.startedAt,
    });
  }
}

/** The log line for a fired transition or a miss: `"inbox open" -> "composing" (dom), lead 320 ms, act 140 ms after met`. */
export function describeEvent(e: MachineEvent): string | undefined {
  switch (e.type) {
    case "fired":
      return `${JSON.stringify(e.from)} -> ${RESERVED[e.to] ? e.to : JSON.stringify(e.to)} (${e.via}), lead ${Math.round(e.leadMs)} ms, act ${Math.round(e.actMs)} ms after met`;
    case "jump":
      return `miss in ${JSON.stringify(e.from)}: jumped to ${JSON.stringify(e.to)}`;
    case "miss":
      return `miss in ${JSON.stringify(e.state)}: replanned`;
    default:
      return undefined;
  }
}

function predicateQids(pred: Predicate): string[] {
  const out = new Set<string>();
  const walk = (p: Predicate): void => {
    const n = p.node;
    if (n.t === "not") walk(n.of);
    else if ("of" in n) n.of.forEach(walk);
    else out.add(subjectQid(n.subject));
  };
  walk(pred);
  return [...out];
}

function subjectQid(s: Subject): string {
  return "id" in s ? s.id : s.question;
}

/** The machine-owned questions a node's Sense leaves read. */
function qidsOf(n: CoreNode | null, owned: Map<string, Question>): string[] {
  const out: string[] = [];
  forLeaves(n, (leaf) => {
    if (leaf.kind === "sense") for (const id of leaf.qids ?? []) if (owned.has(id)) out.push(id);
  });
  return out;
}

function labelOf(g: Guard): string {
  if (typeof g === "function") return predicateQids(g).join(" & ");
  if ("label" in g && g.label) return g.label;
  switch (g.kind) {
    case "check":
      return "check";
    case "sense":
      return `${g.via === "said" ? "said " : ""}${predicateQids(g.pred).join(" & ")}`;
    case "after":
      return `after ${g.seconds}s`;
    case "not":
      return `not ${labelOf(g.of)}`;
    default:
      return g.of.map(labelOf).join(g.kind === "all" ? " and " : " or ");
  }
}
