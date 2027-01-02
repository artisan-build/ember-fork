import { EventEmitter } from "node:events";
import http from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import {
  dedupKeyOf,
  headersToPairs,
  isBodylessStatus,
  isValidWireCloseCode,
  pairsToHeaders,
  truncateCloseReason,
  writeHeaderPairsToResponse,
  type ControlEnvelope,
  type RelayInEnvelope,
  type RelayOutEnvelope,
} from "./protocol.ts";
import {
  InMemoryRelay,
  PUBLISH_STREAM_LUA,
  RedisRelay,
  compareStreamId,
  parsePubSubFrame,
  parseStreamEntry,
  resolveRedisUrl,
  type ConsumeInOptions,
  type EmberRelay,
} from "./redis-relay.ts";

/** An empty Redis whose clients are each refused their first command, as one out of quota refuses all. */
class RefusingRedis extends EventEmitter {
  static clients: RefusingRedis[] = [];
  #refused = false;

  constructor() {
    super();
    RefusingRedis.clients.push(this);
  }
  async #answer<T>(answer: T): Promise<T> {
    if (this.#refused) return answer;
    this.#refused = true;
    throw new Error("ERR max requests limit exceeded");
  }
  subscribe = () => this.#answer(1);
  xrevrange = () => this.#answer([]);
  xread = () => this.#answer(null);
  defineCommand(): void {}
  disconnect(): void {}
}

/** A Redis that holds one stream, `ember:in`, and some keys. */
class StreamingRedis extends EventEmitter {
  static clients: StreamingRedis[] = [];
  static keys = new Map<string, { value: string; until: number }>();
  static entries: [id: string, fields: string[]][] = [];
  static subscribe = vi.fn(async (_channel: string) => 1);
  static xread = vi.fn(async (after: string) => {
    const newer = StreamingRedis.entries.filter(([id]) => compareStreamId(id, after) > 0);
    return newer.length > 0 ? [["ember:in", newer]] : null;
  });

  static empty(): void {
    this.clients = [];
    this.keys.clear();
    this.entries = [];
    this.subscribe.mockClear();
  }

  readonly options: { autoResubscribe?: boolean };

  constructor(_url: string, options: { autoResubscribe?: boolean }) {
    super();
    this.options = options;
    StreamingRedis.clients.push(this);
  }
  subscribe = (channel: string) => StreamingRedis.subscribe(channel);
  get = async (key: string) => {
    const held = StreamingRedis.keys.get(key);
    return held !== undefined && held.until > Date.now() ? held.value : null;
  };
  set = async (key: string, value: string, _ex: "EX", seconds: number) =>
    void StreamingRedis.keys.set(key, { value, until: Date.now() + seconds * 1_000 });
  publishStream = async (...args: string[]) => {
    const seq = StreamingRedis.entries.length + 1;
    StreamingRedis.entries.push([`${Date.now()}-${seq}`, ["s", String(seq), "p", args[5]!]]);
  };
  xrevrange = async () => StreamingRedis.entries.slice(-1);
  xread = (...args: [...unknown[], after: string]) => StreamingRedis.xread(args.at(-1) as string);
  defineCommand(): void {}
  disconnect(): void {}
}

let redisClass: typeof RefusingRedis | typeof StreamingRedis = RefusingRedis;

/** Has every client make a connection, its first or, once it has one, another in its place. */
function connect(): void {
  for (const client of redisClass.clients) client.emit("ready");
}

vi.mock("ioredis", () => ({
  get Redis() {
    return redisClass;
  },
}));

describe("relay/protocol", () => {
  it("preserves multiple Set-Cookie headers across round-trip serialization", () => {
    const original = new Headers();
    original.set("Content-Type", "application/json");
    original.append("Set-Cookie", "__Host-session_token=abc; Path=/; HttpOnly; Secure");
    original.append("Set-Cookie", "__Host-other=xyz; Path=/; HttpOnly; Secure");

    const pairs = headersToPairs(original);
    const cookiePairs = pairs.filter(([k]) => k.toLowerCase() === "set-cookie");
    expect(cookiePairs).toHaveLength(2);

    const rebuilt = pairsToHeaders(pairs);
    expect(rebuilt.get("content-type")).toBe("application/json");
    expect(rebuilt.getSetCookie()).toEqual([
      "__Host-session_token=abc; Path=/; HttpOnly; Secure",
      "__Host-other=xyz; Path=/; HttpOnly; Secure",
    ]);
  });

  it("writes distinct Set-Cookie headers and strips hop-by-hop headers on ServerResponse", async () => {
    const server = http.createServer((_req, res) => {
      writeHeaderPairsToResponse(res, 200, "OK", [
        ["Content-Type", "text/plain"],
        ["Connection", "keep-alive"],
        ["Transfer-Encoding", "chunked"],
        ["Set-Cookie", "a=1; Path=/"],
        ["Set-Cookie", "b=2; Path=/"],
        ["X-Custom", "line1\r\nInjected: bad"],
      ]);
      res.end("hello");
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    try {
      const response = await fetch(`http://127.0.0.1:${port}/`);
      expect(response.status).toBe(200);
      expect(response.headers.getSetCookie()).toEqual(["a=1; Path=/", "b=2; Path=/"]);
      expect(response.headers.get("x-custom")).toBe("line1Injected: bad");
      expect(response.headers.get("injected")).toBeNull();
      expect(await response.text()).toBe("hello");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("validates RFC 6455 close codes and truncates multibyte UTF-8 close reasons safely", () => {
    expect(isValidWireCloseCode(1000)).toBe(true);
    expect(isValidWireCloseCode(1012)).toBe(true);
    expect(isValidWireCloseCode(4004)).toBe(true);
    expect(isValidWireCloseCode(1004)).toBe(false);
    expect(isValidWireCloseCode(1005)).toBe(false);
    expect(isValidWireCloseCode(1006)).toBe(false);
    expect(isValidWireCloseCode(1015)).toBe(false);
    expect(isValidWireCloseCode(999)).toBe(false);

    const emojiReason = "🔥".repeat(40); // 160 UTF-8 bytes
    const truncated = truncateCloseReason(emojiReason);
    expect(Buffer.byteLength(truncated, "utf8")).toBeLessThanOrEqual(123);
    expect(Buffer.byteLength(truncated, "utf8")).toBe(120); // 30 complete 4-byte emoji
    expect(isBodylessStatus(204)).toBe(true);
    expect(isBodylessStatus(304)).toBe(true);
    expect(isBodylessStatus(200)).toBe(false);
  });

  it("parses Redis Stream entries and Pub/Sub frames safely", () => {
    expect(parseStreamEntry<{ ok: boolean }>(["s", "42", "p", '{"ok":true}'])).toEqual({
      seq: 42,
      payload: { ok: true },
    });
    expect(parseStreamEntry(["s", "42", "p", "{bad"])).toBeNull();

    expect(parsePubSubFrame<{ ok: boolean }>("7\t170000-0\t{\"ok\":true}")).toEqual({
      seq: 7,
      id: "170000-0",
      payload: { ok: true },
    });
    expect(parsePubSubFrame("malformed")).toBeNull();
  });
});

describe("relay/InMemoryRelay", () => {
  it("enforces tail semantics on consumeIn and 0-0 replay semantics on consumeOut", async () => {
    const relay = new InMemoryRelay();
    const abort = new AbortController();

    // Publish before consumeIn starts — tail consumer must NOT replay old ember:in entries.
    await relay.publishIn({
      type: "http.req",
      reqId: "old-req",
      gatewayId: "gw-1",
      method: "GET",
      url: "https://example.test/old",
      headers: [],
      sentAt: Date.now(),
    });

    // Publish before consumeOut starts — gateway consumer MUST replay buffered replies.
    await relay.publishOut("gw-1", {
      type: "http.res",
      reqId: "early-reply",
      leaseGen: 1,
      status: 200,
      headers: [],
    });

    const receivedIn: RelayInEnvelope[] = [];
    const receivedOut: RelayOutEnvelope[] = [];
    const receivedControl: ControlEnvelope[] = [];

    const inReady = new Promise<void>((resolve) => {
      void relay.consumeIn(abort.signal, (msg) => {
        receivedIn.push(msg);
      }, { onReady: resolve });
    });
    const outReady = new Promise<void>((resolve) => {
      void relay.consumeOut("gw-1", abort.signal, (msg) => {
        receivedOut.push(msg);
      }, { onReady: resolve });
    });
    const controlReady = new Promise<void>((resolve) => {
      void relay.subscribeControl(abort.signal, (msg) => {
        receivedControl.push(msg);
      }, { onReady: resolve });
    });
    await Promise.all([inReady, outReady, controlReady]);

    // Simulate a Pub/Sub drop on seq 2, followed by delivery on seq 3 — gap must catch up both!
    relay.dropPubSubPredicate = (streamKey, seq) => streamKey === "ember:in" && seq === 2;
    await relay.publishIn({
      type: "http.req",
      reqId: "dropped-pubsub-req",
      gatewayId: "gw-1",
      method: "GET",
      url: "https://example.test/2",
      headers: [],
      sentAt: Date.now(),
    });
    await relay.publishIn({
      type: "http.req",
      reqId: "triggers-catchup-req",
      gatewayId: "gw-1",
      method: "GET",
      url: "https://example.test/3",
      headers: [],
      sentAt: Date.now(),
    });
    await relay.publishControl({
      type: "host.started",
      holder: "daemon-1",
      leaseGen: 2,
      deploymentId: "dpl-1",
      startedAt: Date.now(),
    });

    await new Promise((r) => setTimeout(r, 20));
    abort.abort();
    await relay.close();

    expect(receivedIn.map((m) => ("reqId" in m ? m.reqId : ""))).toEqual([
      "dropped-pubsub-req",
      "triggers-catchup-req",
    ]);
    expect(receivedOut.map((m) => ("reqId" in m ? m.reqId : ""))).toEqual(["early-reply"]);
    expect(receivedControl).toHaveLength(1);
    expect(receivedControl[0]?.leaseGen).toBe(2);
  });

  it("compares Redis stream IDs numerically so idle sequence-key expiries resync without dropping replies", () => {
    expect(compareStreamId("0-0", "1700000000000-0")).toBeLessThan(0);
    expect(compareStreamId("1700000000000-2", "1700000000000-10")).toBeLessThan(0);
    expect(compareStreamId("1700003600000-0", "1700000000000-99")).toBeGreaterThan(0);
    expect(compareStreamId("1700000000000-5", "1700000000000-5")).toBe(0);
  });

  it("guards PUBLISH_STREAM_LUA with an idempotent KEYS[4] dedup key and isolates sync control throws in InMemoryRelay", async () => {
    expect(dedupKeyOf("ember:in", "pub-1")).toBe("dedup:ember:in:pub-1");
    expect(PUBLISH_STREAM_LUA).toContain("redis.call('GET', KEYS[4])");
    expect(PUBLISH_STREAM_LUA).toContain("redis.call('SET', KEYS[4], id, 'EX', dedupTtl)");

    const relay = new InMemoryRelay();
    const abort = new AbortController();
    const seen: number[] = [];

    await new Promise<void>((resolve) => {
      void relay.subscribeControl(
        abort.signal,
        () => {
          throw new Error("synchronous listener boom");
        },
        { onReady: resolve },
      );
    });
    await new Promise<void>((resolve) => {
      void relay.subscribeControl(
        abort.signal,
        (msg) => {
          seen.push(msg.leaseGen);
        },
        { onReady: resolve },
      );
    });

    await relay.publishControl({
      type: "host.started",
      holder: "daemon-1",
      leaseGen: 7,
      deploymentId: "dpl-7",
      startedAt: Date.now(),
    });
    await new Promise((r) => setTimeout(r, 20));
    abort.abort();
    await relay.close();

    expect(seen).toEqual([7]);
  });

  it("resolves REDIS_URL with Upstash Marketplace KV_URL fallback", () => {
    expect(resolveRedisUrl({ REDIS_URL: "rediss://primary.upstash.io:6379" })).toBe(
      "rediss://primary.upstash.io:6379",
    );
    expect(resolveRedisUrl({ KV_URL: "  rediss://kv.upstash.io:6379  " })).toBe(
      "rediss://kv.upstash.io:6379",
    );
    expect(
      resolveRedisUrl({
        REDIS_URL: "rediss://primary.upstash.io:6379",
        KV_URL: "rediss://kv.upstash.io:6379",
      }),
    ).toBe("rediss://primary.upstash.io:6379");
    expect(resolveRedisUrl({ REDIS_URL: "   ", KV_URL: "rediss://fallback.upstash.io:6379" })).toBe(
      "rediss://fallback.upstash.io:6379",
    );
    expect(() => resolveRedisUrl({})).toThrow(/REDIS_URL \(or KV_URL\)/);
  });
});

const ask = (relay: EmberRelay, reqId: string, type = "http.req", sentAt = Date.now()) =>
  relay.publishIn({ type, reqId, gatewayId: "gw-1", sentAt } as RelayInEnvelope);

/** Sends more on something open, which doesn't say when it was sent. */
const sendOn = (relay: EmberRelay, reqId: string, type: string) =>
  relay.publishIn({ type, reqId, gatewayId: "gw-1" } as RelayInEnvelope);

/** Runs a Daemon until it hears `last`, and answers all that it heard. */
async function hearUntil(relay: EmberRelay, last: string, options?: ConsumeInOptions): Promise<string[]> {
  const listening = new AbortController();
  const heard: string[] = [];
  const hear = (msg: RelayInEnvelope) => {
    const { type, reqId } = msg as { type: string; reqId: string };
    heard.push(type === "http.req" ? reqId : `${type} ${reqId}`);
    if (heard.at(-1) === last) listening.abort();
  };
  const listened = relay.consumeIn(listening.signal, hear, options);
  connect();
  await listened;
  return heard;
}

describe("relay/RedisRelay when Redis refuses it", () => {
  const refusal = new Error("ERR max requests limit exceeded");
  let refusals: MockInstance<typeof console.error>;

  beforeEach(() => {
    redisClass = StreamingRedis;
    StreamingRedis.empty();
    refusals = vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    expect(refusals).toHaveBeenCalled();
    refusals.mockRestore();
  });

  it("keeps trying to listen", async () => {
    redisClass = RefusingRedis;
    const relay = new RedisRelay("redis://redis.test");
    const listening = new AbortController();
    const heard: string[] = [];
    const hear = (msg: RelayInEnvelope | ControlEnvelope) => void heard.push(msg.type);
    const ready = Promise.all([
      new Promise<void>((onReady) => void relay.consumeIn(listening.signal, hear, { onReady })),
      new Promise<void>((onReady) => void relay.subscribeControl(listening.signal, hear, { onReady })),
    ]);
    connect();
    await ready;

    for (const client of RefusingRedis.clients) {
      client.emit("message", "ps:ember:in", `1\t${Date.now()}-0\t{"type":"ws.heartbeat"}`);
      client.emit("message", "ember:control", '{"type":"host.started"}');
    }
    await vi.waitFor(() => expect(heard.sort()).toEqual(["host.started", "ws.heartbeat"]));
    listening.abort();
  });

  it("hears what's asked between one try at listening and the next", async () => {
    const relay = new RedisRelay("redis://redis.test");
    await ask(relay, "asked of nobody");
    StreamingRedis.subscribe.mockImplementationOnce(async () => {
      await ask(relay, "1");
      throw refusal;
    });
    expect(await hearUntil(relay, "1")).toEqual(["1"]);
  });

  it("reads again what it couldn't", async () => {
    const relay = new RedisRelay("redis://redis.test");
    StreamingRedis.xread.mockRejectedValueOnce(refusal);
    expect(await hearUntil(relay, "1", { onReady: () => void ask(relay, "1") })).toEqual(["1"]);
  });

  it("listens on each connection once it's ready, and catches up on what it missed before", async () => {
    const relay = new RedisRelay("redis://redis.test");
    const listening = new AbortController();
    const onReady = vi.fn();
    const heard: string[] = [];
    void relay.consumeIn(listening.signal, (msg) => void heard.push((msg as { reqId: string }).reqId), { onReady });
    void relay.subscribeControl(listening.signal, () => {}, { onReady });
    const { clients, subscribe } = StreamingRedis;
    expect(clients.every((client) => client.options.autoResubscribe === false)).toBe(true);
    await new Promise(setImmediate);
    expect(subscribe).not.toHaveBeenCalled();
    connect();
    await vi.waitFor(() => expect(onReady).toHaveBeenCalledTimes(2));

    await ask(relay, "1");
    connect();
    await vi.waitFor(() => expect(heard).toEqual(["1"]));

    await ask(relay, "2");
    subscribe.mockClear().mockRejectedValueOnce(refusal).mockRejectedValueOnce(refusal);
    connect();
    await vi.waitFor(() =>
      expect(subscribe.mock.calls.flat().sort()).toEqual(["ember:control", "ember:control", "ps:ember:in", "ps:ember:in"]),
    );
    await vi.waitFor(() => expect(heard).toEqual(["1", "2"]));
    expect(onReady).toHaveBeenCalledTimes(2);
    listening.abort();
  });
});

describe.each([
  ["RedisRelay", () => new RedisRelay("redis://redis.test")],
  ["InMemoryRelay", () => new InMemoryRelay()],
])("relay/%s between one Daemon and the next", (_name, createRelay) => {
  let relay: EmberRelay;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    redisClass = StreamingRedis;
    StreamingRedis.empty();
    relay = createRelay();
  });
  afterEach(() => void vi.useRealTimers());

  it("has a Daemon read on from where the one before it stopped, and only that one", async () => {
    await ask(relay, "asked of nobody");
    const askThree = () => ["1", "2", "3"].forEach((reqId) => void ask(relay, reqId));
    expect(await hearUntil(relay, "1", { leaseGen: 7, onReady: askThree })).toEqual(["1"]);
    expect(await hearUntil(relay, "2", { leaseGen: 8 })).toEqual(["2"]);
    expect(await hearUntil(relay, "4", { leaseGen: 10, onReady: () => void ask(relay, "4") })).toEqual(["4"]);
  });

  it("has a Daemon that starts long after the last one stopped hear only what's still waited for", async () => {
    await hearUntil(relay, "1", { leaseGen: 7, onReady: () => void ask(relay, "1") });
    await ask(relay, "given up on", "http.req.start");
    vi.setSystemTime(Date.now() + 3_600_000);
    await ask(relay, "2");
    vi.setSystemTime(Date.now() + 5_000);
    expect(await hearUntil(relay, "2", { leaseGen: 8 })).toEqual(["2"]);
  });

  it("has a Daemon pass over what reached Redis only after its gateway gave up on it", async () => {
    const askLate = () => {
      for (const type of ["http.req", "http.req.start", "http.req.end", "ws.open"]) {
        void ask(relay, "given up on", type, Date.now() - 30_000);
      }
      void ask(relay, "late", "http.req", Date.now() - 10_000);
      // The Daemon's own clock may be behind, too.
      vi.setSystemTime(Date.now() - 15_000);
    };
    expect(await hearUntil(relay, "late", { leaseGen: 7, onReady: askLate })).toEqual([
      "http.req.abort given up on",
      "late",
    ]);
  });

  it("has a Daemon that was cut off pass over only what was given up on meanwhile", async () => {
    const askWhileCutOff = () => {
      for (const type of ["http.req", "http.req.end", "ws.open"]) void ask(relay, "given up on", type);
      void ask(relay, "slow", "http.req.start");
      for (const type of ["http.req.chunk", "ws.frame", "ws.close"]) void sendOn(relay, "open", type);
      vi.setSystemTime(Date.now() + 30_000);
      void ask(relay, "2");
    };
    expect(await hearUntil(relay, "2", { leaseGen: 7, onReady: askWhileCutOff })).toEqual([
      "http.req.abort given up on",
      "http.req.start slow",
      "http.req.chunk open",
      "ws.frame open",
      "ws.close open",
      "2",
    ]);
  });

  it("has a Daemon hear all of an upload that's still coming, but nothing else as old", async () => {
    await hearUntil(relay, "1", { leaseGen: 7, onReady: () => void ask(relay, "1") });
    await ask(relay, "given up on");
    await ask(relay, "slow", "http.req.start");
    await ask(relay, "given up on", "http.req.start");
    await ask(relay, "given up on", "http.req.end");
    vi.setSystemTime(Date.now() + 30_000);
    await ask(relay, "slow", "http.req.end");
    expect(await hearUntil(relay, "http.req.end slow", { leaseGen: 8 })).toEqual([
      "http.req.start slow",
      "http.req.start given up on",
      "http.req.abort given up on",
      "http.req.end slow",
    ]);
  });
});
