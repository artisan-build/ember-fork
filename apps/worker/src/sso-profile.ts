import { AVATAR_BOX, isVariable, MAX_AVATAR_SIZE } from "@ember/protocol";
import type { Env } from "./env";
import { imageSize } from "./files/images";
import { byMagic } from "./files/marcel";
import type { PictureUpload } from "./files/pictures";
import type { Claims } from "./oidc";
import { groupsOf, type SsoProvider } from "./sso-provider";

// What the single sign-on provider says of someone besides who they are, which this fork of Ember keeps
// for Scalpels (scalpels.app): whether they're in the pro group the deployment's SSO_PRO_GROUP names,
// whom the Pro badge marks, and their picture, OpenID Connect's standard `picture` claim, which becomes
// their avatar until they choose one of their own. The Workspace goes by both at each sign-in and each
// hourly refresh (`Workspace.keepSsoProfile`).

/** How long the picture's address has to answer. */
const TIMEOUT_MS = 10_000;

/** The longest picture address Ember keeps. */
const MAX_PICTURE_URL_LENGTH = 2048;

/** The types an avatar's variant can be, as an uploaded one's (files/pictures.ts). */
const VARIANT_TYPES = new Set(["image/webp", "image/png", "image/jpeg"]);

/** What `claims` say of someone besides who they are: whether they're a pro, and their picture's https address, if any. */
export function ssoProfileOf(env: Env, provider: Pick<SsoProvider, "groupsClaim">, claims: Claims): { pro: boolean; picture: string | null } {
  const proGroup = env.SSO_PRO_GROUP?.trim();
  return { pro: Boolean(proGroup) && groupsOf(claims, provider.groupsClaim).includes(proGroup!), picture: pictureAddressOf(claims.picture) };
}

/** The `picture` claim, if it's an https address of a sensible length. */
function pictureAddressOf(value: unknown): string | null {
  if (typeof value !== "string" || value.length > MAX_PICTURE_URL_LENGTH || !URL.canParse(value)) return null;
  return new URL(value).protocol === "https:" ? value : null;
}

/**
 * The picture at `address`, as an uploaded avatar would be (files/pictures.ts): its file, and its
 * variant within 512×512, the picture itself where it's a WebP, PNG or JPEG that fits, or else one
 * Cloudflare Images makes. Null when it doesn't answer, is larger than an avatar may be, isn't a
 * picture Ember resizes, or nothing can make its variant.
 */
export async function pictureAt(env: Env, address: string): Promise<PictureUpload | null> {
  try {
    const response = await fetch(address, { headers: { Accept: "image/*" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!response.ok || Number(response.headers.get("Content-Length") ?? 0) > MAX_AVATAR_SIZE) return null;
    const bytes = new Uint8Array(await response.arrayBuffer());
    const contentType = byMagic(bytes) ?? "";
    if (bytes.byteLength > MAX_AVATAR_SIZE || !isVariable(contentType)) return null;
    const variant = await variantOf(env, bytes, contentType);
    return variant && { file: new File([bytes], "picture", { type: contentType }), contentType, variants: [{ box: AVATAR_BOX, ...variant }] };
  } catch (error) {
    console.warn("The single sign-on provider's picture couldn't be fetched:", error instanceof Error ? error.message : error);
    return null;
  }
}

/** The variant of a picture of `contentType`, within 512×512: itself, if it can be, or a WebP Cloudflare Images makes. */
async function variantOf(env: Env, bytes: Uint8Array, contentType: string): Promise<{ bytes: Uint8Array; contentType: string } | null> {
  if (fits(bytes, contentType)) return { bytes, contentType };
  if (!env.IMAGES) return null;
  const made = await env.IMAGES.input(new Blob([bytes]).stream())
    .transform({ width: AVATAR_BOX, height: AVATAR_BOX, fit: "scale-down" })
    .output({ format: "image/webp", anim: false });
  const variant = new Uint8Array(await new Response(made.image()).arrayBuffer());
  return fits(variant, "image/webp") && byMagic(variant) === "image/webp" ? { bytes: variant, contentType: "image/webp" } : null;
}

/** Whether `bytes`, a picture of `contentType`, can be an avatar's variant: a WebP, PNG or JPEG within 512×512. */
function fits(bytes: Uint8Array, contentType: string): boolean {
  const size = VARIANT_TYPES.has(contentType) ? imageSize(bytes, contentType) : null;
  return size !== null && size.width <= AVATAR_BOX && size.height <= AVATAR_BOX;
}
