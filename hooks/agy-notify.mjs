#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { agyAttended, agyLastReply, boardReminder, handleHook } from '../cli/lib/notify.mjs';
import { rulesReminder } from '../cli/lib/rules.mjs';
import { installGuide } from '../cli/lib/boardguide.mjs';

const safely = read => { try { return read(); } catch { return ''; } };

async function hook(payload) {
  if (!agyAttended(payload)) return {};
  const cwd = payload?.cwd || payload?.workspacePaths?.[0] || process.cwd();
  const event = payload?.hookEventName;
  if (event === 'SessionStart') {
    safely(() => installGuide(cwd));
    const context = [safely(() => rulesReminder(cwd)), safely(() => boardReminder(cwd))].filter(Boolean).join('\n\n');
    try { await handleHook({ hook_event_name: 'SessionStart', cwd }); } catch {}
    return context ? { injectSteps: [{ systemMessage: { systemMessage: context } }] } : {};
  }
  if (event === 'Stop') {
    if (payload.terminationReason === 'ERROR') {
      await handleHook({ hook_event_name: 'StopFailure', cwd, error_details: payload.error || 'Antigravity turn ended with ERROR' });
    } else if (payload.terminationReason === 'NO_TOOL_CALL') {
      const reply = agyLastReply(payload.transcriptPath);
      await handleHook({ hook_event_name: 'Stop', cwd, last_assistant_message: reply });
    }
  }
  return {};
}

// Antigravity expects exactly one protojson object, even when the hook has nothing to do.
let out = {};
try { out = await hook(JSON.parse(readFileSync(0, 'utf8'))); } catch {}
process.stdout.write(JSON.stringify(out), () => process.exit(0));
