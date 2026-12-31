import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createClient } from "@libsql/client";
import {
  WebSocketPair,
  NodeWebSocketRequestResponsePair,
  createNodeHost,
  type NodeDurableObjectState,
  type WorkerModule,
} from "@ember/node-host";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSdkBlobBackend, type VercelBlobBackend } from "../blob/file-store.ts";
import { EmberHttpGateway } from "../gateway/http-gateway.ts";
import { EmberWsGateway, LOCAL_PING_PAYLOAD, LOCAL_PONG_PAYLOAD } from "../gateway/ws-gateway.ts";
import { InMemoryRelay } from "../relay/redis-relay.ts";
import { RELAY_CHUNK_BYTES, type RelayInEnvelope, type RelayOutEnvelope } from "../relay/protocol.ts";
import { LeaseManager, acquireLease } from "../turso/lease.ts";
import { EmberVercelDaemon } from "./host.ts";
import {
  SESSION_SECRET_BLOB_KEY,
  VAPID_KEYS_BLOB_KEY,
  collectPassthroughEnvVars,
  resolveOrBootstrapSessionSecret,
  resolveOrBootstrapVapidKeys,
  startDaemonProcess,
  type StartDaemonProcessOptions,
} from "./runtime.ts";
import { WebSocket } from "ws";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    try {
      await fn();
    } catch {
      // Ignore secondary cleanup errors.
    }
  }
});

async function findFreePort(): Promise<number> {
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

/** Private Vercel Blob, kept in `store`, as far as the Daemon's own secrets go. `onPut` hears of each write first. */
function inMemoryBlobBackend(
  store: Map<string, Uint8Array>,
  onPut: (pathname: string) => void = () => {},
): VercelBlobBackend {
  const unused = async (): Promise<never> => {
    throw new Error("unused");
  };
  const urlOf = (pathname: string) =>
    `https://store_test.private.blob.vercel-storage.com/${pathname}`;
  const pathnameOf = (url: string) => new URL(url).pathname.replace(/^\/+/, "");
  return {
    connectOrigins: ["https://*.blob.vercel-storage.com"],
    async put(pathname, body, opts) {
      onPut(pathname);
      if (!opts.allowOverwrite && store.has(pathname)) {
        throw new Error("Vercel Blob: blob already exists (412 Precondition Failed)");
      }
      store.set(pathname, new Uint8Array(body));
      const contentType = opts.contentType ?? "application/octet-stream";
      return { url: urlOf(pathname), pathname, contentType };
    },
    async head(urlOrPathname) {
      const pathname = urlOrPathname.startsWith("https://")
        ? pathnameOf(urlOrPathname)
        : urlOrPathname;
      const bytes = store.get(pathname);
      if (!bytes) return null;
      return {
        url: urlOf(pathname),
        pathname,
        size: bytes.byteLength,
        contentType: "text/plain; charset=utf-8",
        uploadedAt: new Date(),
      };
    },
    async openStream(url) {
      const bytes = store.get(pathnameOf(url));
      if (!bytes) throw new Error("Not found");
      return new Blob([new Uint8Array(bytes)]).stream();
    },
    async del() {},
    async list() {
      return { blobs: [], hasMore: false };
    },
    createMultipartUpload: unused,
    uploadPart: unused,
    completeMultipartUpload: unused,
    presignPut: unused,
  };
}

/** What starts a Daemon whose Worker does nothing, with its database in `dir`. */
function idleDaemonOptions(dir: string): StartDaemonProcessOptions {
  class EmptyDo {}
  return {
    workerModule: {
      default: { fetch: () => new Response("ok") },
      ChatRoom: EmptyDo as unknown as WorkerModule["ChatRoom"],
      Workspace: EmptyDo as unknown as WorkerModule["Workspace"],
      SearchIndex: EmptyDo as unknown as WorkerModule["SearchIndex"],
      PasswordHasher: EmptyDo as unknown as WorkerModule["PasswordHasher"],
      Unfurler: EmptyDo as unknown as WorkerModule["Unfurler"],
      AppConnector: EmptyDo as unknown as WorkerModule["AppConnector"],
      OutsideAi: EmptyDo as unknown as WorkerModule["OutsideAi"],
    },
    migrations: [],
    searchMigrations: [],
    healthPort: 0,
    webDistDir: dir,
    attachSignalHandlers: false,
    createDbClient: (cfg) => createClient(cfg),
    createRelay: () => new InMemoryRelay(),
    env: {
      TURSO_DATABASE_URL: pathToFileURL(path.join(dir, "main.db")).href,
      REDIS_URL: "redis://localhost:6379",
      SESSION_SECRET: "session-secret-test",
    },
  };
}

describe("EmberVercelDaemon & runtime hardening", () => {
  it("preserves EMBER_MODELS_URL='' opt-out and refuses to start without Blob credentials", async () => {
    const vars = collectPassthroughEnvVars(
      {
        EMBER_MODELS_URL: "",
        RESEND_API_KEY: "",
        APP_VERSION: "1.2.3",
      },
      "secret-value",
    );
    expect(vars["EMBER_MODELS_URL"]).toBe("");
    expect(vars["RESEND_API_KEY"]).toBeUndefined();
    expect(vars["APP_VERSION"]).toBe("1.2.3");

    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "ember-vercel-no-blob-"));
    cleanups.push(() => rmSync(tmpDir, { recursive: true, force: true }));
    const dbUrl = pathToFileURL(path.join(tmpDir, "db.sqlite")).href;

    class EmptyDo {
      fetch(): Response {
        return new Response("ok");
      }
    }
    const stubWorker: WorkerModule = {
      default: { fetch: () => new Response("ok") },
      ChatRoom: EmptyDo as unknown as WorkerModule["ChatRoom"],
      Workspace: EmptyDo as unknown as WorkerModule["Workspace"],
      SearchIndex: EmptyDo as unknown as WorkerModule["SearchIndex"],
      PasswordHasher: EmptyDo as unknown as WorkerModule["PasswordHasher"],
      Unfurler: EmptyDo as unknown as WorkerModule["Unfurler"],
      AppConnector: EmptyDo as unknown as WorkerModule["AppConnector"],
      OutsideAi: EmptyDo as unknown as WorkerModule["OutsideAi"],
    };

    await expect(
      startDaemonProcess({
        workerModule: stubWorker,
        migrations: [],
        searchMigrations: [],
        healthPort: 0,
        webDistDir: tmpDir,
        attachSignalHandlers: false,
        createDbClient: (cfg) => createClient(cfg),
        createRelay: () => new InMemoryRelay(),
        env: {
          TURSO_DATABASE_URL: dbUrl,
          REDIS_URL: "redis://localhost:6379",
          SESSION_SECRET: "session-secret-test",
        },
      }),
    ).rejects.toThrow(/Missing required Blob credentials/i);
  });

  it("passes its health check while it waits for the lease, until starting takes too long", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "ember-vercel-starting-"));
    cleanups.push(() => rmSync(tmpDir, { recursive: true, force: true }));
    const dbUrl = pathToFileURL(path.join(tmpDir, "main.db")).href;
    const lastClient = createClient({ url: dbUrl });
    cleanups.push(() => lastClient.close());
    const lastDeployment = new LeaseManager({
      client: lastClient,
      holder: "last-deployment",
      ttlMs: 30_000,
      renewIntervalMs: 60_000,
    });
    await lastDeployment.start();

    class EmptyDo {}
    const healthPort = await findFreePort();
    const starting = startDaemonProcess({
      workerModule: {
        default: { fetch: () => new Response("ok") },
        ChatRoom: EmptyDo as unknown as WorkerModule["ChatRoom"],
        Workspace: EmptyDo as unknown as WorkerModule["Workspace"],
        SearchIndex: EmptyDo as unknown as WorkerModule["SearchIndex"],
        PasswordHasher: EmptyDo as unknown as WorkerModule["PasswordHasher"],
        Unfurler: EmptyDo as unknown as WorkerModule["Unfurler"],
        AppConnector: EmptyDo as unknown as WorkerModule["AppConnector"],
        OutsideAi: EmptyDo as unknown as WorkerModule["OutsideAi"],
      },
      migrations: [],
      searchMigrations: [],
      healthPort,
      startupLimitMs: 500,
      webDistDir: tmpDir,
      attachSignalHandlers: false,
      createDbClient: (cfg) => createClient(cfg),
      createRelay: () => new InMemoryRelay(),
      createBlobBackend: () => inMemoryBlobBackend(new Map()),
      env: {
        TURSO_DATABASE_URL: dbUrl,
        REDIS_URL: "redis://localhost:6379",
        SESSION_SECRET: "session-secret-test",
      },
    });
    const readHealth = async () => {
      const res = await fetch(`http://127.0.0.1:${healthPort}/health`);
      return { status: res.status, ok: ((await res.json()) as { ok: boolean }).ok };
    };

    expect(await readHealth()).toEqual({ status: 200, ok: false });
    await expect.poll(readHealth, { timeout: 5_000 }).toEqual({ status: 503, ok: false });

    await lastDeployment.shutdown();
    const daemon = await starting;
    expect(await readHealth()).toEqual({ status: 200, ok: true });
    await daemon.shutdown("test_done");
  });

  it("handles TRACE/TRACK 405 cleanly, aborts active SSE streams on shutdown, drains host waitUntil, and refreshes DO autoResponseTimestamp via ws.heartbeat", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "ember-vercel-daemon-hardening-"));
    cleanups.push(() => rmSync(tmpDir, { recursive: true, force: true }));
    const dbClient = createClient({ url: pathToFileURL(path.join(tmpDir, "lease.db")).href });
    cleanups.push(() => dbClient.close());

    const leaseManager = new LeaseManager({
      client: dbClient,
      holder: "daemon-hardening",
      ttlMs: 30_000,
      renewIntervalMs: 60_000,
    });
    await leaseManager.start();
    cleanups.push(() => leaseManager.shutdown());

    let doBgCompleted = false;
    let releaseDoBg!: () => void;
    const doBgGate = new Promise<void>((r) => {
      releaseDoBg = r;
    });
    let lastAutoResponseTs: number | null = null;
    let doReceivedMessages: string[] = [];

    class HardeningDo {
      readonly #ctx: NodeDurableObjectState;
      constructor(ctx: NodeDurableObjectState) {
        this.#ctx = ctx;
        this.#ctx.setWebSocketAutoResponse(
          new NodeWebSocketRequestResponsePair(LOCAL_PING_PAYLOAD, LOCAL_PONG_PAYLOAD),
        );
      }
      fetch(req: Request): Response {
        const url = new URL(req.url);
        if (url.pathname === "/api/rooms/r1/socket") {
          const pair = new WebSocketPair();
          this.#ctx.acceptWebSocket(pair[1]);
          return new Response(null, { status: 101, webSocket: pair[0] } as ResponseInit);
        }
        if (url.pathname === "/ts") {
          const sockets = this.#ctx.getWebSockets();
          const ts = sockets[0] ? this.#ctx.getWebSocketAutoResponseTimestamp(sockets[0]) : null;
          lastAutoResponseTs = ts ? ts.getTime() : null;
          return new Response(JSON.stringify({ ts: lastAutoResponseTs }));
        }
        if (url.pathname === "/bg") {
          this.#ctx.waitUntil(
            doBgGate.then(() => {
              doBgCompleted = true;
            }),
          );
          return new Response("scheduled");
        }
        return new Response("ok");
      }
      webSocketMessage(_ws: unknown, msg: string | ArrayBuffer): void {
        doReceivedMessages.push(String(msg));
      }
    }
    class EmptyDo {
      fetch(): Response {
        return new Response("ok");
      }
    }

    const workerModule: WorkerModule = {
      default: {
        async fetch(req, env) {
          const url = new URL(req.url);
          if (url.pathname === "/sse") {
            const stream = new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode("data: open\n\n"));
              },
            });
            return new Response(stream, {
              status: 200,
              headers: { "Content-Type": "text/event-stream" },
            });
          }
          if (url.pathname === "/api/rooms/r1/socket" || url.pathname === "/ts" || url.pathname === "/bg") {
            return await env.CHAT_ROOM.getByName("r1").fetch(req);
          }
          return new Response("hello");
        },
      },
      ChatRoom: HardeningDo as unknown as WorkerModule["ChatRoom"],
      Workspace: EmptyDo as unknown as WorkerModule["Workspace"],
      SearchIndex: EmptyDo as unknown as WorkerModule["SearchIndex"],
      PasswordHasher: EmptyDo as unknown as WorkerModule["PasswordHasher"],
      Unfurler: EmptyDo as unknown as WorkerModule["Unfurler"],
      AppConnector: EmptyDo as unknown as WorkerModule["AppConnector"],
      OutsideAi: EmptyDo as unknown as WorkerModule["OutsideAi"],
    };

    const host = await createNodeHost({ workerModule, autoMigrate: false });
    const relay = new InMemoryRelay();
    const publishedOut: RelayOutEnvelope[] = [];
    const origPublishOut = relay.publishOut.bind(relay);
    relay.publishOut = async (gwId, msg) => {
      publishedOut.push(msg);
      return await origPublishOut(gwId, msg);
    };
    cleanups.push(() => relay.close());

    const daemon = new EmberVercelDaemon({
      host,
      relay,
      leaseManager,
      deploymentId: "dpl-hardening",
      drainTimeoutMs: 1_000,
    });
    await daemon.start();

    const httpGw = new EmberHttpGateway({
      relay,
      requestTimeoutMs: 2_000,
      defaultProto: "http",
    });
    const wsGw = new EmberWsGateway({
      relay,
      heartbeatFlushMs: 50,
      cutoffMinMs: 60_000,
      cutoffMaxMs: 60_000,
      defaultProto: "http",
    });

    const server = http.createServer((req, res) => void httpGw.handleRequest(req, res));
    wsGw.attachToServer(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    cleanups.push(async () => {
      await httpGw.close();
      await wsGw.close();
      await new Promise<void>((r) => server.close(() => r()));
    });

    // 1. TRACE method returns clean 405 without leaking or timing out.
    const traceStatus = await new Promise<number>((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, method: "TRACE", path: "/" }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
      });
      req.on("error", reject);
      req.end();
    });
    expect(traceStatus).toBe(405);

    // 2. Local WS ping replies immediately AND batched ws.heartbeat updates DO's autoResponseTimestamp
    //    without publishing any outbound `ws.frame` pong over Redis!
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/rooms/r1/socket`);
    await new Promise<void>((resolve) => ws.once("open", resolve));
    const pongP = new Promise<string>((resolve) => ws.once("message", (d) => resolve(d.toString("utf8"))));
    ws.send(LOCAL_PING_PAYLOAD);
    expect(await pongP).toBe(LOCAL_PONG_PAYLOAD);

    // Wait for heartbeat flush interval (50ms) to deliver ws.heartbeat -> Daemon -> DO.
    await new Promise((r) => setTimeout(r, 110));
    const tsRes = await fetch(`http://127.0.0.1:${port}/ts`);
    const tsBody = (await tsRes.json()) as { ts: number | null };
    expect(tsBody.ts).not.toBeNull();
    expect(tsBody.ts!).toBeGreaterThan(0);
    // Zero synthetic pong frames were sent back over Redis!
    const outboundPongFrames = publishedOut.filter(
      (m) => m.type === "ws.frame" && m.data === LOCAL_PONG_PAYLOAD,
    );
    expect(outboundPongFrames).toHaveLength(0);
    expect(doReceivedMessages).toEqual([]);
    ws.close();

    // 3. Schedule DO waitUntil background work AND open an active SSE stream.
    expect((await fetch(`http://127.0.0.1:${port}/bg`)).status).toBe(200);

    let sseHeadersReceived!: () => void;
    const sseHeadersP = new Promise<void>((r) => {
      sseHeadersReceived = r;
    });
    const sseClosedP = new Promise<void>((resolve) => {
      const req = http.get(`http://127.0.0.1:${port}/sse`, (res) => {
        res.once("data", () => sseHeadersReceived());
        res.on("close", () => resolve());
        res.on("error", () => resolve());
      });
      req.on("error", () => resolve());
    });
    await sseHeadersP;

    // 4. Shutdown Daemon: active SSE stream receives terminal http.res.abort (closing gateway
    //    stream immediately) AND shutdown waits for the DO's waitUntil task before disposing!
    let shutdownResolved = false;
    const shutdownP = daemon.shutdown("test_restart").then((r) => {
      shutdownResolved = true;
      return r;
    });

    // SSE stream closes promptly during shutdown even while waitUntil is still draining.
    await sseClosedP;
    expect(publishedOut.some((m) => m.type === "http.res.abort")).toBe(true);

    // Shutdown MUST still be waiting for the DO's waitUntil task!
    await new Promise((r) => setTimeout(r, 40));
    expect(shutdownResolved).toBe(false);
    expect(doBgCompleted).toBe(false);

    releaseDoBg();
    await shutdownP;
    expect(doBgCompleted).toBe(true);
    expect(shutdownResolved).toBe(true);
  });

  it("never leaks unhandled rejections when relay.publishOut fails inside a tracked daemon task", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "ember-vercel-unhandled-"));
    cleanups.push(() => rmSync(tmpDir, { recursive: true, force: true }));
    const dbClient = createClient({ url: pathToFileURL(path.join(tmpDir, "lease.db")).href });
    cleanups.push(() => dbClient.close());
    const leaseManager = new LeaseManager({
      client: dbClient,
      holder: "daemon-unhandled",
      ttlMs: 30_000,
      renewIntervalMs: 60_000,
    });
    await leaseManager.start();
    cleanups.push(() => leaseManager.shutdown());

    class EmptyDo {
      fetch(): Response {
        return new Response("ok");
      }
    }
    const mod: WorkerModule = {
      default: { fetch: () => new Response("forbidden", { status: 403 }) },
      ChatRoom: EmptyDo as unknown as WorkerModule["ChatRoom"],
      Workspace: EmptyDo as unknown as WorkerModule["Workspace"],
      SearchIndex: EmptyDo as unknown as WorkerModule["SearchIndex"],
      PasswordHasher: EmptyDo as unknown as WorkerModule["PasswordHasher"],
      Unfurler: EmptyDo as unknown as WorkerModule["Unfurler"],
      AppConnector: EmptyDo as unknown as WorkerModule["AppConnector"],
      OutsideAi: EmptyDo as unknown as WorkerModule["OutsideAi"],
    };
    const host = await createNodeHost({ workerModule: mod, autoMigrate: false });
    const relay = new InMemoryRelay();
    relay.publishOut = async () => {
      throw new Error("simulated redis publishOut outage");
    };
    cleanups.push(() => relay.close());

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    cleanups.push(() => {
      process.off("unhandledRejection", onUnhandled);
    });

    const daemon = new EmberVercelDaemon({
      host,
      relay,
      leaseManager,
      deploymentId: "dpl-unhandled",
      drainTimeoutMs: 500,
    });
    await daemon.start();

    await relay.publishIn({
      type: "ws.open",
      socketId: "s-fail",
      gatewayId: "gw-fail",
      url: "https://example.test/api/socket",
      headers: [],
      sentAt: Date.now(),
    });
    await new Promise((r) => setTimeout(r, 40));
    await daemon.shutdown("done");
    expect(unhandled).toHaveLength(0);
  });

  it("supports VERCEL_OIDC_TOKEN_FILE with dynamic rotation, rolls back nodeHost on start failure, settles start() on abort, and cancels non-SSE readers on abort", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "ember-vercel-oidc-file-"));
    cleanups.push(() => rmSync(tmpDir, { recursive: true, force: true }));
    const oidcFile = path.join(tmpDir, "oidc.token");
    writeFileSync(oidcFile, "oidc-token-v1\n", "utf8");

    // 1. Dynamic getOidcToken picks up rotated file contents across requests.
    const seenAuth: string[] = [];
    const sdkBackend = createSdkBlobBackend({
      storeId: "store_test_123",
      getOidcToken: () => readFileSync(oidcFile, "utf8").trim(),
      fetchImpl: (async (_url, init) => {
        const headers = new Headers(init?.headers);
        seenAuth.push(headers.get("authorization") ?? "");
        return new Response("ok");
      }) as typeof fetch,
    });
    await (await sdkBackend.openStream("https://store.private.blob.vercel-storage.com/files/a")).cancel();
    writeFileSync(oidcFile, "oidc-token-v2\n", "utf8");
    await (await sdkBackend.openStream("https://store.private.blob.vercel-storage.com/files/a")).cancel();
    expect(seenAuth).toEqual(["Bearer oidc-token-v1", "Bearer oidc-token-v2"]);

    // 2. startDaemonProcess accepts BLOB_STORE_ID + VERCEL_OIDC_TOKEN_FILE (without BLOB_READ_WRITE_TOKEN)
    //    AND cleanly rolls back nodeHost/daemon if daemon.start() fails (consumeIn rejects).
    class EmptyDo {
      fetch(): Response {
        return new Response("ok");
      }
    }
    const minimalModule: WorkerModule = {
      default: { fetch: () => new Response("ok") },
      ChatRoom: EmptyDo as unknown as WorkerModule["ChatRoom"],
      Workspace: EmptyDo as unknown as WorkerModule["Workspace"],
      SearchIndex: EmptyDo as unknown as WorkerModule["SearchIndex"],
      PasswordHasher: EmptyDo as unknown as WorkerModule["PasswordHasher"],
      Unfurler: EmptyDo as unknown as WorkerModule["Unfurler"],
      AppConnector: EmptyDo as unknown as WorkerModule["AppConnector"],
      OutsideAi: EmptyDo as unknown as WorkerModule["OutsideAi"],
    };

    const failingRelay = new InMemoryRelay();
    failingRelay.consumeIn = async () => {
      throw new Error("redis consumeIn rejected");
    };
    const dbUrl = pathToFileURL(path.join(tmpDir, "rollback.db")).href;
    await expect(
      startDaemonProcess({
        workerModule: minimalModule,
        migrations: [],
        searchMigrations: [],
        healthPort: 0,
        webDistDir: tmpDir,
        attachSignalHandlers: false,
        createDbClient: (cfg) => createClient(cfg),
        createRelay: () => failingRelay,
        env: {
          TURSO_DATABASE_URL: dbUrl,
          REDIS_URL: "redis://unused",
          SESSION_SECRET: "secret",
          VAPID_PRIVATE_KEY: "unused",
          BLOB_STORE_ID: "store_test_123",
          VERCEL_OIDC_TOKEN_FILE: oidcFile,
        },
      }),
    ).rejects.toThrow(/redis consumeIn rejected/);

    // Verify lease was released cleanly during rollback so a new LeaseManager can acquire immediately.
    const checkClient = createClient({ url: dbUrl });
    cleanups.push(() => checkClient.close());
    const nextLease = new LeaseManager({
      client: checkClient,
      holder: "daemon-after-rollback",
      ttlMs: 30_000,
      renewIntervalMs: 60_000,
    });
    const acquired = await nextLease.start();
    expect(acquired.holder).toBe("daemon-after-rollback");
    cleanups.push(() => nextLease.shutdown());

    // 3. EmberVercelDaemon.start() rejects promptly if shutdown() aborts before consumeIn calls onReady.
    const slowRelay = new InMemoryRelay();
    slowRelay.consumeIn = async (signal) => {
      await new Promise<void>((resolve) => {
        if (signal.aborted) return resolve();
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
    };
    let readerCancelled = false;
    const streamingMod: WorkerModule = {
      ...minimalModule,
      default: {
        fetch() {
          const stream = new ReadableStream<Uint8Array>({
            cancel() {
              readerCancelled = true;
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { "Content-Type": "application/octet-stream" },
          });
        },
      },
    };
    const host1 = await createNodeHost({ workerModule: streamingMod, autoMigrate: false });
    const daemonAbortingStart = new EmberVercelDaemon({
      host: host1,
      relay: slowRelay,
      leaseManager: nextLease,
      deploymentId: "dpl-abort-start",
      drainTimeoutMs: 500,
    });
    const startP = daemonAbortingStart.start();
    await new Promise((r) => setTimeout(r, 10));
    void daemonAbortingStart.shutdown("cancel_start");
    await expect(startP).rejects.toThrow(/stopped during startup/i);

    // 4. Non-SSE response stream reader cancels immediately when http.req.abort arrives.
    const lease2 = new LeaseManager({
      client: checkClient,
      holder: "daemon-cancel-reader",
      ttlMs: 30_000,
      renewIntervalMs: 60_000,
    });
    await lease2.start();
    cleanups.push(() => lease2.shutdown());
    const host2 = await createNodeHost({ workerModule: streamingMod, autoMigrate: false });
    const liveRelay = new InMemoryRelay();
    cleanups.push(() => liveRelay.close());
    const daemon2 = new EmberVercelDaemon({
      host: host2,
      relay: liveRelay,
      leaseManager: lease2,
      deploymentId: "dpl-cancel-reader",
      drainTimeoutMs: 500,
    });
    await daemon2.start();
    await liveRelay.publishIn({
      type: "http.req",
      reqId: "req-cancel-non-sse",
      gatewayId: "gw-cancel",
      method: "GET",
      url: "https://example.test/slow-binary",
      headers: [],
      sentAt: Date.now(),
    });
    await new Promise((r) => setTimeout(r, 25));
    await liveRelay.publishIn({
      type: "http.req.abort",
      reqId: "req-cancel-non-sse",
      gatewayId: "gw-cancel",
      reason: "client_closed",
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(readerCancelled).toBe(true);
    await daemon2.shutdown("done");
  });

  it("bounds outbound WS sendChain bytes on the Daemon and terminates overloaded bridges when Redis stalls", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "ember-vercel-ws-outbound-cap-"));
    cleanups.push(() => rmSync(tmpDir, { recursive: true, force: true }));
    const dbClient = createClient({ url: pathToFileURL(path.join(tmpDir, "lease.db")).href });
    cleanups.push(() => dbClient.close());
    const leaseManager = new LeaseManager({
      client: dbClient,
      holder: "daemon-outbound-cap",
      ttlMs: 30_000,
      renewIntervalMs: 60_000,
    });
    await leaseManager.start();
    cleanups.push(() => leaseManager.shutdown());

    let serverWsRef: WebSocket | null = null;
    let doSawClose = false;
    class FloodDo {
      readonly #ctx: NodeDurableObjectState;
      constructor(ctx: NodeDurableObjectState) {
        this.#ctx = ctx;
      }
      fetch(): Response {
        const pair = new WebSocketPair();
        this.#ctx.acceptWebSocket(pair[1]);
        serverWsRef = pair[1] as unknown as WebSocket;
        return new Response(null, { status: 101, webSocket: pair[0] } as ResponseInit);
      }
      webSocketClose(): void {
        doSawClose = true;
      }
    }
    const mod: WorkerModule = {
      default: {
        async fetch(req: Request, env) {
          return await env.CHAT_ROOM.getByName("flood").fetch(req);
        },
      },
      ChatRoom: FloodDo as unknown as WorkerModule["ChatRoom"],
      Workspace: FloodDo as unknown as WorkerModule["Workspace"],
      SearchIndex: FloodDo as unknown as WorkerModule["SearchIndex"],
      PasswordHasher: FloodDo as unknown as WorkerModule["PasswordHasher"],
      Unfurler: FloodDo as unknown as WorkerModule["Unfurler"],
      AppConnector: FloodDo as unknown as WorkerModule["AppConnector"],
      OutsideAi: FloodDo as unknown as WorkerModule["OutsideAi"],
    };

    const host = await createNodeHost({ workerModule: mod, autoMigrate: false });
    const relay = new InMemoryRelay();
    cleanups.push(() => relay.close());

    let releaseOut!: () => void;
    const outGate = new Promise<void>((r) => {
      releaseOut = r;
    });
    let blockFrames = false;
    const publishedFrames: RelayOutEnvelope[] = [];
    const origPublishOut = relay.publishOut.bind(relay);
    relay.publishOut = async (gatewayId, msg) => {
      if (msg.type === "ws.frame" && blockFrames) {
        await outGate;
      }
      publishedFrames.push(msg);
      return await origPublishOut(gatewayId, msg);
    };

    const daemon = new EmberVercelDaemon({
      host,
      relay,
      leaseManager,
      deploymentId: "dpl-outbound-cap",
      drainTimeoutMs: 500,
      maxWsOutboundBytes: 2_048,
    });
    await daemon.start();

    await relay.publishIn({
      type: "ws.open",
      socketId: "s-flood",
      gatewayId: "gw-flood",
      url: "https://example.test/api/rooms/r1/socket",
      headers: [],
      sentAt: Date.now(),
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(serverWsRef).not.toBeNull();
    expect(daemon.activeSocketCount).toBe(1);

    // 1. A single large opening-history frame (> maxWsOutboundBytes 2048) on an empty queue MUST send cleanly.
    serverWsRef!.send("w".repeat(3_500));
    await new Promise((r) => setTimeout(r, 25));
    expect(daemon.activeSocketCount).toBe(1);
    expect(
      publishedFrames.some(
        (m) => m.type === "ws.frame" && m.encoding === "utf8" && m.data.length === 3_500,
      ),
    ).toBe(true);
    publishedFrames.length = 0;

    // 2. Stall publishOut and flood 10 frames (each accounted >= 1024B against 2048B cap).
    blockFrames = true;
    for (let i = 0; i < 10; i += 1) {
      serverWsRef!.send(`msg-${i}`);
    }
    await new Promise((r) => setTimeout(r, 20));
    releaseOut();
    await new Promise((r) => setTimeout(r, 40));

    expect(daemon.activeSocketCount).toBe(0);
    expect(doSawClose).toBe(true);
    const closeMsg = publishedFrames.find(
      (m): m is Extract<RelayOutEnvelope, { type: "ws.close" }> =>
        m.type === "ws.close" && m.socketId === "s-flood",
    );
    expect(closeMsg?.code).toBe(1008);
    expect(closeMsg?.reason).toBe("outbound_buffer_overflow");
    // Queued frames beyond the first in-flight publish must have been discarded on overflow!
    const sentWsFrames = publishedFrames.filter((m) => m.type === "ws.frame");
    expect(sentWsFrames.length).toBeLessThanOrEqual(2);

    await daemon.shutdown("done");
  });

  it("bootstraps and persists SESSION_SECRET in Private Blob, handles 412 races, rejects corrupt secrets, and boots with KV_URL", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "ember-vercel-secret-"));
    cleanups.push(() => rmSync(tmpDir, { recursive: true, force: true }));
    const dbUrl = pathToFileURL(path.join(tmpDir, "secret.db")).href;
    const client = createClient({ url: dbUrl });
    cleanups.push(() => client.close());

    const lease = new LeaseManager({
      client,
      holder: "daemon-secret-1",
      ttlMs: 30_000,
      renewIntervalMs: 60_000,
    });
    await lease.start();
    cleanups.push(() => lease.shutdown());

    const store = new Map<string, Uint8Array>();
    let putCalls = 0;
    let simulateAlreadyExistsRace = false;
    const backend = inMemoryBlobBackend(store, (pathname) => {
      putCalls += 1;
      if (simulateAlreadyExistsRace) {
        simulateAlreadyExistsRace = false;
        store.set(pathname, new TextEncoder().encode("a".repeat(64)));
      }
    });

    // 1. Explicit SESSION_SECRET wins without touching Blob.
    const explicit = await resolveOrBootstrapSessionSecret({
      env: { SESSION_SECRET: "explicit-env-secret" },
      backend,
      client,
      leaseManager: lease,
    });
    expect(explicit).toBe("explicit-env-secret");
    expect(putCalls).toBe(0);
    expect(store.size).toBe(0);

    // 2. Concurrent 412 creation race re-reads the winning secret instead of rotating.
    simulateAlreadyExistsRace = true;
    const raced = await resolveOrBootstrapSessionSecret({
      env: {},
      backend,
      client,
      leaseManager: lease,
    });
    expect(raced).toBe("a".repeat(64));

    // 3. Corrupt / truncated persisted secrets (including >32-char truncations like 48 hex chars) fail loudly.
    for (const badSecret of ["too-short", "a".repeat(48), "z".repeat(64)]) {
      store.set(SESSION_SECRET_BLOB_KEY, new TextEncoder().encode(badSecret));
      await expect(
        resolveOrBootstrapSessionSecret({
          env: {},
          backend,
          client,
          leaseManager: lease,
        }),
      ).rejects.toThrow(/invalid or truncated/i);
    }

    // 4. Clean first boot via startDaemonProcess with KV_URL (no REDIS_URL, no SESSION_SECRET)
    //    auto-generates a 64-char hex secret and push notification keys, persists them in Private Blob,
    //    and reuses them after restart. The build's copy vars reach the worker unless `env` gives them.
    store.clear();
    await lease.shutdown();

    const observedEnvs: Record<string, unknown>[] = [];
    const seenRedisUrls: string[] = [];
    class EmptyDo {}
    const minimalModule: WorkerModule = {
      default: {
        fetch(_req, env) {
          observedEnvs.push(env as Record<string, unknown>);
          return new Response("ok");
        },
      },
      ChatRoom: EmptyDo as unknown as WorkerModule["ChatRoom"],
      Workspace: EmptyDo as unknown as WorkerModule["Workspace"],
      SearchIndex: EmptyDo as unknown as WorkerModule["SearchIndex"],
      PasswordHasher: EmptyDo as unknown as WorkerModule["PasswordHasher"],
      Unfurler: EmptyDo as unknown as WorkerModule["Unfurler"],
      AppConnector: EmptyDo as unknown as WorkerModule["AppConnector"],
      OutsideAi: EmptyDo as unknown as WorkerModule["OutsideAi"],
    };

    const bootOnce = async () => {
      const relay = new InMemoryRelay();
      const proc = await startDaemonProcess({
        workerModule: minimalModule,
        migrations: [],
        searchMigrations: [],
        healthPort: 0,
        webDistDir: tmpDir,
        attachSignalHandlers: false,
        createDbClient: (cfg) => createClient(cfg),
        createRelay: (url) => {
          seenRedisUrls.push(url);
          return relay;
        },
        createBlobBackend: () => backend,
        copyVars: { GITHUB_REPOSITORY: "someone/my-ember", GIT_BRANCH: "main" },
        env: {
          TURSO_DATABASE_URL: dbUrl,
          KV_URL: "rediss://upstash-kv-fallback.upstash.io:6379",
          GIT_BRANCH: "production",
        },
      });
      // Send one request through the relay to verify the worker received the bootstrapped secrets.
      const outAbort = new AbortController();
      const replyP = new Promise<void>((resolve) => {
        void relay.consumeOut(
          "gw-boot",
          outAbort.signal,
          (msg) => {
            if (msg.type === "http.res") resolve();
          },
          {
            onReady: () => {
              void relay.publishIn({
                type: "http.req",
                reqId: "req-boot",
                gatewayId: "gw-boot",
                method: "GET",
                url: "https://example.test/up",
                headers: [],
                sentAt: Date.now(),
              });
            },
          },
        );
      });
      await replyP;
      outAbort.abort();
      await proc.shutdown("restart");
    };

    await bootOnce();
    await bootOnce();

    expect(seenRedisUrls).toEqual([
      "rediss://upstash-kv-fallback.upstash.io:6379",
      "rediss://upstash-kv-fallback.upstash.io:6379",
    ]);
    expect(observedEnvs).toHaveLength(2);
    const [firstBoot, secondBoot] = observedEnvs;
    expect(firstBoot?.["SESSION_SECRET"]).toMatch(/^[0-9a-f]{64}$/);
    for (const name of ["SESSION_SECRET", "VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY"]) {
      expect(firstBoot?.[name]).toEqual(expect.any(String));
      expect(secondBoot?.[name]).toBe(firstBoot?.[name]);
    }
    expect([...store.keys()]).toEqual([SESSION_SECRET_BLOB_KEY, VAPID_KEYS_BLOB_KEY]);
    expect(firstBoot).toMatchObject({
      GITHUB_REPOSITORY: "someone/my-ember",
      GIT_BRANCH: "production",
    });
  });

  it("bootstraps a matching pair of push notification keys once, and leaves the deployer's own alone", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "ember-vercel-vapid-"));
    cleanups.push(() => rmSync(tmpDir, { recursive: true, force: true }));
    const client = createClient({ url: pathToFileURL(path.join(tmpDir, "vapid.db")).href });
    cleanups.push(() => client.close());
    const leaseManager = new LeaseManager({
      client,
      holder: "daemon-vapid-1",
      ttlMs: 30_000,
      renewIntervalMs: 60_000,
    });
    await leaseManager.start();
    cleanups.push(() => leaseManager.shutdown());

    const store = new Map<string, Uint8Array>();
    let beforePut = () => {};
    const backend = inMemoryBlobBackend(store, () => beforePut());
    const resolve = (env: NodeJS.ProcessEnv = {}) =>
      resolveOrBootstrapVapidKeys({ env, backend, client, leaseManager });

    // Even one key is the deployer's word that both are theirs to set, but a blank one isn't.
    expect(await resolve({ VAPID_PUBLIC_KEY: "theirs", VAPID_PRIVATE_KEY: "theirs" })).toBeNull();
    expect(await resolve({ VAPID_PRIVATE_KEY: "theirs" })).toBeNull();
    expect(store.size).toBe(0);
    const made = await resolve({ VAPID_PUBLIC_KEY: "", VAPID_PRIVATE_KEY: " " });
    expect(await resolve()).toEqual(made);

    // What the private key signs, the public key that browsers subscribe with verifies.
    const point = Buffer.from(made!.VAPID_PUBLIC_KEY, "base64url");
    expect(point).toHaveLength(65);
    const jwk = {
      kty: "EC",
      crv: "P-256",
      x: point.subarray(1, 33).toString("base64url"),
      y: point.subarray(33).toString("base64url"),
    };
    const key = { name: "ECDSA", namedCurve: "P-256" };
    const signature = { name: "ECDSA", hash: "SHA-256" };
    const token = new TextEncoder().encode("a push's token");
    const signed = await crypto.subtle.sign(
      signature,
      await crypto.subtle.importKey("jwk", { ...jwk, d: made!.VAPID_PRIVATE_KEY }, key, false, ["sign"]),
      token,
    );
    const publicKey = await crypto.subtle.importKey("jwk", jwk, key, false, ["verify"]);
    expect(await crypto.subtle.verify(signature, publicKey, signed, token)).toBe(true);

    // Another Daemon that made its pair first wins, since browsers may have subscribed with it.
    const theirs = store.get(VAPID_KEYS_BLOB_KEY)!;
    store.clear();
    beforePut = () => store.set(VAPID_KEYS_BLOB_KEY, theirs);
    expect(await resolve()).toEqual(made);

    // A pair that can't be read is never made anew, which would lose every subscription.
    const listed = JSON.stringify({ ...made, VAPID_PUBLIC_KEY: [made!.VAPID_PUBLIC_KEY] });
    for (const unreadable of ["", "{}", "null", listed, new TextDecoder().decode(theirs).slice(0, 100)]) {
      store.set(VAPID_KEYS_BLOB_KEY, new TextEncoder().encode(unreadable));
      await expect(resolve()).rejects.toThrow(/invalid or truncated; set VAPID_PUBLIC_KEY/);
    }
  });

  it("starts without push notifications when their keys can't be read", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "ember-vercel-push-off-"));
    cleanups.push(() => rmSync(tmpDir, { recursive: true, force: true }));
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    cleanups.push(() => logged.mockRestore());
    const running = await startDaemonProcess({
      ...idleDaemonOptions(tmpDir),
      createBlobBackend: () => ({
        ...inMemoryBlobBackend(new Map()),
        head: async () => {
          throw new Error("Vercel Blob: this service is unavailable");
        },
      }),
    });
    cleanups.push(() => running.shutdown("test_done").then(() => {}));

    expect(running.daemon.isHealthy).toBe(true);
    expect(logged).toHaveBeenCalledWith(
      "[ember:daemon] push notifications are off:",
      "Vercel Blob: this service is unavailable",
    );
  });

  it("doesn't start when it loses its lease as it reads the push notification keys", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "ember-vercel-push-lease-"));
    cleanups.push(() => rmSync(tmpDir, { recursive: true, force: true }));
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    cleanups.push(() => logged.mockRestore());
    const client = createClient({ url: pathToFileURL(path.join(tmpDir, "main.db")).href });
    const options = idleDaemonOptions(tmpDir);
    const starting = startDaemonProcess({
      ...options,
      env: { ...options.env, LEASE_RENEW_MS: "20" },
      createDbClient: () => client,
      onFatalLeaseLost: () => {},
      createBlobBackend: () => ({
        ...inMemoryBlobBackend(new Map()),
        head: async (_pathname, { abortSignal } = {}) => {
          await acquireLease(client, "the next Daemon", 30_000, { force: true });
          await vi.waitFor(() => expect(abortSignal?.aborted).toBe(true));
          throw new DOMException("This operation was aborted", "AbortError");
        },
      }),
    });
    await expect(starting).rejects.toThrow("This operation was aborted");
    expect(logged).not.toHaveBeenCalled();
  });
});

describe("EmberVercelDaemon behind its gateways", () => {
  class EmptyDo {
    fetch(): Response {
      return new Response("ok");
    }
  }

  /** A room whose socket sends back whatever it's sent. */
  class EchoRoom {
    readonly #ctx: NodeDurableObjectState;
    constructor(ctx: NodeDurableObjectState) {
      this.#ctx = ctx;
      ctx.setWebSocketAutoResponse(
        new NodeWebSocketRequestResponsePair(LOCAL_PING_PAYLOAD, LOCAL_PONG_PAYLOAD),
      );
    }
    fetch(): Response {
      const pair = new WebSocketPair();
      this.#ctx.acceptWebSocket(pair[1]);
      return new Response(null, { status: 101, webSocket: pair[0] } as ResponseInit);
    }
    webSocketMessage(ws: { send(data: string): void }, message: string): void {
      ws.send(message);
    }
  }

  const intoTheRoom: WorkerModule["default"]["fetch"] = (request, env) =>
    env.CHAT_ROOM.getByName("room").fetch(request);

  /** A Daemon that runs `fetch` as its Worker, on a lease of its own in the database at `leaseUrl`. */
  async function startDaemon(
    relay: InMemoryRelay,
    fetch: WorkerModule["default"]["fetch"],
    { leaseUrl = "file::memory:", drainTimeoutMs = 200 } = {},
  ): Promise<EmberVercelDaemon> {
    const client = createClient({ url: leaseUrl });
    const leaseManager = new LeaseManager({ client, holder: `daemon-${cleanups.length}` });
    await leaseManager.start();
    const other = EmptyDo as unknown as WorkerModule["Workspace"];
    const host = await createNodeHost({
      autoMigrate: false,
      workerModule: {
        default: { fetch },
        ChatRoom: EchoRoom as unknown as WorkerModule["ChatRoom"],
        Workspace: other,
        SearchIndex: other,
        PasswordHasher: other,
        Unfurler: other,
        AppConnector: other,
        OutsideAi: other,
      },
    });
    const daemon = new EmberVercelDaemon({ host, relay, leaseManager, drainTimeoutMs });
    cleanups.push(async () => {
      await daemon.shutdown();
      client.close();
    });
    await daemon.start();
    return daemon;
  }

  /** Serves the gateways, which quickly give up on a Daemon that says nothing, and answers their address. */
  async function startGateways(relay: InMemoryRelay): Promise<string> {
    const httpGateway = new EmberHttpGateway({ relay, requestTimeoutMs: 1_000, defaultProto: "http" });
    const wsGateway = new EmberWsGateway({
      relay,
      heartbeatFlushMs: 50,
      failoverStaggerMinMs: 0,
      failoverStaggerMaxMs: 20,
      defaultProto: "http",
    });
    const server = http.createServer((req, res) => void httpGateway.handleRequest(req, res));
    wsGateway.attachToServer(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(async () => {
      await httpGateway.close();
      await wsGateway.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    return `127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  /** The address of a lease that one Daemon after another can hold. */
  function sharedLease(): string {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "ember-vercel-lease-"));
    cleanups.push(() => rmSync(tmpDir, { recursive: true, force: true }));
    return pathToFileURL(path.join(tmpDir, "lease.db")).href;
  }

  async function save(address: string): Promise<string> {
    const response = await fetch(`http://${address}/api/profile`, { method: "PUT", body: "{}" });
    return `${response.status} ${await response.text()}`;
  }

  async function openSocket(address: string): Promise<{ ws: WebSocket; closed: Promise<number> }> {
    const ws = new WebSocket(`ws://${address}/api/rooms/room/socket`);
    const closed = new Promise<number>((resolve) => ws.once("close", resolve));
    await new Promise<void>((resolve) => ws.once("open", resolve));
    return { ws, closed };
  }

  /** An answer whose end never comes. */
  const endlessDownload = () =>
    new Response(new ReadableStream({ start: (body) => body.enqueue(new Uint8Array(RELAY_CHUNK_BYTES * 2)) }));

  const asksToOpen = (relay: InMemoryRelay) => relay.publishedIn.filter((msg) => msg.type === "ws.open").length;

  /** Fails the first message either way that `isIt` picks, as Redis does one it won't take. */
  function refuseOnce(relay: InMemoryRelay, isIt: (msg: RelayInEnvelope | RelayOutEnvelope) => boolean): void {
    const publishIn = relay.publishIn.bind(relay);
    const publishOut = relay.publishOut.bind(relay);
    let refused = false;
    const mayRefuse = (msg: RelayInEnvelope | RelayOutEnvelope): void => {
      if (refused || !isIt(msg)) return;
      refused = true;
      throw new Error("ERR refused");
    };
    relay.publishIn = async (msg) => {
      mayRefuse(msg);
      return await publishIn(msg);
    };
    relay.publishOut = async (gatewayId, msg) => {
      mayRefuse(msg);
      return await publishOut(gatewayId, msg);
    };
  }

  it("answers a request whose body the Worker stops reading, as it does one that's too large", async () => {
    const relay = new InMemoryRelay();
    await startDaemon(relay, async (request) => {
      const reader = request.body!.getReader();
      await reader.read();
      reader.cancel().catch(() => {});
      return new Response("Too large", { status: 413 });
    });
    const address = await startGateways(relay);

    const response = await fetch(`http://${address}/api/session`, {
      method: "POST",
      body: Buffer.alloc(RELAY_CHUNK_BYTES * 3),
    });
    expect(response.status).toBe(413);
    expect(await response.text()).toBe("Too large");
  });

  it("cuts off a download whose end can't be sent, rather than leave it open", async () => {
    const relay = new InMemoryRelay();
    await startDaemon(relay, () => new Response(new Uint8Array(RELAY_CHUNK_BYTES * 2)));
    const address = await startGateways(relay);

    refuseOnce(relay, (msg) => msg.type === "http.res.end");
    const cutOff = await fetch(`http://${address}/file`);
    await expect(cutOff.arrayBuffer()).rejects.toThrow();
    const whole = await fetch(`http://${address}/file`);
    expect((await whole.arrayBuffer()).byteLength).toBe(RELAY_CHUNK_BYTES * 2);
  });

  it("ends a socket that misses a frame, so its tab comes back for it", async () => {
    const relay = new InMemoryRelay();
    const daemon = await startDaemon(relay, intoTheRoom);
    const { ws, closed } = await openSocket(await startGateways(relay));

    refuseOnce(relay, (msg) => msg.type === "ws.frame" && msg.data === "lost" && "leaseGen" in msg);
    ws.send("lost");
    expect(await closed).toBe(1012);
    expect(daemon.activeSocketCount).toBe(0);
  });

  it("ends a socket whose frame it can't pass on, and passes on none after it", async () => {
    const relay = new InMemoryRelay();
    const daemon = await startDaemon(relay, intoTheRoom);
    const { ws, closed } = await openSocket(await startGateways(relay));

    refuseOnce(relay, (msg) => msg.type === "ws.frame" && msg.data === "lost");
    for (const frame of ["before", "lost", "after"]) ws.send(frame);
    expect(await closed).toBe(1012);
    await vi.waitFor(() => expect(daemon.activeSocketCount).toBe(0));
    expect(relay.publishedIn.flatMap((msg) => (msg.type === "ws.frame" ? [msg.data] : []))).toEqual(["before"]);
  });

  it("opens a socket once the Daemon answers, though Redis never says that it was asked", async () => {
    const relay = new InMemoryRelay();
    const publishIn = relay.publishIn.bind(relay);
    relay.publishIn = async (msg) => {
      const id = await publishIn(msg);
      return msg.type === "ws.open" ? await new Promise<never>(() => {}) : id;
    };
    await startDaemon(relay, intoTheRoom);
    const { ws } = await openSocket(await startGateways(relay));
    expect(ws.readyState).toBe(WebSocket.OPEN);
  });

  it("opens nothing for a gateway that has closed", async () => {
    const relay = new InMemoryRelay();
    const gateway = new EmberWsGateway({ relay, defaultProto: "http" });
    const daemon = await startDaemon(relay, async (request, env) => {
      await gateway.close();
      return await intoTheRoom(request, env);
    });
    const server = http.createServer();
    gateway.attachToServer(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));

    const ws = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/api/rooms/room/socket`);
    await expect(new Promise((_, reject) => ws.once("error", reject))).rejects.toThrow();
    await vi.waitFor(() => expect(daemon.activeSocketCount).toBe(0));
  });

  it("has tabs reconnect when its gateway heard neither the last Daemon go nor this one start", async () => {
    const relay = new InMemoryRelay();
    const leaseUrl = sharedLease();
    const last = await startDaemon(relay, intoTheRoom, { leaseUrl });
    const address = await startGateways(relay);
    const before = await openSocket(address);

    const publishOut = relay.publishOut.bind(relay);
    relay.publishOut = async (gatewayId, msg) =>
      msg.type === "ws.close" ? "unheard" : await publishOut(gatewayId, msg);
    relay.publishControl = async () => {};
    await last.shutdown();
    await startDaemon(relay, intoTheRoom, { leaseUrl });
    const after = await openSocket(address);

    before.ws.send(LOCAL_PING_PAYLOAD);
    after.ws.send(LOCAL_PING_PAYLOAD);
    expect(await before.closed).toBe(1012);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(after.ws.readyState).toBe(WebSocket.OPEN);
  });

  it("opens a socket asked for after the last Daemon stopped listening and before this one began", async () => {
    const relay = new InMemoryRelay();
    const socket = openSocket(await startGateways(relay));
    await vi.waitFor(() => expect(asksToOpen(relay)).toBe(1));

    const daemon = await startDaemon(relay, intoTheRoom);
    await socket;
    expect(daemon.activeSocketCount).toBe(1);
  });

  it("opens a socket once, though its gateway asks again on hearing that this Daemon has started", async () => {
    const relay = new InMemoryRelay();
    const address = await startGateways(relay);
    let socket: ReturnType<typeof openSocket> | undefined;
    let opened = 0;
    const publishControl = relay.publishControl.bind(relay);
    relay.publishControl = async (msg) => {
      socket = openSocket(address);
      await vi.waitFor(() => expect(opened).toBe(1));
      await publishControl(msg);
      await vi.waitFor(() => expect(asksToOpen(relay)).toBe(2));
    };
    await startDaemon(relay, async (request, env) => {
      opened++;
      await vi.waitFor(() => expect(asksToOpen(relay)).toBe(2));
      return await intoTheRoom(request, env);
    });
    await socket;
    expect(opened).toBe(1);
  });

  it("opens a socket that the last Daemon was opening as it stopped", async () => {
    const relay = new InMemoryRelay();
    const leaseUrl = sharedLease();
    let asked = 0;
    const last = await startDaemon(
      relay,
      async (request, env) => {
        asked++;
        await vi.waitFor(() => expect(last.isHealthy).toBe(false));
        return await intoTheRoom(request, env);
      },
      { leaseUrl },
    );
    const socket = openSocket(await startGateways(relay));
    await vi.waitFor(() => expect(asked).toBe(1));
    await last.shutdown();

    await startDaemon(relay, intoTheRoom, { leaseUrl });
    const { ws } = await socket;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(ws.readyState).toBe(WebSocket.OPEN);
  });

  it("makes a change asked for after the last Daemon stopped and before this one began, and no other", async () => {
    const relay = new InMemoryRelay();
    const leaseUrl = sharedLease();
    const last = await startDaemon(relay, () => new Response("by the last"), { leaseUrl });
    const address = await startGateways(relay);
    expect(await save(address)).toBe("200 by the last");
    await last.shutdown();
    const saving = save(address);
    await vi.waitFor(() => expect(relay.publishedIn).toHaveLength(2));

    let changes = 0;
    await startDaemon(relay, () => new Response(`by the next, ${++changes}`), { leaseUrl });
    expect(await saving).toBe("200 by the next, 1");
    expect(await save(address)).toBe("200 by the next, 2");
  });

  it("answers for a change it was making as it stopped", async () => {
    const relay = new InMemoryRelay();
    let making = false;
    const daemon = await startDaemon(relay, async () => {
      making = true;
      await vi.waitFor(() => expect(daemon.isHealthy).toBe(false));
      return new Response("made");
    });
    const saving = save(await startGateways(relay));
    await vi.waitFor(() => expect(making).toBe(true));
    await daemon.shutdown();
    expect(await saving).toBe("200 made");
  });

  it("breaks off uploads and downloads under way as it stops, rather than wait for them", async () => {
    const relay = new InMemoryRelay();
    const daemon = await startDaemon(
      relay,
      async (request) => (request.body ? new Response(await request.text()) : endlessDownload()),
      { drainTimeoutMs: 60_000 },
    );
    const address = await startGateways(relay);

    const upload = http.request(`http://${address}/file`, { method: "PUT" });
    const answered = new Promise<number>((resolve) => upload.once("response", (res) => resolve(res.statusCode!)));
    upload.write(Buffer.alloc(RELAY_CHUNK_BYTES * 2));
    await vi.waitFor(() => expect(relay.publishedIn.some((msg) => msg.type === "http.req.chunk")).toBe(true));
    const download = await fetch(`http://${address}/file`);
    await daemon.shutdown();

    expect(await answered).toBe(502);
    await expect(download.arrayBuffer()).rejects.toThrow();
    upload.destroy();
  });

  it("breaks off what it still hasn't answered when it runs out of time to stop", async () => {
    const relay = new InMemoryRelay();
    let begun = 0;
    const daemon = await startDaemon(relay, async (request) => {
      begun++;
      if (request.method === "PUT") return await new Promise<never>(() => {});
      await vi.waitFor(() => expect(daemon.isHealthy).toBe(false));
      return endlessDownload();
    });
    const address = await startGateways(relay);
    const saving = save(address);
    const download = fetch(`http://${address}/file`);
    await vi.waitFor(() => expect(begun).toBe(2));
    await daemon.shutdown();

    expect(await saving).toMatch(/^502 /);
    await expect((await download).arrayBuffer()).rejects.toThrow();
  });
});
