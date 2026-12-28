// The board's usage guide lives in the plugin (skills/board/GUIDE.md); a copy sits next to each user rules file,
// so agents on every host find it beside the short Board rule. The new version of the plugin refreshes the copy
// itself, because ff update runs the old code.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWrite } from './fsx.mjs';
import { userRulesCandidates } from './rules.mjs';

export const GUIDE_NAME = 'ff-board.md';
const pluginRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const guideSource = (root = pluginRoot) => join(root, 'skills', 'board', 'GUIDE.md');
const readText = path => { try { return readFileSync(path, 'utf8'); } catch { return null; } };

// Next to each user rules file that exists, with or without Forge Flow sections in it.
export const guideTargets = (cwd, { home = homedir(), env = process.env } = {}) =>
  [...new Set(userRulesCandidates({ home, env }).filter(file => readText(file.path) !== null).map(file => join(dirname(file.path), GUIDE_NAME)))];

// Writes the guide where it is missing or differs; returns what was written. Never touches other files.
export function installGuide(cwd = process.cwd(), { home = homedir(), env = process.env, root = pluginRoot } = {}) {
  const text = readText(guideSource(root));
  if (text === null) return [];
  const written = [];
  for (const target of guideTargets(cwd, { home, env })) {
    if (readText(target) === text) continue;
    atomicWrite(target, text);
    written.push(target);
  }
  return written;
}
