import { describe, expect, test, vi } from "bun:test";
import { ProtocolError, Question, Session } from "../src/index.ts";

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
