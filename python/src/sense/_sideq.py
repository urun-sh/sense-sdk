"""Compiled side questions (Cmpnd SideQuestions artifact format v1): the
loader, the core-question fingerprint, the logistic combiner, and the gate.
The artifact format is specified in ``docs/side-questions.md``.

A side-question artifact refines ONE core noul question's P(true) with a
logistic combination over extra registered noul questions ("side
questions"). Nothing on the wire changes: side questions are ordinary
registered questions; the combination replaces the core question's result
client-side after each wave is decoded.
"""

from __future__ import annotations

import hashlib
import json
import math
from dataclasses import dataclass
from typing import Any

__all__ = ["SideQuestionsError", "SideQuestions", "SideEntry", "load", "loads"]

#: Inputs are clamped this far from 0/1 so the logit stays finite.
EPSILON = 1e-6
#: Side-entry count bounds (v1): 1..MAX_SIDES entries.
MAX_SIDES = 16
_GATES = ("always", "band")
_HEX = frozenset("0123456789abcdef")


class SideQuestionsError(ValueError):
    """A side-questions artifact is invalid or not applicable. The message
    names the offending field (e.g. ``side[3].weight must be a finite
    number``)."""


def _bad(field: str, detail: str) -> SideQuestionsError:
    return SideQuestionsError(f"{field} {detail}")


def _number(v: Any, field: str) -> float:
    if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v):
        raise _bad(field, "must be a finite number")
    return float(v)


def instructions_fingerprint(instructions: str) -> str:
    """The v1 fingerprint: sha256 hex of the core question's exact
    ``instructions`` string (UTF-8, no normalization). Criteria are NOT part
    of the v1 fingerprint."""
    return hashlib.sha256(instructions.encode("utf-8")).hexdigest()


@dataclass(frozen=True)
class SideEntry:
    """One artifact side question: a human label, its instructions, and its
    combination weight. The wire name is index-derived, not the label."""

    name: str
    instructions: str
    weight: float
    #: Optional ``{"true": desc, "false": desc}`` descriptions (v1 artifacts
    #: do not supply them; the wire registration then omits criteria).
    criteria: dict[str, str] | None


@dataclass(frozen=True)
class _Gate:
    mode: str
    lo: float | None
    hi: float | None

    def applies(self, p_core: float) -> bool:
        if self.mode != "band":
            return True
        return self.lo <= p_core <= self.hi


class SideQuestions:
    """One loaded artifact v1: the core question it refines, its side
    entries, the bias, and the gate. Applicability against a registered
    question and a session model lives in :meth:`mismatch`."""

    def __init__(  # noqa: PLR0913 - the artifact's own fields, one per arg
        self,
        *,
        core_name: str,
        core_instructions_sha256: str,
        model: str | None,
        sides: list[SideEntry],
        bias: float,
        gate: _Gate,
    ) -> None:
        self.core_name = core_name
        self.core_instructions_sha256 = core_instructions_sha256
        self.model = model
        self.sides = sides
        self.bias = bias
        self.gate = gate

    def wire_name(self, i: int) -> str:
        """The wire name of side question ``i`` (0-based, exactly that
        spelling)."""
        return f"sq.{self.core_name}.{i}"

    def mismatch(self, q: Any, model: str) -> str | None:
        """Why this artifact does not apply to registered question ``q`` on a
        session with ``model`` configured; ``None`` when it applies."""
        if q.name != self.core_name:
            return f"core.name {self.core_name!r} is not the registered question {q.name!r}"
        if q.kind.value != "noul":
            return f"core question {q.name!r} is {q.kind.value!r}, not noul"
        if instructions_fingerprint(q.instructions) != self.core_instructions_sha256:
            return f"core.instructions_sha256 mismatch for question {q.name!r}"
        if self.model is not None and self.model != model:
            return f"artifact model {self.model!r} does not match the session model {model!r}"
        return None

    def apply(self, p_core: float, p_sides: list[float]) -> tuple[bool, float]:
        """Gate, then combine: ``(False, p_core)`` when the gate skips, else
        ``(True, combined)``."""
        if not self.gate.applies(p_core):
            return False, p_core
        return True, self.combine(p_core, p_sides)

    def combine(self, p_core: float, p_sides: list[float]) -> float:
        """``sigmoid(bias + logit(p_core) + Σ wᵢ·logit(pᵢ))`` — the core
        weight is fixed at 1.0 in v1 (no artifact field for it). Inputs are
        clamped away from 0/1 (``EPSILON``) so every logit stays finite."""
        if len(p_sides) != len(self.sides):
            raise SideQuestionsError(
                f"combine needs {len(self.sides)} side probabilities, got {len(p_sides)}"
            )
        z = self.bias + _logit(p_core)
        for s, p in zip(self.sides, p_sides, strict=True):
            z += s.weight * _logit(p)
        return _sigmoid(z)


def load(path: str) -> SideQuestions:
    """Load one artifact from ``path``. A missing or unreadable file raises
    :class:`SideQuestionsError` naming the path; every field violation names
    the offending field."""
    try:
        with open(path, "rb") as f:
            data = f.read()
    except FileNotFoundError:
        raise SideQuestionsError(f"side questions artifact not found: {path}") from None
    except OSError as exc:
        raise SideQuestionsError(f"side questions artifact unreadable: {path}: {exc}") from None
    return loads(data)


def loads(data: bytes | str) -> SideQuestions:
    """Parse one artifact from ``data`` (see :meth:`load` for the error
    contract; field errors never name the file)."""
    try:
        doc = json.loads(data)
    except ValueError as exc:
        raise SideQuestionsError(f"artifact is not valid JSON: {exc}") from None
    return _from_object(doc)


def _from_object(doc: Any) -> SideQuestions:
    if not isinstance(doc, dict):
        raise _bad("artifact", "must be a JSON object")
    v = doc.get("v")
    if isinstance(v, bool) or v != 1:
        raise _bad("v", f"must be 1, got {v!r}")
    model = doc.get("model")
    if model is not None and not isinstance(model, str):
        raise _bad("model", "must be a string when present")
    core = doc.get("core")
    if not isinstance(core, dict):
        raise _bad("core", "must be an object")
    core_name = core.get("name")
    if not isinstance(core_name, str) or not core_name.strip():
        raise _bad("core.name", "must be a non-empty string")
    if core.get("kind") != "noul":
        raise _bad("core.kind", f'must be "noul" (v1 supports noul cores only), got {core.get("kind")!r}')
    fp = core.get("instructions_sha256")
    if not isinstance(fp, str) or len(fp) != 64 or any(c not in _HEX for c in fp):
        raise _bad("core.instructions_sha256", "must be a 64-character lowercase hex sha256")
    sides = _sides(doc.get("side"))
    bias = _number(doc.get("bias"), "bias")
    gate = _gate(doc.get("gate"))
    score = doc.get("score")
    if score is not None and not isinstance(score, dict):
        raise _bad("score", "must be an object when present (informational; the loader never acts on it)")
    return SideQuestions(
        core_name=core_name,
        core_instructions_sha256=fp,
        model=model,
        sides=sides,
        bias=bias,
        gate=gate,
    )


def _sides(raw: Any) -> list[SideEntry]:
    if not isinstance(raw, list):
        raise _bad("side", f"must be an array of 1..{MAX_SIDES} entries")
    if not 1 <= len(raw) <= MAX_SIDES:
        raise _bad("side", f"must have 1..{MAX_SIDES} entries, got {len(raw)}")
    out: list[SideEntry] = []
    seen: dict[str, int] = {}
    for i, entry in enumerate(raw):
        if not isinstance(entry, dict):
            raise _bad(f"side[{i}]", "must be an object")
        out.append(_side_entry(i, entry, seen))
    return out


def _side_entry(i: int, entry: dict[str, Any], seen: dict[str, int]) -> SideEntry:
    name = entry.get("name")
    if not isinstance(name, str) or not name.strip():
        raise _bad(f"side[{i}].name", "must be a non-empty string")
    if name in seen:
        raise _bad(f"side[{i}].name", f"collides with side[{seen[name]}].name {name!r}")
    if entry.get("kind") != "noul":
        raise _bad(f"side[{i}].kind", f'must be "noul", got {entry.get("kind")!r}')
    instructions = entry.get("instructions")
    if not isinstance(instructions, str) or not instructions.strip():
        raise _bad(f"side[{i}].instructions", "must be a non-empty string")
    weight = _number(entry.get("weight"), f"side[{i}].weight")
    criteria = entry.get("criteria")
    if criteria is not None:
        if (
            not isinstance(criteria, dict)
            or set(criteria) != {"true", "false"}
            or not all(isinstance(d, str) and d.strip() for d in criteria.values())
        ):
            raise _bad(
                f"side[{i}].criteria",
                'must be a {"true", "false"} description map with non-empty descriptions',
            )
        criteria = dict(criteria)
    seen[name] = i
    return SideEntry(name=name, instructions=instructions, weight=weight, criteria=criteria)


def _gate(raw: Any) -> _Gate:
    if not isinstance(raw, dict):
        raise _bad("gate", "must be an object")
    mode = raw.get("mode")
    if mode not in _GATES:
        raise _bad("gate.mode", f'must be "always" or "band", got {mode!r}')
    lo = raw.get("lo")
    hi = raw.get("hi")
    if lo is not None:
        lo = _number(lo, "gate.lo")
    if hi is not None:
        hi = _number(hi, "gate.hi")
    if mode == "band" and (lo is None or hi is None or not 0 <= lo < hi <= 1):
        raise _bad("gate", "band mode needs finite lo/hi with 0 <= lo < hi <= 1")
    return _Gate(mode, lo, hi)


def _logit(p: float) -> float:
    p = min(max(p, EPSILON), 1.0 - EPSILON)
    return math.log(p / (1.0 - p))


def _sigmoid(z: float) -> float:
    # Overflow-safe logistic: exp() of a huge magnitude underflows to 0
    # instead of raising OverflowError.
    if z >= 0:
        return 1.0 / (1.0 + math.exp(-z))
    e = math.exp(z)
    return e / (1.0 + e)
