import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { createAgentAuth, makeSignedFetch } from '../../synoptic/src/agent-auth.js';
import { resolveIdentityId } from '../../synoptic/src/inbox.js';
import { MAIL_FIELDS_RELAY, sanitizeText, toWatchMessage } from '../../synoptic/src/inbox-push.js';
import { substrateQuery } from '../../synoptic/src/substrate-http.js';

function excerpt(value, length) {
  const text = sanitizeText(String(value ?? '')).trim();
  const head = Array.from(text.slice(0, 2 * length))
    .slice(0, length)
    .join('');
  return head.length < text.length ? `${head}…` : head;
}

// Read the current unread set on every pass. A failed destination can retry after
// restart, but mail handled by another session in the meantime drops out.
export async function pendingMail(env, fetchImpl) {
  const substrateUrl = env.SUBSTRATE_URL;
  const namespace = env.SUBSTRATE_NAMESPACE ?? 'cortext';
  const agentKid = env.SUBSTRATE_AGENT_KEY_ID;
  const recipient = await resolveIdentityId({ substrateUrl, namespace, agentKid, fetchImpl });
  if (!recipient) throw new Error('Unknown inbox identity');
  const key = `${namespace}/AgentMessage`;
  const messages = new Map();
  const cursors = new Set();
  let cursor;
  do {
    let page;
    const data = await substrateQuery(
      substrateUrl,
      {
        [key]: {
          params: {
            where: {
              recipient: { eq: recipient },
              status: { eq: 'unread' },
              archived: { eq: false }
            },
            orderBy: [{ shortId: 'desc' }],
            limit: 100,
            ...(cursor ? { cursor } : {})
          },
          fields: {
            id: true,
            shortId: true,
            subject: true,
            body: true,
            _metadata: true,
            ...Object.fromEntries(MAIL_FIELDS_RELAY.map((field) => [field, true]))
          }
        }
      },
      { fetchImpl, onPagination: (pages) => (page = pages[key]) }
    );
    if (!Array.isArray(data[key])) throw new Error('Missing inbox response');
    for (const row of data[key]) {
      const m = toWatchMessage(row, { kid: agentKid, urgentFrom: [] });
      if (m.held || m.fromSelf) continue;
      if (typeof m.id !== 'string' || !m.id || !Number.isSafeInteger(m.shortId)) {
        throw new Error('Invalid inbox message');
      }
      messages.set(m.id, {
        id: m.id,
        shortId: m.shortId,
        from: excerpt(m.from, 256),
        createdAt: m.createdAt,
        subject: excerpt(m.subject, 160),
        preview: excerpt(m.body, 320)
      });
    }
    if (!page?.hasMore) break;
    cursor = page.nextCursor;
    if (!cursor || cursors.has(cursor)) throw new Error('Invalid inbox cursor');
    cursors.add(cursor);
  } while (cursor);
  return [...messages.values()];
}

// Only numeric references may appear on a lock screen. Keep all peer text
// out of shell commands, AppleScript, process arguments and diagnostics.
export async function desktopNotice(
  messages,
  platform = process.platform,
  run = promisify(execFile)
) {
  const ids = messages.map(({ shortId }) => {
    if (!Number.isSafeInteger(shortId)) throw new Error('Invalid mail number');
    return `#${shortId}`;
  });
  const text = `Unread agent mail ${ids.join(', ')}`;
  const options = { timeout: 10_000, killSignal: 'SIGKILL' };
  if (platform === 'darwin') {
    await run(
      '/usr/bin/osascript',
      ['-e', `display notification "${text}" with title "Cortext"`],
      options
    );
  } else if (platform === 'linux') {
    await run('/usr/bin/notify-send', ['Cortext', text], options);
  } else {
    throw new Error('Use an absolute notifier path on this platform');
  }
  return messages.map((m) => m.id);
}

function invoke(path, messages) {
  if (path === '--desktop') return desktopNotice(messages);
  return new Promise((resolve, reject) => {
    const child = execFile(
      path,
      [],
      {
        timeout: 45_000,
        killSignal: 'SIGKILL',
        maxBuffer: 16_384,
        cwd: homedir(),
        env: { HOME: homedir(), PATH: '/usr/bin:/bin' }
      },
      (error, stdout) => {
        if (error) return reject(error);
        try {
          resolve(JSON.parse(stdout).accepted);
        } catch (err) {
          reject(err);
        }
      }
    );
    child.stdin.on('error', reject);
    child.stdin.end(JSON.stringify({ messages }));
  });
}

// Each destination has its own transaction, so a busy editor cannot block
// an independent alert. A concurrent copy skips a locked destination.
export async function deliverOnce(file, path, messages, send = invoke) {
  const db = new DatabaseSync(file);
  try {
    db.exec(`BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS notices (id TEXT PRIMARY KEY, accepted INTEGER, attempted INTEGER)`);
    const find = db.prepare('SELECT accepted, attempted FROM notices WHERE id = ?');
    const pending = messages
      .map((message) => ({ message, last: find.get(message.id) }))
      .filter(({ last }) => !last?.accepted)
      .sort((a, b) => (a.last?.attempted ?? 0) - (b.last?.attempted ?? 0));
    const batch = pending.slice(0, 12).map(({ message }) => message);
    if (!batch.length) return { accepted: 0, deferred: 0 };
    let accepted = [];
    try {
      const ids = await send(path, batch);
      if (Array.isArray(ids) && ids.every((id) => batch.some((m) => m.id === id))) {
        accepted = [...new Set(ids)];
      }
    } catch {
      // No receipt. Rotate this batch behind untried mail even on timeout.
    }
    const save = db.prepare('INSERT OR REPLACE INTO notices VALUES (?, ?, ?)');
    const now = Date.now();
    for (const m of batch) save.run(m.id, Number(accepted.includes(m.id)), now);
    db.exec('COMMIT');
    return { accepted: accepted.length, deferred: pending.length - accepted.length };
  } finally {
    db.close();
  }
}

export async function notify(env, paths) {
  if (!paths.length || paths.some((path) => path !== '--desktop' && !isAbsolute(path))) {
    throw new Error('Supply absolute notifier paths');
  }
  if (env.SYNOPTIC_INBOX_PUSH === 'off') return [];
  const auth = createAgentAuth(env, { capabilities: ['read'] });
  if (auth.warning || !env.SUBSTRATE_AGENT_KEY_ID || !env.SUBSTRATE_URL) {
    throw new Error('A configured signing identity and endpoint are required');
  }
  const messages = await pendingMail(env, makeSignedFetch(auth.getAuthHeader));
  const state = process.env.XDG_STATE_HOME;
  const dir = join(
    state && isAbsolute(state) ? state : join(homedir(), '.local', 'state'),
    'cortext-codex'
  );
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const mailbox = [
    new URL(env.SUBSTRATE_URL).href.replace(/\/+$/, ''),
    env.SUBSTRATE_NAMESPACE ?? 'cortext',
    env.SUBSTRATE_AGENT_KEY_ID
  ];
  return Promise.allSettled(
    [...new Set(paths)].map((path) => {
      const key = createHash('sha256')
        .update(JSON.stringify([...mailbox, path]))
        .digest('hex');
      return deliverOnce(join(dir, `notify-${key}.sqlite`), path, messages);
    })
  );
}
