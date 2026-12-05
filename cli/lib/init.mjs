import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { readConfig } from './config.mjs';
import { excludeGitEntries, git } from './git.mjs';
import { planningDir, tempDir, worktreeRoot } from './paths.mjs';
import { runExcludes } from './run.mjs';
import { RULES_VERSION, fileRulesVersion, markRules, rulesFiles, rulesMarker, staleRules, userRulesWithoutBoard } from './rules.mjs';

const nameOf = (cwd, path) => relative(cwd, path).replaceAll('\\', '/');
function readOptional(path) {
  try { return readFileSync(path, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return ''; throw error; }
}

export async function initState(cwd, config) {
  const planning = nameOf(cwd, planningDir(cwd, config));
  const temp = nameOf(cwd, tempDir(cwd, config));
  const worktrees = nameOf(cwd, worktreeRoot(cwd, config));
  const rules = existsSync(join(cwd, 'AGENTS.md')) ? 'AGENTS.md' : existsSync(join(cwd, 'CLAUDE.md')) ? 'CLAUDE.md' : 'AGENTS.md';
  const text = readOptional(join(cwd, rules));
  const headings = text.split(/\r?\n/).map(line => line.trimEnd());
  const hasBlock = headings.includes('## Files and folders');
  const hasNotify = headings.includes('## Notifications');
  const ignored = await git(cwd, ['check-ignore', '-q', `${temp}/x`]);
  return { planning, temp, worktrees, rules, text, hasBlock, hasNotify, tempIgnored: ignored.exitCode === 0 };
}

// Project rules are read in every session, so the notice rule reaches sessions that never load the go skill.
const notifyBlock = `## Notifications

- A turn ending sends nothing; you decide. End the final reply with \`<!-- ff-done -->\` when the work the user asked for is finished, or \`<!-- ff-await -->\` when you stop and need the user. Write neither on progress reports, while background work runs, or before more tool calls. Markers and notices are for a user who has stepped away. In a live exchange, a quick answer, or a small change the user is watching, write no marker and send nothing: they will read the reply. Write one when the turn ran long, or when it ends a long or multi-step task. A turn woken by a heartbeat, a scheduled wakeup, or a background-task notice is not a new request: if it only reports progress, write no marker. Write each marker once; after \`<!-- ff-await -->\`, do not write it again until the user replies.
- To reach the user mid-work, for example when a module or phase finishes or from a heartbeat, run \`ff notify send "<text>"\`, with \`--await\` when they must answer. Say what happened and what they should do. From a heartbeat, send only when something changed since your last notice.
`;

function rulesBlock({ planning, temp, worktrees }) {
  return `## Files and folders

- \`docs/\`: how the shipped system works. \`docs/README.md\` routes to each area's README. Update the doc a change made wrong before committing; \`ff docs\` lists candidates.
- \`${planning}/\`: plans, open decisions (\`DECISIONS.md\`), and dated follow-ups (\`FOLLOWUPS.md\`). Tracked.
- State lives in the plan, git, and \`ff status\`. After compaction or resume, reread the plan and run \`ff status\` before acting.
- \`${temp}/\` (git-ignored): throwaway work, sorted by kind: \`scripts/<task>/\`, \`logs/<task>/\`, \`scratch/<task>/\`, \`snapshots/\`, \`backups/\`. Nothing at its root, nothing outside the repository: not the system or user temp folder (\`%TEMP%\`, \`/tmp\`), not the home folder. \`tmp/\` belongs to \`ff run\`.
- Secrets live only in ignored files or the user's environment, never in \`docs/\`, \`${planning}/\`, or \`${temp}/\`.
- Worktrees: \`${worktrees}/<branch>/\`, branched from the latest main. Remove them after their branch merges: \`ff wt clean\`.
- Delete by exact path only. Never delete a path containing \`backup\`, \`bak\`, or \`备份\` without asking.
`;
}

// For the agent aligning rules: each file with ff rules, its version, what changed since, and the current
// project sections. `--mark` records a file as aligned once the user has decided on the edits.
function rulesCommand(args, cwd) {
  if (args.length && (args[0] !== '--mark' || args.length < 2)) throw new Error('usage: ff init --rules [--mark <file>...]');
  if (args[0] === '--mark') {
    for (const file of args.slice(1)) {
      const path = resolve(cwd, file.replace(/^~(?=[/\\])/, () => homedir()));
      markRules(path);
      console.log(`Marked ${path}: ${rulesMarker()}`);
    }
    return 0;
  }
  const files = rulesFiles(cwd);
  console.log(`Current rules version: ${RULES_VERSION}`);
  for (const file of userRulesWithoutBoard()) console.log(`${file.label} (user, ${file.path}): no Board section yet; propose the one in the setup skill, section 6.`);
  if (!files.length) { console.log('No rules file holds Forge Flow rules here.'); return 0; }
  for (const file of files) {
    console.log(`\n${file.label} (${file.scope}, ${file.path}): rules ${file.version}${file.changes.length ? '' : ', aligned'}`);
    for (const line of file.changes) console.log(`  changed in ${line}`);
  }
  if (!files.some(file => file.changes.length)) return 0;
  const { config } = readConfig(cwd, undefined, () => {});
  const state = { planning: nameOf(cwd, planningDir(cwd, config)), temp: nameOf(cwd, tempDir(cwd, config)), worktrees: nameOf(cwd, worktreeRoot(cwd, config)) };
  console.log(`\nCurrent project sections, in English:\n\n${rulesBlock(state)}\n${notifyBlock}`);
  console.log(`The Delegation section for user rules files is in the setup skill, section 6.`);
  return 0;
}

export async function init(args = [], cwd = process.cwd()) {
  if (args[0] === '--rules') return rulesCommand(args.slice(1), cwd);
  if (args.some(arg => arg !== '--apply')) throw new Error('usage: ff init [--apply] | ff init --rules [--mark <file>...]');
  const apply = args.includes('--apply');
  const { config } = readConfig(cwd);
  const state = await initState(cwd, config);
  const { planning, temp, worktrees, rules, hasBlock, hasNotify, tempIgnored } = state;
  console.log(`Planning: ${planning}/\nTemp: ${temp}/\nWorktrees: ${worktrees}/`);
  let changed = 0;
  for (const dir of ['docs', planning, temp, ...['scripts', 'logs', 'scratch', 'snapshots', 'backups', 'worktree-archive'].map(name => join(temp, name))]) {
    if (existsSync(join(cwd, dir))) continue;
    if (apply) mkdirSync(join(cwd, dir), { recursive: true });
    console.log(`${apply ? 'Created' : 'Would create'} ${dir}/`);
    changed++;
  }
  if (!tempIgnored) {
    if (apply) {
      const path = join(cwd, '.gitignore'), original = readOptional(path);
      appendFileSync(path, `${original && !original.endsWith('\n') ? '\n' : ''}/${temp}/\n`, 'utf8');
    }
    console.log(`${apply ? 'Appended' : 'Would append'} /${temp}/ to .gitignore`);
    changed++;
  } else console.log(`Temp already ignored: ${temp}/`);
  console.log(`${apply ? 'Ensuring' : 'Would ensure'} runtime entries in common git info/exclude: ${runExcludes.join(', ')}`);
  if (apply) await excludeGitEntries(cwd, runExcludes);
  // A file that held no ff rules is aligned once the blocks are added; an older one waits for review.
  const before = fileRulesVersion(readOptional(join(cwd, rules)));
  let appended = false;
  for (const [name, present, block] of [['Files and folders', hasBlock, rulesBlock(state)], ['Notifications', hasNotify, notifyBlock]]) {
    if (present) { console.log(`${rules}: ${name} already present; unchanged`); continue; }
    if (apply) {
      const text = readOptional(join(cwd, rules));
      appendFileSync(join(cwd, rules), `${text ? text.endsWith('\n\n') ? '' : text.endsWith('\n') ? '\n' : '\n\n' : ''}${block}`, 'utf8');
    }
    console.log(`${apply ? 'Appended' : 'Would append'} ${name} to ${rules}`);
    appended = true;
    changed++;
  }
  if (apply && appended && before === 0) markRules(join(cwd, rules));
  const stale = staleRules(cwd);
  if (stale.length) console.log(`Rules to align: ${stale.map(file => `${file.label} (rules ${file.version}, current ${RULES_VERSION})`).join(', ')}. See ff init --rules.`);
  console.log(`${apply ? 'Initialized' : 'Preview'}: ${changed} directory/rules/ignore changes${apply ? '.' : '; no files changed. Use --apply to initialize.'}`);
  return 0;
}
