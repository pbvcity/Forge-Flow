import { readConfig } from './config.mjs';
import { createHash } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { followupLine, localDate, readFollowups } from './followups.mjs';
import { latestRun, runIsLive } from './run.mjs';
import { jsonFile } from './fsx.mjs';
import { isAlive } from './proc.mjs';
import { boardCounts, boardInfo, postCard, resolveBoardTool } from './board.mjs';

const STALE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_DETAIL = 500;
const LABELS = {
  en: { done: 'Finished', waiting: 'Waiting for you', permission: 'Needs your approval', failed: 'Failed', paused: 'Paused', 'run-done': 'Run finished', 'run-failed': 'Run did not finish', 'run-paused': 'Run paused', 'task-done': 'Task finished', 'phase-done': 'Phase finished', 'task-stuck': 'Task stuck', followups: 'Follow-ups due', message: 'Message', test: 'Test message' },
  zh: { done: '任务完成', waiting: '等你回应', permission: '等你批准', failed: '出错了', paused: '已暂停', 'run-done': '后台运行完成', 'run-failed': '后台运行未完成', 'run-paused': '后台运行已暂停', 'task-done': '后台任务完成', 'phase-done': '阶段完成', 'task-stuck': '任务卡住', followups: '有跟进到期', message: '消息', test: '测试消息' },
};

export function parseEnvFile(text) {
  const values = {};
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (match) values[match[1]] = match[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  return values;
}

export function notifySettings(env = process.env, home = homedir()) {
  let file = {};
  try { file = parseEnvFile(readFileSync(join(home, '.ff/notify.env'), 'utf8')); } catch {}
  const value = key => String(env[key] ?? file[key] ?? '').trim();
  return {
    webhook: value('FF_NOTIFY_WEBHOOK'),
    botToken: value('FF_TELEGRAM_BOT_TOKEN'),
    chatId: value('FF_TELEGRAM_CHAT_ID'),
    lang: value('FF_NOTIFY_LANG') === 'zh' ? 'zh' : 'en',
  };
}

export function notifyChannels(settings) {
  return [settings.webhook ? 'webhook' : '', settings.botToken && settings.chatId ? 'telegram' : ''].filter(Boolean);
}

export function redact(text) {
  return String(text ?? '')
    .replace(/\bsk-[A-Za-z0-9_-]{20,}/g, '[hidden]')
    .replace(/\bgh[pousr]_[A-Za-z0-9]{20,}/g, '[hidden]')
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, '[hidden]')
    .replace(/\b\d{6,}:[A-Za-z0-9_-]{30,}\b/g, '[hidden]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/gi, 'Bearer [hidden]')
    .replace(/\b([A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|API_?KEY)[A-Z0-9_]*)(["']?)\s*[=:]\s*(?:"[^"]*"|'[^']*'|[^\s,}]+)/gi, '$1$2=[hidden]');
}

// The board link sits on its own last line, outside the length cap, so a long detail never cuts it off.
export function noticeText({ event, project, detail, link }, lang = 'en') {
  const body = redact(detail).trim();
  const short = body.length > MAX_DETAIL ? `${body.slice(0, MAX_DETAIL)}…` : body;
  return [`${project} @ ${hostname().split('.')[0]}: ${LABELS[lang][event] ?? event}`, short, link].filter(Boolean).join('\n');
}

// The project's board address, or '' without one; reading it never fails a notice.
export function boardLink(cwd) {
  try { return boardInfo(cwd)?.url ?? ''; } catch { return ''; }
}

async function post(url, body, fetcher, timeoutMs) {
  const response = await fetcher(url, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status });
  return response.status;
}

function logAttempt(home, entry) {
  try {
    const file = join(home, '.ff/notify-log.jsonl');
    mkdirSync(join(home, '.ff'), { recursive: true });
    let lines = [];
    try { lines = readFileSync(file, 'utf8').trimEnd().split('\n').filter(Boolean); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    lines.push(JSON.stringify(entry));
    writeFileSync(file, `${lines.slice(-200).join('\n')}\n`);
  } catch {}
}

// Failures name the channel and status only, because a Telegram URL contains the token.
export async function sendNotice(notice, { home = homedir(), settings = notifySettings(process.env, home), fetcher = fetch, timeoutMs = 10000 } = {}) {
  const text = noticeText(notice, settings.lang);
  const sends = [];
  if (settings.webhook) sends.push(['webhook', settings.webhook, { text, event: notice.event, project: notice.project }]);
  if (settings.botToken && settings.chatId) sends.push(['telegram', `https://api.telegram.org/bot${settings.botToken}/sendMessage`, { chat_id: settings.chatId, text }]);
  const results = await Promise.allSettled(sends.map(([, url, body]) => post(url, body, fetcher, timeoutMs)));
  const failed = [];
  results.forEach((result, index) => {
    let error = result.status === 'rejected' ? String(result.reason?.message ?? result.reason) : undefined;
    if (error !== undefined) {
      for (const secret of [sends[index][1], settings.webhook, settings.botToken, settings.chatId].filter(Boolean)) error = error.replaceAll(secret, '[hidden]');
      error = redact(error.replace(/https?:\/\/[^\s]+/gi, '[hidden]'));
    }
    logAttempt(home, { time: new Date().toISOString(), event: notice.event, project: notice.project,
      channel: sends[index][0], ok: result.status === 'fulfilled',
      status: result.status === 'fulfilled' ? result.value : result.reason?.status, error });
    if (result.status === 'fulfilled') return;
    const status = result.reason?.message?.match(/^HTTP \d+$/)?.[0];
    failed.push(status ? `${sends[index][0]} (${status})` : sends[index][0]);
  });
  return { sent: sends.length - failed.length, failed };
}

function sessionFile(home, session) {
  const dir = join(home, '.ff/notify-state');
  mkdirSync(dir, { recursive: true });
  return { dir, file: join(dir, `${createHash('sha256').update(String(session)).digest('hex').slice(0, 16)}.json`) };
}

function readSession(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return {}; }
}

function prune(dir, now) {
  for (const name of readdirSync(dir)) {
    if (name.startsWith('dead-run-')) continue;
    const path = join(dir, name);
    try { if (now - statSync(path).mtimeMs > STALE_MS) rmSync(path, { force: true }); } catch {}
  }
}

async function notifyFollowups(cwd, { settings, home, now, fetcher }) {
  const today = localDate(now);
  const due = readFollowups(cwd, today, readConfig(cwd, home, () => {}).config).items.filter(item => item.due);
  if (!due.length) return { skipped: 'no due follow-ups' };
  let repository = realpathSync(cwd);
  if (process.platform === 'win32') repository = repository.toLowerCase();
  const { dir, file } = sessionFile(home, `followups:${repository}:${today}`);
  try { writeFileSync(file, JSON.stringify({ date: today }), { flag: 'wx' }); }
  catch (error) {
    if (error.code === 'EEXIST') return { skipped: 'already reported' };
    throw error;
  }
  const detail = settings.lang === 'zh' ? `${due.length} 项到期跟进 (FOLLOWUPS.md)` : `${due.length} due follow-ups (FOLLOWUPS.md)`;
  const result = await sendNotice({ event: 'followups', project: basename(cwd), detail: [detail, ...due.slice(0, 3).map(followupLine)].join('\n') }, { settings, home, fetcher });
  if (!result.sent) rmSync(file, { force: true });
  prune(dir, now);
  return result;
}

async function notifyDeadRun(cwd, { settings, home, fetcher }) {
  const run = latestRun(cwd);
  if (run?.status !== 'running' || runIsLive(run)) return { skipped: 'no dead run' };
  const { dir, file } = sessionFile(home, `dead-run:${hostname()}:${run.id}`);
  const marker = join(dir, `dead-run-${basename(file)}`);
  try { writeFileSync(marker, JSON.stringify({ run: run.id }), { flag: 'wx' }); }
  catch (error) {
    if (error.code === 'EEXIST') return { skipped: 'already reported' };
    throw error;
  }
  const detail = settings.lang === 'zh' ? `ff run ${run.id} 未跑完就中断了` : `ff run ${run.id} stopped without finishing`;
  const result = await sendNotice({ event: 'run-failed', project: basename(cwd), detail }, { settings, home, fetcher });
  if (!result.sent) rmSync(marker, { force: true });
  return result;
}

// Codex records how a session started on the first line of its transcript: an interactive client, exec, or a sub-agent.
function codexSource(path) {
  let fd;
  try {
    fd = openSync(path, 'r');
    const buffer = Buffer.alloc(4 * 1024 * 1024);
    const line = buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, 0)).toString('utf8').split('\n')[0];
    return JSON.parse(line).payload?.source;
  } catch { return undefined; } finally { if (fd !== undefined) closeSync(fd); }
}

// Notices come only from a session someone is using: never from sub-agents, headless runs, or sessions another tool started.
export function attended(payload, env = process.env) {
  if (payload?.agent_id || env.CLAUDE_CODE_SESSION_ATTENDED === '0') return false;
  if (payload?.transcript_path) {
    const source = codexSource(payload.transcript_path);
    if (source !== undefined) return typeof source === 'string' && source !== 'exec';
  }
  return true;
}

export function agyAttended(payload, env = process.env) {
  if (env.FF_CHILD || payload?.agentId) return false;
  const root = payload?.rootConversationId || env.ANTIGRAVITY_ROOT_CONVERSATION_ID;
  const conversation = payload?.conversationId || env.ANTIGRAVITY_CONVERSATION_ID;
  return !root || !conversation || conversation === root;
}

function* agySteps(path) {
  let lines;
  try { lines = readFileSync(path, 'utf8').split('\n'); } catch { return; }
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].trim()) continue;
    try { yield JSON.parse(lines[i]); }
    catch { return; }
  }
}

const agyTurnBoundary = entry => entry?.type === 'USER_INPUT' || entry?.type === 'SYSTEM_MESSAGE'
  || entry?.source === 'USER' || (typeof entry?.source === 'string' && entry.source.startsWith('USER_'));

export function agyLastReply(transcriptPath) {
  if (!transcriptPath) return '';
  for (const entry of agySteps(transcriptPath)) {
    // Never carry a completion marker across a user turn or a system wakeup.
    if (agyTurnBoundary(entry)) return '';
    if (entry?.source !== 'MODEL' || entry.type !== 'PLANNER_RESPONSE' || typeof entry.content !== 'string' || !entry.content) continue;
    if (Array.isArray(entry.truncated_fields) && entry.truncated_fields.includes('content') && entry.step_index !== undefined) {
      for (const full of agySteps(join(dirname(transcriptPath), 'transcript_full.jsonl'))) {
        if (full?.type === 'PLANNER_RESPONSE' && full.step_index === entry.step_index && typeof full.content === 'string') {
          return full.content;
        }
      }
    }
    return entry.content;
  }
  return '';
}

// A turn ending says nothing about whether the work is done, so only the model's own marker in its final reply sends a notice.
export const MARKERS = { waiting: '<!-- ff-await -->', done: '<!-- ff-done -->' };

export function markedNotice(reply) {
  const text = String(reply ?? '');
  const event = text.includes(MARKERS.waiting) ? 'waiting' : text.includes(MARKERS.done) ? 'done' : undefined;
  return event && { event, detail: Object.values(MARKERS).reduce((rest, marker) => rest.replaceAll(marker, ''), text).trim() };
}

export async function handleHook(payload, { env = process.env, home = homedir(), now = Date.now(), fetcher = fetch } = {}) {
  if (env.FF_CHILD) return { skipped: 'child process' };
  const settings = notifySettings(env, home);
  if (!notifyChannels(settings).length) return { skipped: 'not configured' };
  if (!attended(payload, env)) return { skipped: 'not an attended session' };
  const name = payload?.hook_event_name;
  if (name === 'SessionStart') {
    const cwd = payload.cwd ?? process.cwd();
    const dead = await notifyDeadRun(cwd, { settings, home, fetcher });
    const followups = await notifyFollowups(cwd, { settings, home, now, fetcher });
    if (dead.skipped) return followups;
    return { sent: dead.sent + (followups.sent ?? 0), failed: [...dead.failed, ...(followups.failed ?? [])] };
  }
  let notice;
  if (name === 'Stop') {
    notice = markedNotice(payload.last_assistant_message);
    if (!notice) return { skipped: 'no marker' };
  } else if (name === 'StopFailure') {
    notice = { event: 'failed', detail: payload.error_details ?? payload.last_assistant_message ?? payload.error };
  } else if (name === 'Notification' && payload.notification_type === 'permission_prompt') {
    // Fires only for a dialog a person must answer.
    if (payload.agent_id) return { skipped: 'sub-agent' };
    notice = { event: 'permission', detail: payload.message };
  } else return { skipped: 'other event' };
  return sendNotice({ ...notice, project: basename(payload.cwd ?? process.cwd()) }, { settings, home, fetcher });
}

export async function notifyRun(cwd, event, detail, { runId, env = process.env, home = homedir(), fetcher = fetch } = {}) {
  if (env.FF_CHILD) return;
  const settings = notifySettings(env, home);
  if (!notifyChannels(settings).length) return;
  if (event === 'run-done') {
    const id = runId ?? latestRun(cwd)?.id;
    if (id) {
      const directory = join(cwd, '.ff/runs', id, 'watchers');
      let names = [];
      try { names = readdirSync(directory); } catch {}
      if (names.some(name => name.endsWith('.json') && isAlive(jsonFile(join(directory, name))?.pid) === true)) {
        return { skipped: 'a session is waiting on this run' };
      }
    }
  }
  await sendNotice({ event, project: basename(cwd), detail, link: boardLink(cwd) }, { settings, home, fetcher }).catch(() => {});
}

// Run cards reach the board queue whenever the project has a board, notification channels or not.
// A failed post is logged beside notice failures and never reaches the run.
// `card` is the fields, or a function of the board language (zh or en) for cards whose fixed text follows it.
export async function postRunCard(cwd, event, card, { home = homedir() } = {}) {
  try {
    const info = boardInfo(cwd);
    if (!info) return { skipped: 'no board' };
    const fields = typeof card === 'function' ? card(info.lang) : card;
    // Cards end up on a web page, so they get the same secret filter as notices.
    const clean = { ...fields, title: redact(fields.title ?? ''), body: redact(fields.body ?? '') };
    if (fields.items) clean.items = fields.items.map(item => ({ ...item, question: redact(item.question ?? '') }));
    return { card: await postCard(cwd, { session: 'ff-run', ...clean }, { allowLong: true, runCard: true }) };
  } catch (error) {
    logAttempt(home, { time: new Date().toISOString(), event, project: basename(cwd), channel: 'board', ok: false, error: redact(String(error?.message ?? error)) });
    return { failed: true };
  }
}

// One line of session context when a linked board has cards or replies waiting for a relay.
export function boardReminder(cwd) {
  if (!boardLink(cwd)) return '';
  let counts;
  try { counts = boardCounts(cwd); } catch { return ''; }
  if (!counts.pending && !counts.replies) return '';
  const parts = [
    counts.pending ? `${counts.pending} unsent board ${counts.pending === 1 ? 'card' : 'cards'}` : '',
    counts.replies ? `${counts.replies} board ${counts.replies === 1 ? 'reply' : 'replies'} to handle` : '',
  ].filter(Boolean);
  let tool = 'claude-artifacts';
  try { tool = resolveBoardTool(cwd); } catch {}
  if (tool === 'stream') {
    return `Forge Flow has ${parts.join(' and ')}. Relay them with the board skill (/ff:board, $ff:board, or /ff-board) in this session when connected to the stream MCP, or from any host session connected to stream MCP.`;
  }
  return `Forge Flow has ${parts.join(' and ')}. Relay them once from a Claude Code interactive session with the board skill (/ff:board); in any other host, tell the user that a Claude Code session needs to relay them.`;
}

export async function notify(args, cwd = process.cwd()) {
  const settings = notifySettings();
  const channels = notifyChannels(settings);
  if (args[0] === '--test') {
    if (!channels.length) { console.error('Notifications are off: nothing configured in ~/.ff/notify.env.'); return 1; }
    const result = await sendNotice({ event: 'test', project: basename(cwd), detail: 'ff notify --test' }, { settings });
    console.log(`Sent ${result.sent} of ${channels.length}.${result.failed.length ? ` Failed: ${result.failed.join(', ')}.` : ''}`);
    return result.failed.length ? 1 : 0;
  }
  if (args[0] === 'send') {
    const wait = args[1] === '--await';
    const detail = args.slice(wait ? 2 : 1).join(' ').trim();
    if (!detail) { console.error('usage: ff notify send [--await] <text>'); return 2; }
    if (!channels.length) { console.error('Notifications are off: nothing configured in ~/.ff/notify.env.'); return 1; }
    const result = await sendNotice({ event: wait ? 'waiting' : 'message', project: basename(cwd), detail, link: boardLink(cwd) }, { settings });
    console.log(`Sent ${result.sent} of ${channels.length}.${result.failed.length ? ` Failed: ${result.failed.join(', ')}.` : ''}`);
    return result.sent ? 0 : 1;
  }
  if (args.length) { console.error('usage: ff notify [--test | send [--await] <text>]'); return 2; }
  console.log(`Notifications: ${channels.length ? channels.join(', ') : 'off'}`);
  return 0;
}
