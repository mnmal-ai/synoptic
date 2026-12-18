import type { EngineInterface, On, RenderElement } from 'claude-code';
import { atom, read, update } from 'claude-code';
import { stripBodyControls } from '../../synoptic/src/inbox-push.js';
import { closeHint, receipt } from '../../synoptic/src/mail-reference.js';
import type { InboxMessage } from '../types';
import { el } from './el.js';
import { parseMailRow, parseMailSend } from './mail-text.js';
import { mailCard } from './mail-view.js';
import { query } from './substrate-mcp.js';

// Agent mail in this session's transcript drawn as cards (mail-view.ts): received rows and sent
// calls. Each card folds to a preview and opens to the whole body; ctrl+o keeps the rows as the
// model read them.

// The tag declines what the first version stored: shortIds as numbers.
export const openMail = atom({ plugin: 'cortext', key: 'mailOpen' }, [], { shape: 'mail-2' });

function toggler($: EngineInterface, id: string): () => Promise<unknown> {
  return () =>
    update($, openMail, (prev) => {
      const ids = prev ?? [];
      return ids.includes(id) ? ids.filter((n) => n !== id) : [...ids, id].slice(-200);
    });
}

type Receipt = { header: string; full: string; id: string; body?: string };
export type Receipts = Map<string, Receipt>;

const placed = { plugin: 'cortext', key: 'mailPlaced' } as const;

// Re-place the same rows after a module reload. Keep headers in session
// state, and discard any expanded body with the old module.
export async function restoreReceipts(rows: Receipts, $: EngineInterface) {
  const { value: ids = [] } = await $.state.get(placed);
  for (const id of ids) {
    if (rows.has(id)) continue;
    const { value } = await $.state.get({ plugin: 'cortext', key: 'mailReceipt', id });
    if (!value) continue;
    rows.set(id, { ...value });
    await $.ui.place({ id });
  }
}

export async function showReceipt(rows: Receipts, $: EngineInterface, m: InboxMessage) {
  const id = `mail-${m.shortId}`;
  const header = receipt(m);
  const row = { header, full: receipt(m, true) + closeHint(m), id: m.id };
  rows.set(id, { ...row });
  try {
    await $.state.set({ plugin: 'cortext', key: 'mailReceipt', id }, row);
    if ((await $.ui.place({ id })).isPlaced) {
      await update($, placed, (prev) =>
        [...(prev ?? []).filter((key) => key !== id), id].slice(-500)
      );
      return;
    }
  } catch {
    // An older host may have only ui.log.
  }
  $.ui.log(`${header} · cortext-mail ${m.shortId}`);
}

async function toggleReceipt($: EngineInterface, row: Receipt, id: string) {
  if (row.body !== undefined) delete row.body;
  else {
    try {
      const ns = (await $.env.get('SUBSTRATE_NAMESPACE')) || 'cortext';
      const server = (await $.env.get('SYNOPTIC_SUBSTRATE_MCP')) || 'substrate';
      const [original] = await query<{ body: string }>({ ns, server }, $, 'AgentMessage', {
        params: { where: { id: { eq: row.id } }, limit: 1 },
        fields: { body: true }
      });
      if (!original) throw new Error('Unavailable');
      row.body = stripBodyControls(original.body) || '(empty message)';
    } catch {
      $.ui.log('Cortext mail unavailable. Try opening it again.');
      return;
    }
  }
  await update($, openMail, (prev) => {
    const ids = (prev ?? []).filter((key) => key !== id);
    return row.body === undefined ? ids : [...ids, id].slice(-200);
  });
}

export function registerMailCard(on: On, rows: Receipts): void {
  // Placed rows belong only to the display. The body is fetched on demand and
  // drawn as plain text, without interpreting links or Markdown from a peer.
  on('ui.render', { component: 'Placed' }, async ($, e, next) => {
    const id = e.props.id;
    const row = rows.get(id);
    if (e.props.plugin !== 'cortext' || !row) return next(e);
    const { Box, Button, Text } = $.ui.resolve(e);
    const open = (await read($, openMail)).includes(id) && row.body !== undefined;
    return el(
      Box,
      { flexDirection: 'column' },
      el(
        Box,
        { flexDirection: 'row', gap: 1 },
        el(Text, { wrap: open ? 'wrap' : 'truncate-end' }, open ? row.full : row.header),
        el(
          Button,
          { key: `${id}-toggle`, plain: true, onPress: () => toggleReceipt($, row, id) },
          open ? 'Hide' : 'Open'
        )
      ),
      open ? el(Text, { wrap: 'wrap' }, row.body) : null
    );
  });

  // Existing transcripts can still contain the older user-role mail rows.
  on('ui.render', { component: 'UserMessage' }, async ($, e, next) => {
    if (e.props.isExpanded) return next(e); // ctrl+o shows the row as the model read it
    const row = parseMailRow(e.props.text);
    if (!row) return next(e);
    const id = `in-${row.shortId}`;
    return mailCard($.ui.resolve(e), e.surface, {
      key: `mail-${row.shortId}`,
      dir: 'in',
      shortId: row.shortId,
      peer: row.via ? `${row.from} (via ${row.via}, unverified)` : row.from,
      when: row.date,
      subject: row.subject,
      body: row.body,
      isReply: row.isReply,
      isOpen: (await read($, openMail)).includes(id),
      onToggle: toggler($, id)
    });
  });

  // A send through the substrate MCP server: the call's own row, and the mail as a card under it.
  on('ui.render', { component: 'ToolUse' }, async ($, e, next) => {
    const sent = parseMailSend(e.props.tool, e.props.input);
    if (!sent || e.props.isExpanded) return next(e);
    const row = await next(e);
    if (e.props.isErrored || e.props.isInterrupted) return row;
    const id = `out-${e.props.tool_use_id}`;
    const card = mailCard($.ui.resolve(e), e.surface, {
      key: `sent-${e.props.tool_use_id}`,
      dir: 'out',
      peer: sent.to,
      when: e.props.isRunning ? 'sending…' : '',
      subject: sent.subject,
      body: sent.body,
      isOpen: (await read($, openMail)).includes(id),
      onToggle: toggler($, id)
    });
    const { Box } = $.ui.resolve(e);
    return el(Box, { flexDirection: 'column', gap: 1 }, row as RenderElement, card);
  });
}
