import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { relative, join } from 'node:path';

import { tempDir } from './paths.mjs';
import { resolveCodexModel } from './codexmodels.mjs';
import { commandTemplate } from './proc.mjs';

export const builtInExecutors = {
  claude: { cmd: 'claude -p --permission-mode acceptEdits --allowedTools Read,Edit,Write,Bash', profile: 'claude' },
  codex: { cmd: 'codex exec --sandbox workspace-write -c approval_policy=never -c sandbox_workspace_write.network_access=true', profile: 'gpt', idleMinutes: 10 },
};

export const promptFileArgs = (cwd, file) => ['Read the entire attached prompt file. If truncated, continue reading with offset until EOF before acting. Follow the instructions at the end of the file.', '--dir', cwd, '--file', file];

export function configDefaults(home = homedir()) {
  return {
    paths: { planning: 'planning', temp: 'temp', worktrees: '' },
    roles: { builder: 'host', reviewer: 'host', second: '', fallback: '', consult: '' },
    executors: { ...builtInExecutors },
    review: { panel: [] },
    cleanup: { keep: 20, days: 30 },
    agents: { sync: true },
    board: { skipSections: [], skipDefaults: true },
    run: { limitWaitMinutes: [5, 15, 30, 60, 60, 60, 60, 60, 60, 60], maxLanes: 2, laneSetup: '', laneCopy: [] },
    playbook: join(home, '.ff/my-rules.md'),
    update: { repo: 'https://github.com/pbvcity/Forge-Flow.git', timeoutMs: 180000 },
  };
}

export function readConfig(cwd = process.cwd(), home = homedir(), warn = console.error) {
  const config = configDefaults(home);
  config.paths.temp = relative(cwd, tempDir(cwd));
  const found = [];
  let userExecutors;
  let projectExecutors = [];
  for (const [index, path] of [join(home, '.ff/config.json'), join(cwd, '.ff/config.json')].entries()) {
    // Snapshot before project overrides; attach derived tables after merging all file keys.
    if (index === 1) userExecutors = { ...config.executors };
    let value;
    try { value = JSON.parse(readFileSync(path, 'utf8')); found.push(path); }
    catch (error) { if (error.code !== 'ENOENT') warn(`${path}: ${error.message}; using defaults`); continue; }
    if (!value || typeof value !== 'object' || Array.isArray(value)) { warn(`${path}: expected an object; using defaults`); continue; }
    if (index === 1 && Object.hasOwn(value, 'executors')) {
      warn(`${path}: project executors apply to builders; review and council only use built-in and ~/.ff/config.json executors.`);
      if (value.executors && typeof value.executors === 'object' && !Array.isArray(value.executors)) projectExecutors = Object.keys(value.executors);
    }
    for (const [key, item] of Object.entries(value)) {
      if (!Object.hasOwn(config, key)) warn(`${path}: unknown key ${key}`);
      if (['roles', 'executors', 'review', 'run', 'update', 'cleanup', 'paths', 'agents', 'board'].includes(key)) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) { warn(`${path}: invalid ${key}; using defaults`); continue; }
        for (const [name, setting] of Object.entries(item)) {
          if (key !== 'executors' && !Object.hasOwn(config[key], name)) warn(`${path}: unknown key ${key}.${name}`);
          if (key === 'board' && name === 'skipSections' && !Array.isArray(setting)) { warn(`${path}: board.skipSections must be a list; keeping the previous setting`); continue; }
          if (key === 'executors' && setting && typeof setting === 'object') for (const field of Object.keys(setting)) {
            if (!['cmd', 'profile', 'reviewArgs', 'idleMinutes'].includes(field)) warn(`${path}: unknown key executors.${name}.${field}`);
          }
          config[key][name] = key === 'executors' ? { ...config[key][name], ...setting } : setting;
        }
      } else config[key] = item;
    }
  }
  return { config: { ...config, userExecutors, projectExecutors }, found };
}
export function resolveBuilder(config, role = config.roles.builder) {
  if (role === 'host') return { note: 'builder is host: run this card in a clean host sub-agent or configure roles.builder' };
  if (typeof role === 'string' && /^opencode:[^/]+\/.+$/.test(role)) {
    const model = role.slice(9);
    return { cmd: ['opencode', 'run', '--model', model], promptFile: true, profile: /gpt|codex|o[134]-/i.test(model) ? 'gpt' : /claude/i.test(model) ? 'claude' : 'generic' };
  }
  if (typeof role === 'string' && role.startsWith('pi:')) {
    const match = role.match(/^pi:([^/]+)\/(.+):([^:]+)$/);
    if (match) return { cmd: ['pi', '--print', '--no-session', '--provider', match[1], '--model', match[2], '--thinking', match[3]], profile: /gpt|codex|o[134]-/i.test(match[2]) ? 'gpt' : /claude/i.test(match[2]) ? 'claude' : 'generic' };
  }
  if (typeof role === 'string' && role.startsWith('codex:')) {
    const base = config.executors.codex;
    if (!base?.cmd) return { note: `No executor configured for builder codex` };
    const resolved = resolveCodexModel(role.slice(6).trim());
    if (resolved.error) return { note: resolved.error };
    if (!/^[\w.-]+$/.test(resolved.slug)) return { note: `${role}: unusable model name ${JSON.stringify(resolved.slug)}` };
    // The role's model replaces any model the executor command sets.
    const template = Array.isArray(base.cmd) ? { command: base.cmd[0], args: base.cmd.slice(1) } : commandTemplate(base.cmd);
    const args = template.args.filter((arg, index) => !['-m', '--model'].includes(arg) && !['-m', '--model'].includes(template.args[index - 1]) && !arg.startsWith('--model='));
    const cmd = [template.command, ...args, '-m', resolved.slug];
    return { ...base, cmd, model: resolved.slug, ...(resolved.family ? { family: resolved.family } : {}) };
  }
  return config.executors[role] ?? { note: `No executor configured for builder ${String(role)}` };
}
