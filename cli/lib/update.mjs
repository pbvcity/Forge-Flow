import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runProcess } from './proc.mjs';
import { git } from './git.mjs';
import { readConfig, resolveBuilder } from './config.mjs';
import { redactSecrets, resolveReviewer } from './review.mjs';
import { latestRun, runIsLive } from './run.mjs';
import { atomicWrite } from './fsx.mjs';
import { codexHome, hasAnyExistingTiers, inferTierPreset, readVersion, syncAgents, syncTierAgents } from './agents.mjs';
import { guideSource, guideTargets, installGuide } from './boardguide.mjs';
import { RULES_VERSION, fileRulesVersion, rulesFiles, staleRules, userRulesCandidates } from './rules.mjs';

const currentRoot = fileURLToPath(new URL('../../', import.meta.url));
const updateSettings = config => config.userUpdate ?? config.update;
const redactUpdate = text => redactSecrets(text).replace(/(https?:\/\/)[^\s/@]+@/gi, '$1<redacted>@');
const readJson = path => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; } };
const readText = path => { try { return readFileSync(path, 'utf8'); } catch { return null; } };

function parseVer(value) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(value ?? '').trim());
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

function compareVer(a, b) {
  const pa = parseVer(a), pb = parseVer(b);
  if (!pa || !pb) return pa ? 1 : pb ? -1 : 0;
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
}

function bundleVersion(dir) {
  if (!dir) return null;
  for (const rel of ['.antigravity-plugin/plugin.json', 'package.json', '.claude-plugin/plugin.json', '.codex-plugin/plugin.json']) {
    const ver = readJson(join(dir, rel))?.version;
    if (typeof ver === 'string' && ver.trim()) return ver.trim();
  }
  return null;
}

function highestCacheVersion(dir) {
  let entries = [];
  try { entries = readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name); }
  catch { return { version: null, root: null }; }
  let bestVer = null, bestRoot = null;
  for (const name of entries) {
    const candidate = join(dir, name);
    if (existsSync(join(candidate, '.orphaned_at'))) continue;
    const ver = bundleVersion(candidate) ?? (parseVer(name) ? name.replace(/^v/, '') : null);
    if (!ver) continue;
    if (!bestVer || compareVer(ver, bestVer) > 0) { bestVer = ver; bestRoot = candidate; }
  }
  return { version: bestVer, root: bestRoot };
}

function claudeState(home = homedir()) {
  const installedDoc = readJson(join(home, '.claude/plugins/installed_plugins.json'));
  const installed = installedDoc?.plugins;
  if (!installed || typeof installed !== 'object' || Array.isArray(installed)) {
    return { cached: false, marketplace: 'forge-flow', version: null, root: null };
  }
  const keys = Object.keys(installed).filter(k => /^ff@[\w.-]+$/.test(k));
  const key = keys.includes('ff@forge-flow') ? 'ff@forge-flow' : keys[0];
  if (!key) return { cached: false, marketplace: 'forge-flow', version: null, root: null };
  const marketplace = key.slice(3);
  const record = Array.isArray(installed[key]) ? installed[key][0] : null;
  const recVer = typeof record?.version === 'string' ? record.version : null;
  const recRoot = typeof record?.installPath === 'string' && existsSync(record.installPath) ? record.installPath : null;
  if (recRoot) return { cached: true, marketplace, version: bundleVersion(recRoot) ?? recVer, root: recRoot };
  const cache = highestCacheVersion(join(home, '.claude/plugins/cache', marketplace, 'ff'));
  return { cached: true, marketplace, version: recVer ?? cache.version, root: cache.root };
}

function codexState(home = homedir(), env = process.env) {
  if (env.CODEX_HOME && !isAbsolute(env.CODEX_HOME)) {
    return { cached: false, marketplace: 'forge-flow', version: null, root: null };
  }
  const base = join(codexHome(home, env), 'plugins/cache');
  let marketplace = null;
  if (existsSync(join(base, 'forge-flow/ff'))) marketplace = 'forge-flow';
  else {
    try {
      const mps = readdirSync(base, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name);
      marketplace = mps.find(mp => existsSync(join(base, mp, 'ff'))) ?? null;
    } catch {}
  }
  if (!marketplace) return { cached: false, marketplace: 'forge-flow', version: null, root: null };
  const cache = highestCacheVersion(join(base, marketplace, 'ff'));
  return { cached: true, marketplace, version: cache.version, root: cache.root };
}

function findPiPackage(dir, depth = 0) {
  if (depth > 4) return null;
  const pkg = readJson(join(dir, 'package.json'));
  if (pkg?.name === 'forge-flow') return { version: typeof pkg.version === 'string' ? pkg.version : null, root: dir };
  let entries = [];
  try { entries = readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory() && !e.name.startsWith('.')); }
  catch { return null; }
  for (const entry of entries) {
    const found = findPiPackage(join(dir, entry.name), depth + 1);
    if (found) return found;
  }
  return null;
}

function piState(home = homedir()) {
  const found = findPiPackage(join(home, '.pi/agent/git'));
  return { cached: false, version: found?.version ?? null, root: found?.root ?? null };
}

function agyState(home = homedir()) {
  const dir = join(home, '.gemini/config/plugins/forge-flow');
  const cached = existsSync(dir);
  return { cached, version: cached ? bundleVersion(dir) : null, root: cached ? dir : null };
}

function refreshAgyImportManifest(home, pluginDir) {
  const manifestPath = join(home, '.gemini/config/import_manifest.json');
  if (!existsSync(manifestPath)) return;
  const manifest = readJson(manifestPath);
  if (!manifest || !Array.isArray(manifest.imports)) return;
  const components = ['skills', 'agents', 'rules', 'hooks'].filter(name =>
    name === 'hooks' ? existsSync(join(pluginDir, 'hooks.json'))
      : name === 'skills' ? (existsSync(join(pluginDir, 'skills')) || existsSync(join(pluginDir, 'agy-skills')))
        : existsSync(join(pluginDir, name)));
  const now = new Date().toISOString();
  const entry = manifest.imports.find(item => item && item.name === 'forge-flow');
  if (entry) {
    entry.importedAt = now;
    entry.components = components;
  } else {
    manifest.imports.push({ name: 'forge-flow', source: 'antigravity', importedAt: now, components });
  }
  atomicWrite(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 0o644);
}

// On Windows, running `/ff-update` or `ff update` while Antigravity Desktop is open hits a directory-rename lock
// on `~/.gemini/config/plugins/forge-flow` (`plugin is in use ... Access is denied`). Because the installed plugin
// directory is a git clone, fast-forwarding it in place + running `agy plugin validate` updates cleanly without closing the app.
async function updateAgyInPlace(cwd, config, home, env, deadline) {
  const pluginDir = join(home, '.gemini/config/plugins/forge-flow');
  const repo = updateSettings(config).repo;
  const status = await git(pluginDir, ['status', '--porcelain'], { timeoutMs: 10000, env });
  if (status.exitCode !== 0 || status.stdout.trim()) {
    console.log(`agy: failed: plugin is in use and ${pluginDir} has local changes; close Antigravity or clean the directory and retry`);
    return false;
  }
  const headRes = await git(pluginDir, ['rev-parse', '--verify', 'HEAD'], { timeoutMs: 10000, env });
  const prevHead = headRes.exitCode === 0 ? headRes.stdout.trim() : '';
  if (!prevHead) {
    console.log(`agy: failed: cannot read HEAD in ${pluginDir}`);
    return false;
  }
  const fetched = await git(pluginDir, ['-c', 'credential.interactive=never', 'fetch', '--no-tags', '--', repo, 'HEAD'], {
    timeoutMs: Math.max(1, deadline - Date.now()),
    env,
  });
  if (fetched.exitCode !== 0 || fetched.timedOut || fetched.error) {
    console.log(redactUpdate(`agy: failed at in-place git fetch from ${repo}: ${fetched.error ?? fetched.reason ?? (fetched.stderr.trim() || `exit ${fetched.exitCode}`)}`));
    return false;
  }
  const targetRes = await git(pluginDir, ['rev-parse', '--verify', 'FETCH_HEAD'], { timeoutMs: 10000, env });
  const targetHead = targetRes.exitCode === 0 ? targetRes.stdout.trim() : '';
  if (!targetHead) {
    console.log(`agy: failed: cannot resolve FETCH_HEAD in ${pluginDir}`);
    return false;
  }
  const ancestor = await git(pluginDir, ['merge-base', '--is-ancestor', prevHead, targetHead], { timeoutMs: 10000, env });
  if (ancestor.exitCode !== 0) {
    console.log(redactUpdate(`agy: failed: plugin is in use and ${pluginDir} has diverged from ${repo}; close Antigravity and rerun ff update`));
    return false;
  }
  if (targetHead !== prevHead) {
    const merged = await git(pluginDir, ['merge', '--ff-only', targetHead], { timeoutMs: 15000, env });
    if (merged.exitCode !== 0 || merged.error) {
      console.log(redactUpdate(`agy: failed at in-place fast-forward: ${merged.error ?? merged.stderr.trim()}`));
      return false;
    }
  }
  const validated = await runProcess('agy', ['plugin', 'validate', pluginDir], {
    cwd,
    env,
    timeoutMs: Math.max(1, deadline - Date.now()),
  });
  if (validated.exitCode !== 0 || validated.timedOut || validated.error) {
    if (targetHead !== prevHead) {
      const rb = await git(pluginDir, ['reset', '--keep', prevHead], { timeoutMs: 10000, env });
      if (rb.exitCode !== 0 || rb.error) {
        console.log(redactUpdate(`agy: rollback to ${prevHead.slice(0, 7)} skipped to preserve concurrent local edits (${rb.error ?? rb.stderr.trim()})`));
      }
    }
    console.log(redactUpdate(`agy: failed at "agy plugin validate ${pluginDir}": ${validated.error ?? validated.reason ?? (validated.stderr.trim() || `exit ${validated.exitCode}`)}`));
    return false;
  }
  try { refreshAgyImportManifest(home, pluginDir); } catch {}
  return true;
}

const hosts = [
  {
    name: 'claude',
    state: (home) => claudeState(home),
    list: ['plugin', 'list'],
    matchList: text => {
      const m = /\bff@([\w.-]+)\b(?:\s+v?(\d+\.\d+\.\d+\S*))?/.exec(text);
      return m ? { marketplace: m[1], version: m[2] ?? null } : null;
    },
    commands: (_config, info) => [['plugin', 'marketplace', 'update', info.marketplace], ['plugin', 'update', `ff@${info.marketplace}`]],
    reload: '/reload-plugins or a new session',
  },
  // `codex plugin list` also waits on OpenAI's remote plugin catalog, up to 30 s a request, so a slow link
  // made it miss the 60 s limit. The plugin cache shows the install without the network.
  {
    name: 'codex',
    state: (home, env) => codexState(home, env),
    list: ['plugin', 'list', '--json'],
    matchList: text => {
      const m = /\bff@([\w.-]+)\b/.exec(text);
      return m ? { marketplace: m[1], version: null } : null;
    },
    commands: (_config, info) => [['plugin', 'marketplace', 'upgrade'], ['plugin', 'add', `ff@${info.marketplace}`, '--json']],
    reload: 'restart Codex',
  },
  {
    name: 'pi',
    state: (home) => piState(home),
    list: ['list'],
    matchList: text => (/forge-flow/i.test(text) ? { version: null } : null),
    commands: () => [['update', '--extensions']],
    reload: '/reload or a new session',
  },
  {
    name: 'agy',
    state: (home) => agyState(home),
    list: ['plugin', 'list', '--json'],
    matchList: text => (/"name"\s*:\s*"forge-flow"/.test(text) ? { version: null } : null),
    commands: config => [['plugin', 'install', updateSettings(config).repo]],
    reload: 'a new session',
  },
];

const installedVersion = () => readVersion(currentRoot);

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

function formatVersionSpan(before, after) {
  if (before && after) return before === after ? ` (${after})` : ` (${before} → ${after})`;
  if (after) return ` (${after})`;
  return '';
}

async function updateHost(host, cwd, config, info, home, env) {
  const deadline = Date.now() + updateSettings(config).timeoutMs;
  const commands = host.commands(config, info);
  const childEnv = { ...env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };
  const before = info.version;
  for (const command of commands) {
    const result = await runProcess(host.name, command, { cwd, env: childEnv, timeoutMs: Math.max(1, deadline - Date.now()) });
    if (result.error && /\bENOENT\b/.test(result.error)) { console.log(`${host.name}: not installed; skipped`); return { ok: true, skipped: true }; }
    if (result.exitCode !== 0 || result.timedOut || result.error) {
      const combined = `${result.stdout ?? ''}\n${result.stderr ?? ''}\n${result.error ?? ''}`;
      const agyDir = join(home, '.gemini/config/plugins/forge-flow');
      if (host.name === 'agy' && !result.timedOut && /\bplugin is in use\b|moving the installed plugin\b/i.test(combined) && existsSync(join(agyDir, '.git'))) {
        if (!await updateAgyInPlace(cwd, config, home, childEnv, deadline)) return { ok: false };
        continue;
      }
      console.log(redactUpdate(`${host.name}: failed at "${host.name} ${command.join(' ')}": ${result.error ?? result.reason ?? (result.stderr.trim() || `exit ${result.exitCode}`)}`));
      return { ok: false };
    }
    if (result.stdout.trim()) console.log(redactUpdate(result.stdout.trim()));
  }
  const afterInfo = host.state(home, env);
  const span = formatVersionSpan(before, afterInfo.version);
  console.log(`${host.name}: updated${span}; reload with ${host.reload}`);
  return { ok: true, root: afterInfo.root, version: afterInfo.version };
}

function hasDelegationRule(hostKey, text) {
  if (!text) return false;
  if (hostKey === 'codex') return /\bff[_-](?:light|standard|deep)\b/i.test(text);
  if (hostKey === 'claude') return /\bff-(?:light|standard|deep)\b|ORCHESTRATION\.md/i.test(text);
  if (hostKey === 'agy') return /\bff-(?:light|standard|deep)\b/i.test(text);
  return /^##\s*(?:Delegation|分工)\b/im.test(text);
}

export function syncUserEnvironment(cwd, { root = currentRoot, home = homedir(), env = process.env, check = false, installedHosts = new Set() } = {}) {
  const userConfigPath = join(home, '.ff/config.json');
  const hasUserConfig = existsSync(userConfigPath);
  const userWarnings = [];
  const { config } = readConfig(cwd, home, msg => {
    if (msg.startsWith(userConfigPath)) userWarnings.push(msg.slice(userConfigPath.length + 2));
  });
  const userRoles = config.userRoles ?? config.roles;
  const userAgents = config.userAgents ?? config.agents;
  const userConfig = { ...config, roles: userRoles, agents: userAgents, executors: config.userExecutors ?? config.executors };
  const tracked = rulesFiles(cwd, { home, env });
  const hasUserSetup = hasUserConfig || tracked.some(r => r.scope === 'user') || hasAnyExistingTiers(home, env);

  // 1. Board usage guides (`ff-board.md` beside every existing user rules file)
  if (!check) {
    const guides = installGuide(cwd, { home, env, root });
    if (guides.length) console.log(`board guide: updated ${guides.join(', ')}`);
  } else {
    const source = readText(guideSource(root));
    if (source !== null) {
      const outdated = guideTargets(cwd, { home, env }).filter(target => readText(target) !== source);
      if (outdated.length) console.log(`board guide: ${outdated.length} ${outdated.length === 1 ? 'copy' : 'copies'} behind (${outdated.join(', ')}); ff update refreshes them`);
    }
  }

  // 2. Codex managed read-only agents (`ff_review.toml`, `ff_diagnose.toml`)
  if (userAgents?.sync !== false) {
    const version = readVersion(root);
    const synced = syncAgents({ root, home, env, apply: !check, version });
    if (synced.codex) {
      for (const warning of synced.warnings) console.log(`codex agents: ${warning}`);
      if (!check) {
        const wrote = synced.rows.filter(r => r.action === 'wrote');
        if (wrote.length) console.log(`codex agents: updated ${wrote.map(r => `${r.file}${r.found ? ` (${r.found} → ${version})` : ` (${version})`}`).join(', ')}`);
      } else {
        const pending = synced.rows.filter(r => r.action.startsWith('would'));
        if (pending.length) console.log(`codex agents: ${pending.map(r => `${r.file}${r.found ? ` (${r.found} → ${version})` : ' (missing)'}`).join(', ')}; ff update refreshes them`);
      }
    }
  }

  // 3. Session model tier / delegation files (`ff-light`/`ff-standard`/`ff-deep`, `ff_light`/`ff_standard`/`ff_deep`)
  if (hasUserSetup) {
    const tierHosts = ['claude', 'codex', 'agy'].filter(h => installedHosts.has(h));
    if (tierHosts.length) {
      const preset = inferTierPreset({ home, env, config: userConfig });
      const tiers = syncTierAgents({ home, env, hosts: tierHosts, preset, apply: !check });
      for (const warning of tiers.warnings) console.log(`session tiers: ${warning}`);
      if (!check && tiers.wrote.length) console.log(`session tiers (${preset}): added ${tiers.wrote.join(', ')}`);
      if (check && tiers.wouldCreate.length) console.log(`session tiers (${preset}): ${tiers.wouldCreate.length} missing (${tiers.wouldCreate.join(', ')}); ff update adds them`);
    }
  }

  // 4. User settings (`~/.ff/config.json`) check
  if (hasUserConfig) {
    const rawUser = readJson(userConfigPath);
    const roleNotes = [];
    for (const [role, value] of Object.entries(rawUser?.roles ?? {})) {
      if (!value || value === 'host') continue;
      const reviewing = ['reviewer', 'second', 'consult'].includes(role);
      const resolved = reviewing
        ? resolveReviewer(userConfig, value, { quiet: true, cwd, home, env, persist: !check })
        : resolveBuilder(userConfig, value, { home, env, persist: !check });
      if (resolved.note) roleNotes.push(`${role}=${value} (${resolved.note})`);
    }
    const rolesSummary = ['builder', 'reviewer', 'second', 'fallback', 'consult']
      .filter(k => userRoles[k] && userRoles[k] !== 'host')
      .map(k => `${k}=${userRoles[k]}`)
      .join(', ') || 'host defaults';
    const notes = [...userWarnings, ...roleNotes];
    console.log(`user config: ${userConfigPath} (${rolesSummary}${notes.length ? `; check: ${notes.join('; ')}` : ''})`);
  } else if (hasUserSetup) {
    console.log(`user config: ${userConfigPath} not found (run /ff:setup or /ff-setup to configure unattended roles)`);
  }

  // 5. User & project rules version and missing-section check
  const behind = staleRules(cwd, { home, env });
  if (behind.length) {
    console.log(`rules behind: ${behind.map(f => `${f.label} (rules ${f.version} → ${RULES_VERSION})`).join(', ')} — run ff init --rules or /ff:init to align`);
  }
  const projectMissing = [];
  for (const name of ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md']) {
    const text = readText(join(cwd, name));
    if (!text || !fileRulesVersion(text)) continue;
    const headings = text.split(/\r?\n/).map(line => line.trimEnd());
    const gaps = [];
    if (!headings.includes('## Files and folders')) gaps.push('Files and folders');
    if (!headings.includes('## Notifications')) gaps.push('Notifications');
    if (gaps.length) projectMissing.push(`${name} (missing ${gaps.join(', ')})`);
  }
  if (projectMissing.length) {
    console.log(`project rules missing sections: ${projectMissing.join('; ')} — run ff init --apply or /ff:init`);
  }
  const candidates = userRulesCandidates({ home, env });
  const missingSections = [];
  const existingRuleHosts = new Set();
  for (const candidate of candidates) {
    const text = readText(candidate.path);
    if (text === null) continue;
    existingRuleHosts.add(candidate.host);
    const ver = fileRulesVersion(text);
    if (!ver && !hasUserSetup) continue;
    // `~/.gemini/AGENTS.md` is optional when `~/.gemini/GEMINI.md` already holds Antigravity rules.
    if (candidate.label === '~/.gemini/AGENTS.md' && !ver && existsSync(join(home, '.gemini/GEMINI.md'))) continue;
    const gaps = [];
    if (!hasDelegationRule(candidate.host, text)) gaps.push('Delegation');
    if (!/\bArtifacts\b|fact_publish|Stream Facts/i.test(text)) gaps.push('Artifacts');
    if (!text.includes('ff-board.md')) gaps.push('Board');
    if (gaps.length && (ver > 0 || installedHosts.has(candidate.host))) {
      missingSections.push(`${candidate.label} (missing ${gaps.join(', ')})`);
    }
  }
  if (missingSections.length) {
    console.log(`user rules missing sections: ${missingSections.join('; ')} — align with /ff:init or /ff:setup`);
  }
  if (hasUserSetup) {
    const hostLabels = {};
    for (const c of candidates) if (!hostLabels[c.host]) hostLabels[c.host] = c.label;
    const noRulesFile = [...installedHosts].filter(h => hostLabels[h] && !existingRuleHosts.has(h)).map(h => hostLabels[h]);
    if (noRulesFile.length) {
      console.log(`user rules missing for installed hosts: ${noRulesFile.join(', ')} — add Delegation, Artifacts, and Board via /ff:setup or /ff:init`);
    }
  }
}

function parseUpdateArgs(args) {
  let check = false, syncUser = false;
  const hostsList = new Set();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--check') check = true;
    else if (arg === '--sync-user') syncUser = true;
    else if (arg === '--hosts') {
      const val = args[++i];
      if (val === undefined) throw new Error('usage: ff update [--check]');
      for (const h of val.split(',').map(s => s.trim()).filter(Boolean)) hostsList.add(h);
    } else throw new Error('usage: ff update [--check]');
  }
  return { check, syncUser, hostsList };
}

// Each host has its own updater. One failing never stops the others.
export async function update(args = [], cwd = process.cwd()) {
  const { check, syncUser, hostsList } = parseUpdateArgs(args);
  const home = homedir(), env = process.env;
  if (syncUser) {
    const resolvedHosts = hostsList.size ? hostsList : new Set(hosts.filter(h => h.state(home, env).cached).map(h => h.name));
    syncUserEnvironment(cwd, { root: currentRoot, home, env, check, installedHosts: resolvedHosts });
    return 0;
  }
  const { config } = readConfig(cwd, home);
  if (runIsLive(latestRun(cwd))) console.log('Reminder: ff run is active; reload Forge Flow after it finishes.');
  if (check) await updateStatus(cwd, config);
  let failures = 0;
  const installedHosts = new Set();
  const candidateRoots = [{ version: installedVersion(), root: currentRoot }];

  for (const host of hosts) {
    const info = host.state(home, env);
    if (info.cached) {
      if (check) {
        installedHosts.add(host.name);
        console.log(`${host.name}: installed${info.version ? ` (${info.version})` : ''}; ff update refreshes it`);
      } else {
        const res = await updateHost(host, cwd, config, info, home, env);
        if (!res.skipped) installedHosts.add(host.name);
        if (!res.ok) failures++;
        else if (res.root && res.version) candidateRoots.push({ version: res.version, root: res.root });
      }
      continue;
    }
    const list = await runProcess(host.name, host.list, { cwd, timeoutMs: 60000 });
    if (list.error && /\bENOENT\b/.test(list.error)) { console.log(`${host.name}: not installed; skipped`); continue; }
    if (list.exitCode !== 0 || list.error || list.timedOut) {
      const why = list.timedOut ? 'did not answer in 60 s' : `${host.name} ${host.list.join(' ')} failed (exit ${list.exitCode}): ${(list.stderr || list.error || '').trim().split('\n')[0].slice(0, 160)}`;
      console.log(`${host.name}: skipped; ${why}`);
      continue;
    }
    const matched = host.matchList(list.stdout);
    if (!matched) { console.log(`${host.name}: Forge Flow not installed; skipped`); continue; }
    installedHosts.add(host.name);
    const mergedInfo = { ...info, ...matched, marketplace: matched.marketplace ?? info.marketplace, version: info.version ?? matched.version };
    if (check) {
      console.log(`${host.name}: installed${mergedInfo.version ? ` (${mergedInfo.version})` : ''}; ff update refreshes it`);
      continue;
    }
    const res = await updateHost(host, cwd, config, mergedInfo, home, env);
    if (!res.ok) failures++;
    else if (res.root && res.version) candidateRoots.push({ version: res.version, root: res.root });
  }

  // Re-exec the newly installed CLI when an updated host bundle on disk is newer than this running process,
  // so new board guides, Codex agents, session tiers, and RULES_VERSION checks take effect immediately.
  let newest = candidateRoots[0];
  for (const item of candidateRoots.slice(1)) {
    if (existsSync(join(item.root, 'cli/ff.mjs')) && compareVer(item.version, newest.version) > 0) newest = item;
  }
  if (!check && newest.root !== currentRoot) {
    const child = await runProcess(process.execPath, [
      join(newest.root, 'cli/ff.mjs'),
      'update',
      '--sync-user',
      '--hosts',
      [...installedHosts].join(','),
    ], { cwd, env, timeoutMs: 30000 });
    if (child.stdout.trim()) console.log(redactUpdate(child.stdout.trim()));
    if (child.exitCode === 0 && !child.error && !child.timedOut) {
      return failures ? 1 : 0;
    }
    const why = child.error ?? child.reason ?? (child.stderr.trim() || `exit ${child.exitCode}`);
    console.log(redactUpdate(`user sync: new CLI (${newest.version}) failed (${why}); falling back to current copy`));
    failures++;
  }
  syncUserEnvironment(cwd, { home, env, check, installedHosts });
  return failures ? 1 : 0;
}
