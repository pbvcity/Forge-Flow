import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { hostname, homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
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
const MAX_TITLE = 120, MAX_TEXT = 4000;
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

export function boardInfo(cwd = process.cwd()) {
  const value = jsonFile(boardFile(cwd));
  return value && typeof value.url === 'string' && value.url ? { url: value.url, pageVersion: value.pageVersion ?? null, lang: langOf(value.lang) } : null;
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

// "<kind>|<question>|<opt1;opt2>|<provisional>"; trailing parts may be left off.
export function parseItem(spec) {
  const parts = String(spec).split('|');
  if (parts.length > 4) throw new Error(`--item has more than four "|" parts: ${spec}. Use --json for questions that contain "|".`);
  const [kind = '', question = '', options = '', provisional = ''] = parts.map(part => part.trim());
  return { kind, question, options: options.split(';').map(option => option.trim()).filter(Boolean), provisional: provisional || null };
}

export function normalizeItem(item, id = 'i1', notes) {
  const where = `item ${id}`;
  if (!itemKinds.includes(item?.kind)) throw new Error(`${where}: kind must be one of ${itemKinds.join(', ')}, not "${item?.kind ?? ''}"`);
  const question = String(item.question ?? '').trim();
  if (!question) throw new Error(`${where}: question is empty`);
  if (item.options != null && !Array.isArray(item.options)) throw new Error(`${where}: options must be a list`);
  const options = [...new Set((item.options ?? []).map(option => String(option).trim()).filter(Boolean))];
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

export function makeCard(cwd, fields, { root = boardRoot(cwd), now = Date.now(), id = 'c-00000000T000000Z-0000', notes = [] } = {}) {
  const zone = fields.zone;
  if (!zones.includes(zone)) throw new Error(`zone must be one of ${zones.join(', ')}, not "${zone ?? ''}"`);
  const title = String(fields.title ?? '').replace(/\s+/g, ' ').trim();
  if (!title) throw new Error('title is empty');
  const body = String(fields.body ?? '');
  if (chars(title).length > MAX_TITLE) notes.push(`Title cut to ${MAX_TITLE} characters.`);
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
    id, zone, title: clip(title, MAX_TITLE), body, from, to: [...new Set(to)],
    sessions: [...new Set([from, ...to])], machine: hostname(), project: basename(root), urgency, due,
    ref: fields.ref == null || fields.ref === '' ? null : String(fields.ref), items, status: 'open', createdAt: stamp, changedAt: stamp,
  };
}

// This list includes older source fields and draft-only fields even when an old outbox entry carried them.
function boardCardData({ file, items, ...card }) {
  return { ...card, items: items?.map(({ anchor, text, source, allowLong, triage, ...item }) => item) };
}

export const cardBytes = card => Buffer.byteLength(JSON.stringify(boardCardData(card)));

export function cardPreview(card) {
  const fields = [`[${card.zone}] ${card.title} (${cardBytes(card)} bytes)`, card.body];
  for (const item of card.items ?? []) {
    fields.push(`- ${item.question}`);
    const options = item.kind === 'choice' ? item.options : fixedValues[item.kind];
    if (options?.length) fields.push(`  Options: ${options.join('; ')}`);
    if (item.provisional != null) fields.push(`  Provisional: ${item.provisional}`);
  }
  return fields.filter(Boolean).join('\n');
}

function withinCardLimits(card, bytes, queuedBytes, allowLong, notes) {
  const name = `${card.id} "${card.title}"`;
  const held = [];
  const acknowledged = allowLong || card.items.some(item => item.allowLong);
  for (const item of card.items) {
    const length = chars(item.question).length;
    const detail = `item ${item.id}: question is ${length} characters`;
    if (length > cardLimits.longQuestion && !allowLong && !item.allowLong) held.push(detail);
    if (length > cardLimits.question) notes.push(`Warning: ${name}, ${detail} (target ${cardLimits.question}).`);
  }
  if (card.items.length > cardLimits.items) notes.push(`Warning: ${name} has ${card.items.length} items (target ${cardLimits.items}).`);
  if (bytes > cardLimits.cardBytes) notes.push(`Warning: ${name} is ${bytes} bytes (target ${cardLimits.cardBytes}).`);
  if (card.items.length > cardLimits.longItems && !acknowledged) held.push(`${card.items.length} items exceeds ${cardLimits.longItems}`);
  if (queuedBytes + bytes > cardLimits.queueBytes) {
    notes.push(`Warning: ${name}, this queue operation would reach ${queuedBytes + bytes} bytes (target ${cardLimits.queueBytes}).`);
  }
  if (held.length) notes.push(`Held ${name}: ${held.join('; ')}. Shorten or split the card, or retry with --allow-long (allowLong: true on the relevant draft item also works).`);
  return held.length === 0;
}

export async function queueCards(cwd, fieldsList, { now = Date.now(), allowLong = false, notes = [] } = {}) {
  if (!fieldsList.length) return [];
  const root = boardRoot(cwd), cards = [];
  let queuedBytes = 0;
  for (const fields of fieldsList) {
    const session = sessionInfo(cwd, fields.session ?? fields.from);
    const card = makeCard(cwd, { ...fields, session: session.name }, { root, now, id: newCardId(root, now), notes });
    if (fields.items?.length && !card.items.length) continue;
    const bytes = cardBytes(card);
    if (!withinCardLimits(card, bytes, queuedBytes, allowLong, notes)) continue;
    if (!cards.length) await prepare(cwd);
    rememberSession(session);
    writeEntry(root, 'outbox', card.id, card);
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

export async function withdrawCard(cwd, id, now = Date.now()) {
  checkId(id);
  const root = await prepare(cwd);
  const card = jsonFile(join(boardDir(root, 'outbox'), `${id}.json`)) ?? jsonFile(join(boardDir(root, 'sent'), `${id}.json`));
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
    if (item.kind === 'text') {
      if (typeof value !== 'string') return { error: `answer ${itemId}: a text answer must be a string` };
      if (chars(value).length > MAX_TEXT) {
        checked[itemId] = { value: clip(value, MAX_TEXT), note, truncated: true };
        notes.push(`answer ${itemId} cut to ${MAX_TEXT} characters`);
        continue;
      }
    } else {
      const allowed = item.kind === 'choice' ? item.options ?? [] : fixedValues[item.kind];
      if (!allowed.includes(value)) return { error: `answer ${itemId}: ${JSON.stringify(value ?? null)} is not one of ${allowed.map(option => JSON.stringify(option)).join(', ')}` };
    }
    checked[itemId] = { value, note };
  }
  return { card, reply: { ...reply, answers: checked }, notes };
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

function queryEntries(text) {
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

export async function receiveReplies(cwd, input, now) {
  const entries = typeof input === 'string' ? readEntries(resolve(cwd, input), 'replies') : input;
  const root = await prepare(cwd);
  const received = [], dropped = [], skipped = [], newer = [];
  const latest = new Map(), heldLatest = new Map(), held = heldReplies(root);
  for (const { source, entry, error } of entries) {
    if (error) { dropped.push({ id: null, source, reason: error }); continue; }
    const unwrapped = unwrap(entry, 'cardId', 'reply');
    if (unwrapped.error) { dropped.push({ id: unwrapped.id ?? null, source, reason: unwrapped.error }); continue; }
    const id = unwrapped.data.cardId;
    if (held.has(id)) {
      const previous = heldLatest.get(id);
      if (!previous || replyTime(unwrapped.data) >= replyTime(previous)) heldLatest.set(id, unwrapped.data);
      continue;
    }
    const result = checkReply(root, unwrapped.data);
    if (result.error) { dropped.push({ id: unwrapped.data.cardId ?? null, source, reason: result.error }); continue; }
    const previous = latest.get(result.reply.cardId);
    if (!previous || replyTime(result.reply) >= replyTime(previous.reply)) latest.set(result.reply.cardId, result);
  }
  for (const [id, { card, reply, notes }] of latest) {
    writeEntry(root, 'inbox', id, { card, reply, receivedAt: new Date(now ?? Date.now()).toISOString() });
    received.push({ id, title: card.title, notes });
  }
  for (const [id, reply] of heldLatest) {
    const file = `${id}.json`;
    const saved = jsonFile(join(boardDir(root, 'inbox'), file)) ?? jsonFile(join(boardDir(root, 'done'), file));
    if (saved?.reply && replyTime(reply) > replyTime(saved.reply)) {
      newer.push({ id, time: reply.changedAt ?? reply.answeredAt });
    } else {
      skipped.push({ id, title: jsonFile(join(boardDir(root, 'sent'), file))?.title });
    }
  }
  return { received, dropped, skipped, newer };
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
    `${itemId}=${oneLine(answer.value)}${answer.truncated ? ' [truncated]' : ''}${answer.note ? ` (${oneLine(answer.note)})` : ''}`);
  const parts = [`${id}${withdrawn ? ' [withdrawn]' : ''} ${oneLine(card.title)}`];
  if (answers.length) parts.push(answers.join('; '));
  parts.push(`${reply.verdict}${reply.note ? ` (${oneLine(reply.note)})` : ''}`);
  return parts.join(' | ');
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
const boardSlug = cwd => boardInfo(cwd)?.url ?? '<board URL>';
const dbGet = (slug, path) => mcp('db_get', { slug, path });
const dbQuery = (slug, collection, where, options) =>
  mcp('db_query', { slug, collection, where: where.map(([field, op, value]) => ({ field, op, value })), ...options });
const dbWrite = (slug, ops) => mcp('db_write', { slug, ops });
const setOp = (path, data, ifVersion) => ({ op: 'set', path, data, ...(ifVersion === undefined ? {} : { ifVersion }) });

function writeBatches(slug, ops) {
  const batches = [], overhead = Buffer.byteLength(JSON.stringify(dbWrite(slug, [])));
  let batch = dbWrite(slug, []), bytes = overhead;
  for (const op of ops) {
    const size = Buffer.byteLength(JSON.stringify(op));
    if (batch.args.ops.length === MAX_WRITES || (batch.args.ops.length && bytes + 1 + size > MAX_WRITE_BYTES)) {
      batches.push(batch);
      batch = dbWrite(slug, []);
      bytes = overhead;
    }
    bytes += size + Number(batch.args.ops.length > 0);
    batch.args.ops.push(op);
  }
  if (batch.args.ops.length) batches.push(batch);
  return batches;
}

// The board link rides along once the project has one; before that the agent adds it.
const withUrl = (cwd, fields) => { const info = boardInfo(cwd); return info ? { url: info.url, ...fields } : fields; };
const pullDir = root => join(tempDir(root, rootConfig(root)), 'scratch', 'board', 'pull');
const escapeHtml = text => String(text).replace(/[&<>"]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[char]);
export const shown = (root, file) => { const path = relative(root, file); return path && !path.startsWith('..') && !isAbsolute(path) ? path.replaceAll('\\', '/') : file; };

export function pagePayload(cwd, { out, project, lang, ifVersion, isNew, legacy } = {}) {
  const root = boardRoot(cwd), info = boardInfo(cwd);
  const template = readFileSync(pageTemplate, 'utf8'), version = templateVersion(template);
  const name = String(project ?? '').trim() || basename(root);
  const file = out ? resolve(cwd, out) : join(tempDir(root, rootConfig(root)), 'scratch', 'board', 'page.html');
  const language = lang ?? info?.lang ?? 'en';
  const data = { version, project: name, lang: language };
  const slug = info?.url ?? '<published URL>';
  if (!legacy && (isNew || ifVersion !== undefined)) return [dbWrite(slug, [setOp('meta/page', data, ifVersion)])];
  atomicWrite(file, template.replaceAll('__FF_PROJECT__', escapeHtml(name)), 0o644);
  if (!legacy) {
    const files = [{ as: 'index.html', path: file }];
    const calls = info
      ? [mcp('get_artifact', { slug }), mcp('publish_files', { slug, base_version: '<get_artifact base_version>', files })]
      : [mcp('publish_files', { files, title: `Forge Flow board for ${name}`, icon: 'board' }),
        mcp('read_declaration', { slug }), mcp('declare_capabilities', { slug, base_version: '<read_declaration base_version>', capabilities: { db: {} } })];
    calls.push(dbGet(slug, 'meta/page'));
    return calls;
  }
  const description = language === 'zh' ? `${name} 的 Forge Flow 看板：卡住工作的问题、待确认的临时值、通知和会话消息。`
    : `Forge Flow board for ${name}: what blocks the work, values to confirm, notices, and session messages.`;
  // A linked board is refreshed in place: same link, capabilities kept, and the Artifact tool wants it read first.
  const publish = info ? { file_path: file, url: info.url, description } : { file_path: file, icon: 'board', description, capabilities: { db: {} } };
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

// A withdrawal of a sent card waits for the version of the remote row.
export function pushPayload(cwd, args = [], { legacy, entries = [] } = {}) {
  const versions = versionMap(args), root = boardRoot(cwd), cards = pendingCards(cwd), sent = new Set(listIds(root, 'sent'));
  for (const id of versions.keys()) if (!cards.some(card => card.id === id)) throw new Error(`${id} is not in the outbox.`);
  const withdrawals = new Set(cards.filter(card => sent.has(card.id)).map(card => card.id));
  const waiting = new Set(), done = new Set(listIds(root, 'done'));
  for (const { source, entry, error } of entries) {
    if (error) console.error(`- ${source}: ${error}`);
    else if (withdrawals.has(entry.id)) {
      if (['answered', 'claimed'].includes(entry.data?.status) && !done.has(entry.id)) waiting.add(entry.id);
      else if (!versions.has(entry.id)) {
        if (Number.isInteger(entry.version) && entry.version > 0) versions.set(entry.id, entry.version);
        else console.error(`- ${source}: missing or invalid version for ${entry.id}`);
      }
    }
  }
  const slug = legacy ? null : boardSlug(cwd);
  const changedAt = new Date().toISOString();
  const writes = [], needVersion = [];
  let more = 0;
  for (const { file, ...card } of cards) {
    const inInbox = withdrawals.has(card.id) && existsSync(join(boardDir(root, 'inbox'), `${card.id}.json`));
    if (inInbox || waiting.has(card.id)) {
      console.error(`- ${card.id}: withdrawal deferred; ${inInbox
        ? 'the answer is in the inbox. Run ff board apply or handle it before withdrawing.'
        : 'it has an answer waiting. The next sync will collect it. Handle the reply before withdrawing.'}`);
      continue;
    }
    const version = versions.get(card.id);
    if (version === undefined && withdrawals.has(card.id)) { needVersion.push(card.id); continue; }
    if (legacy && writes.length === MAX_WRITES) { more++; continue; }
    const local = { ...card, changedAt }, data = boardCardData(local);
    const withdrawn = card.status === 'withdrawn';
    const inline = withdrawn || (legacy && JSON.stringify(local.items) !== JSON.stringify(data.items));
    const write = legacy
      ? { op: 'set', collection: 'cards', doc_id: card.id, ...(inline ? { data } : { file_path: file }), ...(version === undefined ? {} : { if_version: version }) }
      : setOp(`cards/${card.id}`, data, version);
    if (!legacy && Buffer.byteLength(JSON.stringify(dbWrite(slug, [write]))) > MAX_WRITE_BYTES) {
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
  if (!legacy) {
    const queries = [];
    for (let i = 0; i < needVersion.length; i += MAX_WRITES) {
      const ids = needVersion.slice(i, i + MAX_WRITES);
      queries.push(dbQuery(slug, 'cards', [['id', 'in', ids]], { limit: ids.length }));
    }
    return [...writeBatches(slug, writes), ...queries];
  }
  const result = { payload: writes.length ? withUrl(cwd, { action: 'batch', writes }) : null, ids: writes.map(write => write.doc_id), needVersion };
  if (needVersion.length) result.versionQuery = withUrl(cwd, { action: 'query', collection: 'cards', query: { where: [['id', 'in', needVersion]] } });
  if (more) result.more = `${more} more cards wait. After this batch, run ff board sent with these ids, then ff board push again.`;
  return result;
}

export function pullPayload(cwd, { out, legacy } = {}) {
  const where = [['machine', '==', hostname()], ['status', 'in', ['answered', 'claimed']]];
  // Held cards may still be claimed remotely while their close writes are pending.
  const limit = Math.min(1000, MAX_WRITES + heldReplies(boardRoot(cwd)).size);
  if (!legacy) return dbQuery(boardSlug(cwd), 'cards', where, { limit });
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

async function handover(cwd, { from, to, entries }) {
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
      calls.push(dbQuery(slug, 'cards', [['id', 'in', batch]], { limit: batch.length }));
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
  printCalls(writeBatches(slug, ops), false);
}

export function repliesQuery(cwd, ids, { out, legacy } = {}) {
  const where = [['cardId', 'in', ids]], limit = Math.min(1000, Math.max(ids.length, 1));
  if (!legacy) return dbQuery(boardSlug(cwd), 'replies', where, { limit });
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

async function messagesQuery(cwd, { session, legacy }) {
  const resolved = sessionInfo(cwd, session), root = await prepare(cwd), key = messageKey(resolved.name);
  const { name } = resolved;
  rememberSession(resolved);
  const check = lastMessageCheck(root, key);
  const now = Date.now();
  const since = new Date(check?.changedAt ? Date.parse(check.changedAt) - MESSAGE_OVERLAP : now - 7 * 24 * 60 * 60 * 1000).toISOString();
  // Leave room for new cards after the rows already read inside the overlap.
  const limit = Math.min(1000, MESSAGE_PAGE_SIZE + Object.keys(check?.ids ?? {}).length);
  const firstCheck = () => {
    if (!check) writeEntry(root, 'seen', key, { firstCheckAt: new Date(now).toISOString(), changedAt: null, ids: {} });
  };
  if (!legacy) {
    firstCheck();
    return dbQuery(boardSlug(cwd), 'cards', [['zone', '==', 'broadcast'], ['changedAt', '>', since]], { orderBy: 'changedAt', limit });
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

async function readMessages(cwd, path, session, pasted) {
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
    messages.push({ time, line: `${tag} ${oneLine(card.id)} ${oneLine(card.title)} | ${clip(oneLine(card.body), 500)}` });
  }
  if (badPaste) {
    console.error('The seen cursor is unchanged. Paste the result again.');
    return;
  }
  if (entries.length || saved || resolved.file) await prepare(cwd);
  rememberSession(resolved);
  console.log(messages.length ? messages.sort((a, b) => a.time - b.time).map(message => message.line).join('\n') : 'No new messages.');
  if (newCards || latest > previous) {
    writeEntry(root, 'seen', key, { firstCheckAt, changedAt, ids: Object.fromEntries([...ids].filter(([, time]) => time > latest - MESSAGE_OVERLAP)) });
  }
  if (newCards >= MESSAGE_PAGE_SIZE) console.log('More messages may be waiting. Run ff board messages again.');
}

export function statusPayload(cwd, args, status, now = Date.now(), legacy = false) {
  const versions = versionMap(args);
  if (status === 'claimed') {
    const held = heldReplies(boardRoot(cwd)), skipped = [...versions.keys()].filter(id => held.has(id));
    for (const id of skipped) versions.delete(id);
    if (skipped.length) console.error(`Already held: ${skipped.join(', ')}`);
    if (!versions.size) return [];
  }
  if (legacy && versions.size > MAX_WRITES) throw new Error(`At most ${MAX_WRITES} cards per batch; split the list.`);
  const changedAt = new Date(now).toISOString();
  if (!legacy) return writeBatches(boardSlug(cwd), [...versions].map(([id, ifVersion]) => ({ op: 'update', path: `cards/${id}`, data: { status, changedAt }, ifVersion })));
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

export async function progressPayload(cwd, { ifVersion, legacy, ...options } = {}) {
  const data = await progressData(cwd, options);
  if (!legacy) return dbWrite(boardSlug(cwd), [setOp('meta/progress', data, ifVersion)]);
  return withUrl(cwd, { action: 'set', collection: 'meta', doc_id: 'progress', data, ...(ifVersion ? { if_version: ifVersion } : {}) });
}

const usage = 'usage: ff board [--tool artifactdata] [session|handover|post|preview|withdraw|pending|sent|receive|replies|done|page|link|sync|push|pull|replies-query|messages|messages-read|claim|close|progress|from-decisions|from-plan|apply|guide]';
const switches = ['--stdin', '--allow-long', '--direct', '--new'];
const postFlags = { '--zone': 'zone', '--title': 'title', '--body': 'body', '--session': 'session', '--to': 'to', '--due': 'due', '--urgency': 'urgency', '--ref': 'ref', '--json': 'json' };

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
const pageMetaNext = command => `After db_get, rerun ff board ${command} with --if-version <version> if meta/page exists, or --new if it is missing. Use the same options for its write.`;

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

async function relayRound(cwd, { session }) {
  if (!boardInfo(cwd)) { console.log('No board linked.'); return; }
  const resolved = sessionInfo(cwd, session), { name } = resolved;
  const root = resolved.file ? await prepare(cwd) : boardRoot(cwd);
  rememberSession(resolved);
  const local = command => `ff board${process.env.FF_BOARD_TOOL === 'artifactdata' ? ' --tool mcp' : ''} ${command}`;
  const recipient = `--session ${JSON.stringify(name)}`;
  const queued = listIds(root, 'outbox'), inbox = listIds(root, 'inbox');
  const handled = new Set([...inbox, ...listIds(root, 'done')]);
  const checkAnswers = queued.length || listIds(root, 'sent').some(id =>
    !handled.has(id) && jsonFile(join(boardDir(root, 'sent'), `${id}.json`))?.status !== 'withdrawn');
  if (!checkAnswers && !inbox.length) {
    console.log(`Nothing queued. Check broadcasts with ${local(`messages ${recipient}`)}.`);
    return;
  }
  const steps = [];
  if (queued.length) {
    for (const call of pushPayload(cwd)) {
      steps.push(call);
      steps.push(call.args.ops
        ? `${local(`sent ${call.args.ops.map(op => op.path.slice('cards/'.length)).join(' ')}`)} after the write succeeds.`
        : `${local('push --stdin')} with the version query result. Run its writes, then mark successful writes sent.`);
    }
  }
  if (checkAnswers) {
    steps.push(pullPayload(cwd),
      `${local('claim <id@version>...')} with answered or claimed rows. Already held cards are skipped. Keep the versions returned by successful claims. Skip the reply steps when there are no claim writes.`,
      `${local('replies-query <claimed ids>')} for successful claims.`,
      `${local('receive --stdin')} with the replies-query result.`);
  }
  steps.push(
    `${local('apply')} for repository replies in the inbox, if any.`,
    `${local(`replies ${recipient}`)} for other inbox replies. Handle them, then run ${local('done <handled ids>')}.`,
    `${local('close <id@version>...')} for handled replies, with the claim versions or current card versions.`);
  steps.push(await messagesQuery(cwd, { session: name }),
    `${local(`messages-read --stdin ${recipient}`)} with the messages query result.`,
    dbGet(boardSlug(cwd), 'meta/progress'),
    `${local('progress')} with --if-version <version> if meta/progress exists.`);
  for (const [index, step] of steps.entries()) console.log(`${index + 1}. ${typeof step === 'string' ? step : JSON.stringify(step)}`);
}

const idsOrUsage = (args, name) => {
  if (!args.length) throw new Error(`usage: ff board ${name} <id...>`);
  return args.map(checkId);
};

export async function board(args = [], cwd = process.cwd()) {
  const toolIndex = args.indexOf('--tool');
  const tool = toolIndex < 0 ? process.env.FF_BOARD_TOOL : args[toolIndex + 1];
  if (toolIndex >= 0) {
    if (tool !== 'artifactdata' && tool !== 'mcp') throw new Error('--tool needs artifactdata or mcp.');
    args = args.toSpliced(toolIndex, 2);
  }
  const legacy = tool === 'artifactdata';
  const [command, ...rest] = args;
  if (command === undefined) {
    const info = boardInfo(cwd), counts = boardCounts(cwd), file = boardFile(cwd);
    if (info) console.log(`Board: ${info.url} (page version ${info.pageVersion ?? 'unknown'})`);
    else if (existsSync(file)) console.log(`Cannot read the board address from ${file}. Fix it and try again.`);
    else console.log('No board yet.');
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
    await handover(cwd, { from: cleanSessionName(from), to: cleanSessionName(to), entries: pastedEntries(options) });
    return 0;
  }
  if (command === 'post') {
    const notes = [], { fields, allowLong } = postFields(cwd, rest);
    const card = await postCard(cwd, fields, { notes, allowLong });
    for (const note of notes) console.error(note);
    if (card) console.log(`${card.id} (${cardBytes(card)} bytes)\nNext: ff board sync.`);
    return 0;
  }
  if (command === 'preview') {
    if (rest.length !== 1) throw new Error('usage: ff board preview <id|draft file>');
    const [target] = rest;
    if (!cardId.test(target)) return (await import('./boardsync.mjs')).boardSync(command, rest, cwd);
    const root = boardRoot(cwd);
    const card = jsonFile(join(boardDir(root, 'outbox'), `${target}.json`)) ?? jsonFile(join(boardDir(root, 'sent'), `${target}.json`));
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
    const missing = ids.filter(id => !move(root, from, to, id));
    const moved = ids.length - missing.length;
    console.log(`Moved ${moved} to ${to}/.`);
    if (missing.length) console.error(`Not in ${from}/: ${missing.join(', ')}`);
    return missing.length ? 1 : 0;
  }
  if (command === 'receive') {
    const { path, entries } = relayInput(rest, command);
    if (path !== undefined && !path.toLowerCase().endsWith('.json') && !existsSync(resolve(cwd, path))) console.log(`Nothing at ${resolve(cwd, path)}; no replies to take in.`);
    const { received, dropped, skipped, newer } = await receiveReplies(cwd, entries ?? path);
    await rememberRelaySession(cwd);
    console.log(`Received ${received.length}, dropped ${dropped.length}${skipped.length ? `, already held ${skipped.length}` : ''}.`);
    for (const entry of received) console.log(`+ ${entry.id} ${oneLine(entry.title)}${entry.notes.length ? ` (${entry.notes.join('; ')})` : ''}`);
    for (const entry of dropped) console.log(`- ${entry.id ?? entry.source}: ${entry.reason}`);
    for (const entry of skipped) console.log(`= ${entry.id} ${oneLine(entry.title)}`);
    for (const entry of newer) console.log(`newer reply not taken: ${entry.id} ${oneLine(entry.time)}`);
    return 0;
  }
  if (command === 'replies') {
    const options = {};
    for (let i = 0; i < rest.length; i++) {
      const flag = rest[i], value = rest[++i];
      if (!['--session', '--since'].includes(flag)) throw new Error(`Unknown board replies option: ${flag}`);
      if (value === undefined || value.startsWith('--')) throw new Error(`${flag} needs a value`);
      if (flag === '--since' && !Number.isFinite(Date.parse(value))) throw new Error(`--since is not a date: ${value}`);
      options[flag.slice(2)] = value;
    }
    const replies = listReplies(cwd, options);
    console.log(replies.length ? replies.map(replyLine).join('\n') : 'No replies.');
    return 0;
  }
  if (command === 'page') {
    const { options } = flags(rest, ['--out', '--project', '--lang', '--if-version', ...(legacy ? [] : ['--new'])], command, 0);
    const lang = langFlag(options.lang), ifVersion = versionFlag(options['if-version']), isNew = options.new;
    if (ifVersion !== undefined && isNew) throw new Error('Use one of --if-version or --new.');
    const result = pagePayload(cwd, { out: options.out, project: options.project, lang, ifVersion, isNew, legacy });
    printJson(result, legacy);
    if (result.read && !ifVersion) console.error('meta/page already exists on a linked board: get it (collection meta, doc page) and rerun with --if-version <version>, or the set is refused.');
    if (!legacy && result.length > 1) {
      if (result[0].tool.endsWith('__get_artifact')) {
        console.error('Use the base_version from get_artifact for publish_files.');
      } else {
        console.error('Replace <published URL> with the URL from publish_files and use the base_version from read_declaration to declare db.');
      }
      console.error(pageMetaNext('page'));
    }
    return 0;
  }
  if (command === 'link') {
    const { options, positional } = flags(rest, legacy ? ['--lang'] : ['--lang', '--if-version', '--new'], command, 1);
    const ifVersion = versionFlag(options['if-version']);
    if (ifVersion !== undefined && options.new) throw new Error('Use one of --if-version or --new.');
    const { file, value, langChanged } = linkBoard(cwd, positional[0], { lang: langFlag(options.lang) });
    const notice = legacy ? console.log : console.error;
    notice(`Linked ${value.url}: page version ${value.pageVersion}, language ${value.lang}. Commit ${shown(boardRoot(cwd), file)}.`);
    if (legacy && langChanged) notice('The language changed: run ff board page and write its meta payload so the page follows.');
    if (!legacy) {
      const data = { version: value.pageVersion, project: basename(boardRoot(cwd)), lang: value.lang };
      const op = ifVersion === undefined ? setOp('meta/page', data)
        : { op: 'merge', path: 'meta/page', data: { lang: value.lang }, ifVersion };
      if (ifVersion === undefined && !options.new) {
        notice(pageMetaNext('link <url>'));
        printJson(dbGet(value.url, 'meta/page'), false);
      } else printJson(dbWrite(value.url, [op]), false);
    }
    return 0;
  }
  if (command === 'sync') {
    const { options } = flags(rest, ['--session'], command, 0);
    if (legacy) console.log('Sync uses MCP tools. With ArtifactData, run the individual commands.');
    else await relayRound(cwd, options);
    return 0;
  }
  if (command === 'push') {
    const { options, positional } = flags(rest, legacy ? [] : ['--stdin', '--json'], command);
    const result = pushPayload(cwd, positional, { legacy, entries: pastedEntries(options) });
    await rememberRelaySession(cwd);
    if (legacy) printJson(result, true);
    else printCalls(result, false);
    return 0;
  }
  if (command === 'pull') {
    const { options } = flags(rest, ['--out'], command, 0);
    await rememberRelaySession(cwd);
    printJson(pullPayload(cwd, { ...options, legacy }), legacy);
    return 0;
  }
  if (command === 'replies-query') {
    const { options, positional } = flags(rest, ['--out'], command);
    if (!positional.length) throw new Error('usage: ff board replies-query <id...> [--out <dir>]');
    const result = repliesQuery(cwd, [...new Set(positional.map(checkId))], { ...options, legacy });
    await rememberRelaySession(cwd);
    printJson(result, legacy);
    return 0;
  }
  if (command === 'messages') {
    const { options } = flags(rest, ['--session'], command, 0);
    printJson(await messagesQuery(cwd, { ...options, legacy }), legacy);
    return 0;
  }
  if (command === 'messages-read') {
    const { path, entries, session } = relayInput(rest, command, ['--session']);
    await readMessages(cwd, path, session, entries);
    return 0;
  }
  if (command === 'claim' || command === 'close') {
    if (!rest.length) throw new Error(`usage: ff board ${command} <id@version>...`);
    const result = statusPayload(cwd, rest, command === 'claim' ? 'claimed' : 'done', Date.now(), legacy);
    await rememberRelaySession(cwd);
    if (legacy) printJson(result, true);
    else printCalls(result, false);
    return 0;
  }
  if (command === 'progress') {
    const { options } = flags(rest, ['--plan', '--if-version'], command, 0);
    const ifVersion = versionFlag(options['if-version']);
    const result = await progressPayload(cwd, { plan: options.plan, ifVersion, legacy });
    await rememberRelaySession(cwd);
    printJson(result, legacy);
    if (!ifVersion) console.error(legacy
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
