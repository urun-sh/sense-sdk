/** Transport-layer tests: fallback order, explicit override, codecs, and
 * event-flow parity over a fake (non-WS) wire. All offline. */
import { describe, expect, jest, test } from "bun:test";
import { Session, Question, type SessionEvent, type Wave } from "../src/index.ts";
import {
  NdjsonSplitter,
  QuicWire,
  RtcWire,
  TransportDialError,
  TRANSPORT_DIAL_TIMEOUT_MS,
  MAX_INBOUND_MESSAGE_BYTES,
  connectWire,
  dialWs,
  hashToBytes,
  transportOrder,
} from "../src/transport.ts";
import type { CallQueued, Transport, Wire, WireOptions } from "../src/transport.ts";

function dec(qid: string, tMs: number, choice: string, probs: Record<string, number>, conf: number, audioTMs?: number): string {
  return JSON.stringify({
    event: "sense.decision",
    id: qid,
    t_ms: tMs,
    ...(audioTMs !== undefined ? { audio_t_ms: audioTMs } : {}),
    choice,
    probabilities: probs,
    confidence: conf,
  });
}

class FakeWire implements Wire {
  readonly kind: Transport;
  sent: unknown[] = [];
  private script: string[];
  private messageCb: ((raw: string) => void) | null = null;
  private closeCb: ((code?: number) => void) | null = null;

  constructor(kind: Transport, script: string[] = [], private closeAfter = false) {
    this.kind = kind;
    this.script = [...script];
  }

  sendJson(obj: unknown): void {
    this.sent.push(obj);
  }
  onMessage(cb: (raw: string) => void): void {
    this.messageCb = cb;
  }
  onClose(cb: (code?: number) => void): void {
    this.closeCb = cb;
  }
  /** Deliver one scripted message; resolves false when the wire "closes". */
  async pump(): Promise<boolean> {
    if (this.script.length === 0) {
      if (this.closeAfter) {
        this.closeCb?.();
        return false;
      }
      await new Promise(() => {}); // stay open, silent
    }
    const raw = this.script.shift();
    if (raw !== undefined) this.messageCb?.(raw);
    return true;
  }
  async close(): Promise<void> {
    this.closeCb?.();
  }
}

function scriptedWaveEvents(): string[] {
  return [
    JSON.stringify({ type: "session.created", session: {} }),
    JSON.stringify({
      type: "response.output_text.delta",
      delta:
        dec("finished", 0, "true", { true: 1.0, false: 0.0 }, 1.0) +
        "\n" +
        dec("intent", 0, "support", { support: 1.0, other: 0.0 }, 1.0) +
        "\n",
    }),
    JSON.stringify({ type: "response.completed" }),
  ];
}

const baseOpts: WireOptions = {
  transport: "auto",
  apiBaseUrl: "https://inference.urun.sh",
  apiKey: "sk-test",
  model: "sense-latest:bf16",
  wsUrl: "wss://inference.urun.sh/v1/realtime?model=sense-latest%3Abf16",
  dcid: "test-dcid",
};

// ---------------------------------------------------------------------------
// selection / fallback
// ---------------------------------------------------------------------------

type Ctors = { WebTransport?: unknown; RTCPeerConnection?: unknown; WebSocket?: unknown };

/** Set global constructors for the duration of `fn`, restoring exactly what
 * was there before (used / undefined) afterwards. */
async function withCtors<T>(ctors: Ctors, fn: () => Promise<T> | T): Promise<T> {
  const g = globalThis as unknown as Record<keyof Ctors, unknown>;
  const saved: Record<string, { used: boolean; value: unknown }> = {};
  for (const name of Object.keys(ctors) as Array<keyof Ctors>) {
    saved[name] = name in g ? { used: true, value: g[name] } : { used: false, value: undefined };
    if (ctors[name] === undefined) delete g[name];
    else g[name] = ctors[name];
  }
  try {
    return await fn();
  } finally {
    for (const name of Object.keys(ctors) as Array<keyof Ctors>) {
      const entry = saved[name];
      if (entry !== undefined && entry.used) g[name] = entry.value;
      else delete g[name];
    }
  }
}

describe("transportOrder", () => {
  test("explicit override dials exactly one", () => {
    expect(transportOrder("quic")).toEqual(["quic"]);
    expect(transportOrder("webrtc")).toEqual(["webrtc"]);
    expect(transportOrder("ws")).toEqual(["ws"]);
  });

  test("auto dials node ponyfills when globals are missing, always ends with ws", async () => {
    await withCtors({ WebTransport: undefined, RTCPeerConnection: undefined }, () => {
      // Under Node (this test runner included) neither global exists, but the
      // @fails-components/webtransport ponyfill is a regular dependency: the
      // quic rung is still offered (a failed ponyfill load falls back at dial
      // time). WebRTC stays browser-only (werift interop evidence in
      // transport.ts). A browser without natives would see only ["ws"] here.
      expect(transportOrder("auto")).toEqual(["quic", "ws"]);
    });
    await withCtors({ WebTransport: function FakeWT() {}, RTCPeerConnection: undefined }, () => {
      expect(transportOrder("auto")).toEqual(["quic", "ws"]);
      expect(QuicWire.available()).toBe(true);
    });
    await withCtors({ WebTransport: function FakeWT() {}, RTCPeerConnection: function FakeRTC() {} }, () => {
      expect(transportOrder("auto")).toEqual(["quic", "webrtc", "ws"]);
      expect(RtcWire.available()).toBe(true);
    });
  });
});

describe("connectWire", () => {
  // deterministic auto order: pretend both client stacks exist in this runtime
  const bothCtors: Ctors = { WebTransport: function FakeWT() {}, RTCPeerConnection: function FakeRTC() {} };

  test("auto falls back quic → webrtc → ws", async () => {
    await withCtors(bothCtors, async () => {
      const dialed: string[] = [];
      const dialers = {
        quic: async () => {
          dialed.push("quic");
          throw new TransportDialError("quic down");
        },
        webrtc: async () => {
          dialed.push("webrtc");
          throw new TransportDialError("rtc down");
        },
        ws: async () => {
          dialed.push("ws");
          return new FakeWire("ws");
        },
      };
      const wire = await connectWire({ ...baseOpts, transport: "auto" }, dialers);
      expect(wire.kind).toBe("ws");
      expect(dialed).toEqual(["quic", "webrtc", "ws"]);
    });
  });

  test("auto picks quic when it dials", async () => {
    await withCtors(bothCtors, async () => {
      const dialed: string[] = [];
      const dialers = {
        quic: async () => {
          dialed.push("quic");
          return new FakeWire("quic");
        },
        webrtc: async () => {
          dialed.push("webrtc");
          throw new TransportDialError("rtc down");
        },
        ws: async () => {
          dialed.push("ws");
          throw new TransportDialError("ws down");
        },
      };
      const wire = await connectWire({ ...baseOpts, transport: "auto" }, dialers);
      expect(wire.kind).toBe("quic");
      expect(dialed).toEqual(["quic"]);
    });
  });

  test("explicit transport does not fall back", async () => {
    const dialed: string[] = [];
    const dialers = {
      quic: async () => {
        dialed.push("quic");
        throw new TransportDialError("quic down");
      },
      ws: async () => {
        dialed.push("ws");
        throw new TransportDialError("ws down");
      },
    };
    const err = await connectWire({ ...baseOpts, transport: "quic" }, dialers).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(TransportDialError);
    expect(dialed).toEqual(["quic"]);
  });
});

// ---------------------------------------------------------------------------
// WebSocket dial shape (browser subprotocol auth vs Node header auth)
// ---------------------------------------------------------------------------

/** Run `fn` as a browser: no `process` global, `WebSocket` = `ctor`. */
async function asBrowser<T>(ctor: unknown, fn: () => Promise<T>): Promise<T> {
  const g = globalThis as typeof globalThis & Record<string, unknown>;
  const savedProcess = Object.getOwnPropertyDescriptor(g, "process");
  Object.defineProperty(g, "process", { value: undefined, configurable: true, writable: true });
  try {
    return await withCtors({ WebSocket: ctor }, fn);
  } finally {
    if (savedProcess) Object.defineProperty(g, "process", savedProcess);
  }
}

describe("dialWs", () => {
  test("browser dials with the client secret as a subprotocol and no options object", async () => {
    const made: Array<{ args: unknown[]; ws: FakeBrowserWs }> = [];
    class FakeBrowserWs {
      private listeners: Record<string, Array<(ev: unknown) => void>> = {};
      constructor(...args: unknown[]) {
        made.push({ args, ws: this });
      }
      addEventListener(type: string, cb: (ev: unknown) => void) {
        (this.listeners[type] ??= []).push(cb);
        if (type === "open") queueMicrotask(() => cb({})); // handshake succeeds once someone listens
      }
      emit(type: string, ev: unknown) {
        for (const cb of this.listeners[type] ?? []) cb(ev);
      }
      send() {}
      close() {
        this.emit("close", { code: 1000, reason: "" });
      }
    }
    const wire = await asBrowser(FakeBrowserWs, () => dialWs({ ...baseOpts, transport: "ws" }));
    expect(made.map((m) => m.args)).toEqual([[baseOpts.wsUrl, ["realtime", `openai-insecure-api-key.${baseOpts.apiKey}`]]]);
    // browser event surface: messages and close reach the wire
    const got: string[] = [];
    wire.onMessage((raw) => got.push(raw));
    made[0]?.ws.emit("message", { data: '{"type":"x"}' });
    expect(got).toEqual(['{"type":"x"}']);
    // no maxPayload in a browser: an oversized message closes the wire undelivered
    made[0]?.ws.emit("message", { data: "x".repeat(MAX_INBOUND_MESSAGE_BYTES + 1) });
    expect(got).toEqual(['{"type":"x"}']);
    await wire.close(); // already closed: settles instead of waiting for a second 'close'
  });

  test("browser refuses to dial without a client secret", async () => {
    let constructed = false;
    const ctor = function FakeBrowserWs() {
      constructed = true;
    };
    const err = await asBrowser(ctor, () => dialWs({ ...baseOpts, transport: "ws", apiKey: "  " })).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(TransportDialError);
    expect(err instanceof Error && err.message).toBe("browser WebSocket needs a client secret (no header auth)");
    expect(constructed).toBe(false);
  });

  test("Node dials with the ws package: Authorization header, no subprotocols", async () => {
    const seen: Array<{ auth: string | null; proto: string | null }> = [];
    const server = Bun.serve({
      port: 0,
      fetch(req, srv) {
        seen.push({ auth: req.headers.get("authorization"), proto: req.headers.get("sec-websocket-protocol") });
        return srv.upgrade(req) ? undefined : new Response("no", { status: 400 });
      },
      websocket: { message() {} },
    });
    try {
      const wire = await dialWs({ ...baseOpts, transport: "ws", wsUrl: `ws://127.0.0.1:${server.port}/v1/realtime` });
      expect(seen).toEqual([{ auth: `Bearer ${baseOpts.apiKey}`, proto: null }]);
      await wire.close();
    } finally {
      server.stop(true);
    }
  });
});

// ---------------------------------------------------------------------------
// codecs / helpers
// ---------------------------------------------------------------------------

describe("hashToBytes", () => {
  test("base64 (gateway format) and lowercase hex", () => {
    const raw = new Uint8Array(32);
    for (let i = 0; i < 32; i++) raw[i] = i;
    const b64 = Buffer.from(raw).toString("base64");
    expect(hashToBytes(b64)).toEqual(raw);
    const hex = Buffer.from(raw).toString("hex");
    expect(hashToBytes(hex)).toEqual(raw);
  });

  test("rejects garbage", () => {
    expect(() => hashToBytes("short")).toThrow(/neither base64 nor hex/);
  });
});

describe("NdjsonSplitter", () => {
  test("splits lines across chunk boundaries", () => {
    const s = new NdjsonSplitter();
    expect(s.push('{"a":1}\n{"b"')).toEqual(['{"a":1}']);
    expect(s.push(':2}\n\n')).toEqual(['{"b":2}']);
    expect(s.push("partial")).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// event-flow parity over a fake (non-WS) wire
// ---------------------------------------------------------------------------

describe("session over fake wire", () => {
  const questions = [
    new Question({ name: "finished", kind: "noul", instructions: "finished?" }),
    new Question({ name: "intent", kind: "choice", instructions: "What does the person want?", criteria: { support: "Help with a problem", other: "Anything else" } }),
  ];

  test("quic wire yields the same waves as ws", async () => {
    const wire = new FakeWire("quic", scriptedWaveEvents(), true);
    const s = new Session({
      apiKey: "sk-test",
      questions,
      transport: "quic",
      wireFactory: async () => wire,
    });
    const got: unknown[] = [];
    const consumer = (async () => {
      for await (const wave of s.run()) {
        got.push(wave);
        break;
      }
      await s.close();
    })();
    // pump the scripted events like the wire's reader task would; each await
    // yields the microtask queue, so the consumer's wave lands deterministically
    for (;;) {
      if (got.length > 0) break;
      if (!(await wire.pump())) break;
    }
    await consumer;
    expect(got.length).toBe(1);
    const w = got[0] as { result(id: string): { value: unknown } };
    expect(w.result("finished").value).toBe(true);
    expect(w.result("intent").value).toBe("support");
  });

  test("wave tMs is the decision's media timestamp (audio_t_ms wins)", async () => {
    // Older seats stamp per-wave COMPUTE time in t_ms; audio_t_ms is the
    // media position (protocol §6) and must win.
    const scripted = [
      JSON.stringify({ type: "session.created", session: {} }),
      JSON.stringify({
        type: "response.output_text.delta",
        delta:
          dec("finished", 54, "true", { true: 1.0, false: 0.0 }, 1.0, 500) +
          "\n" +
          dec("intent", 54, "support", { support: 1.0, other: 0.0 }, 1.0, 500) +
          "\n",
      }),
      JSON.stringify({ type: "response.completed" }),
    ];
    const wire = new FakeWire("ws", scripted, true);
    const s = new Session({
      apiKey: "sk-test",
      questions,
      transport: "ws",
      wireFactory: async () => wire,
    });
    const got: Wave[] = [];
    const consumer = (async () => {
      for await (const wave of s.run()) {
        got.push(wave);
        break;
      }
      await s.close();
    })();
    for (;;) {
      if (got.length > 0) break;
      if (!(await wire.pump())) break;
    }
    await consumer;
    expect(got.length).toBe(1);
    expect(got[0]!.tMs).toBe(500);
  });
});

// ---------------------------------------------------------------------------
// queued calls dial (Prefer: respond-async → 202 session.queued + ticket)
// ---------------------------------------------------------------------------

/** Script the calls POST answers; record every POST (url, headers, body). */
function fakeCalls(answers: Array<() => Response>) {
  const calls: Array<{ url: URL; headers: Headers; body: string | null }> = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: new URL(String(input)), headers: new Headers(init?.headers), body: typeof init?.body === "string" ? init.body : null });
    const next = answers.shift();
    if (next === undefined) throw new Error("unexpected calls POST");
    return next();
  }) as typeof fetch;
  return { calls, restore: () => { globalThis.fetch = real; } };
}

/** The hub's queued answer. Retry-After 0 keeps the re-POST loop off the clock. */
const queued202 = (ticket: string) => (): Response =>
  new Response(
    JSON.stringify({ type: "session.queued", position: null, depth: null, waited_ms: 5, eta_ms: null, ticket, expires_at: Date.now() + 60_000 }),
    { status: 202, headers: { "content-type": "application/json", "retry-after": "0", location: `/v1/realtime/calls?ticket=${ticket}` } },
  );

class FakeRtc {
  static last: FakeRtc | null = null;
  connectionState = "new";
  iceConnectionState = "new";
  localDescription: { sdp: string } | null = null;
  remote: string | null = null;
  dc = { readyState: "connecting", send() {}, close() {}, onmessage: null, onclose: null, onopen: null };
  onconnectionstatechange = null;
  constructor() {
    FakeRtc.last = this;
  }
  createDataChannel() {
    return this.dc;
  }
  addTransceiver() {}
  async createOffer() {
    return { type: "offer", sdp: "v=0 offer" };
  }
  async setLocalDescription(d: { sdp: string }) {
    this.localDescription = { sdp: d.sdp };
  }
  async setRemoteDescription(d: { sdp: string }) {
    this.remote = d.sdp;
    this.dc.readyState = "open";
  }
  closed = false;
  close() {
    this.closed = true;
  }
}

describe("queued calls dial", () => {
  test("webrtc: a 202 session.queued re-POSTs the same offer with its ticket until the 201 answer", async () => {
    await withCtors({ RTCPeerConnection: FakeRtc }, async () => {
      const answer = () => new Response("v=0 answer", { status: 201, headers: { "content-type": "application/sdp" } });
      const http = fakeCalls([queued202("t1.1"), queued202("t1.1"), answer]);
      const queued: CallQueued[] = [];
      try {
        await new RtcWire({ ...baseOpts, transport: "webrtc", onQueued: (q) => queued.push(q) }).connect();
        expect(http.calls.map((c) => c.headers.get("prefer"))).toEqual(["respond-async", "respond-async", "respond-async"]);
        expect(http.calls.map((c) => c.url.searchParams.get("ticket"))).toEqual([null, "t1.1", "t1.1"]);
        expect(http.calls.map((c) => c.body)).toEqual(["v=0 offer", "v=0 offer", "v=0 offer"]);
        expect(http.calls.every((c) => c.url.searchParams.get("dcid") === baseOpts.dcid)).toBe(true);
        expect(queued.map((q) => [q.type, q.ticket, q.retry_after_ms])).toEqual([["session.queued", "t1.1", 0], ["session.queued", "t1.1", 0]]);
        expect(FakeRtc.last?.remote).toBe("v=0 answer");
      } finally {
        http.restore();
      }
    });
  });

  test("quic: a 202 session.queued re-POSTs with its ticket and dials the admitted answer", async () => {
    const dialed: string[] = [];
    function FakeWT(url: string): never {
      dialed.push(url);
      throw new Error("wt-sentinel"); // past the POST: the admitted answer is being dialed
    }
    await withCtors({ WebTransport: FakeWT }, async () => {
      const answer = { callId: "c1", url: "https://edge.test/wt", token: "tok", certHashes: ["a".repeat(64)] };
      const http = fakeCalls([queued202("t2.1"), () => Response.json(answer, { status: 201 })]);
      const queued: CallQueued[] = [];
      try {
        const err = await new QuicWire({ ...baseOpts, transport: "quic", onQueued: (q) => queued.push(q) }).connect().then(
          () => null,
          (e: unknown) => e,
        );
        expect((err as Error).message).toBe("wt-sentinel");
        expect(dialed).toEqual([answer.url]);
        expect(http.calls.map((c) => c.url.searchParams.get("ticket"))).toEqual([null, "t2.1"]);
        expect(http.calls.map((c) => c.url.searchParams.get("transport"))).toEqual(["quic", "quic"]);
        expect(http.calls.map((c) => c.headers.get("prefer"))).toEqual(["respond-async", "respond-async"]);
        expect(queued.map((q) => q.ticket)).toEqual(["t2.1"]);
      } finally {
        http.restore();
      }
    });
  });

  test("session: a queued dial reaches onEvent as session.queued with its ticket; close() aborts the dial", async () => {
    let seen: WireOptions | undefined;
    const s = new Session({ apiKey: "sk-test", transport: "webrtc", wireFactory: (o) => { seen = o; return new Promise<Wire>(() => {}); } });
    const events: SessionEvent[] = [];
    s.onEvent((e) => events.push(e));
    void s.connect().catch(() => undefined);
    seen?.onQueued?.({ type: "session.queued", ticket: "t3.1", transport: "webrtc", expires_at: 1 });
    expect(events.map((e) => e.type)).toEqual(["session.queued"]);
    const raw = events[0]?.raw as CallQueued | undefined;
    expect(raw?.ticket).toBe("t3.1");
    expect(raw?.transport).toBe("webrtc");
    await s.close();
    expect(seen?.signal?.aborted).toBe(true);
  });
});

describe("queued dial budget", () => {
  test("connectWire: each 202 restarts the dial budget; a budget that expires aborts the dial", async () => {
    const saved = TRANSPORT_DIAL_TIMEOUT_MS.webrtc;
    TRANSPORT_DIAL_TIMEOUT_MS.webrtc = 40;
    jest.useFakeTimers();
    try {
      // Queued for 90 ms against a 40 ms budget: alive only because every 202 restarts it.
      let seen: WireOptions | undefined;
      const admitted = Promise.withResolvers<Wire>();
      const reported: CallQueued[] = [];
      const live = connectWire(
        { ...baseOpts, transport: "webrtc", onQueued: (q) => reported.push(q) },
        { webrtc: (o) => { seen = o; return admitted.promise; } },
      );
      for (let i = 0; i < 3; i++) {
        jest.advanceTimersByTime(30);
        seen?.onQueued?.({ type: "session.queued", ticket: "t" });
      }
      admitted.resolve(new FakeWire("webrtc"));
      expect((await live).kind).toBe("webrtc");
      expect(reported.map((q) => q.transport)).toEqual(["webrtc", "webrtc", "webrtc"]);

      // A dial that stops reporting progress expires — and its calls POST is aborted.
      let stalled: WireOptions | undefined;
      const dead = connectWire({ ...baseOpts, transport: "webrtc" }, { webrtc: (o) => { stalled = o; return new Promise<Wire>(() => {}); } }).then(
        () => null,
        (e: unknown) => e,
      );
      jest.advanceTimersByTime(41);
      expect(await dead).toBeInstanceOf(TransportDialError);
      expect(stalled?.signal?.aborted).toBe(true);
    } finally {
      jest.useRealTimers();
      TRANSPORT_DIAL_TIMEOUT_MS.webrtc = saved;
    }
  });

  test("connectWire: the Retry-After wait is not charged to the budget the re-POST needs", async () => {
    const saved = TRANSPORT_DIAL_TIMEOUT_MS.quic;
    TRANSPORT_DIAL_TIMEOUT_MS.quic = 40;
    jest.useFakeTimers();
    try {
      let seen: WireOptions | undefined;
      const admitted = Promise.withResolvers<Wire>();
      const live = connectWire({ ...baseOpts, transport: "quic" }, { quic: (o) => { seen = o; return admitted.promise; } });
      // A 202 asking for a 50 ms wait against a 40 ms budget: the re-POST leaves at
      // +50 ms and is answered at +80 ms, inside the budget only if the wait is not charged to it.
      seen?.onQueued?.({ type: "session.queued", ticket: "t", retry_after_ms: 50 });
      jest.advanceTimersByTime(80);
      admitted.resolve(new FakeWire("quic"));
      expect((await live).kind).toBe("quic");
    } finally {
      jest.useRealTimers();
      TRANSPORT_DIAL_TIMEOUT_MS.quic = saved;
    }
  });

  test("connectWire: a dialer that throws synchronously falls back like a rejected dial", async () => {
    await withCtors({ WebTransport: function FakeWT() {}, RTCPeerConnection: function FakeRTC() {} }, async () => {
      const wire = await connectWire({ ...baseOpts, transport: "auto" }, {
        quic: () => { throw new TransportDialError("sync throw"); },
        webrtc: () => Promise.reject(new TransportDialError("rtc down")),
        ws: async () => new FakeWire("ws"),
      });
      expect(wire.kind).toBe("ws");
    });
  });
});

describe("abandoned QUIC call", () => {
  const answer = { callId: "c1", url: "https://edge.test/wt", token: "tok", certHashes: ["a".repeat(64)] };

  /** Dial `auto` with a WebTransport that never gets through; report what left the client, in order. */
  async function failedQuic(callsAnswer: object, FakeWT: () => object): Promise<{ sent: string[]; auth: string | null }> {
    const sent: string[] = [];
    let auth: string | null = null;
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      sent.push(`${init?.method} ${url.pathname}`);
      if (init?.method !== "DELETE") return Response.json(callsAnswer, { status: 201 });
      auth = new Headers(init.headers).get("authorization");
      return new Response(null, { status: 200 });
    }) as typeof fetch;
    try {
      await withCtors({ WebTransport: FakeWT, RTCPeerConnection: FakeRtc }, () =>
        connectWire({ ...baseOpts, transport: "auto" }, {
          webrtc: async () => {
            sent.push("webrtc dial");
            return new FakeWire("webrtc");
          },
        }),
      );
    } finally {
      globalThis.fetch = real;
    }
    return { sent, auth };
  }

  // `new`ed like the real WebTransport, so plain functions, not arrows.
  function refused(): never {
    throw new Error("handshake refused");
  }

  test("a failed handshake hangs the call up before webrtc dials", async () => {
    const { sent, auth } = await failedQuic({ ...answer, call_id: "rtc_m1.abc" }, refused);
    expect(sent).toEqual(["POST /v1/realtime/calls", "DELETE /v1/realtime/calls/rtc_m1.abc", "webrtc dial"]);
    expect(auth).toBe(`Bearer ${baseOpts.apiKey}`);
  });

  test("a handshake that outlives the dial budget hangs the call up before webrtc dials", async () => {
    const saved = TRANSPORT_DIAL_TIMEOUT_MS.quic;
    TRANSPORT_DIAL_TIMEOUT_MS.quic = 40;
    try {
      const never = new Promise<never>(() => {});
      let waiting = false;
      function unanswered() {
        waiting = true;
        return { ready: never, closed: never, close() {} };
      }
      const { sent } = await failedQuic({ ...answer, call_id: "rtc_m1.abc" }, unanswered);
      expect(waiting).toBe(true);
      expect(sent).toEqual(["POST /v1/realtime/calls", "DELETE /v1/realtime/calls/rtc_m1.abc", "webrtc dial"]);
    } finally {
      TRANSPORT_DIAL_TIMEOUT_MS.quic = saved;
    }
  });

  test("an answer with no call_id has nothing to hang up", async () => {
    const { sent } = await failedQuic(answer, refused);
    expect(sent).toEqual(["POST /v1/realtime/calls", "webrtc dial"]);
  });
});

describe("webrtc call when the page leaves", () => {
  /** A live webrtc wire in a fake page: the calls it sent and the close callbacks it fired. */
  async function leaving(run: (page: { fire(type: string): void; wire: RtcWire; sent: () => string[]; redials: () => number }) => Promise<void>) {
    const g = globalThis as unknown as Record<"addEventListener" | "removeEventListener" | "fetch", unknown>;
    const saved = { addEventListener: g.addEventListener, removeEventListener: g.removeEventListener, fetch: g.fetch };
    const target = new EventTarget();
    g.addEventListener = target.addEventListener.bind(target);
    g.removeEventListener = target.removeEventListener.bind(target);
    const sent: string[] = [];
    g.fetch = async (input: string, init: RequestInit) => {
      sent.push(`${init.method} ${new URL(input).pathname}${init.keepalive ? " keepalive" : ""}`);
      return init.method === "POST"
        ? new Response("v=0 answer", { status: 201, headers: { location: "/v1/realtime/calls/rtc_m1.abc" } })
        : new Response(null);
    };
    try {
      await withCtors({ RTCPeerConnection: FakeRtc }, async () => {
        const wire = new RtcWire({ ...baseOpts, transport: "webrtc" });
        await wire.connect();
        let redials = 0;
        wire.onClose(() => redials++);
        await run({ fire: (type) => void target.dispatchEvent(new Event(type)), wire, sent: () => sent, redials: () => redials });
      });
    } finally {
      Object.assign(g, saved);
    }
  }

  test("pagehide closes the peer connection and hangs the call up; a hidden page keeps it", async () => {
    await leaving(async ({ fire, sent, redials }) => {
      const pc = FakeRtc.last!;
      fire("visibilitychange");
      expect(pc.closed).toBe(false);
      fire("pagehide");
      expect(pc.closed).toBe(true);
      expect(sent()).toEqual(["POST /v1/realtime/calls", "DELETE /v1/realtime/calls/rtc_m1.abc keepalive"]);
      // The session redials on close: a page that is leaving must not take a seat again.
      expect(redials()).toBe(0);
      // Restored from the back/forward cache, it learns its wire died.
      fire("pageshow");
      expect(redials()).toBe(1);
    });
  });

  test("a closed wire is not hung up when the page leaves", async () => {
    await leaving(async ({ fire, wire, sent }) => {
      await wire.close();
      fire("pagehide");
      expect(sent()).toEqual(["POST /v1/realtime/calls"]);
    });
  });
});
