import { EventEmitter, once } from 'node:events';
import WebSocket from 'ws';

const busy = (thread) => thread?.status?.type === 'active';

/** Keep the notice outside Codex's queue. Resume and start under one connection. */
export async function deliverMailTurn(
  rpc,
  threadId,
  notice,
  messageId,
  reserveWake = () => true,
  confirm = () => true
) {
  const params = { threadId };
  const current = await rpc('thread/read', { ...params, includeTurns: false });
  if (busy(current.thread)) return false;

  let resumed;
  try {
    resumed = await rpc('thread/resume', { ...params, excludeTurns: true });
  } catch (error) {
    if (/active writer/i.test(error.message)) return false;
    throw error;
  }
  if (resumed.thread?.id !== threadId) throw new Error('Unexpected Codex thread.');
  if (busy(resumed.thread)) return false;
  if (resumed.thread?.status?.type !== 'idle') throw new Error('Codex thread is not ready.');

  // Reserve only after acquiring an idle writer. An uncertain send may have started a turn.
  if (!reserveWake()) return 'limited';
  const response = await rpc('turn/start', {
    ...params,
    clientUserMessageId: messageId,
    input: [{ type: 'text', text: notice }]
  });
  return confirm(response.turn);
}

export async function startMailTurn({
  socketPath,
  threadId,
  notice,
  messageId,
  reserveWake,
  signal
}) {
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(15000)]);
  const ws = new WebSocket(`ws+unix://${socketPath}:/`);
  ws.on('error', () => {});
  const events = new EventEmitter();
  const completed = new Map();
  ws.on('close', () => events.emit('change'));
  ws.on('message', (data) => {
    const frame = JSON.parse(data.toString());
    if (frame.method !== 'turn/completed' || frame.params?.threadId !== threadId) return;
    const turn = frame.params.turn;
    completed.set(turn.id, turn.status);
    events.emit('change');
  });
  async function confirm(turn) {
    if (typeof turn?.id !== 'string') throw new Error('Codex did not return a turn ID.');
    if (turn.status === 'completed') return true;
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(120000)]);
    while (!completed.has(turn.id)) {
      if (ws.readyState !== WebSocket.OPEN) throw new Error('Codex disconnected during mail.');
      await once(events, 'change', { signal: deadline });
    }
    if (completed.get(turn.id) !== 'completed') throw new Error('Codex mail did not complete.');
    return true;
  }
  let sequence = 0;
  const rpc = (method, params) =>
    new Promise((resolve, reject) => {
      if (timeout.aborted) {
        reject(timeout.reason);
        return;
      }
      const id = ++sequence;
      const finish = (error, result) => {
        timeout.removeEventListener('abort', abort);
        ws.off('message', read);
        ws.off('close', close);
        if (error) reject(error);
        else resolve(result);
      };
      const abort = () => finish(timeout.reason);
      const close = () => finish(new Error('Codex disconnected.'));
      const read = (data) => {
        const frame = JSON.parse(data.toString());
        if (
          frame.id !== id ||
          Object.hasOwn(frame, 'method') ||
          (!Object.hasOwn(frame, 'result') && !Object.hasOwn(frame, 'error'))
        )
          return;
        finish(frame.error ? new Error(frame.error.message) : null, frame.result);
      };
      timeout.addEventListener('abort', abort, { once: true });
      ws.on('message', read);
      ws.once('close', close);
      ws.send(JSON.stringify({ id, method, params }), (error) => {
        if (error) finish(error);
      });
    });

  try {
    await once(ws, 'open', { signal: timeout });
    await rpc('initialize', {
      clientInfo: { name: 'cortext-mail', version: '1' },
      capabilities: { experimentalApi: true }
    });
    ws.send(JSON.stringify({ method: 'initialized' }));
    return await deliverMailTurn(rpc, threadId, notice, messageId, reserveWake, confirm);
  } finally {
    ws.terminate();
  }
}
