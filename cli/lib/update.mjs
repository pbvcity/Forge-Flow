import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runProcess } from './proc.mjs';
import { git } from './git.mjs';
import { readConfig } from './config.mjs';
import { redactSecrets } from './review.mjs';
import { latestRun, runIsLive } from './run.mjs';

const updateSettings = config => config.userUpdate ?? config.update;
const redactUpdate = text => redactSecrets(text).replace(/(https?:\/\/)[^\s/@]+@/gi, '$1<redacted>@');

const hosts = [
  { name: 'claude', list: ['plugin', 'list'], installed: /\bff@forge-flow\b/, commands: [['plugin', 'marketplace', 'update', 'forge-flow'], ['plugin', 'update', 'ff@forge-flow']], reload: '/reload-plugins or a new session' },
  // `codex plugin list` also waits on OpenAI's remote plugin catalog, up to 30 s a request, so a slow link
  // made it miss the 60 s limit. The plugin cache shows the install without the network.
  { name: 'codex', cached: () => existsSync(join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'plugins/cache/forge-flow/ff')), list: ['plugin', 'list', '--json'], installed: /\bff@forge-flow\b/, commands: [['plugin', 'marketplace', 'upgrade'], ['plugin', 'add', 'ff@forge-flow', '--json']], reload: 'restart Codex' },
  { name: 'pi', list: ['list'], installed: /forge-flow/i, commands: [['update', '--extensions']], reload: '/reload or a new session' },
  { name: 'agy', cached: () => existsSync(join(homedir(), '.gemini/config/plugins/forge-flow')), list: ['plugin', 'list', '--json'], installed: /"name"\s*:\s*"forge-flow"/, commands: config => [['plugin', 'install', updateSettings(config).repo]], reload: 'a new session' },
];

const installedVersion = () => JSON.parse(readFileSync(fileURLToPath(new URL('../../package.json', import.meta.url)), 'utf8')).version;

export async function latestTag(cwd, config) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };
  const result = await git(cwd, ['-c', 'versionsort.suffix=-', 'ls-remote', '--tags', '--refs', '--sort=-v:refname', '--', updateSettings(config).repo], { timeoutMs: 15000, env });
  if (result.exitCode !== 0 || result.error || result.timedOut) return { note: redactUpdate(`repository unavailable: ${result.error ?? result.reason ?? result.stderr.trim()}`) };
  const tag = result.stdout.match(/refs\/tags\/(\S+)/)?.[1];
  return tag ? { tag } : { note: 'repository has no version tags' };
}

export async function updateStatus(cwd, config, latestPromise = latestTag(cwd, config)) {
  const latest = await latestPromise;
  console.log(`update: this copy is ${installedVersion()}; ${latest.tag ? `latest tag ${latest.tag}` : latest.note}`);
}

async function updateHost(host, cwd, config) {
  const deadline = Date.now() + updateSettings(config).timeoutMs;
  const commands = typeof host.commands === 'function' ? host.commands(config) : host.commands;
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };
  for (const command of commands) {
    const result = await runProcess(host.name, command, { cwd, env, timeoutMs: Math.max(1, deadline - Date.now()) });
    if (result.error && /\bENOENT\b/.test(result.error)) { console.log(`${host.name}: not installed; skipped`); return true; }
    if (result.exitCode !== 0 || result.timedOut || result.error) {
      console.log(redactUpdate(`${host.name}: failed at "${host.name} ${command.join(' ')}": ${result.error ?? result.reason ?? (result.stderr.trim() || `exit ${result.exitCode}`)}`));
      return false;
    }
    if (result.stdout.trim()) console.log(redactUpdate(result.stdout.trim()));
  }
  console.log(`${host.name}: updated; reload with ${host.reload}`);
  return true;
}

// Each host has its own updater. One failing never stops the others.
export async function update(args = [], cwd = process.cwd()) {
  if (args.some(arg => arg !== '--check')) throw new Error('usage: ff update [--check]');
  const check = args.includes('--check');
  const { config } = readConfig(cwd);
  if (runIsLive(latestRun(cwd))) console.log('Reminder: ff run is active; reload Forge Flow after it finishes.');
  if (check) await updateStatus(cwd, config);
  let failures = 0;
  for (const host of hosts) {
    if (host.cached?.()) {
      if (check) console.log(`${host.name}: installed; ff update refreshes it`);
      else if (!await updateHost(host, cwd, config)) failures++;
      continue;
    }
    const list = await runProcess(host.name, host.list, { cwd, timeoutMs: 60000 });
    if (list.error && /\bENOENT\b/.test(list.error)) { console.log(`${host.name}: not installed; skipped`); continue; }
    if (list.exitCode !== 0 || list.error || list.timedOut) {
      const why = list.timedOut ? 'did not answer in 60 s' : `${host.name} ${host.list.join(' ')} failed (exit ${list.exitCode}): ${(list.stderr || list.error || '').trim().split('\n')[0].slice(0, 160)}`;
      console.log(`${host.name}: skipped; ${why}`);
      continue;
    }
    if (!host.installed.test(list.stdout)) { console.log(`${host.name}: Forge Flow not installed; skipped`); continue; }
    if (check) { console.log(`${host.name}: installed; ff update refreshes it`); continue; }
    if (!await updateHost(host, cwd, config)) failures++;
  }
  return failures ? 1 : 0;
}
