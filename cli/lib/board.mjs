import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { hostname, homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { readConfig } from './config.mjs';
import { atomicWrite, jsonFile, retryIO } from './fsx.mjs';
import { excludeGitEntries, projectGitEnv } from './git.mjs';
import { localDate, readFollowups } from './followups.mjs';
import { planPath, planningDir, tempDir } from './paths.mjs';

export const zones = ['blocking', 'confirm', 'fyi', 'broadcast'];
export const itemKinds = ['choice', 'yesno', 'text', 'ack'];
export const verdicts = ['accept', 'reject', 'ack'];
const urgencies = ['high', 'normal', 'low'];
const defaultUrgency = { blocking: 'high', confirm: 'normal', fyi: 'low', broadcast: 'low' };
const fixedValues = { yesno: ['yes', 'no'], ack: ['ok'] };
const MAX_TITLE = 120, MAX_TEXT = 4000, MAX_DETAIL_BYTES = 2 * 1024, MAX_CARD_BYTES = 16 * 1024;
const MAX_HINT = 120, MAX_ANSWER = 2000, MAX_THREAD = 30;
export const cardLimits = { question: 80, longQuestion: 200, items: 8, longItems: 12, cardBytes: 4 * 1024, queueBytes: 20 * 1024 };
const cardId = /^c-\d{8}T\d{6}Z-[0-9a-f]{4}$/;
const boardExcludes = ['**/.ff/board/'];

const gitLine = (cwd, args) => {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, env: projectGitEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
  return result.status === 0 ? result.stdout.trim() : null;
};
export const chars = text => Array.from(String(text ?? ''));
export const clip = (text, max) => { const list = chars(text); return list.length > max ? list.slice(0, max).join('') : list.join(''); };
const iso = value => { const time = Date.parse(value); return Number.isFinite(time) ? new Date(time).toISOString() : null; };
export function looksLikeQuestion(text) {
  const note = String(text ?? '').trim();
  return /[?？]|讨论|聊一下|商量|对一下|当面/.test(note)
    || (/^(是不是|会不会|能不能|要不要|为什么|怎么|是否|有没有|多少|什么|哪)/.test(note) && !/^(怎么|多少|什么|哪个?|哪儿|哪里)都/.test(note))
    || /[吗呢][\p{P}\s]*$/u.test(note)
    || /^(why|how|what|which|when|where|should|could|would|is\s+it|are\s+we|does\s+(?:we|you|it|this|that|the)|do\s+(?:we|you)|can\s+(?:we|you|it|this|that))\b/i.test(note);
}

// Lane worktrees share one queue: everything lives under the main worktree, found through the common git dir.
function rootOf(cwd) {
  const common = gitLine(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (common === null) return { root: resolve(cwd), git: false };
  const dir = resolve(cwd, common);
  // A submodule keeps its common dir under the superproject's .git/modules, whose parent is not a worktree.
  if (basename(dir) === '.git') return { root: dirname(dir), git: true };
  return { root: gitLine(cwd, ['rev-parse', '--show-toplevel']) || resolve(cwd), git: true };
}
export const boardRoot = (cwd = process.cwd()) => rootOf(cwd).root;
export const boardDir = (root, box) => join(root, '.ff', 'board', box);
export const rootConfig = root => readConfig(root, undefined, () => {}).config;
export const boardFile = cwd => { const root = boardRoot(cwd); return join(planningDir(root, rootConfig(root)), 'board.json'); };
export const boardLangs = ['zh', 'en'];
const langOf = value => value === 'zh' ? 'zh' : 'en';
const normalizeToolName = value => {
  const clean = String(value ?? '').trim().toLowerCase();
  if (clean === 'stream' || clean === 'artifactdata') return clean;
  if (clean === 'mcp' || clean === 'claude-artifacts') return 'claude-artifacts';
  return null;
};
const inferToolFromUrl = url => {
  if (typeof url !== 'string' || !url) return null;
  if (/^https?:\/\/claude\.ai(?:\/|$)/i.test(url)) return 'claude-artifacts';
  if (/^https?:\/\/f-[a-z0-9]{10,20}\./i.test(url) || /\/facts\/(?:[0-9a-f-]{36}|[a-z0-9]{10,20})(?:[/?#]|$)/i.test(url)) return 'stream';
  return null;
};
export function resolveBoardTool(cwd = process.cwd(), explicit) {
  if (explicit !== undefined) {
    const resolved = normalizeToolName(explicit);
    if (!resolved) throw new Error('--tool needs stream, claude-artifacts, mcp, or artifactdata.');
    return resolved;
  }
  const fromEnv = normalizeToolName(process.env.FF_BOARD_TOOL);
  if (fromEnv) return fromEnv;
  const raw = jsonFile(boardFile(cwd));
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const byField = normalizeToolName(raw.tool);
    if (byField) return byField;
    const byUrl = inferToolFromUrl(raw.url);
    if (byUrl) return byUrl;
  }
  const root = boardRoot(cwd);
  return normalizeToolName(rootConfig(root)?.board?.tool) ?? 'stream';
}

export function boardInfo(cwd = process.cwd()) {
  const value = jsonFile(boardFile(cwd));
  return value && typeof value.url === 'string' && value.url ? { url: value.url, pageVersion: value.pageVersion ?? null, lang: langOf(value.lang) } : null;
}
function noteAnswerUpgrade(info) {
  if (info?.pageVersion != null && info.pageVersion < 10) console.error('Upgrade the board page with /ff:board before the user can see answers.');
}
// The language of text the commands write onto cards; English without a board.
export function boardLang(cwd = process.cwd()) {
  try { return boardInfo(cwd)?.lang ?? 'en'; } catch { return 'en'; }
}

export const listIds = (root, box) => {
  try { return readdirSync(boardDir(root, box)).filter(name => cardId.test(name.slice(0, -5)) && name.endsWith('.json')).map(name => name.slice(0, -5)).sort(); }
  catch { return []; }
};
export function boardCounts(cwd = process.cwd()) {
  const root = boardRoot(cwd);
  return { pending: listIds(root, 'outbox').length, replies: listIds(root, 'inbox').length };
}

export async function prepare(cwd) {
  const { root, git } = rootOf(cwd);
  if (git) await excludeGitEntries(root, boardExcludes);
  return root;
}
const writeEntry = (root, box, id, value) => atomicWrite(join(boardDir(root, box), `${id}.json`), `${JSON.stringify(value, null, 2)}\n`);
const heldReplies = root => new Set([...listIds(root, 'inbox'), ...listIds(root, 'done')]);
export function move(root, from, to, id) {
  mkdirSync(boardDir(root, to), { recursive: true });
  try { retryIO(() => renameSync(join(boardDir(root, from), `${id}.json`), join(boardDir(root, to), `${id}.json`))); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

function transcriptTitle(home, sessionId) {
  if (!sessionId) return null;
  let fd;
  try {
    const projects = join(home, '.claude', 'projects');
    const target = `${sessionId}.jsonl`;
    const find = directory => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) {
          const found = find(path);
          if (found) return found;
        } else if (entry.isFile() && entry.name === target) return path;
      }
      return null;
    };
    const path = find(projects);
    if (!path) return null;
    fd = openSync(path, 'r');
    const size = statSync(path).size;
    const length = Math.min(size, 2 * 1024 * 1024);
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, size - length);
    let text = buffer.toString('utf8');
    if (size > length) text = text.slice(text.indexOf('\n') + 1);
    let customTitle = null, autoTitle = null;
    for (const line of text.split(/\r?\n/)) {
      if (!line) continue;
      let value;
      try { value = JSON.parse(line); } catch { continue; }
      if (value?.type === 'custom-title' && typeof value.customTitle === 'string') {
        customTitle = value.customTitle.trim();
      } else if (value?.type === 'ai-title' || value?.type === 'summary') {
        const title = [value.aiTitle, value.title, value.summary].find(item => typeof item === 'string');
        if (title !== undefined) autoTitle = title.trim();
      }
    }
    // Derive a short session name from transcript metadata.
    return clip([customTitle, autoTitle].find(title => title && !/^[`"']*\//.test(title)), 60) || null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch {} }
  }
}

const cleanSessionName = name => name === 'user' || name === 'all' ? `${name}-session` : name;
const sessionFile = (cwd, sessionId) => {
  const key = sessionId && process.env.FF_CHILD !== '1'
    ? `id:${sessionId}` : `worktree:${gitLine(cwd, ['rev-parse', '--show-toplevel']) || resolve(cwd)}`;
  return join(boardDir(boardRoot(cwd), 'sessions'), `${messageKey(key)}.json`);
};

function sessionInfo(cwd, explicit, options = {}) {
  for (const [value, source] of [[explicit, '--session'], [process.env.FF_BOARD_SESSION, 'FF_BOARD_SESSION']]) {
    const name = String(value ?? '').trim();
    if (name) return { name: cleanSessionName(name), source };
  }
  const sessionId = Object.hasOwn(options, 'sessionId') ? options.sessionId : process.env.CLAUDE_CODE_SESSION_ID;
  const file = sessionFile(cwd, sessionId), saved = jsonFile(file)?.name;
  if (saved) return { name: cleanSessionName(saved), source: 'saved' };
  const title = process.env.FF_CHILD === '1' ? null : transcriptTitle(options.home ?? homedir(), sessionId);
  if (title) return { name: cleanSessionName(title), source: 'title', file };
  const branch = gitLine(cwd, ['branch', '--show-current']);
  return branch ? { name: cleanSessionName(branch), source: 'branch', file } : { name: 'default', source: 'default' };
}

export function sessionName(cwd = process.cwd(), explicit, options = {}) {
  return sessionInfo(cwd, explicit, options).name;
}

const sessionLine = ({ name, source }) => `Session: ${name} (${source})`;
const saveSession = (file, name) => atomicWrite(file, `${JSON.stringify({ name })}\n`);

function rememberSession({ name, source, file }) {
  if (!file) return;
  saveSession(file, name);
  const hint = process.env.FF_CHILD === '1' ? 'Pass --session <name> to choose a name.' : 'Change it with ff board session <name>.';
  console.error(`${sessionLine({ name, source })}. ${hint}`);
}

async function rememberRelaySession(cwd) {
  const session = sessionInfo(cwd);
  if (session.file) {
    await prepare(cwd);
    rememberSession(session);
  }
}

function newCardId(root, now) {
  const stamp = new Date(now).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  for (;;) {
    const id = `c-${stamp}-${randomBytes(2).toString('hex')}`;
    if (!['outbox', 'sent'].some(box => existsSync(join(boardDir(root, box), `${id}.json`)))) return id;
  }
}

// "<kind>|<question>|<opt1;opt2>|<provisional>|<detail>"; trailing parts may be left off.
export function parseItem(spec) {
  const parts = String(spec).split('|');
  if (parts.length > 5) throw new Error(`--item has more than five "|" parts: ${spec}. Use --json for text that contains "|".`);
  const [kind = '', question = '', options = '', provisional = ''] = parts.slice(0, 4).map(part => part.trim());
  const detail = parts[4];
  return { kind, question, options: options.split(';').map(option => option.trim()).filter(Boolean), provisional: provisional || null,
    ...(detail ? { detail } : {}) };
}

export function normalizeItem(item, id = 'i1', notes) {
  const where = `item ${id}`;
  if (!itemKinds.includes(item?.kind)) throw new Error(`${where}: kind must be one of ${itemKinds.join(', ')}, not "${item?.kind ?? ''}"`);
  const question = String(item.question ?? '').trim();
  if (!question) throw new Error(`${where}: question is empty`);
  if (item.options != null && !Array.isArray(item.options)) throw new Error(`${where}: options must be a list`);
  const choices = new Map();
  const inputHints = Array.isArray(item.hints) ? item.hints : [];
  for (const [index, option] of (item.options ?? []).entries()) {
    const label = String(option?.label ?? option).trim();
    if (label && !choices.has(label)) choices.set(label, String(inputHints[index] ?? option?.hint ?? ''));
  }
  const options = [...choices.keys()], hints = [...choices.values()];
  if (item.kind === 'choice' && !options.length) throw new Error(`${where}: a choice item needs options, as "choice|<question>|<a;b>"`);
  // Options on another kind would show the user one set of answers and accept another; its own fixed values are harmless.
  if (item.kind !== 'choice' && options.length && options.join('\n') !== (fixedValues[item.kind] ?? []).join('\n')) throw new Error(`${where}: only choice items take options; ${item.kind} answers are ${item.kind === 'text' ? 'free text' : fixedValues[item.kind].join(' or ')}`);
  const provisional = item.provisional == null || item.provisional === '' ? null : String(item.provisional);
  const allowed = item.kind === 'choice' ? options : item.kind === 'yesno' ? fixedValues.yesno : null;
  if (provisional !== null && allowed && !allowed.includes(provisional)) {
    const message = `${where}: malformed provisional value ${JSON.stringify(provisional)}; expected ${allowed.map(option => JSON.stringify(option)).join(' or ')}`;
    if (!notes) throw new Error(message);
    notes.push(`Skipped ${message}.`);
    return null;
  }
  const source = item.source == null || item.source === '' ? null : String(item.source);
  const { anchor, text, allowLong } = item;
  return { id, kind: item.kind, question, options: item.kind === 'choice' ? options : [], provisional,
    ...(item.detail == null ? {} : { detail: String(item.detail) }),
    ...(item.kind === 'choice' && hints.some(Boolean) ? { hints } : {}),
    ...(source === null ? {} : { source }), ...(anchor === undefined ? {} : { anchor }), ...(text === undefined ? {} : { text }),
    ...(allowLong === true ? { allowLong } : {}) };
}

function normalizeItems(items, notes) {
  if (items == null) return [];
  if (!Array.isArray(items)) throw new Error('items must be a list');
  const seen = new Set();
  return items.map((item, index) => {
    const id = String(item?.id ?? `i${index + 1}`).trim();
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(id)) throw new Error(`item ${id}: id must be letters, digits, "-" or "_"`);
    if (seen.has(id)) throw new Error(`item ${id}: duplicate item id`);
    const normalized = normalizeItem(item, id, notes);
    if (normalized) seen.add(id);
    return normalized;
  }).filter(Boolean);
}

export function makeCard(cwd, fields, { root = boardRoot(cwd), now = Date.now(), id = 'c-00000000T000000Z-0000', notes = [], runCard = false } = {}) {
  const zone = fields.zone;
  if (!zones.includes(zone)) throw new Error(`zone must be one of ${zones.join(', ')}, not "${zone ?? ''}"`);
  let title = String(fields.title ?? '').replace(/\s+/g, ' ').trim();
  if (!title) throw new Error('title is empty');
  const body = String(fields.body ?? '');
  if (runCard && chars(title).length > MAX_TITLE) {
    // Run titles are generated summaries.
    title = clip(title, MAX_TITLE);
    notes.push(`Title cut to ${MAX_TITLE} characters.`);
  }
  const urgency = fields.urgency ?? defaultUrgency[zone];
  if (!urgencies.includes(urgency)) throw new Error(`urgency must be one of ${urgencies.join(', ')}, not "${urgency}"`);
  let due = null;
  if (fields.due != null && fields.due !== '') {
    due = iso(fields.due);
    if (!due) throw new Error(`due is not a date: ${fields.due}`);
  }
  const items = normalizeItems(fields.items, notes);
  const from = sessionName(cwd, fields.session ?? fields.from);
  const to = (Array.isArray(fields.to) ? fields.to : String(fields.to ?? '').split(',')).map(name => String(name).trim()).filter(Boolean);
  if (!to.length) to.push(zone === 'broadcast' ? 'all' : from);
  const stamp = new Date(now).toISOString();
  return {
    id, zone, title, body, from, to: [...new Set(to)],
    sessions: [...new Set([from, ...to])], machine: hostname(), project: basename(root), urgency, due,
    ref: fields.ref == null || fields.ref === '' ? null : String(fields.ref), items, status: 'open', createdAt: stamp, changedAt: stamp,
  };
}

// This list includes older source fields and draft-only fields even when an old outbox entry carried them.
function boardCardData({ file, items, ...card }) {
  return { ...card, items: items?.map(({ anchor, text, source, allowLong, triage, ...item }) => item) };
}

export function cardBytes(card, includeDetails = true) {
  const data = boardCardData(card);
  if (!includeDetails) for (const item of data.items ?? []) delete item.detail;
  return Buffer.byteLength(JSON.stringify(data));
}

export function cardPreview(card) {
  const fields = [`[${card.zone}] ${card.title} (${cardBytes(card)} bytes with details, ${cardBytes(card, false)} bytes without details)`, card.body];
  for (const item of card.items ?? []) {
    fields.push(`- ${item.question}`);
    const options = item.kind === 'choice' ? item.options : fixedValues[item.kind];
    if (options?.length) {
      const labels = options.map((option, index) => item.hints?.[index] ? `${option} (${item.hints[index]})` : option);
      fields.push(`  Options: ${labels.join('; ')}`);
    }
    if (item.provisional != null) fields.push(`  Provisional: ${item.provisional}`);
    if (item.detail) {
      const lines = item.detail.split(/\r\n?|\n/);
      fields.push(`  Detail: ${lines.slice(0, 3).join('\n          ')}`);
      if (lines.length > 3) fields.push(`          … (+${lines.length - 3} lines)`);
    }
  }
  return fields.filter(Boolean).join('\n');
}

function withinCardLimits(card, bytes, queuedBytes, allowLong, notes, runCard) {
  const name = `${card.id} "${card.title}"`;
  const held = [], long = [];
  const acknowledged = allowLong || card.items.some(item => item.allowLong);
  if (!runCard) {
    for (const [field, limit] of [['title', MAX_TITLE], ['body', MAX_TEXT]]) {
      const length = chars(card[field]).length;
      if (length > limit) held.push(`${field} is ${length} characters (limit ${limit})`);
    }
    if (bytes > MAX_CARD_BYTES) held.push(`card JSON is ${bytes} bytes (limit ${MAX_CARD_BYTES})`);
  }
  for (const item of card.items) {
    const length = chars(item.question).length;
    const question = `item ${item.id}: question is ${length} characters`;
    if (length > cardLimits.longQuestion && !allowLong && !item.allowLong) long.push(`${question} (limit ${cardLimits.longQuestion})`);
    if (length > cardLimits.question) notes.push(`Warning: ${name}, ${question} (target ${cardLimits.question}).`);
    if (runCard) continue;
    const detailBytes = Buffer.byteLength(item.detail ?? '');
    if (detailBytes > MAX_DETAIL_BYTES) held.push(`item ${item.id}: detail is ${detailBytes} bytes (limit ${MAX_DETAIL_BYTES})`);
    for (const [index, hint] of (item.hints ?? []).entries()) {
      const hintLength = chars(hint).length;
      if (hintLength > MAX_HINT) held.push(`item ${item.id}: option ${index + 1} hint is ${hintLength} characters (limit ${MAX_HINT})`);
    }
  }
  if (card.items.length > cardLimits.items) notes.push(`Warning: ${name} has ${card.items.length} items (target ${cardLimits.items}).`);
  const warningBytes = runCard ? bytes : cardBytes(card, false);
  if (warningBytes > cardLimits.cardBytes) notes.push(`Warning: ${name} is ${warningBytes} bytes (target ${cardLimits.cardBytes}).`);
  if (card.items.length > cardLimits.longItems && !acknowledged) long.push(`${card.items.length} items exceeds ${cardLimits.longItems}`);
  if (queuedBytes + bytes > cardLimits.queueBytes) {
    notes.push(`Warning: ${name}, this queue operation would reach ${queuedBytes + bytes} bytes (target ${cardLimits.queueBytes}).`);
  }
  if (!held.length && !long.length) return true;
  const next = held.length ? 'Shorten or split the card.' : 'Shorten or split the card, or retry with --allow-long (allowLong: true on the relevant draft item also works).';
  notes.push(`Held ${name}: ${[...held, ...long].join('; ')}. ${next}`);
  return false;
}

export async function queueCards(cwd, fieldsList, { now = Date.now(), allowLong = false, notes = [], runCard = false } = {}) {
  if (!fieldsList.length) return [];
  const root = boardRoot(cwd), cards = [];
  let queuedBytes = 0;
  for (const fields of fieldsList) {
    const session = sessionInfo(cwd, fields.session ?? fields.from);
    const card = makeCard(cwd, { ...fields, session: session.name }, { root, now, id: newCardId(root, now), notes, runCard });
    if (fields.items?.length && !card.items.length) continue;
    if (fields.follows != null) {
      const { card: original, item = null } = fields.follows;
      card.follows = { card: original, item };
    }
    const bytes = cardBytes(card);
    if (!withinCardLimits(card, bytes, queuedBytes, allowLong, notes, runCard)) continue;
    const original = card.follows && cardWithAnswer(cwd, root, cardForAnswer(root, card.follows.card, card.follows.item),
      card.follows.item, card.title, card.from, card.changedAt, card.id);
    if (!cards.length) await prepare(cwd);
    rememberSession(session);
    writeEntry(root, 'outbox', card.id, card);
    if (original) writeEntry(root, 'outbox', original.id, original);
    cards.push(card);
    queuedBytes += bytes;
  }
  return cards;
}

export async function postCard(cwd, fields = {}, { notes, ...options } = {}) {
  const diagnostics = notes ?? [];
  const [card] = await queueCards(cwd, [fields], { ...options, notes: diagnostics });
  if (!notes) for (const note of diagnostics) console.error(note);
  return card ?? null;
}

function checkId(id) {
  if (!cardId.test(String(id))) throw new Error(`Not a card id: ${id}`);
  return id;
}

const boxEntry = (root, box, id) => jsonFile(join(boardDir(root, box), `${id}.json`));
const localCard = (root, id) => boxEntry(root, 'outbox', id) ?? boxEntry(root, 'sent', id);

function cardForAnswer(root, id, item) {
  const card = localCard(root, checkId(id));
  if (!card) throw new Error(`No card ${id} in the outbox or sent.`);
  if (item != null && !card.items?.some(entry => entry.id === item)) throw new Error(`${item} is not an item on card ${id}.`);
  return card;
}

function cardWithAnswer(cwd, root, card, item, text, from, at, followUp, tool = resolveBoardTool(cwd)) {
  const thread = card.thread ?? [];
  const number = Number(thread.at(-1)?.id.slice(1) ?? 0) + 1;
  const entry = { id: `t${number}`, item, text, ...(followUp ? { card: followUp } : {}), from, at };
  const updated = { ...card, thread: [...thread, entry].slice(-MAX_THREAD), status: 'replied', changedAt: at };
  const slug = boardSlug(cwd), path = `cards/${card.id}`;
  // The remote version is fetched at push time. Allow for a full 16-digit version rounded by Number.
  const version = existsSync(join(boardDir(root, 'sent'), `${card.id}.json`)) ? 1e16 : undefined;
  let dropped = 0;
  while (writeBytes(slug, setOp(path, boardCardData(updated), version), tool) > MAX_WRITE_BYTES) {
    if (updated.thread.length === 1) throw new Error(`${card.id}: card exceeds the ${MAX_WRITE_BYTES}-byte write limit with only the new thread entry.`);
    updated.thread.shift();
    dropped++;
  }
  if (dropped) console.error(`${card.id}: dropped ${dropped} oldest thread ${dropped === 1 ? 'entry' : 'entries'} to fit the ${MAX_WRITE_BYTES}-byte write limit.`);
  return updated;
}

export async function withdrawCard(cwd, id, now = Date.now()) {
  checkId(id);
  const root = await prepare(cwd);
  const card = localCard(root, id);
  if (!card) throw new Error(`No card ${id} in the outbox or sent.`);
  const withdrawn = { ...card, status: 'withdrawn', changedAt: new Date(now).toISOString() };
  writeEntry(root, 'outbox', id, withdrawn);
  return withdrawn;
}

export function pendingCards(cwd = process.cwd()) {
  const root = boardRoot(cwd), dir = boardDir(root, 'outbox');
  return listIds(root, 'outbox').flatMap(id => {
    const file = join(dir, `${id}.json`), card = jsonFile(file);
    return card ? [{ ...card, file }] : [];
  });
}

// Saved entries come as the document itself or as a database row { id, data, version?, updatedAt? }.
function unwrap(entry, idField, kind) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return { error: `not a ${kind} object` };
  if ((idField === 'id' || entry[idField] === undefined) && entry.data && typeof entry.data === 'object') {
    const data = { ...entry.data };
    const id = data[idField];
    if (id !== undefined && entry.id !== undefined && id !== entry.id) return { id, error: `row id ${entry.id} does not match ${idField} ${id}` };
    data[idField] ??= entry.id;
    return { data };
  }
  return { data: { ...entry } };
}

// Each reply is judged against the card this machine sent; only the offending reply is dropped.
export function checkReply(root, reply) {
  const id = reply.cardId;
  if (typeof id !== 'string' || !cardId.test(id)) return { error: `cardId is not a card id: ${JSON.stringify(id ?? null)}` };
  const card = jsonFile(join(boardDir(root, 'sent'), `${id}.json`));
  if (!card) return { error: 'no such card in sent/ (not sent from this machine)' };
  if (!verdicts.includes(reply.verdict)) return { error: `verdict must be one of ${verdicts.join(', ')}, not ${JSON.stringify(reply.verdict ?? null)}` };
  const answers = reply.answers ?? {};
  if (typeof answers !== 'object' || Array.isArray(answers)) return { error: 'answers must be an object' };
  const items = new Map((card.items ?? []).map(item => [item.id, item]));
  const notes = [], checked = {};
  for (const [itemId, answer] of Object.entries(answers)) {
    const item = items.get(itemId);
    if (!item) return { error: `answer ${itemId} is not an item on the card` };
    const value = answer && typeof answer === 'object' ? answer.value : undefined;
    const note = answer?.note == null || answer.note === '' ? null : String(answer.note);
    const ask = answer?.ask === true ? { ask: true } : {};
    if ((ask.ask || reply.ask === true) && (value == null || value === '')) {
      checked[itemId] = { value, note, ...ask };
      continue;
    }
    if (item.kind === 'text') {
      if (typeof value !== 'string') return { error: `answer ${itemId}: a text answer must be a string` };
      if (chars(value).length > MAX_TEXT) {
        // This is an incoming user reply. The stored reply and receipt both mark the cut.
        checked[itemId] = { value: clip(value, MAX_TEXT), note, ...ask, truncated: true };
        notes.push(`answer ${itemId} cut to ${MAX_TEXT} characters`);
        continue;
      }
    } else {
      const allowed = item.kind === 'choice' ? item.options ?? [] : fixedValues[item.kind];
      if (!allowed.includes(value)) return { error: `answer ${itemId}: ${JSON.stringify(value ?? null)} is not one of ${allowed.map(option => JSON.stringify(option)).join(', ')}` };
    }
    checked[itemId] = { value, note, ...ask };
  }
  const { ask, history, ...fields } = reply;
  return { card, reply: { ...fields, answers: checked,
    ...(typeof ask === 'boolean' ? { ask } : {}),
    ...(Array.isArray(history) ? { history: history.filter(entry => entry && typeof entry === 'object' && !Array.isArray(entry)).slice(-10) } : {}),
  }, notes };
}

function readEntries(path, kind) {
  const entries = [];
  let names;
  // A query that matched nothing may leave no folder behind. A missing .json file is a mistake.
  try { names = readdirSync(path).filter(name => name.toLowerCase().endsWith('.json')).sort(); } catch (error) { if (error.code === 'ENOENT' && !path.toLowerCase().endsWith('.json')) return entries; if (error.code !== 'ENOTDIR') throw error; }
  for (const [source, file] of names ? names.map(name => [name, join(path, name)]) : [[basename(path), path]]) {
    let value;
    try { value = JSON.parse(readFileSync(file, 'utf8')); }
    catch (error) {
      if (!names) throw new Error(`Cannot read ${kind} from ${path}: ${error.message}`);
      entries.push({ source, error: `cannot read: ${error.message}` });
      continue;
    }
    for (const entry of Array.isArray(value) ? value : [value]) entries.push({ source, entry });
  }
  return entries;
}

// Finds ranges enclosed by top-level Stream <content-8hex>...</content-8hex> blocks so untrusted
// summaries, file contents, logs, and JSON notes cannot spoof server-level `内置数据` section headers.
function enclosedSpans(raw) {
  const spans = [];
  const re = /<content-([0-9a-f]{8})>[\s\S]*?<\/content-\1>/g;
  for (const match of raw.matchAll(re)) spans.push([match.index, match.index + match[0].length]);
  return spans;
}
const isInsideSpan = (spans, index) => spans.some(([start, end]) => index >= start && index < end);

function execOutsideSpans(re, raw, spans) {
  const flags = re.flags.includes('g') ? re.flags : `${re.flags}g`;
  const globalRe = new RegExp(re.source, flags);
  for (const match of raw.matchAll(globalRe)) {
    if (!isInsideSpan(spans, match.index)) return match;
  }
  return null;
}

function queryEntries(text) {
  const raw = String(text ?? '');
  const spans = enclosedSpans(raw);
  if (!execOutsideSpans(/<untrusted-document-[\w-]+/, raw, spans)) {
    const multiHeader = execOutsideSpans(/^内置数据（[^）]*返回\s*(\d+)\s*条）：[ \t]*\r?\n?/m, raw, spans);
    if (multiHeader) {
      const expected = Number(multiHeader[1]);
      const section = raw.slice(multiHeader.index + multiHeader[0].length);
      const entries = [];
      const itemRe = /^-\s+(\S+)\s+\(v(\d+)\):\s+<content-([0-9a-f]{8})>\r?\n?([\s\S]*?)\r?\n?<\/content-\3>[ \t]*(?:\r?\n|$)/gm;
      let nextCursor = null, lastEnd = 0;
      for (const match of section.matchAll(itemRe)) {
        lastEnd = match.index + match[0].length;
        const [, rawKey, verStr, tag, body] = match;
        const id = rawKey.replace(/^(?:cards|replies|meta|sessions)\//, '');
        const source = `${rawKey} (content-${tag})`;
        try {
          const data = JSON.parse(body);
          if (data && typeof data === 'object' && !Array.isArray(data)) entries.push({ source, entry: { id, version: Number(verStr), data } });
          else entries.push({ source, error: 'not a db_query document' });
        } catch {
          entries.push({ source, error: 'not a db_query document' });
        }
      }
      const cursorMatch = /^next_cursor:\s*(.+?)[ \t]*$/m.exec(section.slice(lastEnd));
      if (cursorMatch) nextCursor = cursorMatch[1];
      if (entries.length !== expected) {
        entries.push({ source: 'fact_inspect', error: `expected ${expected} db rows, parsed ${entries.length}` });
      }
      return Object.assign(entries, { nextCursor });
    }
    const singleMatch = execOutsideSpans(/^内置数据键「([^」]+)」(?:（|\()version:\s*(\d+)\b[^）)]*(?:）|\))[：:]\s*<content-([0-9a-f]{8})>\r?\n?([\s\S]*?)\r?\n?<\/content-\3>/m, raw, spans);
    if (singleMatch) {
      const [, rawKey, verStr, tag, body] = singleMatch;
      const id = rawKey.replace(/^(?:cards|replies|meta|sessions)\//, '');
      const source = `${rawKey} (content-${tag})`;
      try {
        const data = JSON.parse(body);
        if (data && typeof data === 'object' && !Array.isArray(data)) return [{ source, entry: { id, version: Number(verStr), data } }];
      } catch {}
      return [{ source, error: 'not a db_query document' }];
    }
    if (execOutsideSpans(/^(?:内置数据键「[^」]+」不存在。|前缀\s*"[^"]*"\s*下没有数据。|内置数据（[^）]*返回\s*0\s*条）。)[ \t]*$/m, raw, spans)) {
      return [];
    }
  }

  const entries = [];
  const open = /<untrusted-document-[\w-]+(?:\s+[^>]*)?>/;
  const close = /<\/untrusted-document-[\w-]+>\s*(?:IMPORTANT:.*)?$/;
  let closed = false;
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    let line = raw.trim();
    const opening = open.exec(line);
    if (opening?.index === 0) { line = line.slice(opening[0].length).trimStart(); closed = false; }
    if (closed) continue;
    if (line.startsWith('</untrusted-document-') && close.test(line)) { closed = true; continue; }
    if (!line.startsWith('{') && !line.startsWith('[') && !/^"(?:id|data)"\s*:/.test(line)) continue;
    const source = `line ${index + 1}`;
    let entry;
    try { entry = JSON.parse(line); } catch {
      if (opening && opening.index + opening[0].length === line.length) line = line.slice(0, opening.index);
      if (close.test(line)) { line = line.replace(close, ''); closed = true; }
      try { entry = JSON.parse(line); } catch {}
    }
    if (entry && !Array.isArray(entry) && !Object.hasOwn(entry, 'id') && !Object.hasOwn(entry, 'data')) continue;
    if (typeof entry?.id === 'string' && entry.data && typeof entry.data === 'object' && !Array.isArray(entry.data)) {
      entries.push({ source, entry });
    } else {
      entries.push({ source, error: 'not a db_query document' });
    }
  }
  return entries;
}

const replyTime = reply => Date.parse(reply.changedAt ?? reply.answeredAt ?? '') || 0;
const answeredAfter = (card, time, item) => card?.thread?.some(entry =>
  Date.parse(entry?.at) > time && (item === undefined || entry.item === null || entry.item === item));
const replyFollowsAnswer = (card, reply) => card?.status === 'replied' && reply
  && replyTime(reply) > Date.parse(card.thread?.at(-1)?.at);

function heldRound(root, id, card = localCard(root, id)) {
  const inbox = boxEntry(root, 'inbox', id);
  const saved = inbox ?? boxEntry(root, 'done', id);
  return { saved, pending: Boolean(inbox), answered: Boolean(saved?.reply && answeredAfter(card, replyTime(saved.reply))) };
}

const previousRound = id => `${id}: previous round not handled yet; run ff board done ${id} (or apply) first`;

function archiveRound(root, id) {
  const dir = join(boardDir(root, 'rounds'), id);
  mkdirSync(dir, { recursive: true });
  let number = 1;
  while (existsSync(join(dir, `${number}.json`))) number++;
  retryIO(() => renameSync(join(boardDir(root, 'done'), `${id}.json`), join(dir, `${number}.json`)));
}

export async function receiveReplies(cwd, input, now) {
  const entries = typeof input === 'string' ? readEntries(resolve(cwd, input), 'replies') : input;
  const root = await prepare(cwd);
  const received = [], dropped = [], skipped = [], newer = [], blockedRounds = [];
  const latest = new Map(), heldLatest = new Map(), held = heldReplies(root);
  for (const { source, entry, error } of entries) {
    if (error) { dropped.push({ id: null, source, reason: error }); continue; }
    const unwrapped = unwrap(entry, 'cardId', 'reply');
    if (unwrapped.error) { dropped.push({ id: unwrapped.id ?? null, source, reason: unwrapped.error }); continue; }
    const id = unwrapped.data.cardId;
    const round = held.has(id) && heldRound(root, id);
    const archive = round?.answered && !round.pending && replyTime(unwrapped.data) > replyTime(round.saved.reply);
    if (round && !archive) {
      const previous = heldLatest.get(id);
      if (!previous || replyTime(unwrapped.data) >= replyTime(previous)) heldLatest.set(id, unwrapped.data);
      continue;
    }
    const result = checkReply(root, unwrapped.data);
    if (result.error) { dropped.push({ id: unwrapped.data.cardId ?? null, source, reason: result.error }); continue; }
    const previous = latest.get(result.reply.cardId);
    if (!previous || replyTime(result.reply) >= replyTime(previous.reply)) latest.set(result.reply.cardId, { ...result, archive });
  }
  for (const [id, { card, reply, notes, archive }] of latest) {
    if (archive) archiveRound(root, id);
    // A reply written after the session's answer shows the user has responded to it.
    if (replyFollowsAnswer(card, reply)) {
      card.status = 'answered';
      writeEntry(root, 'sent', id, card);
    }
    writeEntry(root, 'inbox', id, { card, reply, receivedAt: new Date(now ?? Date.now()).toISOString() });
    received.push({ id, title: card.title, notes });
  }
  for (const [id, reply] of heldLatest) {
    if (latest.has(id)) continue;
    const card = localCard(root, id);
    const { saved, pending, answered } = heldRound(root, id, card);
    if (pending && answered) {
      blockedRounds.push(id);
    } else if (saved?.reply && replyTime(reply) > replyTime(saved.reply)) {
      newer.push({ id, time: reply.changedAt ?? reply.answeredAt });
    } else {
      skipped.push({ id, title: card?.title });
    }
  }
  return { received, dropped, skipped, newer, blockedRounds };
}

export function listReplies(cwd = process.cwd(), { session, since } = {}) {
  const root = boardRoot(cwd), dir = boardDir(root, 'inbox');
  const after = since == null ? null : Date.parse(since);
  return listIds(root, 'inbox')
    .map(id => ({ id, file: join(dir, `${id}.json`), ...jsonFile(join(dir, `${id}.json`)) }))
    .filter(entry => entry.card && entry.reply)
    .map(entry => {
      const sent = jsonFile(join(boardDir(root, 'sent'), `${entry.id}.json`));
      const pending = jsonFile(join(boardDir(root, 'outbox'), `${entry.id}.json`));
      // A queued withdrawal from before receipt is deferred while this reply is handled.
      const withdrawn = entry.card.status === 'withdrawn' || sent?.status === 'withdrawn'
        || (pending?.status === 'withdrawn' && (!entry.receivedAt || pending.changedAt > entry.receivedAt));
      return { ...entry, withdrawn };
    })
    .filter(entry => !session || (entry.card.sessions ?? []).some(name => name === session || name === 'all'))
    .filter(entry => after === null || replyTime(entry.reply) > after)
    .sort((a, b) => replyTime(a.reply) - replyTime(b.reply));
}

export const oneLine = text => String(text ?? '').replace(/\s+/g, ' ').trim();
export function replyLine({ id, card, reply, withdrawn }) {
  const answers = Object.entries(reply.answers ?? {}).map(([itemId, answer]) =>
    `${itemId}=${oneLine(answer.value)}${reply.ask === true && answer.value != null && answer.value !== '' ? ' (leaning)' : ''}${answer.truncated ? ' [truncated]' : ''}${answer.note ? ` (${oneLine(answer.note)})` : ''}`);
  const parts = [`${id}${withdrawn ? ' [withdrawn]' : ''} ${oneLine(card.title)}`];
  if (answers.length) parts.push(answers.join('; '));
  parts.push(`${reply.verdict}${reply.note ? ` (${oneLine(reply.note)})` : ''}`);
  return parts.join(' | ');
}

export function unchangedAnswer(reply, item) {
  const answer = reply.answers?.[item], previous = reply.history?.at(-1)?.answers?.[item];
  // Skipped only when the previous round decided it: a question then means it was never written back.
  // A sent-back round decided nothing either. The page clears notes for a new round, so an empty note repeats the earlier one.
  const last = reply.history?.at(-1);
  const asked = last?.ask === true || last?.verdict === 'reject' || previous?.ask === true || looksLikeQuestion(previous?.note);
  const note = answer?.note ?? '';
  return reply.ask !== true && answer && previous && answer.ask !== true && !asked
    && answer.value === previous.value && (note === '' || note === (previous.note ?? ''));
}

function replyGroups({ id, card, reply, withdrawn }) {
  const confirmed = [], changed = [], unchanged = [], answerFirst = [], maybeQuestion = [];
  const cardAsk = reply.ask === true, cardNote = reply.note ?? null;
  const items = new Map((card.items ?? []).map(item => [item.id, item]));
  for (const item of cardAsk ? items.keys() : Object.keys(reply.answers ?? {})) {
    const answer = reply.answers?.[item] ?? {};
    const source = items.get(item);
    const entry = { item, question: source?.question ?? null, value: answer.value ?? null,
      provisional: source?.provisional ?? null, note: answer.note ?? null };
    if (cardAsk || answer.ask === true) answerFirst.push(entry);
    else if (unchangedAnswer(reply, item)) unchanged.push(entry);
    else if (looksLikeQuestion(entry.note)) maybeQuestion.push(entry);
    else if (entry.provisional != null ? entry.value === entry.provisional
      : entry.value === 'yes' || entry.value === 'ok' || source?.kind === 'choice') confirmed.push(entry);
    else changed.push(entry);
  }
  if (!cardAsk && looksLikeQuestion(cardNote)) maybeQuestion.push({ item: 'card', question: null, value: null, provisional: null, note: cardNote });
  return { id, title: card.title, verdict: reply.verdict, withdrawn, confirmed, changed, unchanged, answerFirst, maybeQuestion, cardAsk, cardNote };
}

function groupedReplyLines(entry) {
  const { confirmed, changed, unchanged, answerFirst, maybeQuestion, cardAsk, cardNote } = replyGroups(entry);
  const lines = [replyLine(entry)];
  const add = (label, items, showValue, hint = '', leaning = false) => {
    if (!items.length) return;
    const list = items.map(({ item, value, note }) => {
      const shown = leaning && value != null && value !== '' ? `=${oneLine(value)} (leaning)` : showValue ? `=${oneLine(value)}` : '';
      return `${item}${shown}${note ? ` (${oneLine(note)})` : ''}`;
    });
    lines.push(`  ${label}: ${list.join('; ')}${hint}`);
  };
  add('confirmed', confirmed, true);
  add('changed', changed, true);
  if (unchanged.length) lines.push(`  unchanged: ${unchanged.map(({ item }) => item).join(', ')}`);
  add('answer first', cardAsk ? [...answerFirst, { item: 'card', note: cardNote }] : answerFirst, false, ' — do not act on it; answer with ff board answer', cardAsk);
  add('note may be a question', maybeQuestion, false, ' — answer before acting');
  return lines.join('\n');
}

// Relay commands print tool arguments for an interactive session to pass on.
const pluginRoot = fileURLToPath(new URL('../../', import.meta.url));
export const pageTemplate = join(pluginRoot, 'skills', 'board', 'page.html');
export function templateVersion(text = readFileSync(pageTemplate, 'utf8')) {
  const version = Number(text.match(/<meta\s+name="ff-board-version"\s+content="(\d+)"/)?.[1]);
  if (!Number.isInteger(version) || version < 1) throw new Error(`No ff-board-version meta tag in ${pageTemplate}.`);
  return version;
}
const MAX_WRITES = 50;
const MAX_WRITE_BYTES = 60_000;
const mcp = (name, args) => ({ tool: `mcp__claude-artifacts__${name}`, args });
const streamTool = (name, args) => ({ tool: name, args });
const boardSlug = cwd => boardInfo(cwd)?.url ?? '<board URL>';
const toStreamOp = op => {
  const item = { key: op.path };
  if (op.op === 'delete') item.delete = true;
  else {
    item.value = op.data;
    if (op.op === 'update' || op.op === 'merge') item.merge = true;
  }
  if (op.ifVersion !== undefined) item.if_version = op.ifVersion;
  return item;
};
const dbGet = (slug, path, tool = 'claude-artifacts') => tool === 'stream'
  ? streamTool('fact_inspect', { fact_id: slug, db_key: path, db_only: true })
  : mcp('db_get', { slug, path });
const dbKeysQuery = (slug, collection, idField, ids, tool = 'claude-artifacts') => tool === 'stream'
  ? streamTool('fact_inspect', { fact_id: slug, db_keys: ids.map(id => `${collection}/${id}`), db_only: true })
  : mcp('db_query', { slug, collection, where: [{ field: idField, op: 'in', value: ids }], limit: Math.min(1000, Math.max(ids.length, 1)) });
const dbQuery = (slug, collection, where, options = {}, tool = 'claude-artifacts') => tool === 'stream'
  ? streamTool('fact_inspect', {
      fact_id: slug,
      db_prefix: `${collection}/`,
      db_where: where.map(([field, op, value]) => ({ field, op, value })),
      ...(options.cursor ? { db_cursor: options.cursor } : {}),
      ...(options.limit !== undefined ? { limit: Math.min(500, options.limit) } : {}),
      db_only: true,
    })
  : mcp('db_query', { slug, collection, where: where.map(([field, op, value]) => ({ field, op, value })), ...options });
const dbWrite = (slug, ops, tool = 'claude-artifacts') => tool === 'stream'
  ? streamTool('fact_publish', { fact_id: slug, db_write: ops.map(toStreamOp) })
  : mcp('db_write', { slug, ops });
const writeBytes = (slug, write, tool = 'claude-artifacts') => Buffer.byteLength(JSON.stringify(dbWrite(slug, [write], tool)));
const setOp = (path, data, ifVersion) => ({ op: 'set', path, data, ...(ifVersion === undefined ? {} : { ifVersion }) });

function writeBatches(slug, ops, tool = 'claude-artifacts', firstEnvelope = null, slugPad = 0, onOversize = null) {
  const batches = [];
  const makeCall = isFirst => isFirst && firstEnvelope ? firstEnvelope([]) : dbWrite(slug, [], tool);
  const opsList = call => call.args.ops ?? call.args.db_write;
  const formatOp = op => tool === 'stream' ? toStreamOp(op) : op;
  let isFirst = true;
  let batch = makeCall(true), bytes = Buffer.byteLength(JSON.stringify(batch));
  for (const rawOp of ops) {
    const op = formatOp(rawOp);
    const size = Buffer.byteLength(JSON.stringify(op));
    const list = opsList(batch);
    let maxBytes = MAX_WRITE_BYTES - (isFirst && firstEnvelope ? 0 : slugPad);
    if (list.length === MAX_WRITES || (list.length && bytes + 1 + size > maxBytes)) {
      batches.push(batch);
      isFirst = false;
      batch = makeCall(false);
      bytes = Buffer.byteLength(JSON.stringify(batch));
      maxBytes = MAX_WRITE_BYTES - slugPad;
    }
    if (!opsList(batch).length && bytes + size > maxBytes) {
      if (onOversize) { onOversize(rawOp, bytes + size, maxBytes); continue; }
    }
    const target = opsList(batch);
    bytes += size + Number(target.length > 0);
    target.push(op);
  }
  if (opsList(batch).length || (firstEnvelope && !batches.length)) batches.push(batch);
  return batches;
}

export function packTarGz(files) {
  const blocks = [];
  for (const { path, content } of files) {
    const clean = path.replaceAll('\\', '/').replace(/^\/+/, '');
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const nameBytes = Buffer.from(clean, 'utf8');
    if (nameBytes.length > 100) throw new Error(`Tar entry name exceeds 100 bytes: ${clean}`);
    const header = Buffer.alloc(512, 0);
    nameBytes.copy(header, 0);
    const octal = (num, offset, width) => Buffer.from(`${num.toString(8).padStart(width - 1, '0')}\0`, 'ascii').copy(header, offset);
    octal(0o644, 100, 8);
    octal(0, 108, 8);
    octal(0, 116, 8);
    octal(data.length, 124, 12);
    octal(Math.floor(Date.now() / 1000), 136, 12);
    header.fill(0x20, 148, 156);
    header[156] = 0x30;
    Buffer.from('ustar\0', 'ascii').copy(header, 257);
    Buffer.from('00', 'ascii').copy(header, 263);
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += header[i];
    Buffer.from(`${sum.toString(8).padStart(6, '0')}\0 `, 'ascii').copy(header, 148);
    blocks.push(header, data);
    const pad = (512 - (data.length % 512)) % 512;
    if (pad) blocks.push(Buffer.alloc(pad, 0));
  }
  blocks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(blocks), { level: 9 });
}

// The board link rides along once the project has one; before that the agent adds it.
const withUrl = (cwd, fields) => { const info = boardInfo(cwd); return info ? { url: info.url, ...fields } : fields; };
const pullDir = root => join(tempDir(root, rootConfig(root)), 'scratch', 'board', 'pull');
const escapeHtml = text => String(text).replace(/[&<>"]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[char]);
export const shown = (root, file) => { const path = relative(root, file); return path && !path.startsWith('..') && !isAbsolute(path) ? path.replaceAll('\\', '/') : file; };

function writeBoardBundle(cwd, root, name, out, includeTgz, template = readFileSync(pageTemplate, 'utf8')) {
  const version = templateVersion(template);
  const target = out ? resolve(cwd, out) : join(tempDir(root, rootConfig(root)), 'scratch', 'board', 'page.html');
  const isArchiveOut = /\.(?:tar\.gz|tgz)$/i.test(target);
  const htmlFile = isArchiveOut ? join(dirname(target), 'page.html') : target;
  const tgzFile = isArchiveOut ? target : join(dirname(htmlFile), 'page.tar.gz');
  const html = template.replaceAll('__FF_PROJECT__', escapeHtml(name));
  atomicWrite(htmlFile, html, 0o644);
  if (includeTgz) atomicWrite(tgzFile, packTarGz([{ path: 'index.html', content: html }]), 0o644);
  return { version, htmlFile, tgzFile };
}

export function pagePayload(cwd, { out, project, lang, ifVersion, isNew, legacy, tool } = {}) {
  const mode = legacy ? 'artifactdata' : (tool ?? resolveBoardTool(cwd));
  const root = boardRoot(cwd), info = boardInfo(cwd);
  const name = String(project ?? '').trim() || basename(root);
  const language = lang ?? info?.lang ?? 'en';
  const template = readFileSync(pageTemplate, 'utf8'), version = templateVersion(template);
  const data = { version, project: name, lang: language };
  const slug = info?.url ?? '<published URL>';
  if (mode !== 'artifactdata' && (isNew || ifVersion !== undefined)) return [dbWrite(slug, [setOp('meta/page', data, ifVersion)], mode)];
  const { htmlFile, tgzFile } = writeBoardBundle(cwd, root, name, out, mode === 'stream', template);
  if (mode === 'stream') {
    if (!info) {
      return Object.assign([streamTool('fact_publish', {
        project: name,
        title: `Forge Flow board for ${name}`,
        upload_bundle: true,
        db_guest_write: false,
        db_write: [toStreamOp(setOp('meta/page', data))],
      })], { tgzFile, root, created: true });
    }
    return Object.assign([
      streamTool('fact_publish', {
        fact_id: slug,
        upload_bundle: true,
        db_write: [{ key: 'meta/page', value: data, merge: true }],
      }),
    ], { tgzFile, root, created: false });
  }
  if (mode === 'claude-artifacts') {
    const files = [{ as: 'index.html', path: htmlFile }];
    const calls = info
      ? [mcp('get_artifact', { slug }), mcp('publish_files', { slug, base_version: '<get_artifact base_version>', files })]
      : [mcp('publish_files', { files, title: `Forge Flow board for ${name}`, icon: 'board' }),
        mcp('read_declaration', { slug }), mcp('declare_capabilities', { slug, base_version: '<read_declaration base_version>', capabilities: { db: {} } })];
    calls.push(dbGet(slug, 'meta/page', 'claude-artifacts'));
    return calls;
  }
  const description = language === 'zh' ? `${name} 的 Forge Flow 看板：卡住工作的问题、待确认的临时值、通知和会话消息。`
    : `Forge Flow board for ${name}: what blocks the work, values to confirm, notices, and session messages.`;
  // A linked board is refreshed in place: same link, capabilities kept, and the Artifact tool wants it read first.
  const publish = info ? { file_path: htmlFile, url: info.url, description } : { file_path: htmlFile, icon: 'board', description, capabilities: { db: {} } };
  const meta = withUrl(cwd, { action: 'set', collection: 'meta', doc_id: 'page', data, ...(ifVersion ? { if_version: ifVersion } : {}) });
  return { publish, ...(info ? { read: { action: 'read', url: info.url } } : {}), meta };
}

export function linkBoard(cwd, url, { lang, now = Date.now() } = {}) {
  if (!/^https:\/\/\S+$/.test(String(url ?? ''))) throw new Error(`Not a board link: ${url ?? ''}. Give the https link the Artifact tool returned.`);
  if (lang !== undefined && !boardLangs.includes(lang)) throw new Error(`--lang must be zh or en, not "${lang}"`);
  const file = boardFile(cwd), existing = jsonFile(file);
  const previous = existing && typeof existing === 'object' && !Array.isArray(existing) ? existing : {};
  const value = {
    ...previous, url, pageVersion: templateVersion(), lang: lang ?? (boardLangs.includes(previous.lang) ? previous.lang : 'en'),
    createdAt: iso(previous.createdAt) ? previous.createdAt : new Date(now).toISOString(),
  };
  const samePlatform = (a, b) => a === b || (['claude-artifacts', 'artifactdata'].includes(a) && ['claude-artifacts', 'artifactdata'].includes(b));
  const inferred = inferToolFromUrl(url), prevTool = normalizeToolName(previous.tool);
  if (previous.tool !== undefined && inferred && prevTool && !samePlatform(prevTool, inferred)) delete value.tool;
  atomicWrite(file, `${JSON.stringify(value, null, 2)}\n`, 0o644);
  return { file, value, langChanged: previous.lang !== undefined && previous.lang !== value.lang };
}

function versionMap(args) {
  const versions = new Map();
  for (const arg of args) {
    const match = String(arg).match(/^(c-\d{8}T\d{6}Z-[0-9a-f]{4})@([1-9]\d{0,15})$/);
    if (!match) throw new Error(`Not <card id>@<version>: ${arg}`);
    if (versions.has(match[1])) throw new Error(`${match[1]} is listed twice.`);
    versions.set(match[1], Number(match[2]));
  }
  return versions;
}

// An update to a sent card waits for the version of the remote row.
export function pushPayload(cwd, args = [], { legacy, entries = [], tool } = {}) {
  const mode = legacy ? 'artifactdata' : (tool ?? resolveBoardTool(cwd));
  const isLegacy = mode === 'artifactdata';
  const versions = versionMap(args), root = boardRoot(cwd), cards = pendingCards(cwd), sent = new Set(listIds(root, 'sent'));
  for (const id of versions.keys()) if (!cards.some(card => card.id === id)) throw new Error(`${id} is not in the outbox.`);
  const outboxById = new Map(cards.map(card => [card.id, card]));
  const updates = new Map(cards.filter(card => sent.has(card.id)).map(card => [card.id, card]));
  const waiting = new Set(), done = new Set(listIds(root, 'done')), pushedAlready = new Set(), createdAlready = new Set();
  for (const { source, entry, error } of entries) {
    if (error) console.error(`- ${source}: ${error}`);
    else if (updates.has(entry.id)) {
      const status = entry.data?.status;
      const card = updates.get(entry.id), answering = card.status === 'replied';
      let newClaim = false;
      if (answering && status === 'claimed') {
        // The pushed thread distinguishes a later claim from the claim this queued answer is for.
        const pushed = Array.isArray(entry.data.thread) ? entry.data : boxEntry(root, 'sent', entry.id);
        const latest = card.thread?.at(-1), remote = pushed?.thread?.at(-1);
        const alreadyPushed = latest && remote && ['id', 'at', 'item', 'text', 'from', 'card'].every(key => latest[key] === remote[key]);
        if (alreadyPushed) { pushedAlready.add(entry.id); continue; }
        newClaim = heldRound(root, entry.id, pushed).answered;
      }
      if (answering ? status === 'answered' || newClaim : ['answered', 'claimed'].includes(status) && !done.has(entry.id)) waiting.add(entry.id);
      else if (!versions.has(entry.id)) {
        if (Number.isInteger(entry.version) && entry.version > 0) versions.set(entry.id, entry.version);
        else console.error(`- ${source}: missing or invalid version for ${entry.id}`);
      }
    } else if (outboxById.has(entry.id) && Number.isInteger(entry.version) && entry.version > 0) {
      const card = outboxById.get(entry.id), remote = entry.data ?? {}, status = remote.status;
      const latest = card.thread?.at(-1), remoteLatest = Array.isArray(remote.thread) ? remote.thread.at(-1) : undefined;
      const sameThread = (card.thread?.length ?? 0) === (Array.isArray(remote.thread) ? remote.thread.length : 0)
        && (!latest || (remoteLatest && ['id', 'at', 'item', 'text', 'from', 'card'].every(key => latest[key] === remoteLatest[key])));
      const sameRouting = card.from === remote.from
        && JSON.stringify(card.to) === JSON.stringify(remote.to)
        && JSON.stringify(card.sessions) === JSON.stringify(remote.sessions);
      if (card.status === 'open' && sameThread && sameRouting) {
        createdAlready.add(entry.id);
      } else {
        const { file: _f, ...clean } = card;
        const sentCopy = { ...clean, status: typeof status === 'string' ? status : 'open' };
        if (Array.isArray(remote.thread)) sentCopy.thread = remote.thread;
        else delete sentCopy.thread;
        writeEntry(root, 'sent', card.id, sentCopy);
        updates.set(card.id, card);
        const answering = card.status === 'replied';
        const newClaim = answering && status === 'claimed' && heldRound(root, entry.id, sentCopy).answered;
        if (answering ? status === 'answered' || newClaim : ['answered', 'claimed'].includes(status) && !done.has(entry.id)) waiting.add(entry.id);
        else if (!versions.has(entry.id)) versions.set(entry.id, entry.version);
      }
    }
  }
  const slug = isLegacy ? null : boardSlug(cwd);
  const changedAt = new Date().toISOString();
  const writes = [], needVersion = [];
  let more = 0;
  for (const { file, ...card } of cards) {
    if (createdAlready.has(card.id)) {
      writeEntry(root, 'sent', card.id, card);
      unlinkSync(file);
      console.error(`- ${card.id}: card already on the board; marked sent.`);
      continue;
    }
    const inInbox = updates.has(card.id) && card.status !== 'replied' && existsSync(join(boardDir(root, 'inbox'), `${card.id}.json`));
    if (pushedAlready.has(card.id)) {
      // The answer reached the board but was never marked sent: record it as sent instead of pushing it again.
      const held = boxEntry(root, 'inbox', card.id) ?? boxEntry(root, 'done', card.id);
      const read = held?.reply && replyTime(held.reply) > Date.parse(card.thread?.at(-1)?.at);
      writeEntry(root, 'sent', card.id, read ? { ...card, status: 'answered' } : card);
      unlinkSync(file);
      console.error(`- ${card.id}: answer already on the board; marked sent.`);
      continue;
    }
    if (waiting.has(card.id) && card.status === 'replied') {
      console.error(`- ${card.id}: answer deferred; the user replied again. The next sync collects that reply; answer it, then push.`);
      continue;
    }
    if (inInbox || waiting.has(card.id)) {
      console.error(`- ${card.id}: withdrawal deferred; ${inInbox
        ? 'the answer is in the inbox. Run ff board apply or handle it before withdrawing.'
        : 'it has an answer waiting. The next sync will collect it. Handle the reply before withdrawing.'}`);
      continue;
    }
    const version = versions.get(card.id);
    if (version === undefined && updates.has(card.id)) { needVersion.push(card.id); continue; }
    if (isLegacy && writes.length === MAX_WRITES) { more++; continue; }
    const local = { ...card, changedAt }, data = boardCardData(local);
    const withdrawn = card.status === 'withdrawn';
    const inline = withdrawn || (isLegacy && JSON.stringify(local.items) !== JSON.stringify(data.items));
    const writeVersion = version === undefined && !updates.has(card.id) && mode === 'stream' ? 0 : version;
    const write = isLegacy
      ? { op: 'set', collection: 'cards', doc_id: card.id, ...(inline ? { data } : { file_path: file }), ...(version === undefined ? {} : { if_version: version }) }
      : setOp(`cards/${card.id}`, data, writeVersion);
    if (!isLegacy && writeBytes(slug, write, mode) > MAX_WRITE_BYTES) {
      console.error(`- ${card.id}: card exceeds the ${MAX_WRITE_BYTES}-byte write limit and stays in the outbox.`);
      continue;
    }
    // Keep the local withdrawal time so a failed remote write cannot hide a later reply.
    if (!withdrawn) {
      try { atomicWrite(file, `${JSON.stringify(local, null, 2)}\n`); }
      catch (error) { console.error(`- ${card.id}: cannot refresh changedAt: ${error.message}`); continue; }
    }
    writes.push(write);
  }
  if (!isLegacy) {
    const queries = [];
    for (let i = 0; i < needVersion.length; i += MAX_WRITES) {
      const ids = needVersion.slice(i, i + MAX_WRITES);
      queries.push(dbKeysQuery(slug, 'cards', 'id', ids, mode));
    }
    return [...writeBatches(slug, writes, mode), ...queries];
  }
  const result = { payload: writes.length ? withUrl(cwd, { action: 'batch', writes }) : null, ids: writes.map(write => write.doc_id), needVersion };
  if (needVersion.length) result.versionQuery = withUrl(cwd, { action: 'query', collection: 'cards', query: { where: [['id', 'in', needVersion]] } });
  if (more) result.more = `${more} more cards wait. After this batch, run ff board sent with these ids, then ff board push again.`;
  return result;
}

export function pullPayload(cwd, { out, legacy, tool } = {}) {
  const mode = legacy ? 'artifactdata' : (tool ?? resolveBoardTool(cwd));
  const where = [['machine', '==', hostname()], ['status', 'in', ['answered', 'claimed']]];
  // Held cards may still be claimed remotely while their close writes are pending.
  const limit = Math.min(1000, MAX_WRITES + heldReplies(boardRoot(cwd)).size);
  if (mode !== 'artifactdata') return dbQuery(boardSlug(cwd), 'cards', where, { limit }, mode);
  const dir = out ? resolve(cwd, out) : null;
  return {
    cards: withUrl(cwd, { action: 'query', collection: 'cards', query: { where, limit } }),
    replies: `Claim the cards that came back: ff board claim <id@version>... in groups of at most ${MAX_WRITES} and pass its payload on if it has writes. Already held cards are skipped. If a version moved, run claim again without that card. Then run ff board replies-query <claimed ids...>${dir ? ` --out "${dir}"` : ''}, pass its payload on, and run ff board receive with its receive path.`,
  };
}

function hasSession(card, name) {
  return card.from === name || [card.to, card.sessions].some(names => Array.isArray(names) && names.includes(name));
}

function moveSession(card, from, to) {
  if ([card.to, card.sessions].some(names => names != null && !Array.isArray(names))) return null;
  const replace = name => name === from ? to : name;
  const names = list => [...new Set((list ?? []).map(replace))];
  return { from: replace(card.from), to: names(card.to), sessions: names(card.sessions) };
}

async function handover(cwd, { from, to, entries, tool = resolveBoardTool(cwd) }) {
  const root = await prepare(cwd), slug = boardSlug(cwd), pushed = new Set();
  const moved = { outbox: 0, sent: 0, inbox: 0 };
  for (const box of Object.keys(moved)) {
    for (const id of listIds(root, box)) {
      const entry = jsonFile(join(boardDir(root, box), `${id}.json`));
      const card = box === 'inbox' ? entry?.card : entry;
      if (!card) { console.error(`- ${box}/${id}: cannot read card`); continue; }
      const matchesFrom = hasSession(card, from);
      // A rejected remote write can be retried after the local card has moved.
      if (box === 'sent' && (matchesFrom || hasSession(card, to))) pushed.add(id);
      if (!matchesFrom || from === to) continue;
      const routing = moveSession(card, from, to);
      if (!routing) { console.error(`- ${box}/${id}: invalid to or sessions`); continue; }
      const updated = { ...card, ...routing };
      try { writeEntry(root, box, id, box === 'inbox' ? { ...entry, card: updated } : updated); }
      catch (error) { console.error(`- ${box}/${id}: ${error.message}`); continue; }
      moved[box]++;
    }
  }
  console.error(`Handover ${JSON.stringify(from)} → ${JSON.stringify(to)}: outbox ${moved.outbox}, sent ${moved.sent}, inbox ${moved.inbox}.`);
  console.error(`Broadcasts addressed to the old name outside those cards are not moved. Read them with ff board messages --session ${JSON.stringify(from)}.`);
  if (entries === undefined) {
    const calls = [], ids = from === to ? [] : [...pushed];
    for (let i = 0; i < ids.length; i += MAX_WRITES) {
      const batch = ids.slice(i, i + MAX_WRITES);
      calls.push(dbKeysQuery(slug, 'cards', 'id', batch, tool));
    }
    if (calls.length) console.error(`Checking ${ids.length} pushed card(s). Run the version queries, then rerun handover with the same names and --stdin for each result.`);
    printCalls(calls, false);
    return;
  }
  const ops = [];
  for (const { source, entry, error } of entries) {
    if (error) { console.error(`- ${source}: ${error}`); continue; }
    if (!pushed.has(entry.id) || from === to || !hasSession(entry.data, from)) continue;
    if (!Number.isInteger(entry.version) || entry.version < 1) {
      console.error(`- ${source}: missing or invalid version for ${entry.id}`);
      continue;
    }
    const data = moveSession(entry.data, from, to);
    if (!data) { console.error(`- ${source}: invalid to or sessions for ${entry.id}`); continue; }
    ops.push({ op: 'merge', path: `cards/${entry.id}`, data, ifVersion: entry.version });
  }
  console.error(`Prepared ${ops.length} pushed card update(s).`);
  printCalls(writeBatches(slug, ops, tool), false);
}

export function repliesQuery(cwd, ids, { out, legacy, tool } = {}) {
  const mode = legacy ? 'artifactdata' : (tool ?? resolveBoardTool(cwd));
  const limit = Math.min(1000, Math.max(ids.length, 1));
  if (mode === 'stream') {
    const slug = boardSlug(cwd), calls = [];
    for (let i = 0; i < ids.length; i += MAX_WRITES) {
      calls.push(dbKeysQuery(slug, 'replies', 'cardId', ids.slice(i, i + MAX_WRITES), 'stream'));
    }
    return calls.length === 1 ? calls[0] : calls;
  }
  if (mode !== 'artifactdata') return dbKeysQuery(boardSlug(cwd), 'replies', 'cardId', ids, mode);
  const where = [['cardId', 'in', ids]];
  const dir = out ? resolve(cwd, out) : pullDir(boardRoot(cwd));
  return {
    payload: withUrl(cwd, { action: 'query', collection: 'replies', query: { where, limit }, out_dir: dir }),
    receive: join(dir, 'replies'),
  };
}

// Session names may contain path separators, and case alone can distinguish two sessions.
const messageKey = name => createHash('sha256').update(name).digest('hex').slice(0, 16);
const lastMessageCheck = (root, key) => jsonFile(join(boardDir(root, 'seen'), `${key}.json`));
const MESSAGE_OVERLAP = 10 * 60 * 1000;
const MESSAGE_PAGE_SIZE = 200;

async function messagesQuery(cwd, { session, cursor, legacy, tool }) {
  const mode = legacy ? 'artifactdata' : (tool ?? resolveBoardTool(cwd));
  const resolved = sessionInfo(cwd, session), root = await prepare(cwd), key = messageKey(resolved.name);
  const { name } = resolved;
  rememberSession(resolved);
  const check = lastMessageCheck(root, key);
  const now = Date.now();
  const baseNow = cursor && check?.firstCheckAt ? Date.parse(check.firstCheckAt) : now;
  const since = new Date(check?.changedAt ? Date.parse(check.changedAt) - MESSAGE_OVERLAP : baseNow - 7 * 24 * 60 * 60 * 1000).toISOString();
  // Leave room for new cards after the rows already read inside the overlap.
  const limit = Math.min(1000, MESSAGE_PAGE_SIZE + Object.keys(check?.ids ?? {}).length);
  const firstCheck = () => {
    if (!check) writeEntry(root, 'seen', key, { firstCheckAt: new Date(now).toISOString(), changedAt: null, ids: {} });
  };
  if (mode !== 'artifactdata') {
    firstCheck();
    const queryOpts = mode === 'stream'
      ? { limit: 100, ...(cursor ? { cursor } : {}) }
      : { orderBy: 'changedAt', limit };
    return dbQuery(boardSlug(cwd), 'cards', [['zone', '==', 'broadcast'], ['changedAt', '>', since]], queryOpts, mode);
  }
  const dir = join(tempDir(root, rootConfig(root)), 'scratch', 'board', 'messages', key);
  const cards = join(dir, 'cards'), sessionFile = join(dir, 'session.json');
  const output = lstatSync(cards, { throwIfNoEntry: false });
  if (output && !output.isDirectory()) throw new Error(`Board messages output is not a directory: ${cards}`);
  if (output && existsSync(sessionFile)) {
    for (const entry of readdirSync(cards, { withFileTypes: true })) {
      if (entry.name.toLowerCase().endsWith('.json') && !entry.isDirectory()) unlinkSync(join(cards, entry.name));
    }
  }
  atomicWrite(sessionFile, `${JSON.stringify({ session: name })}\n`);
  firstCheck();
  return {
    payload: withUrl(cwd, { action: 'query', collection: 'cards', query: { where: [['changedAt', '>', since]], orderBy: [['changedAt', 'asc']], limit }, out_dir: dir }),
    next: cards,
  };
}

async function readMessages(cwd, path, session, pasted, explicitTool) {
  const input = path === undefined ? null : resolve(cwd, path);
  const metadata = input && jsonFile(join(input, 'session.json'));
  const saved = metadata ?? (input && basename(input) === 'cards' ? jsonFile(join(dirname(input), 'session.json')) : null);
  const resolved = sessionInfo(cwd, session ?? saved?.session), { name } = resolved, key = messageKey(name);
  const entries = pasted ?? readEntries(metadata ? join(input, 'cards') : input, 'messages');
  const root = boardRoot(cwd);
  const lastCheck = lastMessageCheck(root, key);
  const firstCheckAt = lastCheck ? lastCheck.firstCheckAt : new Date().toISOString();
  const firstCheckTime = Date.parse(firstCheckAt);
  let changedAt = lastCheck?.changedAt ?? null;
  const previous = changedAt === null ? -Infinity : Date.parse(changedAt);
  const windowStart = previous - MESSAGE_OVERLAP;
  let latest = previous;
  const ids = new Map(Object.entries(lastCheck?.ids ?? {}));
  let newCards = 0, badPaste = false;
  const messages = [];
  for (const { source, entry, error } of entries) {
    const { data: card, error: problem } = error ? { error } : unwrap(entry, 'id', 'card');
    const time = typeof card?.changedAt === 'string' ? Date.parse(card.changedAt) : NaN;
    if (problem || !Number.isFinite(time) || typeof card.id !== 'string' || !card.id) {
      console.error(`- ${source}: ${problem ?? (!Number.isFinite(time) ? 'invalid changedAt' : 'invalid id')}`);
      if (pasted) badPaste = true;
      continue;
    }
    if (time > latest) { latest = time; changedAt = card.changedAt; }
    if (time <= windowStart || ids.has(card.id)) continue;
    ids.set(card.id, time);
    newCards++;
    if (card.zone !== 'broadcast' || card.status === 'withdrawn' || card.status === 'done' || card.from === name) continue;
    const targets = card.sessions;
    if (!Array.isArray(targets) || !targets.some(target => target === name || target === 'all')) continue;
    let tag = `[info from ${oneLine(card.from)}]`;
    if (card.from === 'user' && card.machine == null) {
      tag = time <= firstCheckTime ? `[standing instruction from user, ${new Date(time).toISOString().slice(0, 10)}]` : '[instruction from user]';
    }
    // This is a read-only message summary.
    messages.push({ time, line: `${tag} ${oneLine(card.id)} ${oneLine(card.title)} | ${clip(oneLine(card.body), 500)}` });
  }
  if (badPaste) {
    console.error('The seen cursor is unchanged. Paste the result again.');
    return;
  }
  if (entries.length || saved || resolved.file) await prepare(cwd);
  rememberSession(resolved);
  console.log(messages.length ? messages.sort((a, b) => a.time - b.time).map(message => message.line).join('\n') : 'No new messages.');
  const nextCursor = entries?.nextCursor ?? null;
  const pendingIso = typeof lastCheck?.pendingLatest === 'string' ? lastCheck.pendingLatest : null;
  const pendingTime = pendingIso ? Date.parse(pendingIso) : -Infinity;
  if (nextCursor) {
    const nextPending = latest > pendingTime && changedAt ? changedAt : pendingIso;
    writeEntry(root, 'seen', key, {
      firstCheckAt,
      changedAt: lastCheck?.changedAt ?? null,
      ...(nextPending ? { pendingLatest: nextPending } : {}),
      ids: Object.fromEntries([...ids].slice(-5000)),
    });
    const toolArg = explicitTool !== undefined ? ` --tool ${normalizeToolName(explicitTool) === 'claude-artifacts' ? 'mcp' : normalizeToolName(explicitTool)}` : '';
    const recipient = `--session ${JSON.stringify(name)}`;
    console.log(`More messages are waiting. Run ff board${toolArg} messages ${recipient} --cursor ${JSON.stringify(nextCursor)} and pass the result to ff board${toolArg} messages-read ${recipient} --stdin.`);
    return;
  }
  if (pendingTime > latest) { latest = pendingTime; changedAt = pendingIso; }
  if (newCards || latest > previous || pendingIso) {
    writeEntry(root, 'seen', key, { firstCheckAt, changedAt, ids: Object.fromEntries([...ids].filter(([, time]) => time > latest - MESSAGE_OVERLAP)) });
  }
  if (newCards >= MESSAGE_PAGE_SIZE) console.log('More messages may be waiting. Run ff board messages again.');
}

function closeReason(root, id, card) {
  if (card?.status === 'replied') return 'card is replied and waiting for the user to read the answer';
  const reply = (boxEntry(root, 'inbox', id) ?? boxEntry(root, 'done', id))?.reply;
  if (!reply) return null;
  const time = replyTime(reply);
  if ((reply.ask === true || looksLikeQuestion(reply.note)) && !answeredAfter(card, time, null)) return 'unanswered card question';
  for (const [item, answer] of Object.entries(reply.answers ?? {})) {
    if ((answer.ask === true || looksLikeQuestion(answer.note)) && !answeredAfter(card, time, item)) return `unanswered question on ${item}`;
  }
  return null;
}

export function statusPayload(cwd, args, status, now = Date.now(), legacy = false, force = false, tool) {
  const mode = legacy ? 'artifactdata' : (tool ?? resolveBoardTool(cwd));
  const isLegacy = mode === 'artifactdata';
  const versions = versionMap(args), root = boardRoot(cwd);
  if (status === 'claimed') {
    const held = heldReplies(root), skipped = [];
    for (const id of versions.keys()) {
      if (!held.has(id)) continue;
      const { answered, pending } = heldRound(root, id);
      if (answered && !pending) continue;
      versions.delete(id);
      if (answered) console.error(previousRound(id));
      else skipped.push(id);
    }
    if (skipped.length) console.error(`Already held: ${skipped.join(', ')}`);
  } else if (!force) {
    for (const id of versions.keys()) {
      const reason = closeReason(root, id, localCard(root, id));
      if (!reason) continue;
      console.error(`${id}: close skipped; ${reason}.`);
      versions.delete(id);
    }
  }
  if (!versions.size) return [];
  if (isLegacy && versions.size > MAX_WRITES) throw new Error(`At most ${MAX_WRITES} cards per batch; split the list.`);
  const changedAt = new Date(now).toISOString();
  if (!isLegacy) return writeBatches(boardSlug(cwd), [...versions].map(([id, ifVersion]) => ({ op: 'update', path: `cards/${id}`, data: { status, changedAt }, ifVersion })), mode);
  return withUrl(cwd, { action: 'batch', writes: [...versions].map(([id, version]) => ({ op: 'update', collection: 'cards', doc_id: id, data: { status, changedAt }, if_version: version })) });
}

const MAX_NEXT = 5, NEXT_TASKS = 3, MAX_LINE = 140;
// The plan, the latest run, open decisions and follow-ups as one meta/progress document for the page's progress bar.
export async function progressData(cwd, { plan: explicit, now = Date.now() } = {}) {
  const root = boardRoot(cwd), config = rootConfig(root);
  const [{ latestRun, openDecisions, runIsLive }, { readPlan }, { planItems }] = await Promise.all([import('./run.mjs'), import('./plan.mjs'), import('./boardsync.mjs')]);
  const file = explicit ? resolve(cwd, explicit) : planPath(root, config);
  let plan = null;
  try { plan = readPlan(root, file); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const tasks = plan?.tasks ?? [];
  const run = latestRun(root);
  const followups = readFollowups(root, localDate(now), config).items;
  // The user reads the bar: a few next tasks, then what only they can do, then more tasks.
  const open = tasks.filter(task => !task.done).map(task => clip(`${task.id} ${oneLine(task.title)}`, MAX_LINE));
  const needs = plan ? planItems(plan.text, 'needs a person').filter(item => item.open).map(item => clip(oneLine(item.source), MAX_LINE)) : [];
  const next = [...open.slice(0, NEXT_TASKS), ...needs].slice(0, MAX_NEXT);
  next.push(...open.slice(NEXT_TASKS, NEXT_TASKS + MAX_NEXT - next.length));
  return {
    updatedAt: new Date(now).toISOString(),
    plan: plan ? shown(root, file) : null,
    goal: plan?.goal ?? '',
    tasks: { done: tasks.filter(task => task.done).length, total: tasks.length },
    run: run ? { status: run.status === 'running' && !runIsLive(run) ? 'interrupted' : run.status ?? null, startedAt: run.startedAt ?? null } : null,
    decisions: { open: openDecisions(root, config).length },
    followups: { due: followups.filter(item => item.due).length, open: followups.length },
    next,
  };
}

export async function progressPayload(cwd, { ifVersion, legacy, tool, ...options } = {}) {
  const mode = legacy ? 'artifactdata' : (tool ?? resolveBoardTool(cwd));
  const data = await progressData(cwd, options);
  if (mode !== 'artifactdata') return dbWrite(boardSlug(cwd), [setOp('meta/progress', data, ifVersion)], mode);
  return withUrl(cwd, { action: 'set', collection: 'meta', doc_id: 'progress', data, ...(ifVersion ? { if_version: ifVersion } : {}) });
}

function migratedCards(root) {
  const done = new Set(listIds(root, 'done')), latest = new Map();
  for (const box of ['sent', 'outbox']) for (const id of listIds(root, box)) {
    const card = jsonFile(join(boardDir(root, box), `${id}.json`));
    if (card) latest.set(id, { ...card, id });
  }
  const active = [], multiRoundIds = [];
  for (const card of latest.values()) {
    if (['withdrawn', 'done'].includes(card.status)) continue;
    const answeredNewRound = heldRound(root, card.id, card).answered;
    if (done.has(card.id) && !answeredNewRound) continue;
    active.push(card);
    if (answeredNewRound) multiRoundIds.push(card.id);
  }
  return { active, multiRoundIds };
}

async function migrateToStream(cwd, { project, lang, out, force = false } = {}) {
  const root = await prepare(cwd), info = boardInfo(cwd);
  const name = String(project ?? '').trim() || basename(root);
  const language = lang ?? info?.lang ?? 'en';
  const inbox = listIds(root, 'inbox'), outbox = listIds(root, 'outbox');
  const { active, multiRoundIds } = migratedCards(root);
  if (multiRoundIds.length && !force) {
    throw new Error(`Cannot migrate while multi-round cards await a follow-up on the current board (${multiRoundIds.join(', ')}): previous user replies cannot be copied to replies/. Settle those rounds first, or pass --force to migrate the cards without previous reply state.`);
  }
  if (multiRoundIds.length) {
    console.error(`Warning: migrating multi-round ${multiRoundIds.length === 1 ? 'card' : 'cards'} (${multiRoundIds.join(', ')}) without previous replies/; earlier answers stay in local .ff/board/done/.`);
  }
  if (inbox.length) {
    console.error(`Warning: ${inbox.length} collected ${inbox.length === 1 ? 'reply sits' : 'replies sit'} in inbox/; run ff board apply or ff board done so migrated card states are up to date.`);
  }
  if (info?.url && /^https?:\/\/claude\.ai(?:\/|$)/i.test(info.url)) {
    console.error(`If uncollected replies remain on ${info.url}, collect and apply them before running migrate.`);
  }
  const { version, tgzFile } = writeBoardBundle(cwd, root, name, out, true);
  const progress = await progressData(cwd);
  const ops = [
    setOp('meta/page', { version, project: name, lang: language }),
    setOp('meta/progress', progress),
    ...active.map(card => setOp(`cards/${card.id}`, boardCardData(card))),
  ];
  const calls = writeBatches('<new Stream board URL>', ops, 'stream', db_write => streamTool('fact_publish', {
    project: name,
    title: `Forge Flow board for ${name}`,
    upload_bundle: true,
    db_guest_write: false,
    db_write,
  }), 200, op => {
    console.error(`Warning: ${op.path} exceeds the ${MAX_WRITE_BYTES - 200}-byte Stream migration batch limit and was skipped.`);
  });
  console.error(`Packed board bundle at ${shown(root, tgzFile)} (${active.length} active ${active.length === 1 ? 'card' : 'cards'}).`);
  console.error(`Upload ${shown(root, tgzFile)} with the returned bundleCurl, run any follow-up db_write batches with the new URL, then run ff board link <new Stream board URL> --lang ${language}${outbox.length ? ` and ff board sent ${outbox.join(' ')}` : ''}.`);
  return calls;
}

const usage = 'usage: ff board [--tool stream|claude-artifacts|mcp|artifactdata] [session|handover|post|answer|preview|withdraw|pending|sent|receive|replies|done|page|link|migrate|sync|push|pull|replies-query|messages|messages-read|claim|close|progress|from-decisions|from-plan|apply|guide]';
const switches = ['--stdin', '--allow-long', '--direct', '--new', '--force'];
const postFlags = { '--zone': 'zone', '--title': 'title', '--body': 'body', '--session': 'session', '--to': 'to', '--due': 'due', '--urgency': 'urgency', '--ref': 'ref', '--json': 'json', '--follows': 'follows' };

function parsePost(args) {
  const options = {}, items = [];
  let allowLong = false;
  for (let i = 0; i < args.length; i++) {
    const flag = args[i], value = args[i + 1];
    if (flag === '--allow-long') { allowLong = true; continue; }
    if (flag !== '--item' && !Object.hasOwn(postFlags, flag)) throw new Error(`Unknown board post option: ${flag}`);
    if (value === undefined || value.startsWith('--')) throw new Error(`${flag} needs a value`);
    i++;
    if (flag === '--item') items.push(parseItem(value));
    else options[postFlags[flag]] = value;
  }
  return { options, items, allowLong };
}

function postFields(cwd, args) {
  const { options, items, allowLong } = parsePost(args);
  let fields = {};
  if (options.json) {
    const path = resolve(cwd, options.json);
    try { fields = JSON.parse(readFileSync(path, 'utf8')); } catch (error) { throw new Error(`Cannot read card from ${path}: ${error.message}`); }
    if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw new Error(`${path} must hold one card object`);
    delete options.json;
  }
  if (options.follows !== undefined) {
    const [card, item = null, extra] = options.follows.split(':');
    if (extra !== undefined || item === '') throw new Error('--follows expects <id>[:<item>].');
    options.follows = { card, item };
  }
  fields = { ...fields, ...options };
  if (items.length) fields.items = items;
  return { fields, allowLong };
}

// `count` fixes how many positional arguments the command takes.
export function flags(args, allowed, name, count) {
  const options = {}, positional = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith('--')) { positional.push(arg); continue; }
    if (!allowed.includes(arg)) throw new Error(`Unknown board ${name} option: ${arg}`);
    if (switches.includes(arg)) { options[arg.slice(2)] = true; continue; }
    const value = args[++i];
    if (value === undefined || value.startsWith('--')) throw new Error(`${arg} needs a value`);
    options[arg.slice(2)] = value;
  }
  if (count !== undefined && positional.length !== count) throw new Error(`usage: ff board ${name}${count ? ' <url>' : ''} ${allowed.map(flag => switches.includes(flag) ? `[${flag}]` : `[${flag} <value>]`).join(' ')}`.trim());
  return { options, positional };
}
const langFlag = value => {
  if (value !== undefined && !boardLangs.includes(value)) throw new Error(`--lang must be zh or en, not "${value}"`);
  return value;
};
const versionFlag = value => {
  if (value === undefined) return undefined;
  if (!/^[1-9]\d{0,15}$/.test(value)) throw new Error(`--if-version must be a positive whole number, not "${value}"`);
  return Number(value);
};
const printJson = (value, legacy) => console.log(JSON.stringify(value, null, legacy ? 2 : undefined));
const printCalls = (calls, legacy) => printJson(calls.length === 1 ? calls[0] : calls, legacy);
const pageMetaNext = (command, mode = 'claude-artifacts') => mode === 'stream'
  ? `After fact_inspect, rerun ff board ${command} with --if-version <version> if meta/page exists, or --new if it is missing. Use the same options for its write.`
  : `After db_get, rerun ff board ${command} with --if-version <version> if meta/page exists, or --new if it is missing. Use the same options for its write.`;

function pastedEntries(options) {
  if (options.stdin && options.json !== undefined) throw new Error('Use one of --stdin or --json.');
  if (!options.stdin && options.json === undefined) return undefined;
  return queryEntries(options.stdin ? readFileSync(0, 'utf8') : options.json);
}

function relayInput(args, name, allowed = []) {
  const { options, positional } = flags(args, [...allowed, '--stdin', '--json'], name);
  const pasted = options.stdin || options.json !== undefined;
  if (positional.length !== (pasted ? 0 : 1)) throw new Error(`usage: ff board ${name} <file or directory | --stdin | --json <text>>`);
  return { path: positional[0], entries: pastedEntries(options), session: options.session };
}

async function relayRound(cwd, { session, tool }) {
  if (!boardInfo(cwd)) { console.log('No board linked.'); return; }
  const implicit = resolveBoardTool(cwd);
  const mode = tool ?? implicit;
  const toolArg = mode !== implicit ? ` --tool ${mode === 'claude-artifacts' ? 'mcp' : mode}` : '';
  const resolved = sessionInfo(cwd, session), { name } = resolved;
  const root = resolved.file ? await prepare(cwd) : boardRoot(cwd);
  rememberSession(resolved);
  const local = command => `ff board${toolArg} ${command}`;
  const recipient = `--session ${JSON.stringify(name)}`;
  const queued = listIds(root, 'outbox'), inbox = listIds(root, 'inbox');
  const held = new Set([...inbox, ...listIds(root, 'done')]);
  const checkAnswers = queued.length || listIds(root, 'sent').some(id => {
    const card = localCard(root, id);
    return card?.status !== 'withdrawn' && (!held.has(id) || heldRound(root, id, card).answered);
  });
  if (!checkAnswers && !inbox.length) {
    console.log(`Nothing queued. Check broadcasts with ${local(`messages ${recipient}`)}.`);
    return;
  }
  const steps = [];
  if (queued.length) {
    for (const call of pushPayload(cwd, [], { tool: mode })) {
      steps.push(call);
      const writes = call.args.ops ?? call.args.db_write;
      steps.push(writes
        ? `${local(`sent ${writes.map(op => (op.path ?? op.key).slice('cards/'.length)).join(' ')}`)} after the write succeeds.`
        : `${local('push --stdin')} with the version query result. Run its writes, then mark successful writes sent.`);
    }
  }
  if (checkAnswers) {
    const claimNote = mode === 'stream'
      ? 'Each successful claim increments that card from v to v+1.'
      : 'Keep the versions returned by successful claims.';
    steps.push(pullPayload(cwd, { tool: mode }),
      `${local('claim <id@version>...')} with answered or claimed rows. Already held rounds are skipped. ${claimNote} Skip the reply steps when there are no claim writes.`,
      `${local('replies-query <claimed ids>')} for successful claims.`,
      `${local('receive --stdin')} with the replies-query result.`);
  }
  const closeNote = mode === 'stream'
    ? 'with v+1 from successful claims (or query current card versions with fact_inspect db_keys first).'
    : 'with the claim versions or current card versions.';
  steps.push(
    `${local('apply')} for repository replies in the inbox, if any.`,
    `${local(`replies ${recipient}`)} for other inbox replies. Handle them, then run ${local('done <handled ids>')}.`,
    `${local('close <id@version>...')} for handled replies, ${closeNote}`);
  steps.push(await messagesQuery(cwd, { session: name, tool: mode }),
    `${local(`messages-read --stdin ${recipient}`)} with the messages query result.`,
    ...(mode === 'stream'
      ? [`${local('progress')} and run the printed fact_publish write.`]
      : [dbGet(boardSlug(cwd), 'meta/progress', mode), `${local('progress')} with --if-version <version> if meta/progress exists.`]));
  for (const [index, step] of steps.entries()) console.log(`${index + 1}. ${typeof step === 'string' ? step : JSON.stringify(step)}`);
}

const idsOrUsage = (args, name) => {
  if (!args.length) throw new Error(`usage: ff board ${name} <id...>`);
  return args.map(checkId);
};

export async function board(args = [], cwd = process.cwd()) {
  const toolIndex = args.indexOf('--tool');
  let explicitTool;
  if (toolIndex >= 0) {
    explicitTool = args[toolIndex + 1];
    resolveBoardTool(cwd, explicitTool);
    args = args.toSpliced(toolIndex, 2);
  }
  const [command, ...rest] = args;
  const currentTool = () => resolveBoardTool(cwd, explicitTool);
  const isLegacy = () => currentTool() === 'artifactdata';
  if (command === undefined) {
    const info = boardInfo(cwd), counts = boardCounts(cwd), file = boardFile(cwd);
    if (info) console.log(`Board: ${info.url} (page version ${info.pageVersion ?? 'unknown'})`);
    else if (existsSync(file)) console.log(`Cannot read the board address from ${file}. Fix it and try again.`);
    else console.log('No board yet.');
    noteAnswerUpgrade(info);
    // The relay collects only cards whose machine matches this name, so it must be the value postCard writes.
    console.log(`Machine: ${hostname()}`);
    console.log(sessionLine(sessionInfo(cwd)));
    console.log(`Unsent cards: ${counts.pending}`);
    console.log(`Replies to handle: ${counts.replies}`);
    return 0;
  }
  if (command === 'session') {
    const { positional } = flags(rest, [], command);
    const [name] = positional.map(value => cleanSessionName(value.trim()));
    if (positional.length > 1 || name === '') throw new Error('usage: ff board session [<name>]');
    if (name !== undefined) {
      if (process.env.FF_CHILD === '1') throw new Error('Child processes must pass --session <name> to the board command.');
      await prepare(cwd);
      saveSession(sessionFile(cwd, process.env.CLAUDE_CODE_SESSION_ID), name);
      console.log(sessionLine({ name, source: 'saved' }));
    } else console.log(sessionLine(sessionInfo(cwd)));
    return 0;
  }
  if (command === 'handover') {
    const { options } = flags(rest, ['--from', '--to', '--stdin', '--json'], command, 0);
    const from = options.from?.trim(), to = options.to?.trim();
    if (!from || !to) throw new Error('usage: ff board handover --from <name> --to <name> [--stdin | --json <text>]');
    await handover(cwd, { from: cleanSessionName(from), to: cleanSessionName(to), entries: pastedEntries(options), tool: currentTool() });
    return 0;
  }
  if (command === 'post') {
    const notes = [], { fields, allowLong } = postFields(cwd, rest);
    const card = await postCard(cwd, fields, { notes, allowLong });
    for (const note of notes) console.error(note);
    if (card) console.log(`${card.id} (${cardBytes(card)} bytes)\nNext: ff board sync.`);
    return 0;
  }
  if (command === 'answer') {
    const { options, positional } = flags(rest, ['--item', '--text', '--json', '--session'], command);
    if (positional.length !== 1 || (options.text === undefined) === (options.json === undefined)) {
      throw new Error('usage: ff board answer <id> [--item <i>] (--text <t> | --json <file>) [--session <s>]');
    }
    const [id] = positional, item = options.item ?? null;
    let text = options.text;
    if (options.json !== undefined) {
      const path = resolve(cwd, options.json);
      let value;
      try { value = JSON.parse(readFileSync(path, 'utf8')); } catch (error) { throw new Error(`Cannot read answer from ${path}: ${error.message}`); }
      text = typeof value === 'string' ? value : value?.text;
    }
    if (typeof text !== 'string' || !text.trim()) throw new Error('Answer text is empty or is not a string.');
    if (chars(text).length > MAX_ANSWER) throw new Error(`Answer text exceeds ${MAX_ANSWER} characters.`);
    const root = boardRoot(cwd), card = cardForAnswer(root, id, item), session = sessionInfo(cwd, options.session);
    const updated = cardWithAnswer(cwd, root, card, item, text, session.name, new Date().toISOString(), undefined, currentTool());
    await prepare(cwd);
    rememberSession(session);
    writeEntry(root, 'outbox', id, updated);
    console.log(`${id}\nNext: ff board sync.`);
    noteAnswerUpgrade(boardInfo(cwd));
    return 0;
  }
  if (command === 'preview') {
    if (rest.length !== 1) throw new Error('usage: ff board preview <id|draft file>');
    const [target] = rest;
    if (!cardId.test(target)) return (await import('./boardsync.mjs')).boardSync(command, rest, cwd);
    const root = boardRoot(cwd);
    const card = localCard(root, target);
    if (!card) throw new Error(`No card ${target} in the outbox or sent.`);
    console.log(cardPreview(card));
    return 0;
  }
  if (command === 'withdraw') {
    if (rest.includes('--source')) return (await import('./boardsync.mjs')).boardSync(command, rest, cwd);
    if (rest.length !== 1) throw new Error('usage: ff board withdraw <id> | --source decisions|plan');
    console.log((await withdrawCard(cwd, rest[0])).id);
    return 0;
  }
  if (command === 'pending') {
    if (rest.length) throw new Error('usage: ff board pending');
    console.log(JSON.stringify(pendingCards(cwd), null, 2));
    return 0;
  }
  if (command === 'sent' || command === 'done') {
    const ids = idsOrUsage(rest, command);
    const root = await prepare(cwd), [from, to] = command === 'sent' ? ['outbox', 'sent'] : ['inbox', 'done'];
    const missing = ids.filter(id => {
      if (!move(root, from, to, id)) return true;
      if (command === 'sent') {
        const card = boxEntry(root, 'sent', id);
        if (card?.status === 'replied' && replyFollowsAnswer(card, heldRound(root, id, card).saved?.reply)) {
          writeEntry(root, 'sent', id, { ...card, status: 'answered' });
        }
      }
      return false;
    });
    const moved = ids.length - missing.length;
    console.log(`Moved ${moved} to ${to}/.`);
    if (missing.length) console.error(`Not in ${from}/: ${missing.join(', ')}`);
    return missing.length ? 1 : 0;
  }
  if (command === 'receive') {
    const { path, entries } = relayInput(rest, command);
    if (path !== undefined && !path.toLowerCase().endsWith('.json') && !existsSync(resolve(cwd, path))) console.log(`Nothing at ${resolve(cwd, path)}; no replies to take in.`);
    const { received, dropped, skipped, newer, blockedRounds } = await receiveReplies(cwd, entries ?? path);
    await rememberRelaySession(cwd);
    console.log(`Received ${received.length}, dropped ${dropped.length}${skipped.length ? `, already held ${skipped.length}` : ''}.`);
    for (const entry of received) console.log(`+ ${entry.id} ${oneLine(entry.title)}${entry.notes.length ? ` (${entry.notes.join('; ')})` : ''}`);
    for (const entry of dropped) console.log(`- ${entry.id ?? entry.source}: ${entry.reason}`);
    for (const entry of skipped) console.log(`= ${entry.id} ${oneLine(entry.title)}`);
    for (const entry of newer) console.log(`newer reply not taken: ${entry.id} ${oneLine(entry.time)}`);
    for (const id of blockedRounds) console.error(previousRound(id));
    return 0;
  }
  if (command === 'replies') {
    const options = {};
    for (let i = 0; i < rest.length; i++) {
      const flag = rest[i];
      if (flag === '--json') { options.json = true; continue; }
      if (!['--session', '--since'].includes(flag)) throw new Error(`Unknown board replies option: ${flag}`);
      const value = rest[++i];
      if (value === undefined || value.startsWith('--')) throw new Error(`${flag} needs a value`);
      if (flag === '--since' && !Number.isFinite(Date.parse(value))) throw new Error(`--since is not a date: ${value}`);
      options[flag.slice(2)] = value;
    }
    const replies = listReplies(cwd, options);
    if (options.json) printJson(replies.map(replyGroups), isLegacy());
    else console.log(replies.length ? replies.map(groupedReplyLines).join('\n') : 'No replies.');
    return 0;
  }
  if (command === 'page') {
    const mode = currentTool(), legacy = mode === 'artifactdata';
    const { options } = flags(rest, ['--out', '--project', '--lang', '--if-version', ...(legacy ? [] : ['--new'])], command, 0);
    const lang = langFlag(options.lang), ifVersion = versionFlag(options['if-version']), isNew = options.new;
    if (ifVersion !== undefined && isNew) throw new Error('Use one of --if-version or --new.');
    const result = pagePayload(cwd, { out: options.out, project: options.project, lang, ifVersion, isNew, legacy, tool: mode });
    if (mode === 'stream') printCalls(result, false);
    else printJson(result, legacy);
    if (result.read && !ifVersion) console.error('meta/page already exists on a linked board: get it (collection meta, doc page) and rerun with --if-version <version>, or the set is refused.');
    if (mode === 'stream' && result.tgzFile) {
      const archivePath = shown(result.root, result.tgzFile);
      if (result.created) {
        console.error(`Upload ${archivePath} with the returned bundleCurl, then run ff board link <published URL>${lang ? ` --lang ${lang}` : ''}.`);
        console.error('If this session has no fact_publish tool (Stream MCP), rerun with --tool mcp for Claude Artifacts.');
      } else {
        console.error(`Upload ${archivePath} with the returned bundleCurl.`);
      }
    } else if (mode === 'claude-artifacts' && result.length > 1) {
      if (result[0].tool.endsWith('__get_artifact')) {
        console.error('Use the base_version from get_artifact for publish_files.');
      } else {
        console.error('Replace <published URL> with the URL from publish_files and use the base_version from read_declaration to declare db.');
      }
      console.error(pageMetaNext('page', 'claude-artifacts'));
    }
    return 0;
  }
  if (command === 'link') {
    const legacyBefore = isLegacy();
    const { options, positional } = flags(rest, legacyBefore ? ['--lang'] : ['--lang', '--if-version', '--new'], command, 1);
    const ifVersion = versionFlag(options['if-version']);
    if (ifVersion !== undefined && options.new) throw new Error('Use one of --if-version or --new.');
    const { file, value, langChanged } = linkBoard(cwd, positional[0], { lang: langFlag(options.lang) });
    const mode = currentTool(), legacy = mode === 'artifactdata';
    const notice = legacy ? console.log : console.error;
    notice(`Linked ${value.url}: page version ${value.pageVersion}, language ${value.lang}. Commit ${shown(boardRoot(cwd), file)}.`);
    if (legacy && langChanged) notice('The language changed: run ff board page and write its meta payload so the page follows.');
    if (!legacy) {
      const data = { version: value.pageVersion, project: basename(boardRoot(cwd)), lang: value.lang };
      const op = ifVersion === undefined ? setOp('meta/page', data)
        : { op: 'merge', path: 'meta/page', data: { lang: value.lang }, ifVersion };
      if (ifVersion === undefined && !options.new) {
        notice(pageMetaNext('link <url>', mode));
        printJson(dbGet(value.url, 'meta/page', mode), false);
      } else printJson(dbWrite(value.url, [op], mode), false);
    }
    return 0;
  }
  if (command === 'migrate') {
    const { options } = flags(rest, ['--to', '--project', '--lang', '--out', '--force'], command, 0);
    if (options.to !== 'stream') throw new Error('usage: ff board migrate --to stream [--project <name>] [--lang zh|en] [--out <file>] [--force]');
    const calls = await migrateToStream(cwd, { project: options.project, lang: langFlag(options.lang), out: options.out, force: Boolean(options.force) });
    printCalls(calls, false);
    return 0;
  }
  if (command === 'sync') {
    const mode = currentTool(), legacy = mode === 'artifactdata';
    const { options } = flags(rest, ['--session'], command, 0);
    noteAnswerUpgrade(boardInfo(cwd));
    if (legacy) console.log('Sync uses MCP tools. With ArtifactData, run the individual commands.');
    else await relayRound(cwd, { ...options, tool: mode });
    return 0;
  }
  if (command === 'push') {
    const mode = currentTool(), legacy = mode === 'artifactdata';
    const { options, positional } = flags(rest, legacy ? [] : ['--stdin', '--json'], command);
    const result = pushPayload(cwd, positional, { legacy, entries: pastedEntries(options), tool: mode });
    await rememberRelaySession(cwd);
    if (legacy) printJson(result, true);
    else printCalls(result, false);
    return 0;
  }
  if (command === 'pull') {
    const mode = currentTool(), legacy = mode === 'artifactdata';
    const { options } = flags(rest, ['--out'], command, 0);
    await rememberRelaySession(cwd);
    printJson(pullPayload(cwd, { ...options, legacy, tool: mode }), legacy);
    return 0;
  }
  if (command === 'replies-query') {
    const mode = currentTool(), legacy = mode === 'artifactdata';
    const { options, positional } = flags(rest, ['--out'], command);
    if (!positional.length) throw new Error('usage: ff board replies-query <id...> [--out <dir>]');
    const result = repliesQuery(cwd, [...new Set(positional.map(checkId))], { ...options, legacy, tool: mode });
    await rememberRelaySession(cwd);
    printJson(result, legacy);
    return 0;
  }
  if (command === 'messages') {
    const mode = currentTool(), legacy = mode === 'artifactdata';
    const { options } = flags(rest, ['--session', ...(mode === 'stream' ? ['--cursor'] : [])], command, 0);
    printJson(await messagesQuery(cwd, { ...options, legacy, tool: mode }), legacy);
    return 0;
  }
  if (command === 'messages-read') {
    const { path, entries, session } = relayInput(rest, command, ['--session']);
    await readMessages(cwd, path, session, entries, explicitTool);
    return 0;
  }
  if (command === 'claim' || command === 'close') {
    const mode = currentTool(), legacy = mode === 'artifactdata';
    const close = command === 'close', force = close && rest.includes('--force');
    const ids = force ? rest.filter(arg => arg !== '--force') : rest;
    if (!ids.length) throw new Error(`usage: ff board ${command} <id@version>...${close ? ' [--force]' : ''}`);
    const result = statusPayload(cwd, ids, close ? 'done' : 'claimed', Date.now(), legacy, force, mode);
    if (close && Array.isArray(result) && !result.length) return 0;
    await rememberRelaySession(cwd);
    if (legacy) printJson(result, true);
    else printCalls(result, false);
    return 0;
  }
  if (command === 'progress') {
    const mode = currentTool(), legacy = mode === 'artifactdata';
    const { options } = flags(rest, ['--plan', '--if-version'], command, 0);
    const ifVersion = versionFlag(options['if-version']);
    const result = await progressPayload(cwd, { plan: options.plan, ifVersion, legacy, tool: mode });
    await rememberRelaySession(cwd);
    printJson(result, legacy);
    if (!ifVersion && mode !== 'stream') console.error(legacy
      ? 'Once meta/progress exists, get it (collection meta, doc progress) and pass --if-version <version>, or the set is refused.'
      : 'If meta/progress exists, get its version with db_get and rerun with --if-version <version> before writing.');
    return 0;
  }
  if (command === 'guide') {
    if (rest.length > 1 || (rest.length && rest[0] !== '--install')) throw new Error('usage: ff board guide [--install]');
    const { guideSource, guideTargets, installGuide } = await import('./boardguide.mjs');
    if (!rest.length) {
      console.log(`Guide: ${guideSource()}`);
      for (const target of guideTargets(cwd)) console.log(`Beside user rules: ${target}${existsSync(target) ? '' : ' (not written yet)'}`);
      return 0;
    }
    const written = installGuide(cwd);
    console.log(written.length ? written.map(path => `Wrote ${path}`).join('\n') : 'The guide is current beside every user rules file with Forge Flow rules.');
    return 0;
  }
  if (['from-decisions', 'from-plan', 'apply'].includes(command)) return (await import('./boardsync.mjs')).boardSync(command, rest, cwd);
  throw new Error(usage);
}
