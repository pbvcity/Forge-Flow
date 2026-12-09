import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { atomicWrite, jsonFile } from './fsx.mjs';
import { localDate } from './followups.mjs';
import { planPath, planningFile, tempDir } from './paths.mjs';
import {
  boardDir, boardLang, boardRoot, cardBytes, cardLimits, cardPreview, chars, clip, flags, listIds, listReplies,
  looksLikeQuestion, makeCard, move, normalizeItem, oneLine, prepare, queueCards, rootConfig, shown, unchangedAnswer, withdrawCard,
} from './board.mjs';

// Cards made from DECISIONS.md and the plan, and answers written back to the exact lines they came from.

const itemLine = /^(\s*[-*+]\s+)\[([ xX])\]\s+(.*?)\s*$/;
const fenceLine = /^ {0,3}(`{3,}|~{3,})(.*)$/;

const words = {
  en: {
    decisionsTitle: group => `To confirm: ${group}`,
    decisionsBody: file => `Business details the agent chose and is using as provisional values, from ${file}. Answer yes to confirm one; answer no and add a note to change it.`,
    needsTitle: name => `Needs you: ${name}`,
    needsBody: (file, blocking) => `Steps only you can take, from "Needs a person" in ${file}. Done? Answer yes for each one that is done, no for one that is not yet.${blocking ? ' Some of them hold up tasks.' : ''}`,
    choiceTitle: choice => `Choose: ${choice}`,
    choiceBody: (file, preselected) => `A direction choice from ${file}. ${preselected ? 'The recommended option is preselected; pick another to change course.' : 'Pick one; the work it blocks waits for the answer.'}`,
    part: (n, total) => ` (${n}/${total})`,
    confirmed: (date, value) => ` (confirmed on the board ${date}: ${value})`,
    reply: text => `Board reply: ${text}`,
    question: text => `Board question: ${text}`,
    notYet: note => note ? `not yet (${note})` : 'not yet',
    withNote: (value, note) => `${value} (${note})`,
    rejected: note => note ? `rejected (${note})` : 'rejected',
  },
  zh: {
    decisionsTitle: group => `待确认：${group}`,
    decisionsBody: file => `智能体先定下、正在按临时值使用的业务细节，来自 ${file}。同意选「是」；要改就选「否」并写备注。`,
    needsTitle: name => `需要你动手：${name}`,
    needsBody: (file, blocking) => `只有你本人能做的事，来自 ${file} 的「Needs a person」。做完了吗？做完的选「是」，还没做的选「否」。${blocking ? '其中有的卡着任务。' : ''}`,
    choiceTitle: choice => `请选择：${choice}`,
    choiceBody: (file, preselected) => `${file} 里的方向选择。${preselected ? '默认选中的是推荐项；选别的就改方向。' : '选一个；它卡住的工作等你回答。'}`,
    part: (n, total) => `（${n}/${total}）`,
    confirmed: (date, value) => `（看板确认 ${date}：${value}）`,
    reply: text => `看板回复：${text}`,
    question: text => `看板提问：${text}`,
    notYet: note => note ? `还没做（${note}）` : '还没做',
    withNote: (value, note) => `${value}（${note}）`,
    rejected: note => note ? `打回（${note}）` : '打回',
  },
};

// Every checkbox item with its nearest level-2 heading and nearest heading of any level; fenced examples skipped.
export function checkboxItems(text, skip, skipped = new Set()) {
  const items = [];
  let fence = null, group = '', section = '', settled = 0;
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    const marker = line.match(fenceLine);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = null;
      continue;
    }
    if (marker) { fence = marker[1]; continue; }
    const heading = line.match(/^ {0,3}(#{1,6})\s+(.*)$/);
    if (heading) {
      const level = heading[1].length;
      section = heading[2].replace(/\s+#+\s*$/, '').trim();
      if (level <= 2) group = level === 2 ? section : '';
      if (settled && level <= settled) settled = 0;
      if (skip?.(section.toLowerCase())) {
        settled ||= level;
        skipped.add(section);
      }
      continue;
    }
    const match = line.match(itemLine);
    if (!settled && match && match[3]) items.push({ line: index, open: match[2] === ' ', source: match[3], group, section });
  }
  return items;
}
export const planItems = (text, name) => checkboxItems(text).filter(item => item.section.toLowerCase() === name);

// Sources already on a card that is queued or on the board and not yet handled; a withdrawal frees its items.
function activeCards(root) {
  const done = new Set(listIds(root, 'done')), latest = new Map();
  for (const box of ['sent', 'outbox']) for (const id of listIds(root, box)) {
    const card = jsonFile(join(boardDir(root, box), `${id}.json`));
    if (card) latest.set(id, { ...card, id });
  }
  return [...latest.values()].filter(card => !done.has(card.id) && !['withdrawn', 'done'].includes(card.status));
}

const hashLine = text => createHash('sha256').update(text).digest('hex').slice(0, 12);
const anchorKey = ({ group, hash }) => JSON.stringify([group, hash]);
const sourceText = item => item.text ?? item.source;
const repoRef = /^(decisions|plan):(.+?)(?:#(needs|choices))?$/;
const itemsOnFile = (cards, file) => cards.flatMap(card => card.ref?.match(repoRef)?.[2] === file ? card.items ?? [] : []);
const sourceRows = (text, skip, skipped) => checkboxItems(text, skip, skipped).map(row => ({ ...row, hash: hashLine(row.source) }));

// Keep the old source-only cards in deduplication until their replies are handled or they are withdrawn.
function freshItems(items, activeItems) {
  const active = new Set(), legacy = new Set();
  for (const item of activeItems) {
    if (item.anchor) active.add(anchorKey(item.anchor));
    else if (sourceText(item)) legacy.add(sourceText(item));
  }
  const seen = new Set();
  const fresh = items.filter(item => {
    const key = anchorKey(item.anchor);
    return !active.has(key) && !legacy.has(item.text) && !seen.has(key) && seen.add(key);
  });
  return { fresh, skipped: items.length - fresh.length };
}

const chunks = (list, size) => Array.from({ length: Math.ceil(list.length / size) }, (_, index) => list.slice(index * size, (index + 1) * size));
const readText = file => { try { return readFileSync(file, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } };

function splitGroup(items, fields, w) {
  const parts = chunks(items, cardLimits.items);
  return parts.map((part, index) => ({
    ...fields, items: part, title: parts.length > 1 ? `${fields.title}${w.part(index + 1, parts.length)}` : fields.title,
  }));
}

const FIELDS = 'Options|Recommended|Work at stake|Blocks|Why|Steps|Where';
// "Options: a; b. Recommended: a. Blocks: T2." — a field runs to the next named field or the end of the line.
function field(text, name) {
  return text.match(new RegExp(`\\b${name}:\\s*(.*?)\\s*(?=\\.?\\s+(?:${FIELDS}):|\\.?\\s*$)`, 'i'))?.[1] ?? '';
}
const blocksTasks = text => {
  const blocks = text.match(/\bBlocks:(.*)$/i)?.[1];
  return Boolean(blocks) && (/^\s*all\b/i.test(blocks) || /\bT\d\w*/i.test(blocks));
};
export function parseChoice(text) {
  const listed = field(text, 'Options');
  const options = [...new Set(listed.split(listed.includes(';') ? ';' : ',').map(option => option.trim().replace(/[.。]$/, '')).filter(Boolean))];
  const recommended = field(text, 'Recommended').replace(/[.。]$/, '').trim();
  const lower = recommended.toLowerCase();
  // The recommendation is often written a little differently from the option it names.
  const provisional = !recommended ? null : options.find(option => option === recommended)
    ?? options.find(option => option.toLowerCase() === lower)
    ?? options.find(option => option.toLowerCase().startsWith(lower) || lower.startsWith(option.toLowerCase())) ?? null;
  const title = text.split(new RegExp(`\\s*\\b(?:${FIELDS}):`, 'i'))[0].trim().replace(/[.。:：]$/, '');
  return { title, options, recommended: recommended || null, provisional };
}

const needsPerson = item => item.section.toLowerCase() === 'needs a person';
const directionChoice = item => item.section.toLowerCase() === 'direction choices';
const settledHeadings = ['decided', 'done', 'resolved', 'settled', '已定', '已决定', '已确定', '已勾选', '已完成', '已落实'];
const headingSuffixes = [/\s+\d{4}-\d{2}(?:-\d{2})?$/, /(?:\([^()]*\)|（[^（）]*）)$/, /[:：]$/];
function skippedHeading(kind, config) {
  if (kind !== 'decisions') return undefined;
  const { skipDefaults, skipSections } = config.board;
  const names = new Set(skipSections.filter(name => typeof name === 'string').map(name => name.trim().toLowerCase()).filter(Boolean));
  if (skipDefaults !== false) for (const name of settledHeadings) names.add(name);
  return heading => {
    const suffixes = [...headingSuffixes];
    while (suffixes.length) {
      const index = suffixes.findIndex(suffix => suffix.test(heading));
      if (index === -1) break;
      const [suffix] = suffixes.splice(index, 1);
      heading = heading.replace(suffix, '').trimEnd();
    }
    return names.has(heading);
  };
}

function buildDraft(cwd, root, kind, { plan, session }, notes) {
  const config = rootConfig(root);
  const path = kind === 'decisions' ? planningFile(root, config, 'DECISIONS.md') : plan ? resolve(cwd, plan) : planPath(root, config);
  const text = readText(path), file = shown(root, path);
  if (text === null) {
    if (kind === 'plan') throw new Error(`No plan at ${path}.`);
    console.log(`No ${file}; nothing to draft.`);
    return null;
  }
  const skippedSections = new Set(), rows = sourceRows(text, skippedHeading(kind, config), skippedSections);
  const items = rows.filter(item => item.open && (kind === 'decisions' || needsPerson(item) || directionChoice(item)))
    .map(({ line, group, hash, source, section }) => {
      const item = { anchor: { group, hash, line: line + 1 }, text: source, section, triage: '', question: '',
        provisional: kind === 'decisions' ? 'yes' : null, options: [], kind: 'yesno' };
      if (kind === 'plan' && directionChoice(item)) {
        const { options, provisional, recommended } = parseChoice(source);
        Object.assign(item, { options, provisional, kind: options.length ? 'choice' : 'text' });
        if (!options.length) notes.push(`No "Options:" on a direction choice; it asks for a written answer: ${clip(source, cardLimits.question)}`);
        else if (recommended && !provisional) notes.push(`"Recommended: ${recommended}" names none of the options; nothing is preselected: ${clip(source, cardLimits.question)}`);
      }
      return item;
    });
  const goal = kind === 'plan' ? text.split(/\r?\n/).find(line => /^#\s/.test(line))?.replace(/^#\s+/, '').trim() || file : undefined;
  return { kind, file, goal, session, skippedSections: [...skippedSections], items };
}

function readDraft(cwd, path, kind) {
  const draft = JSON.parse(readFileSync(resolve(cwd, path), 'utf8'));
  if (!['decisions', 'plan'].includes(draft?.kind) || (kind && kind !== draft.kind) ||
    typeof draft.file !== 'string' || !draft.file || !Array.isArray(draft.items)) {
    throw new Error(`${path}: expected a ${kind ?? 'board'} draft generated by ff board.`);
  }
  return draft;
}

function reviewedItems(draft, notes, counts) {
  const items = [];
  for (const [index, item] of draft.items.entries()) {
    const triage = item?.triage == null || item.triage === '' ? 'unset' : item.triage;
    if (Object.hasOwn(counts, triage)) { counts[triage]++; continue; }
    const where = `Draft item ${index + 1} (line ${item?.anchor?.line ?? '?'})`;
    try {
      if (triage !== 'ask') throw new Error(`invalid triage ${JSON.stringify(triage)}`);
      const { anchor, text, section } = item;
      if (typeof text !== 'string' || typeof section !== 'string' || typeof anchor?.group !== 'string' ||
        typeof anchor.hash !== 'string' || !anchor.hash || !Number.isInteger(anchor.line) || anchor.line < 1) throw new Error('missing or invalid source anchor');
      if (item.question != null && typeof item.question !== 'string') throw new Error('question must be text');
      const { id, ...normalized } = normalizeItem(item);
      items.push({ ...normalized, section });
    } catch (error) { notes.push(`Skipped ${where}: ${error.message}.`); }
  }
  return items;
}

function reviewDraft(root, draft, notes, counts) {
  const items = reviewedItems(draft, notes, counts);
  const text = readText(resolve(root, draft.file));
  const skippedSections = new Set(), rows = sourceRows(text ?? '', skippedHeading(draft.kind, rootConfig(root)), skippedSections);
  const open = items.filter(item => {
    const { row, reason } = findLine(rows, item);
    if (!row) {
      const next = reason === 'no open line matches' ? '; regenerate the draft' : '';
      console.log(`Skipped draft line ${item.anchor.line}: ${reason}${next}.`);
    }
    return Boolean(row);
  });
  return { items: open, skippedSections: [...skippedSections] };
}

function draftCards(draft, items, w, session, direct) {
  const { file, kind } = draft, ref = `${kind}:${file}`;
  if (kind === 'decisions') {
    const groups = Map.groupBy(items, item => item.anchor.group);
    return [...groups].flatMap(([group, list]) => splitGroup(list, {
      zone: 'confirm', title: w.decisionsTitle(group || basename(file)), body: w.decisionsBody(file), session, ref,
    }, w));
  }
  const needs = items.filter(needsPerson), blocking = needs.some(item => blocksTasks(item.text));
  const cards = splitGroup(needs, {
    zone: blocking ? 'blocking' : 'confirm', title: w.needsTitle(draft.goal || file), body: w.needsBody(file, blocking), session, ref: `${ref}#needs`,
  }, w);
  for (const item of items.filter(directionChoice)) {
    const title = direct ? parseChoice(item.text).title || item.text : item.question;
    cards.push({
      zone: 'blocking', title: w.choiceTitle(title), body: w.choiceBody(file, Boolean(item.provisional)),
      session, ref: `${ref}#choices`, items: [item],
    });
  }
  return cards;
}

function printStats(label, items, sections, bytes, byteLabel) {
  console.log(`Items ${label}: ${items.length}`);
  for (const [group, list] of Map.groupBy(items, item => item.anchor.group)) console.log(`  ${group || '(before any section)'}: ${list.length}`);
  console.log(`Longest item: ${items.reduce((max, item) => Math.max(max, chars(item.question || item.text).length), 0)} characters`);
  console.log(`Sections skipped: ${sections?.join(', ') || 'none'}`);
  console.log(`${byteLabel}: ${bytes} bytes`);
}

async function generate(cwd, command, options) {
  const root = boardRoot(cwd), w = words[boardLang(cwd)], notes = [];
  const { apply, direct, session } = options;
  const kind = command.slice('from-'.length), counts = { later: 0, done: 0, skip: 0, unset: 0 };
  const draft = apply ? readDraft(cwd, apply, kind) : buildDraft(cwd, root, kind, options, notes);
  if (!draft) return 0;
  const active = itemsOnFile(activeCards(root), draft.file);
  const { items: eligible, skippedSections } = apply ? reviewDraft(root, draft, notes, counts) : draft;
  const { fresh, skipped } = freshItems(eligible, active);
  const items = apply ? fresh : fresh.map(item => ({ ...item, question: item.text }));
  const fields = draftCards(draft, items, w, session ?? draft.session, !apply);
  for (const note of notes) console.log(note);
  if (skipped) console.log(`Skipped ${skipped} ${skipped === 1 ? 'item' : 'items'} already on an open card or listed twice.`);
  if (!direct && !apply) {
    const path = join(tempDir(root, rootConfig(root)), 'scratch', 'board', 'drafts', `${kind}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
    atomicWrite(path, `${JSON.stringify({ ...draft, items: fresh }, null, 2)}\n`);
    console.log(`Draft: ${shown(cwd, path)}`);
    const estimate = fields.reduce((sum, card) => sum + cardBytes(makeCard(cwd, card, { root })), 0);
    printStats('found', fresh, draft.skippedSections, estimate, 'Estimated board JSON');
    console.log(`Fill in triage and questions, then run ff board preview <draft> and ff board ${command} --apply <draft>.`);
    return 0;
  }
  if (apply) {
    const malformed = notes.length ? `, malformed ${notes.length}` : '';
    console.log(`Dropped by triage: ${Object.entries(counts).map(([triage, count]) => `${triage} ${count}`).join(', ')}${malformed}.`);
  }
  const limits = [];
  const cards = await queueCards(cwd, fields, { allowLong: options['allow-long'], notes: limits });
  for (const note of limits) console.error(note);
  for (const card of cards) console.log(`Posted ${card.id} [${card.zone}] ${card.title} (${card.items.length} ${card.items.length === 1 ? 'item' : 'items'})`);
  printStats('queued', cards.flatMap(card => card.items), skippedSections, cards.reduce((sum, card) => sum + cardBytes(card), 0), 'Queued board JSON');
  console.log(cards.length ? 'Next: ff board sync.' : `Nothing new to post from ${draft.file}.`);
  return 0;
}

// Agreement: an acknowledgement, the provisional value, or any pick on a choice that had none.
const agrees = (item, value) => item.kind === 'ack' ? value === 'ok'
  : item.provisional != null ? value === item.provisional
  : item.kind === 'choice' ? true : item.kind === 'yesno' ? value === 'yes' : false;

// A file as lines that keep their own endings, so every line left alone is written back byte for byte.
function loadDoc(path) {
  const text = readFileSync(path, 'utf8');
  const lines = text.split(/(?<=\n)/).map(part => { const eol = part.match(/\r?\n$/)?.[0] ?? ''; return { body: part.slice(0, part.length - eol.length), eol }; });
  const items = sourceRows(text).map(item => ({ ...item, row: lines[item.line] }));
  return { path, lines, items, eol: text.includes('\r\n') ? '\r\n' : '\n', changed: false };
}

function findLine(rows, item) {
  const { anchor } = item;
  const matches = anchor
    ? rows.filter(row => row.group === anchor.group && row.hash === anchor.hash)
    : rows.filter(row => row.source === sourceText(item));
  const open = matches.filter(row => row.open);
  if (open.length === 1) return { row: open[0] };
  if (open.length > 1) return { reason: `matches ${open.length} open lines` };
  return { reason: 'no open line matches' };
}

function insertBelow(doc, index, text) {
  const line = doc.lines[index], indent = `${line.body.match(/^\s*/)[0]}  `;
  // The last line may have no ending; it gets one, and the new last line keeps the file's missing final newline.
  const eol = line.eol;
  if (!line.eol) line.eol = doc.eol;
  doc.lines.splice(index + 1, 0, { body: `${indent}${text}`, eol });
}

function applyCard(doc, { id, card, reply }, w, date, needs = false) {
  const result = { ticked: [], replied: [], notFound: [], unanswered: [] };
  for (const item of card.items ?? []) {
    if (unchangedAnswer(reply, item.id)) continue;
    const source = sourceText(item);
    const hasSource = item.anchor || source;
    const answer = reply.answers?.[item.id];
    const itemQuestion = answer?.ask === true || looksLikeQuestion(answer?.note);
    const question = itemQuestion || reply.ask === true;
    if (hasSource && reply.verdict !== 'reject' && !answer && !question) { result.unanswered.push({ id, source }); continue; }
    const { row, reason } = hasSource ? findLine(doc.items, item) : { reason: 'the item has no source line' };
    if (!row) {
      result.notFound.push({ id, source: source ?? item.question, reason, answer, verdict: reply.verdict, note: reply.note });
      continue;
    }
    let tick = null, note = null;
    if (question) note = oneLine(itemQuestion ? answer.note : reply.note);
    else if (reply.verdict === 'reject') note = w.rejected(oneLine(answer?.note || reply.note || ''));
    else if (agrees(item, answer.value)) { tick = oneLine(answer.value); note = answer.note ? oneLine(answer.note) : null; }
    else if (needs && answer.value === 'no') note = w.notYet(oneLine(answer.note || ''));
    else note = answer.note ? w.withNote(oneLine(answer.value), oneLine(answer.note)) : oneLine(answer.value);
    const line = row.row, index = doc.lines.indexOf(line);
    if (tick !== null) {
      line.body = line.body.replace(/^(\s*[-*+]\s+)\[ \]/, '$1[x]').replace(/\s+$/, '') + w.confirmed(date, tick);
      row.open = false;
      result.ticked.push(row.source);
    }
    if (note !== null) { insertBelow(doc, index, question ? w.question(note) : w.reply(note)); result.replied.push({ source: row.source, text: note }); }
    doc.changed = true;
  }
  return result;
}

export async function applyReplies(cwd, ids = [], { now = Date.now() } = {}) {
  const root = boardRoot(cwd), w = words[boardLang(cwd)];
  const wanted = ids.length ? new Set(ids) : null;
  const entries = listReplies(cwd).filter(entry => !wanted || wanted.has(entry.id));
  const absent = ids.filter(id => !entries.some(entry => entry.id === id));
  const docs = new Map(), files = new Map(), left = [], handled = [];
  for (const entry of entries) {
    const ref = String(entry.card.ref ?? '').match(repoRef);
    if (!ref) { left.push({ id: entry.id, title: entry.card.title, reason: 'not made from a repository file' }); continue; }
    if (entry.withdrawn) { left.push({ id: entry.id, title: entry.card.title, reason: 'withdrawn after the answer' }); continue; }
    const path = resolve(root, ref[2]), inside = relative(root, path);
    if (!inside || inside.startsWith('..') || isAbsolute(inside)) { left.push({ id: entry.id, title: entry.card.title, reason: `${ref[2]} is outside the project` }); continue; }
    let doc = docs.get(path);
    if (!doc) {
      try { doc = loadDoc(path); } catch (error) { left.push({ id: entry.id, title: entry.card.title, reason: `cannot read ${ref[2]}: ${error.code ?? error.message}` }); continue; }
      docs.set(path, doc);
    }
    const date = localDate(Date.parse(entry.reply.answeredAt ?? '') || now);
    const result = applyCard(doc, entry, w, date, ref[3] === 'needs');
    const summary = files.get(path) ?? { file: shown(root, path), ticked: [], replied: [], notFound: [], unanswered: [] };
    for (const key of Object.keys(result)) summary[key].push(...result[key]);
    files.set(path, summary);
    handled.push(entry.id);
  }
  for (const doc of docs.values()) {
    if (!doc.changed) continue;
    let mode;
    try { mode = statSync(doc.path).mode & 0o777; } catch {}
    atomicWrite(doc.path, doc.lines.map(line => line.body + line.eol).join(''), mode);
  }
  if (handled.length) {
    const queue = await prepare(cwd);
    for (const id of handled) move(queue, 'inbox', 'done', id);
  }
  return { files: [...files.values()], handled, left, absent };
}

export async function boardSync(command, args, cwd = process.cwd()) {
  if (command === 'apply') {
    const { positional } = flags(args, [], command);
    for (const id of positional) if (!/^c-\d{8}T\d{6}Z-[0-9a-f]{4}$/.test(id)) throw new Error(`Not a card id: ${id}`);
    const { files, handled, left, absent } = await applyReplies(cwd, positional);
    for (const file of files) {
      console.log(`${file.file}: ${file.ticked.length} ticked, ${file.replied.length} reply ${file.replied.length === 1 ? 'line' : 'lines'} added, ${file.notFound.length} not found`);
      for (const source of file.ticked) console.log(`  [x] ${clip(source, 100)}`);
      for (const { source, text } of file.replied) console.log(`  + ${clip(source, 100)} -> ${text}`);
      for (const { id, source, reason, answer, verdict, note } of file.notFound) {
        console.log(`  ? ${id}: ${reason}: ${source}`);
        console.log(`    Answer: ${verdict}${answer ? ` — ${answer.value}` : ''}`);
        if (answer?.note) console.log(`    Item note: ${answer.note}`);
        if (note) console.log(`    Card note: ${note}`);
      }
      for (const { id, source } of file.unanswered) console.log(`  - ${id}: no answer: ${clip(source, 100)}`);
    }
    if (handled.length) console.log(`Moved ${handled.length} to done/.`);
    else if (!left.length && !absent.length) console.log('No repository replies to apply.');
    for (const { id, title, reason } of left) console.log(`Left in the inbox: ${id} ${oneLine(title)} (${reason})`);
    if (absent.length) console.error(`Not in inbox/: ${absent.join(', ')}`);
    return absent.length ? 1 : 0;
  }
  if (command === 'withdraw') {
    const { options: { source } } = flags(args, ['--source'], command, 0);
    if (!['decisions', 'plan'].includes(source)) throw new Error('--source must be decisions or plan.');
    const root = boardRoot(cwd);
    const cards = activeCards(root).filter(card => card.ref?.match(repoRef)?.[1] === source &&
      card.items?.some(item => item.anchor || item.source));
    let queued = 0;
    for (const card of cards) {
      if (existsSync(join(boardDir(root, 'inbox'), `${card.id}.json`))) {
        console.log(`Skipped ${card.id} (${card.title}): answer in the inbox. Run ff board apply first.`);
        continue;
      }
      await withdrawCard(cwd, card.id);
      console.log(`Queued withdrawal for ${card.id} (${card.title}).`);
      queued++;
    }
    if (queued) console.log('Next: ff board sync.');
    return 0;
  }
  if (command === 'preview') {
    const draft = readDraft(cwd, args[0]), root = boardRoot(cwd), notes = [];
    const active = itemsOnFile(activeCards(root), draft.file);
    const { items } = reviewDraft(root, draft, notes, { later: 0, done: 0, skip: 0, unset: 0 });
    const { fresh } = freshItems(items, active);
    const cards = draftCards(draft, fresh, words[boardLang(cwd)], draft.session, false);
    for (const note of notes) console.log(note);
    console.log(cards.length ? cards.map(card => cardPreview(makeCard(cwd, card, { root }))).join('\n\n') : 'No new ask items with questions to preview.');
    return 0;
  }
  const { options } = flags(args, [
    '--session', '--apply', '--direct', '--allow-long', ...(command === 'from-plan' ? ['--plan'] : []),
  ], command, 0);
  if (options.direct && options.apply) throw new Error('Use one of --direct or --apply.');
  return generate(cwd, command, options);
}
