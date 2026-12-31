# Ember on Vercel

Runs Ember on Vercel using Fluid Compute Functions (`api/vercel-http.mjs`, `api/vercel-ws.mjs`), a
single-writer Vercel Daemon (`apps/vercel/daemon/Dockerfile`), Turso Cloud (SQLite/libSQL),
Upstash Redis, and Private Vercel Blob.

## One-click deploy

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2FNYLLON-SOFTWARE%2Fember&project-name=ember&repository-name=ember&env=EMBER_SETUP_PASSWORD&envDescription=Make%20up%20a%20setup%20password%20nobody%20would%20guess.%20Ember%20asks%20for%20it%20once%20on%20the%20setup%20page%20so%20only%20you%20can%20claim%20the%20workspace.&stores=%5B%7B%22type%22%3A%22blob%22%2C%22access%22%3A%22private%22%7D%2C%7B%22type%22%3A%22integration%22%2C%22integrationSlug%22%3A%22tursocloud%22%2C%22productSlug%22%3A%22database%22%2C%22protocol%22%3A%22storage%22%2C%22allowConnectExistingProduct%22%3Atrue%7D%2C%7B%22type%22%3A%22integration%22%2C%22integrationSlug%22%3A%22upstash%22%2C%22productSlug%22%3A%22upstash-kv%22%2C%22protocol%22%3A%22storage%22%2C%22allowConnectExistingProduct%22%3Atrue%7D%5D)

The Deploy Button provisions (or connects existing) Private Vercel Blob, Turso Cloud, and Upstash
Redis stores inline and only asks for `EMBER_SETUP_PASSWORD`.
[Deploying to Vercel](../../docs/self-hosting.md#deploying-to-vercel) goes through its form, and says
what's different there from Ember on Cloudflare.

> **Plan note:** Vercel Daemons is available on all plans, but `vercel.json` sets
> `maxDuration: 800` on `api/vercel-ws.mjs` and runs a continuous `1Gi` Daemon instance, which
> requires **Vercel Pro** (Hobby caps Functions at 300 s and Daemons at 420 GB-hours/month).
> Choose `iad1` / US East regions for Turso and Upstash to match `vercel.json`, new stores rather than
> another Ember's, and Upstash's **Fixed 250MB** plan, as [What it costs](../../docs/self-hosting.md#on-vercel)
> says.

## Environment variables

| Variable | Source | Notes |
|---|---|---|
| `EMBER_SETUP_PASSWORD` | Prompted in wizard | Password required once on Ember's first-run setup page. |
| `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN` | Turso Cloud Marketplace | Auto-injected; Ember runs migrations automatically on Daemon boot. |
| `REDIS_URL` (or `KV_URL`) | Upstash Redis Marketplace | Auto-injected (`KV_URL` is accepted automatically as a fallback). |
| `BLOB_STORE_ID` + Vercel OIDC | Private Vercel Blob | Auto-injected (`VERCEL_OIDC_TOKEN` in Functions, `VERCEL_OIDC_TOKEN_FILE` in Daemon). `BLOB_READ_WRITE_TOKEN` is also supported if running outside Vercel. |
| `SESSION_SECRET` | Optional | Auto-generated (32 random bytes) and persisted in Private Vercel Blob (`__system/session-secret`) on first boot when omitted. Set explicitly to override. |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` | Optional | The key pair for push notifications. Auto-generated and persisted in Private Vercel Blob (`__system/vapid-keys`) on first boot when both are omitted. Set both to override. |
| `GITHUB_REPOSITORY`, `GIT_BRANCH`, `UPDATE_WORKFLOW`, `BETA_WORKFLOW` | Optional | The copy General's release card links to, the branch it deploys, and whether it has Ember's update workflows. A production build from GitHub fills them in. |

## Updating

The button copies Ember's `main`, without its workflows. Add Update Ember's to your copy, as
[Updating](../../docs/self-hosting.md#updating) says, and each of Ember's releases comes to it as a
pull request, whose merge into the copy's `main` deploys it. Until it's there, a production build's log
has a link that opens GitHub's editor with it filled in.

Each production deployment replaces the Daemon, and only one runs at a time. For the two to four
seconds between them, tabs lose their connection and get it back by themselves, and whatever else is
asked of Ember waits for the new one.
