// A stand-in for ElevenLabs' speech endpoints, over HTTPS with a throwaway self-signed certificate,
// for the browser smoke test (Chrome is pointed at it with --host-resolver-rules). Nothing here
// reaches ElevenLabs. It answers like the real API:
//   POST /v1/text-to-speech/{voice}                  MP3 (half a second of a tone)
//   POST /v1/text-to-speech/{voice}/with-timestamps  { audio_base64, alignment } for the text sent
// Voices that change the answer: 'no-alignment' (alignment: null), 'server-error' (500).
// Needs openssl on the PATH to make the certificate.
import https from 'node:https';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMp3Encoder } from '../src/mp3-encoder.js';

function certificate() {
  const dir = mkdtempSync(join(tmpdir(), 'narro-mock-cert-'));
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=api.elevenlabs.io',
      '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem')], { stdio: 'ignore' });
    return { key: readFileSync(join(dir, 'key.pem')), cert: readFileSync(join(dir, 'cert.pem')) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function toneMp3(seconds = 0.5, rate = 24000) {
  const encoder = createMp3Encoder({ sampleRate: rate });
  const samples = Float32Array.from({ length: Math.round(seconds * rate) }, (_, i) => 0.3 * Math.sin((2 * Math.PI * 440 * i) / rate));
  return Buffer.concat([encoder.encode(samples), encoder.flush()]);
}

/** Starts the mock. Resolves { port, requests: [{ path, voice, timestamps, text, key }], close }. */
export async function startElevenLabsMock({ beforeReply } = {}) {
  const requests = [];
  const audio = toneMp3();
  const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type, xi-api-key' };
  const server = https.createServer(certificate(), (req, res) => {
    if (req.method === 'OPTIONS') return res.writeHead(204, cors).end();
    const match = /^\/v1\/text-to-speech\/([^/?]+)(\/with-timestamps)?$/.exec(new URL(req.url, 'https://mock').pathname);
    if (req.method !== 'POST' || !match) return res.writeHead(404, cors).end();
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', async () => {
      const { text = '' } = JSON.parse(body || '{}');
      const voice = decodeURIComponent(match[1]);
      const timestamps = !!match[2];
      requests.push({ voice, timestamps, text, key: req.headers['xi-api-key'] || null });
      await beforeReply?.(text);
      if (voice === 'server-error') return res.writeHead(500, { ...cors, 'content-type': 'application/json' }).end('{"detail":{"message":"Synthetic server error"}}');
      if (!timestamps) return res.writeHead(200, { ...cors, 'content-type': 'audio/mpeg' }).end(audio);
      const characters = [...text];
      const step = 0.45 / Math.max(1, characters.length);
      const alignment = voice === 'no-alignment' ? null : {
        characters,
        character_start_times_seconds: characters.map((_, i) => +(0.02 + i * step).toFixed(3)),
        character_end_times_seconds: characters.map((_, i) => +(0.02 + (i + 1) * step).toFixed(3)),
      };
      res.writeHead(200, { ...cors, 'content-type': 'application/json' }).end(JSON.stringify({ audio_base64: audio.toString('base64'), alignment, normalized_alignment: alignment }));
    });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  return {
    port: server.address().port,
    requests,
    close: () => new Promise((done) => { server.closeAllConnections(); server.close(done); }),
  };
}
