// The built OpenCode skin under Bun (OpenCode's runtime) against HTTP/2-only
// servers: cleartext with prior knowledge (h2c), and TLS with a private CA that
// Bun trusts through NODE_EXTRA_CA_CERTS. Skipped where bun or openssl is absent.

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { generateKeyPairSync, verify } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import http2 from 'node:http2';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

const HERE = dirname(fileURLToPath(import.meta.url));
const has = (cmd: string, arg: string): boolean =>
  spawnSync(cmd, [arg], { stdio: 'ignore' }).status === 0;
const ready = has('bun', '--version') && has('openssl', 'version');

/** A substrate stand-in: every query frame answers `[]`, Task answers one row. */
function answer(server: http2.Http2Server | http2.Http2SecureServer, seen: string[]) {
  server.on('stream', (stream, headers) => {
    let raw = '';
    stream.on('data', (c: Buffer) => {
      raw += c;
    });
    stream.on('end', () => {
      seen.push(`${headers[':method']} ${headers[':path']}`);
      const data: Record<string, unknown> = {};
      try {
        for (const k of Object.keys(JSON.parse(raw || '{}')))
          data[k] = k === 'cortext/Task' ? [{ id: 't-uuid', shortId: 7, title: 'smoke task' }] : [];
      } catch {
        /* a GET: empty data */
      }
      stream.respond({ ':status': 200, 'content-type': 'application/json' });
      stream.end(JSON.stringify({ data }));
    });
  });
}

async function listen(server: http2.Http2Server | http2.Http2SecureServer): Promise<number> {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return (server.address() as AddressInfo).port;
}

/** Async on purpose: the stub servers share this process's event loop. */
function runBun(
  url: string,
  ca?: string
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    HOME: process.env.HOME ?? '',
    SUBSTRATE_URL: url,
    SUBSTRATE_NAMESPACE: 'cortext'
  };
  if (ca) env.NODE_EXTRA_CA_CERTS = ca;
  return new Promise((resolve) => {
    const child = spawn('bun', [join(HERE, 'bun-h2-smoke.mjs')], { env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (b) => (stdout += b));
    child.stderr.on('data', (b) => (stderr += b));
    const timer = setTimeout(() => child.kill('SIGKILL'), 30000);
    child.on('close', (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
}

describe.skipIf(!ready)('the built OpenCode skin under Bun over HTTP/2', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cortext-bun-h2-'));
  const servers: Array<http2.Http2Server | http2.Http2SecureServer> = [];
  afterAll(() => {
    for (const s of servers) s.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('renders its cold-start from an h2c server', async () => {
    const seen: string[] = [];
    const server = http2.createServer();
    servers.push(server);
    answer(server, seen);
    const port = await listen(server);
    const r = await runBun(`http://127.0.0.1:${port}`);
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout.trim().split('\n').at(-1) ?? '{}')).toMatchObject({ ok: true });
    expect(seen).toContain('POST /substrate/v1/query');
  }, 40000);

  it('renders its cold-start over TLS with a private CA', async () => {
    const cert = join(dir, 'cert.pem');
    const key = join(dir, 'key.pem');
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:prime256v1',
        '-nodes',
        '-keyout',
        key,
        '-out',
        cert,
        '-days',
        '1',
        '-subj',
        '/CN=127.0.0.1',
        '-addext',
        'subjectAltName=IP:127.0.0.1'
      ],
      { stdio: 'ignore' }
    );
    const seen: string[] = [];
    const server = http2.createSecureServer({
      cert: readFileSync(cert),
      key: readFileSync(key),
      allowHTTP1: false
    });
    servers.push(server);
    answer(server, seen);
    const port = await listen(server);
    const r = await runBun(`https://127.0.0.1:${port}`, cert);
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout.trim().split('\n').at(-1) ?? '{}')).toMatchObject({ ok: true });
    expect(seen).toContain('POST /substrate/v1/query');
  }, 40000);

  it('Bun signs an ML-DSA-65 identity, through node when it cannot in-process', async () => {
    // A Bun that cannot load, sign with or name an ML-DSA key (before 1.4) takes the node child; Bun 1.4 and later signs itself.
    // `bun -e` exits 0 on a thrown error, so the probe reports through stdout.
    const probe = spawnSync(
      'bun',
      [
        '-e',
        "try{const c=require('node:crypto');const k=c.generateKeyPairSync('ml-dsa-65').privateKey;const l=c.createPrivateKey(k.export({type:'pkcs8',format:'pem'}));c.sign(null,Buffer.from('x'),l);if(l.asymmetricKeyType==='ml-dsa-65')console.log('can-sign')}catch{}"
      ],
      { encoding: 'utf8' }
    );
    const bunSigns = probe.stdout.trim() === 'can-sign';
    const { privateKey, publicKey } = generateKeyPairSync('ml-dsa-65');
    const keyPath = join(dir, 'mldsa.key');
    writeFileSync(keyPath, privateKey.export({ type: 'pkcs8', format: 'pem' }));
    const spawns = join(dir, 'node-spawns');
    writeFileSync(spawns, '');
    const wrapper = join(dir, 'count-node');
    writeFileSync(wrapper, `#!/bin/sh\necho x >> '${spawns}'\nexec '${process.execPath}' "$@"\n`, {
      mode: 0o755
    });
    let bearer = '';
    const server = createServer((req, res) => {
      bearer = String(req.headers.authorization ?? '');
      res.end('{}');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    const child = spawn('bun', [join(HERE, 'bun-signer-smoke.mjs')], {
      env: {
        PATH: process.env.PATH ?? '',
        HOME: process.env.HOME ?? '',
        SUBSTRATE_URL: `http://127.0.0.1:${port}`,
        SUBSTRATE_AGENT_KEY_PATH: keyPath,
        SUBSTRATE_AGENT_KEY_ID: 'agent@example',
        SUBSTRATE_NODE_PATH: wrapper
      }
    });
    let stderr = '';
    child.stderr.on('data', (b) => (stderr += b));
    const status = await new Promise((r) => child.on('close', r));
    server.close();
    expect(status, stderr).toBe(0);
    if (bunSigns) expect(readFileSync(spawns, 'utf8')).toBe('');
    else expect(readFileSync(spawns, 'utf8')).not.toBe('');
    const [h = '', p = '', sig = ''] = bearer.replace(/^Bearer /, '').split('.');
    expect(JSON.parse(Buffer.from(h, 'base64url').toString())).toMatchObject({ alg: 'ML-DSA-65' });
    expect(verify(null, Buffer.from(`${h}.${p}`), publicKey, Buffer.from(sig, 'base64url'))).toBe(
      true
    );
  }, 40000);
});
