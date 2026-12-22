"""``sense run`` runs a plan (rev 9 lines) from a file or a live stream;
``sense check`` parses one. Events go to stdout as JSON lines."""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import re
import signal
import sys
import threading
from collections.abc import AsyncIterator, Callable
from pathlib import Path
from typing import Any, TextIO

from ._interpreter import Executor, Interpreter, InterpreterOptions, dry_run_executor, noop_executor
from ._lines import LineSplitter, format_line, parse_line
from ._machine import MISS_MS, POLL_MS

__all__ = ["main"]

#: Exit codes by how the run ended.
EXIT = {"done": 0, "failed": 1, "escalated": 3, "missed": 4, "stopped": 5}
EXIT_USAGE = 2
EXIT_INTERRUPTED = 130


class _UsageError(Exception):
    pass


def _positive_ms(text: str) -> float:
    try:
        ms = float(text)
    except ValueError:
        ms = 0
    if not ms > 0 or ms == float("inf"):
        raise argparse.ArgumentTypeError("takes a positive number of milliseconds")
    return ms


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="sense", description="Run or check a plan of rev 9 lines.")
    commands = parser.add_subparsers(dest="command", required=True)
    run = commands.add_parser("run", help="run a plan from FILE, or stdin (-) as it arrives")
    run.add_argument("file", nargs="?", default="-")
    run.add_argument("--executor", choices=("playwright", "stdout", "noop"), default="playwright")
    run.add_argument("--url", help="the page to open first")
    run.add_argument("--headed", action="store_true", help="show the browser window")
    run.add_argument("--cdp", help="attach to a running Chromium over CDP")
    run.add_argument("--sense", action="store_true", help="answer Sense guards (needs URUN_API_KEY)")
    run.add_argument("--miss-ms", type=_positive_ms, default=MISS_MS)
    run.add_argument("--poll-ms", type=_positive_ms, default=POLL_MS)
    run.add_argument("--confirm", choices=("ask", "always", "never"), default="ask")
    run.add_argument("--record", help="on done, write {ask, lines} (the actions that ran) here")
    run.add_argument("--trace", help="append the events here too")
    check = commands.add_parser("check", help="parse a plan and print each line in its canonical form")
    check.add_argument("file")
    return parser


def main(argv: list[str] | None = None) -> int:
    """The CLI. Returns the exit code."""
    try:
        args = _parser().parse_args(argv)
    except SystemExit as exc:
        return exc.code if isinstance(exc.code, int) else EXIT_USAGE
    try:
        if args.command == "check":
            return asyncio.run(_check(args.file))
        return asyncio.run(_run(args))
    except _UsageError as exc:
        print(f"sense: {exc}", file=sys.stderr)
        return EXIT_USAGE


def _thread(fn: Callable[[], Any]) -> asyncio.Future[Any]:
    """Runs a blocking call in a daemon thread, which never holds the process open."""
    loop = asyncio.get_running_loop()
    fut: asyncio.Future[Any] = loop.create_future()

    def settle(ok: bool, value: Any) -> None:
        if fut.done():
            return
        if ok:
            fut.set_result(value)
        else:
            fut.set_exception(value)

    def work() -> None:
        try:
            value = fn()
        except Exception as exc:
            loop.call_soon_threadsafe(settle, False, exc)
        else:
            loop.call_soon_threadsafe(settle, True, value)

    threading.Thread(target=work, daemon=True).start()
    return fut


async def _chunks(file: str) -> AsyncIterator[str]:
    """Plan text from a file or stdin, as it arrives."""
    if file != "-":
        yield Path(file).read_text(encoding="utf-8")
        return
    fd = sys.stdin.fileno()
    while True:
        data = await _thread(lambda: os.read(fd, 65536))
        if not data:
            return
        yield data.decode("utf-8", errors="replace")


async def _executor_for(args: argparse.Namespace) -> Executor:
    if args.executor == "stdout":
        return dry_run_executor()
    if args.executor == "noop":
        return noop_executor()
    from ._playwright import playwright_executor

    try:
        return await playwright_executor(url=args.url, headed=args.headed, cdp=args.cdp)
    except RuntimeError as exc:
        raise _UsageError(str(exc)) from None


def _session_for(args: argparse.Namespace) -> Any:
    if not args.sense:
        return None
    api_key = os.environ.get("URUN_API_KEY")
    if not api_key:
        raise _UsageError("--sense needs URUN_API_KEY")
    from ._session import Session

    return Session(api_key=api_key)


def _writer(trace: TextIO | None) -> Callable[[dict[str, Any]], None]:
    def write(e: dict[str, Any]) -> None:
        line = json.dumps(e, ensure_ascii=False, separators=(",", ":")) + "\n"
        sys.stdout.write(line)
        sys.stdout.flush()
        if trace is not None:
            trace.write(line)

    return write


async def _run(args: argparse.Namespace) -> int:
    session = _session_for(args)
    executor = await _executor_for(args)
    trace = open(args.trace, "a", encoding="utf-8") if args.trace else None
    interp = Interpreter(
        InterpreterOptions(
            executor=executor,
            session=session,
            confirm=args.confirm,
            ask=_tty_confirm,
            miss_ms=args.miss_ms,
            poll_ms=args.poll_ms,
            on_event=_writer(trace),
        )
    )
    interrupted = False

    def on_sigint() -> None:
        nonlocal interrupted
        interrupted = True
        interp.machine.stop("interrupted")

    loop = asyncio.get_running_loop()
    loop.add_signal_handler(signal.SIGINT, on_sigint)
    feeding = loop.create_task(_feed(interp, args.file))
    try:
        outcome = await interp.settled()
    finally:
        loop.remove_signal_handler(signal.SIGINT)
        # The run ended while the plan stream may still be open: stop reading.
        feeding.cancel()
    if args.record and outcome.end == "done":
        record = {"ask": interp.ask, "lines": interp.ran}
        Path(args.record).write_text(json.dumps(record, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    await asyncio.gather(executor.close(), session.close() if session is not None else asyncio.sleep(0))
    if trace is not None:
        trace.close()
    return EXIT_INTERRUPTED if interrupted else EXIT[outcome.end]


async def _feed(interp: Interpreter, file: str) -> None:
    splitter = LineSplitter()
    try:
        async for chunk in _chunks(file):
            for line in splitter.feed(chunk):
                interp.feed(line)
            interp.touch()
    except OSError as exc:
        interp.machine.stop(f"cannot read the plan: {exc}", "failed")
        return
    for line in splitter.end():
        interp.feed(line)
    interp.end()


def _ask_tty(question: str) -> bool:
    """Asks on the terminal (not stdin, which may carry the plan). No terminal: no."""
    try:
        with open("/dev/tty", encoding="utf-8") as tty:
            sys.stderr.write(f"{question} [y/N] ")
            sys.stderr.flush()
            answer = tty.readline()
    except OSError:
        return False
    return re.fullmatch(r"y(es)?", answer.strip(), re.IGNORECASE) is not None


async def _tty_confirm(question: str) -> bool:
    return await _thread(lambda: _ask_tty(question))


async def _check(file: str) -> int:
    """Parses a plan: prints each line in its canonical form; 1 if any line does not parse."""
    splitter = LineSplitter()
    lines: list[str] = []
    try:
        async for chunk in _chunks(file):
            lines.extend(splitter.feed(chunk))
    except OSError as exc:
        raise _UsageError(f"cannot read the plan: {exc}") from None
    lines.extend(splitter.end())
    bad = 0
    for text in lines:
        if text.startswith("#"):
            continue
        line = parse_line(text)
        if isinstance(line, str):
            bad += 1
            print(f"error: {line}: {text}", file=sys.stderr)
        else:
            print(format_line(line))
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
