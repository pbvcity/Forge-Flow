import { readFileSync, statSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { atomicWrite, jsonFile } from './fsx.mjs';
import { localDate } from './followups.mjs';
import { planPath, planningFile } from './paths.mjs';
import {
  boardDir, boardLang, boardRoot, clip, flags, listIds, listReplies, move, oneLine, postCard, prepare, rootConfig, shown,
} from './board.mjs';

// Cards made from DECISIONS.md and the plan, and answers written back to the exact lines they came from.

const MAX_ITEMS = 20, MAX_CHOICE_TITLE = 100;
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
    notYet: note => note ? `还没做（${note}）` : '还没做',
    withNote: (value, note) => `${value}（${note}）`,
    rejected: note => note ? `打回（${note}）` : '打回',
  },
};

// Every checkbox item with its nearest level-2 heading and nearest heading of any level; fenced examples skipped.
export function checkboxItems(text) {
  const items = [];
  let fence = null, group = '', section = '';
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    const marker = line.match(fenceLine);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = null;
      continue;
    }
    if (marker) { fence = marker[1]; continue; }
    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      section = heading[2].trim();
      if (heading[1].length <= 2) group = heading[1].length === 2 ? section : '';
      continue;
    }
    const match = line.match(itemLine);
    if (match && match[3]) items.push({ line: index, open: match[2] === ' ', source: match[3], group, section });
  }
  return items;
}
export const planItems = (text, name) => checkboxItems(text).filter(item => item.section.toLowerCase() === name);

// Sources already on a card that is queued or on the board and not yet handled; a withdrawal frees its items.
function activeSources(root) {
  const done = new Set(listIds(root, 'done')), latest = new Map();
  for (const box of ['sent', 'outbox']) for (const id of listIds(root, box)) {
    const card = jsonFile(join(boardDir(root, box), `${id}.json`));
    if (card) latest.set(id, card);
  }
  const sources = new Set();
  for (const [id, card] of latest) if (!done.has(id) && card.status !== 'withdrawn') for (const item of card.items ?? []) if (item?.source) sources.add(item.source);
  return sources;
}

// Open items not on an active card, each source once: a repeated line could not be found again unambiguously.
function freshItems(items, active) {
  const seen = new Set();
  const fresh = items.filter(item => item.open && !active.has(item.source) && !seen.has(item.source) && seen.add(item.source));
  return { fresh, skipped: items.filter(item => item.open).length - fresh.length };
}

const chunks = (list, size) => Array.from({ length: Math.ceil(list.length / size) }, (_, index) => list.slice(index * size, (index + 1) * size));
const readText = file => { try { return readFileSync(file, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } };

async function postGroup(cwd, items, fields, w, now) {
  const parts = chunks(items, MAX_ITEMS), cards = [];
  for (const [index, part] of parts.entries()) {
    const title = parts.length > 1 ? `${fields.title}${w.part(index + 1, parts.length)}` : fields.title;
    cards.push(await postCard(cwd, { ...fields, title, items: part }, { now }));
  }
  return cards;
}

export async function fromDecisions(cwd, { session, now = Date.now() } = {}) {
  const root = boardRoot(cwd), file = planningFile(root, rootConfig(root), 'DECISIONS.md'), text = readText(file);
  const rel = shown(root, file);
  if (text === null) return { file: rel, cards: [], skipped: 0, missing: true };
  const w = words[boardLang(cwd)];
  const { fresh, skipped } = freshItems(checkboxItems(text), activeSources(root));
  const groups = new Map();
  for (const item of fresh) groups.set(item.group, [...(groups.get(item.group) ?? []), item]);
  const cards = [];
  for (const [group, items] of groups) {
    cards.push(...await postGroup(cwd, items.map(item => ({ kind: 'yesno', question: item.source, provisional: 'yes', source: item.source })), {
      zone: 'confirm', title: w.decisionsTitle(group || basename(file)), body: w.decisionsBody(rel), session, ref: `decisions:${rel}`,
    }, w, now));
  }
  return { file: rel, cards, skipped };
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

export async function fromPlan(cwd, { plan, session, now = Date.now() } = {}) {
  const root = boardRoot(cwd), file = plan ? resolve(cwd, plan) : planPath(root, rootConfig(root)), text = readText(file);
  const rel = shown(root, file);
  if (text === null) throw new Error(`No plan at ${file}.`);
  const w = words[boardLang(cwd)], active = activeSources(root), notes = [];
  const goal = text.split(/\r?\n/).find(line => /^#\s/.test(line))?.replace(/^#\s+/, '').trim() || rel;
  const needs = freshItems(planItems(text, 'needs a person'), active);
  const choices = freshItems(planItems(text, 'direction choices'), active);
  const cards = [];
  if (needs.fresh.length) {
    const blocking = needs.fresh.some(item => blocksTasks(item.source));
    cards.push(...await postGroup(cwd, needs.fresh.map(item => ({ kind: 'yesno', question: item.source, source: item.source })), {
      zone: blocking ? 'blocking' : 'confirm', title: w.needsTitle(goal), body: w.needsBody(rel, blocking), session, ref: `plan:${rel}#needs`,
    }, w, now));
  }
  for (const item of choices.fresh) {
    const choice = parseChoice(item.source);
    // Without listed options the user can still answer in words; the reply comes back as a note under the line.
    const entry = choice.options.length
      ? { kind: 'choice', question: item.source, options: choice.options, provisional: choice.provisional, source: item.source }
      : { kind: 'text', question: item.source, source: item.source };
    if (!choice.options.length) notes.push(`No "Options:" on a direction choice; it asks for a written answer: ${clip(item.source, 80)}`);
    else if (choice.recommended && !choice.provisional) notes.push(`"Recommended: ${choice.recommended}" names none of the options; nothing is preselected: ${clip(item.source, 80)}`);
    cards.push(await postCard(cwd, {
      zone: 'blocking', title: w.choiceTitle(clip(choice.title || item.source, MAX_CHOICE_TITLE)), body: w.choiceBody(rel, Boolean(entry.provisional)), session, ref: `plan:${rel}#choices`, items: [entry],
    }, { now }));
  }
  return { file: rel, cards, skipped: needs.skipped + choices.skipped, notes };
}

// Agreement: an acknowledgement, the provisional value, or any pick on a choice that had none.
const agrees = (item, value) => item.kind === 'ack' ? value === 'ok'
  : item.provisional != null ? value === item.provisional
  : item.kind === 'choice' ? true : item.kind === 'yesno' ? value === 'yes' : false;

// A file as lines that keep their own endings, so every line left alone is written back byte for byte.
function loadDoc(path) {
  const text = readFileSync(path, 'utf8');
  const lines = text.split(/(?<=\n)/).map(part => { const eol = part.match(/\r?\n$/)?.[0] ?? ''; return { body: part.slice(0, part.length - eol.length), eol }; });
  return { path, text, lines, eol: text.includes('\r\n') ? '\r\n' : '\n', changed: false };
}
const findLine = (doc, source) => doc.lines.flatMap((line, index) => { const match = line.body.match(itemLine); return match && match[2] === ' ' && match[3] === source ? [index] : []; });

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
    if (!item.source) { result.notFound.push({ id, source: item.question, reason: 'the item has no source line' }); continue; }
    const answer = reply.answers?.[item.id];
    let tick = null, note = null;
    if (reply.verdict === 'reject') note = w.rejected(oneLine(answer?.note || reply.note || ''));
    else if (!answer) { result.unanswered.push({ id, source: item.source }); continue; }
    else if (agrees(item, answer.value)) { tick = oneLine(answer.value); note = answer.note ? oneLine(answer.note) : null; }
    else if (needs && answer.value === 'no') note = w.notYet(oneLine(answer.note || ''));
    else note = answer.note ? w.withNote(oneLine(answer.value), oneLine(answer.note)) : oneLine(answer.value);
    const found = findLine(doc, item.source);
    if (found.length !== 1) { result.notFound.push({ id, source: item.source, reason: found.length ? `matches ${found.length} open lines` : 'no open line matches' }); continue; }
    const [index] = found, line = doc.lines[index];
    if (tick !== null) {
      line.body = line.body.replace(/^(\s*[-*+]\s+)\[ \]/, '$1[x]').replace(/\s+$/, '') + w.confirmed(date, tick);
      result.ticked.push(item.source);
    }
    if (note !== null) { insertBelow(doc, index, w.reply(note)); result.replied.push({ source: item.source, text: note }); }
    doc.changed = true;
  }
  return result;
}

const repoRef = /^(decisions|plan):(.+?)(?:#(needs|choices))?$/;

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
    for (const key of ['ticked', 'replied', 'notFound', 'unanswered']) summary[key].push(...result[key]);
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
      for (const { id, source, reason } of file.notFound) console.log(`  ? ${id}: ${reason}: ${source}`);
      for (const { id, source } of file.unanswered) console.log(`  - ${id}: no answer: ${clip(source, 100)}`);
    }
    if (handled.length) console.log(`Moved ${handled.length} to done/.`);
    else if (!left.length && !absent.length) console.log('No repository replies to apply.');
    for (const { id, title, reason } of left) console.log(`Left in the inbox: ${id} ${oneLine(title)} (${reason})`);
    if (absent.length) console.error(`Not in inbox/: ${absent.join(', ')}`);
    return absent.length ? 1 : 0;
  }
  const { options } = flags(args, command === 'from-plan' ? ['--plan', '--session'] : ['--session'], command, 0);
  const result = command === 'from-plan' ? await fromPlan(cwd, options) : await fromDecisions(cwd, options);
  if (result.missing) { console.log(`No ${result.file}; nothing to post.`); return 0; }
  for (const card of result.cards) console.log(`Posted ${card.id} [${card.zone}] ${card.title} (${card.items.length} ${card.items.length === 1 ? 'item' : 'items'})`);
  if (result.skipped) console.log(`Skipped ${result.skipped} ${result.skipped === 1 ? 'item' : 'items'} already on an open card or listed twice.`);
  for (const note of result.notes ?? []) console.log(note);
  console.log(result.cards.length ? 'Next: ff board push.' : `Nothing new to post from ${result.file}.`);
  return 0;
}
