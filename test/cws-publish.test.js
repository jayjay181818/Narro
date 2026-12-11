import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  API_BASE,
  CWS_SCOPE,
  TOKEN_URL,
  createServiceAccountJwt,
  deployExtension,
  getAccessToken,
  parseArgs,
  parseServiceAccount,
  validateTarget,
} from '../scripts/cws-publish.mjs';

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const SERVICE_ACCOUNT = JSON.stringify({
  type: 'service_account',
  client_email: 'cws-bot@tellry-release.iam.gserviceaccount.com',
  private_key: PEM,
  token_uri: TOKEN_URL,
});

const PUB_ID = '12345678-1234-4abc-8def-1234567890ab';
const ITEM_ID = 'abcdefghijklmnopabcdefghijklmnop';
const FAKE_ZIP = Buffer.concat([Buffer.from('PK\x03\x04'), Buffer.alloc(40, 0x41)]);

const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json' },
});

test('validateTarget enforces publisherId and 32-char a-p itemId', () => {
  assert.deepEqual(validateTarget({ publisherId: PUB_ID, itemId: ITEM_ID }), {
    publisherId: PUB_ID,
    itemId: ITEM_ID,
  });
  assert.throws(() => validateTarget({ publisherId: '../evil', itemId: ITEM_ID }), /publisher ID/i);
  assert.throws(() => validateTarget({ publisherId: PUB_ID, itemId: 'not-a-valid-extension-id' }), /extension ID/i);
  assert.throws(() => validateTarget({ publisherId: PUB_ID, itemId: 'zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz' }), /extension ID/i);
});

test('createServiceAccountJwt signs a verifiable RS256 JWT for CWS scope and rejects foreign token_uri', () => {
  const jwt = createServiceAccountJwt(SERVICE_ACCOUNT, { nowSec: 1700000000 });
  const parts = jwt.split('.');
  assert.equal(parts.length, 3);
  const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  assert.deepEqual(header, { alg: 'RS256', typ: 'JWT' });
  assert.equal(claims.iss, 'cws-bot@tellry-release.iam.gserviceaccount.com');
  assert.equal(claims.scope, CWS_SCOPE);
  assert.equal(claims.aud, TOKEN_URL);
  assert.equal(claims.iat, 1700000000);
  assert.equal(claims.exp, 1700003600);

  const valid = crypto.verify(
    'RSA-SHA256',
    Buffer.from(`${parts[0]}.${parts[1]}`, 'utf8'),
    publicKey,
    Buffer.from(parts[2], 'base64url'),
  );
  assert.equal(valid, true);

  assert.throws(
    () => parseServiceAccount({ client_email: 'a@b.c', private_key: PEM, token_uri: 'https://evil.example/token' }),
    /unexpected service account token_uri/i,
  );
});

test('getAccessToken supports pre-minted token, service account JWT exchange, and refresh token exchange', async () => {
  assert.equal(await getAccessToken({ accessToken: 'pre-minted-token' }), 'pre-minted-token');

  const requests = [];
  const fakeFetch = async (url, init) => {
    requests.push({ url, init });
    return jsonResponse({ access_token: 'tok-from-google', expires_in: 3600 });
  };

  const saToken = await getAccessToken({ serviceAccountJson: SERVICE_ACCOUNT, fetchImpl: fakeFetch });
  assert.equal(saToken, 'tok-from-google');
  assert.equal(requests[0].url, TOKEN_URL);
  assert.match(requests[0].init.body, /grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer/);

  const oauthToken = await getAccessToken({
    clientId: 'cid',
    clientSecret: 'csec',
    refreshToken: 'rtok',
    fetchImpl: fakeFetch,
  });
  assert.equal(oauthToken, 'tok-from-google');
  assert.match(requests[1].init.body, /grant_type=refresh_token/);

  await assert.rejects(() => getAccessToken({ fetchImpl: fakeFetch }), /No Chrome Web Store credentials/);
});

test('deployExtension uploads, polls async IN_PROGRESS via fetchStatus, and publishes via CWS API v2', async () => {
  const calls = [];
  let statusPolls = 0;
  const fakeFetch = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body });
    if (url === TOKEN_URL) return jsonResponse({ access_token: 'sa-access-token' });
    if (url.endsWith(':fetchStatus')) {
      statusPolls += 1;
      if (statusPolls === 1) {
        return jsonResponse({
          publishedItemRevisionStatus: { state: 'PUBLISHED' },
          submittedItemRevisionStatus: { state: 'NONE' },
        });
      }
      return jsonResponse({
        lastAsyncUploadState: statusPolls === 2 ? 'IN_PROGRESS' : 'SUCCEEDED',
      });
    }
    if (url.endsWith(':upload')) {
      return jsonResponse({ uploadState: 'IN_PROGRESS', crxVersion: '3.1.0' });
    }
    if (url.endsWith(':publish')) {
      return jsonResponse({ state: 'PENDING_REVIEW' });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const result = await deployExtension({
    publisherId: PUB_ID,
    itemId: ITEM_ID,
    zipBytes: FAKE_ZIP,
    mode: 'publish',
    deployPercentage: 100,
    auth: { serviceAccountJson: SERVICE_ACCOUNT },
    fetchImpl: fakeFetch,
    sleep: async () => {},
    log: () => {},
  });

  assert.equal(result.cancelled, false);
  assert.equal(result.upload.uploadState, 'SUCCEEDED');
  assert.equal(result.upload.crxVersion, '3.1.0');
  assert.equal(result.published.state, 'PENDING_REVIEW');

  const uploadCall = calls.find((c) => c.url.endsWith(':upload'));
  assert.equal(uploadCall.url, `${API_BASE}/upload/v2/publishers/${PUB_ID}/items/${ITEM_ID}:upload`);
  assert.equal(uploadCall.headers['content-type'], 'application/zip');

  const publishCall = calls.find((c) => c.url.endsWith(':publish'));
  assert.equal(publishCall.url, `${API_BASE}/v2/publishers/${PUB_ID}/items/${ITEM_ID}:publish`);
  assert.deepEqual(JSON.parse(publishCall.body), {
    publishType: 'DEFAULT_PUBLISH',
    deployInfos: [{ percentage: 100 }],
  });
});

test('deployExtension guards PENDING_REVIEW unless cancelPending is set, and supports staged and upload-only modes', async () => {
  let cancelled = false;
  const fakeFetch = async (url, init) => {
    if (url.endsWith(':fetchStatus')) {
      return jsonResponse({
        publishedItemRevisionStatus: { state: 'PUBLISHED' },
        submittedItemRevisionStatus: { state: 'PENDING_REVIEW' },
      });
    }
    if (url.endsWith(':cancelSubmission')) {
      cancelled = true;
      return jsonResponse({});
    }
    if (url.endsWith(':upload')) return jsonResponse({ uploadState: 'SUCCEEDED', crxVersion: '3.1.0' });
    if (url.endsWith(':publish')) return jsonResponse({ state: 'STAGED', body: JSON.parse(init.body) });
    throw new Error(`Unexpected URL: ${url}`);
  };

  await assert.rejects(
    () => deployExtension({
      publisherId: PUB_ID,
      itemId: ITEM_ID,
      zipBytes: FAKE_ZIP,
      mode: 'publish',
      auth: { accessToken: 'tok' },
      fetchImpl: fakeFetch,
      log: () => {},
    }),
    /PENDING_REVIEW/,
  );
  assert.equal(cancelled, false);

  const staged = await deployExtension({
    publisherId: PUB_ID,
    itemId: ITEM_ID,
    zipBytes: FAKE_ZIP,
    mode: 'staged',
    cancelPending: true,
    auth: { accessToken: 'tok' },
    fetchImpl: fakeFetch,
    log: () => {},
  });
  assert.equal(cancelled, true);
  assert.equal(staged.cancelled, true);
  assert.deepEqual(staged.published.body, { publishType: 'STAGED_PUBLISH' });

  const uploadOnly = await deployExtension({
    publisherId: PUB_ID,
    itemId: ITEM_ID,
    zipBytes: FAKE_ZIP,
    mode: 'upload-only',
    cancelPending: true,
    auth: { accessToken: 'tok' },
    fetchImpl: fakeFetch,
    log: () => {},
  });
  assert.equal(uploadOnly.published, null);
});

test('deployExtension rejects non-ZIP buffers and parseArgs handles CLI flags', async () => {
  await assert.rejects(
    () => deployExtension({
      publisherId: PUB_ID,
      itemId: ITEM_ID,
      zipBytes: Buffer.from('not a zip'),
      mode: 'upload-only',
      auth: { accessToken: 'tok' },
      fetchImpl: async () => jsonResponse({}),
      log: () => {},
    }),
    /valid ZIP/,
  );

  const parsed = parseArgs(['--zip', 'tellry.zip', '--mode', 'staged', '--cancel-pending', '--deploy-percentage', '25']);
  assert.equal(parsed.zipPath, 'tellry.zip');
  assert.equal(parsed.mode, 'staged');
  assert.equal(parsed.cancelPending, true);
  assert.equal(parsed.deployPercentage, 25);
});
