/**
 * The plan-line interpreter: feeds rev 9 lines to a {@link Machine} and runs their actions through an
 * {@link Executor} (a browser, a dry run, or nothing).
 */
import {
  after,
  heard,
  Machine,
  seen,
  type Action,
  type ActionContext,
  type Guard,
  type MachineEvent,
  type Outcome,
} from "./machine.ts";
import { fillSlots, formatLine, formatWhen, namePattern, parseLine, type ActionLine, type Line, type Look, type When } from "./lines.ts";
import { Question } from "./question.ts";
import type { Session } from "./session.ts";

/** What the interpreter hands an executor: a screen action, `w` (read the page), or `look`. */
export type ExecLine = ActionLine | { op: "w" };

export interface ActResult {
  ok: boolean;
  error?: string;
  /** What the action read back (`w`: the page digest). */
  answer?: string;
  /** The action changed the page: guards held back since before it count again. */
  pageChanged?: boolean;
}

/** Where actions happen. `url`/`find` back the `url` and `has` guards; without them those guards never hold. */
export interface Executor {
  act(line: ExecLine, ctx: { signal: AbortSignal; confirmed: boolean; match: unknown }): Promise<ActResult>;
  url?(): Promise<string>;
  /** Truthy when a control with this role and name (and value) is on the page; the value reaches the action as `match`. */
  find?(role: string, name: string | RegExp, value?: string): Promise<unknown>;
  /** JPEG frames of the screen, for Sense screen guards. */
  frames?(fps: number): AsyncIterable<Uint8Array>;
  /** Calls `cb` when the page navigates. */
  onPageChange?(cb: () => void): void;
  /** A dry run: in each state, the first page guard that leaves it holds. */
  readonly dryRun?: boolean;
  close(): Promise<void>;
}

export type InterpreterEvent =
  | MachineEvent
  | { type: "act"; line: string; ok: boolean; error?: string; answer?: string; ms: number }
  | { type: "say"; text: string }
  | { type: "look"; question: string; answer: string | boolean | null }
  | { type: "skip"; line: string; error: string };

export interface InterpreterOptions {
  executor: Executor;
  /** Sense guards, `said` guards and `look` need a session; without one they never hold. */
  session?: Session;
  /** `ask`: a `confirm` line asks `confirm`; `always` says yes; `never` says no. */
  confirm?: "ask" | "always" | "never";
  /** Answers a `confirm` line in `ask` mode (a TTY prompt). Without it, the answer is no. */
  ask?: (question: string) => Promise<boolean>;
  /** `$name` values for transition programs. */
  slots?: Record<string, string>;
  missMs?: number;
  pollMs?: number;
  /** Frames per second sent to Sense while a screen guard is armed. */
  fps?: number;
  onEvent?: (event: InterpreterEvent) => void;
}

/** A click on a control named like this needs a `confirm` yes first. */
export const CONFIRM_GATE = /send|delete|pay|buy|post|submit/i;
const LOOK_TIMEOUT_MS = 10_000;
/** The lines an executor runs (`say` is reported, not run). */
const EXEC_OPS: Record<string, true> = { c: true, f: true, t: true, k: true, go: true, s: true, drag: true, dx: true, say: true, w: true };

function isExecLine(line: Line): line is ExecLine {
  return EXEC_OPS[line.op] === true;
}

function actEvent(line: string, res: ActResult, ms: number): InterpreterEvent {
  const event: Extract<InterpreterEvent, { type: "act" }> = { type: "act", line, ok: res.ok, ms };
  if (res.error) event.error = res.error;
  if (res.answer) event.answer = res.answer;
  return event;
}

/**
 * Runs plan lines as they arrive: actions queue in order, `in` lines arm transitions, `done` (or {@link end})
 * says the plan is written. While the input is open, a miss clears the plan and waits for new lines.
 */
export class Interpreter {
  readonly machine: Machine;
  /** The canonical text of every action that ran, in order (a recording). */
  readonly ran: string[] = [];
  /** The `? <ask>` line's question, when the plan had one. */
  ask: string | null = null;
  private readonly opts: InterpreterOptions;
  private readonly firstExit = new Map<string, symbol>();
  private open = true;
  private confirmed = false;
  private frames: { detach(): void } | null = null;

  constructor(opts: InterpreterOptions) {
    this.opts = opts;
    this.machine = new Machine(opts.session ?? null, {
      missMs: opts.missMs,
      pollMs: opts.pollMs,
      onMiss: () => (this.open ? this.machine.clear() : this.machine.stop(undefined, "missed")),
      onEvent: (e) => this.emit(e),
    });
    opts.executor.onPageChange?.(() => this.machine.changed());
    void this.machine.settled().then(() => this.frames?.detach());
  }

  /** One plan line. A line that does not parse is reported and skipped, never run. */
  feed(src: string): void {
    const text = src.trim();
    if (!text || text.startsWith("#")) return;
    const line = parseLine(text);
    if (typeof line === "string") {
      this.emit({ type: "skip", line: text, error: line });
      return;
    }
    this.machine.touch();
    this.apply(line, text);
  }

  /** The plan's writer is still writing: the miss clock restarts. */
  touch(): void {
    this.machine.touch();
  }

  /** The input ended: the plan is written. */
  end(): void {
    this.open = false;
    this.machine.finish();
  }

  settled(): Promise<Outcome> {
    return this.machine.settled();
  }

  private apply(line: Line, text: string): void {
    switch (line.op) {
      case "in":
        this.transition(line);
        return;
      case "at":
        this.machine.at(line.state);
        return;
      case "off":
        this.off(line, text);
        return;
      case "done":
        this.machine.finish();
        return;
      case "ask":
        this.ask = line.question;
        return;
      default:
        this.machine.action((ctx) => this.run(line, ctx), "enter" in line ? line.enter : undefined);
    }
  }

  private off(line: Extract<Line, { op: "off" }>, text: string): void {
    if ("state" in line) {
      this.machine.remove(line.state);
      this.firstExit.delete(line.state);
    } else this.emit({ type: "skip", line: text, error: "modules are not loaded here" });
  }

  private transition(line: Extract<Line, { op: "in" }>): void {
    const from = line.from ?? (line.interrupt ? "any!" : "any");
    const to = typeof line.to === "string" ? line.to : line.to.state;
    const program = line.program;
    const act: Action | undefined = program.length ? (ctx) => this.program(program, ctx) : undefined;
    const when = line.when ? this.guard(line.when, line.from, to) : undefined;
    this.machine.transition({ from, when, do: act, to, label: line.when ? formatWhen(line.when) : "" });
  }

  /** A line's guard as a machine guard. */
  private guard(when: When, from: string | null, to: string): Guard {
    switch (when.kind) {
      case "url":
      case "has":
        return this.pageGuard(when, from, to);
      case "sense":
        return seen(this.question(when.question).eq(true), { label: formatWhen(when) });
      case "said":
        return heard(this.question(when.question).eq(true), { label: formatWhen(when) });
      default:
        return after(when.seconds);
    }
  }

  private pageGuard(when: Extract<When, { kind: "url" | "has" }>, from: string | null, to: string): Guard {
    const label = formatWhen(when);
    const exec = this.opts.executor;
    if (exec.dryRun) return this.dryGuard(from, to, label);
    if (when.kind === "url") return { kind: "check", label, fn: async () => (exec.url ? (await exec.url()).includes(when.text) : false) };
    return { kind: "check", label, fn: () => exec.find?.(when.role, namePattern(when.name), when.value) ?? false };
  }

  /** A dry run walks the plan: in each state, the first page guard that leaves it holds. */
  private dryGuard(from: string | null, to: string, label: string): Guard {
    const token = Symbol(label);
    if (from !== null && to !== from && !this.firstExit.has(from)) this.firstExit.set(from, token);
    return { kind: "check", label, fn: () => from !== null && this.machine.state === from && this.firstExit.get(from) === token };
  }

  /** A machine-owned yes/no question; its frames start flowing when the first one is armed. */
  private question(text: string): Question {
    this.startFrames();
    return this.machine.noul(questionName(text), { instructions: text });
  }

  private startFrames(): void {
    const { session, executor } = this.opts;
    if (this.frames || !session || !executor.frames) return;
    const frames = executor.frames(this.opts.fps ?? 2);
    this.frames = { detach: () => {} };
    void session.attach({ video: frames }).then((h) => (this.frames = h));
  }

  /** A transition's program: each line in order, `$slots` filled. */
  private async program(program: readonly string[], ctx: ActionContext): Promise<void> {
    for (const src of program) {
      if (ctx.signal.aborted) return;
      const line = parseLine(fillSlots(src, this.opts.slots ?? {}));
      if (typeof line === "string") throw new Error(`${src}: ${line}`);
      await this.run(line, ctx);
    }
  }

  /** One line of a program or a bare action. A failed action throws (the run ends `failed`). */
  private async run(line: Line, ctx: ActionContext): Promise<void> {
    if (isExecLine(line)) return this.act(line, ctx);
    switch (line.op) {
      case "confirm":
        await this.confirm(line.question);
        return;
      case "look":
        await this.look(line);
        return;
      case "esc":
        this.machine.stop(line.reason, "escalated");
        return;
      default:
        throw new Error(`${formatLine(line)} cannot run as an action`);
    }
  }

  private async act(line: ExecLine, ctx: ActionContext): Promise<void> {
    const text = formatLine(line);
    if (line.op === "say") {
      this.emit({ type: "say", text: line.text });
      return;
    }
    const t0 = performance.now();
    const res = await this.execute(line, ctx);
    this.emit(actEvent(text, res, Math.round(performance.now() - t0)));
    if (!res.ok) throw new Error(`${text}: ${res.error ?? "failed"}`);
    this.ran.push(text);
    if (res.pageChanged) this.machine.changed();
  }

  /** The executor runs the line, behind the confirm gate: a click on a send/delete/pay… control needs a `confirm` yes first. */
  private execute(line: ExecLine, ctx: ActionContext): Promise<ActResult> {
    const gated = line.op === "c" && "role" in line.target && CONFIRM_GATE.test(line.target.name);
    const confirmed = this.opts.confirm === "always" || this.confirmed;
    if (gated) this.confirmed = false;
    if (gated && !confirmed) return Promise.resolve({ ok: false, error: "needs a confirm yes first" });
    return this.opts.executor.act(line, { signal: ctx.signal, confirmed, match: ctx.match });
  }

  private async confirm(question: string): Promise<void> {
    const mode = this.opts.confirm ?? "ask";
    const yes = mode === "always" || (mode === "ask" && (await this.opts.ask?.(question)) === true);
    if (!yes) {
      this.machine.stop(`not confirmed: ${question}`);
      return;
    }
    this.confirmed = true;
  }

  /** `look`: one Sense answer about the screen, reported as an event. */
  private async look(line: Look): Promise<void> {
    const session = this.opts.session;
    if (!session) throw new Error("look needs a Sense session");
    this.startFrames();
    const name = questionName(line.question);
    const { promise, resolve } = Promise.withResolvers<string | boolean | null>();
    const timer = setTimeout(() => resolve(null), LOOK_TIMEOUT_MS);
    const sub = session.context.onWave((c) => {
      const wave = c.latest();
      if (!wave?.has(name)) return;
      const r = wave.result(name);
      resolve(r.kind === "noul" ? r.value === true : r.top);
    });
    session.addQuestions([lookQuestion(name, line)]).catch(() => resolve(null));
    const answer = await promise;
    clearTimeout(timer);
    sub.cancel();
    void session.removeQuestions([name]);
    this.emit({ type: "look", question: line.question, answer });
  }

  private emit(e: InterpreterEvent): void {
    try {
      this.opts.onEvent?.(e);
    } catch (err) {
      console.error(`[sense] interpreter onEvent threw: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

/** A stable question name for a guard's text: a slug, and a hash so two long questions never share one. */
export function questionName(text: string): string {
  let h = 0x811c9dc5;
  for (const ch of text) h = Math.imul(h ^ ch.codePointAt(0)!, 0x01000193) >>> 0;
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40);
  return `q_${slug}_${h.toString(16).padStart(8, "0").slice(0, 6)}`;
}

/** A `look` line's question: yes/no, one of its options, or a point on its ordered options. */
function lookQuestion(name: string, look: Look): Question {
  const options = look.options ?? [];
  const criteria = look.kind === "choice" ? Object.fromEntries(options.map((o) => [o, o])) : look.kind === "score" ? options : undefined;
  return new Question({ name, kind: look.kind, instructions: look.question, criteria });
}
