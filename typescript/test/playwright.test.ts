// Runs plans in Chromium against a local page. Skips when Playwright or its browser is not installed
// (`npm i --no-save playwright && npx playwright install chromium`).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Interpreter, playwrightExecutor, type Executor, type InterpreterEvent } from "../src/index.ts";

const PAGES: Record<string, string> = {
  "/": `<title>Stories</title>
    <label>To <input aria-label="To"></label>
    <a href="/item?id=1">12 comments</a>
    <button>Send</button>`,
  "/item": `<title>Story</title><p>The story's comments.</p>`,
};

async function browserAvailable(): Promise<boolean> {
  try {
    await (await playwrightExecutor()).close();
    return true;
  } catch {
    return false;
  }
}

const available = await browserAvailable();
let server: ReturnType<typeof Bun.serve> | null = null;
let base = "";

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    fetch: (req) => new Response(PAGES[new URL(req.url).pathname] ?? "not found", { headers: { "content-type": "text/html" } }),
  });
  base = `http://127.0.0.1:${server.port}`;
});
afterAll(() => server?.stop(true));

async function runPlan(executor: Executor, lines: string[]): Promise<{ end: string; reason?: string; events: InterpreterEvent[] }> {
  const events: InterpreterEvent[] = [];
  const interp = new Interpreter({ executor, confirm: "never", onEvent: (e) => events.push(e) });
  for (const line of lines) interp.feed(line);
  interp.end();
  const outcome = await interp.settled();
  await executor.close();
  return { end: outcome.end, reason: outcome.reason, events };
}

describe.skipIf(!available)("playwright executor", () => {
  test("acts on the page; url and has guards read it", async () => {
    const executor = await playwrightExecutor();
    const { end, events } = await runPlan(executor, [
      `go ${base}/ -> "stories"`,
      "w",
      'in "stories" when has link /\\d+ comments/ : f textbox "To" "andrew"; c link /\\d+ comments/ -> "story"',
      'in "story" when url "item?id=1" : -> done',
    ]);
    expect(end).toBe("done");
    const digest = events.find((e) => e.type === "act" && e.line === "w");
    expect(digest?.type === "act" && digest.answer).toContain('link "12 comments"');
  });

  test("a ref click on a send control needs a confirm yes", async () => {
    const executor = await playwrightExecutor({ url: `${base}/` });
    const { end, reason, events } = await runPlan(executor, ["w", "c 3"]);
    const digest = events.find((e) => e.type === "act" && e.line === "w");
    expect(digest?.type === "act" && digest.answer).toContain('3 button "Send"');
    expect(end).toBe("failed");
    expect(reason).toContain("confirm");
  });
});
