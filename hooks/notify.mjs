#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { attended, boardReminder, handleHook } from '../cli/lib/notify.mjs';
import { rulesReminder } from '../cli/lib/rules.mjs';
import { installGuide } from '../cli/lib/boardguide.mjs';

const safely = read => { try { return read(); } catch { return ''; } };

try {
  const payload = JSON.parse(readFileSync(0, 'utf8'));
  // Claude Code and Codex both add a SessionStart hook's additionalContext to the session.
  // It is context, not a notice, so it does not depend on notification channels.
  if (payload?.hook_event_name === 'SessionStart' && !process.env.FF_CHILD && attended(payload)) {
    const cwd = payload.cwd ?? process.cwd();
    // A new plugin version refreshes the board guide beside the user rules; silent either way.
    safely(() => installGuide(cwd));
    const context = [safely(() => rulesReminder(cwd)), safely(() => boardReminder(cwd))].filter(Boolean).join('\n\n');
    if (context) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: context } }));
  }
  await handleHook(payload);
} catch {}
process.exit(0);
