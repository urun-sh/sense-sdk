# Compiled side questions (Cmpnd SideQuestions, artifact format v1)

A side-question artifact refines ONE core noul question's P(true) with a
logistic combination over extra registered noul questions ("side
questions"). It is a dev-ergonomics add-on: nothing on the wire changes —
side questions are ordinary registered questions, the server scores them as
its own branches over the shared prefix, and the SDK replaces the core
question's result with the combined probability client-side after each wave
is decoded. The format and behavior here are the v1 contract and are
authoritative for both SDKs.

## Artifact format v1

One JSON object, UTF-8:

```json
{
  "v": 1,
  "model": "sense-latest:bf16",
  "core": {
    "name": "speaker_finished",
    "kind": "noul",
    "instructions_sha256": "b6c9245ed611bb3595742d3b2a3f5cc2e6ea2a49d69a21a2a6f5f9b2d3c4a7b1"
  },
  "side": [
    { "name": "mentions_a_time",  "kind": "noul", "instructions": "Does the caller name a concrete time?", "weight": 0.83 },
    { "name": "starts_goodbye",   "kind": "noul", "instructions": "Does the caller start to say goodbye?", "weight": 0.61 }
  ],
  "bias": -0.40,
  "gate": { "mode": "band", "lo": 0.35, "hi": 0.65 },
  "score": { "n_train": 0, "n_heldout": 0, "baseline": 0.0, "combined": 0.0, "fit_at": "2026-12-02T00:00:00Z" }
}
```

| Field | Rule |
|---|---|
| `v` | Integer `1`, required. Any other value is an error. |
| `model` | Optional string, informational. When present and different from the session's configured model string: not applicable under `auto`, an error on an explicit path. Compared exactly (`sense-latest` does not match `sense-latest:bf16`). |
| `core` | Required object. `name` must equal the name of a question registered on the app/session; `kind` must be `"noul"` (`choice`/`score` is an error at load — v1 does not guess); `instructions_sha256` is the sha256 hex of the core question's **exact `instructions` string** (UTF-8, no normalization). Criteria are NOT part of the v1 fingerprint. |
| `side` | Required array, 1..16 entries, in wire order. Each entry: `name` (non-empty, unique; a human label only), `kind` (`"noul"`), `instructions` (non-empty), `weight` (finite number, 0 allowed). Side labels must not collide; the wire name is index-derived, never the label. |
| `bias` | Required, finite number. |
| `gate` | Required object. `mode` is `"always"` or `"band"`. Under `"band"`, `lo` and `hi` are required with `0 <= lo < hi <= 1`; under `"always"`, `lo`/`hi` may be present and are ignored. |
| `score` | Optional object, informational only; the loader never acts on it. |

### Worked example

The example above means: the app registered `speaker_finished` with
instructions `Has the speaker finished their thought?`, so

```
sha256("Has the speaker finished their thought?") = <the instructions_sha256 above>
```

On every wave the SDK also gets answers for two side questions registered as
`sq.speaker_finished.0` and `sq.speaker_finished.1`, and while
`P(finished)` sits inside `[0.35, 0.65]` it replaces the core result with

```
p = sigmoid(-0.40 + logit(p_core) + 0.83·logit(p_time) + 0.61·logit(p_bye))
```

where `logit(x) = ln(x/(1-x))` with inputs clamped away from 0/1 by
`1e-6` so the logit stays finite. The core weight is fixed at 1.0 in v1
(there is no artifact field for it).

## Loading, applicability, and modes

Both SDKs expose the flag on the facade and the session, plus one
environment variable that supplies the default when the argument is absent —
the same precedence as `URUN_API_KEY`/`SENSE_BASE_URL`:

| | Python | TypeScript |
|---|---|---|
| Flag | `Sense(side_questions=...)`, `Session(side_questions=...)` | `sideQuestions` on `SenseOptions`/`SessionOptions` |
| Values | `"off"` (default) \| `"auto"` \| a path | same |
| Env | `SENSE_SIDE_QUESTIONS` | `SENSE_SIDE_QUESTIONS` |

- **`"off"`** (default): nothing is loaded, nothing registered, the envelope
  is byte-identical to a session without the flag.
- **`"auto"`**: the SDK resolves
  `<cwd>/.sense/side-questions/<core-question-name>.json` at startup. A
  missing file or an inapplicable artifact (name/kind/instructions hash or
  model mismatch) registers nothing and behaves exactly as today — one
  stderr/log line at startup names the path searched, never per wave. A
  running session never fails because `auto` found nothing.
- **explicit path**: the artifact must load and apply; a missing file, a bad
  field, or an inapplicable artifact raises (`SideQuestionsError` in Python,
  `sideq.SideQuestionsError` in TypeScript).

Applicability = the core question's `name`, `kind`, and
`instructions_sha256` all match a registered question (and `model` matches
the session's configured model, when the artifact sets it). The SDK
resolves the flag once, at the first envelope build (Python) / first wire
install (TypeScript), when the registry is final; the whole artifact is
validated before anything registers — it never registers partially.

Errors are typed and name the offending field, e.g.
`side[3].weight must be a finite number`: invalid JSON or a non-object;
`v != 1`; a missing/invalid `core`; `core.kind != "noul"`; a
name/kind/instructions hash/model mismatch; `side` not an array, empty, or
longer than 16 entries; a bad side entry (bad name, non-noul kind, empty
instructions, non-finite weight, label collision, bad criteria); non-finite
`bias`/`weight`/`lo`/`hi`; `"band"` with missing or out-of-range `lo`/`hi`.

## What the SDK does when a program is active

- **Registration**: each side question is registered as
  `sq.<core>.<i>` (0-based index, exactly that spelling) carrying that
  entry's `instructions` and — for noul — its `{true, false}` criteria if
  the artifact supplies them (v1 artifacts do not, so criteria are
  omitted). All side questions go into the envelope BEFORE the core
  question, in index order; the core question's entry is unchanged.
- **Per wave**, after decoding: the gate decides. Mode `"always"` combines
  on every wave; mode `"band"` combines only while `p_core` is inside
  `[lo, hi]` — outside it the core answer passes through unchanged. When it
  combines, the core question's result is replaced: same kind and criteria
  as the core, `p` = combined, `top` = `combined >= 0.5`
  (`"true"`/`"false"`). Side question results stay in the wave as decoded;
  predicates may read them by their `sq.*` names.
- **Event**: one event per wave while a program is active — Python
  `session.on_event`, TypeScript `session.onEvent` — with `type`
  `"side_questions"` and payload `{applied: bool, n: int, p_core: float,
  p: float}`. `n` is the number of side probabilities combined on this wave
  (0 when `applied` is false, where `p` repeats `p_core`). The event is
  skipped when no program is active.

## v1 limits

- NOUL cores only: a `choice`/`score` core question refuses at load rather
  than guess at how to combine.
- The fingerprint covers the core question's `instructions` string only —
  changing its criteria does not invalidate an artifact.
- The core weight is fixed at 1.0; the artifact carries no core weight.
- `auto` attaches at most one program: the first registered noul question
  that has an artifact file. One core per artifact.
- The flag is resolved once per session at startup; questions registered
  after the first connection are not considered.
