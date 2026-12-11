const HOUR_MS = 60 * 60 * 1000;

// One database per Substrate mailbox, shared by all of its selected Codex chats.
export function prepareWakeBudget(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS mail_wakes (at INTEGER NOT NULL, chat_id TEXT NOT NULL)
  `);
  const prune = db.prepare('DELETE FROM mail_wakes WHERE at <= ?');
  // Check and reserve in one statement so another watcher cannot spend the same slot.
  const reserve = db.prepare(`
    INSERT INTO mail_wakes (at, chat_id)
    SELECT ?, ?
    WHERE (SELECT count(*) FROM mail_wakes WHERE at > ?) < 6
      AND (SELECT count(*) FROM mail_wakes WHERE at > ? AND chat_id = ?) < 2
  `);

  return (chatId, now = Date.now()) => {
    const cutoff = now - HOUR_MS;
    prune.run(cutoff);
    return reserve.run(now, chatId, cutoff, cutoff, chatId).changes === 1;
  };
}
