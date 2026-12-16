"""Plan lines (grammar rev 9): action lines and the state-machine lines ``at``, ``in``, ``off`` and ``done``.

One line per action or transition; each line is run or armed the moment its newline arrives
(:class:`LineSplitter`). Text after a verb that takes text is quoted ("…", JSON escapes; curly quotes are
read too) or bare: a bare text is the rest of the line. A target is ``N`` (a digest ref), ``x,y`` (a point in
the frame), or a role with a quoted name or a ``/regex/`` name (``c link "412 comments"``,
``c link /\\d+ comments/``)::

    <action> [-> "<state>"]
    at "<state>"
    in <from> [when <guard>] : [<line>; <line>…] -> <to>
    off "<state>"
    done

    <from>   := "<state>" | any | any!
    <guard>  := url "<text>" | has <role> "<name>"[ = "<value>"] | "<question>" | said "<question>" | after <n>s
    <to>     := "<state>" | back | done | stopped
    <action> := c | f | t | k | go | s | drag | dx | say

The other lines (``w``, ``confirm``, ``look``, ``esc``, ``? <ask>``, ``off <module-id>``) take no
``-> "<state>"``. A parsed line is a plain dict with the same keys as the TypeScript SDK's ``Line``
(``{"op": "c", "target": {"ref": 12}}``); a ``to`` is ``{"state": name}``, ``"back"``, ``"done"`` or
``"stopped"``.
"""

from __future__ import annotations

import json
import re
import urllib.parse
from collections.abc import Callable, Iterator
from typing import Any

__all__ = [
    "GO_BACK",
    "MAX_TEXT",
    "LineSplitter",
    "fill_slots",
    "format_line",
    "format_to",
    "format_when",
    "is_pattern",
    "name_pattern",
    "parse_line",
]

Line = dict[str, Any]

#: The url of ``go back``: the shown tab's history, one entry back.
GO_BACK = "back"
#: The longest text a line may type.
MAX_TEXT = 2000

#: The ops that may end in ``-> "<state>"`` and run inside a transition's program.
_ACTION_OPS = frozenset({"c", "f", "t", "k", "go", "s", "drag", "dx", "say"})
#: Lines a program may hold besides actions.
_PROGRAM_OPS = _ACTION_OPS | {"w", "confirm", "look", "esc"}

_ESCAPES = {"n": "\n", "t": "\t", "r": "\r", "b": "\b", "f": "\f", "/": "/", '"': '"', "\\": "\\"}
#: Opening quotes and the quote that closes each.
_CLOSE = {'"': '"', "\u201c": "\u201d"}
_REF = re.compile(r"\d{1,4}")
_POINT = re.compile(r"(\d+(?:\.\d+)?),(\d+(?:\.\d+)?)")
_ROLE = re.compile(r"[a-z][a-z-]*", re.IGNORECASE)
#: A module's id (``off <id>``).
_ID = re.compile(r"[a-z][a-z0-9_]*")
_SECONDS = re.compile(r"(\d+(?:\.\d+)?)s")
_HEX4 = re.compile(r"[0-9a-fA-F]{4}")
_SLOT = re.compile(r"[A-Za-z_]\w*")


class _LineError(Exception):
    pass


def _number(text: str) -> int | float:
    value = float(text)
    return int(value) if value.is_integer() else value


def _quote(text: str) -> str:
    """A text as a JSON string, as the TypeScript SDK's JSON.stringify writes it."""
    return json.dumps(text, ensure_ascii=False)


class _Cursor:
    """One line's text, read left to right."""

    def __init__(self, src: str) -> None:
        self.src = src
        self.i = 0

    def _ws(self) -> None:
        while self.i < len(self.src) and self.src[self.i].isspace():
            self.i += 1

    @property
    def done(self) -> bool:
        self._ws()
        return self.i >= len(self.src)

    def peek(self) -> str:
        self._ws()
        return self.src[self.i] if self.i < len(self.src) else ""

    def word(self) -> str:
        """The next run of non-space characters."""
        self._ws()
        start = self.i
        while self.i < len(self.src) and not self.src[self.i].isspace():
            self.i += 1
        return self.src[start : self.i]

    def quoted(self, what: str) -> str:
        """A quoted string."""
        close = _CLOSE.get(self.peek())
        if close is None:
            raise _LineError(f"{what} needs quotes")
        self.i += 1
        out = []
        while self.i < len(self.src):
            char = self.src[self.i]
            self.i += 1
            if char == close:
                return "".join(out)
            out.append(self._escape() if char == "\\" and close == '"' else char)
        raise _LineError(f"{what} has no closing quote")

    def _escape(self) -> str:
        """The character a JSON escape stands for, the backslash read."""
        escaped = self.src[self.i] if self.i < len(self.src) else ""
        self.i += 1
        hex4 = _HEX4.match(self.src, self.i) if escaped == "u" else None
        if hex4 is None:
            return _ESCAPES.get(escaped, "\\" + escaped)
        self.i += 4
        return chr(int(hex4.group(0), 16))

    def text(self, what: str) -> str:
        """A quoted string, or (bare) the rest of the line."""
        if self.peek() in _CLOSE:
            return self.quoted(what)
        rest = self.src[self.i :].strip()
        self.i = len(self.src)
        if not rest:
            raise _LineError(f"{what} is missing")
        return rest

    def pattern(self) -> str:
        """A ``/regex/`` name, kept as written."""
        self._ws()
        klass = False
        i = self.i + 1
        while i < len(self.src):
            char = self.src[i]
            if char == "\\":
                i += 1
            elif char == "[":
                klass = True
            elif char == "]":
                klass = False
            elif char == "/" and not klass:
                return self._take_pattern(i)
            i += 1
        raise _LineError("the pattern has no closing /")

    def _take_pattern(self, end: int) -> str:
        name = self.src[self.i : end + 1]
        self.i = end + 1
        if len(name) < 3:
            raise _LineError("the pattern is empty")
        try:
            re.compile(name[1:-1])
        except re.error:
            raise _LineError(f"{name} is not a valid pattern") from None
        return name


def _target(cursor: _Cursor) -> dict[str, Any]:
    word = cursor.word()
    if _REF.fullmatch(word) and int(word) > 0:
        return {"ref": int(word)}
    point = _POINT.fullmatch(word)
    if point:
        return {"x": _number(point.group(1)), "y": _number(point.group(2))}
    return _role_name(cursor, word)


def _role_name(cursor: _Cursor, word: str) -> dict[str, Any]:
    """``<role> "<name>"`` or ``<role> /regex/``, ``word`` being the role."""
    if not _ROLE.fullmatch(word):
        raise _LineError(f'"{word}" is not an element' if word else "the element is missing")
    role = word.lower()
    char = cursor.peek()
    if char == "/":
        return {"role": role, "name": cursor.pattern()}
    if char not in _CLOSE:
        raise _LineError(f"{role} needs a quoted name or a /pattern/")
    name = cursor.quoted(f"{role}'s name")
    if not name:
        raise _LineError(f"{role}'s name is empty")
    return {"role": role, "name": name}


def _text(cursor: _Cursor, what: str) -> str:
    out = cursor.text(what)
    if len(out) > MAX_TEXT:
        raise _LineError(f"{what} is over {MAX_TEXT} characters")
    return out


def _web_url(raw: str) -> str | None:
    """``raw`` as an http(s) URL (a bare host gets https://), or None."""
    url = raw if re.match(r"[a-z][a-z\d+.-]*:", raw, re.IGNORECASE) else f"https://{raw}"
    try:
        parts = urllib.parse.urlsplit(url)
        host = parts.hostname or ""
        port = parts.port
    except ValueError:
        return None
    if parts.scheme.lower() not in ("http", "https") or not host:
        return None
    netloc = host.lower()
    if parts.username is not None:
        auth = parts.username + (f":{parts.password}" if parts.password is not None else "")
        netloc = f"{auth}@{netloc}"
    if port is not None and port != {"http": 80, "https": 443}[parts.scheme.lower()]:
        netloc = f"{netloc}:{port}"
    return urllib.parse.urlunsplit(
        (parts.scheme.lower(), netloc, parts.path or "/", parts.query, parts.fragment)
    )


def _state_name(cursor: _Cursor, what: str) -> str:
    """A quoted state name."""
    if cursor.peek() not in _CLOSE:
        raise _LineError(f"{what} needs a quoted state name")
    name = cursor.quoted(what).strip()
    if not name:
        raise _LineError(f"{what} is empty")
    return name


def _keys(cursor: _Cursor) -> Line:
    keys = []
    while not cursor.done:
        chord = cursor.word()
        if chord.endswith("+") and not chord.endswith("++"):
            raise _LineError(f'"{chord}" is not a key')
        keys.append(chord)
    if not keys:
        raise _LineError("k needs keys")
    return {"op": "k", "keys": keys}


def _go(cursor: _Cursor) -> Line:
    raw = cursor.word()
    if raw.lower() == GO_BACK:
        return {"op": "go", "url": GO_BACK}
    if not raw:
        raise _LineError("go needs a url")
    url = _web_url(raw)
    if url is None:
        raise _LineError(f"go needs an http or https url, not {_quote(raw)}")
    return {"op": "go", "url": url}


def _scroll(cursor: _Cursor) -> Line:
    direction = cursor.word().lower()
    if direction not in ("up", "down"):
        raise _LineError("s needs up or down")
    return {"op": "s", "dir": direction}


def _off(cursor: _Cursor) -> Line:
    if cursor.peek() in _CLOSE:
        return {"op": "off", "state": _state_name(cursor, "off")}
    word = cursor.word()
    if not _ID.fullmatch(word):
        raise _LineError(f'"{word}" is not a quoted state or a module id' if word else "off needs a state")
    return {"op": "off", "id": word}


def _look(cursor: _Cursor) -> Line:
    """``look "q"`` (yes/no), ``look "q" a|b|c`` (one of), ``look "q" low<mid<high`` (a point on the scale)."""
    if cursor.peek() not in _CLOSE:
        return {"op": "look", "kind": "noul", "question": _text(cursor, "the question")}
    question = cursor.quoted("the question")
    if not question:
        raise _LineError("the question is empty")
    rest = cursor.src[cursor.i :].strip()
    cursor.i = len(cursor.src)
    if not rest:
        return {"op": "look", "kind": "noul", "question": question}
    choice = "|" in rest
    if choice and "<" in rest:
        raise _LineError("options are a|b|c or low<mid<high, not both")
    options = [option.strip() for option in rest.split("|" if choice else "<")]
    if len(options) < 2 or not all(options):
        raise _LineError(f'"{rest}" is not options: a|b|c or low<mid<high')
    return {"op": "look", "kind": "choice" if choice else "score", "question": question, "options": options}


#: Each op's reader, the op word read.
_PARSERS: dict[str, Callable[[_Cursor], Line]] = {
    "c": lambda cursor: {"op": "c", "target": _target(cursor)},
    # `f 5 ""` clears the field.
    "f": lambda cursor: {"op": "f", "target": _target(cursor), "text": _text(cursor, "the field's text")},
    "t": lambda cursor: {"op": "t", "text": _text(cursor, "the text")},
    "k": _keys,
    "go": _go,
    "s": _scroll,
    "drag": lambda cursor: {"op": "drag", "from": _target(cursor), "to": _target(cursor)},
    "w": lambda _cursor: {"op": "w"},
    "done": lambda _cursor: {"op": "done"},
    "confirm": lambda cursor: {"op": "confirm", "question": _text(cursor, "the question")},
    "look": _look,
    "dx": lambda cursor: {"op": "dx", "instruction": _text(cursor, "the instruction")},
    "say": lambda cursor: {"op": "say", "text": _text(cursor, "the text")},
    "esc": lambda cursor: {"op": "esc", "reason": _text(cursor, "the reason")},
    "at": lambda cursor: {"op": "at", "state": _state_name(cursor, "at")},
    "in": lambda cursor: _transition(cursor),
    "off": _off,
}


def _parse(cursor: _Cursor) -> Line:
    op = cursor.word()
    parser = _PARSERS.get(op)
    if parser is not None:
        return parser(cursor)
    # `? <ask>`, the space optional: the rest of the line, unquoted when it is one quoted string.
    if not op.startswith("?"):
        raise _LineError(f'unknown action "{op}"' if op else "empty line")
    question = _ask_text(cursor.src[cursor.src.index("?") + 1 :].strip())
    cursor.i = len(cursor.src)
    if not question:
        raise _LineError("the question is missing")
    return {"op": "ask", "question": question}


def _transition(cursor: _Cursor) -> Line:
    """``in <from> [when <guard>] : [<line>; <line>…] -> <to>``."""
    from_state, interrupt = _from_state(cursor)
    when = None
    if cursor.peek() != ":":
        word = cursor.word()
        if word != "when":
            raise _LineError(f'expected when or : after the from-state, not "{word}"')
        when = _guard(cursor)
    if cursor.peek() != ":":
        raise _LineError("expected : before the transition's lines")
    cursor.i += 1
    rest = cursor.src[cursor.i :]
    arrow = _last_arrow(rest)
    if arrow < 0:
        raise _LineError("in needs -> <to>")
    program = _split_program(rest[:arrow])
    for i, src in enumerate(program):
        _check_program_line(src, i)
    to_cursor = _Cursor(rest[arrow + 2 :])
    to = _to_state(to_cursor)
    if not to_cursor.done:
        raise _LineError(f'unexpected "{to_cursor.src[to_cursor.i :].strip()}" after the to-state')
    cursor.i = len(cursor.src)
    line: Line = {"op": "in", "from": from_state}
    if interrupt:
        line["interrupt"] = True
    if when is not None:
        line["when"] = when
    line["program"] = program
    line["to"] = to
    return line


def _from_state(cursor: _Cursor) -> tuple[str | None, bool]:
    if cursor.peek() in _CLOSE:
        return _state_name(cursor, "in"), False
    word = cursor.word()
    if word not in ("any", "any!"):
        raise _LineError(
            f'"{word}" is not a from-state: "<state>", any or any!' if word else "in needs a from-state"
        )
    return None, word == "any!"


def _check_program_line(src: str, i: int) -> None:
    line = parse_line(src)
    if isinstance(line, str):
        raise _LineError(f"line {i + 1}: {line}")
    if line["op"] not in _PROGRAM_OPS:
        raise _LineError(f"line {i + 1}: {line['op']} cannot run inside a transition")
    if "enter" in line:
        raise _LineError(f"line {i + 1}: -> belongs at the end of the transition")


def _to_state(cursor: _Cursor) -> dict[str, str] | str:
    if cursor.peek() in _CLOSE:
        return {"state": _state_name(cursor, "->")}
    word = cursor.word()
    if word in ("back", "done", "stopped"):
        return word
    raise _LineError(
        f'"{word}" is not a to-state: "<state>", back, done or stopped' if word else "-> needs a to-state"
    )


def _url_guard(cursor: _Cursor) -> dict[str, Any]:
    if cursor.peek() not in _CLOSE:
        raise _LineError("url needs a quoted text")
    text = cursor.quoted("the url text")
    if not text:
        raise _LineError("the url text is empty")
    return {"kind": "url", "text": text}


def _has_guard(cursor: _Cursor) -> dict[str, Any]:
    target = _role_name(cursor, cursor.word())
    when = {"kind": "has", **target}
    if cursor.peek() != "=":
        return when
    cursor.i += 1
    if cursor.peek() not in _CLOSE:
        raise _LineError("= needs a quoted value")
    when["value"] = cursor.quoted("the value")
    return when


def _after_guard(cursor: _Cursor) -> dict[str, Any]:
    m = _SECONDS.fullmatch(cursor.word())
    seconds = _number(m.group(1)) if m else 0
    if not seconds > 0:
        raise _LineError("after needs a time like 1.5s")
    return {"kind": "after", "seconds": seconds}


#: Each guard's reader, the guard word read.
_GUARDS: dict[str, Callable[[_Cursor], dict[str, Any]]] = {
    "url": _url_guard,
    "has": _has_guard,
    "said": lambda cursor: {"kind": "said", "question": _question(cursor)},
    "after": _after_guard,
}


def _guard(cursor: _Cursor) -> dict[str, Any]:
    if cursor.peek() in _CLOSE:
        return {"kind": "sense", "question": _question(cursor)}
    word = cursor.word()
    read = _GUARDS.get(word)
    if read is None:
        raise _LineError(
            f'"{word}" is not a guard: url, has, "<question>", said or after' if word else "when needs a guard"
        )
    return read(cursor)


def _question(cursor: _Cursor) -> str:
    if cursor.peek() not in _CLOSE:
        raise _LineError("the question needs quotes")
    q = cursor.quoted("the question").strip()
    if not q:
        raise _LineError("the question is empty")
    return q


def _unquoted(src: str) -> Iterator[int]:
    """The indexes of ``src``'s characters outside quotes (a quote's own characters excluded)."""
    close = ""
    i = 0
    while i < len(src):
        char = src[i]
        if not close:
            close = _CLOSE.get(char, "")
            if not close:
                yield i
        elif char == "\\" and close == '"':
            i += 1
        elif char == close:
            close = ""
        i += 1


def _last_arrow(src: str) -> int:
    """Where ``->`` last appears outside quotes, or -1."""
    found = -1
    for i in _unquoted(src):
        if src.startswith("->", i):
            found = i
    return found


def _split_program(src: str) -> list[str]:
    """A program's lines: split at "; " outside quotes, trimmed, blank ones dropped."""
    out = []
    start = 0
    for i in _unquoted(src):
        if src[i] != ";" or not (src[i + 1] if i + 1 < len(src) else " ").isspace():
            continue
        out.append(src[start:i])
        start = i + 1
    out.append(src[start:])
    return [line.strip() for line in out if line.strip()]


def _ask_text(rest: str) -> str:
    """An ask's text: the rest of the line, unquoted when it is exactly one quoted string."""
    cursor = _Cursor(rest)
    if cursor.peek() not in _CLOSE:
        return rest
    try:
        q = cursor.quoted("the question")
    except _LineError:
        return rest
    return q if cursor.done else rest


def _enter_suffix(src: str) -> tuple[str, str] | None:
    """An action line's trailing ``-> "<state>"``, split off: (the line before it, the state) or None."""
    arrow = _last_arrow(src)
    if arrow < 0:
        return None
    cursor = _Cursor(src[arrow + 2 :])
    if cursor.peek() not in _CLOSE:
        return None
    try:
        state = _state_name(cursor, "->")
    except _LineError:
        return None
    return (src[:arrow].strip(), state) if cursor.done else None


def parse_line(src: str) -> Line | str:
    """One line, or the reason it is not one (prose, a fence, a typo)."""
    trimmed = src.strip()
    op = trimmed.split(None, 1)[0] if trimmed else ""
    suffix = _enter_suffix(trimmed) if op in _ACTION_OPS else None
    cursor = _Cursor(suffix[0] if suffix else trimmed)
    try:
        line = _parse(cursor)
        if not cursor.done:
            raise _LineError(f'unexpected "{cursor.src[cursor.i :].strip()}" after the line')
    except _LineError as exc:
        return str(exc)
    if suffix:
        line["enter"] = suffix[1]
    return line


def is_pattern(name: str) -> bool:
    """Whether a role's name is a ``/regex/``."""
    return len(name) > 2 and name.startswith("/") and name.endswith("/")


def name_pattern(name: str) -> str | re.Pattern[str]:
    """A role's name as a matcher: a ``/regex/`` name becomes a compiled pattern."""
    return re.compile(name[1:-1]) if is_pattern(name) else name


def _target_text(at: dict[str, Any]) -> str:
    if "ref" in at:
        return str(at["ref"])
    if "x" in at:
        return f"{at['x']},{at['y']}"
    return f"{at['role']} {at['name'] if is_pattern(at['name']) else _quote(at['name'])}"


def _has_text(when: dict[str, Any]) -> str:
    value = "" if when.get("value") is None else f" = {_quote(when['value'])}"
    return f"has {_target_text(when)}{value}"


#: Each guard kind's text form.
_WHEN_TEXT: dict[str, Callable[[dict[str, Any]], str]] = {
    "url": lambda when: f"url {_quote(when['text'])}",
    "has": _has_text,
    "sense": lambda when: _quote(when["question"]),
    "said": lambda when: f"said {_quote(when['question'])}",
    "after": lambda when: f"after {when['seconds']}s",
}


def format_when(when: dict[str, Any]) -> str:
    """A guard in its text form."""
    return _WHEN_TEXT[when["kind"]](when)


def format_to(to: dict[str, str] | str) -> str:
    """A to-state in its text form."""
    return to if isinstance(to, str) else _quote(to["state"])


def _in_text(line: Line) -> str:
    frm = ("any!" if line.get("interrupt") else "any") if line["from"] is None else _quote(line["from"])
    when = f" when {format_when(line['when'])}" if line.get("when") else ""
    program = f" {'; '.join(line['program'])}" if line["program"] else ""
    return f"in {frm}{when} :{program} -> {format_to(line['to'])}"


def _look_text(line: Line) -> str:
    options = line.get("options")
    joined = f" {('<' if line['kind'] == 'score' else '|').join(options)}" if options else ""
    return f"look {_quote(line['question'])}{joined}"


def _ask_line_text(line: Line) -> str:
    # Bare, as the agent writes it, unless a bare text would read back different.
    q = line["question"]
    return f"? {_quote(q) if q[:1] in _CLOSE or q != q.strip() else q}"


#: Each op's text form, ``-> "<state>"`` aside.
_LINE_TEXT: dict[str, Callable[[Line], str]] = {
    "c": lambda line: f"c {_target_text(line['target'])}",
    "f": lambda line: f"f {_target_text(line['target'])} {_quote(line['text'])}",
    "t": lambda line: f"t {_quote(line['text'])}",
    "say": lambda line: f"say {_quote(line['text'])}",
    "k": lambda line: f"k {' '.join(line['keys'])}",
    "go": lambda line: f"go {line['url']}",
    "s": lambda line: f"s {line['dir']}",
    "drag": lambda line: f"drag {_target_text(line['from'])} {_target_text(line['to'])}",
    "w": lambda _line: "w",
    "done": lambda _line: "done",
    "confirm": lambda line: f"confirm {_quote(line['question'])}",
    "look": _look_text,
    "esc": lambda line: f"esc {_quote(line['reason'])}",
    "dx": lambda line: f"dx {_quote(line['instruction'])}",
    "at": lambda line: f"at {_quote(line['state'])}",
    "in": _in_text,
    "off": lambda line: f"off {_quote(line['state'])}" if "state" in line else f"off {line['id']}",
    "ask": _ask_line_text,
}


def format_line(line: Line) -> str:
    """A line in its text form. :func:`parse_line` reads it back to an equal line."""
    base = _LINE_TEXT[line["op"]](line)
    return f"{base} -> {_quote(line['enter'])}" if line.get("enter") is not None else base


def fill_slots(src: str, slots: dict[str, str]) -> str:
    """A program line with its ``$name`` slots filled. Inside quotes a value is
    escaped, so a slot holding a quote or a backslash still reads back as
    itself. A ``$name`` with no value stays as written."""
    out = []
    quoted = False
    i = 0
    while i < len(src):
        if quoted and src[i] == "\\":
            text, skip = src[i : i + 2], 1
        else:
            text, skip = _slot_at(src, i, slots, quoted)
        if src[i] == '"':
            quoted = not quoted
        out.append(text)
        i += skip + 1
    return "".join(out)


def _slot_at(src: str, i: int, slots: dict[str, str], quoted: bool) -> tuple[str, int]:
    """The text for ``src[i]``: a filled ``$name`` slot (and the name's length to skip), or the character itself."""
    m = _SLOT.match(src, i + 1) if src[i] == "$" else None
    if m is None or m.group(0) not in slots:
        return src[i], 0
    value = slots[m.group(0)]
    return (_quote(value)[1:-1] if quoted else value), len(m.group(0))


#: A line that takes quoted text: a newline inside its open quote is part of the text, not the line's end.
_TEXT_LINE = re.compile(r"\s*(f|t|say|confirm|look|dx|esc|in)\s")


def _line_end(text: str) -> int:
    """Where the first complete line of ``text`` ends (its newline), or -1 while it is still arriving."""
    first = text.find("\n")
    if first < 0 or not _TEXT_LINE.match(text[:first]):
        return first
    for i in _unquoted(text):
        if text[i] == "\n":
            return i
    return -1


class LineSplitter:
    """A streamed text cut into lines: a line is complete when its newline
    arrives, never before. A text line's quoted text may span newlines: its
    line ends at the first newline after the quote closes. :meth:`end` gives
    the unterminated last line once the stream ended."""

    def __init__(self) -> None:
        self._buf = ""

    def feed(self, delta: str) -> list[str]:
        """The lines ``delta`` completes, trimmed, blank ones dropped."""
        self._buf += delta
        out = []
        end = _line_end(self._buf)
        while end >= 0:
            line = self._buf[:end].strip()
            self._buf = self._buf[end + 1 :]
            if line:
                out.append(line)
            end = _line_end(self._buf)
        return out

    def end(self) -> list[str]:
        """The stream ended: its unterminated last line. A quote never closed keeps no lines hostage."""
        rest = self._buf.strip()
        self._buf = ""
        if not rest:
            return []
        if "\n" not in rest or not isinstance(parse_line(rest), str):
            return [rest]
        return [line.strip() for line in rest.split("\n") if line.strip()]
