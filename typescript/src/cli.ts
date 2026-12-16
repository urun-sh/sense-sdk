/**
 * `sense run` runs a plan (rev 9 lines) from a file or a live stream; `sense check` parses one.
 * Events go to stdout as JSON lines.
 */
import { createWriteStream, type WriteStream } from "node:fs";
import { open, readFile, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { dryRunExecutor, noopExecutor } from "./executors.ts";
import { Interpreter, type Executor, type InterpreterEvent } from "./interpreter.ts";
import { formatLine, LineSplitter, parseLine } from "./lines.ts";
import type { End } from "./machine.ts";
import { playwrightExecutor } from "./playwright.ts";
import { Session } from "./session.ts";

const USAGE = `usage:
  sense run [FILE|-] [--executor playwright|stdout|noop] [--url START] [--headed] [--cdp URL]
            [--sense] [--miss-ms 4000] [--poll-ms 100] [--confirm ask|always|never]
            [--record MODULE.json] [--trace TRACE.jsonl]
  sense check FILE|-`;

/** Exit codes by how the run ended. */
const EXIT: Record<End, number> = { done: 0, failed: 1, escalated: 3, missed: 4, stopped: 5 };
const EXIT_USAGE = 2;
const EXIT_INTERRUPTED = 130;

const RUN_OPTIONS = {
  executor: { type: "string", default: "playwright" },
  url: { type: "string" },
  headed: { type: "boolean", default: false },
  cdp: { type: "string" },
  sense: { type: "boolean", default: false },
  "miss-ms": { type: "string" },
  "poll-ms": { type: "string" },
  confirm: { type: "string", default: "ask" },
  record: { type: "string" },
  trace: { type: "string" },
} as const;

type RunArgs = ReturnType<typeof parseRunArgs>;

class UsageError extends Error {}

/** The CLI. Returns the exit code. */
export async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  try {
    if (command === "run") return await run(parseRunArgs(rest));
    if (command === "check") return await check(rest);
    throw new UsageError(command ? `unknown command "${command}"` : "no command");
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    process.stderr.write(`sense: ${err.message}\n${USAGE}\n`);
    return EXIT_USAGE;
  }
}

function parseRunArgs(args: string[]) {
  let parsed;
  try {
    parsed = parseArgs({ args, options: RUN_OPTIONS, allowPositionals: true });
  } catch (err) {
    throw new UsageError(err instanceof Error ? err.message : String(err));
  }
  const { values, positionals } = parsed;
  if (positionals.length > 1) throw new UsageError("run takes one plan file");
  if (!["playwright", "stdout", "noop"].includes(values.executor)) throw new UsageError(`unknown executor "${values.executor}"`);
  if (!["ask", "always", "never"].includes(values.confirm)) throw new UsageError(`--confirm is ask, always or never`);
  return { ...values, file: positionals[0] ?? "-", missMs: msOption(values["miss-ms"], "--miss-ms"), pollMs: msOption(values["poll-ms"], "--poll-ms") };
}

function msOption(text: string | undefined, flag: string): number | undefined {
  if (text === undefined) return undefined;
  const ms = Number(text);
  if (!Number.isFinite(ms) || ms <= 0) throw new UsageError(`${flag} takes a positive number of milliseconds`);
  return ms;
}

async function executorFor(args: RunArgs): Promise<Executor> {
  if (args.executor === "stdout") return dryRunExecutor();
  if (args.executor === "noop") return noopExecutor();
  try {
    return await playwrightExecutor({ url: args.url, headed: args.headed, cdp: args.cdp });
  } catch (err) {
    throw new UsageError(err instanceof Error ? err.message : String(err));
  }
}

function sessionFor(args: RunArgs): Session | undefined {
  if (!args.sense) return undefined;
  const apiKey = process.env.URUN_API_KEY;
  if (!apiKey) throw new UsageError("--sense needs URUN_API_KEY");
  return new Session({ apiKey });
}

async function run(args: RunArgs): Promise<number> {
  const session = sessionFor(args);
  const executor = await executorFor(args);
  const trace: WriteStream | null = args.trace ? createWriteStream(args.trace, { flags: "a" }) : null;
  const write = (e: InterpreterEvent): void => {
    const line = `${JSON.stringify(e)}\n`;
    process.stdout.write(line);
    trace?.write(line);
  };
  const interp = new Interpreter({
    executor,
    session,
    confirm: args.confirm as "ask" | "always" | "never",
    ask: ttyConfirm,
    missMs: args.missMs,
    pollMs: args.pollMs,
    onEvent: write,
  });
  let interrupted = false;
  const onSigint = (): void => {
    interrupted = true;
    interp.machine.stop("interrupted");
  };
  process.once("SIGINT", onSigint);
  void feed(interp, args.file);
  const outcome = await interp.settled();
  process.off("SIGINT", onSigint);
  // The run ended while the plan stream may still be open: stop reading so the process can exit.
  if (args.file === "-") process.stdin.destroy();
  if (args.record && outcome.end === "done") await writeFile(args.record, `${JSON.stringify({ ask: interp.ask, lines: interp.ran }, null, 2)}\n`);
  await Promise.all([executor.close(), session?.close()]);
  trace?.end();
  return interrupted ? EXIT_INTERRUPTED : EXIT[outcome.end];
}

/** Plan text from a file or stdin, cut into lines as it arrives. */
async function* chunks(file: string): AsyncGenerator<string> {
  if (file !== "-") {
    yield await readFile(file, "utf8");
    return;
  }
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) yield String(chunk);
}

async function feed(interp: Interpreter, file: string): Promise<void> {
  const splitter = new LineSplitter();
  try {
    for await (const chunk of chunks(file)) {
      for (const line of splitter.feed(chunk)) interp.feed(line);
      interp.touch();
    }
  } catch (err) {
    interp.machine.stop(`cannot read the plan: ${err instanceof Error ? err.message : String(err)}`, "failed");
    return;
  }
  for (const line of splitter.end()) interp.feed(line);
  interp.end();
}

/** Asks on the terminal (not stdin, which may carry the plan). No terminal: no. */
async function ttyConfirm(question: string): Promise<boolean> {
  let tty;
  try {
    tty = await open("/dev/tty", "r");
  } catch {
    return false;
  }
  const rl = createInterface({ input: tty.createReadStream(), output: process.stderr });
  try {
    return /^y(es)?$/i.test((await rl.question(`${question} [y/N] `)).trim());
  } finally {
    rl.close();
    await tty.close();
  }
}

/** Parses a plan: prints each line in its canonical form; exit 1 if any line does not parse. */
async function check(args: string[]): Promise<number> {
  if (args.length !== 1) throw new UsageError("check takes one plan file (or -)");
  const splitter = new LineSplitter();
  const lines: string[] = [];
  for await (const chunk of chunks(args[0]!)) lines.push(...splitter.feed(chunk));
  lines.push(...splitter.end());
  let bad = 0;
  for (const text of lines) {
    if (text.startsWith("#")) continue;
    const line = parseLine(text);
    if (typeof line === "string") {
      bad += 1;
      process.stderr.write(`error: ${line}: ${text}\n`);
    } else process.stdout.write(`${formatLine(line)}\n`);
  }
  return bad ? 1 : 0;
}
