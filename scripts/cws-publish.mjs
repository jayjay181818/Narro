// Publishes a packaged Tellry ZIP to the Chrome Web Store via Chrome Web Store API v2.
// Zero external dependencies: uses Node's built-in crypto (RS256 JWT signing for Google Cloud
// Service Accounts) and fetch.
//
// Usage:
//   node scripts/cws-publish.mjs --zip tellry-3.1.0.zip [--mode publish|staged|upload-only|status]
//     [--cancel-pending] [--deploy-percentage 100] [--publisher-id ID] [--item-id ID]
//     [--service-account-file path/to/key.json]
//
// Environment variables:
//   CWS_PUBLISHER_ID          Chrome Web Store publisher ID (UUID from Developer Dashboard)
//   CWS_EXTENSION_ID          32-character Chrome Web Store extension ID (a-p)
//   CWS_SERVICE_ACCOUNT_JSON  Google Cloud Service Account JSON (recommended; never expires)
//   CWS_ACCESS_TOKEN          Pre-minted OAuth2 Bearer token (e.g. Workload Identity Federation)
//   CWS_CLIENT_ID / CWS_CLIENT_SECRET / CWS_REFRESH_TOKEN  Legacy user OAuth2 refresh flow

import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const CWS_SCOPE = 'https://www.googleapis.com/auth/chromewebstore';
export const TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const API_BASE = 'https://chromewebstore.googleapis.com';

const PUBLISHER_RE = /^[A-Za-z0-9_-]{4,128}$/;
const ITEM_ID_RE = /^[a-p]{32}$/;
const VALID_MODES = new Set(['publish', 'staged', 'upload-only', 'status']);

const b64url = (input) => Buffer.from(input).toString('base64url');
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Validates publisher and extension IDs before interpolating into API paths. */
export function validateTarget({ publisherId, itemId }) {
  const pub = String(publisherId ?? '').trim();
  const item = String(itemId ?? '').trim();
  if (!PUBLISHER_RE.test(pub)) {
    throw new Error('Invalid or missing CWS publisher ID (expected alphanumeric/hyphen ID from Chrome Web Store Dashboard).');
  }
  if (!ITEM_ID_RE.test(item)) {
    throw new Error('Invalid or missing CWS extension ID (expected 32 lowercase letters a-p).');
  }
  return { publisherId: pub, itemId: item };
}

/** Parses and validates a Google Cloud Service Account JSON string or object. */
export function parseServiceAccount(raw) {
  const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Service account JSON must be a JSON object.');
  }
  const email = typeof parsed.client_email === 'string' ? parsed.client_email.trim() : '';
  const privateKey = typeof parsed.private_key === 'string' ? parsed.private_key : '';
  const tokenUri = typeof parsed.token_uri === 'string' && parsed.token_uri.trim()
    ? parsed.token_uri.trim()
    : TOKEN_URL;
  if (!email || !email.includes('@')) {
    throw new Error('Service account JSON is missing a valid client_email.');
  }
  if (!privateKey.includes('BEGIN PRIVATE KEY') && !privateKey.includes('BEGIN RSA PRIVATE KEY')) {
    throw new Error('Service account JSON is missing a PEM private_key.');
  }
  if (tokenUri !== TOKEN_URL) {
    throw new Error(`Refusing unexpected service account token_uri: ${tokenUri}`);
  }
  return { clientEmail: email, privateKey, tokenUri };
}

/** Builds a signed RS256 JWT assertion for a Google Cloud Service Account. */
export function createServiceAccountJwt(serviceAccount, {
  scope = CWS_SCOPE,
  nowSec = Math.floor(Date.now() / 1000),
  lifetimeSec = 3600,
} = {}) {
  const { clientEmail, privateKey, tokenUri } = parseServiceAccount(serviceAccount);
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = b64url(JSON.stringify({
    iss: clientEmail,
    scope,
    aud: tokenUri,
    iat: nowSec,
    exp: nowSec + lifetimeSec,
  }));
  const signingInput = `${header}.${payload}`;
  const signature = crypto.sign('RSA-SHA256', Buffer.from(signingInput, 'utf8'), privateKey).toString('base64url');
  return `${signingInput}.${signature}`;
}

async function readJsonResponse(response, label) {
  const text = await response.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { raw: text.slice(0, 500) };
    }
  }
  if (!response.ok) {
    const detail = data?.error?.message || data?.error_description || data?.error || data?.raw || response.statusText;
    throw new Error(`${label} failed (HTTP ${response.status}): ${String(detail).slice(0, 400)}`);
  }
  return data ?? {};
}

/** Obtains an OAuth2 Bearer access token via pre-minted token, Service Account JWT, or refresh token. */
export async function getAccessToken({
  accessToken,
  serviceAccountJson,
  clientId,
  clientSecret,
  refreshToken,
  fetchImpl = fetch,
  nowSec,
} = {}) {
  if (typeof accessToken === 'string' && accessToken.trim()) {
    return accessToken.trim();
  }
  if (serviceAccountJson) {
    const assertion = createServiceAccountJwt(serviceAccountJson, { nowSec });
    const body = new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    });
    const res = await fetchImpl(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    const data = await readJsonResponse(res, 'Google Service Account token exchange');
    if (typeof data.access_token !== 'string' || !data.access_token) {
      throw new Error('Google token endpoint returned no access_token.');
    }
    return data.access_token;
  }
  if (clientId && clientSecret && refreshToken) {
    const body = new URLSearchParams({
      client_id: String(clientId).trim(),
      client_secret: String(clientSecret).trim(),
      refresh_token: String(refreshToken).trim(),
      grant_type: 'refresh_token',
    });
    const res = await fetchImpl(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    const data = await readJsonResponse(res, 'Google OAuth2 refresh token exchange');
    if (typeof data.access_token !== 'string' || !data.access_token) {
      throw new Error('Google token endpoint returned no access_token.');
    }
    return data.access_token;
  }
  throw new Error(
    'No Chrome Web Store credentials provided. Set CWS_SERVICE_ACCOUNT_JSON (recommended), CWS_ACCESS_TOKEN, or CWS_CLIENT_ID + CWS_CLIENT_SECRET + CWS_REFRESH_TOKEN.',
  );
}

const itemPath = (publisherId, itemId) => `publishers/${publisherId}/items/${itemId}`;

/** Fetches current published, submitted, and async upload status via CWS API v2. */
export async function fetchStatus({ publisherId, itemId, accessToken, fetchImpl = fetch }) {
  const target = validateTarget({ publisherId, itemId });
  const res = await fetchImpl(`${API_BASE}/v2/${itemPath(target.publisherId, target.itemId)}:fetchStatus`, {
    method: 'GET',
    headers: { authorization: `Bearer ${accessToken}` },
  });
  return readJsonResponse(res, 'Chrome Web Store fetchStatus');
}

/** Cancels a currently pending submission before uploading a replacement package. */
export async function cancelSubmission({ publisherId, itemId, accessToken, fetchImpl = fetch }) {
  const target = validateTarget({ publisherId, itemId });
  const res = await fetchImpl(`${API_BASE}/v2/${itemPath(target.publisherId, target.itemId)}:cancelSubmission`, {
    method: 'POST',
    headers: { authorization: `Bearer ${accessToken}` },
  });
  return readJsonResponse(res, 'Chrome Web Store cancelSubmission');
}

/** Uploads a packaged ZIP binary to CWS API v2. */
export async function uploadPackage({ publisherId, itemId, zipBytes, accessToken, fetchImpl = fetch }) {
  const target = validateTarget({ publisherId, itemId });
  const bytes = zipBytes instanceof Uint8Array ? zipBytes : Buffer.from(zipBytes ?? []);
  if (bytes.byteLength < 22 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
    throw new Error('Package does not look like a valid ZIP archive.');
  }
  const res = await fetchImpl(`${API_BASE}/upload/v2/${itemPath(target.publisherId, target.itemId)}:upload`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${accessToken}`,
      'content-type': 'application/zip',
    },
    body: bytes,
  });
  return readJsonResponse(res, 'Chrome Web Store upload');
}

/** Waits for an async CWS API v2 upload to complete via :fetchStatus polling. */
export async function waitForUpload({
  publisherId,
  itemId,
  initialState,
  accessToken,
  fetchImpl = fetch,
  sleep = defaultSleep,
  maxPolls = 30,
  pollIntervalMs = 4000,
}) {
  let state = initialState;
  for (let attempt = 0; attempt <= maxPolls; attempt += 1) {
    if (state === 'SUCCEEDED') return state;
    if (state === 'FAILED' || state === 'NOT_FOUND') {
      throw new Error(`Chrome Web Store package upload ended in state: ${state}`);
    }
    if (state !== 'IN_PROGRESS') {
      throw new Error(`Unexpected Chrome Web Store uploadState: ${String(state)}`);
    }
    if (attempt === maxPolls) {
      throw new Error('Timed out waiting for Chrome Web Store async package upload to finish.');
    }
    await sleep(pollIntervalMs);
    const status = await fetchStatus({ publisherId, itemId, accessToken, fetchImpl });
    state = status.lastAsyncUploadState ?? status.uploadState;
  }
  return state;
}

/** Submits the uploaded draft revision for Chrome Web Store review / publish. */
export async function publishItem({
  publisherId,
  itemId,
  publishType = 'DEFAULT_PUBLISH',
  deployPercentage = null,
  skipReview = false,
  blockOnWarnings = false,
  accessToken,
  fetchImpl = fetch,
}) {
  const target = validateTarget({ publisherId, itemId });
  if (publishType !== 'DEFAULT_PUBLISH' && publishType !== 'STAGED_PUBLISH') {
    throw new Error(`Unsupported publishType: ${publishType}`);
  }
  const payload = { publishType };
  if (deployPercentage !== null && deployPercentage !== undefined) {
    const pct = Number(deployPercentage);
    if (!Number.isInteger(pct) || pct < 1 || pct > 100) {
      throw new Error(`deployPercentage must be an integer from 1 to 100 (got ${deployPercentage}).`);
    }
    payload.deployInfos = [{ percentage: pct }];
  }
  if (skipReview) payload.skipReview = true;
  if (blockOnWarnings) payload.blockOnWarnings = true;

  const res = await fetchImpl(`${API_BASE}/v2/${itemPath(target.publisherId, target.itemId)}:publish`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${accessToken}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(payload),
  });
  return readJsonResponse(res, 'Chrome Web Store publish');
}

/** High-level end-to-end deploy workflow (status -> optional cancel -> upload -> poll -> publish). */
export async function deployExtension({
  publisherId,
  itemId,
  zipBytes,
  mode = 'publish',
  cancelPending = false,
  deployPercentage = null,
  skipReview = false,
  blockOnWarnings = false,
  auth = {},
  fetchImpl = fetch,
  sleep = defaultSleep,
  maxPolls = 30,
  pollIntervalMs = 4000,
  log = console.log,
}) {
  if (!VALID_MODES.has(mode)) {
    throw new Error(`Invalid mode "${mode}". Expected one of: ${[...VALID_MODES].join(', ')}`);
  }
  const target = validateTarget({ publisherId, itemId });
  const accessToken = await getAccessToken({ ...auth, fetchImpl });

  const status = await fetchStatus({ ...target, accessToken, fetchImpl });
  const pubState = status.publishedItemRevisionStatus?.state ?? 'NONE';
  const subState = status.submittedItemRevisionStatus?.state ?? 'NONE';
  log(`CWS status for ${target.itemId}: published=${pubState}, submitted=${subState}`);

  if (mode === 'status') {
    return { status, cancelled: false, upload: null, published: null };
  }

  let cancelled = false;
  if (subState === 'PENDING_REVIEW') {
    if (!cancelPending) {
      throw new Error(
        'Item already has a submission in PENDING_REVIEW. Re-run with --cancel-pending to replace it, or wait for review to complete.',
      );
    }
    log('Cancelling pending Chrome Web Store submission...');
    await cancelSubmission({ ...target, accessToken, fetchImpl });
    cancelled = true;
  }

  log(`Uploading package (${zipBytes?.byteLength ?? 0} bytes)...`);
  const upload = await uploadPackage({ ...target, zipBytes, accessToken, fetchImpl });
  const finalUploadState = await waitForUpload({
    ...target,
    initialState: upload.uploadState,
    accessToken,
    fetchImpl,
    sleep,
    maxPolls,
    pollIntervalMs,
  });
  log(`Upload complete: state=${finalUploadState}, version=${upload.crxVersion ?? 'unknown'}`);

  if (mode === 'upload-only') {
    return { status, cancelled, upload: { ...upload, uploadState: finalUploadState }, published: null };
  }

  const publishType = mode === 'staged' ? 'STAGED_PUBLISH' : 'DEFAULT_PUBLISH';
  log(`Submitting to Chrome Web Store (${publishType})...`);
  const published = await publishItem({
    ...target,
    publishType,
    deployPercentage,
    skipReview,
    blockOnWarnings,
    accessToken,
    fetchImpl,
  });
  log(`Submitted: state=${published.state ?? 'OK'}`);
  return { status, cancelled, upload: { ...upload, uploadState: finalUploadState }, published };
}

export function parseArgs(argv) {
  const opts = {
    mode: 'publish',
    cancelPending: false,
    skipReview: false,
    blockOnWarnings: false,
    deployPercentage: null,
    zipPath: null,
    publisherId: null,
    itemId: null,
    serviceAccountFile: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      i += 1;
      return argv[i];
    };
    if (arg === '--zip') opts.zipPath = next();
    else if (arg === '--mode') opts.mode = next();
    else if (arg === '--publisher-id') opts.publisherId = next();
    else if (arg === '--item-id') opts.itemId = next();
    else if (arg === '--service-account-file') opts.serviceAccountFile = next();
    else if (arg === '--deploy-percentage') opts.deployPercentage = Number(next());
    else if (arg === '--cancel-pending') opts.cancelPending = true;
    else if (arg === '--skip-review') opts.skipReview = true;
    else if (arg === '--block-on-warnings') opts.blockOnWarnings = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
      console.log(
        'Usage: node scripts/cws-publish.mjs [--zip file.zip] [--mode publish|staged|upload-only|status] [--cancel-pending] [--deploy-percentage 100]',
      );
      process.exit(0);
    }
    const publisherId = opts.publisherId ?? process.env.CWS_PUBLISHER_ID;
    const itemId = opts.itemId ?? process.env.CWS_EXTENSION_ID;
    const serviceAccountJson = opts.serviceAccountFile
      ? readFileSync(opts.serviceAccountFile, 'utf8')
      : process.env.CWS_SERVICE_ACCOUNT_JSON;
    const zipBytes = opts.mode === 'status' ? null : readFileSync(opts.zipPath || '');
    const result = await deployExtension({
      publisherId,
      itemId,
      zipBytes,
      mode: opts.mode,
      cancelPending: opts.cancelPending,
      deployPercentage: opts.deployPercentage,
      skipReview: opts.skipReview,
      blockOnWarnings: opts.blockOnWarnings,
      auth: {
        accessToken: process.env.CWS_ACCESS_TOKEN,
        serviceAccountJson,
        clientId: process.env.CWS_CLIENT_ID,
        clientSecret: process.env.CWS_CLIENT_SECRET,
        refreshToken: process.env.CWS_REFRESH_TOKEN,
      },
    });
    if (opts.mode === 'status') {
      console.log(JSON.stringify(result.status, null, 2));
    }
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
