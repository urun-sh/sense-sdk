/** @urun-sh/sense — public surface. */
export { Sense, type SenseOptions } from "./sense.ts";
export { Session, sessionEvent } from "./session.ts";
export type { SessionOptions, SessionEvent, SessionState, InputStreamSource, InputSources, ApiKeyProvider } from "./session.ts";
export { connectWire, transportOrder, TRANSPORT_DIAL_TIMEOUT_MS } from "./transport.ts";
export type { CallQueued, Transport, Wire, WireOptions, WireDialer } from "./transport.ts";
export { Question, instructionsEnvelope } from "./question.ts";
export type { QuestionKind, QuestionInit, NoulCriteria, ChoiceCriteria, ScoreCriteria } from "./question.ts";
export { Predicate, opsFor } from "./predicate.ts";
export type { Op, Ops, Subject } from "./predicate.ts";
export { Wave, Result, Score, type PointAnswer } from "./wave.ts";
export { attachStream } from "./attach.ts";
export type { AttachStream, AttachTarget, AttachHandle, AttachOptions } from "./attach.ts";
export { Context } from "./context.ts";
export type { WaveHandler } from "./context.ts";
export { ProtocolError, OutOfCreditsError } from "./errors.ts";
export type { ProtocolErrorCode } from "./errors.ts";
export { QuestionRevisions } from "./revisions.ts";
export type { Latch } from "./revisions.ts";
export { Machine, MachineCore, check, heard, seen, after, all, any, not, describeEvent, MISS_MS, POLL_MS, STABLE_WAVES } from "./machine.ts";
export type {
  Action,
  ActionContext,
  AfterGuard,
  AllGuard,
  AnyGuard,
  CheckGuard,
  CoreHooks,
  CoreLeaf,
  CoreNode,
  CoreTransition,
  End,
  Guard,
  SenseGuard,
  MachineEvent,
  MachineOptions,
  MissInfo,
  NotGuard,
  Outcome,
  Destination,
  TransitionHandle,
  TransitionSpec,
  Via,
} from "./machine.ts";
export { parseLine, formatLine, formatWhen, formatTo, fillSlots, isPattern, namePattern, LineSplitter, GO_BACK, MAX_TEXT } from "./lines.ts";
export type { Line, ActionLine, Look, Target, To, When } from "./lines.ts";
export { Interpreter, CONFIRM_GATE, questionName } from "./interpreter.ts";
export type { ActResult, ExecLine, Executor, InterpreterEvent, InterpreterOptions } from "./interpreter.ts";
export { noopExecutor, dryRunExecutor } from "./executors.ts";
export { playwrightExecutor, type PlaywrightOptions } from "./playwright.ts";
