import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { loadWorkerModule, type FileMultipartPart } from "@ember/node-host";
import type { Bootstrap, Me, WorkspaceSettings } from "@ember/protocol";
import { createClient } from "@libsql/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BlobHeadInfo, BlobPutResult, VercelBlobBackend } from "../../src/blob/file-store.ts";
import { startDaemonProcess } from "../../src/daemon/runtime.ts";
import { EmberHttpGateway } from "../../src/gateway/http-gateway.ts";
import { EmberWsGateway } from "../../src/gateway/ws-gateway.ts";
import { InMemoryRelay } from "../../src/relay/redis-relay.ts";
import { runStressSuite } from "./cli.ts";
import type { RequestOptions, Session, StressEmberClient } from "./client.ts";
import {
  createFakeUserSpecs,
  createMinimalPdf,
  createPatternBuffer,
  createSolidPng,
  sha256Hex,
} from "./fixtures.ts";
import { banFromOwnAddress } from "./phase-features.ts";
import { runSetupAndProvisioning, type ProvisionedUser, type SetupConfig } from "./phase-setup.ts";
import { runPool } from "./pool.ts";
import { CheckRunner, renderMarkdownReport, summarizeLatency, type StressReport } from "./stats.ts";
import { loadUsersCache } from "./users-cache.ts";

const SETUP_PASSWORD = "local-stress-setup-password-2026";
const SESSION_SECRET = "vercel-stress-test-session-secret-0123456789";
const BLOB_TOKEN = "vercel_blob_rw_stress_test_secret";

interface LoopbackBlobServer {
  readonly origin: string;
  readonly backend: VercelBlobBackend;
  close(): Promise<void>;
}

async function createLoopbackBlobServer(token: string): Promise<LoopbackBlobServer> {
  const store = new Map<
    string,
    { pathname: string; body: Buffer; contentType: string; uploadedAt: Date }
  >();
  const presigned = new Map<string, { pathname: string; maxBytes: number }>();

  const server = http.createServer(async (req, res) => {
    const parsed = new URL(req.url ?? "/", "http://127.0.0.1");

    if (req.method === "PUT" && parsed.pathname.startsWith("/presign/")) {
      const id = parsed.pathname.slice("/presign/".length);
      const spec = presigned.get(id);
      if (!spec) {
        res.writeHead(403);
        res.end("Invalid presigned URL");
        return;
      }
      if (store.has(spec.pathname)) {
        res.writeHead(412);
        res.end("Already exists");
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
      }
      const body = Buffer.concat(chunks);
      if (body.byteLength > spec.maxBytes) {
        res.writeHead(413);
        res.end("Too large");
        return;
      }
      store.set(spec.pathname, {
        pathname: spec.pathname,
        body,
        contentType: String(req.headers["content-type"] ?? "application/octet-stream"),
        uploadedAt: new Date(),
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ url: `${origin}/blob/${encodeURIComponent(spec.pathname)}` }));
      return;
    }

    if (req.method === "GET" && parsed.pathname.startsWith("/blob/")) {
      const pathname = decodeURIComponent(parsed.pathname.slice("/blob/".length));
      if (req.headers.authorization !== `Bearer ${token}`) {
        res.writeHead(403);
        res.end("Forbidden");
        return;
      }
      const record = store.get(pathname);
      if (!record) {
        res.writeHead(404);
        res.end("Not Found");
        return;
      }
      const rangeHeader = typeof req.headers.range === "string" ? req.headers.range : undefined;
      if (rangeHeader) {
        const match = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
        if (!match) {
          res.writeHead(416);
          res.end();
          return;
        }
        const start = Number(match[1]);
        const end = Math.min(record.body.byteLength - 1, Number(match[2]));
        const slice = record.body.subarray(start, end + 1);
        res.writeHead(206, {
          "Content-Type": record.contentType,
          "Content-Range": `bytes ${start}-${end}/${record.body.byteLength}`,
          "Content-Length": String(slice.byteLength),
        });
        res.end(slice);
        return;
      }
      res.writeHead(200, {
        "Content-Type": record.contentType,
        "Content-Length": String(record.body.byteLength),
      });
      res.end(record.body);
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const origin = `http://127.0.0.1:${port}`;
  const urlFor = (pathname: string) => `${origin}/blob/${encodeURIComponent(pathname)}`;

  const backend: VercelBlobBackend = {
    connectOrigins: ["https://vercel.com", "https://*.blob.vercel-storage.com"],
    async put(pathname, body, options): Promise<BlobPutResult> {
      if (!options.allowOverwrite && store.has(pathname)) {
        const err = new Error("Blob already exists");
        err.name = "BlobPreconditionFailedError";
        throw err;
      }
      const contentType = options.contentType ?? "application/octet-stream";
      store.set(pathname, {
        pathname,
        body: Buffer.from(body),
        contentType,
        uploadedAt: new Date(),
      });
      return { url: urlFor(pathname), pathname, contentType };
    },
    async head(urlOrPathname): Promise<BlobHeadInfo | null> {
      const pathname = urlOrPathname.startsWith(`${origin}/blob/`)
        ? decodeURIComponent(urlOrPathname.slice(`${origin}/blob/`.length))
        : urlOrPathname;
      const rec = store.get(pathname);
      if (!rec) return null;
      return {
        url: urlFor(pathname),
        pathname: rec.pathname,
        size: rec.body.byteLength,
        contentType: rec.contentType,
        uploadedAt: rec.uploadedAt,
      };
    },
    async openStream(url, rangeHeader) {
      const response = await fetch(url, {
        headers: {
          Authorization: `Bearer ${token}`,
          ...(rangeHeader ? { Range: rangeHeader } : {}),
        },
      });
      if (!response.ok || !response.body) {
        throw new Error(`Blob fetch failed: ${response.status}`);
      }
      return response.body;
    },
    async del(urlsOrPathnames) {
      for (const item of urlsOrPathnames) {
        const pathname = item.startsWith(`${origin}/blob/`)
          ? decodeURIComponent(item.slice(`${origin}/blob/`.length))
          : item;
        store.delete(pathname);
      }
    },
    async list(options) {
      const prefix = options?.prefix ?? "";
      const blobs = [...store.values()]
        .filter((r) => r.pathname.startsWith(prefix))
        .map((r) => ({ pathname: r.pathname, url: urlFor(r.pathname) }));
      return { blobs, hasMore: false };
    },
    async createMultipartUpload(pathname) {
      return { uploadId: randomUUID(), key: pathname };
    },
    async uploadPart(): Promise<FileMultipartPart> {
      return { partNumber: 1, etag: '"mock"' };
    },
    async completeMultipartUpload(pathname, _parts, options): Promise<BlobPutResult> {
      return {
        url: urlFor(pathname),
        pathname,
        contentType: options.contentType ?? "application/octet-stream",
      };
    },
    async presignPut(options) {
      const id = randomUUID();
      presigned.set(id, {
        pathname: options.pathname,
        maxBytes: options.maximumSizeInBytes,
      });
      return { presignedUrl: `${origin}/presign/${id}` };
    },
  };

  return {
    origin,
    backend,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

describe("Vercel stress-test harness unit tests", () => {
  it("generates valid PNG headers with exact IHDR dimensions, valid PDF, and deterministic buffers", () => {
    const png = createSolidPng(320, 240, 10, 20, 30);
    expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
    expect(view.getUint32(16, false)).toBe(320);
    expect(view.getUint32(20, false)).toBe(240);

    const pdf = createMinimalPdf("Hello");
    expect(Buffer.from(pdf.subarray(0, 8)).toString("ascii")).toBe("%PDF-1.4");

    const a = createPatternBuffer(4096, 42);
    const b = createPatternBuffer(4096, 42);
    expect(sha256Hex(a)).toBe(sha256Hex(b));

    const users = createFakeUserSpecs(5, "demo");
    expect(users).toHaveLength(5);
    expect(new Set(users.map((u) => u.emailAddress)).size).toBe(5);
  });

  it("computes latency percentiles and renders a Markdown scorecard", () => {
    const summary = summarizeLatency([10, 20, 30, 40, 50, 60, 70, 80, 90, 100]);
    expect(summary).toEqual({
      count: 10,
      minMs: 10,
      meanMs: 55,
      p50Ms: 50,
      p95Ms: 100,
      p99Ms: 100,
      maxMs: 100,
    });

    const mockReport: StressReport = {
      targetUrl: "https://app.vercel.app",
      tag: "unit",
      scale: "light",
      startedAt: "2026-12-08T00:00:00.000Z",
      finishedAt: "2026-12-08T00:00:10.000Z",
      totalDurationMs: 10_000,
      host: { name: "Vercel" },
      summary: { total: 1, passed: 1, failed: 0, skipped: 0 },
      httpStats: {
        totalRequests: 10,
        statusCounts: { "200": 10 },
        unexpected5xx: 0,
        retryAfter503: 0,
        latency: summary,
      },
      checks: [
        { phase: "Phase 0", group: "Preflight", name: "health", status: "pass", durationMs: 12 },
      ],
      load: null,
    };
    const md = renderMarkdownReport(mockReport);
    expect(md).toContain("Stress Test Scorecard (PASS)");
    expect(md).toContain("https://app.vercel.app");
  });

  it("lifts a ban on its own address that went through, and skips the check", async () => {
    // The first try at lifting it comes from the address it blocks.
    const answers = [200, 429, 200];
    const asked: string[] = [];
    const client = {
      request: async (pathname: string, { method }: RequestOptions) => {
        asked.push(`${method} ${pathname}`);
        return new Response(null, { status: answers.shift()! });
      },
      signIn: async () => ({ cookie: "new" }),
    } as unknown as StressEmberClient;
    const person = { spec: {}, session: { user: { id: "1" }, cookie: "old" } } as ProvisionedUser;

    const runner = new CheckRunner({ verbose: false });
    await runner.check("Phase 2", "Bans", "Own address", () => banFromOwnAddress(client, {} as Session, person));
    expect(runner.results).toMatchObject([{ name: "Own address", status: "skip" }]);
    expect(asked).toEqual(["POST /api/users/1/ban", "DELETE /api/users/1/ban", "DELETE /api/users/1/ban"]);
    expect(person.session.cookie).toBe("new");
  });

  it("starts nothing more once something in a pool fails, and waits for what's under way", async () => {
    const started: number[] = [];
    const ended: number[] = [];
    const pool = runPool([0, 1, 2, 3], 2, async (item) => {
      started.push(item);
      await sleep(item === 0 ? 5 : 40);
      if (item === 0) throw new Error("the first failed");
      ended.push(item);
    });
    await expect(pool).rejects.toThrow("the first failed");
    expect({ started, ended }).toEqual({ started: [0, 1], ended: [1] });
  });
});

/** What setting up asks of a deployment, with the people and sessions kept in memory. */
class FakeDeployment {
  readonly origin = "https://app.vercel.app";
  readonly #people = new Map<string, Me>();
  readonly #sessions = new Map<string, string>();

  /** Makes someone an administrator, or takes that away. */
  setAdministrator(emailAddress: string, administrator: boolean): void {
    this.#people.set(emailAddress, { ...this.#people.get(emailAddress)!, administrator });
  }

  endSession({ cookie }: Session): void {
    this.#sessions.delete(cookie);
  }

  async request(pathname: string, { method, session }: RequestOptions = {}): Promise<Response> {
    if (pathname === "/api/session" && method === "DELETE") this.endSession(session!);
    const user = this.#people.get(this.#sessions.get(session?.cookie ?? "") ?? "");
    return user ? Response.json({ user }) : new Response(null, { status: 401 });
  }

  async signIn(emailAddress: string, password: string): Promise<Session> {
    const cookie = randomUUID();
    this.#sessions.set(cookie, emailAddress);
    return { user: this.#people.get(emailAddress)!, cookie, emailAddress, password };
  }

  async join(_joinCode: string, { emailAddress, password }: { emailAddress: string; password: string }): Promise<Session> {
    if (this.#people.has(emailAddress)) throw new Error("That email address is taken");
    this.#people.set(emailAddress, { id: randomUUID(), name: emailAddress, administrator: false } as Me);
    return this.signIn(emailAddress, password);
  }

  async firstRun(person: { emailAddress: string; password: string }): Promise<Session> {
    await this.join("", person);
    this.setAdministrator(person.emailAddress, true);
    return this.signIn(person.emailAddress, person.password);
  }

  async settings(): Promise<WorkspaceSettings> {
    return { canAdminister: true, joinCode: "code" } as WorkspaceSettings;
  }

  async json(): Promise<void> {}
}

describe("Vercel stress-test setup", () => {
  let dir: string;
  let usersFile: string;
  let deployment: FakeDeployment;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "ember-vercel-stress-setup-"));
    usersFile = path.join(dir, "users.json");
    deployment = new FakeDeployment();
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const setUp = (setup: "pending" | "complete", config: Partial<SetupConfig> = {}) =>
    runSetupAndProvisioning(
      deployment as unknown as StressEmberClient,
      new CheckRunner({ verbose: false }),
      { bootstrap: { setup } as Bootstrap, host: null },
      { tag: "setup", userCount: 6, usersFile, ...config },
    );
  const savedUsers = () => loadUsersCache(usersFile, deployment.origin)!.users;

  it("keeps the administrator it makes, whatever fails next", async () => {
    vi.spyOn(deployment, "settings").mockRejectedValueOnce(new Error("the connection dropped"));
    await expect(setUp("pending")).rejects.toThrow("without joinCode");

    const { admin } = await setUp("complete");
    expect(admin.user.administrator).toBe(true);
    expect(admin.password).toBeTruthy();
  });

  it("signs in as the administrator it's given when the one it kept isn't one any more", async () => {
    const { admin, users } = await setUp("pending");
    const [next] = users;
    deployment.setAdministrator(admin.emailAddress!, false);
    deployment.setAdministrator(next!.spec.emailAddress, true);

    await expect(setUp("complete")).rejects.toThrow("no admin session");
    const again = await setUp("complete", { adminEmail: next!.spec.emailAddress, adminPassword: next!.spec.password });
    expect(again.admin.user.id).toBe(next!.session.user.id);
  });

  it("keeps whoever joins when someone can't, and asks for no address twice", async () => {
    const join = deployment.join.bind(deployment);
    vi.spyOn(deployment, "join").mockImplementation(async (joinCode, person) => {
      const session = await join(joinCode, person);
      // The third joins, but the answer never comes back.
      if (person.emailAddress.startsWith("setup.user003@")) throw new Error("the connection dropped");
      return session;
    });
    await setUp("pending");
    const kept = savedUsers();
    expect(kept.length).toBeGreaterThanOrEqual(2);

    const { users } = await setUp("complete");
    expect(users.map((user) => user.spec.index)).toEqual(expect.arrayContaining(kept.map((user) => user.spec.index)));
    expect(users).toHaveLength(6);
  });

  it("keeps everyone it has when it can't tell whether they're still signed in", async () => {
    await setUp("pending");
    const kept = savedUsers();
    const request = deployment.request.bind(deployment);
    vi.spyOn(deployment, "request").mockImplementation(async (pathname, options) => {
      if (options?.session?.cookie === kept.at(-1)!.session.cookie) throw new Error("the connection dropped");
      return request(pathname, options);
    });
    await expect(setUp("complete")).rejects.toThrow("still signed in");
    expect(savedUsers()).toEqual(kept);
  });

  it("asks for no address twice once a session has ended and a smaller run has left it out", async () => {
    await setUp("pending", { userCount: 8 });
    deployment.endSession(savedUsers().at(-1)!.session);

    await setUp("complete", { userCount: 6 });
    expect(savedUsers()).toHaveLength(7);
    const { users } = await setUp("complete", { userCount: 8 });
    expect(users).toHaveLength(8);
  });
});

describe("Vercel stress-test full soup-to-nuts run against local Ember Vercel Daemon + Gateway", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it("passes Phase 0, Phase 1, all 12 Phase 2 feature groups, and all 6 Phase 3 load stages with 0 failures", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "ember-vercel-stress-"));
    const dbUrl = pathToFileURL(path.join(tmpDir, "ember.db")).href;
    const webDistDir = path.join(tmpDir, "web-dist");
    mkdirSync(webDistDir, { recursive: true });
    writeFileSync(path.join(webDistDir, "index.html"), "<!doctype html><html><body>Ember</body></html>", "utf8");

    const blobServer = await createLoopbackBlobServer(BLOB_TOKEN);
    const relay = new InMemoryRelay();
    const workerModule = await loadWorkerModule();

    const daemon = await startDaemonProcess({
      workerModule,
      env: {
        TURSO_DATABASE_URL: dbUrl,
        REDIS_URL: "redis://unused-in-memory",
        SESSION_SECRET,
        EMBER_SETUP_PASSWORD: SETUP_PASSWORD,
        BLOB_READ_WRITE_TOKEN: BLOB_TOKEN,
        VERCEL_DEPLOYMENT_ID: "dpl-stress-local",
        LEASE_RENEW_MS: "2000",
        LEASE_TTL_MS: "15000",
      },
      healthPort: 0,
      webDistDir,
      createDbClient: (cfg) => createClient(cfg),
      createRelay: () => ({
        publishIn: relay.publishIn.bind(relay),
        publishOut: relay.publishOut.bind(relay),
        publishControl: relay.publishControl.bind(relay),
        consumeIn: relay.consumeIn.bind(relay),
        consumeOut: relay.consumeOut.bind(relay),
        subscribeControl: relay.subscribeControl.bind(relay),
        close: async () => {},
      }),
      createBlobBackend: () => blobServer.backend,
      attachSignalHandlers: false,
    });

    const httpGw = new EmberHttpGateway({
      relay,
      blobToken: BLOB_TOKEN,
      allowedBlobOrigins: [blobServer.origin],
      defaultProto: "http",
      trustSocketRemoteAddress: true,
    });
    const wsGw = new EmberWsGateway({
      relay,
      defaultProto: "http",
      trustSocketRemoteAddress: true,
    });
    await Promise.all([httpGw.start(), wsGw.start()]);

    const server = http.createServer((req, res) => {
      void httpGw.handleRequest(req, res);
    });
    server.on("upgrade", (req, socket, head) => {
      void wsGw.handleUpgrade(req, socket, head);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const origin = `http://127.0.0.1:${port}`;

    cleanups.push(async () => {
      await new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
      await wsGw.close();
      await httpGw.close();
      await daemon.shutdown("test-done");
      await relay.close();
      await blobServer.close();
      rmSync(tmpDir, { recursive: true, force: true });
    });

    const usersFile = path.join(tmpDir, "stress.users.json");

    const report = await runStressSuite({
      url: origin,
      scale: "light",
      tag: "local",
      setupPassword: SETUP_PASSWORD,
      usersFile,
      expectVercelHost: true,
      expectDirectUploads: true,
      outDir: path.join(tmpDir, "out-1"),
      verbose: false,
      loadProfileOverride: {
        users: 6,
        rooms: 2,
        socketStaggerMs: 10,
        fanoutMessages: 20,
        fanoutRatePerSec: 40,
        uploadCount: 4,
        largeUploadCount: 1,
        largeUploadBytes: 6 * 1024 * 1024,
        range206Count: 6,
        searchQueries: 12,
        searchConcurrency: 4,
        stormMessages: 6,
        soakDurationMs: 2_000,
      },
    });

    const failures = report.checks.filter((c) => c.status === "fail");
    expect(failures, `Unexpected failures:\n${JSON.stringify(failures, null, 2)}`).toEqual([]);
    expect(report.summary.passed).toBeGreaterThanOrEqual(30);
    expect(report.httpStats.unexpected5xx).toBe(0);
    expect(report.load?.fanout.lost).toBe(0);
    expect(report.load?.fanout.outOfOrder).toBe(0);
    expect(report.load?.reconnectStorm.missedMessages).toBe(0);
    expect(report.load?.reconnectStorm.duplicateMessages).toBe(0);

    // Verify --users-file cache was saved with 0600 permissions and 6 pool users
    const cache1 = loadUsersCache(usersFile, origin);
    expect(cache1).not.toBeNull();
    expect(cache1?.users).toHaveLength(6);
    expect(statSync(usersFile).mode & 0o777).toBe(0o600);

    // Second run: no setup/admin password supplied — reuses cached admin + 6 users and tops up 2 more (6 -> 8)
    const report2 = await runStressSuite({
      url: origin,
      scale: "light",
      tag: "local2",
      usersFile,
      skipLoad: true,
      expectVercelHost: true,
      expectDirectUploads: true,
      outDir: path.join(tmpDir, "out-2"),
      verbose: false,
      loadProfileOverride: {
        users: 8,
      },
    });
    const failures2 = report2.checks.filter((c) => c.status === "fail");
    expect(failures2, `Cached re-run failures:\n${JSON.stringify(failures2, null, 2)}`).toEqual([]);
    expect(
      report2.checks.some(
        (c) => c.status === "pass" && c.name.includes("Reuse cached admin session"),
      ),
    ).toBe(true);
    expect(
      report2.checks.some(
        (c) =>
          c.status === "pass" &&
          c.name.includes("Validate & reuse cached fake users") &&
          (c.detail ?? "").includes("reused 6/6"),
      ),
    ).toBe(true);
    expect(loadUsersCache(usersFile, origin)?.users).toHaveLength(8);
  }, 90_000);
});
