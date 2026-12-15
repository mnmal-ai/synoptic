import { cut } from './text.js';

// Text a shared session writes to its feed and a viewer reads back. No engine imports, so vitest
// covers it in CI.

export const TOOL_TEXT_MAX = 160;

/** A tool call as a feed shows it: its own description, the file it touched or the URL's host, never its output. */
export function toolSummary(tool: string, input: Record<string, unknown>): string {
  const pick = (k: string): string | undefined =>
    typeof input[k] === 'string' && input[k] !== '' ? (input[k] as string) : undefined;
  const said = pick('description');
  if (said !== undefined) return cut(said, TOOL_TEXT_MAX);
  const file = pick('file_path') ?? pick('notebook_path') ?? pick('path');
  if (file !== undefined) return file.split('/').filter(Boolean).at(-1) ?? file;
  const url = pick('url');
  if (url !== undefined) return urlHost(url) || tool;
  return tool;
}

/** A URL's host alone: no credentials before an `@`, no port, no path. '' when it has none. */
function urlHost(url: string): string {
  const authority = /^[a-z][a-z0-9+.-]*:\/\/([^/?#\\]*)/i.exec(url)?.[1] ?? '';
  return authority.slice(authority.lastIndexOf('@') + 1).replace(/:\d*$/, '');
}

/**
 * Whether a submitted prompt is the person's own words: typed at the prompt or sent from their
 * phone, never a slash command, a hidden prompt, a plugin's wake-up or a peer's message.
 */
export function isPersonsPrompt(e: {
  command?: unknown;
  isMeta?: true;
  origin?: { kind: string };
}): boolean {
  const kind = e.origin?.kind;
  return e.command === undefined && e.isMeta !== true && (kind === 'composer' || kind === 'bridge');
}
