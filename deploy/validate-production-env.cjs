"use strict";

const { assertPrivateFilePermissions, loadEnvFile } = require("./env-file.cjs");

const [webEnvPath, apiEnvPath] = process.argv.slice(2);

if (!webEnvPath || !apiEnvPath) {
  console.error("usage: node deploy/validate-production-env.cjs <web.env> <api.env>");
  process.exit(64);
}

const failures = [];

function fail(message) {
  failures.push(message);
}

function requireValue(env, key, scope) {
  const value = env[key]?.trim();
  if (!value) {
    fail(`${scope}: ${key} is required`);
    return null;
  }
  return value;
}

function requireExact(env, key, expected, scope) {
  const value = requireValue(env, key, scope);
  if (value !== null && value !== expected) {
    fail(`${scope}: ${key} must be ${expected}`);
  }
}

function requireHttpsUrl(env, key, scope, originOnly = false) {
  const value = requireValue(env, key, scope);
  if (value === null) return null;

  try {
    const url = new URL(value);
    if (url.protocol !== "https:") {
      fail(`${scope}: ${key} must use https://`);
    }
    if (originOnly && (url.pathname !== "/" || url.search || url.hash)) {
      fail(`${scope}: ${key} must be an origin without a path, query, or fragment`);
    }
    return url;
  } catch {
    fail(`${scope}: ${key} must be a valid URL`);
    return null;
  }
}

function requireMinimumLength(env, key, minimum, scope) {
  const value = requireValue(env, key, scope);
  if (value !== null && value.length < minimum) {
    fail(`${scope}: ${key} must be at least ${minimum} characters`);
  }
}

function requireOptionalIntegerRange(env, key, minimum, maximum, scope) {
  const raw = env[key]?.trim();
  if (!raw) return;
  if (!/^\d+$/.test(raw)) {
    fail(`${scope}: ${key} must be an integer between ${minimum} and ${maximum}`);
    return;
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    fail(`${scope}: ${key} must be an integer between ${minimum} and ${maximum}`);
  }
}

function requirePostgresUrl(env, key, scope) {
  const value = requireValue(env, key, scope);
  if (value === null) return;
  try {
    const url = new URL(value);
    if (!["postgresql:", "postgres:"].includes(url.protocol) || !url.hostname) {
      fail(`${scope}: ${key} must be a valid PostgreSQL connection URL`);
    }
  } catch {
    fail(`${scope}: ${key} must be a valid PostgreSQL connection URL`);
  }
}

function requireBase64Bytes(env, key, byteLength, scope) {
  const value = requireValue(env, key, scope);
  if (value === null) return;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    fail(`${scope}: ${key} must be valid base64`);
    return;
  }
  if (Buffer.from(value, "base64").length !== byteLength) {
    fail(`${scope}: ${key} must decode to exactly ${byteLength} bytes`);
  }
}

let webEnv;
let apiEnv;
try {
  assertPrivateFilePermissions(webEnvPath);
  assertPrivateFilePermissions(apiEnvPath);
  webEnv = loadEnvFile(webEnvPath);
  apiEnv = loadEnvFile(apiEnvPath);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(78);
}

requireExact(webEnv, "NODE_ENV", "production", "web.env");
const webApiUrl = requireHttpsUrl(webEnv, "NEXT_PUBLIC_API_BASE_URL", "web.env");
requireExact(webEnv, "NEXT_PUBLIC_MEDIA_BASE_URL", "https://media.ayin.stream", "web.env");
const scratch = apiEnv.MEDIA_PROCESSING_WORKDIR?.trim();
if (scratch) {
  const path = require("node:path");
  const location = path.resolve(scratch);
  const protectedRoots = [
    "/home/ayin/htdocs",
    "/home/ayin/env",
    "/home/ayin/backup-runtime",
    "/home/ayin/backup-status",
    "/home/ayin/.release-sources.git",
    "/var/lib/postgresql",
  ];
  if (
    !path.isAbsolute(scratch) ||
    location === "/" ||
    location === "/tmp" ||
    protectedRoots.some(
      (root) =>
        location === root || location.startsWith(root + "/") || root.startsWith(location + "/"),
    )
  )
    fail(
      "api.env: MEDIA_PROCESSING_WORKDIR must be a dedicated absolute path outside deployments, secrets, databases and backups",
    );
}

for (const [key, value] of Object.entries(webEnv)) {
  if (value && /(?:SECRET|PASSWORD|TOKEN|PRIVATE_KEY|ACCESS_KEY)/i.test(key)) {
    fail(`web.env: ${key} looks secret and must not be exposed to the browser process`);
  }
}

const regionTrust = apiEnv.AYIN_TRUST_CLOUDFLARE_REGION;
if (regionTrust && !["false", "true"].includes(regionTrust)) {
  fail("api.env: AYIN_TRUST_CLOUDFLARE_REGION must be false or true");
}
const webRegionForwarding = apiEnv.AYIN_WEB_REGION_FORWARDING;
if (webRegionForwarding && !["false", "true"].includes(webRegionForwarding)) {
  fail("api.env: AYIN_WEB_REGION_FORWARDING must be false or true");
}
const internalEdgeToken = apiEnv.AYIN_INTERNAL_EDGE_TOKEN || "";
if (
  internalEdgeToken &&
  (internalEdgeToken.length < 32 ||
    internalEdgeToken.length > 256 ||
    !/^[A-Za-z0-9._~+/-]+={0,2}$/.test(internalEdgeToken))
) {
  fail("api.env: AYIN_INTERNAL_EDGE_TOKEN must contain 32-256 header-safe token characters");
}
if (webRegionForwarding === "true") {
  if (regionTrust !== "true") {
    fail("api.env: AYIN_WEB_REGION_FORWARDING=true requires AYIN_TRUST_CLOUDFLARE_REGION=true");
  }
  if (!internalEdgeToken) {
    fail("api.env: AYIN_WEB_REGION_FORWARDING=true requires AYIN_INTERNAL_EDGE_TOKEN");
  }
}

requireExact(apiEnv, "NODE_ENV", "production", "api.env");
requireExact(apiEnv, "APP_ENV", "production", "api.env");
requireExact(apiEnv, "API_HOST", "127.0.0.1", "api.env");
requireExact(apiEnv, "PORT", "4000", "api.env");
const corsOrigin = requireHttpsUrl(apiEnv, "CORS_ORIGIN", "api.env", true);
const webOrigin = requireHttpsUrl(apiEnv, "WEB_ORIGIN", "api.env", true);
requirePostgresUrl(apiEnv, "DATABASE_URL", "api.env");
requireMinimumLength(apiEnv, "AUTH_TOKEN_SECRET", 32, "api.env");
requireBase64Bytes(apiEnv, "PAYOUT_DATA_ENCRYPTION_KEY", 32, "api.env");
requireMinimumLength(apiEnv, "ANALYTICS_HASH_SALT", 32, "api.env");
requireMinimumLength(apiEnv, "UPLOAD_SESSION_SECRET", 32, "api.env");
requireOptionalIntegerRange(apiEnv, "MEDIA_PROCESSING_FFPROBE_TIMEOUT_SECONDS", 10, 600, "api.env");
requireOptionalIntegerRange(
  apiEnv,
  "MEDIA_PROCESSING_FFMPEG_TIMEOUT_SECONDS",
  60,
  86_400,
  "api.env",
);
requireOptionalIntegerRange(
  apiEnv,
  "MEDIA_PROCESSING_R2_METADATA_TIMEOUT_SECONDS",
  10,
  600,
  "api.env",
);
requireOptionalIntegerRange(
  apiEnv,
  "MEDIA_PROCESSING_R2_TRANSFER_TIMEOUT_SECONDS",
  300,
  86_400,
  "api.env",
);

for (const key of ["R2_ACCOUNT_ID", "R2_BUCKET", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"]) {
  requireValue(apiEnv, key, "api.env");
}

if (corsOrigin && webOrigin && corsOrigin.origin !== webOrigin.origin) {
  fail("api.env: CORS_ORIGIN and WEB_ORIGIN must match for cookie-session CSRF protection");
}

if (webApiUrl && !webApiUrl.pathname.endsWith("/")) {
  // A path is supported by the client, but production currently expects the API at the origin root.
  fail("web.env: NEXT_PUBLIC_API_BASE_URL must not include an API path prefix");
}

const muxFlag = apiEnv.MUX_LIVE_PRODUCTION_ENABLED?.trim();
if (muxFlag && !["0", "1"].includes(muxFlag)) {
  fail("api.env: MUX_LIVE_PRODUCTION_ENABLED must be 0 or 1");
}
const muxKeys = ["MUX_TOKEN_ID", "MUX_TOKEN_SECRET", "MUX_WEBHOOK_SIGNING_SECRET"];
const muxConfiguredCount = muxKeys.filter((key) => Boolean(apiEnv[key]?.trim())).length;
if (muxConfiguredCount > 0 && muxConfiguredCount !== muxKeys.length) {
  fail("api.env: Mux control-plane credentials must be configured together");
}
if (muxFlag === "1") {
  for (const key of muxKeys) {
    requireValue(apiEnv, key, "api.env");
  }
}

const linearFlag = apiEnv.LINEAR_COMPUTE_ENABLED?.trim();
if (linearFlag && !["0", "1"].includes(linearFlag)) {
  fail("api.env: LINEAR_COMPUTE_ENABLED must be 0 or 1");
}
requireOptionalIntegerRange(apiEnv, "LINEAR_SEGMENT_DURATION_SECONDS", 1, 10, "api.env");
requireOptionalIntegerRange(apiEnv, "LINEAR_RECONCILE_INTERVAL_SECONDS", 5, 300, "api.env");
requireOptionalIntegerRange(apiEnv, "LINEAR_MAX_RECOVERY_ATTEMPTS", 0, 10, "api.env");
if (linearFlag === "1") {
  const linearPublicBaseUrl = requireHttpsUrl(apiEnv, "LINEAR_PUBLIC_BASE_URL", "api.env");
  const linearOutputRoot = requireValue(apiEnv, "LINEAR_OUTPUT_ROOT", "api.env");
  if (linearPublicBaseUrl) {
    const normalizedPath = linearPublicBaseUrl.pathname.replace(/\/+$/, "");
    if (normalizedPath !== "/public/linear") {
      fail("api.env: LINEAR_PUBLIC_BASE_URL must end at /public/linear");
    }
  }
  if (linearOutputRoot && !linearOutputRoot.startsWith("/")) {
    fail("api.env: LINEAR_OUTPUT_ROOT must be an absolute filesystem path");
  }
}

const linearSsaiFlag = apiEnv.LINEAR_SSAI_ENABLED?.trim();
if (linearSsaiFlag && !["0", "1"].includes(linearSsaiFlag)) {
  fail("api.env: LINEAR_SSAI_ENABLED must be 0 or 1");
}
const linearSsaiKillSwitch = apiEnv.LINEAR_SSAI_KILL_SWITCH?.trim();
if (linearSsaiKillSwitch && !["0", "1"].includes(linearSsaiKillSwitch)) {
  fail("api.env: LINEAR_SSAI_KILL_SWITCH must be 0 or 1");
}
requireOptionalIntegerRange(apiEnv, "LINEAR_SSAI_BREAK_DURATION_SECONDS", 5, 180, "api.env");
if (linearSsaiFlag === "1") {
  if (linearFlag !== "1") {
    fail("api.env: LINEAR_SSAI_ENABLED=1 requires LINEAR_COMPUTE_ENABLED=1");
  }
  const breakDurationRaw = requireValue(apiEnv, "LINEAR_SSAI_BREAK_DURATION_SECONDS", "api.env");
  const segmentDuration = Number(apiEnv.LINEAR_SEGMENT_DURATION_SECONDS?.trim() || "4");
  const breakDuration = Number(breakDurationRaw);
  if (
    Number.isFinite(segmentDuration) &&
    Number.isFinite(breakDuration) &&
    breakDuration > segmentDuration * 16
  ) {
    fail(
      "api.env: LINEAR_SSAI_BREAK_DURATION_SECONDS must fit inside the owned HLS rolling window",
    );
  }
}

const gamDaiFlag = apiEnv.GAM_DAI_ENABLED?.trim();
if (gamDaiFlag && !["0", "1"].includes(gamDaiFlag)) {
  fail("api.env: GAM_DAI_ENABLED must be 0 or 1");
}
const gamDaiAssetKey = apiEnv.GAM_DAI_ASSET_KEY?.trim();
if (gamDaiAssetKey && !/^[A-Za-z0-9._~-]{1,512}$/.test(gamDaiAssetKey)) {
  fail("api.env: GAM_DAI_ASSET_KEY contains unsupported characters");
}

const gamProductionEnabled = apiEnv.GAM_PRODUCTION_ENABLED === "1";
if (gamProductionEnabled) {
  for (const key of [
    "GAM_NETWORK_CODE",
    "GAM_PUBLISHER_ID",
    "GAM_VIDEO_AD_UNIT_PATH",
    "GAM_DISPLAY_AD_UNIT_PREFIX",
  ]) {
    requireValue(apiEnv, key, "api.env");
  }
  if (apiEnv.GAM_TEST_MODE === "1") {
    fail("api.env: GAM_TEST_MODE must be 0 when GAM_PRODUCTION_ENABLED=1");
  }
}

if (gamDaiFlag === "1") {
  if (linearSsaiFlag !== "1") {
    fail("api.env: GAM_DAI_ENABLED=1 requires LINEAR_SSAI_ENABLED=1");
  }
  if (!gamProductionEnabled || apiEnv.GAM_TEST_MODE === "1") {
    fail("api.env: GAM_DAI_ENABLED=1 requires production GAM delivery with test mode off");
  }
  requireValue(apiEnv, "GAM_DAI_ASSET_KEY", "api.env");
}

if (failures.length) {
  console.error("Production environment validation failed:");
  for (const failure of failures) {
    console.error(`- ${failure}`);
  }
  process.exit(78);
}

console.log("Production environment validation passed.");
// This is file configuration evidence, not proof of active PM2 values or of
// authenticated Cloudflare ingress. Never log tokens, hashes, or whole envs.
console.log(
  "Region configuration (not ingress verification): " +
    JSON.stringify({
      cloudflareTrustEnabled: regionTrust === "true",
      internalTokenConfigured: Boolean(internalEdgeToken),
      webRegionForwardingEnabled: webRegionForwarding === "true",
      runtimeCountryForwardingConfigured:
        webRegionForwarding === "true" && regionTrust === "true" && Boolean(internalEdgeToken),
      ingressVerified: false,
    }),
);
