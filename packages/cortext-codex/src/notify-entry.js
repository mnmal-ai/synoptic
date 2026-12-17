#!/usr/bin/env node
import { loadConfig } from './config.js';
import { notify } from './inbox-notify.js';

process.umask(0o077);
const paths = process.argv.slice(2);
if (!paths.length || paths.includes('--help')) {
  console.log('Usage: node bin/inbox-notify.mjs [--desktop] [/absolute/notifier ...]');
  if (!paths.length) process.exitCode = 1;
} else {
  try {
    const results = await notify(loadConfig(process.cwd()).env, paths);
    for (const [i, result] of results.entries()) {
      const label = `Cortext notifier ${i + 1}`;
      if (result.status === 'rejected') {
        console.error(`${label} unavailable or already running.`);
        process.exitCode = 1;
      } else {
        const { accepted, deferred } = result.value;
        if (accepted || deferred)
          console.log(`${label} accepted ${accepted}, deferred ${deferred}.`);
        if (deferred) process.exitCode = 1;
      }
    }
  } catch {
    console.error('Cortext notification failed. Check the settings, signing identity and inbox.');
    process.exitCode = 1;
  }
}
