import { handleFetchRequest, plainResponse } from "../src/gateway/fetch-bridge.ts";
import { EmberHttpGateway } from "../src/gateway/http-gateway.ts";
import { PREVIEW_NOTICE, isPreview } from "../src/gateway/preview.ts";
import { RedisRelay, resolveRedisUrl } from "../src/relay/redis-relay.ts";

let gateway: EmberHttpGateway | null = null;

function getGateway(): EmberHttpGateway {
  if (gateway !== null) return gateway;
  const redisUrl = resolveRedisUrl(process.env);
  const relay = new RedisRelay(redisUrl);
  const blobToken = process.env["BLOB_READ_WRITE_TOKEN"]?.trim();
  const extraBlobOrigin = process.env["VERCEL_BLOB_API_URL"]?.trim();
  const allowedBlobOrigins = extraBlobOrigin
    ? ["https://*.blob.vercel-storage.com", "https://vercel.com", new URL(extraBlobOrigin).origin]
    : undefined;

  gateway = new EmberHttpGateway({
    relay,
    ...(blobToken ? { blobToken } : {}),
    ...(allowedBlobOrigins ? { allowedBlobOrigins } : {}),
  });
  return gateway;
}

export default {
  async fetch(request: Request): Promise<Response> {
    if (isPreview(process.env)) return plainResponse(PREVIEW_NOTICE, 503);
    try {
      return await handleFetchRequest(getGateway(), request);
    } catch (error) {
      console.error(
        "[ember:http-gateway] unhandled error:",
        error instanceof Error ? error.message : String(error),
      );
      return plainResponse("Internal Server Error", 500);
    }
  },
};
