import { describe, expect, test, vi } from "bun:test";
import { ProtocolError, Question, Sense, Session, Wave } from "../src/index.ts";

/** A wire that records what the session sends and lets the test play server events. */
class FakeWire {
  sent: Record<string, unknown>[] = [];
  private messageCbs: ((raw: string) => void)[] = [];
  readonly kind = "ws" as const;
  sendJson(obj: Record<string, unknown>): void {
    this.sent.push(obj);
  }
  onMessage(cb: (raw: string) => void): void {
    this.messageCbs.push(cb);
  }
  onClose(): void {}
  async close(): Promise<void> {}
  emit(event: unknown): void {
    for (const cb of this.messageCbs) cb(JSON.stringify(event));
  }
  types(): string[] {
    return this.sent.map((m) => String(m.type));
  }
}

const noul = (name: string): Question => new Question({ name, kind: "noul", instructions: `${name}?` });

async function open(names: string[], capabilities?: string[]): Promise<{ s: Session; w: FakeWire; waves: string[][] }> {
  const w = new FakeWire();
  const s = new Session({ apiKey: "k", questions: names.map(noul), wireFactory: () => Promise.resolve(w as never) });
  await s.connect();
  if (capabilities) w.emit({ type: "session.created", session: { capabilities } });
  const waves: string[][] = [];
  s.context.onWave((ctx) => waves.push(ctx.latest()!.questionIds().sort()));
  w.sent = [];
  return { s, w, waves };
}

/** One wave answering `names` (all true), closed by a `sense.wave` boundary carrying `rev` when given. */
function wave(w: FakeWire, names: string[], rev?: number): void {
  const lines = names.map((id) =>
    JSON.stringify({ event: "sense.decision", id, t_ms: 0, choice: true, probabilities: { true: 0.9, false: 0.1 }, confidence: 0.9 }),
  );
  lines.push(JSON.stringify({ event: "sense.wave", ...(rev === undefined ? {} : { rev }) }));
  w.emit({ type: "response.output_text.delta", delta: `${lines.join("\n")}\n` });
}

const tick = async (): Promise<void> => {
  for (let i = 0; i < 4; i++) await Promise.resolve();
};

describe("question revisions", () => {
  test("a wave of the old set that arrives after an add is delivered, and the add latches on the new set", async () => {
    const { s, w, waves } = await open(["a"]);
    let latched: { rev: number } | undefined;
    void s.addQuestion(noul("b")).then((l) => (latched = l));
    await tick();
    expect(w.types()).toEqual(["response.cancel", "session.update"]);
    wave(w, ["a"]);
    expect(waves).toEqual([["a"]]);
    expect(s.stats.protocolErrors).toBe(0);
    await tick();
    expect(latched).toBeUndefined();
    wave(w, ["a", "b"]);
    await tick();
    expect(waves).toEqual([["a"], ["a", "b"]]);
    expect(latched?.rev).toBeGreaterThan(0);
    expect(s.answered.map((q) => q.name)).toEqual(["a", "b"]);
    // The old set can no longer arrive once the new one answered: an old-set wave now is incomplete.
    wave(w, ["a"]);
    expect(s.stats.protocolErrors).toBe(1);
    await s.close();
  });

  test("a wave missing an answer of every pending revision is still a protocol error", async () => {
    const { s, w, waves } = await open(["a", "b"]);
    wave(w, ["a"]);
    expect(waves).toEqual([]);
    expect(s.stats.protocolErrors).toBe(1);
    await s.close();
  });

  test("with questions.delta, adds and removes made in one tick go out as one delta with no cancel", async () => {
    const { s, w, waves } = await open(["a", "b"], ["questions.delta"]);
    void s.addQuestion(noul("c"));
    void s.removeQuestions(["a"]);
    await tick();
    expect(w.types()).toEqual(["session.questions.update"]);
    const update = w.sent[0]!;
    expect(update.add).toEqual({ c: { type: "noul", instructions: "c?" } });
    expect(update.remove).toEqual(["a"]);
    const rev = update.rev as number;
    expect(s.questions.map((q) => q.name)).toEqual(["b", "c"]);
    // A tagged wave decodes against the revision it names, even while a newer one is out.
    wave(w, ["a", "b"], rev - 1);
    wave(w, ["b", "c"], rev);
    expect(waves).toEqual([
      ["a", "b"],
      ["b", "c"],
    ]);
    await s.close();
  });

  test("without deltas a removal waits for the next add, or 3 s, so it costs no re-latch of its own", async () => {
    vi.useFakeTimers();
    try {
      const { s, w } = await open(["a", "b"]);
      void s.removeQuestions(["b"]);
      await tick();
      expect(w.types()).toEqual([]);
      vi.advanceTimersByTime(3_000);
      await tick();
      expect(w.types()).toEqual(["response.cancel", "session.update"]);
      expect(s.questions.map((q) => q.name)).toEqual(["a"]);
      w.sent = [];
      void s.removeQuestions(["a"]);
      void s.addQuestion(noul("c"));
      await tick();
      expect(w.types()).toEqual(["response.cancel", "session.update"]);
      expect(s.questions.map((q) => q.name)).toEqual(["c"]);
      await s.close();
    } finally {
      vi.useRealTimers();
    }
  });

  test("question_invalid rolls the set back to the kept revision and rejects the latch", async () => {
    const { s, w } = await open(["a"], ["questions.delta"]);
    const latch = s.addQuestion(noul("bad"));
    await tick();
    const rev = w.sent[0]!.rev;
    w.emit({ type: "error", error: { code: "question_invalid", message: "bad criteria", rev } });
    const err = await latch.then(
      () => undefined,
      (e: unknown) => e,
    );
    if (!(err instanceof ProtocolError)) throw new Error(`expected a ProtocolError, got ${String(err)}`);
    expect(err.code).toBe("question_invalid");
    expect(s.questions.map((q) => q.name)).toEqual(["a"]);
    await s.close();
  });

  test("an unchanged re-add sends nothing and settles at once", async () => {
    const { s, w } = await open(["a"], ["questions.delta"]);
    const latch = s.addQuestion(noul("a"));
    await tick();
    expect(w.types()).toEqual([]);
    wave(w, ["a"]);
    await expect(latch).resolves.toMatchObject({ rev: 1 });
    await s.close();
  });

});
test("decodes a member text head and text revision", () => {
  const q = new Question({ name: "text", kind: "text", instructions: "Return text" });
  const w = Wave.decode([q], {
    wave_id: 7,
    t_ms: 42,
    results: { text: { text: "hello", text_rev: 3, confidence: 0.9 } },
  });
  expect(w.result("text").text).toBe("hello");
  expect(w.result("text").textRev).toBe(3);
});

describe("video questions (modality video, protocol §6.5)", () => {
  const screen = new Question({ name: "screen", kind: "noul", instructions: "Is the dialog shown?", modality: "video" });

  async function openSplit(): Promise<{ s: Session; w: FakeWire; waves: string[][]; first: Record<string, unknown> }> {
    const w = new FakeWire();
    const s = new Session({ apiKey: "k", questions: [noul("said"), screen], wireFactory: () => Promise.resolve(w as never) });
    await s.connect();
    const first = w.sent.find((m) => m.type === "session.update")!;
    const waves: string[][] = [];
    s.context.onWave((ctx) => waves.push(ctx.latest()!.questionIds().sort()));
    return { s, w, waves, first };
  }

  /** Decision lines with no boundary; `p` is P(true) of every answer. */
  function lines(w: FakeWire, names: string[], p: number, visual: boolean): void {
    const out = names.map((id) =>
      JSON.stringify({ event: "sense.decision", id, t_ms: 0, choice: p > 0.5, probabilities: { true: p, false: 1 - p }, confidence: Math.max(p, 1 - p), ...(visual ? { wave: "visual" } : {}) }),
    );
    w.emit({ type: "response.output_text.delta", delta: `${out.join("\n")}\n` });
  }

  test("the envelope marks only the video question", async () => {
    const { s, first } = await openSplit();
    const questions = JSON.parse(String((first.session as Record<string, unknown>).instructions)).questions;
    expect(questions.screen.modality).toBe("video");
    expect("modality" in questions.said).toBe(false);
    await s.close();
  });

  test("a visual wave is delivered on its own line, and audio waves answer the other questions", async () => {
    const { s, w, waves } = await openSplit();
    lines(w, ["said"], 0.1, false);
    lines(w, ["screen"], 0.9, true);
    // No later line: the per-frame wave must not wait for the next one.
    expect(waves).toEqual([["screen"]]);
    lines(w, ["said"], 0.1, false);
    expect(waves).toEqual([["screen"], ["said"]]);
    expect(s.stats.protocolErrors).toBe(0);
    await s.close();
  });

  test("a when() on a video question fires once across the audio waves between frames", async () => {
    const { s, w } = await openSplit();
    let fired = 0;
    s.context.when(screen.p.gte(0.5), () => void fired++);
    lines(w, ["screen"], 0.9, true);
    for (let i = 0; i < 3; i++) lines(w, ["said"], 0.1, false);
    lines(w, ["said"], 0.1, false);
    lines(w, ["screen"], 0.9, true);
    expect(fired).toBe(1);
    await s.close();
  });

  test("a server that does not split answers every question on one wave", async () => {
    const { s, w, waves } = await openSplit();
    lines(w, ["said", "screen"], 0.9, false);
    lines(w, ["said"], 0.1, false);
    expect(waves).toEqual([["said", "screen"]]);
    expect(s.stats.protocolErrors).toBe(0);
    await s.close();
  });
});

describe("point questions (protocol §6.6)", () => {
  const answer = (target: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    event: "sense.decision", id: "where", t_ms: 0, wave: "point", choice: null, probabilities: {}, confidence: 0.8,
    type: "point", point: [0.25, 0.5], bbox: [0.2, 0.4, 0.3, 0.6], visible: 0.9, instructions: target, media_ref: "ab12", ...extra,
  });

  async function openPointing(): Promise<{ s: Session; w: FakeWire; waves: Wave[]; first: Record<string, unknown> }> {
    const w = new FakeWire();
    const where = new Question({ name: "where", kind: "point", instructions: "Click Save" });
    const s = new Session({ apiKey: "k", questions: [noul("said"), where], wireFactory: () => Promise.resolve(w as never) });
    await s.connect();
    const first = w.sent.find((m) => m.type === "session.update")!;
    const waves: Wave[] = [];
    s.context.onWave((ctx) => waves.push(ctx.latest()!));
    return { s, w, waves, first };
  }
  const emit = (w: FakeWire, line: unknown): void => w.emit({ type: "response.output_text.delta", delta: `${JSON.stringify(line)}\n` });

  test("each point answer is delivered at once, and audio waves answer the other questions", async () => {
    const { s, w, waves, first } = await openPointing();
    const questions = JSON.parse(String((first.session as Record<string, unknown>).instructions)).questions;
    expect(questions.where).toEqual({ type: "point", instructions: "Click Save" });
    const said = { event: "sense.decision", id: "said", t_ms: 0, choice: true, probabilities: { true: 0.9, false: 0.1 }, confidence: 0.9 };
    emit(w, said);
    emit(w, answer("Click Save"));
    emit(w, answer("Click Cancel", { visible: null }));
    emit(w, said);
    expect(waves.map((x) => x.questionIds())).toEqual([["where"], ["where"], ["said"]]);
    expect(waves[0]!.result("where").point).toEqual({ x: 0.25, y: 0.5, bbox: [0.2, 0.4, 0.3, 0.6], visible: 0.9, target: "Click Save", frame: "ab12" });
    expect(waves[1]!.result("where").point).toMatchObject({ target: "Click Cancel", visible: null });
    expect(s.stats.protocolErrors).toBe(0);
    // A failed point question is an error, never a point.
    emit(w, { event: "sense.decision", id: "where", wave: "point", choice: null, probabilities: {}, confidence: null, skipped: true });
    expect(waves.length).toBe(3);
    expect(s.stats.protocolErrors).toBe(1);
    await s.close();
  });

  test("pointAt sends one control line into the running turn, and nothing when it is not read there", async () => {
    const { s, w } = await openPointing();
    expect(s.pointAt("Click Cancel")).toBe(false);
    w.emit({ type: "session.created", session: { input_modalities: ["text", "audio"] } });
    w.sent = [];
    expect(s.pointAt(" Click\n Cancel ")).toBe(true);
    expect(w.sent).toEqual([
      { type: "conversation.item.create", item: { type: "message", role: "user", content: [{ type: "input_text", text: "[point] Click Cancel" }] } },
    ]);
    await s.close();
  });
});

describe("session params (protocol §2)", () => {
  async function firstUpdate(params?: Record<string, unknown>): Promise<Record<string, unknown>> {
    const w = new FakeWire();
    const s = new Session({ apiKey: "k", params, wireFactory: () => Promise.resolve(w as never) });
    await s.connect();
    const update = w.sent.find((m) => m.type === "session.update")! as { session: Record<string, unknown> };
    await s.close();
    return update.session;
  }

  test("the model's own settings ride session.update only when given", async () => {
    expect((await firstUpdate({ visual_frames: 1 })).params).toEqual({ visual_frames: 1 });
    expect("params" in (await firstUpdate())).toBe(false);
  });

  test("an app's params reach every session it opens", () => {
    expect(new Sense({ apiKey: "k", params: { visual_frames: 1 } }).session().params).toEqual({ visual_frames: 1 });
  });
});

describe("typed text for the running turn (protocol §5.3)", () => {
  const typed = (text: string) => ({
    type: "conversation.item.create",
    item: { type: "message", role: "user", content: [{ type: "input_text", text }] },
  });

  test("a server that reads typed text mid-turn gets it at once, with no barge-in and no reopen", async () => {
    const { s, w } = await open(["a"]);
    w.emit({ type: "session.created", session: { input_modalities: ["audio", "image", "text"] } });
    w.sent = [];
    expect(s.appendText("open the terminal")).toBe(true);
    expect(w.sent).toEqual([typed("open the terminal")]);
    expect(s.appendText("")).toBe(false);
    expect(w.sent).toHaveLength(1);
    await s.close();
  });

  test("a server that does not say so gets nothing: the caller takes the reopen path", async () => {
    const { s, w } = await open(["a"]);
    expect(s.appendText("open the terminal")).toBe(false);
    w.emit({ type: "session.created", session: { input_modalities: ["audio", "text"] } });
    w.emit({ type: "session.updated", session: { input_modalities: ["audio"] } });
    expect(s.appendText("open the terminal")).toBe(false);
    expect(w.sent).toEqual([]);
    await s.close();
  });
  test("attach text reaches the running turn without waiting for a reopen", async () => {
    const { s, w } = await open(["a"]);
    w.emit({ type: "session.created", session: { input_modalities: ["audio", "text"] } });
    const state = s as unknown as { turnOpen: boolean };
    state.turnOpen = true;
    await s.attach({ text: ["mid-turn context"] });
    await tick();
    expect(w.sent).toEqual([typed("mid-turn context")]);
    await s.close();
  });
});
