"""The plan interpreter, driven offline: a fake page or the dry-run executor."""

import asyncio
import functools

from sense import ActResult, Executor, Interpreter, InterpreterOptions, dry_run_executor


class FakePage(Executor):
    """A page the test drives: the URL and the controls ``find`` sees; every action is recorded."""

    def __init__(self):
        self.url_ = "about:blank"
        self.controls = set()
        self.acted = []
        self.confirmed_flags = []

    async def act(self, line, *, confirmed, match):
        self.acted.append(line["op"])
        self.confirmed_flags.append(confirmed)
        if line["op"] == "go":
            self.url_ = line["url"]
        return ActResult(True)

    async def url(self):
        return self.url_

    async def find(self, role, name, value=None):
        return f"{role} {name}" in self.controls


class Started:
    """An interpreter with its events recorded; ``next`` resolves on the first matching event, past or future."""

    def __init__(self, executor, **opts):
        self.events = []
        self._waiters = []
        options = InterpreterOptions(executor=executor, poll_ms=5, miss_ms=200, on_event=self._on_event)
        for key, value in opts.items():
            setattr(options, key, value)
        self.interp = Interpreter(options)

    def _on_event(self, e):
        self.events.append(e)
        for pred, fut in list(self._waiters):
            if pred(e) and not fut.done():
                fut.set_result(None)

    async def next(self, pred):
        if any(pred(e) for e in self.events):
            return
        fut = asyncio.get_running_loop().create_future()
        self._waiters.append((pred, fut))
        await asyncio.wait_for(fut, 5)

    def feed_all(self, *lines):
        for line in lines:
            self.interp.feed(line)

    def acts(self):
        return [e["line"] for e in self.events if e["type"] == "act"]


def entered(state):
    return lambda e: e["type"] == "entered" and e["state"] == state


def in_loop(fn):
    """Run an async test on a fresh event loop."""

    @functools.wraps(fn)
    def run(*args, **kwargs):
        asyncio.run(asyncio.wait_for(fn(*args, **kwargs), 10))

    return run


@in_loop
async def test_dry_run_walks_the_plan_path():
    s = Started(dry_run_executor())
    s.feed_all(
        "# a comment",
        'go https://news.ycombinator.com/ -> "hn front page"',
        'in "hn front page" when has button "More" : c button "More" -> "hn front page"',
        'in "hn front page" when has link /\\d+ comments/ : c link /\\d+ comments/ -> "story comments"',
        'in "story comments" when url "item?id=" : -> done',
    )
    s.interp.end()
    outcome = await s.interp.settled()
    assert outcome.end == "done"
    assert s.acts() == ['go https://news.ycombinator.com/ -> "hn front page"', "c link /\\d+ comments/"]
    assert [p["to"] for p in outcome.path] == ["hn front page", "story comments"]


@in_loop
async def test_url_and_has_guards_read_the_page():
    page = FakePage()
    s = Started(page)
    s.feed_all('in "list" when has link "Next" : c link "Next" -> "next page"', 'in "next page" when url "page=2" : -> done', "done")
    await s.next(entered("list"))
    page.controls.add("link Next")
    await s.next(entered("next page"))
    assert page.acted == ["c"]
    page.url_ = "https://example.com/?page=2"
    assert (await s.interp.settled()).end == "done"
    assert page.acted == ["c"]


@in_loop
async def test_a_send_click_needs_a_confirm_yes_first():
    blocked = Started(FakePage(), confirm="ask")
    blocked.interp.feed('c button "Send"')
    blocked.interp.end()
    outcome = await blocked.interp.settled()
    assert outcome.end == "failed"
    assert "confirm" in outcome.reason

    page = FakePage()
    asked = []

    async def ask(q):
        asked.append(q)
        return True

    s = Started(page, confirm="ask", ask=ask)
    s.feed_all('confirm "Send the email to Andrew?"', 'c button "Send"', 'c button "Send"')
    s.interp.end()
    # The yes covers one gated click: the second needs its own confirm.
    assert (await s.interp.settled()).end == "failed"
    assert asked == ["Send the email to Andrew?"]
    assert page.acted == ["c"]
    assert page.confirmed_flags == [True]


@in_loop
async def test_a_confirm_no_stops_the_run():
    page = FakePage()
    s = Started(page, confirm="never")
    s.feed_all('confirm "Delete the draft?"', 'c button "Delete"')
    outcome = await s.interp.settled()
    assert outcome.end == "stopped"
    assert page.acted == []


@in_loop
async def test_while_input_is_open_a_miss_clears_and_replans():
    page = FakePage()
    s = Started(page)
    s.interp.feed('in "inbox" when url "compose" : -> "composing"')
    await s.next(lambda e: e["type"] == "miss")
    assert [t for t in s.interp.machine.core.all if t.from_state == "inbox"] == []
    page.url_ = "https://mail.example.com/inbox"
    s.interp.feed('in "inbox" when url "inbox" : -> done')
    assert (await s.interp.settled()).end == "done"


@in_loop
async def test_after_input_ends_a_miss_ends_missed():
    s = Started(FakePage())
    s.interp.feed('in "inbox" when url "compose" : -> "composing"')
    s.interp.end()
    assert (await s.interp.settled()).end == "missed"


@in_loop
async def test_esc_off_and_module_off():
    s = Started(FakePage())
    s.feed_all('at "a"', 'in "a" when url "x" : -> done', 'off "a"', "off login_watch", 'esc "needs a password"')
    outcome = await s.interp.settled()
    assert outcome.end == "escalated"
    assert outcome.reason == "needs a password"
    assert s.interp.machine.core.all == []
    assert [e["line"] for e in s.events if e["type"] == "skip"] == ["off login_watch"]


@in_loop
async def test_program_slots_are_filled_and_say_is_reported():
    page = FakePage()
    s = Started(page, slots={"who": 'Andrew "Andy" Smith'})
    s.feed_all('in "draft" : say "Writing to $who."; f textbox "To" "$who" -> done', "done")
    assert (await s.interp.settled()).end == "done"
    assert [e for e in s.events if e["type"] == "say"] == [{"type": "say", "text": 'Writing to Andrew "Andy" Smith.'}]
    assert s.acts() == ['f textbox "To" "Andrew \\"Andy\\" Smith"']
    assert page.acted == ["f"]


@in_loop
async def test_an_any_bang_transition_cancels_the_running_action():
    started = asyncio.Event()

    class SlowPage(FakePage):
        async def act(self, line, *, confirmed, match):
            started.set()
            await asyncio.sleep(30)
            return ActResult(True)

    page = SlowPage()
    s = Started(page)
    s.feed_all('at "a"', 'in "a" : c button "Next" -> "b"', 'in any! when url "stop" : -> stopped')
    await asyncio.wait_for(started.wait(), 5)
    page.url_ = "https://example.com/stop"
    outcome = await s.interp.settled()
    assert outcome.end == "stopped"
    assert s.interp.machine.state == "a"
