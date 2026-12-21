# AYIN production deployment on AWS + CloudPanel

AYIN V1 uses the existing AWS EC2 host as the application infrastructure. CloudPanel/Nginx, Next.js, NestJS, PM2 and PostgreSQL run on that host under AYIN-specific boundaries. Cloudflare R2 is the only required external storage service and the only home for creator media objects.

This runbook intentionally preserves the zero-additional-service launch architecture from the Master Plan, `docs/ARCHITECTURE.md`, and ADR-008. AWS RDS, Cloudflare Stream, Workers, a separate cache service, transcoding, HLS/FAST infrastructure and other paid runtime services are not launch dependencies.

## Production topology

- `https://ayin.stream` -> CloudPanel/Nginx -> Next.js web/PWA on `127.0.0.1:3000`.
- `https://api.ayin.stream` -> CloudPanel/Nginx -> NestJS API on `127.0.0.1:4000`.
- PostgreSQL -> local EC2 service on `127.0.0.1:5432`, never publicly exposed.
- `https://media.ayin.stream` -> Cloudflare R2 delivery layer, never the EC2 application host.
- Creator video bytes travel browser -> R2 directly and never pass through Node, Nginx, EBS or PostgreSQL.
- Studio and Admin remain routes of the main web application (`/studio`, `/admin`).

The Node and PostgreSQL ports must remain bound to loopback. Only CloudPanel/Nginx should reach ports 3000 and 4000; only local AYIN application/migration processes should reach PostgreSQL.

## Required server software

The repository pins the application runtime in `.nvmrc` and `package.json`. A production release refuses to proceed when the server Node version differs from `.nvmrc`.

Verify:

```bash
node -v
corepack --version
git --version
pm2 -v
curl --version
flock --version
psql --version
```

For the zero-budget launch, PostgreSQL Server 16 or newer runs locally on the EC2 host. The repository contains an idempotent bootstrap at:

```text
deploy/postgres/bootstrap-local-production.sh
```

It installs the distribution PostgreSQL packages when needed, forces the server to `127.0.0.1:5432`, requires PostgreSQL 16+, creates database `ayin` and role `ayin_app`, generates a random database password without printing it, validates a real password-authenticated connection, and writes `/home/ayin/env/database.env` with mode `600`.

## Server filesystem

Use the dedicated AYIN account and keep releases separate from secrets:

```text
/home/ayin/htdocs/releases/     immutable release directories
/home/ayin/htdocs/current       symlink to the active release
/home/ayin/env/database.env     local PostgreSQL connection generated on-server
/home/ayin/env/web.env          public/build-time web settings
/home/ayin/env/api.env          server-only production settings and secrets
/home/ayin/.deploy.lock         deployment concurrency lock
```

Environment files must be readable only by their owner:

```bash
chmod 600 /home/ayin/env/database.env
chmod 600 /home/ayin/env/web.env
chmod 600 /home/ayin/env/api.env
```

The production validator rejects broader group/other permissions for the files it consumes.

## Production environment files

Start from:

- `deploy/env/web.env.example`
- `deploy/env/api.env.example`

Do not commit real values.

### Web environment

The production web build requires:

```text
NODE_ENV=production
NEXT_PUBLIC_API_BASE_URL=https://api.ayin.stream
NEXT_PUBLIC_MEDIA_BASE_URL=https://media.ayin.stream
```

`NEXT_PUBLIC_*` values are embedded into browser-accessible code during `next build`. Passwords, private keys, tokens, R2 credentials and all other secrets are forbidden from `web.env`.

### Trusted country at server runtime

Web country forwarding is disabled by default through a separate rollout gate,
`AYIN_WEB_REGION_FORWARDING`. `api.env` is the sole production source for this
gate, `AYIN_TRUST_CLOUDFLARE_REGION`, and the purpose-specific
`AYIN_INTERNAL_EDGE_TOKEN`. Both flags accept absent/empty/`false`, or explicitly
`true`. A configured token must use 32–256 header-safe characters; provision at
least 32 random bytes encoded as hex or base64url. Do not reuse authentication,
R2, or other application credentials.

Only `AYIN_WEB_REGION_FORWARDING=true` with API country trust enabled and a valid
token allows PM2 to inject that token and `AYIN_TRUST_CLOUDFLARE_REGION=true` into
the Web **server runtime**. With the gate off, Web receives an empty token and
`false`, even when legacy API-only trust and a token are configured. API-only
trust without a token remains supported while Web forwarding is off. Enabling
the Web gate without API trust or a valid token fails environment validation.
Validation runs before Corepack or shared FFmpeg preparation, as well as before
database migrations, release switching, or process activation.

Only those two allowlisted runtime keys are shared with Web. The rollout gate
stays in `api.env`; none is supplied to the immutable CI Web build, included in
its public build manifest, or placed in `web.env`. The helper is `server-only`.
Its fixed server-hop marker has no authority; absent or invalid credentials keep
the viewer country unknown even if the API also receives a Cloudflare header for
the Web server's egress address. The API never upgrades partial internal context
through that fallback. Token-bearing API fetches reject HTTP redirects.

For a code-only rollout, keep the new Web gate absent/empty/`false`. The
configuration summary can verify that file state without exposing credentials;
legacy API settings do not silently opt Web into forwarding. Live API trust and
ingress remain separate facts that repository defaults cannot establish.

Activation is a separate operator step after deploying with Web forwarding off:

1. Verify both `ayin.stream` and `api.ayin.stream` ingress. Cloudflare must supply
   the IP-geolocation country header, and the origin must authenticate the edge
   or sanitize/strip that header on untrusted ingress. Proxied DNS, a `loc` value
   in `/cdn-cgi/trace`, and Full/Full (strict) TLS alone do not prove authenticated
   origin access. The reference Nginx snippets do not establish that guarantee.
   See Cloudflare's [IP geolocation forwarding](https://developers.cloudflare.com/network/ip-geolocation/)
   and [authenticated origin explanation](https://developers.cloudflare.com/ssl/origin-configuration/authenticated-origin-pull/explanation/).
2. After that boundary is proved, provision the dedicated token only in the
   private `api.env` and set both `AYIN_TRUST_CLOUDFLARE_REGION=true` and
   `AYIN_WEB_REGION_FORWARDING=true`. Activate both Web and API through the
   existing controlled deployment/PM2 lifecycle. Do not copy
   the full API environment to Web or change a video's territory policy to test
   configuration.
3. Verify ordinary public channel, playlist, and playback requests from an
   actually permitted viewer location, and verify denial from an unpermitted or
   unknown location. Keep the existing publication, Kids, rights-expiry and media
   boundaries intact. A missing or mismatched runtime token must still deny
   restricted server-rendered results.

Successful environment validation emits only five allowlisted booleans under
`Region configuration (not ingress verification)`: Cloudflare trust enabled,
internal token configured, Web forwarding opted in, runtime country forwarding configured, and
`ingressVerified=false`. This describes the validated **files**, not the running
PM2 environment or a proven ingress boundary. It prints no credential, hash, or
environment dump. Public health/readiness and the public edge workflow do not
prove regional availability. Do not claim activation from those checks alone.

### API environment

Production must set at least:

```text
NODE_ENV=production
APP_ENV=production
API_HOST=127.0.0.1
PORT=4000
CORS_ORIGIN=https://ayin.stream
WEB_ORIGIN=https://ayin.stream
DATABASE_URL=postgresql://ayin_app:...@127.0.0.1:5432/ayin?schema=public
AUTH_TOKEN_SECRET=...
PAYOUT_DATA_ENCRYPTION_KEY=...
ANALYTICS_HASH_SALT=...
ANALYTICS_ROLLUP_INTERVAL_MS=300000
ANALYTICS_RETENTION_DAYS=400
R2_ACCOUNT_ID=...
R2_BUCKET=...
R2_ACCESS_KEY_ID=...
R2_SECRET_ACCESS_KEY=...
UPLOAD_SESSION_SECRET=...
```

Generate independent secrets on the server. For example:

```bash
openssl rand -hex 32
openssl rand -base64 32
```

`PAYOUT_DATA_ENCRYPTION_KEY` must decode to exactly 32 bytes. The auth, analytics and upload-session secrets must be at least 32 characters and should be independently generated.

The local PostgreSQL URL intentionally does not use `sslmode=require`: the TCP connection never leaves loopback on the same host. PostgreSQL must not listen on the public interface and port `5432` must not be opened in the EC2 Security Group.

## R2 fail-closed production behavior

Production startup requires a complete R2 configuration. AYIN deliberately refuses to fall back to development storage when `APP_ENV=production`.

All four credentials must be supplied together:

```text
R2_ACCOUNT_ID
R2_BUCKET
R2_ACCESS_KEY_ID
R2_SECRET_ACCESS_KEY
```

`UPLOAD_SESSION_SECRET` is also mandatory in production. R2 credentials remain server-only and must never be copied to `web.env` or exposed as `NEXT_PUBLIC_*` values.

Before public launch verify the live bucket configuration:

- CORS permits only required AYIN origins/methods/headers;
- presigned URLs use short expirations;
- credentials are least privilege;
- abandoned/multipart objects have an appropriate lifecycle policy;
- object completion validates expected metadata/size;
- `media.ayin.stream` delivers directly from R2 rather than EC2;
- HTTP range requests work for progressive MP4 playback.

## Production environment preflight

Every release automatically runs:

```bash
node deploy/validate-production-env.cjs /home/ayin/env/web.env /home/ayin/env/api.env
```

It validates file permissions, production modes, HTTPS origins, PostgreSQL URL shape, required secrets, payout-key length, complete R2 settings and GAM safety settings. Deployment stops before package installation, build or database migration if validation fails.

The parser reads env values literally instead of shell-sourcing them, so characters such as `$` and `#` in secrets are not expanded by the shell.

## CloudPanel / Nginx

CloudPanel remains the source of truth for live vhosts and certificates. The two application reverse proxies are:

```text
ayin.stream      -> http://127.0.0.1:3000
api.ayin.stream  -> http://127.0.0.1:4000
```

Reference snippets live in:

- `deploy/nginx/ayin.stream.conf.example`
- `deploy/nginx/api.ayin.stream.conf.example`

Media uploads are direct-to-R2, so do not raise API body limits to accommodate video files.

The API trusts only the local Nginx hop for forwarded client addresses. When Cloudflare proxying is enabled, configure CloudPanel/Nginx real-IP handling using Cloudflare's published proxy ranges before depending on application IP rate limiting. Do not make Fastify blindly trust arbitrary forwarding headers.

## First deployment

The default repository URL is public HTTPS:

```text
https://github.com/eltx1/ayin.git
```

Deploy only an exact reviewed Git commit SHA. GitHub Actions bootstraps the trusted `deploy/release.sh` to a brand-new host, so the first deployment does not require an existing `/home/ayin/htdocs/current` symlink.

## What release.sh guarantees

`deploy/release.sh` performs the following sequence:

1. validates arguments and required server commands;
2. takes an exclusive AYIN deployment lock;
3. clones and checks out the exact requested commit;
4. verifies the server Node version exactly matches `.nvmrc`;
5. validates production environment files and permissions;
6. activates the pinned pnpm version and prepares the checksum-verified FFmpeg runtime;
7. installs the frozen lockfile and generates Prisma;
8. builds shared packages;
9. builds the API using only `api.env`;
10. verifies and installs the exact quality-run Web artifact, including SHA256, source SHA, runtime/lockfile identity, and public build settings from `web.env`;
11. applies forward PostgreSQL migrations only after the API build and Web artifact validation succeed;
12. atomically switches `/home/ayin/htdocs/current`;
13. starts/reloads PM2;
14. checks web liveness and database-backed API readiness;
15. restores the previous application release automatically if activation/health checks fail.

Application rollback never automatically reverses database migrations.

### CI-built Web releases

Next.js compilation runs in the quality-gate runner, never on the shared production host.
The quality workflow builds with `NODE_ENV=production`,
`NEXT_PUBLIC_API_BASE_URL=https://api.ayin.stream`, and
`NEXT_PUBLIC_MEDIA_BASE_URL=https://media.ayin.stream`. It packages the complete `.next` runtime
output (excluding build cache), installs it into a separate exact-SHA checkout, and checks startup,
representative routes, production headers and a built static asset. Only then does it retain
`ayin-web-build-<sha>` for 30 days.

The deployment workflow downloads only that artifact from the successful main-push quality run
already bound to the requested SHA. GitHub artifact digest verification is fail-closed; a second
SHA256 binds the runner-to-host transfer. The installer rejects invalid archives, paths outside
`.next`, links/special files, duplicate or missing members, oversized content, different source SHA,
Node/Next/platform/architecture/lockfile, dirty checkouts, and mismatched public build settings.
It refuses to overwrite an existing `.next` directory. API compilation, Prisma generation and
frozen target-side dependency installation remain unchanged, avoiding native dependency transfers.

The required release invocation is now:

```bash
bash deploy/release.sh <full-git-sha> </absolute/path/web-build.tar.gz> <sha256>
```

There is no server-build fallback. Missing/expired artifacts require a new successful quality run
for the exact main SHA. Do not promote an older test-origin build or compensate by recompiling Web
on an overloaded production host.

The manifest also compares optional `NEXT_PUBLIC_SITE_URL`, `NEXT_PUBLIC_WEB_BASE_URL`, and
`NEXT_PUBLIC_GOOGLE_SITE_VERIFICATION` settings. They are currently absent from the CI build profile;
a configured target-side value fails closed rather than silently changing SEO or verification.
If these settings are intentionally configured later, update and test the CI profile and smoke env
together. Unknown `NEXT_PUBLIC_*` inputs are rejected. Production API secrets are never needed by
the CI Web build or artifact.

Resource incidents are independent operational gates: investigate degraded readiness or memory/I/O
pressure before activating another release. Exit 137 indicates a killed process but does not itself
identify an OOM victim. Never alter shared-host memory, swap, other applications or security settings
as an implicit deployment workaround.

## PM2 process isolation

`deploy/ecosystem.config.cjs` loads each environment file independently:

- `ayin-web` receives `web.env` plus only the two runtime country keys described above from `api.env`, and listens on `127.0.0.1:3000`.
- `ayin-api` receives only `api.env` and listens on `127.0.0.1:4000`.
- `ayin-analytics-worker` receives `api.env` and runs scheduled UTC analytics rollup/reconciliation plus retention cleanup.
- `ayin-warehouse-worker` receives `api.env` and runs the provider-neutral incremental export boundary. With the built-in disabled adapter it performs no database export and requires no external warehouse.
- `ayin-media-worker` receives `api.env` and runs media/privacy background processing. Media claims are PostgreSQL-leased and horizontally safe; see `docs/MEDIA_WORKER_SCALING.md` for per-process concurrency, worker registry metadata, lease recovery and multi-host requirements.

API/worker credentials remain isolated from the Web process except for the purpose-specific internal country-context token. After the first successful deployment enable PM2 startup persistence for the AYIN user and verify a controlled server reboot.

## Health and readiness

- `GET /health` checks API process liveness and intentionally does not require PostgreSQL.
- `GET /ready` performs a minimal database-backed readiness check and returns `503` without exposing database details when PostgreSQL is unavailable.

Production release acceptance uses:

```bash
curl --fail http://127.0.0.1:3000/
curl --fail http://127.0.0.1:4000/health
curl --fail http://127.0.0.1:4000/ready
```

Also verify listeners:

```bash
ss -lntp
```

Expected application/database listeners are loopback-only. Ports `3000`, `4000` and `5432` must never be public listeners.

## Production operating dashboard

Task 87 consolidates product, media, infrastructure, advertising, revenue, cost and alert evidence in Admin → Operations. Cost inputs remain provider-neutral/manual until a real billing adapter exists, and unavailable backup/synthetic/provider facts are never silently reported as green. See `docs/TASK87_OPERATIONS_DASHBOARD.md` and `docs/PRODUCTION_OPERATING_MODEL_TASKS_39_87.md`.

## PostgreSQL traffic scaling

Task 86 keeps a single PostgreSQL primary as the current topology, adds bounded per-service pools and query-plan-backed indexes, and defines measured promotion criteria for larger resources/replicas/specialized stores. See `docs/POSTGRES_SCALING.md`. Operators can inspect live connection pressure and optional `pg_stat_statements` timings at `GET /admin/observability/postgres`.

## PostgreSQL backup / recovery gate

Local PostgreSQL is the zero-budget launch topology, but local-only backups are not sufficient recovery protection. Before production data is at risk:

- define RPO and RTO;
- automate logical backups and, when justified, WAL-based recovery;
- keep at least one recoverable copy off the EC2/EBS host;
- the already-approved Cloudflare R2 account may hold encrypted database backups under separate least-privilege credentials/prefix or bucket, avoiding a new runtime service;
- verify a real restore into an isolated database before calling backup readiness complete;
- capture a recoverable point before migrations carrying material data risk.

A successful backup command is not proof that recovery works. Restore testing is the acceptance criterion.

## Google Ad Manager safety

Keep:

```text
GAM_TEST_MODE=1
GAM_PRODUCTION_ENABLED=0
```

until real production identifiers are available. The environment validator refuses production GAM enablement when required network/ad-unit fields are blank or test mode remains enabled. Do not guess identifiers.

## Cloudflare phase

Cloudflare DNS/proxy/WAF is an edge layer around the existing EC2 application. It does not introduce Workers, Stream or another application runtime.

When enabling it:

- use Full (strict) TLS with a valid origin certificate path;
- configure Cloudflare real-client-IP handling in Nginx;
- add WAF/rate limits for auth, Admin, finance and abuse-sensitive routes;
- keep 3000/4000/5432 private;
- preserve direct-to-R2 media delivery;
- `media.ayin.stream` belongs to R2 and must never be rewritten to the EC2 origin.

## CI/CD

`.github/workflows/database.yml` validates deployment helpers, local-PostgreSQL bootstrap syntax and a production-env preflight fixture in addition to formatting, audit, lint, typecheck, tests, integration tests, migrations and production builds.

`.github/workflows/deploy.yml` runs after a successful main-push quality gate or an explicit dispatch. It accepts only an exact SHA that is proven to have a successful `Task quality gates` run on `main` and its retained production Web artifact, uses the dedicated AYIN SSH key, verifies the pinned server fingerprint and refuses a deployment account that can write to `/home/horusapp`.

`.github/workflows/cloudflare-production.yml` performs read-only public web, API health/readiness and media HTTPS verification after successful production deployment or manual dispatch. It has no Cloudflare API token and does not invoke the historical edge-sync or R2-bootstrap scripts. Existing operator-managed security, bot, DNS, TLS, CORS and lifecycle settings are therefore preserved during releases. Its version 4 proof records endpoint verification only, not configuration synchronization. Initial provisioning or later configuration changes remain separate explicitly authorized operations; `media.ayin.stream` belongs to R2 and must never be pointed at the application host.

After the first controlled deployment, end-to-end verification and rollback test succeed, automation may be enabled without changing the application architecture.

### AYIN release retention and storage evidence

Use `node deploy/audit-storage.cjs` as the AYIN account for a read-only local inventory.
It prints the live release name, complete and incomplete build counts, free bytes on
the release volume, scratch file counts and logical bytes, backup configuration
presence, local timer state and the latest local backup status if present.
The count of complete builds checks detached HEAD, the Web build ID, the API and
three worker entry points. It is a filesystem check only. Verify startup separately.
Missing files or a cache-only directory do not consume any of the five reserved slots.
The command queries systemd locally and does not start, enable or install services.
It never invokes Git fetch, a cleanup operation, a DB connection or Cloudflare.
A sealed attempt has finished local work. It can still have an active DB lease.
Unverified, skipped or unmarked paths require investigation. The latest backup
status alone cannot establish that the backup is restorable.

The production release script records build output before activation. A fresh
directory is reserved exclusively. A collision stops the deployment. After the
switch, a failed activation restores the prior application without rotating
older versions. The database stays on its forward migration path.

Retirement of older releases is **off by default**. Only after operator approval,
the dedicated AYIN account can opt in with a private, regular, single-link file
`/home/ayin/.ayin-release-retention` (mode 0600) containing exactly
`enable-v1-keep-5`. A different value disables retirement. No deployment
creates the opt-in. The ordinary cleanup of a failed, newly created build and
the media worker's own scratch cleanup have separate lifecycles.

After a successful update, while still holding the deployment lock, the hook
checks the active revision, web response, API, database, R2 configuration and
matching media-worker heartbeat. It protects all incomplete directories, the
five newest builds with the required files and
follows the current build's recorded chain of up to four previous deployments.
Rollback links, mounts, same-account process references, unexpected files, edited
sources, missing records and unverified history retain a directory. Runtime
image-cache entries matching Next's image format are allowed. Next.js keeps incremental
fetch and route caches in its bounded memory cache. Public ad layout revalidation
still runs every minute. The CI smoke test compares the release inventory before
and after viewer requests including the web manifest and robots.txt. Inactive builds
are checked against a full, non-shallow private Git recovery mirror and their
recorded generated-file digest. Up to three verified older builds may retire
per successful deployment. A maintenance failure leaves the healthy app online.
A protected release can keep the count above five. Inspect warnings and free space.

Legacy builds without a record are excluded from automatic retirement. For a
separately approved maintenance review, `python3 -I deploy/retain-releases.py --preview`
updates the local Git mirror and writes a plan, without removing builds. Check
the printed names and inspect legacy build contents before approving any batch.
An approved manual batch requires the opt-in, an active recorded release and the
matching `--apply --batch <fingerprint> --limit 20` arguments. The plan binds
the active release, candidate identities and generated contents. Re-preview
after changes. Keep this command out of unattended jobs.

The recovery mirror preserves source history. Immediate rollback uses the
protected deployed trees. Recovery of older builds may require a rebuild and
new checks once CI artifacts expire. Keep encrypted PostgreSQL restore drills,
media recovery, environment files and backup storage independent from rotation.
