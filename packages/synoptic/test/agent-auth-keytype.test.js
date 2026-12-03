// A runtime whose crypto signs but cannot name a key's type (stubbed here), so the node child decides.

import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('node:crypto', async (orig) => ({
  ...(await orig()),
  createPrivateKey: () => ({ asymmetricKeyType: undefined }),
  sign: () => Buffer.alloc(8)
}));

const { createAgentAuth } = await import('../src/agent-auth.js');

const dir = mkdtempSync(join(tmpdir(), 'synoptic-auth-keytype-'));
const keyFile = (name, type) => {
  const p = join(dir, name);
  writeFileSync(p, generateKeyPairSync(type).privateKey.export({ type: 'pkcs8', format: 'pem' }));
  return p;
};
const envFor = (keyPath) => ({
  SUBSTRATE_AGENT_KEY_ID: 'a@h',
  SUBSTRATE_AGENT_KEY_PATH: keyPath,
  SUBSTRATE_URL: 'https://substrate.test:3100'
});

describe('a runtime that cannot name the key type', () => {
  it('falls back to the node child rather than emitting a header without alg', () => {
    const auth = createAgentAuth(envFor(keyFile('mldsa65.key', 'ml-dsa-65')));
    expect(auth.warning).toBeNull();
    const [h = ''] = auth
      .getAuthHeader()
      .replace(/^Bearer /, '')
      .split('.');
    expect(JSON.parse(Buffer.from(h, 'base64url').toString())).toMatchObject({ alg: 'ML-DSA-65' });
  });

  it("the child's own refusal names the type and the accepted ones", () => {
    const keyPath = keyFile('mldsa44.key', 'ml-dsa-44');
    const auth = createAgentAuth(envFor(keyPath), { signer: 'node' });
    expect(auth.warning).toContain('ml-dsa-44');
    expect(auth.warning).toContain('ML-DSA-65 or EdDSA');
    expect(auth.warning).toContain(keyPath);
  });
});
