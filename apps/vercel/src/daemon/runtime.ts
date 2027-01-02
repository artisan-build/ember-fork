import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import type { Client } from "@libsql/client";
import { createClient as createWebLibsqlClient } from "@libsql/client/web";
import {
  createAssetFetcher,
  createNodeHost,
  type D1Migration,
  type NodeHost,
  type WorkerModule,
} from "@ember/node-host";
import { VercelBlobDirectUploadPlanner } from "../blob/direct-uploads.ts";
import {
  SYSTEM_BLOB_PREFIX,
  VercelBlobFileStore,
  createSdkBlobBackend,
  isBlobAlreadyExistsError,
  type VercelBlobBackend,
} from "../blob/file-store.ts";
import { INTERNAL_CLIENT_IP_HEADER } from "../gateway/client-ip.ts";
import { RedisRelay, resolveRedisUrl, type EmberRelay } from "../relay/redis-relay.ts";
import { TursoDbDriver } from "../turso/db-driver.ts";
import { TursoDoStateStore } from "../turso/do-state-store.ts";
import {
  DEFAULT_LEASE_RENEW_MS,
  DEFAULT_LEASE_TTL_MS,
  LeaseManager,
  StaleLeaseError,
} from "../turso/lease.ts";
import { applyVercelMigrations } from "../turso/migrations.ts";
import { EmberVercelDaemon, createVercelHostInfo } from "./host.ts";

/** Private Vercel Blob pathname for an auto-bootstrapped `SESSION_SECRET` (kept outside Turso). */
export const SESSION_SECRET_BLOB_KEY = `${SYSTEM_BLOB_PREFIX}session-secret`;
/** And for the auto-bootstrapped key pair that signs push notifications, as JSON. */
export const VAPID_KEYS_BLOB_KEY = `${SYSTEM_BLOB_PREFIX}vapid-keys`;
const BOOTSTRAPPED_SESSION_SECRET_RE = /^[0-9a-f]{64}$/;
/** A P-256 public key's uncompressed point, and a private key's scalar, in URL-safe Base64. */
const VAPID_PUBLIC_KEY_RE = /^[\w-]{87}$/;
const VAPID_PRIVATE_KEY_RE = /^[\w-]{43}$/;
const MAX_STORED_SECRET_BYTES = 4_096;

/** How long starting can take before `/health` fails, which has Vercel restart the daemon. */
const DEFAULT_STARTUP_LIMIT_MS = 10 * 60_000;

/** Ember Worker environment variables forwarded untouched from Daemon process.env. */
const PASSTHROUGH_ENV_VARS = [
  "EMBER_SETUP_PASSWORD",
  "EMBER_SETUP_TOKEN",
  "EMBER_RECOVERY_TOKEN",
  "EMBER_GUEST_SIGN_IN",
  "EMBER_SETUP_NAME_PLACEHOLDER",
  "EMBER_SETUP_EMAIL_PLACEHOLDER",
  "RESEND_API_KEY",
  "RESEND_API_URL",
  "VAPID_PUBLIC_KEY",
  "VAPID_PRIVATE_KEY",
  "VAPID_SUBJECT",
  "SSO_ISSUER",
  "SSO_CLIENT_ID",
  "SSO_CLIENT_SECRET",
  "MEMBERFUL_URL",
  "MEMBERFUL_CLIENT_ID",
  "MEMBERFUL_CLIENT_SECRET",
  "MEMBERFUL_API_KEY",
  "MEMBERFUL_WEBHOOK_SECRET",
  "TURNSTILE_SITE_KEY",
  "TURNSTILE_SECRET_KEY",
  "TURNSTILE_SITEVERIFY_URL",
  "EMBER_MODELS_URL",
  "AI_GATEWAY_URL",
  "REALTIME_SFU_URL",
  "CLOUDFLARE_ACCOUNT_ID",
  "APP_VERSION",
  "GIT_REVISION",
  "GITHUB_REPOSITORY",
  "GIT_BRANCH",
  "UPDATE_WORKFLOW",
  "BETA_WORKFLOW",
  "DISABLE_SSL",
] as const;

export function collectPassthroughEnvVars(
  env: NodeJS.ProcessEnv,
  sessionSecret: string,
): Record<string, string> {
  const vars: Record<string, string> = {
    STORAGE_BACKEND: "d1",
    SESSION_SECRET: sessionSecret,
    CLIENT_IP_HEADER: INTERNAL_CLIENT_IP_HEADER,
  };
  for (const name of PASSTHROUGH_ENV_VARS) {
    const value = env[name];
    if (value !== undefined && (value !== "" || name === "EMBER_MODELS_URL")) {
      vars[name] = value;
    }
  }
  return vars;
}

function requireEnvVar(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function parsePositiveIntEnv(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : fallback;
}

function parsePortEnv(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 0 && parsed <= 65_535 ? parsed : fallback;
}

async function readBoundedStreamText(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  name: string,
): Promise<string> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
      total += bytes.byteLength;
      if (total > maxBytes) {
        await reader.cancel("payload_too_large").catch(() => {});
        throw new Error(`Persisted ${name} exceeds maximum size of ${maxBytes} bytes.`);
      }
      chunks.push(bytes);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

export interface ResolveSecretOptions {
  readonly env: NodeJS.ProcessEnv;
  readonly backend: VercelBlobBackend;
  readonly client: Client;
  readonly leaseManager: LeaseManager;
}

export interface ResolveSessionSecretOptions extends ResolveSecretOptions {
  /** Optional CSPRNG override for deterministic tests. */
  readonly generateSecret?: () => string;
}

/** A secret that the Daemon can make for itself: the settings it stands in for, and where and how it's kept. */
interface StoredSecret {
  readonly name: string;
  readonly pathname: string;
  readonly contentType: string;
  readonly isValid: (text: string) => boolean;
  readonly generate: () => Promise<string> | string;
}

/**
 * Loads `secret` from Private Vercel Blob, or generates and persists it under the single-writer
 * lease the first time it's needed. A persisted one is never replaced, not even an invalid one.
 */
async function loadOrBootstrapSecret(
  secret: StoredSecret,
  { backend, client, leaseManager }: ResolveSecretOptions,
): Promise<string> {
  const { name, pathname } = secret;
  const readPersisted = async (): Promise<string | null> => {
    const headInfo = await backend.head(pathname, { abortSignal: leaseManager.signal });
    if (headInfo === null) {
      return null;
    }
    const stream = await backend.openStream(headInfo.url, undefined, leaseManager.signal);
    const raw = (await readBoundedStreamText(stream, MAX_STORED_SECRET_BYTES, name)).trim();
    if (!secret.isValid(raw)) {
      throw new Error(
        `Persisted ${name} at "${pathname}" is invalid or truncated; set ${name} explicitly.`,
      );
    }
    return raw;
  };

  const existing = await readPersisted();
  if (existing !== null) {
    return existing;
  }

  await leaseManager.assertLeaseHeld(client);
  const generated = (await secret.generate()).trim();
  if (!secret.isValid(generated)) {
    throw new Error(`Generated ${name} is invalid.`);
  }

  try {
    await backend.put(pathname, new TextEncoder().encode(generated), {
      contentType: secret.contentType,
      allowOverwrite: false,
      abortSignal: leaseManager.signal,
    });
    return generated;
  } catch (error) {
    if (leaseManager.signal.aborted) {
      throw new StaleLeaseError(`Lease lost while persisting ${name}`);
    }
    if (isBlobAlreadyExistsError(error)) {
      const raced = await readPersisted();
      if (raced !== null) {
        return raced;
      }
      throw new Error(`${name} at "${pathname}" already exists but could not be read back.`);
    }
    throw error;
  }
}

/**
 * Resolves `SESSION_SECRET` from `env` when explicitly configured, or loads/bootstraps a
 * 32-byte random secret in Private Vercel Blob at `__system/session-secret` under the
 * single-writer lease so one-click Deploy Button installs stay zero-config while keeping
 * the sealing secret separated from Turso SQLite data.
 */
export async function resolveOrBootstrapSessionSecret(
  options: ResolveSessionSecretOptions,
): Promise<string> {
  const explicit = options.env["SESSION_SECRET"]?.trim();
  if (explicit) {
    return explicit;
  }
  return loadOrBootstrapSecret(
    {
      name: "SESSION_SECRET",
      pathname: SESSION_SECRET_BLOB_KEY,
      contentType: "text/plain; charset=utf-8",
      isValid: (text) => BOOTSTRAPPED_SESSION_SECRET_RE.test(text),
      generate: options.generateSecret ?? (() => randomBytes(32).toString("hex")),
    },
    options,
  );
}

/** The key pair that signs push notifications (VAPID, RFC 8292), as the Worker's settings. */
interface VapidKeyVars {
  readonly VAPID_PUBLIC_KEY: string;
  readonly VAPID_PRIVATE_KEY: string;
}

/** A new pair, as `pnpm vapid:keys` makes one. */
async function generateVapidKeys(): Promise<VapidKeyVars> {
  const { publicKey, privateKey } = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  const point = Buffer.from(await crypto.subtle.exportKey("raw", publicKey));
  const { d } = await crypto.subtle.exportKey("jwk", privateKey);
  return { VAPID_PUBLIC_KEY: point.toString("base64url"), VAPID_PRIVATE_KEY: d! };
}

/** Whether `value` is text that `pattern` matches: `test` alone would take a list holding such text, too. */
const isKey = (value: unknown, pattern: RegExp): value is string =>
  typeof value === "string" && pattern.test(value);

function parseVapidKeys(text: string): VapidKeyVars | null {
  try {
    const { VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY } = JSON.parse(text) as Record<string, unknown>;
    const valid =
      isKey(VAPID_PUBLIC_KEY, VAPID_PUBLIC_KEY_RE) && isKey(VAPID_PRIVATE_KEY, VAPID_PRIVATE_KEY_RE);
    return valid ? { VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY } : null;
  } catch {
    return null;
  }
}

/**
 * Loads/bootstraps the key pair that signs push notifications in Private Vercel Blob at
 * `__system/vapid-keys`, as Deploy to Cloudflare's first deploy makes one, so that they work without
 * anyone making keys. Browsers subscribe with the public key, so another pair would lose every
 * subscription. Answers none when `env` gives either key: both are then the deployer's to set.
 */
export async function resolveOrBootstrapVapidKeys(
  options: ResolveSecretOptions,
): Promise<VapidKeyVars | null> {
  if (options.env["VAPID_PUBLIC_KEY"]?.trim() || options.env["VAPID_PRIVATE_KEY"]?.trim()) {
    return null;
  }
  const stored = await loadOrBootstrapSecret(
    {
      name: "VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY",
      pathname: VAPID_KEYS_BLOB_KEY,
      contentType: "application/json",
      isValid: (text) => parseVapidKeys(text) !== null,
      generate: async () => JSON.stringify(await generateVapidKeys()),
    },
    options,
  );
  return parseVapidKeys(stored);
}

export interface StartDaemonProcessOptions {
  readonly workerModule: WorkerModule;
  readonly migrations?: readonly D1Migration[];
  readonly searchMigrations?: readonly D1Migration[];
  readonly env?: NodeJS.ProcessEnv;
  /** Which copy of Ember on GitHub the build is of, as the Worker's settings, for those `env` doesn't give. */
  readonly copyVars?: Readonly<Record<string, string>>;
  readonly healthPort?: number;
  /** How long starting can take before `/health` fails (defaults to 10 minutes). */
  readonly startupLimitMs?: number;
  readonly webDistDir?: string;
  readonly createDbClient?: (config: { url: string; authToken?: string }) => Client;
  readonly createRelay?: (redisUrl: string) => EmberRelay;
  readonly createBlobBackend?: (token: string, apiUrl?: string) => VercelBlobBackend;
  /** Called when the single-writer lease is lost (defaults to draining and calling `process.exit(1)`). */
  readonly onFatalLeaseLost?: (reason: string) => void;
  /** Register SIGTERM/SIGINT handlers (defaults to `true`). */
  readonly attachSignalHandlers?: boolean;
}

export interface RunningDaemonProcess {
  readonly daemon: EmberVercelDaemon;
  readonly healthServer: http.Server;
  readonly healthPort: number;
  readonly holder: string;
  shutdown(reason?: string): Promise<{ drainMs: number }>;
}

/**
 * Boots the full Ember Vercel Daemon process:
 * 1. Opens `/health` on `127.0.0.1:$PORT` (returning 200 with `ok: false` until ready)
 * 2. Acquires the single-writer Turso lease
 * 3. Runs idempotent Ember main + FTS5 search migrations under the lease fence
 * 4. Preloads durable DO KV/alarm state from Turso
 * 5. Configures Private Vercel Blob `FileStore` + `DirectUploadPlanner`
 * 6. Resolves `SESSION_SECRET` and the push notification keys (from env or Private Vercel Blob bootstrap)
 * 7. Instantiates `@ember/node-host` with `VERCEL_HOST_INFO` and bundled `web-dist`
 * 8. Starts `EmberVercelDaemon` relay consumer and announces `host.started`.
 */
export async function startDaemonProcess(
  options: StartDaemonProcessOptions,
): Promise<RunningDaemonProcess> {
  const env = options.env ?? process.env;
  const tursoUrl = requireEnvVar(env, "TURSO_DATABASE_URL");
  const tursoToken = env["TURSO_AUTH_TOKEN"]?.trim();
  const searchTursoUrl = env["TURSO_SEARCH_DATABASE_URL"]?.trim();
  const searchTursoToken = env["TURSO_SEARCH_AUTH_TOKEN"]?.trim() ?? tursoToken;
  const redisUrl = resolveRedisUrl(env);

  const port = options.healthPort ?? parsePortEnv(env, "PORT", 8080);
  const deploymentId = env["VERCEL_DEPLOYMENT_ID"]?.trim() || "local";
  const holder = `ember-daemon-${deploymentId.slice(0, 8)}-${randomUUID().slice(0, 8)}`;
  const leaseRenewMs = parsePositiveIntEnv(env, "LEASE_RENEW_MS", DEFAULT_LEASE_RENEW_MS);
  const leaseTtlMs = parsePositiveIntEnv(
    env,
    "LEASE_TTL_MS",
    Math.max(DEFAULT_LEASE_TTL_MS, leaseRenewMs * 4),
  );
  const leaseAcquireTimeoutMs = parsePositiveIntEnv(env, "LEASE_ACQUIRE_TIMEOUT_MS", 30_000);
  const webDistDir =
    options.webDistDir ??
    env["EMBER_WEB_DIST_DIR"]?.trim() ??
    path.resolve(import.meta.dirname, "../../daemon/web-dist");

  const createDb =
    options.createDbClient ??
    ((cfg: { url: string; authToken?: string }) => createWebLibsqlClient(cfg));

  const mainClient = createDb({
    url: tursoUrl,
    ...(tursoToken ? { authToken: tursoToken } : {}),
  });
  const searchClient = searchTursoUrl
    ? createDb({
        url: searchTursoUrl,
        ...(searchTursoToken ? { authToken: searchTursoToken } : {}),
      })
    : undefined;
  const relay = options.createRelay ? options.createRelay(redisUrl) : new RedisRelay(redisUrl);

  let daemonRef: EmberVercelDaemon | null = null;
  let started = false;
  let shuttingDown = false;
  const startupDeadline = Date.now() + (options.startupLimitMs ?? DEFAULT_STARTUP_LIMIT_MS);

  const healthServer = http.createServer((req, res) => {
    if (req.url === "/health") {
      const healthy = daemonRef?.isHealthy === true;
      // Vercel kills an instance that fails its checks for half a minute, and the last deployment can
      // hold the lease for as long, or an update's migrations take longer.
      const starting = !started && Date.now() < startupDeadline;
      res.writeHead(healthy || starting ? 200 : 503, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      });
      res.end(
        JSON.stringify({
          ok: healthy,
          holder,
          generation: daemonRef?.currentLease?.generation ?? null,
          deploymentId,
          activeSockets: daemonRef?.activeSocketCount ?? 0,
          processedFrames: daemonRef?.processedFrames ?? 0,
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve, reject) => {
    healthServer.once("error", reject);
    healthServer.listen(port, "127.0.0.1", () => {
      healthServer.off("error", reject);
      resolve();
    });
  });

  const addr = healthServer.address();
  const healthPort = typeof addr === "object" && addr ? addr.port : port;

  let leaseManager: LeaseManager | null = null;
  let nodeHostRef: NodeHost | null = null;
  let shutdownFn: ((reason?: string) => Promise<{ drainMs: number }>) | null = null;

  try {
    leaseManager = new LeaseManager({
      client: mainClient,
      ...(searchClient ? { mirrorClients: [searchClient] } : {}),
      holder,
      ttlMs: leaseTtlMs,
      renewIntervalMs: leaseRenewMs,
      acquireTimeoutMs: leaseAcquireTimeoutMs,
      onLeaseLost(reason) {
        if (options.onFatalLeaseLost) {
          options.onFatalLeaseLost(reason);
          return;
        }
        console.error(`[ember:daemon] lease lost (${reason}); draining and exiting`);
        void (shutdownFn ? shutdownFn(`lease_lost:${reason}`) : Promise.resolve())
          .catch(() => {})
          .finally(() => process.exit(1));
      },
    });

    await leaseManager.start();

    await applyVercelMigrations({
      mainClient,
      ...(searchClient ? { searchClient } : {}),
      leaseManager,
      ...(options.migrations !== undefined ? { migrations: options.migrations } : {}),
      ...(options.searchMigrations !== undefined
        ? { searchMigrations: options.searchMigrations }
        : {}),
    });

    const dbDriver = new TursoDbDriver({
      mainClient,
      ...(searchClient ? { searchClient } : {}),
      leaseManager,
    });
    const doStateStore = new TursoDoStateStore(mainClient, leaseManager);
    await doStateStore.preload();

    const blobToken = env["BLOB_READ_WRITE_TOKEN"]?.trim();
    const blobStoreId = env["BLOB_STORE_ID"]?.trim();
    const oidcToken = env["VERCEL_OIDC_TOKEN"]?.trim();
    const oidcTokenUrl = env["VERCEL_OIDC_TOKEN_URL"]?.trim();
    const oidcTokenFile = env["VERCEL_OIDC_TOKEN_FILE"]?.trim();
    const blobApiUrl = env["VERCEL_BLOB_API_URL"]?.trim();
    const hasOidcBlob = Boolean(blobStoreId && (oidcToken || oidcTokenUrl || oidcTokenFile));
    if (!blobToken && !hasOidcBlob && !options.createBlobBackend) {
      throw new Error(
        "Missing required Blob credentials: set BLOB_READ_WRITE_TOKEN (or BLOB_STORE_ID with Vercel OIDC).",
      );
    }

    const readOidcTokenFile = oidcTokenFile
      ? () => {
          try {
            return readFileSync(oidcTokenFile, "utf8").trim() || undefined;
          } catch {
            return undefined;
          }
        }
      : undefined;

    const backend = options.createBlobBackend
      ? options.createBlobBackend(blobToken ?? "", blobApiUrl)
      : createSdkBlobBackend({
          ...(blobToken ? { token: blobToken } : {}),
          ...(blobStoreId ? { storeId: blobStoreId } : {}),
          ...(oidcToken ? { oidcToken } : {}),
          ...(readOidcTokenFile ? { getOidcToken: readOidcTokenFile } : {}),
          ...(blobApiUrl ? { apiUrl: blobApiUrl } : {}),
        });
    const secrets = { env, backend, client: mainClient, leaseManager };
    const sessionSecret = await resolveOrBootstrapSessionSecret(secrets);
    // Chat matters more than its push notifications, which stay off until the next start without a pair.
    const vapidKeys = await resolveOrBootstrapVapidKeys(secrets).catch((error: unknown) => {
      if (secrets.leaseManager.signal.aborted) throw error;
      console.error(
        "[ember:daemon] push notifications are off:",
        error instanceof Error ? error.message : String(error),
      );
      return null;
    });
    const files = new VercelBlobFileStore({
      backend,
      client: mainClient,
      leaseManager,
    });
    const directUploads = new VercelBlobDirectUploadPlanner({ fileStore: files });

    const assets = createAssetFetcher({ dir: webDistDir });
    const vars = {
      ...options.copyVars,
      ...collectPassthroughEnvVars(env, sessionSecret),
      ...vapidKeys,
    };
    const hostInfo = createVercelHostInfo(env["VERCEL_DASHBOARD_URL"]);

    const nodeHost = await createNodeHost({
      workerModule: options.workerModule,
      dbDriver,
      doStateStore,
      files,
      directUploads,
      assets,
      host: hostInfo,
      vars,
    });
    nodeHostRef = nodeHost;

    const daemon = new EmberVercelDaemon({
      host: nodeHost,
      relay,
      leaseManager,
      deploymentId,
    });
    daemonRef = daemon;

    await daemon.start();
    started = true;

    let shutdownPromise: Promise<{ drainMs: number }> | null = null;
    const shutdown = (reason = "shutdown"): Promise<{ drainMs: number }> => {
      if (shutdownPromise !== null) return shutdownPromise;
      shuttingDown = true;
      shutdownPromise = (async () => {
        const result = await daemon.shutdown(reason);
        await relay.close().catch(() => {});
        try {
          mainClient.close();
        } catch {
          // Ignore close errors.
        }
        if (searchClient) {
          try {
            searchClient.close();
          } catch {
            // Ignore close errors.
          }
        }
        await new Promise<void>((resolve) => {
          healthServer.closeAllConnections?.();
          healthServer.close(() => resolve());
        });
        return result;
      })();
      return shutdownPromise;
    };
    shutdownFn = shutdown;

    if (options.attachSignalHandlers !== false) {
      const onSignal = (sig: string) => {
        if (shuttingDown) return;
        console.log(`[ember:daemon] received ${sig}; draining and releasing lease`);
        void shutdown(sig)
          .then(({ drainMs }) => {
            console.log(`[ember:daemon] shutdown complete in ${drainMs}ms`);
            process.exit(0);
          })
          .catch((error) => {
            console.error(
              "[ember:daemon] shutdown error:",
              error instanceof Error ? error.message : String(error),
            );
            process.exit(1);
          });
      };
      process.on("SIGTERM", () => onSignal("SIGTERM"));
      process.on("SIGINT", () => onSignal("SIGINT"));
    }

    return {
      daemon,
      healthServer,
      healthPort,
      holder,
      shutdown,
    };
  } catch (error) {
    if (daemonRef !== null) {
      await daemonRef.shutdown("startup_failed").catch(() => {});
    } else {
      if (nodeHostRef !== null) {
        await nodeHostRef.drainWaitUntil({ timeoutMs: 2_000 }).catch(() => {});
        await nodeHostRef.dispose().catch(() => {});
      }
      if (leaseManager !== null) {
        await leaseManager.shutdown().catch(() => {});
      }
    }
    await relay.close().catch(() => {});
    try {
      mainClient.close();
    } catch {
      // Ignore close errors.
    }
    if (searchClient) {
      try {
        searchClient.close();
      } catch {
        // Ignore close errors.
      }
    }
    await new Promise<void>((resolve) => {
      healthServer.closeAllConnections?.();
      healthServer.close(() => resolve());
    });
    throw error;
  }
}
