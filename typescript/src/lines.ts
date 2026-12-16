/**
 * Plan lines (grammar rev 9): action lines and the state-machine lines `at`, `in`, `off` and `done`.
 *
 * One line per action or transition; each line is run or armed the moment its newline arrives
 * ({@link LineSplitter}). Text after a verb that takes text is quoted ("…", JSON escapes; curly quotes are
 * read too) or bare: a bare text is the rest of the line. A target is `N` (a digest ref), `x,y` (a point in
 * the frame), or a role with a quoted name or a `/regex/` name (`c link "412 comments"`, `c link /\d+ comments/`).
 *
 *   <action> [-> "<state>"]
 *   at "<state>"
 *   in <from> [when <guard>] : [<line>; <line>…] -> <to>
 *   off "<state>"
 *   done
 *
 *   <from>   := "<state>" | any | any!
 *   <guard>  := url "<text>" | has <role> "<name>"[ = "<value>"] | "<question>" | said "<question>" | after <n>s
 *   <to>     := "<state>" | back | done | stopped
 *   <action> := c | f | t | k | go | s | drag | dx | say
 *
 * The other lines (`w`, `confirm`, `look`, `esc`, `? <ask>`, `off <module-id>`) take no `-> "<state>"`.
 */

/** Where a line acts: a digest ref, a role and accessible name (`/…/` names are regexes), or a frame point. */
export type Target = { ref: number } | { role: string; name: string } | { x: number; y: number };

/** What a transition waits for. `url`/`has` read the page; `sense`/`said` ask Sense; `after` is time in the from-state. */
export type When =
  | { kind: "url"; text: string }
  | { kind: "has"; role: string; name: string; value?: string }
  | { kind: "sense"; question: string }
  | { kind: "said"; question: string }
  | { kind: "after"; seconds: number };

/** Where a transition leads: a named state, back to the state an `any` transition interrupted, or the end. */
export type To = { state: string } | "back" | "done" | "stopped";

/** A line that acts on the screen or speaks; `enter` is its `-> "<state>"`. */
export type ActionLine =
  | { op: "c"; target: Target; enter?: string }
  | { op: "f"; target: Target; text: string; enter?: string }
  | { op: "t"; text: string; enter?: string }
  | { op: "k"; keys: string[]; enter?: string }
  | { op: "go"; url: string; enter?: string }
  | { op: "s"; dir: "down" | "up"; enter?: string }
  | { op: "drag"; from: Target; to: Target; enter?: string }
  | { op: "dx"; instruction: string; enter?: string }
  | { op: "say"; text: string; enter?: string };

/** A question Sense answers about the screen: yes/no, one of `options`, or a point on the ordered `options`. */
export interface Look {
  kind: "noul" | "choice" | "score";
  question: string;
  options?: string[];
}

export type Line =
  | ActionLine
  | { op: "w" }
  | { op: "confirm"; question: string }
  | ({ op: "look" } & Look)
  | { op: "esc"; reason: string }
  /** A transition. `from` null is `any`; `interrupt` marks `any!`. No `when`: it fires on entering `from`. */
  | { op: "in"; from: string | null; interrupt?: true; when?: When; program: string[]; to: To }
  | { op: "at"; state: string }
  | { op: "off"; state: string }
  | { op: "off"; id: string }
  | { op: "done" }
  | { op: "ask"; question: string };

/** The url of `go back`: the shown tab's history, one entry back. */
export const GO_BACK = "back";
/** The longest text a line may type. */
export const MAX_TEXT = 2000;

/** The ops that may end in `-> "<state>"` and run inside a transition's program. */
const ACTION_OPS: Record<string, true> = { c: true, f: true, t: true, k: true, go: true, s: true, drag: true, dx: true, say: true };
/** Lines a program may hold besides actions. */
const PROGRAM_OPS: Record<string, true> = { ...ACTION_OPS, w: true, confirm: true, look: true, esc: true };

const ESCAPES: Record<string, string> = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", "/": "/", '"': '"', "\\": "\\" };
/** Opening quotes and the quote that closes each. */
const CLOSE: Record<string, string> = { '"': '"', "\u201c": "\u201d" };
const REF = /^\d{1,4}$/;
const POINT = /^(\d+(?:\.\d+)?),(\d+(?:\.\d+)?)$/;
const ROLE = /^[a-z][a-z-]*$/i;
/** A module's id (`off <id>`). */
const ID = /^[a-z][a-z0-9_]*$/;
const SECONDS = /^(\d+(?:\.\d+)?)s$/;

/** One line's text, read left to right. */
class Cursor {
  i = 0;
  readonly src: string;
  constructor(src: string) {
    this.src = src;
  }

  get done(): boolean {
    this.ws();
    return this.i >= this.src.length;
  }

  private ws(): void {
    while (this.i < this.src.length && /\s/.test(this.src[this.i]!)) this.i += 1;
  }

  peek(): string {
    this.ws();
    return this.src[this.i] ?? "";
  }

  /** The next run of non-space characters. */
  word(): string {
    this.ws();
    const start = this.i;
    while (this.i < this.src.length && !/\s/.test(this.src[this.i]!)) this.i += 1;
    return this.src.slice(start, this.i);
  }

  /** A quoted string. */
  quoted(what: string): string {
    this.ws();
    const close = CLOSE[this.src[this.i] ?? ""];
    if (!close) throw new Error(`${what} needs quotes`);
    this.i += 1;
    let out = "";
    while (this.i < this.src.length) {
      const char = this.src[this.i++]!;
      if (char === close) return out;
      out += char === "\\" && close === '"' ? this.escape() : char;
    }
    throw new Error(`${what} has no closing quote`);
  }

  /** The character a JSON escape stands for, the backslash read. */
  private escape(): string {
    const escaped = this.src[this.i++] ?? "";
    const hex = escaped === "u" ? /^[\da-f]{4}/i.exec(this.src.slice(this.i))?.[0] : undefined;
    if (!hex) return ESCAPES[escaped] ?? `\\${escaped}`;
    this.i += 4;
    return String.fromCharCode(Number.parseInt(hex, 16));
  }

  /** A quoted string, or (bare) the rest of the line. */
  text(what: string): string {
    if (CLOSE[this.peek()]) return this.quoted(what);
    const rest = this.src.slice(this.i).trim();
    this.i = this.src.length;
    if (!rest) throw new Error(`${what} is missing`);
    return rest;
  }

  /** A `/regex/` name, kept as written. */
  pattern(): string {
    this.ws();
    let klass = false;
    for (let i = this.i + 1; i < this.src.length; i++) {
      const char = this.src[i];
      if (char === "\\") i += 1;
      else if (char === "[") klass = true;
      else if (char === "]") klass = false;
      else if (char === "/" && !klass) {
        const name = this.src.slice(this.i, i + 1);
        this.i = i + 1;
        if (name.length < 3) throw new Error("the pattern is empty");
        try {
          new RegExp(name.slice(1, -1));
        } catch {
          throw new Error(`${name} is not a valid pattern`);
        }
        return name;
      }
    }
    throw new Error("the pattern has no closing /");
  }
}

function target(cursor: Cursor): Target {
  const word = cursor.word();
  if (REF.test(word) && Number(word) > 0) return { ref: Number(word) };
  const point = POINT.exec(word);
  if (point) return { x: Number(point[1]), y: Number(point[2]) };
  return roleName(cursor, word);
}

/** `<role> "<name>"` or `<role> /regex/`, `word` being the role. */
function roleName(cursor: Cursor, word: string): { role: string; name: string } {
  if (!ROLE.test(word)) throw new Error(word ? `"${word}" is not an element` : "the element is missing");
  const role = word.toLowerCase();
  const char = cursor.peek();
  if (char === "/") return { role, name: cursor.pattern() };
  if (!CLOSE[char]) throw new Error(`${role} needs a quoted name or a /pattern/`);
  const name = cursor.quoted(`${role}'s name`);
  if (!name) throw new Error(`${role}'s name is empty`);
  return { role, name };
}

function text(cursor: Cursor, what: string): string {
  const out = cursor.text(what);
  if (out.length > MAX_TEXT) throw new Error(`${what} is over ${MAX_TEXT} characters`);
  return out;
}

/** `raw` as an http(s) URL (a bare host gets https://), or undefined. */
function webUrl(raw: string): string | undefined {
  try {
    const url = new URL(/^[a-z][a-z\d+.-]*:/i.test(raw) ? raw : `https://${raw}`);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : undefined;
  } catch {
    return undefined;
  }
}

/** A quoted state name. */
function stateName(cursor: Cursor, what: string): string {
  if (!CLOSE[cursor.peek()]) throw new Error(`${what} needs a quoted state name`);
  const name = cursor.quoted(what).trim();
  if (!name) throw new Error(`${what} is empty`);
  return name;
}

/** Each op's reader, the op word read. */
const PARSERS: Record<string, (cursor: Cursor) => Line> = {
  c: (cursor) => ({ op: "c", target: target(cursor) }),
  // `f 5 ""` clears the field.
  f: (cursor) => ({ op: "f", target: target(cursor), text: text(cursor, "the field's text") }),
  t: (cursor) => ({ op: "t", text: text(cursor, "the text") }),
  k: (cursor) => {
    const keys: string[] = [];
    while (!cursor.done) {
      const chord = cursor.word();
      if (chord.endsWith("+") && !chord.endsWith("++")) throw new Error(`"${chord}" is not a key`);
      keys.push(chord);
    }
    if (!keys.length) throw new Error("k needs keys");
    return { op: "k", keys };
  },
  go: (cursor) => {
    const raw = cursor.word();
    if (raw.toLowerCase() === GO_BACK) return { op: "go", url: GO_BACK };
    if (!raw) throw new Error("go needs a url");
    const url = webUrl(raw);
    if (!url) throw new Error(`go needs an http or https url, not ${JSON.stringify(raw)}`);
    return { op: "go", url };
  },
  s: (cursor) => {
    const dir = cursor.word().toLowerCase();
    if (dir !== "up" && dir !== "down") throw new Error("s needs up or down");
    return { op: "s", dir };
  },
  drag: (cursor) => ({ op: "drag", from: target(cursor), to: target(cursor) }),
  w: () => ({ op: "w" }),
  done: () => ({ op: "done" }),
  confirm: (cursor) => ({ op: "confirm", question: text(cursor, "the question") }),
  look: (cursor) => look(cursor),
  dx: (cursor) => ({ op: "dx", instruction: text(cursor, "the instruction") }),
  say: (cursor) => ({ op: "say", text: text(cursor, "the text") }),
  esc: (cursor) => ({ op: "esc", reason: text(cursor, "the reason") }),
  at: (cursor) => ({ op: "at", state: stateName(cursor, "at") }),
  in: (cursor) => transition(cursor),
  off: (cursor) => {
    if (CLOSE[cursor.peek()]) return { op: "off", state: stateName(cursor, "off") };
    const word = cursor.word();
    if (!ID.test(word)) throw new Error(word ? `"${word}" is not a quoted state or a module id` : "off needs a state");
    return { op: "off", id: word };
  },
};

function parse(cursor: Cursor): Line {
  const op = cursor.word();
  const parser = Object.hasOwn(PARSERS, op) ? PARSERS[op] : undefined;
  if (parser) return parser(cursor);
  // `? <ask>`, the space optional: the rest of the line, unquoted when it is one quoted string.
  if (!op.startsWith("?")) throw new Error(op ? `unknown action "${op}"` : "empty line");
  const question = askText(cursor.src.slice(cursor.src.indexOf("?") + 1).trim());
  cursor.i = cursor.src.length;
  if (!question) throw new Error("the question is missing");
  return { op: "ask", question };
}

/** `look "q"` (yes/no), `look "q" a|b|c` (one of), `look "q" low<mid<high` (a point on the scale). */
function look(cursor: Cursor): Line {
  if (!CLOSE[cursor.peek()]) return { op: "look", kind: "noul", question: text(cursor, "the question") };
  const question = cursor.quoted("the question");
  if (!question) throw new Error("the question is empty");
  const rest = cursor.src.slice(cursor.i).trim();
  cursor.i = cursor.src.length;
  if (!rest) return { op: "look", kind: "noul", question };
  const choice = rest.includes("|");
  if (choice && rest.includes("<")) throw new Error("options are a|b|c or low<mid<high, not both");
  const options = rest.split(choice ? "|" : "<").map((option) => option.trim());
  if (options.length < 2 || options.some((option) => !option)) throw new Error(`"${rest}" is not options: a|b|c or low<mid<high`);
  return { op: "look", kind: choice ? "choice" : "score", question, options };
}

/** `in <from> [when <guard>] : [<line>; <line>…] -> <to>`. */
function transition(cursor: Cursor): Line {
  const { from, interrupt } = fromState(cursor);
  let when: When | undefined;
  if (cursor.peek() !== ":") {
    const word = cursor.word();
    if (word !== "when") throw new Error(`expected when or : after the from-state, not "${word}"`);
    when = guard(cursor);
  }
  if (cursor.peek() !== ":") throw new Error("expected : before the transition's lines");
  cursor.i += 1;
  const rest = cursor.src.slice(cursor.i);
  const arrow = lastArrow(rest);
  if (arrow < 0) throw new Error("in needs -> <to>");
  const program = splitProgram(rest.slice(0, arrow));
  program.forEach(checkProgramLine);
  const toCursor = new Cursor(rest.slice(arrow + 2));
  const to = toState(toCursor);
  if (!toCursor.done) throw new Error(`unexpected "${toCursor.src.slice(toCursor.i).trim()}" after the to-state`);
  cursor.i = cursor.src.length;
  return { op: "in", from, ...(interrupt ? { interrupt: true as const } : {}), ...(when ? { when } : {}), program, to };
}

function fromState(cursor: Cursor): { from: string | null; interrupt: boolean } {
  if (CLOSE[cursor.peek()]) return { from: stateName(cursor, "in"), interrupt: false };
  const word = cursor.word();
  if (word !== "any" && word !== "any!") throw new Error(word ? `"${word}" is not a from-state: "<state>", any or any!` : "in needs a from-state");
  return { from: null, interrupt: word === "any!" };
}

function checkProgramLine(src: string, i: number): void {
  const line = parseLine(src);
  if (typeof line === "string") throw new Error(`line ${i + 1}: ${line}`);
  if (!PROGRAM_OPS[line.op]) throw new Error(`line ${i + 1}: ${line.op} cannot run inside a transition`);
  if ("enter" in line && line.enter !== undefined) throw new Error(`line ${i + 1}: -> belongs at the end of the transition`);
}

function toState(cursor: Cursor): To {
  if (CLOSE[cursor.peek()]) return { state: stateName(cursor, "->") };
  const word = cursor.word();
  if (word === "back" || word === "done" || word === "stopped") return word;
  throw new Error(word ? `"${word}" is not a to-state: "<state>", back, done or stopped` : "-> needs a to-state");
}

/** Each guard's reader, the guard word read. */
const GUARDS: Record<string, (cursor: Cursor) => When> = {
  url: (cursor) => {
    if (!CLOSE[cursor.peek()]) throw new Error("url needs a quoted text");
    const text = cursor.quoted("the url text");
    if (!text) throw new Error("the url text is empty");
    return { kind: "url", text };
  },
  has: (cursor) => {
    const { role, name } = roleName(cursor, cursor.word());
    if (cursor.peek() !== "=") return { kind: "has", role, name };
    cursor.i += 1;
    if (!CLOSE[cursor.peek()]) throw new Error("= needs a quoted value");
    return { kind: "has", role, name, value: cursor.quoted("the value") };
  },
  said: (cursor) => ({ kind: "said", question: question(cursor) }),
  after: (cursor) => {
    const m = SECONDS.exec(cursor.word());
    const seconds = m ? Number(m[1]) : Number.NaN;
    if (!(seconds > 0)) throw new Error("after needs a time like 1.5s");
    return { kind: "after", seconds };
  },
};

function guard(cursor: Cursor): When {
  if (CLOSE[cursor.peek()]) return { kind: "sense", question: question(cursor) };
  const word = cursor.word();
  const read = Object.hasOwn(GUARDS, word) ? GUARDS[word] : undefined;
  if (!read) throw new Error(word ? `"${word}" is not a guard: url, has, "<question>", said or after` : "when needs a guard");
  return read(cursor);
}

function question(cursor: Cursor): string {
  if (!CLOSE[cursor.peek()]) throw new Error("the question needs quotes");
  const q = cursor.quoted("the question").trim();
  if (!q) throw new Error("the question is empty");
  return q;
}

/** The indexes of `src`'s characters outside quotes (a quote's own characters excluded). */
function* unquoted(src: string): Generator<number> {
  let close = "";
  for (let i = 0; i < src.length; i++) {
    const char = src[i]!;
    if (!close) {
      close = CLOSE[char] ?? "";
      if (!close) yield i;
    } else if (char === "\\" && close === '"') i += 1;
    else if (char === close) close = "";
  }
}

/** Where `->` last appears outside quotes, or -1. */
function lastArrow(src: string): number {
  let found = -1;
  for (const i of unquoted(src)) if (src.startsWith("->", i)) found = i;
  return found;
}

/** A program's lines: split at "; " outside quotes, trimmed, blank ones dropped. */
function splitProgram(src: string): string[] {
  const out: string[] = [];
  let start = 0;
  for (const i of unquoted(src)) {
    if (src[i] !== ";" || !/\s/.test(src[i + 1] ?? " ")) continue;
    out.push(src.slice(start, i));
    start = i + 1;
  }
  out.push(src.slice(start));
  return out.map((line) => line.trim()).filter(Boolean);
}

/** An ask's text: the rest of the line, unquoted when it is exactly one quoted string. */
function askText(rest: string): string {
  const cursor = new Cursor(rest);
  if (!CLOSE[cursor.peek()]) return rest;
  try {
    const q = cursor.quoted("the question");
    return cursor.done ? q : rest;
  } catch {
    return rest;
  }
}

/** An action line's trailing `-> "<state>"`, split off: [the line before it, the state] or undefined. */
function enterSuffix(src: string): [string, string] | undefined {
  const arrow = lastArrow(src);
  if (arrow < 0) return undefined;
  const cursor = new Cursor(src.slice(arrow + 2));
  if (!CLOSE[cursor.peek()]) return undefined;
  try {
    const state = stateName(cursor, "->");
    return cursor.done ? [src.slice(0, arrow).trim(), state] : undefined;
  } catch {
    return undefined;
  }
}

/** One line, or the reason it is not one (prose, a fence, a typo). */
export function parseLine(src: string): Line | string {
  const trimmed = src.trim();
  const op = /^\S+/.exec(trimmed)?.[0] ?? "";
  const suffix = ACTION_OPS[op] ? enterSuffix(trimmed) : undefined;
  const cursor = new Cursor(suffix ? suffix[0] : trimmed);
  try {
    const line = parse(cursor);
    if (!cursor.done) throw new Error(`unexpected "${cursor.src.slice(cursor.i).trim()}" after the line`);
    if (suffix) (line as ActionLine).enter = suffix[1];
    return line;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** Whether a role's name is a `/regex/`. */
export function isPattern(name: string): boolean {
  return name.length > 2 && name.startsWith("/") && name.endsWith("/");
}

/** A role's name as a matcher: a `/regex/` name becomes a RegExp. */
export function namePattern(name: string): string | RegExp {
  return isPattern(name) ? new RegExp(name.slice(1, -1)) : name;
}

function targetText(at: Target): string {
  if ("ref" in at) return String(at.ref);
  if ("x" in at) return `${at.x},${at.y}`;
  return `${at.role} ${isPattern(at.name) ? at.name : JSON.stringify(at.name)}`;
}

/** Each guard kind's text form. */
const WHEN_TEXT: { [K in When["kind"]]: (when: Extract<When, { kind: K }>) => string } = {
  url: (when) => `url ${JSON.stringify(when.text)}`,
  has: (when) => `has ${targetText(when)}${when.value === undefined ? "" : ` = ${JSON.stringify(when.value)}`}`,
  sense: (when) => JSON.stringify(when.question),
  said: (when) => `said ${JSON.stringify(when.question)}`,
  after: (when) => `after ${when.seconds}s`,
};

/** A guard in its text form. */
export function formatWhen(when: When): string {
  return (WHEN_TEXT[when.kind] as (when: When) => string)(when);
}

/** A to-state in its text form. */
export function formatTo(to: To): string {
  return typeof to === "string" ? to : JSON.stringify(to.state);
}

type LineOf<K extends Line["op"]> = Extract<Line, { op: K }>;

/** Each op's text form, `-> "<state>"` aside. */
const LINE_TEXT: { [K in Line["op"]]: (line: LineOf<K>) => string } = {
  c: (line) => `c ${targetText(line.target)}`,
  f: (line) => `f ${targetText(line.target)} ${JSON.stringify(line.text)}`,
  t: (line) => `t ${JSON.stringify(line.text)}`,
  say: (line) => `say ${JSON.stringify(line.text)}`,
  k: (line) => `k ${line.keys.join(" ")}`,
  go: (line) => `go ${line.url}`,
  s: (line) => `s ${line.dir}`,
  drag: (line) => `drag ${targetText(line.from)} ${targetText(line.to)}`,
  w: () => "w",
  done: () => "done",
  confirm: (line) => `confirm ${JSON.stringify(line.question)}`,
  look: (line) => `look ${JSON.stringify(line.question)}${line.options ? ` ${line.options.join(line.kind === "score" ? "<" : "|")}` : ""}`,
  esc: (line) => `esc ${JSON.stringify(line.reason)}`,
  dx: (line) => `dx ${JSON.stringify(line.instruction)}`,
  at: (line) => `at ${JSON.stringify(line.state)}`,
  in: (line) => {
    const from = line.from === null ? (line.interrupt ? "any!" : "any") : JSON.stringify(line.from);
    const when = line.when ? ` when ${formatWhen(line.when)}` : "";
    const program = line.program.length ? ` ${line.program.join("; ")}` : "";
    return `in ${from}${when} :${program} -> ${formatTo(line.to)}`;
  },
  off: (line) => ("state" in line ? `off ${JSON.stringify(line.state)}` : `off ${line.id}`),
  // Bare, as the agent writes it, unless a bare text would read back different.
  ask: (line) => `? ${CLOSE[line.question[0] ?? ""] || line.question !== line.question.trim() ? JSON.stringify(line.question) : line.question}`,
};

function formatBase(line: Line): string {
  return (LINE_TEXT[line.op] as (line: Line) => string)(line);
}

/** A line in its text form. parseLine reads it back to an equal line. */
export function formatLine(line: Line): string {
  const base = formatBase(line);
  return "enter" in line && line.enter !== undefined ? `${base} -> ${JSON.stringify(line.enter)}` : base;
}

/**
 * A program line with its `$name` slots filled. Inside quotes a value is escaped, so a slot holding a quote or
 * a backslash still reads back as itself. A `$name` with no value stays as written.
 */
export function fillSlots(src: string, slots: Record<string, string>): string {
  let out = "";
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const [text, skip] = quoted && src[i] === "\\" ? [src.slice(i, i + 2), 1] : slotAt(src, i, slots, quoted);
    if (src[i] === '"') quoted = !quoted;
    out += text;
    i += skip;
  }
  return out;
}

/** The text for `src[i]`: a filled `$name` slot (and the name's length to skip), or the character itself. */
function slotAt(src: string, i: number, slots: Record<string, string>, quoted: boolean): [string, number] {
  const slot = src[i] === "$" ? /^[A-Za-z_]\w*/.exec(src.slice(i + 1))?.[0] : undefined;
  if (slot === undefined || !Object.hasOwn(slots, slot)) return [src[i]!, 0];
  const value = slots[slot]!;
  return [quoted ? JSON.stringify(value).slice(1, -1) : value, slot.length];
}

/** A line that takes quoted text: a newline inside its open quote is part of the text, not the line's end. */
const TEXT_LINE = /^\s*(f|t|say|confirm|look|dx|esc|in)\s/;

/**
 * A streamed text cut into lines: a line is complete when its newline arrives, never before. A text line's
 * quoted text may span newlines: its line ends at the first newline after the quote closes. {@link end} gives
 * the unterminated last line once the stream ended.
 */
export class LineSplitter {
  private buf = "";

  /** The lines `delta` completes, trimmed, blank ones dropped. */
  feed(delta: string): string[] {
    this.buf += delta;
    const out: string[] = [];
    for (let end = lineEnd(this.buf); end >= 0; end = lineEnd(this.buf)) {
      const line = this.buf.slice(0, end).trim();
      this.buf = this.buf.slice(end + 1);
      if (line) out.push(line);
    }
    return out;
  }

  /** The stream ended: its unterminated last line. A quote never closed keeps no lines hostage. */
  end(): string[] {
    const rest = this.buf.trim();
    this.buf = "";
    if (!rest) return [];
    if (!rest.includes("\n") || typeof parseLine(rest) === "object") return [rest];
    return rest
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
  }
}

/** Where the first complete line of `text` ends (its newline), or -1 while it is still arriving. */
function lineEnd(text: string): number {
  const first = text.indexOf("\n");
  if (first < 0 || !TEXT_LINE.test(text.slice(0, first))) return first;
  for (const i of unquoted(text)) if (text[i] === "\n") return i;
  return -1;
}
