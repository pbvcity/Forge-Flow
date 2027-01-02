---
name: update
description: Updates Forge Flow sources and caches across installed hosts, syncs user-level board guides, Codex agents, and missing delegation tier files, checks ~/.ff/config.json, and aligns user and project rules. Use when the user asks to update or upgrade Forge Flow, or to check for a new version.
---

# update

Follow `../../playbook/default.md` (relative to this skill's directory). Updating Forge Flow covers both the host plugin bundles (marketplaces and caches) and the user-level environment (`~/.ff/config.json`, `ff-board.md`, Codex read-only agents, session delegation tier files, and user/project rules).

## 1. Run `ff update`

```
node <this skill's directory>/../../cli/ff.mjs update
```

It finds every host where Forge Flow is installed, updates each host's install source and versioned cache (one host failing does not stop the others), and when an updated host bundle on disk is newer than the running process, re-execs `update --sync-user` from that newest CLI copy so the new version's own user-directory sync and checks run immediately:

- **Host sources and caches:** updates Claude Code (`marketplace update` + `plugin update`), Codex (`marketplace upgrade` + `plugin add`), Pi (`pi list` check + `pi update --extensions`), and Antigravity (`agy plugin install <update.repo>`, falling back automatically on Windows when a live Antigravity session holds `~/.gemini/config/plugins/forge-flow` open to a clean `git merge --ff-only` + `agy plugin validate` + `import_manifest.json` refresh).
- **Managed user files:** refreshes `ff-board.md` beside every existing user rules file, updates `~/.codex/agents/ff_review.toml` and `ff_diagnose.toml` (`CODEX_HOME` honored), and creates any missing session delegation tier files (`ff-light` / `ff-standard` / `ff-deep` on Claude Code and Antigravity; `ff_light` / `ff_standard` / `ff_deep` on Codex) for installed hosts when user setup is present, preserving existing tier files, symlinks, and custom schemes untouched.
- **User settings and rules inspection:** checks `~/.ff/config.json` roles and warnings (ignoring project `.ff/config.json` overrides), reports any user or project rules files that are behind `RULES_VERSION`, and flags user rules missing `Delegation`, `Artifacts`, or `Board` sections as well as initialized project rules missing `Files and folders` or `Notifications`.

If a `ff run` is active, mention it and continue; state files only gain fields, so active runs keep working.

## 2. Without the tool

If `ff update` is missing or fails on a host, run that host's commands by hand, report any failure, and move on to the next.

| Host | Commands | Takes effect |
|---|---|---|
| Antigravity | `agy plugin install <update.repo>` (from `~/.ff/config.json`, default `https://github.com/pbvcity/Forge-Flow.git`; ignore project `.ff/config.json` and never print URL credentials; if Windows reports `plugin is in use` on a clean `.git` clone at `~/.gemini/config/plugins/forge-flow`, fast-forward it from `<update.repo>` and run `agy plugin validate`) | A new session |
| Claude Code | `claude plugin marketplace update <marketplace>`, then `claude plugin update ff@<marketplace>` | `/reload-plugins` or a new session |
| Codex | `codex plugin marketplace upgrade`, then `codex plugin add ff@<marketplace> --json` | Restart Codex |
| Pi | `pi update --extensions` | `/reload` or a new session |

Leave other plugins and marketplaces alone.

## 3. Check user settings, delegation tiers, and rules now

Do not defer user-level checks until after a reload: the newly updated CLI already sits on disk (`~/.gemini/config/plugins/forge-flow/cli/ff.mjs`, the newest `~/.claude/plugins/cache/<marketplace>/ff/<version>/cli/ff.mjs`, `$CODEX_HOME/plugins/cache/<marketplace>/ff/<version>/cli/ff.mjs`, or `~/.pi/agent/git/.../cli/ff.mjs`). Use that newest `cli/ff.mjs` (`<new-ff>`) right now:

1. **User settings (`~/.ff/config.json`) and delegation tiers:**
   - If `ff update` reported `~/.ff/config.json` missing, role warnings, or if the machine has no user setup yet (`ff update` printed no `user config:` line), run `node <new-ff> doctor` and `node <new-ff> agents --tiers`, and offer the `setup` skill's role or tier additions (asking lower cost vs quality if no tier preset exists yet; never overwrite existing user settings or custom tier files).
2. **User and project rules alignment:**
   - When `ff update` prints `rules behind:`, `project rules missing sections:`, `user rules missing sections:`, or `user rules missing for installed hosts:` (or check `node <new-ff> init --rules` directly), follow `init` step 3 **immediately in this turn**:
     - Read each behind or incomplete rules file (`~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`, `~/.pi/agent/AGENTS.md`, `~/.gemini/GEMINI.md`, `~/.gemini/AGENTS.md`, and project `AGENTS.md` / `CLAUDE.md` / `GEMINI.md`).
     - Compare meaning in the file's own language, propose the exact edits (`Delegation`, `Artifacts`, `Board`, or project `Files and folders` / `Notifications`) while keeping everything the user added, apply only what the user agrees to, mark with `node <new-ff> init --rules --mark <file>`, and refresh `ff-board.md` with `node <new-ff> board guide --install`.

## 4. Report

Report for each installed host: version before and version after, source/cache status, user files synced (`ff-board.md`, Codex read-only agents, session delegation tiers), `~/.ff/config.json` status, user/project rules alignment status, and whether a reload or restart is needed. Bad releases are undone by installing an earlier tag, not by rollback code here.
