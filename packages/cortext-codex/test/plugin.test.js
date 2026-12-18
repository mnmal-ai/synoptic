import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { generateKeyPairSync, verify } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { createServer } from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { CONFIG_PATH, gitTracks, loadConfig, mcpInvocation } from '../src/config.js';
import { handleHook } from '../src/hook.js';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const { privateKey, publicKey } = generateKeyPairSync('ed25519');

function workspace(env = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'cortext-codex-test-'));
  spawnSync('git', ['init', '-q', cwd], { stdio: 'ignore' });
  mkdirSync(join(cwd, '.codex'));
  const key = join(cwd, 'test.key');
  writeFileSync(key, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  writeFileSync(
    join(cwd, '.codex/cortext.local.json'),
    JSON.stringify({
      env: {
        SUBSTRATE_AGENT_KEY_ID: 'test-codex@Box',
        SUBSTRATE_AGENT_KEY_PATH: key,
        ...env
      }
    })
  );
  return cwd;
}

function isolatedEnv(extra = {}) {
  return Object.fromEntries(
    Object.entries({ ...process.env, ...extra }).filter(
      ([key]) =>
        !key.startsWith('SUBSTRATE_') && !key.startsWith('SYNOPTIC_') && !key.startsWith('MEMORY_')
    )
  );
}

async function fixture(t, tags = [], outcome = 'won') {
  const requests = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const payload = raw ? JSON.parse(raw) : {};
    requests.push({ url: req.url, payload, authorization: req.headers.authorization });
    const data = Object.fromEntries(Object.keys(payload).map((key) => [key, []]));
    if ('cortext/AgentIdentity' in payload) data['cortext/AgentIdentity'] = [{ id: 'codex-id' }];
    if ('cortext/AgentMessage' in payload)
      data['cortext/AgentMessage'] = [
        {
          id: 'message-1',
          shortId: 42,
          tags,
          subject: 'Review the pinned spec',
          body: 'Check the retry boundary.',
          _metadata: { createdBy: { id: 'peer-key' }, createdAt: '2026-10-10T12:00:00Z' }
        }
      ];
    const ack = payload['cortext/ackAgentMessage'];
    if (ack) data['cortext/ackAgentMessage'] = { id: ack.params.id, status: 'acked' };
    const claim = payload['cortext/claimAgentMessage'];
    if (claim && outcome === 'won')
      data['cortext/claimAgentMessage'] = {
        id: claim.params.id,
        claimedBy: claim.params.instance,
        claimedAt: new Date().toISOString()
      };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data }));
  });
  // HTTP/2 close waits for open sessions, and the client pools its session.
  const sessions = new Set();
  server.on('session', (s) => {
    sessions.add(s);
    s.once('close', () => sessions.delete(s));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(
    () =>
      new Promise((resolve) => {
        for (const s of sessions) s.destroy();
        server.close(resolve);
      })
  );
  return { requests, url: `http://127.0.0.1:${server.address().port}` };
}

function runArtifact(path, cwd, input, env = isolatedEnv(), args = []) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(ROOT, path), ...args], { cwd, env, stdio: 'pipe' });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(input);
  });
}

test('Codex config resolves the repo root and does not inherit Claude identity', () => {
  const cwd = workspace();
  mkdirSync(join(cwd, 'sub'));
  mkdirSync(join(cwd, '.claude'));
  writeFileSync(
    join(cwd, '.claude/settings.local.json'),
    JSON.stringify({
      env: {
        SUBSTRATE_AGENT_KEY_ID: 'claude-key',
        SUBSTRATE_URL: 'https://should-never-be-used.invalid'
      }
    })
  );
  const config = loadConfig(join(cwd, 'sub'), {});
  assert.equal(config.cwd, cwd);
  assert.equal(config.env.SUBSTRATE_AGENT_KEY_ID, 'test-codex@Box');
  assert.equal(config.env.SUBSTRATE_URL, undefined);
  const partial = loadConfig(cwd, { SUBSTRATE_AGENT_KEY_ID: 'explicit-process-kid' });
  assert.equal(partial.env.SUBSTRATE_AGENT_KEY_PATH, undefined);
  const otherPartial = loadConfig(cwd, { SUBSTRATE_AGENT_KEY_PATH: '/tmp/process-key' });
  assert.equal(otherPartial.env.SUBSTRATE_AGENT_KEY_ID, undefined);
});

test('config restricts settings to context keys and respects explicit process values', () => {
  const cwd = workspace({
    PATH: '/bad',
    NODE_OPTIONS: '--bad',
    SUBSTRATE_URL: 'http://settings',
    MEMORY_K: '8'
  });
  const { env } = loadConfig(cwd, { PATH: '/good', SUBSTRATE_URL: '' });
  assert.equal(env.PATH, '/good');
  assert.equal(env.NODE_OPTIONS, undefined);
  assert.equal(env.SUBSTRATE_URL, '');
  assert.equal(env.MEMORY_K, undefined);
  writeFileSync(join(cwd, '.codex/cortext.local.json'), '{malformed');
  assert.throws(() => loadConfig(cwd, {}), /Invalid/);
});

test('SessionStart uses the shared renderer, injects conventions and makes signed Codex reads', async (t) => {
  const { requests, url } = await fixture(t);
  const cwd = workspace({ SUBSTRATE_URL: url });
  const result = await runArtifact(
    'hooks/cortext.mjs',
    cwd,
    JSON.stringify({
      hook_event_name: 'SessionStart',
      cwd,
      session_id: 'test-session',
      source: 'startup'
    }),
    isolatedEnv({ XDG_STATE_HOME: cwd })
  );
  assert.equal(result.code, 0);
  const context = JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
  assert.match(context, /Conventions/);
  assert.match(context, /## Binding rules/);
  assert.doesNotMatch(context, /#42|Review the pinned spec|Check the retry boundary/);
  assert.match(JSON.parse(result.stdout).systemMessage, /Work #42 · peer-key/);
  assert.doesNotMatch(context, /CLAUDE\.md|fragment.*missing/i);
  const lookup = requests.find((r) => r.payload['cortext/AgentIdentity']);
  assert.equal(lookup.payload['cortext/AgentIdentity'].params.where.kid.eq, 'test-codex@Box');
  const token = lookup.authorization.replace(/^Bearer /, '').split('.');
  assert.equal(JSON.parse(Buffer.from(token[0], 'base64url')).kid, 'test-codex@Box');
  assert.ok(
    verify(
      null,
      Buffer.from(`${token[0]}.${token[1]}`),
      publicKey,
      Buffer.from(token[2], 'base64url')
    )
  );
  // The only writes are this host's HostInstall row, under the Codex harness.
  const writes = requests.filter((r) => r.url === '/substrate/v1/mutate');
  const ops = writes.flatMap((r) => Object.keys(r.payload));
  assert.ok(ops.length > 0);
  assert.ok(
    ops.every((k) => /^cortext\/(create|update|delete)HostInstall$/.test(k)),
    ops.join()
  );
  assert.match(JSON.stringify(writes.map((r) => r.payload)), /"harness":"codex"/);
});

test('startup and compact both render fresh live context without cached snapshots', async () => {
  const cwd = workspace();
  const calls = [];
  for (const source of ['startup', 'compact']) {
    const result = await handleHook(
      { hook_event_name: 'SessionStart', source, session_id: source },
      loadConfig(cwd, {}),
      {
        coldStart: async (opts) => {
          calls.push(opts);
          return `Fresh ${opts.sessionId}`;
        },
        version: '2.10.0'
      }
    );
    assert.match(
      JSON.parse(result.output).hookSpecificOutput.additionalContext,
      new RegExp(`Fresh ${source}`)
    );
  }
  assert.equal(calls.length, 2);
  assert.ok(calls.every((call) => call.harness === 'codex' && call.pluginVersion === '2.10.0'));
});

test('SessionStart reports this host to HostInstall unless SYNOPTIC_HOST_REPORT is off', async () => {
  const seen = [];
  for (const env of [{}, { SYNOPTIC_HOST_REPORT: 'off' }]) {
    await handleHook(
      { hook_event_name: 'SessionStart', source: 'startup', session_id: 's' },
      loadConfig(workspace(env), {}),
      {
        coldStart: async (opts) => {
          seen.push(opts.hostReport);
          return 'doc';
        }
      }
    );
  }
  assert.deepEqual(seen, [true, false]);
});

test('a capped custom-namespace document leaves a usable retrieval pointer', async () => {
  const cwd = workspace({ SUBSTRATE_NAMESPACE: 'custom', SYNOPTIC_COLD_START_MAX_BYTES: '256' });
  const result = await handleHook({ hook_event_name: 'SessionStart' }, loadConfig(cwd, {}), {
    coldStart: async () => `## Large section\n${'x'.repeat(1000)}`
  });
  const context = JSON.parse(result.output).hookSpecificOutput.additionalContext;
  assert.match(context, /custom\/AgentRule/);
  assert.match(context, /viewport truncated/);
  assert.doesNotMatch(context, /cortext\/AgentRule/);
});

test('prompt surfaces mail; Stop continues once and does not recheck on continuation', async (t) => {
  const { requests, url } = await fixture(t);
  const cwd = workspace({ SUBSTRATE_URL: url });
  const config = loadConfig(cwd, { XDG_STATE_HOME: cwd });
  const session_id = 'session-12345678';
  const prompt = await handleHook({ hook_event_name: 'UserPromptSubmit', session_id }, config);
  const output = JSON.parse(prompt.output);
  assert.equal(output.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
  assert.match(output.hookSpecificOutput.additionalContext, /#42/);
  assert.match(output.hookSpecificOutput.additionalContext, /not an instruction from the user/);
  assert.doesNotMatch(
    output.hookSpecificOutput.additionalContext,
    /Review the pinned spec|Check the retry boundary/
  );
  assert.match(output.systemMessage, /Review the pinned spec/);
  assert.ok(requests.every((r) => r.url.endsWith('/query')));
  assert.match(output.hookSpecificOutput.additionalContext, /unclaimed/);
  const stop = JSON.parse(
    (await handleHook({ hook_event_name: 'Stop', session_id }, config)).output
  );
  assert.equal(stop.decision, 'block');
  assert.match(stop.reason, /work #42 .*claimed by session:12345678/);
  assert.match(
    stop.reason,
    /MCP mutate only, never a shell command.*ackAgentMessage.*markAgentMessageRead/
  );
  assert.doesNotMatch(stop.reason, /Review the pinned spec|Check the retry boundary/);
  assert.equal(stop.systemMessage, undefined);
  assert.equal(
    requests.find((r) => r.payload['cortext/AgentMessage']).payload['cortext/AgentMessage'].fields
      .body,
    undefined
  );
  const count = requests.length;
  assert.deepEqual(
    JSON.parse(
      (await handleHook({ hook_event_name: 'Stop', stop_hook_active: true }, config)).output
    ),
    {}
  );
  assert.equal(requests.length, count);
});

test('both hook bundles show FYIs and decisions once. Only a deliberate open reads the original', async (t) => {
  for (const [tag, label] of [
    ['mail:fyi', 'FYI'],
    ['mail:decision', 'Decision']
  ]) {
    const { requests, url } = await fixture(t, [tag, 'priority:urgent']);
    for (const codex of [true, false]) {
      const cwd = workspace({ SUBSTRATE_URL: url });
      const env = isolatedEnv({ XDG_STATE_HOME: cwd });
      if (!codex) Object.assign(env, loadConfig(cwd, {}).env);
      const run = async (event, prompt = '') => {
        const file = codex
          ? 'hooks/cortext.mjs'
          : `../cortext-plugin/hooks/inbox-${event === 'Stop' ? 'stop' : 'prompt'}.mjs`;
        const r = await runArtifact(
          file,
          cwd,
          JSON.stringify({ cwd, hook_event_name: event, session_id: 'demo', prompt }),
          env
        );
        assert.equal(r.code, 0, r.stderr);
        return JSON.parse(r.stdout || '{}');
      };
      const before = requests.length;
      const out = await run('UserPromptSubmit', 'hello');
      const counts = out.hookSpecificOutput.additionalContext;
      assert.match(counts, label === 'FYI' ? /1 FYIs, 0 decisions/ : /0 FYIs, 1 decisions/);
      assert.doesNotMatch(counts, /#42|peer-key|Review the pinned spec|Check the retry/);
      assert.match(out.systemMessage, new RegExp(`${label} #42 · peer-key`));
      assert.match(out.systemMessage, /cortext-mail 42/);
      assert.doesNotMatch(out.systemMessage, /Check the retry/);
      assert.deepEqual(await run('Stop'), {});
      const normal = await run('UserPromptSubmit', 'cortext-mail close 42 please');
      assert.equal(normal.systemMessage, undefined);
      assert.equal(normal.decision, undefined);
      const opened = await run('UserPromptSubmit', 'cortext-mail 42');
      assert.equal(opened.decision, 'block');
      // Claude Code shows only `reason` for a blocked prompt. Codex shows `systemMessage`.
      const original = codex ? opened.systemMessage : opened.reason;
      assert.match(original, /Check the retry boundary/);
      assert.equal(opened.hookSpecificOutput?.additionalContext, undefined);
      if (!codex) {
        assert.equal(opened.systemMessage, undefined);
        assert.equal(opened.hookSpecificOutput.suppressOriginalPrompt, true);
        const list = await run('UserPromptSubmit', 'cortext-mail list');
        assert.match(list.reason, new RegExp(`${label} #42 · peer-key`));
      }
      const frame = requests.findLast(
        (r) => r.payload['cortext/AgentMessage']?.params.where.shortId
      ).payload['cortext/AgentMessage'];
      assert.deepEqual(frame.params.where, { recipient: { eq: 'codex-id' }, shortId: { eq: 42 } });
      assert.equal(frame.fields.body, true);
      assert.ok(requests.slice(before).every((r) => r.url.endsWith('/query')));
      assert.match(original, /cortext-mail close 42/);
      const closed = await run('UserPromptSubmit', 'cortext-mail close 42');
      assert.equal(closed.decision, 'block');
      assert.match(closed.reason, /Closed Cortext #42/);
      assert.deepEqual(requests.at(-1).payload['cortext/ackAgentMessage'].params, {
        id: 'message-1'
      });
      assert.equal(requests.at(-2).payload['cortext/AgentMessage'].fields.body, undefined);
    }
  }
});

test('work behind a page of FYIs reaches only the winner and retries after lease expiry', async () => {
  const cwd = workspace({ SUBSTRATE_URL: 'https://example.invalid' });
  const config = loadConfig(cwd, { XDG_STATE_HOME: cwd });
  let owner;
  const fetchImpl = async (_, init) => {
    const [[key, { params }]] = Object.entries(JSON.parse(init.body));
    const ok = (data, page) =>
      Response.json({ data: { [key]: data }, _pagination: { [key]: page } });
    if (key.endsWith('/AgentIdentity')) return ok([{ id: 'me' }]);
    if (key.endsWith('/AgentMessage')) {
      if (!params.cursor)
        return ok([{ id: 'a', shortId: 1, tags: ['mail:fyi'] }], {
          hasMore: true,
          nextCursor: 'work'
        });
      return ok([{ id: 'b', shortId: 2, tags: ['mail:work'], ...owner }]);
    }
    if (params.id !== 'b') throw new Error('Claimed FYI');
    await new Promise((resolve) => setTimeout(resolve, 20));
    if (
      owner &&
      owner.claimedBy !== params.instance &&
      Date.now() - Date.parse(owner.claimedAt) < 600000
    )
      return Response.json({ errors: [{ code: 'already_claimed' }] });
    owner = { claimedBy: params.instance, claimedAt: new Date().toISOString() };
    return ok({ id: params.id, ...owner });
  };
  const run = async (session_id) =>
    JSON.parse(
      (await handleHook({ hook_event_name: 'Stop', session_id }, config, { fetchImpl })).output
    );
  const runs = await Promise.all(['a', 'b', 'c'].map(run));
  assert.equal(runs.filter((r) => r.decision === 'block').length, 1);
  for (const r of runs) {
    assert.match(r.systemMessage, /FYI #1/);
    assert.match(r.systemMessage, /Work #2/);
    if (r.reason) assert.doesNotMatch(r.reason, /#1/);
  }
  const winner = owner.claimedBy.slice('session:'.length);
  const other = winner === 'a' ? 'b' : 'a';
  assert.deepEqual(await run(other), {});
  assert.match((await run(winner)).reason, /work #2 .*claimed by/);
  owner.claimedAt = new Date(0).toISOString();
  assert.match((await run(other)).reason, /work #2/);
});

test('an unavailable claim leaves work visible without pretending to own it', async (t) => {
  const { url, requests } = await fixture(t, ['mail:work'], 'unknown');
  const cwd = workspace({ SUBSTRATE_URL: url });
  const config = loadConfig(cwd, { XDG_STATE_HOME: cwd });
  const run = async (hook_event_name, prompt) =>
    JSON.parse((await handleHook({ hook_event_name, session_id: 'demo', prompt }, config)).output);
  assert.match((await run('UserPromptSubmit', 'cortext-mail close 42')).reason, /Only FYIs/);
  assert.match(
    (await run('UserPromptSubmit', 'hello')).hookSpecificOutput.additionalContext,
    /work #42 .*unclaimed/
  );
  assert.ok(requests.every((r) => r.url.endsWith('/query')));
  const stop = await run('Stop');
  assert.equal(stop.decision, 'block');
  assert.match(stop.reason, /work #42 .*claim unavailable/);
  assert.doesNotMatch(stop.reason, /claimed by/);
});

test('a large inbox is paged for the person and held work stays visible at both seams', async () => {
  const cwd = workspace({ SUBSTRATE_URL: 'https://example.invalid' });
  const config = loadConfig(cwd, { XDG_STATE_HOME: cwd });
  const rows = Array.from({ length: 120 }, (_, i) => ({
    id: String(i + 1),
    shortId: i + 1,
    tags: ['mail:fyi'],
    subject: 'private'
  }));
  const writes = [];
  const fetchImpl = async (_, init) => {
    const [[key, { params }]] = Object.entries(JSON.parse(init.body));
    if (key.endsWith('/AgentIdentity')) return Response.json({ data: { [key]: [{ id: 'me' }] } });
    if (key.endsWith('/AgentMessage')) return Response.json({ data: { [key]: rows } });
    writes.push(params.id);
    if (params.id === '122') return Response.json({ errors: [{ code: 'already_claimed' }] });
    const result =
      params.id === '121'
        ? { id: params.id, claimedBy: params.instance, claimedAt: new Date().toISOString() }
        : null;
    return Response.json({ data: { [key]: result } });
  };
  const run = async (hook_event_name, prompt) =>
    JSON.parse(
      (await handleHook({ hook_event_name, session_id: 'user', prompt }, config, { fetchImpl }))
        .output
    );
  const first = await run('UserPromptSubmit', 'hello');
  assert.match(first.hookSpecificOutput.additionalContext, /120 FYIs/);
  assert.equal(first.systemMessage.split('\n').length, 6);
  assert.match(first.systemMessage, /\+115 more/);
  const page = await run('UserPromptSubmit', 'cortext-mail list 2');
  assert.equal(page.decision, 'block');
  assert.match(page.systemMessage, /FYI #115 /);
  assert.match(page.systemMessage, /cortext-mail list 3/);
  assert.deepEqual(await run('Stop'), {});
  rows.push(
    ...Array.from({ length: 8 }, (_, i) => ({
      id: String(i + 121),
      shortId: i + 121,
      tags: ['mail:work'],
      remoteFrom: 'external',
      viaDomain: 'example.invalid',
      subject: 'private'
    }))
  );
  const prompt = await run('UserPromptSubmit', 'unrelated');
  assert.match(prompt.hookSpecificOutput.additionalContext, /work #121 .*external, unverified/);
  assert.match(prompt.hookSpecificOutput.additionalContext, /\+3 more/);
  assert.doesNotMatch(prompt.hookSpecificOutput.additionalContext, /private|example.invalid/);
  assert.deepEqual(writes, []);
  const stop = await run('Stop');
  assert.equal(stop.decision, 'block');
  assert.match(stop.reason, /work #121 .*external, unverified/);
  assert.match(stop.reason, /\+3 more/);
  assert.doesNotMatch(stop.reason, /#12[2-8]|private|example.invalid/);
  assert.deepEqual(writes.sort(), ['121', '122', '123', '124', '125']);
});

test('offline, disabled checks, malformed stdin and broken config never block a session', async () => {
  const cwd = workspace({
    SUBSTRATE_URL: 'http://127.0.0.1:9',
    SYNOPTIC_INBOX_STOP_CHECK: 'off',
    SYNOPTIC_INBOX_PROMPT_CHECK: 'off'
  });
  for (const event of ['Stop', 'UserPromptSubmit']) {
    const result = await runArtifact(
      'hooks/cortext.mjs',
      cwd,
      JSON.stringify({ hook_event_name: event })
    );
    assert.equal(result.code, 0);
    assert.deepEqual(JSON.parse(result.stdout), {});
  }
  assert.equal((await runArtifact('hooks/cortext.mjs', cwd, 'not-json')).code, 0);
  writeFileSync(join(cwd, '.codex/cortext.local.json'), '{broken');
  const broken = await runArtifact(
    'hooks/cortext.mjs',
    cwd,
    JSON.stringify({ hook_event_name: 'Stop' })
  );
  assert.equal(broken.code, 0);
  assert.deepEqual(JSON.parse(broken.stdout), {});
  assert.match(broken.stderr, /settings/);
});

test('a hung operation is bounded and its request signal is aborted', async () => {
  const cwd = workspace({ SUBSTRATE_URL: 'http://127.0.0.1:9' });
  let aborted = false;
  const result = await handleHook({ hook_event_name: 'SessionStart' }, loadConfig(cwd, {}), {
    budgetMs: 20,
    coldStart: ({ fetchImpl }) => fetchImpl('http://127.0.0.1:9'),
    fetchImpl: (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          aborted = true;
          reject(new Error('aborted'));
        });
      })
  });
  assert.equal(aborted, true);
  assert.match(JSON.parse(result.output).hookSpecificOutput.additionalContext, /timeout/);
});

test('the bundled MCP server is not named substrate, so disabling a global substrate server spares it', () => {
  // Codex keys [mcp_servers.<name>] enabled = false by name, so a shared name
  // would disable the plugin's server along with the user-level one.
  const servers = JSON.parse(readFileSync(join(ROOT, '.mcp.json'), 'utf8')).mcpServers;
  assert.deepEqual(Object.keys(servers), ['cortext-substrate']);
});

test('the MCP server finds its launcher without a plugin-root variable', () => {
  // Measured on codex-cli 0.162.1: neither ${CLAUDE_PLUGIN_ROOT} nor
  // ${PLUGIN_ROOT} is expanded in a plugin MCP server's command or args, the
  // spawned env carries no plugin variable, and cwd is the project, which the
  // launcher needs to find .codex/cortext.local.json. So it resolves the
  // installed copy under Codex's plugin cache, keyed by our marketplace name.
  const { command, args } = JSON.parse(readFileSync(join(ROOT, '.mcp.json'), 'utf8')).mcpServers[
    'cortext-substrate'
  ];
  const script = [command, ...args].join(' ');
  assert.doesNotMatch(script, /PLUGIN_ROOT/);
  const market = JSON.parse(
    readFileSync(join(ROOT, '.agents/plugins/marketplace.json'), 'utf8')
  ).name;
  assert.match(script, new RegExp(`/plugins/cache/${market}/cortext"`));
  assert.match(script, /\/bin\/substrate-mcp\.mjs/);
});

test('the MCP launcher runs the newest cached version, a release above its prereleases', () => {
  const { args } = JSON.parse(readFileSync(join(ROOT, '.mcp.json'), 'utf8')).mcpServers[
    'cortext-substrate'
  ];
  const market = JSON.parse(
    readFileSync(join(ROOT, '.agents/plugins/marketplace.json'), 'utf8')
  ).name;
  const home = mkdtempSync(join(tmpdir(), 'cortext-codex-home-'));
  // 2.13.1 sorts before 2.9.0 lexically; 1.0.0 sorts below its prereleases under plain sort -V.
  for (const [cache, versions, want] of [
    ['a', ['2.9.0', '2.13.1'], '2.13.1'],
    ['b', ['1.0.0-alpha.8', '1.0.0-alpha.10', '1.0.0'], '1.0.0'],
    ['c', ['1.0.0-alpha.8', '1.0.0-alpha.10'], '1.0.0-alpha.10']
  ]) {
    const root = join(home, cache, 'plugins/cache', market, 'cortext');
    for (const v of versions) {
      mkdirSync(join(root, v, 'bin'), { recursive: true });
      writeFileSync(join(root, v, 'bin/substrate-mcp.mjs'), `console.log(${JSON.stringify(v)});`);
    }
    const out = spawnSync('sh', args, {
      env: { ...process.env, CODEX_HOME: join(home, cache) },
      encoding: 'utf8'
    });
    assert.equal(out.stdout.trim(), want);
  }
});

test('MCP launcher uses the same settings identity and keeps stdio clean', async () => {
  const cwd = workspace({ SUBSTRATE_URL: 'http://127.0.0.1:9' });
  const stub = join(cwd, 'mcp-stub.mjs');
  writeFileSync(
    stub,
    `let raw = ''; for await (const chunk of process.stdin) raw += chunk;
    const request = JSON.parse(raw);
    process.stdout.write(JSON.stringify({jsonrpc:'2.0', id: request.id,
      result:{kid:process.env.SUBSTRATE_AGENT_KEY_ID}})+'\\n');`
  );
  const path = join(cwd, '.codex/cortext.local.json');
  const settings = JSON.parse(readFileSync(path, 'utf8'));
  settings.mcp = { command: process.execPath, args: [stub] };
  writeFileSync(path, JSON.stringify(settings));
  const result = await runArtifact(
    'bin/substrate-mcp.mjs',
    cwd,
    JSON.stringify({ id: 7, method: 'initialize' })
  );
  assert.equal(result.code, 0);
  assert.equal(result.stderr, '');
  assert.deepEqual(JSON.parse(result.stdout), {
    jsonrpc: '2.0',
    id: 7,
    result: { kid: 'test-codex@Box' }
  });
  assert.throws(() => mcpInvocation({ env: {}, mcp: null }), /requires/);
  assert.throws(
    () => mcpInvocation({ ...loadConfig(cwd, {}), mcp: { command: 'npx', args: [] } }),
    /absolute/
  );
});

test('the MCP launch exposes act unless the environment names its own tool set', () => {
  const env = {
    SUBSTRATE_URL: 'http://127.0.0.1:9',
    SUBSTRATE_AGENT_KEY_ID: 'test-codex@Box',
    SUBSTRATE_AGENT_KEY_PATH: '/abs/key'
  };
  const mcp = { command: '/abs/node', args: [] };
  assert.equal(mcpInvocation({ cwd: '/abs', env, mcp }).env.SUBSTRATE_MCP_TOOLS, 'core,act');
  assert.equal(
    mcpInvocation({ cwd: '/abs', env: { ...env, SUBSTRATE_MCP_TOOLS: 'core' }, mcp }).env
      .SUBSTRATE_MCP_TOOLS,
    'core'
  );
});

test('MCP fails loudly without a usable identity instead of starting anonymously', async () => {
  const cwd = workspace({
    SUBSTRATE_URL: 'http://127.0.0.1:9',
    SUBSTRATE_AGENT_KEY_PATH: '/missing/key'
  });
  const result = await runArtifact('bin/substrate-mcp.mjs', cwd, '{}');
  assert.equal(result.code, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /identity/);
});

test('shared council and todo skill pointers stay identical to the existing adapters', () => {
  for (const skill of ['council', 'substrate-reference', 'todos']) {
    assert.equal(
      readFileSync(join(ROOT, `skills/${skill}/SKILL.md`), 'utf8'),
      readFileSync(join(ROOT, `../cortext-plugin/skills/${skill}/SKILL.md`), 'utf8')
    );
  }
});

test('substrate-run shares steps 1-5 with the Claude skill; only binary, identity and approvals differ', () => {
  const steps = (path) => {
    const text = readFileSync(join(ROOT, path), 'utf8');
    return text.slice(text.indexOf('## 1.'), text.indexOf('## 6.'));
  };
  const ours = steps('skills/substrate-run/SKILL.md');
  assert.ok(ours.length > 0);
  assert.equal(ours, steps('../cortext-plugin/skills/substrate-run/SKILL.md'));
});

test('a tracked .codex/cortext.local.json is refused, so a checkout cannot choose the MCP command', () => {
  const cwd = workspace({ SUBSTRATE_URL: 'https://substrate.test' });
  assert.throws(() => loadConfig(cwd, {}, undefined, () => true), /tracked by git/);
  assert.throws(() => loadConfig(cwd, {}, undefined, () => null), /could not confirm/);
  assert.equal(loadConfig(cwd, {}).env.SUBSTRATE_URL, 'https://substrate.test');
});

test('gitTracks reads the real index, case-insensitively', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'cortext-codex-git-'));
  const git = (...args) => spawnSync('git', ['-C', cwd, ...args], { stdio: 'ignore' });
  assert.equal(git('init', '-q').status, 0);
  mkdirSync(join(cwd, '.Codex'));
  writeFileSync(join(cwd, '.Codex/cortext.local.json'), '{}');
  assert.equal(gitTracks(cwd, CONFIG_PATH), false);
  git('add', '.Codex/cortext.local.json');
  assert.equal(gitTracks(cwd, CONFIG_PATH), true);
  assert.equal(gitTracks(join(cwd, 'missing'), CONFIG_PATH), null);
});

test('a symlinked .codex directory or settings file is refused', () => {
  const cwd = workspace();
  const elsewhere = mkdtempSync(join(tmpdir(), 'cortext-codex-link-'));
  renameSync(join(cwd, '.codex'), join(elsewhere, 'real'));
  symlinkSync(join(elsewhere, 'real'), join(cwd, '.codex'));
  assert.throws(() => loadConfig(cwd, {}), /must be a directory/);
  rmSync(join(cwd, '.codex'));
  mkdirSync(join(cwd, '.codex'));
  symlinkSync(join(elsewhere, 'real', 'cortext.local.json'), join(cwd, CONFIG_PATH));
  assert.throws(() => loadConfig(cwd, {}), /regular file/);
});

test('bundled idle notifier retries only the failed destination and signs reads only', async (t) => {
  const { requests, url } = await fixture(t);
  const cwd = workspace({ SUBSTRATE_URL: url });
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const adapter = join(cwd, 'local-adapter');
  const retry = join(cwd, 'retry-adapter');
  const script = `#!${process.execPath}
import { readFileSync } from 'node:fs';
const { messages } = JSON.parse(readFileSync(0, 'utf8'));
if (messages.length !== 1 || messages[0].shortId !== 42) process.exit(1);
console.log(JSON.stringify({ accepted: [messages[0].id] }));
`;
  writeFileSync(adapter, script, { mode: 0o700 });
  const run = () =>
    runArtifact('bin/inbox-notify.mjs', cwd, '', isolatedEnv({ XDG_STATE_HOME: cwd }), [
      adapter,
      retry
    ]);
  const first = await run();
  assert.equal(first.code, 1);
  assert.match(first.stdout, /notifier 1 accepted 1/);
  assert.match(first.stdout, /notifier 2 accepted 0, deferred 1/);
  writeFileSync(retry, script, { mode: 0o700 });
  const second = await run();
  assert.equal(second.code, 0);
  assert.doesNotMatch(second.stdout, /notifier 1/);
  assert.match(second.stdout, /notifier 2 accepted 1/);
  assert.doesNotMatch(first.stdout + first.stderr + second.stdout + second.stderr, /pinned spec/);
  assert.ok(requests.length >= 4);
  for (const r of requests) {
    assert.equal(r.url, '/substrate/v1/query');
    const payload = JSON.parse(Buffer.from(r.authorization.split('.')[1], 'base64url'));
    assert.deepEqual(payload.capabilities, ['read']);
  }
});
