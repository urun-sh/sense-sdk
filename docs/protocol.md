# Sense Wire Protocol

This reference describes the messages exchanged by `urun-sense` (Python) and `@urun-sh/sense` (TypeScript). Sense uses a subset of the OpenAI Realtime event format, with question registration in `instructions` and decision events carried in text deltas. It is not a claim of compatibility with every OpenAI Realtime feature.

The examples below describe the SDK's wire format. SDK-specific limitations are called out explicitly; server implementation details and future features are outside this reference. For executable examples of supported behavior, see the [shared conformance fixtures](../conformance/fixtures/) and the [Python](../conformance/python_runner.py) and [TypeScript](../conformance/typescript_runner.ts) runners.

## 1. Endpoint and transport

The default WebSocket endpoint is:

```text
wss://inference.urun.sh/v1/realtime?model=sense-latest:bf16
```

- `model` selects the model. Both SDKs default to `sense-latest:bf16`.
- Authenticate the WebSocket handshake with `Authorization: Bearer <key>`. Supply credentials through the SDK configuration or `URUN_API_KEY`; do not embed keys in source code or URLs.
- Configure a different service base with `base_url` in Python, `baseUrl` in TypeScript, or `SENSE_BASE_URL`. Both SDKs require `https://` or `wss://`, because the key is sent on every dial; plaintext `http://`/`ws://` is accepted only for loopback hosts (`localhost`, `127.0.0.0/8`, `::1`) unless you opt in with `allow_insecure=True` (Python) or `allowInsecure: true` (TypeScript). URLs with embedded credentials are refused.
- Both SDKs refuse to dial without an API key, and authenticated `POST /v1/realtime/calls` requests never follow redirects.
- WebSocket authentication failures occur before the connection upgrades. Retry behavior is described in §7.

Both SDKs support `auto`, `quic`, `webrtc`, and `ws` transport selection. In `auto` mode they try QUIC, then WebRTC, then WebSocket, skipping unavailable client stacks and falling back after a failed connection attempt. An explicitly selected transport does not fall back.

All transports carry the same JSON application events, including media:

| Transport | Connection setup | Event channel |
|---|---|---|
| WebSocket | Authenticated handshake at `/v1/realtime?model=…` | JSON WebSocket messages; Python uses `aiohttp`, Node/Bun uses `ws` |
| QUIC / WebTransport | Authenticated `POST /v1/realtime/calls?model=…&transport=quic`; a successful response supplies `callId`, `url`, `token`, and certificate hashes | WebTransport bidirectional streams: a MessagePack control stream and a newline-delimited JSON event stream |
| WebRTC | Authenticated SDP offer posted to `/v1/realtime/calls?model=…` | JSON messages on the `oai-events` data channel |

The QUIC control stream uses a four-byte little-endian body length followed by MessagePack. The client sends `hello` with `token` and `sessionId`, waits for `hello-ack`, and answers `ping` with `pong`. Control frames are limited to 256 KiB. Python verifies the peer certificate against the hashes returned by the authenticated setup request before sending application data; TypeScript passes the supplied hashes to WebTransport.

Both SDKs send the QUIC and WebRTC setup `POST /v1/realtime/calls` with `Prefer: respond-async`. When no seat is free, the service answers `202` with the WebSocket lane's `session.queued` status, plus a `ticket` and `expires_at` (the service's deadline, epoch ms). The SDK waits `Retry-After` (at most 5 s), then re-POSTs the same body with `ticket=<ticket>`. That keeps the dial's place in the queue: the ticket names a queue entry bound to the caller's credentials. The SDK repeats until the setup answer (`201`) or a terminal status (`504 queue_timeout` once the deadline passes). Each `202` restarts the transport's dial budget plus the wait, so the restarted budget covers both the wait and the re-POST: queued is progress, not a hang. It also reaches the application as a `session.queued` event (TypeScript `onEvent`, Python `on_event`) carrying `ticket`, `expires_at`, `retry_after_ms` (the SDK's wait before its next re-POST) and `transport`. The WebSocket lane's own `session.queued` frames reach the same handlers. A dial that times out, or whose session closes, is aborted, so the service removes it from the queue. A service without the `202` holds the setup POST until a seat frees, and the dial budget applies as before.

A QUIC setup answer may also carry `call_id`, the service's id for the call. When a client abandons a QUIC dial after that answer (the handshake fails or outlives the dial budget), both SDKs send `DELETE /v1/realtime/calls/<call_id>` before dialing the next transport, so that one client does not hold two seats. The request is bounded to 2 seconds and its failure is ignored. An answer without `call_id` has nothing to hang up.

Python's QUIC and WebRTC dependencies ship with the base install (`pip install urun-sense`); the auto transport order (quic → webrtc → ws) needs no extras. TypeScript detects WebTransport and RTCPeerConnection availability at runtime: Node dials QUIC through the `@fails-components/webtransport` ponyfill when the global is missing, which additionally needs its `@fails-components/webtransport-transport-http3-quiche` binding package (optional install — it carries a compile lifecycle script, so the SDK ships it as no dependency and degrades to WebSocket without it); Node WebRTC stays on WebSocket (no prebuilt W3C-shaped stack interops with the SFU). Its WebSocket implementation requires header authentication and does not support browser WebSocket fallback. These transport options do not imply that every runtime supports every SDK entry point.

## 2. Handshake and question registration

After connecting, the SDK sends `session.update`. `instructions` is a **JSON string**, not a nested object:

```json
{
  "type": "session.update",
  "session": {
    "model": "sense-latest:bf16",
    "modalities": ["text"],
    "instructions": "{\"questions\":{\"speech\":{\"type\":\"noul\",\"instructions\":\"Is someone speaking?\"}},\"hz\":12.5}"
  }
}
```

Decoded, the instructions envelope has this shape — each question is exactly Jev's (TypeSafe System One) shape, `type` + `instructions` + `criteria`, keyed by the question name:

```json
{
  "questions": {
    "speech": {"type": "noul", "instructions": "Is someone speaking?"},
    "intent": {
      "type": "choice",
      "instructions": "What does the person want?",
      "criteria": {
        "support": "Technical help",
        "sales": "Product information"
      }
    },
    "urgency": {
      "type": "score",
      "instructions": "How urgent is the request?",
      "criteria": ["routine, can wait", "time sensitive today", "blocking, act now"]
    }
  },
  "hz": 12.5
}
```

`hz` is the requested number of waves per second; the SDK default (and the maximum it accepts) is 12.5. The SDK resends the current question envelope in `response.create.response.instructions` when opening a turn. Changing a local question object does not update an already-running response.

Python's `session.set_questions(questions)` (call it from async code) and TypeScript's `Session.setQuestions()` replace the registry on a live session. A server that takes question changes into its running response keeps answering the old set until the new one answers; with any other server the SDK barges in and re-sends `session.update`, so the next turn uses the new schema (§2.1).

### Question kinds

| Kind | Registration | Result |
|---|---|---|
| `noul` | `type`, `instructions`, and optional `criteria` (`{"true": …, "false": …}` descriptions) | Boolean decision with P(true) |
| `choice` | `type`, `instructions`, and `criteria`, a name → description map | One option and its probability distribution |
| `score` | `type`, `instructions`, and `criteria`, an ordered array of 2–10 level descriptions (low end first) | Distribution over level indices and an expected ordinal value |
| `point` | `type` and `instructions`, what to point at | A place on the newest video frame (§6.6) |

Criteria carry a description for every entry, Jev-style:

- `choice` sends `criteria` as a name → description map, e.g. `{"returns": "Exchanges, wrong or damaged items", "billing": "Payment questions"}` — insertion order is the wire order. The option names are the decision labels.
- `score` sends `criteria` as the ordered array of level descriptions; the level indices correspond to the array order, and the argmax level's description is the decision label.
- `noul` may declare `criteria` as a `{"true": …, "false": …}` description map; without it the standard `true`/`false` representation applies.

Score criteria must be the ordered description array, not a prose string: the level indices must correspond to the registered levels.

Questions are unconditional within a wave. The SDK envelope does not send `when` or `depends_on`; SDK predicates and `when` handlers run client-side after decisions arrive.

A question may add `"modality": "video"`: the server answers it from the video stream alone, on a wave it runs for each new frame, instead of on the audio-cadence waves (§6.5).

A `text` question may add `"max_tokens"`, 1–48 (48 when not given): the longest answer the server may write. SDK option: `maxTokens` in TypeScript, `max_tokens` in Python.

### Session.update constraints

The SDK sends `model`, `modalities`, and `instructions`, and `params` when the session was opened with them. Do not assume arbitrary OpenAI session fields or application metadata are forwarded to the model.

`params` are the model's own session settings (`session.params`). The server validates them against the `realtime_session.params_schema` that the model advertises, and refuses a field that does not validate with an `error` event (`invalid_value`, `param` naming the path), keeping the params already in force. The Sense lane advertises one setting, `visual_frames` (an integer from 1 to 2, §6.5). Both SDKs take them as a session option: TypeScript `new Sense({ params: { visual_frames: 1 } })` or `new Session({ params })`, Python `Sense(params={"visual_frames": 1})` or `Session(params=...)`.

### 2.1 Question-set revisions

Every question set the SDK sends is a numbered **revision**. The client numbers them, and its numbering is authoritative: a fresh wire's first `session.update` starts a new revision, each later change takes the next number, and no number is used twice. A server whose running response takes a question change lists `"questions"` in `input_modalities` in its `session.created` / `session.updated` session object:

```json
{"type": "session.created", "session": {"input_modalities": ["audio", "image", "text", "questions"]}}
```

For such a server the instructions envelope in `response.create` carries the revision it starts (`"rev": 3` beside `questions`), and a change goes out as one session setting, with no `response.cancel`:

```json
{"type": "session.update", "session": {"params": {"questions": "{\"questions\":{\"q_more\":{\"type\":\"noul\",\"instructions\":\"Is there a More button?\"}},\"hz\":12.5,\"rev\":4}"}}}
```

`params.questions` is a string: the whole set in the instructions envelope's shape (§2), with its `rev`. The server answers the old set until the wave that answers the new one, so no wave is dropped, and it keeps the audio history and the state of every question whose registration did not change. It tags each decision record with the `rev` it answers. The running response keeps its cadence: `hz` in a change is not read. A revision no newer than the one being answered changes nothing.

A server that does not list `"questions"` gets the same change as a barge-in and a whole new `session.update`; so does an empty set, since no response runs without questions.

`set_questions`/`setQuestions` replaces the whole set. `add_questions`/`addQuestions`, `add_question`/`addQuestion`, and `remove_questions`/`removeQuestions` change part of it:

- Every add and remove made in one event-loop tick (TypeScript: one microtask) goes out as one revision.
- Re-adding a question with an identical registration sends nothing.
- For a server that does not list `"questions"`, a removal alone waits for the next add or 3 s, so it costs no re-latch of its own; otherwise the removal goes out at once.
- Each call returns a latch (Python: an `asyncio.Future`; TypeScript: a `Promise`) that settles with `{rev, ms}` at the first wave that answers the revision carrying the change; `ms` is the time from sending the revision to that wave. With no wire, the change goes out with the next dial's whole set.
- The server refuses a revision it cannot read with a record in the text stream, `{"event":"sense.questions","rev":4,"error":"…"}`. It keeps the previous revision: the SDK rolls its registry back to the newest revision that was not refused, and the refused revision's latches reject with a `question_invalid` protocol error. The session stays open.
- `session.answered` lists the questions the last delivered wave answered.

Waves keep decoding during a change: the SDK holds every revision it sent and has not yet seen answered. A wave decodes against the revision its `rev` tag names; untagged (or tagged with a revision the SDK never sent), it decodes against the newest pending revision whose question names equal the wave's answer IDs. Completeness (§6.2) holds per revision: a wave that answers no pending revision completely is a protocol error. Once a wave of a revision arrives, older revisions are discarded.

## 3. Turn lifecycle and cadence

For an audio-driven turn, the sequence is:

1. Send `input_audio_buffer.append` with buffered audio (§5.1).
2. Send `input_audio_buffer.commit` after at least one audio append.
3. Send `response.create` with the current instructions envelope and an output-token budget.
4. Continue sending audio appends while consuming decisions. Do not commit each audio chunk.
5. On a terminal response event, finish assembling the pending wave. The run loop can open another turn when inputs are available.

```json
{
  "type": "response.create",
  "response": {
    "instructions": "{\"questions\":{\"speech\":{\"type\":\"noul\",\"instructions\":\"Is someone speaking?\"}},\"hz\":12.5}",
    "max_output_tokens": 250000
  }
}
```

One `response.create` requests a continuing decision stream, not one wave. The server controls decision cadence; `hz` is a request, not a delivery-rate guarantee. Media inputs and wave consumption must both make progress.

Both SDKs recognize `response.completed`, `response.done`, and `response.failed` as turn endings. TypeScript also recognizes `response.cancelled`. `response.cancel` requests that the active response stop, for example during barge-in. The server settles a cancel only once the in-flight response unwinds, and refuses a `response.create` before then with `response_in_progress`. TypeScript therefore waits for the settlement (`response.cancelled`, or any other turn ending) before reopening a turn, for at most one second, and treats `response_cancel_not_active` as already settled. After a `response_in_progress` refusal, with or without a cancel pending, TypeScript holds the reopen until the next turn ending, for at most one second, then tries again; three refusals in a row with no wave drop the connection and redial. Python redials on the first `response_in_progress` instead (the `_LaneDead` path in `_session.py`): it keeps its turn open until a turn ending after a cancel, so a refusal means the lane is stuck.

Text-only and video-only turns do not need an audio commit. An empty audio commit can be rejected with `empty_buffer`; it is not a substitute for supplying the first audio chunk.

## 4. Decisions on the wire

Decision records are newline-delimited JSON carried in `response.output_text.delta` or `response.text.delta` events. A decision record looks like:

```json
{"event":"sense.decision","id":"speech","t_ms":1200,"choice":"true","probabilities":{"true":0.82,"false":0.18},"confidence":0.82}
```

- `id` identifies the registered question. Both SDKs also accept `question` as the identifier field.
- `t_ms` is the decision's media timestamp in milliseconds.
- `choice` is the selected label, normally the highest-probability option.
- `probabilities` maps labels to probabilities.
- `confidence` is the per-question confidence value; a null value is not a valid answer.

Per-kind representations:

- **Noul:** `choice` uses `"true"` or `"false"`, with corresponding probabilities. The SDK exposes a boolean `value` and `p = P(true)`, not confidence in whichever boolean was selected.
- **Choice:** `choice` is an option name; the probability map is keyed by option name.
- **Score:** the probability map uses string level indices such as `"0"`, `"1"`, and `"2"`. `score` can carry the expected ordinal. The SDK exposes the top level name, its probability, and the expected level index.
- **Text:** the decision line carries the answer in `text`, a non-empty string, and `text_rev`, a non-negative integer. The SDK exposes `text` as the value, with `text_rev` in Python and `textRev` in TypeScript.

The Python session buffers partial decision lines across text deltas. The current TypeScript session parses lines within each delta and requires each decision JSON record to be complete within that delta. Transport chunking of QUIC's outer JSON event stream is handled separately by both transports.

An answer with `choice: null`, `confidence: null`, or an otherwise incomplete result must not be interpreted as a negative decision. See §6.2.

## 5. Inputs

### 5.1 Audio

Send base64-encoded PCM16 audio at 24 kHz, mono:

```json
{"type":"input_audio_buffer.append","audio":"<base64-encoded PCM16>"}
```

The examples use 40 ms chunks. Keep supplying audio while reading waves. The SDK does not resample arbitrary input audio for you; prepare the required format before pushing it.

Open an audio turn only after buffering audio, then commit and create the response (§3). Both SDKs respond to `buffer_full` by committing pending audio and ignore `empty_buffer` as nonfatal.

`audio_input_transcript_unavailable` means an audio transcript is unavailable, not that the decision model cannot consume audio. Both SDKs treat it as nonfatal.

Named input sources share the session's audio stream; do not assume they provide isolated model contexts or automatic echo separation. See §8.1 for SDK differences.

### 5.2 Video

Send JPEG frames as base64 data URIs in a user message:

```json
{
  "type": "conversation.item.create",
  "item": {
    "type": "message",
    "role": "user",
    "content": [{"type": "input_image", "image_url": "data:image/jpeg;base64,<jpeg>"}]
  }
}
```

Both SDKs reject frames larger than 256,000 bytes at push time. Resize or re-encode oversized frames before pushing them; the SDK does not automatically resize them. The input API takes JPEG bytes, not remote image URLs.

### 5.3 Text

Text is sent using `conversation.item.create` with a user message containing an `input_text` part:

```json
{"type":"conversation.item.create","item":{"type":"message","role":"user","content":[{"type":"input_text","text":"The user needs technical support."}]}}
```

SDK text modes are client-side conventions:

- `append` maintains a rolling transcript.
- `replace` replaces the locally retained transcript.
- `event` supplies one-shot text without adding it to that retained transcript.

TypeScript sends the retained transcript and queued one-shot text when opening a turn. Python sends its retained transcript when connecting; attached text is sent immediately when the running turn supports typed input, or queued for the next turn otherwise. These modes do not guarantee deletion of conversation items already sent to the server. Text input can drive a turn without audio.

A server whose running turn reads typed text lists `"text"` in `input_modalities` in its `session.created` / `session.updated` session object. It takes a user `input_text` item sent mid-turn into the turn it is running, from its next waves on, and keeps the item for later turns, so the client needs no `response.cancel` and no new `response.create` to have it read. Both SDKs send such an item at once when the current connection lists `"text"`; otherwise attached text is queued for the next turn.

## 6. Waves

### 6.1 Definition

A **wave** is a complete answer set with exactly one answer for each registered question. `wave_id` / `waveId` identifies an assembled wave; `t_ms` / `tMs` is its media timestamp. SDK-assigned identifiers describe the local stream, not a persistent identifier across reconnects.

### 6.2 The completeness invariant

The protocol requires complete, non-null answers, never a default false/hold decision for missing data. Both SDKs reject, as protocol errors:

- a missing or null `confidence`, or one that is not a finite number;
- a probability map that is not an object, or a probability that is not a finite number in `[0, 1]` (numeric strings are tolerated);
- a noul answer without `P(true)`;
- a choice label that is not one of the registered options;
- a score answer missing any registered level, or carrying an out-of-range level index.

TypeScript can still infer a choice label from probabilities when `choice` is absent; the inferred label must be a registered option.

Standalone wave decoding rejects unknown question IDs with `ProtocolError`. Python session assembly constructs results only for registered questions, discarding additional unknown IDs before decoding; it does not enforce the standalone unknown-ID rejection rule.

When decoding does reject an assembled wave, session loops log and count it (`protocol_errors` in Python, `protocolErrors` in TypeScript) and drop the partial group rather than terminating solely because of that invalid wave. Application callbacks are isolated the same way: a `when` predicate that raises counts as false for that wave, and a raising wave handler is logged; neither ends the session.

### 6.3 Client-side wave assembly

The common assembly path collects consecutive decisions by question ID:

- Start an empty accumulator for the turn.
- A decision for an ID already in the accumulator, or tagged with another `rev`, ends the previous group: flush it and begin the next group with the new decision.
- A group tagged with a `rev` the SDK sent flushes as soon as it answers that revision's whole set, without waiting for the next group.
- A terminal response event flushes the remaining group.
- Deliver a flushed wave only if its answer set is complete and valid.

Both SDKs also accept an explicit boundary record, which may carry the revision its wave answers (§2.1):

```json
{"event":"sense.wave","wave_id":12,"seq":12,"t_ms":1200,"rev":4}
```

The boundary flushes the accumulator. Python also uses `wave_id` (or `seq` when `wave_id` is absent) to advance its next wave identifier; TypeScript keeps its own wave counter. A `rev` on the wave's decision records takes precedence over the boundary's. Do not assume that a transport close alone delivers a final buffered wave.

### 6.4 Resource limits

Both SDKs bound what a remote endpoint can make them buffer:

- Inbound WebSocket and WebRTC messages are capped at 4 MiB; a larger message ends that connection.
- A partial (newline-less) decision line is capped at 256 KiB. Python discards the oversized line and counts a protocol error; on the QUIC events stream, both SDKs end the connection and log it.
- Python queues received QUIC/WebRTC messages and ends the connection beyond 4096 unconsumed messages. TypeScript delivers them synchronously and holds no such queue.
- Wave history is capped at 512 waves. TypeScript also holds at most 512 undelivered waves for `run()`/`waves()`, dropping the oldest.
- Outbound media buffered client-side is bounded: Python keeps ~60 s of audio per source while disconnected and the last 256 text items; TypeScript keeps ~60 s per named audio source. The oldest entries are dropped first.
- A QUIC answer without certificate hashes is refused in both SDKs.

### 6.5 Video questions and visual waves

A server that splits by modality answers the questions registered with `"modality": "video"` on a **visual wave** for each new video frame (§5.2): a frame byte-identical to the previous one starts none. Its decision records carry `"wave": "visual"`. The other questions keep answering on the audio-cadence waves. Each wave then answers its own set: a visual wave every video question, an audio wave every other question; the completeness invariant (§6.2) holds per set.

```json
{"event":"sense.decision","id":"dialog","wave":"visual","t_ms":1200,"choice":"true","probabilities":{"true":0.82,"false":0.18},"confidence":0.82,"media_ref":"<sha1 of the frame>"}
```

`media_ref` is the newest frame the wave decided on: the SHA-1, in lowercase hex, of the JPEG bytes as sent. Both SDKs expose it as the result's `frame`, which is undefined (Python: `None`) when the server does not name one. Match it against the frames you sent to know which one an answer is about.

With `session.params.visual_frames` = N (§2), the visual waves see only the last N *changed* frames, as stills, with no video history, and they run on every wave at the session's cadence, so video questions keep answering while the screen is still. Without it, a visual wave runs once per new frame, over the server's default video history.

Both SDKs assemble visual records apart from audio records, and deliver a visual wave as soon as it answers every video question, since the next one may not come until the screen changes. A wave delivered this way carries only its own set: read a question only when the wave has it (`wave.has(...)` / `name in wave`). A `when` predicate that reads a question the wave lacks is not evaluated on that wave, so its edge state carries over to the next wave of the predicate's own set. A server that does not split answers every question, video ones included, on each audio-cadence wave; both SDKs decode those waves against the whole set.

### 6.6 Point questions and point waves

A `point` question asks where on the screen something is: `{"type": "point", "instructions": "Click the Save button"}`. The server answers every point question on a **point wave** (`"wave": "point"`) as soon as a changed video frame (§5.2) or a new target arrives, not on the audio cadence:

```json
{"event":"sense.decision","id":"where","wave":"point","type":"point","point":[0.25,0.5],"bbox":[0.2,0.4,0.3,0.6],"confidence":0.8,"visible":0.9,"instructions":"Click the Save button","media_ref":"<sha1 of the frame>"}
```

- `point` is `[x, y]` and `bbox` is `[left, top, right, bottom]`, as fractions of the frame from its top left. The model reads a 16:9 still, so on a frame of another shape a coordinate can fall just outside 0 to 1.
- `visible` is the probability that the target is on the screen, or `null` when the server does not score it.
- `instructions` is the target this answers. `media_ref` is the frame it answers: the SHA-1, in lowercase hex, of the JPEG bytes as sent. Match both before acting on a point, since an answer for the previous target or frame can still be on its way.

To point at something else, send a user `input_text` item (§5.3) that reads `[point] <instruction>`. It replaces the target of every point question until the next such line, it is answered at once on the newest frame (again, when the target is the same), and it never joins the text the other questions read. Both SDKs send it with `session.pointAt(...)` / `session.point_at(...)`, which returns false and sends nothing when the running turn does not read typed text. Send frames at 1280x720, the size the server points on.

Point waves assemble and are delivered like visual waves, each with only its own set. A result's `point` holds the answer: `x`, `y`, `bbox`, `visible`, `target` (`instructions`) and `frame` (`media_ref`); its `value` and `p` are the confidence.

## 7. Errors

| Signal | Meaning | Current SDK handling |
|---|---|---|
| WebSocket handshake `401` / `404` | Authentication or endpoint/model refusal | Connection fails without the transient-refusal retry path |
| WebSocket handshake `503` / `429` | Service unavailable or rate/capacity limit | Backoff and redial |
| WebSocket close code `1011` | Session failure | Attempt a fresh connection; do not assume session continuity |
| `session_gone` error event | Session no longer available | Both SDKs reconnect fresh; Python also re-sends its transcript (see below) |
| `buffer_full` | Uncommitted audio buffer is full | Send an audio commit |
| `empty_buffer` | Commit without buffered audio | Nonfatal |
| `audio_input_transcript_unavailable` | Audio transcript unavailable | Nonfatal |
| Oversized JPEG / `frame_too_large` | JPEG exceeds the 256,000-byte frame budget | Python push raises `ValueError`; TypeScript push raises `ProtocolError` with code `frame_too_large`. Resize before retrying |
| `sense.questions` record in the text stream | The server refused a question revision and kept the previous one | Both SDKs roll the registry back and reject that revision's latches with `question_invalid` (§2.1); the session continues |
| Other mid-turn `error` | Response failure | Log/count the error and allow the run loop to reopen a turn |

On any wire death while the session is open, both SDKs keep the registered questions, reset the conversation state, and reconnect fresh (`session_gone`/`1011` immediately; any other close code after a backoff). If the TypeScript reconnect fails terminally — dialing errors that are not transient refusals, or ten consecutive connections that each lived under 10 s (sustained churn) — its wave streams end with a `redial_failed` event rather than raising an unhandled rejection or spinning forever.

Both SDKs make the redial observable. `session.state` reads `connecting`, `live` (the current connection has delivered a wave), `reconnecting` (a connection ended and a fresh one is being dialed, or is up but has not answered yet; not a failure), `closed`, or `failed` (terminal). Each wire death that will be redialed emits a `lane_ended` event — `code` is the WebSocket close code as a string and `message` the close reason, when the wire reported them — and the first wave on the fresh connection emits `reconnected` with the outage length (`raw.downMs` in TypeScript, `raw["down_ms"]` in Python). A terminal end emits `redial_failed`. TypeScript delivers these through `session.onEvent(handler)`, Python through `session.on_event(handler)`; `session.stats.reconnects` counts them. A connection that stays open while the server stops answering emits none of these: the state stays `live`.

Retry policies differ. Python retries transient WebSocket/network failures with exponential backoff, incorporating numeric `Retry-After` values for `429`/`503` up to its delay cap; reconnects after a wire death redial immediately, without a young-connection budget. TypeScript retries WebSocket `429`/`503` refusals with exponential backoff; it does not consume `Retry-After`; deaths of wires younger than 10 s back off on a jittered ladder, capped at ten consecutive young deaths before the streams end. Python also re-sends its accumulated transcript to the new session on reconnect; TypeScript discards conversation text across reconnects. QUIC/WebRTC setup failures follow the transport fallback policy in §1.

## 8. Mapping to the SDK surface

| SDK operation | Wire behavior |
|---|---|
| Create `Sense` / `Session` | Configure endpoint, model, credentials, cadence, and transport; registration is sent when connected |
| `app.noul`, `app.choice`, `app.score` | Build Jev-shaped question entries (`type`/`instructions`/`criteria`) in the instructions envelope |
| `session.attach(...)` | The one canonical input path: pumps audio (`input_audio_buffer.append`), video (`conversation.item.create` with `input_image`), and text (`input_text`) from the attached sources |
| `session.run()` | Connect/register, drive turns, assemble decisions, and yield waves |
| `session.close()` | Send `urun.session.end` (the explicit end: the server releases the session's compute at once, not after its re-attach grace), then close the connection |
| `Wave` | Decoded complete answer set (§6) |
| Predicates and handlers | Client-side evaluation; they do not suppress server questions |
| `session.set_questions` / `add_questions` / `remove_questions` (TypeScript: `setQuestions` / `addQuestions` / `removeQuestions`) | One revision per change: `session.update` with only `session.params.questions` when the server lists `"questions"` in `input_modalities`, else a barge-in and a whole `session.update` (§2.1) |
| `Machine` and the `sense` CLI | Client-side: a machine owns its guards' questions through those changes, adding each when its transition is added and removing it when no transition needs it. The CLI runs plan lines through a machine; it adds no wire messages |

Python's `session.attach(audio=…, video=…, text=…)` pumps inputs concurrently with wave consumption. TypeScript's `session.attach(stream | sources)` streams a live browser MediaStream or programmatic sources the same way; `run()` dials on first read and is the wave loop in both. Audio pushed before the dial is buffered client-side and replayed onto the fresh wire before any turn opens. See the [README](../README.md).

Python `Context.cancel()` normally also requests `response.cancel`; `barge_in=False` cancels only the tracked task. TypeScript `Context.cancel(key)` matches: it barges in by default and takes `{ bargeIn: false }` to cancel only the tracked run.

### 8.1 Named sources and limitations

Python queues named audio sources and drains them round-robin. When an assembled wave has no distinct source label, the session attributes it to the last drained source. Python handlers and lookups can filter by source, but this client-side attribution is not proof of isolated server-side media processing.

TypeScript queues non-default audio sources and drains one queued chunk per default-source audio push. Its session assembler does not propagate a source label into delivered waves, and its handler APIs do not expose Python's source filters. An application must not rely on independent per-source wave streams across both SDKs.

### 8.2 Bare-question comparison rule (both SDKs)

Equality and inequality compare the top value: a score level name, a choice option, or a noul boolean. Ordering comparisons on score questions compare the expected ordinal (the probability-weighted, zero-based level index). Python expresses these with operators; TypeScript uses methods such as `eq`, `ne`, and `gte`.

The shared conformance cases `score_bare_gte` and `score_bare_eq_top` exercise this distinction.

### 8.3 Input-driven turns

The SDK does not generate silent audio or periodic text to keep model decisions flowing. Text can start a turn without audio, but applications should not depend on an idle session producing waves indefinitely. This is distinct from transport-level keepalive messages such as the QUIC control stream's `ping`/`pong`.
