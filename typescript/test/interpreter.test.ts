import { describe, expect, test } from "bun:test";
import { dryRunExecutor, Interpreter, type ActResult, type ExecLine, type Executor, type InterpreterEvent } from "../src/index.ts";

/** A page the test drives: the URL and the controls `find` sees; every action is recorded. */
class FakePage implements Executor {
  url_ = "about:blank";
  controls = new Set<string>();
  acted: string[] = [];
  confirmedFlags: boolean[] = [];
  act(line: ExecLine, ctx: { confirmed: boolean }): Promise<ActResult> {
    this.acted.push(line.op);
    this.confirmedFlags.push(ctx.confirmed);
    if (line.op === "go") this.url_ = line.url;
    return Promise.resolve({ ok: true });
  }
  url(): Promise<string> {
    return Promise.resolve(this.url_);
  }
  find(role: string, name: string | RegExp): Promise<unknown> {
    return Promise.resolve(this.controls.has(`${role} ${String(name)}`));
  }
  close(): Promise<void> {
    return Promise.resolve();
  }
}

type Started = { interp: Interpreter; events: InterpreterEvent[]; next: (pred: (e: InterpreterEvent) => boolean) => Promise<void> };

/** An interpreter with its events recorded; `next` resolves on the first matching event, past or future. */
function start(executor: Executor, opts: Partial<ConstructorParameters<typeof Interpreter>[0]> = {}): Started {
  const events: InterpreterEvent[] = [];
  const waiters: { pred: (e: InterpreterEvent) => boolean; resolve: () => void }[] = [];
  const onEvent = (e: InterpreterEvent): void => {
    events.push(e);
    for (const w of waiters.filter((x) => x.pred(e))) w.resolve();
  };
  const interp = new Interpreter({ executor, pollMs: 5, missMs: 200, onEvent, ...opts });
  const next = (pred: (e: InterpreterEvent) => boolean): Promise<void> => {
    if (events.some(pred)) return Promise.resolve();
    const { promise, resolve } = Promise.withResolvers<void>();
    waiters.push({ pred, resolve });
    return promise;
  };
  return { interp, events, next };
}

const entered = (state: string) => (e: InterpreterEvent) => e.type === "entered" && e.state === state;

const feedAll = (interp: Interpreter, text: string): void => {
  for (const line of text.split("\n")) interp.feed(line);
};

const acts = (events: InterpreterEvent[]): string[] => events.flatMap((e) => (e.type === "act" ? [e.line] : []));

describe("interpreter", () => {
  test("a dry run walks the plan's path: each state's first page guard that leaves it holds", async () => {
    const { interp, events } = start(dryRunExecutor());
    feedAll(
      interp,
      [
        "# a comment",
        'go https://news.ycombinator.com/ -> "hn front page"',
        'in "hn front page" when has button "More" : c button "More" -> "hn front page"',
        'in "hn front page" when has link /\\d+ comments/ : c link /\\d+ comments/ -> "story comments"',
        'in "story comments" when url "item?id=" : -> done',
      ].join("\n"),
    );
    interp.end();
    const outcome = await interp.settled();
    expect(outcome.end).toBe("done");
    expect(acts(events)).toEqual(['go https://news.ycombinator.com/ -> "hn front page"', "c link /\\d+ comments/"]);
    expect(outcome.path.map((p) => p.to)).toEqual(["hn front page", "story comments"]);
  });

  test("url and has guards read the executor's page", async () => {
    const page = new FakePage();
    const { interp, next } = start(page);
    feedAll(interp, ['in "list" when has link "Next" : c link "Next" -> "next page"', 'in "next page" when url "page=2" : -> done', "done"].join("\n"));
    await next(entered("list"));
    page.controls.add("link Next");
    await next(entered("next page"));
    expect(page.acted).toEqual(["c"]);
    page.url_ = "https://example.com/?page=2";
    expect((await interp.settled()).end).toBe("done");
    expect(page.acted).toEqual(["c"]);
  });

  test("a click on a send control needs a confirm yes first", async () => {
    const blocked = start(new FakePage(), { confirm: "ask" });
    blocked.interp.feed('c button "Send"');
    blocked.interp.end();
    const outcome = await blocked.interp.settled();
    expect(outcome.end).toBe("failed");
    expect(outcome.reason).toContain("confirm");

    const page = new FakePage();
    const asked: string[] = [];
    const { interp } = start(page, { confirm: "ask", ask: (q) => (asked.push(q), Promise.resolve(true)) });
    feedAll(interp, ['confirm "Send the email to Andrew?"', 'c button "Send"', 'c button "Send"'].join("\n"));
    interp.end();
    // The yes covers one gated click: the second needs its own confirm.
    expect((await interp.settled()).end).toBe("failed");
    expect(asked).toEqual(["Send the email to Andrew?"]);
    expect(page.acted).toEqual(["c"]);
    expect(page.confirmedFlags).toEqual([true]);
  });

  test("a confirm no stops the run", async () => {
    const page = new FakePage();
    const { interp } = start(page, { confirm: "never" });
    feedAll(interp, ['confirm "Delete the draft?"', 'c button "Delete"'].join("\n"));
    const outcome = await interp.settled();
    expect(outcome.end).toBe("stopped");
    expect(page.acted).toEqual([]);
  });

  test("while the input is open, a miss clears the plan and the next lines replan", async () => {
    const page = new FakePage();
    const { interp, next } = start(page);
    interp.feed('in "inbox" when url "compose" : -> "composing"');
    await next((e) => e.type === "miss");
    expect(interp.machine.core.all.filter((t) => t.from === "inbox")).toEqual([]);
    page.url_ = "https://mail.example.com/inbox";
    interp.feed('in "inbox" when url "inbox" : -> done');
    expect((await interp.settled()).end).toBe("done");
  });

  test("after the input ends, a miss ends the run missed", async () => {
    const { interp } = start(new FakePage());
    interp.feed('in "inbox" when url "compose" : -> "composing"');
    interp.end();
    expect((await interp.settled()).end).toBe("missed");
  });

  test("esc ends the run escalated; off removes a state's transitions; a module off is skipped", async () => {
    const { interp, events } = start(new FakePage());
    feedAll(interp, ['at "a"', 'in "a" when url "x" : -> done', 'off "a"', "off login_watch", 'esc "needs a password"'].join("\n"));
    const outcome = await interp.settled();
    expect(outcome.end).toBe("escalated");
    expect(outcome.reason).toBe("needs a password");
    expect(interp.machine.core.all).toEqual([]);
    expect(events.filter((e) => e.type === "skip").map((e) => (e.type === "skip" ? e.line : ""))).toEqual(["off login_watch"]);
  });

  test("a program's $slots are filled when it runs, and say is reported, not acted", async () => {
    const page = new FakePage();
    const { interp, events } = start(page, { slots: { who: 'Andrew "Andy" Smith' } });
    feedAll(interp, ['in "draft" : say "Writing to $who."; f textbox "To" "$who" -> done', "done"].join("\n"));
    expect((await interp.settled()).end).toBe("done");
    expect(events.filter((e) => e.type === "say")).toEqual([{ type: "say", text: 'Writing to Andrew "Andy" Smith.' }]);
    expect(acts(events)).toEqual(['f textbox "To" "Andrew \\"Andy\\" Smith"']);
    expect(page.acted).toEqual(["f"]);
  });
});
