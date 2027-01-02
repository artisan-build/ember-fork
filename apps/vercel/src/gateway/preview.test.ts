import net, { type AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import httpFunction from "../../api/http.ts";
import wsFunction from "../../api/ws.ts";
import { PREVIEW_NOTICE, isPreview } from "./preview.ts";

const PREVIEW = { VERCEL_ENV: "preview", VERCEL_TARGET_ENV: "preview" };
const PRODUCTION = { VERCEL_ENV: "production", VERCEL_TARGET_ENV: "production" };

describe("isPreview", () => {
  it.each([
    ["is one", PREVIEW, true],
    ["is one where Vercel names no target", { VERCEL_ENV: "preview" }, true],
    ["isn't one in a custom environment, which VERCEL_ENV calls one", { ...PREVIEW, VERCEL_TARGET_ENV: "staging" }, false],
    ["isn't one in production", PRODUCTION, false],
    ["isn't one off Vercel", {}, false],
  ])("%s", (_case, env, expected) => {
    expect(isPreview(env)).toBe(expected);
  });
});

// Neither has a Redis to relay to, so whatever tries fails with a 500.
describe("the Functions of a Preview", () => {
  const deployedAs = (env: Record<string, string>) => {
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  };

  beforeEach(() => deployedAs({ REDIS_URL: "", KV_URL: "" }));
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("answer a request by saying what a Preview is, and relay nothing", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const ask = () => httpFunction.fetch(new Request("https://ember-git-update.example.com/api/bootstrap"));

    deployedAs(PRODUCTION);
    expect((await ask()).status).toBe(500);
    deployedAs(PREVIEW);
    const answer = await ask();
    expect(answer.status).toBe(503);
    expect(await answer.text()).toBe(PREVIEW_NOTICE);
  });

  it("turn a connection down, and relay nothing", async () => {
    await new Promise<void>((resolve) => wsFunction.listen(0, "127.0.0.1", resolve));
    const { port } = wsFunction.address() as AddressInfo;
    const connect = () =>
      new Promise<string>((resolve, reject) => {
        let answer = "";
        const socket = net.connect(port, "127.0.0.1", () =>
          socket.write("GET /api/socket HTTP/1.1\r\nHost: ember\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n"),
        );
        socket.on("data", (data) => (answer += data));
        socket.on("close", () => resolve(answer));
        socket.on("error", reject);
      });

    try {
      deployedAs(PRODUCTION);
      expect(await connect()).toMatch(/^HTTP\/1\.1 500 /);
      deployedAs(PREVIEW);
      const answer = await connect();
      expect(answer).toMatch(/^HTTP\/1\.1 503 /);
      expect(answer).toContain(PREVIEW_NOTICE);
    } finally {
      await new Promise((resolve) => wsFunction.close(resolve));
    }
  });
});
