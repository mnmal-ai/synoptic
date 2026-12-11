import { once } from 'node:events';
import WebSocket from 'ws';

const busy = (thread) => thread?.status?.type === 'active';

/** Keep the notice outside Codex's queue. Resume and start under one connection. */
export async function deliverMailTurn(rpc, threadId, notice, messageId, reserveWake = () => true) {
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
  await rpc('turn/start', {
    ...params,
    clientUserMessageId: messageId,
    input: [{ type: 'text', text: notice }]
  });
  return true;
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
        if (frame.id !== id) return;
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
    return await deliverMailTurn(rpc, threadId, notice, messageId, reserveWake);
  } finally {
    ws.terminate();
  }
}
