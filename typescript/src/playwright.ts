/**
 * The Playwright executor: runs plan actions in Chromium. Playwright is an optional peer dependency, loaded
 * when the executor starts (`npm i playwright && npx playwright install chromium`).
 */
import { CONFIRM_GATE, type ActResult, type ExecLine, type Executor } from "./interpreter.ts";
import { GO_BACK, namePattern, type Target } from "./lines.ts";

export interface PlaywrightOptions {
  /** The page to open first. */
  url?: string;
  /** Show the browser window (default headless). */
  headed?: boolean;
  /** Attach to a running Chromium over CDP (`ws://…` or `http://localhost:9222`) instead of launching one. */
  cdp?: string;
  /** Per-action timeout, ms (default 5000). */
  timeoutMs?: number;
}

// The slice of Playwright's API this executor uses. Playwright is loaded at run time, so its types are not a
// build dependency.
interface PwLocator {
  first(): PwLocator;
  click(o: { timeout: number }): Promise<void>;
  fill(value: string, o: { timeout: number }): Promise<void>;
  count(): Promise<number>;
  isVisible(): Promise<boolean>;
  inputValue(o: { timeout: number }): Promise<string>;
  innerText(o: { timeout: number }): Promise<string>;
  getAttribute(name: string): Promise<string | null>;
  boundingBox(): Promise<{ x: number; y: number; width: number; height: number } | null>;
}
interface PwPage {
  goto(url: string, o: { timeout: number }): Promise<unknown>;
  goBack(o: { timeout: number }): Promise<unknown>;
  url(): string;
  getByRole(role: string, o: { name: string | RegExp }): PwLocator;
  locator(selector: string): PwLocator;
  mouse: {
    click(x: number, y: number): Promise<void>;
    move(x: number, y: number): Promise<void>;
    down(): Promise<void>;
    up(): Promise<void>;
    wheel(dx: number, dy: number): Promise<void>;
  };
  keyboard: { type(text: string): Promise<void>; press(key: string): Promise<void> };
  screenshot(o: { type: "jpeg"; quality: number }): Promise<Uint8Array>;
  evaluate(expression: string): Promise<unknown>;
  on(event: "framenavigated", cb: (frame: unknown) => void): void;
  mainFrame(): unknown;
}
interface PwBrowser {
  newPage(): Promise<PwPage>;
  contexts(): { pages(): PwPage[] }[];
  close(): Promise<void>;
}
interface PwModule {
  chromium: { launch(o: { headless: boolean }): Promise<PwBrowser>; connectOverCDP(endpoint: string): Promise<PwBrowser> };
}

/** The largest JPEG frame sent to Sense. */
const MAX_FRAME_BYTES = 256_000;
const SCROLL_PX = 600;

/** Tags the page's visible controls `data-sense-ref` and lists them: `N role "name"`, after the title and URL. */
const DIGEST_JS = `(() => {
  for (const el of document.querySelectorAll("[data-sense-ref]")) el.removeAttribute("data-sense-ref");
  const roles = { A: "link", BUTTON: "button", SELECT: "combobox", TEXTAREA: "textbox" };
  const out = [document.title, location.href];
  let n = 0;
  for (const el of document.querySelectorAll('a[href],button,input,select,textarea,[role],[contenteditable="true"]')) {
    const box = el.getBoundingClientRect();
    if (box.width === 0 || box.height === 0) continue;
    n += 1;
    el.setAttribute("data-sense-ref", String(n));
    const input = el.tagName === "INPUT" ? (el.type === "checkbox" || el.type === "radio" ? el.type : el.type === "submit" || el.type === "button" ? "button" : "textbox") : null;
    const role = el.getAttribute("role") || input || roles[el.tagName] || el.tagName.toLowerCase();
    const name = (el.getAttribute("aria-label") || el.innerText || el.value || el.getAttribute("placeholder") || el.getAttribute("title") || "").trim().replace(/\\s+/g, " ").slice(0, 80);
    out.push(n + " " + role + " " + JSON.stringify(name));
  }
  return out.join("\\n");
})()`;

async function loadPlaywright(): Promise<PwModule> {
  for (const spec of ["playwright", "playwright-core"]) {
    // An optional peer dependency, often not installed: a static import would break every SDK import without it.
    try {
      return (await import(spec)) as PwModule;
    } catch {
      // try the next package
    }
  }
  throw new Error("the playwright executor needs Playwright: npm i playwright && npx playwright install chromium");
}

type Act<K extends ExecLine["op"]> = (b: BrowserSide, line: Extract<ExecLine, { op: K }>, confirmed: boolean) => Promise<ActResult>;

const ok: ActResult = { ok: true };

/** Each action on the page. */
const ACTS: { [K in ExecLine["op"]]: Act<K> } = {
  c: async (b, line, confirmed) => {
    if ("x" in line.target) {
      await b.page.mouse.click(line.target.x, line.target.y);
      return ok;
    }
    const loc = b.locate(line.target);
    if (!confirmed && "ref" in line.target && CONFIRM_GATE.test(await b.nameOf(loc))) return { ok: false, error: "needs a confirm yes first" };
    await loc.click({ timeout: b.timeoutMs });
    return ok;
  },
  f: async (b, line) => {
    if ("x" in line.target) {
      await b.page.mouse.click(line.target.x, line.target.y);
      await b.page.keyboard.type(line.text);
    } else await b.locate(line.target).fill(line.text, { timeout: b.timeoutMs });
    return ok;
  },
  t: async (b, line) => {
    await b.page.keyboard.type(line.text);
    return ok;
  },
  k: async (b, line) => {
    for (const key of line.keys) await b.page.keyboard.press(key);
    return ok;
  },
  go: async (b, line) => {
    await (line.url === GO_BACK ? b.page.goBack({ timeout: b.timeoutMs }) : b.page.goto(line.url, { timeout: b.timeoutMs }));
    return { ok: true, pageChanged: true };
  },
  s: async (b, line) => {
    await b.page.mouse.wheel(0, line.dir === "down" ? SCROLL_PX : -SCROLL_PX);
    return ok;
  },
  drag: async (b, line) => {
    const [from, to] = [await b.point(line.from), await b.point(line.to)];
    await b.page.mouse.move(from.x, from.y);
    await b.page.mouse.down();
    await b.page.mouse.move(to.x, to.y);
    await b.page.mouse.up();
    return ok;
  },
  dx: () => Promise.resolve({ ok: false, error: "dx needs a desktop agent; the browser executor has none" }),
  say: () => Promise.resolve(ok),
  w: async (b) => ({ ok: true, answer: String(await b.page.evaluate(DIGEST_JS)) }),
};

class BrowserSide {
  constructor(
    readonly page: PwPage,
    readonly timeoutMs: number,
  ) {}

  locate(target: Exclude<Target, { x: number }>): PwLocator {
    if ("ref" in target) return this.page.locator(`[data-sense-ref="${target.ref}"]`).first();
    return this.page.getByRole(target.role.toLowerCase(), { name: namePattern(target.name) }).first();
  }

  async nameOf(loc: PwLocator): Promise<string> {
    return (await loc.getAttribute("aria-label")) ?? (await loc.innerText({ timeout: this.timeoutMs }));
  }

  async point(target: Target): Promise<{ x: number; y: number }> {
    if ("x" in target) return target;
    const box = await this.locate(target).boundingBox();
    if (!box) throw new Error("the drag target is not on the page");
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  }
}

/** Launches Chromium (or attaches over CDP) and returns an executor that acts on its page. */
export async function playwrightExecutor(opts: PlaywrightOptions = {}): Promise<Executor> {
  const pw = await loadPlaywright();
  const browser = opts.cdp ? await pw.chromium.connectOverCDP(opts.cdp) : await pw.chromium.launch({ headless: !opts.headed });
  const page = browser.contexts()[0]?.pages()[0] ?? (await browser.newPage());
  const side = new BrowserSide(page, opts.timeoutMs ?? 5_000);
  if (opts.url) await page.goto(opts.url, { timeout: side.timeoutMs });
  let closed = false;
  return {
    act: (line, ctx) => abortable(ctx.signal, () => (ACTS[line.op] as Act<ExecLine["op"]>)(side, line, ctx.confirmed)),
    url: () => Promise.resolve(page.url()),
    find: (role, name, value) => find(side, role, name, value),
    frames: (fps) => frames(page, fps, () => closed),
    onPageChange: (cb) => page.on("framenavigated", (frame) => frame === page.mainFrame() && cb()),
    close: async () => {
      closed = true;
      await browser.close();
    },
  };
}

/** Runs one action; an abort (an `any!` transition) or a Playwright error is a failed result, never a throw. */
async function abortable(signal: AbortSignal, run: () => Promise<ActResult>): Promise<ActResult> {
  const { promise, resolve } = Promise.withResolvers<ActResult>();
  const onAbort = (): void => resolve({ ok: false, error: "interrupted" });
  signal.addEventListener("abort", onAbort, { once: true });
  run().then(resolve, (err: unknown) => resolve({ ok: false, error: (err instanceof Error ? err.message : String(err)).split("\n")[0] }));
  const res = await promise;
  signal.removeEventListener("abort", onAbort);
  return res;
}

async function find(b: BrowserSide, role: string, name: string | RegExp, value?: string): Promise<unknown> {
  try {
    const loc = b.page.getByRole(role.toLowerCase(), { name }).first();
    if (!(await loc.isVisible())) return false;
    if (value !== undefined && (await loc.inputValue({ timeout: b.timeoutMs })) !== value) return false;
    return { role, name: String(name) };
  } catch {
    return undefined;
  }
}

async function* frames(page: PwPage, fps: number, closed: () => boolean): AsyncGenerator<Uint8Array> {
  while (!closed()) {
    try {
      let jpeg = await page.screenshot({ type: "jpeg", quality: 70 });
      if (jpeg.byteLength > MAX_FRAME_BYTES) jpeg = await page.screenshot({ type: "jpeg", quality: 35 });
      if (jpeg.byteLength <= MAX_FRAME_BYTES) yield jpeg;
    } catch {
      // the page is navigating; the next tick tries again
    }
    await new Promise((r) => setTimeout(r, 1000 / fps));
  }
}
