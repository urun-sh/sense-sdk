/** The executors that act on nothing: `noop` (page guards never hold) and the `stdout` dry run. */
import type { Executor } from "./interpreter.ts";

/** Acts on nothing, and page guards never hold: watch Sense guards alone, or test a plan's wiring. */
export function noopExecutor(): Executor {
  return { act: () => Promise.resolve({ ok: true }), close: () => Promise.resolve() };
}

/** A dry run: acts on nothing, and in each state the first page guard that leaves it holds, so the run walks the plan's path. */
export function dryRunExecutor(): Executor {
  return { dryRun: true, act: () => Promise.resolve({ ok: true }), close: () => Promise.resolve() };
}
