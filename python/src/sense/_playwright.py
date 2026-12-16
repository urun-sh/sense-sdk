"""The Playwright executor: runs plan actions in Chromium. Playwright is an
optional dependency, imported when the executor starts
(``pip install 'urun-sense[browser]' && playwright install chromium``)."""

from __future__ import annotations

import asyncio
import re
from collections.abc import AsyncIterator, Awaitable, Callable
from typing import Any

from ._interpreter import CONFIRM_GATE, ActResult, Executor
from ._lines import GO_BACK, name_pattern

__all__ = ["playwright_executor"]

Line = dict[str, Any]

#: The largest JPEG frame sent to Sense.
MAX_FRAME_BYTES = 256_000
_SCROLL_PX = 600
_OK = ActResult(True)

#: Tags the page's visible controls ``data-sense-ref`` and lists them: ``N role "name"``, after the title and URL.
_DIGEST_JS = r"""(() => {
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
    const name = (el.getAttribute("aria-label") || el.innerText || el.value || el.getAttribute("placeholder") || el.getAttribute("title") || "").trim().replace(/\s+/g, " ").slice(0, 80);
    out.push(n + " " + role + " " + JSON.stringify(name));
  }
  return out.join("\n");
})()"""


def _load_playwright() -> Callable[[], Any]:
    try:
        # An optional dependency, often not installed: a top-level import would break every SDK import without it.
        from playwright.async_api import async_playwright
    except ImportError:
        raise RuntimeError(
            "the playwright executor needs Playwright: "
            "pip install 'urun-sense[browser]' && playwright install chromium"
        ) from None
    return async_playwright


def _pattern_text(name: str | re.Pattern[str]) -> str:
    return name if isinstance(name, str) else f"/{name.pattern}/"


class _Browser(Executor):
    """Acts on one Chromium page."""

    def __init__(self, pw: Any, browser: Any, page: Any, timeout_ms: float) -> None:
        self._pw = pw
        self._browser = browser
        self.page = page
        self.timeout_ms = timeout_ms
        self._closed = False

    async def act(self, line: Line, *, confirmed: bool, match: Any) -> ActResult:
        # A Playwright error is a failed result, never a raise; a cancel (an `any!` transition) propagates.
        try:
            return await _ACTS[line["op"]](self, line, confirmed)
        except Exception as exc:
            return ActResult(False, str(exc).split("\n")[0])

    async def url(self) -> str | None:
        return self.page.url

    async def find(self, role: str, name: str | re.Pattern[str], value: str | None = None) -> Any:
        try:
            loc = self.page.get_by_role(role.lower(), name=name).first
            if not await loc.is_visible():
                return False
            if value is not None and await loc.input_value(timeout=self.timeout_ms) != value:
                return False
            return {"role": role, "name": _pattern_text(name)}
        except Exception:
            return None

    async def frames(self, fps: float) -> AsyncIterator[bytes]:
        while not self._closed:
            try:
                jpeg = await self.page.screenshot(type="jpeg", quality=70)
                if len(jpeg) > MAX_FRAME_BYTES:
                    jpeg = await self.page.screenshot(type="jpeg", quality=35)
                if len(jpeg) <= MAX_FRAME_BYTES:
                    yield jpeg
            except Exception:
                pass  # the page is navigating; the next tick tries again
            await asyncio.sleep(1 / fps)

    def on_page_change(self, cb: Callable[[], None]) -> None:
        def navigated(frame: Any) -> None:
            if frame == self.page.main_frame:
                cb()

        self.page.on("framenavigated", navigated)

    async def close(self) -> None:
        self._closed = True
        try:
            await self._browser.close()
        finally:
            await self._pw.stop()

    def locate(self, target: dict[str, Any]) -> Any:
        if "ref" in target:
            return self.page.locator(f'[data-sense-ref="{target["ref"]}"]').first
        return self.page.get_by_role(target["role"].lower(), name=name_pattern(target["name"])).first

    async def name_of(self, loc: Any) -> str:
        label = await loc.get_attribute("aria-label")
        return label if label is not None else await loc.inner_text(timeout=self.timeout_ms)

    async def point(self, target: dict[str, Any]) -> tuple[float, float]:
        if "x" in target:
            return target["x"], target["y"]
        box = await self.locate(target).bounding_box()
        if box is None:
            raise RuntimeError("the drag target is not on the page")
        return box["x"] + box["width"] / 2, box["y"] + box["height"] / 2


async def _click(b: _Browser, line: Line, confirmed: bool) -> ActResult:
    target = line["target"]
    if "x" in target:
        await b.page.mouse.click(target["x"], target["y"])
        return _OK
    loc = b.locate(target)
    if not confirmed and "ref" in target and CONFIRM_GATE.search(await b.name_of(loc)):
        return ActResult(False, "needs a confirm yes first")
    await loc.click(timeout=b.timeout_ms)
    return _OK


async def _fill(b: _Browser, line: Line, _confirmed: bool) -> ActResult:
    target = line["target"]
    if "x" in target:
        await b.page.mouse.click(target["x"], target["y"])
        await b.page.keyboard.type(line["text"])
    else:
        await b.locate(target).fill(line["text"], timeout=b.timeout_ms)
    return _OK


async def _type(b: _Browser, line: Line, _confirmed: bool) -> ActResult:
    await b.page.keyboard.type(line["text"])
    return _OK


async def _keys(b: _Browser, line: Line, _confirmed: bool) -> ActResult:
    for key in line["keys"]:
        await b.page.keyboard.press(key)
    return _OK


async def _go(b: _Browser, line: Line, _confirmed: bool) -> ActResult:
    if line["url"] == GO_BACK:
        await b.page.go_back(timeout=b.timeout_ms)
    else:
        await b.page.goto(line["url"], timeout=b.timeout_ms)
    return ActResult(True, page_changed=True)


async def _scroll(b: _Browser, line: Line, _confirmed: bool) -> ActResult:
    await b.page.mouse.wheel(0, _SCROLL_PX if line["dir"] == "down" else -_SCROLL_PX)
    return _OK


async def _drag(b: _Browser, line: Line, _confirmed: bool) -> ActResult:
    x0, y0 = await b.point(line["from"])
    x1, y1 = await b.point(line["to"])
    await b.page.mouse.move(x0, y0)
    await b.page.mouse.down()
    await b.page.mouse.move(x1, y1)
    await b.page.mouse.up()
    return _OK


async def _dx(_b: _Browser, _line: Line, _confirmed: bool) -> ActResult:
    return ActResult(False, "dx needs a desktop agent; the browser executor has none")


async def _say(_b: _Browser, _line: Line, _confirmed: bool) -> ActResult:
    return _OK


async def _digest(b: _Browser, _line: Line, _confirmed: bool) -> ActResult:
    return ActResult(True, answer=str(await b.page.evaluate(_DIGEST_JS)))


#: Each action on the page.
_ACTS: dict[str, Callable[[_Browser, Line, bool], Awaitable[ActResult]]] = {
    "c": _click,
    "f": _fill,
    "t": _type,
    "k": _keys,
    "go": _go,
    "s": _scroll,
    "drag": _drag,
    "dx": _dx,
    "say": _say,
    "w": _digest,
}


async def playwright_executor(
    *, url: str | None = None, headed: bool = False, cdp: str | None = None, timeout_ms: float = 5000
) -> Executor:
    """Launch Chromium (or attach to a running one over CDP: ``ws://…`` or
    ``http://localhost:9222``) and return an executor that acts on its page,
    opened at ``url`` when given."""
    pw = await _load_playwright()().start()
    try:
        browser = await (pw.chromium.connect_over_cdp(cdp) if cdp else pw.chromium.launch(headless=not headed))
        pages = [p for c in browser.contexts for p in c.pages]
        page = pages[0] if pages else await browser.new_page()
        if url:
            await page.goto(url, timeout=timeout_ms)
    except BaseException:
        await pw.stop()
        raise
    return _Browser(pw, browser, page, timeout_ms)
