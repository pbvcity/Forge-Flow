// Codex cannot load agents from a plugin, so ff writes ff_review and ff_diagnose
// into ~/.codex/agents/ itself. A marker on the first line says which version wrote
// a file; a file without the marker belongs to the user and is never touched.
import { existsSync, lstatSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readConfig } from './config.mjs';
import { atomicWrite } from './fsx.mjs';

const defaultRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const MARKER = /^# Managed by Forge Flow (\S+)\. Remove this line to keep your own edits\.(?:\r?\n|$)/;

const READ_ONLY = 'You are read-only. Do not modify, create, or delete any file, do not run commands that write anywhere, and do not commit. Read what the prompt names and report. Your permissions are inherited from the session, so this rule is on you to keep.';

export const AGENTS = [
  {
    name: 'ff_review',
    file: 'ff_review.toml',
    playbook: 'review.md',
    description: 'Read-only reviewer for a diff, patch file, or file list. Use for an independent read of a change at routine tier or above. Finds real loss and ends with VERDICT: PASS or VERDICT: FAIL. Never edits files.',
    task: 'Review only what the prompt gives you: a brief with a file inventory and a patch file path, a diff, or a list of files. Read the hunks you need from the patch and open the code a change touches to confirm a scenario, but do not widen the scope.',
    output: 'Output the required sections from the playbook below (Findings ordered by severity, Can be deleted, Dropped), then a Not read: line naming the changed files you did not read (or Not read: none), then end with exactly one last line: VERDICT: PASS or VERDICT: FAIL. FAIL if any BLOCKER or HIGH remains.',
  },
  {
    name: 'ff_diagnose',
    file: 'ff_diagnose.toml',
    playbook: 'diagnose.md',
    description: 'Read-only diagnosis of a failed task, acceptance run, or review. Use after a first failure, before retrying, to learn whether it was a slip, the environment, or the task itself. Ends with a DIAGNOSIS line. Never edits files.',
    task: 'The prompt gives the task card, the acceptance commands and their output, the failure evidence, and the file inventory of the attempt with the path of its patch file. Find the cause, quote the evidence, and give a concrete fix the next attempt can apply.',
    output: 'Output what failed, the evidence with file:line, and the fix, then end with exactly one last line: DIAGNOSIS: SLIP, DIAGNOSIS: ENVIRONMENT, DIAGNOSIS: SPEC, or DIAGNOSIS: UNCLEAR, as the playbook below defines them.',
  },
];

export function readVersion(root = defaultRoot) {
  return JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
}

// TOML multi-line basic string: backslashes escape, a run of three quotes ends it,
// and a carriage return is allowed only before a line feed, so line ends become LF.
export function tomlMultiline(text) {
  const body = text.replace(/\r\n?/g, '\n').replace(/\\/g, '\\\\').replace(/"""/g, '""\\"').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
  return `"""\n${body}${body.endsWith('\n') ? '' : '\n'}"""`;
}
function tomlString(text) {
  return JSON.stringify(text);
}

// Renders one agent file. A missing playbook leaves that section out and says so.
export function renderAgent(agent, { root = defaultRoot, version = readVersion(root) } = {}) {
  const path = join(root, 'playbook', agent.playbook);
  let playbook = '', warning;
  try { playbook = readFileSync(path, 'utf8'); }
  catch { warning = `${agent.file}: playbook/${agent.playbook} is missing, so the agent carries no playbook section`; }
  const parts = [READ_ONLY, agent.task, agent.output];
  if (playbook) parts.push(`--- playbook/${agent.playbook} ---\n\n${playbook.trim()}`);
  const text = [
    `# Managed by Forge Flow ${version}. Remove this line to keep your own edits.`,
    `name = ${tomlString(agent.name)}`,
    `description = ${tomlString(agent.description)}`,
    `developer_instructions = ${tomlMultiline(parts.join('\n\n'))}`,
    '',
  ].join('\n');
  return { text, warning };
}

// Follows links, so a linked ~/.codex still counts as installed; the link check below keeps it unwritten.
function isDirectory(path) {
  try { return statSync(path).isDirectory(); } catch { return false; }
}
function isLink(path) {
  try { return lstatSync(path).isSymbolicLink(); } catch { return false; }
}

// States: missing, synced, stale (marker from another version or older content), user (no marker), link.
export function agentState(path, rendered) {
  if (isLink(path)) return { state: 'link' };
  if (!existsSync(path)) return { state: 'missing' };
  const current = readFileSync(path, 'utf8');
  const marker = MARKER.exec(current);
  if (!marker) return { state: 'user' };
  if (current === rendered) return { state: 'synced', version: marker[1] };
  return { state: 'stale', version: marker[1] };
}

export function codexHome(home = homedir(), env = process.env) {
  return env.CODEX_HOME || join(home, '.codex');
}

// Previews or writes the agent files. Returns one row per agent; writes only with apply.
export function syncAgents({ root = defaultRoot, home = homedir(), env = process.env, apply = false, version = readVersion(root) } = {}) {
  if (env.CODEX_HOME && !isAbsolute(env.CODEX_HOME)) {
    const skipped = `CODEX_HOME is a relative path (${env.CODEX_HOME}); set it to an absolute path to sync agents`;
    return { codex: true, skipped, dir: join(env.CODEX_HOME, 'agents'), rows: [], warnings: [skipped] };
  }
  const codex = codexHome(home, env);
  if (!isDirectory(codex)) return { codex: false, dir: join(codex, 'agents'), rows: [], warnings: [] };
  const dir = join(codex, 'agents');
  const warnings = [];
  if (isLink(codex) || isLink(dir)) {
    warnings.push(`${isLink(codex) ? codex : dir} is a link; Forge Flow writes agents only into a real ~/.codex/agents directory`);
    return { codex: true, dir, rows: AGENTS.map(agent => ({ file: agent.file, path: join(dir, agent.file), state: 'link', action: 'kept' })), warnings };
  }
  const rows = AGENTS.map((agent) => {
    const path = join(dir, agent.file);
    const { text, warning } = renderAgent(agent, { root, version });
    if (warning) warnings.push(warning);
    const { state, version: found } = agentState(path, text);
    const row = { file: agent.file, path, state, found, action: 'kept' };
    if (state === 'missing' || state === 'stale') {
      row.action = apply ? 'wrote' : (state === 'missing' ? 'would create' : 'would update');
      if (apply) atomicWrite(path, text, 0o644);
    }
    return row;
  });
  return { codex: true, dir, rows, warnings };
}

export function describeRow(row, version) {
  if (row.state === 'synced') return `${row.path}: synced (${version})`;
  if (row.state === 'user') return `${row.path}: kept, it has no Forge Flow marker line, so it is yours`;
  if (row.state === 'link') return `${row.path}: kept, link`;
  if (row.action === 'wrote') return `wrote ${row.path}${row.state === 'stale' ? ` (was ${row.found})` : ''}`;
  if (row.state === 'missing') return `${row.path}: would create`;
  return `${row.path}: would update (marked ${row.found}, this is ${version})`;
}

// Called at the start of run, review, and doctor. Never throws; a failure is one warning line.
// Its lines go to stderr so they never mix into a command's own output, such as the review table.
export function autoSyncAgents(config, { root = defaultRoot, log = console.error, warn = console.error } = {}) {
  if (config?.agents?.sync === false) return null;
  try {
    const version = readVersion(root);
    const result = syncAgents({ root, apply: true, version });
    if (!result.codex) return result;
    for (const warning of result.warnings) warn(`Codex agents: ${warning}`);
    for (const row of result.rows) {
      if (row.action === 'wrote') log(describeRow(row, version));
      else if (row.state === 'user') warn(`Codex agents: ${describeRow(row, version)}`);
    }
    return result;
  } catch (error) {
    warn(`Codex agents sync skipped: ${error.message}`);
    return null;
  }
}

// One line for doctor: each file's state, or that Codex is not installed.
export function agentsStatus({ root = defaultRoot, home = homedir(), env = process.env } = {}) {
  try {
    const version = readVersion(root);
    const result = syncAgents({ root, home, env, version });
    if (!result.codex) return 'Codex not installed (no ~/.codex)';
    if (result.skipped) return `not synced: ${result.skipped}`;
    const words = { missing: 'missing', synced: 'synced', stale: 'outdated', user: 'user-owned', link: 'link, kept' };
    return result.rows.map(row => `${row.file.replace(/\.toml$/, '')} ${words[row.state]}${row.state === 'stale' ? ` (${row.found})` : ''}`).join(', ');
  } catch (error) {
    return `unknown (${error.message})`;
  }
}

export async function agents(args, root = defaultRoot) {
  let tiersPreset = null;
  const unknown = [];
  let apply = false;
  for (const arg of args) {
    if (arg === '--apply') apply = true;
    else if (arg === '--tiers') tiersPreset = 'auto';
    else if (arg === '--tiers=cost' || arg === '--tiers=quality') tiersPreset = arg.slice('--tiers='.length);
    else unknown.push(arg);
  }
  if (unknown.length) throw new Error('usage: ff agents [--tiers[=cost|quality]] [--apply]');
  const version = readVersion(root);
  const result = syncAgents({ root, apply, version });
  if (!result.codex && !tiersPreset) { console.log(`Codex is not installed (no ${dirname(result.dir)}); nothing to sync.`); return 0; }
  for (const warning of result.warnings) console.error(`Note: ${warning}`);
  for (const row of result.rows) console.log(describeRow(row, version));
  let tierPreview = false;
  if (tiersPreset) {
    const home = homedir();
    const { config } = readConfig(home, home, () => {});
    const preset = tiersPreset === 'auto' ? inferTierPreset({ home, config }) : tiersPreset;
    const tiers = syncTierAgents({ home, preset, apply });
    for (const warning of tiers.warnings) console.error(`Note: ${warning}`);
    for (const line of tiers.lines) console.log(line);
    tierPreview = tiers.wouldCreate.length > 0;
  }
  if (!apply && (result.rows.some(row => row.action.startsWith('would')) || tierPreview)) {
    console.log(`Preview only. Run ff agents${tiersPreset ? (tiersPreset === 'auto' ? ' --tiers' : ` --tiers=${tiersPreset}`) : ''} --apply to write.`);
  }
  return 0;
}

const COMMON_TIER_BODY = 'Do only what the prompt asks, in the paths it names. Do not commit or push unless asked. Never print credentials. End with the result and the paths you changed.';
const LIGHT_TIER_EXTRA = ' Read only the files and ranges the prompt names; if the task needs wide reading or judgment, stop and say it is beyond the light tier. Cite the source of each finding as file:line so the main session can check it.';

export const TIER_SPECS = [
  {
    key: 'light',
    description: 'Counts, file checks, list comparisons, format conversion, simple searches. Cheapest tier.',
    body: `${COMMON_TIER_BODY}${LIGHT_TIER_EXTRA}`,
    claude: { cost: ['haiku', 'low'], quality: ['haiku', 'medium'] },
    codex: { cost: 'low', quality: 'medium' },
    agy: { cost: 'flash_lite', quality: 'flash' },
  },
  {
    key: 'standard',
    description: 'Routine implementation, doc sync, summaries, reconciling sources.',
    body: COMMON_TIER_BODY,
    claude: { cost: ['sonnet', 'medium'], quality: ['sonnet', 'high'] },
    codex: { cost: 'medium', quality: 'high' },
    agy: { cost: 'flash', quality: 'pro' },
  },
  {
    key: 'deep',
    description: 'Reviews of contract or high-risk changes, root causes, specs.',
    body: COMMON_TIER_BODY,
    claude: { cost: ['opus', 'high'], quality: ['opus', 'xhigh'] },
    codex: { cost: 'high', quality: 'xhigh' },
    agy: { cost: 'pro', quality: 'pro' },
  },
];

export function renderTierAgent(host, spec, preset = 'cost') {
  const mode = preset === 'quality' ? 'quality' : 'cost';
  if (host === 'agy') {
    return [
      '---',
      `name: ff-${spec.key}`,
      `description: ${spec.description}`,
      `model: ${spec.agy[mode]}`,
      'mainAgent: false',
      'subagent: true',
      '---',
      '',
      spec.body,
      '',
    ].join('\n');
  }
  if (host === 'claude') {
    const [model, effort] = spec.claude[mode];
    return [
      '---',
      `name: ff-${spec.key}`,
      `description: ${spec.description}`,
      `model: ${model}`,
      `effort: ${effort}`,
      '---',
      '',
      spec.body,
      '',
    ].join('\n');
  }
  return [
    `name = ${tomlString(`ff_${spec.key}`)}`,
    `description = ${tomlString(spec.description)}`,
    `model_reasoning_effort = ${tomlString(spec.codex[mode])}`,
    `developer_instructions = ${tomlMultiline(spec.body)}`,
    '',
  ].join('\n');
}

function tierHostConfigs(home = homedir(), env = process.env) {
  const codex = codexHome(home, env);
  return {
    claude: {
      roots: [join(home, '.claude')],
      dir: join(home, '.claude', 'agents'),
      ext: '.md',
      tierLine: /^(?:model|effort):\s*\S/m,
      fileFor: key => `ff-${key}.md`,
      aliasesFor: key => [`ff-${key}.md`],
    },
    codex: {
      roots: [codex],
      dir: join(codex, 'agents'),
      ext: '.toml',
      tierLine: /^(?:model|model_reasoning_effort)\s*=/m,
      fileFor: key => `ff_${key}.toml`,
      aliasesFor: key => [`ff_${key}.toml`, `ff-${key}.toml`],
    },
    agy: {
      roots: [join(home, '.gemini'), join(home, '.gemini', 'config')],
      dir: join(home, '.gemini', 'config', 'agents'),
      ext: '.md',
      tierLine: /^model:\s*\S/m,
      fileFor: key => `ff-${key}.md`,
      aliasesFor: key => [`ff-${key}.md`],
    },
  };
}

export function hasAnyExistingTiers(home = homedir(), env = process.env) {
  for (const cfg of Object.values(tierHostConfigs(home, env))) {
    try {
      const hit = readdirSync(cfg.dir).some(name => name.endsWith(cfg.ext) && cfg.tierLine.test(readFileSync(join(cfg.dir, name), 'utf8')));
      if (hit) return true;
    } catch {}
  }
  return false;
}

export function inferTierPreset({ home = homedir(), env = process.env, config = null } = {}) {
  const cfgs = tierHostConfigs(home, env);
  for (const [host, cfg] of Object.entries(cfgs)) {
    for (const spec of TIER_SPECS) {
      for (const name of cfg.aliasesFor(spec.key)) {
        let text = '';
        try { text = readFileSync(join(cfg.dir, name), 'utf8'); } catch { continue; }
        if (host === 'agy') {
          if (spec.key === 'light' && /^model:\s*flash\s*$/m.test(text)) return 'quality';
          if (spec.key === 'light' && /^model:\s*flash_lite\s*$/m.test(text)) return 'cost';
          if (spec.key === 'standard' && /^model:\s*pro\s*$/m.test(text)) return 'quality';
          if (spec.key === 'standard' && /^model:\s*flash\s*$/m.test(text)) return 'cost';
        } else if (host === 'claude') {
          if (spec.key === 'light' && /^effort:\s*medium\s*$/m.test(text)) return 'quality';
          if (spec.key === 'light' && /^effort:\s*low\s*$/m.test(text)) return 'cost';
          if (spec.key === 'standard' && /^effort:\s*high\s*$/m.test(text)) return 'quality';
          if (spec.key === 'deep' && /^effort:\s*xhigh\s*$/m.test(text)) return 'quality';
        } else if (host === 'codex') {
          if (spec.key === 'light' && /model_reasoning_effort\s*=\s*"medium"/.test(text)) return 'quality';
          if (spec.key === 'light' && /model_reasoning_effort\s*=\s*"low"/.test(text)) return 'cost';
          if (spec.key === 'standard' && /model_reasoning_effort\s*=\s*"high"/.test(text)) return 'quality';
          if (spec.key === 'deep' && /model_reasoning_effort\s*=\s*"xhigh"/.test(text)) return 'quality';
        }
      }
    }
  }
  const roleValues = Object.values(config?.userRoles ?? config?.roles ?? {}).filter(Boolean).join(' ');
  if (/:(?:high|xhigh|max)\b|\bopus\b/i.test(roleValues)) return 'quality';
  return 'cost';
}

export function syncTierAgents({ home = homedir(), env = process.env, hosts = null, preset = 'cost', apply = false } = {}) {
  const cfgs = tierHostConfigs(home, env);
  let selected = hosts ?? Object.keys(cfgs).filter(host => isDirectory(cfgs[host].roots.at(-1)));
  const wrote = [], wouldCreate = [], lines = [], warnings = [];
  if (env.CODEX_HOME && !isAbsolute(env.CODEX_HOME) && (!hosts || hosts.includes('codex'))) {
    warnings.push(`CODEX_HOME is a relative path (${env.CODEX_HOME}); skipping codex session tier files`);
    selected = selected.filter(h => h !== 'codex');
  }
  for (const host of selected) {
    const cfg = cfgs[host];
    if (!cfg) continue;
    const linked = [...cfg.roots, cfg.dir].find(p => isLink(p));
    if (linked) {
      warnings.push(`${linked} is a link; skipping ${host} session tier files`);
      continue;
    }
    const allKnown = new Set(TIER_SPECS.flatMap(spec => cfg.aliasesFor(spec.key)));
    let existingEntries = [];
    try { existingEntries = readdirSync(cfg.dir).filter(name => name.endsWith(cfg.ext)); } catch {}
    const tierFiles = existingEntries.filter(name => {
      try { return !isLink(join(cfg.dir, name)) && cfg.tierLine.test(readFileSync(join(cfg.dir, name), 'utf8')); }
      catch { return false; }
    });
    const ffExisting = tierFiles.filter(name => allKnown.has(name));
    const customExisting = tierFiles.filter(name => !allKnown.has(name));
    if (customExisting.length > 0 && ffExisting.length === 0) {
      lines.push(`${host} tiers (${cfg.dir}): kept (${customExisting.length} existing tier ${customExisting.length === 1 ? 'file' : 'files'})`);
      continue;
    }
    for (const spec of TIER_SPECS) {
      const existingAlias = cfg.aliasesFor(spec.key).find(name => {
        const p = join(cfg.dir, name);
        return isLink(p) || existsSync(p);
      });
      if (existingAlias) {
        lines.push(`${join(cfg.dir, existingAlias)}: kept`);
        continue;
      }
      const target = join(cfg.dir, cfg.fileFor(spec.key));
      if (apply) {
        atomicWrite(target, renderTierAgent(host, spec, preset), 0o644);
        wrote.push(target);
        lines.push(`wrote ${target} (${preset})`);
      } else {
        wouldCreate.push(target);
        lines.push(`${target}: would create (${preset})`);
      }
    }
  }
  return { preset, wrote, wouldCreate, lines, warnings };
}
