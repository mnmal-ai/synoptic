// The onboard CLI passes --algorithm through to provisionIdentity, which validates it.

import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ENTRY = join(dirname(fileURLToPath(import.meta.url)), '../src/onboard-entry.js');
const run = (...extra) =>
  spawnSync(
    process.execPath,
    [ENTRY, 'codex', '--substrate-url', 'https://substrate.example:3100', '--host', 'h', ...extra],
    { encoding: 'utf8' }
  );

describe('onboard CLI --algorithm', () => {
  it('ed25519 reaches the keygen step', () => {
    const r = run('--algorithm', 'ed25519');
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain(' ed25519 ');
    expect(r.stdout).not.toContain(' ml-dsa-65 ');
  });

  it('the default is ml-dsa-65', () => {
    expect(run().stdout).toContain(' ml-dsa-65 ');
  });

  it('an unknown algorithm is refused', () => {
    const r = run('--algorithm', 'rsa');
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('algorithm must be one of');
  });
});
