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
export { Wave, Result, Score } from "./wave.ts";
export { attachStream } from "./attach.ts";
export type { AttachStream, AttachTarget, AttachHandle, AttachOptions } from "./attach.ts";
export { Context } from "./context.ts";
export type { WaveHandler } from "./context.ts";
export { ProtocolError, OutOfCreditsError } from "./errors.ts";
export type { ProtocolErrorCode } from "./errors.ts";
export { SideQuestionsError, instructionsFingerprint } from "./sideq.ts";
export type { SideEntry, SideGate } from "./sideq.ts";
