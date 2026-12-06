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
const MAX_TITLE = 120, MAX_BODY = 4000, MAX_TEXT = 4000;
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
    return clip(customTitle ?? autoTitle, 60) || null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch {} }
  }
}

export function sessionName(cwd = process.cwd(), explicit, options = {}) {
  const preferred = [explicit, process.env.FF_BOARD_SESSION].map(name => String(name ?? '').trim()).find(Boolean);
  const sessionId = Object.hasOwn(options, 'sessionId') ? options.sessionId : process.env.CLAUDE_CODE_SESSION_ID;
  const name = preferred || transcriptTitle(options.home ?? homedir(), sessionId) || gitLine(cwd, ['branch', '--show-current']) || 'default';
  return name === 'user' || name === 'all' ? `${name}-session` : name;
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

function normalizeItems(items) {
  if (items == null) return [];
  if (!Array.isArray(items)) throw new Error('items must be a list');
  const seen = new Set();
  return items.map((item, index) => {
    const id = String(item?.id ?? `i${index + 1}`).trim();
    const where = `item ${id}`;
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(id)) throw new Error(`${where}: id must be letters, digits, "-" or "_"`);
    if (seen.has(id)) throw new Error(`${where}: duplicate item id`);
    seen.add(id);
    if (!itemKinds.includes(item?.kind)) throw new Error(`${where}: kind must be one of ${itemKinds.join(', ')}, not "${item?.kind ?? ''}"`);
    const question = String(item.question ?? '').trim();
    if (!question) throw new Error(`${where}: question is empty`);
    if (item.options != null && !Array.isArray(item.options)) throw new Error(`${where}: options must be a list`);
    const options = [...new Set((item.options ?? []).map(option => String(option).trim()).filter(Boolean))];
    if (item.kind === 'choice' && !options.length) throw new Error(`${where}: a choice item needs options, as "choice|<question>|<a;b>"`);
    // Options on another kind would show the user one set of answers and accept another; its own fixed values are harmless.
    if (item.kind !== 'choice' && options.length && options.join('\n') !== (fixedValues[item.kind] ?? []).join('\n')) throw new Error(`${where}: only choice items take options; ${item.kind} answers are ${item.kind === 'text' ? 'free text' : fixedValues[item.kind].join(' or ')}`);
    const provisional = item.provisional == null || item.provisional === '' ? null : String(item.provisional);
    // A card made from a repository file names the exact line each item came from, so apply can find it again.
    const source = item.source == null || item.source === '' ? null : String(item.source);
    return { id, kind: item.kind, question, options: item.kind === 'choice' ? options : [], provisional, ...(source === null ? {} : { source }) };
  });
}

// Fills defaults, checks what the page and reply validation rely on, and writes one outbox file per card.
export async function postCard(cwd, fields = {}, { now = Date.now(), notes = [] } = {}) {
  const zone = fields.zone;
  if (!zones.includes(zone)) throw new Error(`zone must be one of ${zones.join(', ')}, not "${zone ?? ''}"`);
  const title = String(fields.title ?? '').replace(/\s+/g, ' ').trim();
  if (!title) throw new Error('title is empty');
  const body = String(fields.body ?? '');
  if (chars(title).length > MAX_TITLE) notes.push(`Title cut to ${MAX_TITLE} characters.`);
  if (chars(body).length > MAX_BODY) notes.push(`Body cut to ${MAX_BODY} characters.`);
  const urgency = fields.urgency ?? defaultUrgency[zone];
  if (!urgencies.includes(urgency)) throw new Error(`urgency must be one of ${urgencies.join(', ')}, not "${urgency}"`);
  let due = null;
  if (fields.due != null && fields.due !== '') {
    due = iso(fields.due);
    if (!due) throw new Error(`due is not a date: ${fields.due}`);
  }
  const items = normalizeItems(fields.items);
  const from = sessionName(cwd, fields.session ?? fields.from);
  const to = (Array.isArray(fields.to) ? fields.to : String(fields.to ?? '').split(',')).map(name => String(name).trim()).filter(Boolean);
  if (!to.length) to.push(zone === 'broadcast' ? 'all' : from);
  const root = await prepare(cwd);
  const stamp = new Date(now).toISOString();
  const card = {
    id: newCardId(root, now), zone, title: clip(title, MAX_TITLE), body: clip(body, MAX_BODY), from, to: [...new Set(to)],
    sessions: [...new Set([from, ...to])], machine: hostname(), project: basename(root), urgency, due,
    ref: fields.ref == null || fields.ref === '' ? null : String(fields.ref), items, status: 'open', createdAt: stamp, changedAt: stamp,
  };
  writeEntry(root, 'outbox', card.id, card);
  return card;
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

const replyTime = reply => Date.parse(reply.changedAt ?? reply.answeredAt ?? '') || 0;

export async function receiveReplies(cwd, path, now = Date.now()) {
  const entries = readEntries(resolve(cwd, path), 'replies');
  const root = await prepare(cwd);
  const received = [], dropped = [], skipped = [], latest = new Map();
  for (const { source, entry, error } of entries) {
    if (error) { dropped.push({ id: null, source, reason: error }); continue; }
    const unwrapped = unwrap(entry, 'cardId', 'reply');
    if (unwrapped.error) { dropped.push({ id: unwrapped.id ?? null, source, reason: unwrapped.error }); continue; }
    const result = checkReply(root, unwrapped.data);
    if (result.error) { dropped.push({ id: unwrapped.data.cardId ?? null, source, reason: result.error }); continue; }
    const previous = latest.get(result.reply.cardId);
    if (!previous || replyTime(result.reply) >= replyTime(previous.reply)) latest.set(result.reply.cardId, result);
  }
  // Keep the newest reply per card; one already in the inbox or handled is not taken again.
  for (const [id, { card, reply, notes }] of latest) {
    const held = jsonFile(join(boardDir(root, 'inbox'), `${id}.json`)) ?? jsonFile(join(boardDir(root, 'done'), `${id}.json`));
    if (held?.reply && replyTime(held.reply) >= replyTime(reply)) { skipped.push({ id, title: card.title }); continue; }
    writeEntry(root, 'inbox', id, { card, reply, receivedAt: new Date(now).toISOString() });
    received.push({ id, title: card.title, notes });
  }
  return { received, dropped, skipped };
}

export function listReplies(cwd = process.cwd(), { session, since } = {}) {
  const root = boardRoot(cwd), dir = boardDir(root, 'inbox');
  const after = since == null ? null : Date.parse(since);
  return listIds(root, 'inbox')
    .map(id => ({ id, file: join(dir, `${id}.json`), ...jsonFile(join(dir, `${id}.json`)) }))
    .filter(entry => entry.card && entry.reply)
    // A withdrawal made after the reply arrived still shows: the outbox or sent copy is newer than the inbox one.
    .map(entry => ({ ...entry, withdrawn: entry.card.status === 'withdrawn' || ['outbox', 'sent'].some(box => jsonFile(join(boardDir(root, box), `${entry.id}.json`))?.status === 'withdrawn') }))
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

// Relay payloads. Each command prints arguments the agent passes unchanged to the ArtifactData tool,
// so no relay step depends on the agent composing a write by hand.
const pluginRoot = fileURLToPath(new URL('../../', import.meta.url));
export const pageTemplate = join(pluginRoot, 'skills', 'board', 'page.html');
export function templateVersion(text = readFileSync(pageTemplate, 'utf8')) {
  const version = Number(text.match(/<meta\s+name="ff-board-version"\s+content="(\d+)"/)?.[1]);
  if (!Number.isInteger(version) || version < 1) throw new Error(`No ff-board-version meta tag in ${pageTemplate}.`);
  return version;
}
const MAX_WRITES = 50;
// The board link rides along once the project has one; before that the agent adds it.
const withUrl = (cwd, fields) => { const info = boardInfo(cwd); return info ? { url: info.url, ...fields } : fields; };
const pullDir = root => join(tempDir(root, rootConfig(root)), 'scratch', 'board', 'pull');
const escapeHtml = text => String(text).replace(/[&<>"]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[char]);
export const shown = (root, file) => { const path = relative(root, file); return path && !path.startsWith('..') && !isAbsolute(path) ? path.replaceAll('\\', '/') : file; };

export function pagePayload(cwd, { out, project, lang, ifVersion } = {}) {
  const root = boardRoot(cwd), info = boardInfo(cwd);
  const template = readFileSync(pageTemplate, 'utf8'), version = templateVersion(template);
  const name = String(project ?? '').trim() || basename(root);
  const file = out ? resolve(cwd, out) : join(tempDir(root, rootConfig(root)), 'scratch', 'board', 'page.html');
  atomicWrite(file, template.replaceAll('__FF_PROJECT__', escapeHtml(name)), 0o644);
  const language = lang ?? info?.lang ?? 'en';
  const description = language === 'zh' ? `${name} 的 Forge Flow 看板：卡住工作的问题、待确认的临时值、通知和会话消息。`
    : `Forge Flow board for ${name}: what blocks the work, values to confirm, notices, and session messages.`;
  // A linked board is refreshed in place: same link, capabilities kept, and the Artifact tool wants it read first.
  const publish = info ? { file_path: file, url: info.url, description } : { file_path: file, icon: 'board', description, capabilities: { db: {} } };
  const meta = withUrl(cwd, { action: 'set', collection: 'meta', doc_id: 'page', data: { version, project: name, lang: language }, ...(ifVersion ? { if_version: ifVersion } : {}) });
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

// New cards go up in one batch. A card pushed before (a withdrawal) already exists on the board, and the tool
// refuses an unpinned write to it, so it waits for its version: ff board push <id@version>.
export function pushPayload(cwd, args = []) {
  const versions = versionMap(args), root = boardRoot(cwd), cards = pendingCards(cwd), sent = new Set(listIds(root, 'sent'));
  for (const id of versions.keys()) if (!cards.some(card => card.id === id)) throw new Error(`${id} is not in the outbox.`);
  const changedAt = new Date().toISOString();
  const writes = [], needVersion = [];
  let more = 0;
  for (const { file, ...card } of cards) {
    const version = versions.get(card.id);
    if (version === undefined && sent.has(card.id)) { needVersion.push(card.id); continue; }
    if (writes.length === MAX_WRITES) { more++; continue; }
    try { atomicWrite(file, `${JSON.stringify({ ...card, changedAt }, null, 2)}\n`); }
    catch (error) { console.error(`- ${card.id}: cannot refresh changedAt: ${error.message}`); continue; }
    const write = { op: 'set', collection: 'cards', doc_id: card.id, file_path: file };
    if (version !== undefined) write.if_version = version;
    writes.push(write);
  }
  const result = { payload: writes.length ? withUrl(cwd, { action: 'batch', writes }) : null, ids: writes.map(write => write.doc_id), needVersion };
  if (needVersion.length) result.versionQuery = withUrl(cwd, { action: 'query', collection: 'cards', query: { where: [['id', 'in', needVersion]] } });
  if (more) result.more = `${more} more cards wait. After this batch, run ff board sent with these ids, then ff board push again.`;
  return result;
}

export function pullPayload(cwd, { out } = {}) {
  const dir = out ? resolve(cwd, out) : null;
  return {
    cards: withUrl(cwd, { action: 'query', collection: 'cards', query: { where: [['machine', '==', hostname()], ['status', '==', 'answered']], limit: MAX_WRITES } }),
    replies: `Claim the cards that came back: ff board claim <id@version>... and pass its payload on. If the batch names a card whose version moved, another session has it: run claim again without that card. Then run ff board replies-query <claimed ids...>${dir ? ` --out "${dir}"` : ''}, pass its payload on, and run ff board receive with its receive path.`,
  };
}

export function repliesQuery(cwd, ids, { out } = {}) {
  const dir = out ? resolve(cwd, out) : pullDir(boardRoot(cwd));
  return {
    payload: withUrl(cwd, { action: 'query', collection: 'replies', query: { where: [['cardId', 'in', ids]], limit: Math.min(1000, Math.max(ids.length, 1)) }, out_dir: dir }),
    receive: join(dir, 'replies'),
  };
}

// Session names may contain path separators, and case alone can distinguish two sessions.
const messageKey = name => createHash('sha256').update(name).digest('hex').slice(0, 16);
const lastMessageCheck = (root, key) => jsonFile(join(boardDir(root, 'seen'), `${key}.json`));
const MESSAGE_OVERLAP = 10 * 60 * 1000;
const MESSAGE_PAGE_SIZE = 200;

async function messagesQuery(cwd, { session }) {
  const name = sessionName(cwd, session), root = await prepare(cwd), key = messageKey(name);
  const check = lastMessageCheck(root, key);
  const now = Date.now();
  const since = new Date(check?.changedAt ? Date.parse(check.changedAt) - MESSAGE_OVERLAP : now - 7 * 24 * 60 * 60 * 1000).toISOString();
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
  if (!check) writeEntry(root, 'seen', key, { firstCheckAt: new Date(now).toISOString(), changedAt: null, ids: {} });
  // Leave room for new cards after the rows already read inside the overlap.
  const limit = Math.min(1000, MESSAGE_PAGE_SIZE + Object.keys(check?.ids ?? {}).length);
  return {
    payload: withUrl(cwd, { action: 'query', collection: 'cards', query: { where: [['changedAt', '>', since]], orderBy: [['changedAt', 'asc']], limit }, out_dir: dir }),
    next: cards,
  };
}

async function readMessages(cwd, path, session) {
  const input = resolve(cwd, path);
  const metadata = jsonFile(join(input, 'session.json'));
  const saved = metadata ?? (basename(input) === 'cards' ? jsonFile(join(dirname(input), 'session.json')) : null);
  const name = sessionName(cwd, session ?? saved?.session), key = messageKey(name);
  const entries = readEntries(metadata ? join(input, 'cards') : input, 'messages');
  const root = entries.length || saved ? await prepare(cwd) : boardRoot(cwd);
  const lastCheck = lastMessageCheck(root, key);
  const firstCheckAt = lastCheck ? lastCheck.firstCheckAt : new Date().toISOString();
  const firstCheckTime = Date.parse(firstCheckAt);
  let changedAt = lastCheck?.changedAt ?? null;
  const previous = changedAt === null ? -Infinity : Date.parse(changedAt);
  const windowStart = previous - MESSAGE_OVERLAP;
  let latest = previous;
  const ids = new Map(Object.entries(lastCheck?.ids ?? {}));
  let newCards = 0;
  const messages = [];
  for (const { source, entry, error } of entries) {
    const { data: card, error: problem } = error ? { error } : unwrap(entry, 'id', 'card');
    const time = typeof card?.changedAt === 'string' ? Date.parse(card.changedAt) : NaN;
    if (problem || !Number.isFinite(time) || typeof card.id !== 'string' || !card.id) {
      console.error(`- ${source}: ${problem ?? (!Number.isFinite(time) ? 'invalid changedAt' : 'invalid id')}`);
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
  console.log(messages.length ? messages.sort((a, b) => a.time - b.time).map(message => message.line).join('\n') : 'No new messages.');
  if (newCards || latest > previous) {
    writeEntry(root, 'seen', key, { firstCheckAt, changedAt, ids: Object.fromEntries([...ids].filter(([, time]) => time > latest - MESSAGE_OVERLAP)) });
  }
  if (newCards >= MESSAGE_PAGE_SIZE) console.log('More messages may be waiting. Run ff board messages again.');
}

export function statusPayload(cwd, args, status, now = Date.now()) {
  const versions = versionMap(args);
  if (versions.size > MAX_WRITES) throw new Error(`At most ${MAX_WRITES} cards per batch; split the list.`);
  const changedAt = new Date(now).toISOString();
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

export async function progressPayload(cwd, { ifVersion, ...options } = {}) {
  return withUrl(cwd, { action: 'set', collection: 'meta', doc_id: 'progress', data: await progressData(cwd, options), ...(ifVersion ? { if_version: ifVersion } : {}) });
}

const usage = 'usage: ff board [post|withdraw|pending|sent|receive|replies|done|page|link|push|pull|replies-query|messages|messages-read|claim|close|progress|from-decisions|from-plan|apply|guide]';
const postFlags = { '--zone': 'zone', '--title': 'title', '--body': 'body', '--session': 'session', '--to': 'to', '--due': 'due', '--urgency': 'urgency', '--ref': 'ref', '--json': 'json' };

function parsePost(args) {
  const options = {}, items = [];
  for (let i = 0; i < args.length; i++) {
    const flag = args[i], value = args[i + 1];
    if (flag !== '--item' && !Object.hasOwn(postFlags, flag)) throw new Error(`Unknown board post option: ${flag}`);
    if (value === undefined || value.startsWith('--')) throw new Error(`${flag} needs a value`);
    i++;
    if (flag === '--item') items.push(parseItem(value));
    else options[postFlags[flag]] = value;
  }
  return { options, items };
}

function postFields(cwd, args) {
  const { options, items } = parsePost(args);
  let fields = {};
  if (options.json) {
    const path = resolve(cwd, options.json);
    try { fields = JSON.parse(readFileSync(path, 'utf8')); } catch (error) { throw new Error(`Cannot read card from ${path}: ${error.message}`); }
    if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw new Error(`${path} must hold one card object`);
    delete options.json;
  }
  fields = { ...fields, ...options };
  if (items.length) fields.items = items;
  return fields;
}

// Flags with one value each; `count` fixes how many positional arguments the command takes.
export function flags(args, allowed, name, count) {
  const options = {}, positional = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith('--')) { positional.push(arg); continue; }
    if (!allowed.includes(arg)) throw new Error(`Unknown board ${name} option: ${arg}`);
    const value = args[++i];
    if (value === undefined || value.startsWith('--')) throw new Error(`${arg} needs a value`);
    options[arg.slice(2)] = value;
  }
  if (count !== undefined && positional.length !== count) throw new Error(`usage: ff board ${name}${count ? ' <url>' : ''} ${allowed.map(flag => `[${flag} <value>]`).join(' ')}`.trim());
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
const printJson = value => console.log(JSON.stringify(value, null, 2));

const idsOrUsage = (args, name) => {
  if (!args.length) throw new Error(`usage: ff board ${name} <id...>`);
  return args.map(checkId);
};

export async function board(args = [], cwd = process.cwd()) {
  const [command, ...rest] = args;
  if (command === undefined) {
    const info = boardInfo(cwd), counts = boardCounts(cwd), file = boardFile(cwd);
    if (info) console.log(`Board: ${info.url} (page version ${info.pageVersion ?? 'unknown'})`);
    else if (existsSync(file)) console.log(`Cannot read the board address from ${file}. Fix it and try again.`);
    else console.log('No board yet.');
    // The relay collects only cards whose machine matches this name, so it must be the value postCard writes.
    console.log(`Machine: ${hostname()}`);
    console.log(`Session: ${sessionName(cwd)}`);
    console.log(`Unsent cards: ${counts.pending}`);
    console.log(`Replies to handle: ${counts.replies}`);
    return 0;
  }
  if (command === 'post') {
    const notes = [];
    const card = await postCard(cwd, postFields(cwd, rest), { notes });
    for (const note of notes) console.error(note);
    console.log(card.id);
    return 0;
  }
  if (command === 'withdraw') {
    if (rest.length !== 1) throw new Error('usage: ff board withdraw <id>');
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
    if (rest.length !== 1) throw new Error('usage: ff board receive <file or directory>');
    if (!rest[0].toLowerCase().endsWith('.json') && !existsSync(resolve(cwd, rest[0]))) console.log(`Nothing at ${resolve(cwd, rest[0])}; no replies to take in.`);
    const { received, dropped, skipped } = await receiveReplies(cwd, rest[0]);
    console.log(`Received ${received.length}, dropped ${dropped.length}${skipped.length ? `, already held ${skipped.length}` : ''}.`);
    for (const entry of received) console.log(`+ ${entry.id} ${oneLine(entry.title)}${entry.notes.length ? ` (${entry.notes.join('; ')})` : ''}`);
    for (const entry of dropped) console.log(`- ${entry.id ?? entry.source}: ${entry.reason}`);
    for (const entry of skipped) console.log(`= ${entry.id} ${oneLine(entry.title)}`);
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
    const { options } = flags(rest, ['--out', '--project', '--lang', '--if-version'], command, 0);
    const lang = langFlag(options.lang), ifVersion = versionFlag(options['if-version']);
    const result = pagePayload(cwd, { out: options.out, project: options.project, lang, ifVersion });
    printJson(result);
    if (result.read && !ifVersion) console.error('meta/page already exists on a linked board: get it (collection meta, doc page) and rerun with --if-version <version>, or the set is refused.');
    return 0;
  }
  if (command === 'link') {
    const { options, positional } = flags(rest, ['--lang'], command, 1);
    const { file, value, langChanged } = linkBoard(cwd, positional[0], { lang: langFlag(options.lang) });
    console.log(`Linked ${value.url}: page version ${value.pageVersion}, language ${value.lang}. Commit ${shown(boardRoot(cwd), file)}.`);
    if (langChanged) console.log('The language changed: run ff board page and write its meta payload so the page follows.');
    return 0;
  }
  if (command === 'push') {
    printJson(pushPayload(cwd, rest));
    return 0;
  }
  if (command === 'pull') {
    const { options } = flags(rest, ['--out'], command, 0);
    printJson(pullPayload(cwd, options));
    return 0;
  }
  if (command === 'replies-query') {
    const { options, positional } = flags(rest, ['--out'], command);
    if (!positional.length) throw new Error('usage: ff board replies-query <id...> [--out <dir>]');
    printJson(repliesQuery(cwd, [...new Set(positional.map(checkId))], options));
    return 0;
  }
  if (command === 'messages') {
    const { options } = flags(rest, ['--session'], command, 0);
    printJson(await messagesQuery(cwd, options));
    return 0;
  }
  if (command === 'messages-read') {
    const { options, positional } = flags(rest, ['--session'], command);
    if (positional.length !== 1) throw new Error('usage: ff board messages-read <file or directory> [--session <name>]');
    await readMessages(cwd, positional[0], options.session);
    return 0;
  }
  if (command === 'claim' || command === 'close') {
    if (!rest.length) throw new Error(`usage: ff board ${command} <id@version>...`);
    printJson(statusPayload(cwd, rest, command === 'claim' ? 'claimed' : 'done'));
    return 0;
  }
  if (command === 'progress') {
    const { options } = flags(rest, ['--plan', '--if-version'], command, 0);
    const ifVersion = versionFlag(options['if-version']);
    printJson(await progressPayload(cwd, { plan: options.plan, ifVersion }));
    if (!ifVersion) console.error('Once meta/progress exists, get it (collection meta, doc progress) and pass --if-version <version>, or the set is refused.');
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
