"""Runs plans in Chromium against a local page. Skips when Playwright or its
browser is not installed (``pip install 'urun-sense[browser]' && playwright install chromium``)."""

import asyncio
import functools
import http.server
import threading

import pytest
from sense import Interpreter, InterpreterOptions, playwright_executor

PAGES = {
    "/": """<title>Stories</title>
    <label>To <input aria-label="To"></label>
    <a href="/item?id=1">12 comments</a>
    <button>Send</button>""",
    "/item": "<title>Story</title><p>The story's comments.</p>",
}


async def _browser_available():
    try:
        await (await playwright_executor()).close()
    except Exception:
        return False
    return True


pytestmark = pytest.mark.skipif(
    not asyncio.run(_browser_available()), reason="Playwright or its Chromium is not installed"
)


class _Pages(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        body = PAGES.get(self.path.split("?")[0])
        self.send_response(200 if body else 404)
        self.send_header("content-type", "text/html")
        self.end_headers()
        self.wfile.write((body or "not found").encode())

    def log_message(self, *_args):
        pass


@pytest.fixture(scope="module")
def base():
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _Pages)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{server.server_address[1]}"
    server.shutdown()


def in_loop(fn):
    @functools.wraps(fn)
    def run(*args, **kwargs):
        asyncio.run(asyncio.wait_for(fn(*args, **kwargs), 60))

    return run


async def run_plan(executor, lines):
    events = []
    interp = Interpreter(InterpreterOptions(executor=executor, confirm="never", on_event=events.append))
    for line in lines:
        interp.feed(line)
    interp.end()
    outcome = await interp.settled()
    await executor.close()
    return outcome, events


def digest(events):
    return next(e.get("answer", "") for e in events if e["type"] == "act" and e["line"] == "w")


@in_loop
async def test_acts_on_the_page_and_guards_read_it(base):
    outcome, events = await run_plan(
        await playwright_executor(),
        [
            f'go {base}/ -> "stories"',
            "w",
            'in "stories" when has link /\\d+ comments/ : f textbox "To" "andrew"; c link /\\d+ comments/ -> "story"',
            'in "story" when url "item?id=1" : -> done',
        ],
    )
    assert outcome.end == "done"
    assert 'link "12 comments"' in digest(events)


@in_loop
async def test_a_ref_click_on_a_send_control_needs_a_confirm_yes(base):
    outcome, events = await run_plan(await playwright_executor(url=f"{base}/"), ["w", "c 3"])
    assert '3 button "Send"' in digest(events)
    assert outcome.end == "failed"
    assert "confirm" in outcome.reason
