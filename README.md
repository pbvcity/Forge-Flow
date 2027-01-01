# Forge Flow

An engineering workflow for coding agents. Models make the judgments and tools keep the facts true. A one-line fix takes no ceremony, and a plan can run overnight with nobody watching.

[中文说明](README.zh-CN.md)

Forge Flow runs on Antigravity, Claude Code, Codex, and Pi, with whichever models you have. It needs no account or server. MIT licensed.

## Install

**Antigravity**

```
agy plugin install https://github.com/pbvcity/Forge-Flow
```

**Claude Code**

```
claude plugin marketplace add pbvcity/Forge-Flow
claude plugin install ff@forge-flow
```

**Codex**

```
codex plugin marketplace add pbvcity/Forge-Flow
codex plugin add ff@forge-flow
```

**Pi**

```
pi install git:github.com/pbvcity/Forge-Flow
```

The command-line tool needs Node 22 or newer. Then run setup once. It finds your tools and models, writes `~/.ff/config.json`, and offers model tiers for sub-agents, so routine work goes to a cheaper model and reviews to a stronger one. It keeps tiers you already have.

| Claude Code | Codex | Antigravity | Pi |
|---|---|---|---|
| `/ff:setup` | `$ff:setup` | `/ff-setup` | `/ff-setup` |

On Antigravity, `/ff-<skill>` appears in the slash-command menu, and `/ff:<skill>` or `$ff:<skill>` prefix routing also works in chat (for example, `/ff:setup` or `$ff:setup`).

Then, in each project where you will use Forge Flow, run init from your agent (`/ff:init`, `$ff:init`, or `/ff-init`), or `ff init` in a terminal. It previews the folders and the rules-file sections it would add, then adds them once you agree.

If an agent is installing this for you: when the install succeeds, run setup together with the user, then offer init in the project they work in.

## Use

Start with `go` and describe what you want. It picks how much process the work needs.

For unattended plans, `roles.fallback` takes over only after a provider limit; a failed attempt is diagnosed and retried by the same builder. An optional `Executor:` task line selects its builder. Reports name the executor used; see [CLI configuration](cli/README.md#whole-plans).

| Claude Code | Codex | Antigravity | Pi | What it does |
|---|---|---|---|---|
| `/ff:go` | `$ff:go` | `/ff-go` | `/ff-go` | Default entry. Sizes the task and takes it from there. |
| `/ff:plan` | `$ff:plan` | `/ff-plan` | `/ff-plan` | Writes a plan with tasks and acceptance commands. |
| `/ff:build` | `$ff:build` | `/ff-build` | `/ff-build` | Implements, verifies, and closes out. |
| `/ff:review` | `$ff:review` | `/ff-review` | `/ff-review` | Reviews a change for real loss, with bounded rounds. |
| `/ff:auto` | `$ff:auto` | `/ff-auto` | `/ff-auto` | Runs a whole plan unattended. |
| `/ff:design` | `$ff:design` | `/ff-design` | `/ff-design` | Builds several comps, picks one by side-by-side review, refines it, then records the design system. |
| `/ff:council` | `$ff:council` | `/ff-council` | `/ff-council` | Asks several model families about a hard decision. |
| `/ff:init` | `$ff:init` | `/ff-init` | `/ff-init` | Prepares a project: folders and the rules-file sections, previewed first. |
| `/ff:cleanup` | `$ff:cleanup` | `/ff-cleanup` | `/ff-cleanup` | Removes merged worktrees and branches and expired records; lists the rest for you. |
| `/ff:update` | `$ff:update` | `/ff-update` | `/ff-update` | Updates through each host's own updater. |

## Read-only agents

The plugin ships two read-only sub-agents for the main session to call: `ff-review` reads a diff or patch and ends with `VERDICT: PASS` or `VERDICT: FAIL`; `ff-diagnose` reads a failed attempt and ends with `DIAGNOSIS: SLIP`, `ENVIRONMENT`, `SPEC`, or `UNCLEAR`. Both follow the playbook and can only read, grep, and glob.

- **Antigravity** loads them from the plugin's root `agents/` directory as `ff-review` and `ff-diagnose` (`model: pro`, `tools: [read_file, send_message]`, `commandExecutionPolicy: off`, `inheritMcp: false`), so writes, commands, and MCP are disabled by the host.
- **Claude Code** loads them from the plugin as `ff:ff-review` and `ff:ff-diagnose`. After a plugin update they appear in a new session or after `/reload-plugins`.
- **Codex** cannot load agents from a plugin, so `ff run`, `ff review`, and `ff doctor` write `ff_review` and `ff_diagnose` into `~/.codex/agents/` when `~/.codex` exists; `ff agents` previews and `ff agents --apply` writes them. A file you edit (first marker line removed) is left alone. Codex agents inherit the session's permissions, so read-only there is an instruction, not an enforcement: a review that must be enforced read-only still goes through `ff review`. Set `agents.sync` to `false` to turn the automatic sync off.

## How it decides

- **Process fits the work.** Risk tiers decide how carefully work is verified. A micro change skips the workflow, and walking it is never the goal.
- **It stops at the real lines.** Going live, spending money, irreversible action on real data, a direction that could waste much of the work, and things only you have. Everything else moves on its own.
- **Business details are never silent.** In development, Forge Flow picks a marked provisional value, records it in `DECISIONS.md`, and keeps going. You confirm each one before anything goes live. An unanswered item holds only that item.
- **Failure is never reported as success.** The tool runs acceptance itself, and only the tool ticks a task.

## Unattended runs

`/ff:auto` runs a plan one task at a time, each in a clean process, on its own branch.

- Each passing task is a commit. A failed task's work is kept on a branch, and the next task starts clean.
- A stuck task goes to a clean lead process, which may narrow or split it. Every change to the plan is listed, and changed acceptance means the result needs your review.
- A provider limit pauses the run. It does not fail your tasks.
- No-output limits are per executor (`idleMinutes`): Codex defaults to 10 minutes; Antigravity (`agy`), Claude, and Pi are unlimited. A silent process is killed and retried once per attempt; a silent reviewer is failed without a verdict.
- Contract and high-risk tasks are reviewed. Routine tasks are not, so read those commits. Runs list tasks that finished without review.
- It never pushes, merges, or goes live. You get a report in the morning.

This needs a command-line builder. Setup configures `agy`, `claude`, `codex`, a Pi model, or `opencode:<provider>/<model>`. An Antigravity role can use `agy:<family|slug>[:<effort>]`: family aliases `neon`, `carbon`, `helium`, `hydrogen`, and `argon` default to `high` effort; `orchestrator`, `orchestrator-neon`, and `orchestrator-carbon` take no effort; and full slugs from `agy models` pass an optional explicit `--effort`. A Codex role can name a model family, such as `codex:sol`, to always run the newest model of that family Codex lists; a full name such as `codex:gpt-6.2-sol` pins one. Antigravity and OpenCode also support enforced read-only reviews; see [setup](skills/setup/SKILL.md). When a host starts from a desktop icon or an editor with a short PATH, ff also looks in common install folders such as npm, nvm, Volta, `~/.local/bin`, and `~/.gemini/antigravity/bin`, after everything already on PATH. Set `FF_EXTRA_PATH=0` to use PATH as it is.

Use `ff wait [--timeout-min <n>]` as a host background task to wake the session when the latest run ends. It prints the status and summary path: exit 0 means complete, 1 means another ending or no run, and 3 means timeout. Without host background tasks, check `ff status` in a later session.

A run can be stopped with `ff stop`, which saves unfinished work on a branch. `ff wait` blocks until a run ends. `ff cleanup` previews and removes old run records.

## Notifications

Keep dated later checks in root `FOLLOWUPS.md`: `- [ ] YYYY-MM-DD What to check. Evidence: <command or where to look>`. `ff status` shows due items; `ff followups` lists all open items and reports malformed lines. Gather and report the evidence, then tick the item. With notifications enabled, SessionStart sends one due reminder per repository per local day. See [follow-ups](cli/README.md#follow-ups).

Forge Flow can tell you when work ends, by webhook, Telegram, or both. Nothing is sent until you configure it. Create `~/.ff/notify.env`:

```
FF_TELEGRAM_BOT_TOKEN=<bot token>
FF_TELEGRAM_CHAT_ID=<chat id>
FF_NOTIFY_WEBHOOK=<url>
FF_NOTIFY_LANG=en
```

Set either channel or both. `ff notify --test` sends a test message. `FF_NOTIFY_LANG` also takes `zh`.

Notices start with the project and machine, such as `shop @ laptop: Finished`. A turn ending is not a notice by itself: the agent decides. It ends a final reply with `<!-- ff-done -->` when the work you asked for is finished, or `<!-- ff-await -->` when it needs you, and writes neither on progress reports. Markers and notices are for when you have stepped away: in a live exchange, a quick answer, or a small change you are watching, it writes no marker and sends nothing, and it writes one when the turn ran long or ends a long or multi-step task. A turn woken by a heartbeat or a background task is not a new request, so it writes each marker once and does not repeat `<!-- ff-await -->` until you reply. To reach you mid-work, for example from a heartbeat, it runs `ff notify send "<text>"`, with `--await` when you must answer, and only when something changed since its last notice. If a run's controller dies, it is reported when a session next starts in that project. Each send attempt is logged to `~/.ff/notify-log.jsonl`, keeping the last 200 attempts with no message text or secrets.

| When | Claude Code | Codex | Antigravity | Pi |
|---|---|---|---|---|
| `ff run --all` ends, cannot start, or pauses on a provider limit | Yes | Yes | Yes | Yes |
| During `ff run --all`: a task is stuck, or a phase finishes, or a task outside any phase finishes | Yes | Yes | Yes | Yes |
| The agent marks a reply done or waiting for you | Yes | Yes | Yes | Yes |
| The agent runs `ff notify send` | Yes | Yes | Yes | Yes |
| A turn ends in an API failure | Yes | No | Yes | Yes |
| A permission dialog in the main session needs you | Yes | No | No | No |

Each permission dialog sends one message. Only a session you are using sends anything: sub-agents, headless runs such as `claude -p` or `codex exec`, and processes ff starts (including headless `agy` runs) stay silent, and so do requests approved automatically. `ff notify send` is the exception: it sends whenever the agent runs it. Text is cut short and known secret patterns are hidden. A failed send never affects the work. Codex runs plugin hooks only after you trust them once with `/hooks`.

## Board

A board is one private Stream Facts (default) or claude.ai page per project where you answer what blocks the work, confirm provisional values, read notices, and send notes to the sessions working on it, from a phone too. The board is opt-in: ask to use it, run `/ff:board` (`$ff:board`, `/ff-board`), or say yes when the init skill offers one, in any interactive session connected to the `stream` MCP (Antigravity, Claude Code, Codex, or Pi) or in a Claude Code session with artifacts enabled. Nothing creates a board without your yes. The link is saved in `planning/board.json`. Once that file is committed, every machine that pulls the repository uses the same board.

Cards sit in four areas: blocking (work waits on your answer), to confirm (agents continue with a provisional value until you confirm; nothing goes live before that), for your information, and broadcasts between sessions. A card groups the decisions you can make together, such as all the audio settings of one module, and each question offers choices, yes or no, free text, or an acknowledgement.

Any host and any process queues cards with `ff board post`, or lets Forge Flow write them: `ff board from-decisions` turns open `DECISIONS.md` items into cards to confirm, `ff board from-plan` turns the plan's "Needs a person" and "Direction choices" into cards with the options and recommendation filled in, and `ff board apply` writes your answers back to those lines and ticks what you agreed to. With a Stream Facts board, any host session connected to the `stream` MCP publishes the `.tar.gz` page bundle, pushes queued cards, collects your answers, writes them back to `DECISIONS.md`, the plan, or `FOLLOWUPS.md`, and updates `ff board progress` directly in-session. Existing `https://claude.ai/...` links in `planning/board.json` continue to route automatically through `claude-artifacts` in Claude Code (and `ff board migrate --to stream` moves active cards and progress to Stream Facts when you want cross-host relay). Headless runs such as `ff run` and `claude -p`, or sessions without the board's MCP, queue cards locally and read collected answers with `ff board replies` until a connected session relays them. For a project with a board, `ff status` adds a board line and the SessionStart hook tells a new session when cards or answers are waiting. `ff doctor` reports the board file if it exists.

When the project has a board, `ff run --all` posts its own cards: a run that ends unfinished or cannot start is blocking; the first provider-limit pause of a run, a stop, and a finished phase are for your information; each task in the summary's "Needs your look" becomes a card to confirm, one acknowledgement per line. Phase cards come from tasks the parent run finishes itself, not from tasks finished inside parallel lanes, which post only their provider-limit pause. While the project has a board, notices end with its link.

Writing to the board follows the host's MCP permission settings, and relays batch their writes (`fact_publish` on Stream Facts, `db_write` on `claude-artifacts`). An answer is taken in only when it belongs to a card this machine sent and its value is one of the card's own choices. The board cannot tell your answers from writes an agent makes in your name, so that check stops values outside the card, not a forged answer within it. Agents treat only what you write on the page as instructions: your answers, and your broadcasts to the sessions you address, so one rule posted once reaches every session. A broadcast from another session is information; the same caveat applies, since a write in your name cannot be told from yours. Keep secrets off the board. Cards are written in the language you use with the agent; the page's own labels switch between 中 and EN at the top, defaulting to the board's language. A usage guide, `ff-board.md`, sits beside your user rules file (`~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`, `~/.pi/agent/AGENTS.md`, `~/.gemini/GEMINI.md`, or `~/.gemini/AGENTS.md`) and is refreshed by each new version on its first session; `ff board guide --install` refreshes it by hand. See [board](cli/README.md#board) for the commands.

## Protect the main branch

```
ff protect
```

Run it once in each repository. It installs a git `commit-msg` hook that refuses commits on `main`, `master`, and the origin default branch, in every worktree and from every tool. With a relative `core.hooksPath`, it covers only the worktree you ran it in, and it says so. Messages starting with `docs:` or `docs(`, and merge commits, still pass. `FF_ALLOW_MAIN=1 git commit ...` overrides it once.

Add a branch with `--branch <name>`. `--status` shows the state, and `--remove` takes it out. A local hook is a safety net, and `--no-verify` skips it. For a rule nobody can skip, also turn on branch protection on your git host.

## Project layout

```
ff init            # preview
ff init --apply    # create what is missing
```

`init` sets up `docs/`, a `planning/` folder for plans, decisions, and follow-ups, and a git-ignored `temp/` sorted into `scripts/`, `logs/`, `scratch/`, `snapshots/`, and `backups/`. It appends short "Files and folders" and "Notifications" sections to `AGENTS.md` (or an existing `CLAUDE.md`), adding only the ones missing, so rerunning it in an older project adds the notice rule. It keeps names a project already uses, such as `temp-ignore/`. Worktrees live beside the repository in `../<repo>-worktree/`.

`ff docs` lists docs that may need an update for the files you changed. Mark a doc with `Covers: <glob>` near its top to link it to code.

`ff wt new <slug>` creates a worktree from the latest main branch, and `ff wt clean` removes merged ones, squash merges included, after archiving ignored files.

## Parallel runs

`ff run --all --lanes 2` runs tasks with disjoint `Files:` in separate worktrees at once, merges them back one at a time, reruns their acceptance after each merge, and sends conflicts to a serial pass. `--dry-run --lanes 2` previews the grouping. Tasks without `Files:`, high-risk tasks, and tasks touching repository-wide files run serially.

## Cleanup

Run `ff cleanup` to preview old run, review, and council records and merged local `ff/*` branches. Add `--apply` to delete them. Records keep the newest 20 per directory and must be older than 30 days; override with `--keep`, `--days`, or `cleanup: { keep, days }` in config. Active runs, backup names, and unmerged branches are kept. See [CLI cleanup](cli/README.md#cleanup).

## Models

| Families you have | How work divides |
|---|---|
| One | One model builds and a clean process reviews. Reports say there was no independent review. |
| Two | One builds and the other adds a second read. |
| Three or more | The same, with a third reader on high-risk work. |

A missing model downgrades the workflow and never blocks it. On Antigravity and Pi, one tool reaches multiple models, so a role can name a model directly (such as `agy:neon:high`), and pairing Antigravity with Codex gives a natural dual-family setup.

## Your rules

Project settings go in `.ff/config.json`, which overrides `~/.ff/config.json` for roles and builders. Review and council use only built-in executors and executor definitions from `~/.ff/config.json`; project `executors` cannot change the commands or arguments they run. A member defined only in the project is reported as absent with migration instructions. `ff doctor` lists those project definitions and their scope.

ff does not take review or council commands and arguments from repository configuration. Reviewers stay read-only. Antigravity (`agy`) reviewers run with a temporary `0600` `--settings` file setting `toolPermission: "request-review"`, allowing `read_file(...)` only for the review worktree and review inputs, and denying file writes, commands, MCP, and URL access (`write_file(*)`, `edit_file(*)`, `command(*)`, `run_command(*)`, `mcp(*)`, `execute_url(*)`, `download_url(*)`, `read_url(*)`), removed when the review ends. Claude reviewers run with `--restricted --tools Read,Grep,Glob,Bash --permission-mode dontAsk --strict-mcp-config`: they can run read-only commands such as `git log`, `git show`, `git blame`, and `git diff`, anything that would need approval (writes, redirection) is denied, and no user, project, or local settings, hooks, or MCP servers load. Only your `model`, `effortLevel`, `env`, and login helper settings (`apiKeyHelper`, `awsAuthRefresh`, `awsCredentialExport`, `gcpAuthRefresh`, `proxyAuthHelper`) are carried over, from your settings and any `--settings` in the executor command; permissions, hooks, plugins, and MCP servers never are. A Claude Code without `--restricted` is rerun with file tools only. Codex reviewers run in its read-only sandbox. Pi reviewers run with other extensions disabled, file tools, and ff's `git_read` tool, which runs only allowlisted read-only git commands without a shell. OpenCode reviewers keep file tools only. User-configured `reviewArgs` still take priority. Antigravity, OpenCode, Pi, Codex, and other reviewer tools may still load repository project configuration, plugins, or extensions themselves, so inspect the repository for these files before reviewing untrusted code. This does not make `ff run` safe in an untrusted repository: project builders and the plan's `Accept:` commands still execute. Your own rules go in `~/.ff/my-rules.md`. See [cli/README.md](cli/README.md) for the tool.

## Update

Run `/ff:update`, or use your host's own plugin update. An update does not change the Forge Flow rules copied into your rules files, which agents often translate or adapt: when a new session says they are behind, or `ff doctor` shows an older `Rules version`, run `/ff:init` in that project. It compares meaning in any language, shows the edits, and changes nothing until you agree. Releases are tagged, so you can always pin an earlier one.

## License

[MIT](LICENSE)
