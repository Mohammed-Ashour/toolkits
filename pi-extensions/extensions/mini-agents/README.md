# Mini-agents

Named background agents for Pi. Your main agent can create and manage them directly with `mini_agents`. You get the same UI controls whether you or the model starts them. No added dependencies.

## Use

Install this extension, then `/reload` or restart Pi.

```text
/mini-agents review: skipper review the current uncommitted changes
/mini-agents --context none retries: check whether the retry logic is safe
/mini-agents --skills review ops: review the alerting changes
/mini-agents --pr review: deep review https://github.com/owner/project/pull/368
/mini-agents --web sources: compare pytest fixture scopes, cite primary sources
/mini-agents --write --context conversation parser: add the parser tests we discussed
/mini-agents --worktree lexer: fix the lexer's unicode handling
/mini-agents apply 2
/mini-agents discard 2
/mini-agents list
/mini-agents peek 1
/mini-agents message 1 also check validation failures
/mini-agents reply 1 use the existing fixtures
/mini-agents stop 1
/mini-agents config
```

Give each agent a name and purpose, separated by a colon. For an independent view, start an agent with `--context none`, so it sees only the code and its task.

Options:
- Read-only by default, with file reads, Git diffs, GitHub evidence and `ask_user`.
- `--context none|project|conversation` and `--skills a,b`: see Context and skills.
- `--write` adds the parent's callable tools through its live permission checks. Manual starts ask for confirmation.
- `--worktree` is `--write` in its own Git worktree and branch, so several writers can run at once. See Parallel writers.
- `--web` loads installed `pi-web-access` tools.
- `--pr` saves and verifies a committed PR snapshot, then adds pinned head/base file reads. Include a PR URL, PR number, or "current PR" in the purpose. Without this option, no automatic PR snapshot is fetched.

A child that reads the same file range again while the file is unchanged gets a one-line pointer to its earlier result instead of a second copy (a cut-off read's pointer names the offset to continue from), so long reviews don't refill their context with files they already have.

## Context and skills

**Context** sets what an agent starts with besides its task and the launch checkout:

- `none`: nothing else. No AGENTS.md, no skills, no conversation, so it forms its own view from the code. Writers can't use it.
- `project` (default): the project's AGENTS.md files and the skills you name.
- `conversation`: `project` plus the latest 60k characters of your conversation, without tool output.

**Skills** are opt-in: name the ones an agent may use (`--skills review,html`, or `skills: ["review"]`), or `*` for all. An unknown name fails the start. Writers also inherit the parent's effective instructions and settings.

## UI and controls

Above the editor, each live agent, and each agent waiting on a question, gets one line. A finished agent leaves the widget as soon as it finishes; its result stays in the chat and the dashboard still lists it. With no agents left, the widget is removed:

```text
mini-agents · 2 running · 1 asking · ↓63K · $0.33 · ctrl+\ dashboard
◐ #4 auth-review · 1m12s · ↓38K · reading session.ts
◑ #5 auth-sec · 58s · ↓21K · searching "verifyToken"
? #6 docs-check · 31s · ↓4.0K · asks: Is the README or AGENTS.md authoritative?
```

The glyph shows state: a spinner while running, `✓` done, `✗` failed, `■` cancelled, `?` waiting for a reply, `‖` interrupted by a restart. `↓38K` is the agent's output tokens. The header with totals appears when two or more agents are live. The model shows in a row only after a retry moved the run, as `↻ model`; the model, thinking level and cost are in the dashboard. Lines are cut to the terminal width, and the activity shortens first. The widget never takes more than a third of the terminal height (at least one line). When agents don't fit, the last line reads `+k more · ctrl+\`.

- `/mini-agents` with no arguments always opens the dashboard, even with no agents yet. `Ctrl+\` opens it from anywhere. Its header totals active agents, output tokens and cost. Live agents come first, and a finished agent shows its stated confidence. The selected agent's details show beside the list in terminals at least 100 columns wide, and below it otherwise: model and thinking level, any retry, context and skills, purpose, turns and timings, cost, and its latest log lines, answer, question or stop reason. It redraws each second only while an agent is live. `↑`/`↓` select, `Enter` opens the full log, `m` sends a message (on an interrupted agent, resumes it), `r` replies to a pending question, `s` stops the selected agent, `a` applies and `d` discards (after confirmation) a worktree agent's branch, `x` stops all active agents after confirmation, and `Esc` or `q` closes it. The footer lists only the keys that apply to the selected agent. `r` appears only when it has a question, `s` only while it is running or waiting, and `a` and `d` only for a worktree agent, whose details also show `worktree <branch>`. Pressing a key that does not apply shows a short notice. `m` on an agent that cannot take messages shows the reason at once without opening the input. Actions return to the dashboard on the same agent. Start agents with `/mini-agents name: purpose`.
- `/mini-agents peek [id]` shows the last eight log lines in a live panel. Without an ID, pick an agent. Completed agents can still be inspected.
- `/mini-agents peek close` closes the panel without stopping the agent.
- `/mini-agents peek log [id]` opens the full retained scrollable log. Arrows/PgUp/PgDn scroll, End follows, Esc or `q` closes.
- `/mini-agents message <id> <text>` queues a message after current work or resumes a completed agent's existing conversation. If it is waiting for an answer, the message answers that question instead.
- `/mini-agents reply <id> [answer]` answers a pending question, prompting for text if omitted. Questions notify the user and appear in the parent conversation without opening a modal.
- `/mini-agents stop [id]` cancels work and closes the child's session. Without an ID, pick an agent. `stop all` closes all agents. Cancellation does not undo edits. On a finished agent it only closes the session and keeps its done or failed state. The dashboard's `s` never closes a finished agent, so follow-ups still work there.
- `/mini-agents apply <id>` and `/mini-agents discard <id>` apply or discard a finished worktree agent's branch. See Parallel writers.
- `/mini-agents help` shows syntax. Subcommands and flags autocomplete.
- `/mini-agents config` opens the settings panel: model, routing, budget, free models, thinking per tier and blocked models. Every change is saved at once. See Settings below.

The widget and dashboard never take keyboard input unless the dashboard or a panel is open. They update about once a second while agents run. Agents starting, finishing or asking redraw at once; activity, token and cost changes redraw at most four times a second, and only when the line would change. Outside the terminal UI (print or RPC mode) they are not shown.

Results and questions appear in the parent chat as cards, without triggering a model turn. A long answer is collapsed to eight lines; Pi's expand key (`ctrl+o` by default) shows all of it. A finished run gets no extra toast; one that failed or was cancelled does. After a restart, one notice lists the interrupted agents. Each result leads with a one-line header, such as `✓ #2 review · 1m40s · ↓52K · $0.31 · gpt-6.2-sol · confidence high`, and `✗` for failures. Under it comes the child's answer, trimmed to about 1,500 characters at a paragraph or line break; when trimmed it ends with `…full report: <path>`. The full report stays in `results.md`. Chat notices enter the model's context, so when a pending `wait` is already returning the result or question, the chat shows only the header and report path, and the question notice only points to the wait result. The main model can call `wait` or `status`. Completed agents retain their conversation until stopped, the parent closes, or 50 newer agents finish. Failed or stopped agents cannot resume; start another one. Agents dropped this way are reported as unknown IDs by `status`; their report files remain on disk.

## Model tool

One model-only tool, `mini_agents`, supports start, wait, list, status, message, stop, apply and discard:

```json
{"action":"start","name":"coverage","purpose":"Check parser scenario coverage","context":"conversation"}
{"action":"start","agents":[{"name":"auth","purpose":"Review the token refresh path","context":"none"},{"name":"auth-sec","purpose":"Review the token refresh path","skills":["security-best-practices"]}]}
{"action":"start","agents":[{"name":"docs","purpose":"Check README claims"},{"name":"tests","purpose":"List test gaps"}]}
{"action":"wait","ids":[1,2],"timeoutSeconds":300}
{"action":"wait","ids":[1,2],"until":"any"}
{"action":"start","name":"lookup","purpose":"Find where retries are configured","model":"openai-codex/gpt-6-luna","thinking":"low"}
{"action":"start","name":"builder","purpose":"Add parser tests","readOnly":false,"tools":["read","edit","write","bash"]}
{"action":"start","agents":[{"name":"lexer","purpose":"Fix the lexer","readOnly":false,"isolation":"worktree"},{"name":"docs","purpose":"Update the docs","readOnly":false,"isolation":"worktree"}]}
{"action":"apply","id":2}
{"action":"discard","id":2}
{"action":"list"}
{"action":"status","id":1}
{"action":"message","id":1,"message":"Focus on invalid inputs"}
{"action":"stop","id":1}
```

Start returns IDs immediately. `agents` starts up to six at once; every entry is validated before any starts, and at most one may be a writer without `isolation: "worktree"`. Optional `model` is a `provider/model-id`, and without it the model is chosen as described in Model selection; optional `thinking` (`off` to `max`) sets the agent's thinking level; `web` and `pr` correspond to command flags. `tools` limits parent-proxied tools and requires `readOnly: false`. `isolation` (`shared`, the default, or `worktree`) also needs `readOnly: false`; see Parallel writers. `context` and `skills` work on each entry. Fixed read-only helpers, web tools when requested, and `ask_user` remain available. Start, list and status include the model, `tier` (when routed), `thinking`, `context`, purpose, state, `tokens` (cumulative output tokens), `cost`, `stats` (turns, model and tool time, input and output tokens), `confidence`, `escalatedFrom` or `fallbackFrom` when retried, a bounded `summary` (status), recent log lines and report path.

`wait` takes `ids` (default: running agents this model started), `timeoutSeconds` (default 300, max 1800) and `until` (`all`, the default, or `any`). It returns when every listed agent has finished (done, failed or cancelled; with `until: "any"`, when the first listed one has, so the parent can act on early results and wait again for the rest), when one asks a question the wait has not returned before, or at the timeout, and gives each agent's compact result: `id`, `name`, `state`, `model`, `tier`, `tokens`, `cost`, `confidence`, `summary`, `question` when asked, `note` when a retry failed, and `reportPath`. An unknown or pruned ID returns `{id, state: "unknown"}` for that agent and does not fail the call. A bare `wait` with no running agents of this model returns `outcome: "none"` at once. Each question is returned once: a later `wait` on the same question blocks until a reply, completion or timeout. While waiting, the tool streams a one-line progress update when an agent changes state. Use `wait` rather than polling `status`. Esc aborts the parent turn, which cancels the wait; the agents keep running. Side research, reviews and broad searches are good candidates for agents, since the parent only reads their short results.

Prompts are ordered for prompt caching. A child's system prompt names no agent, so agents with the same options and context level get the same one. The first user message puts what agents share first: the launch workspace, the PR context and the parent conversation, then the agent's own name, PR diff path and purpose. Agents of one batch therefore send the same request prefix, which providers that cache prompts can reuse across them. Worktree writers are the exception: each one's launch workspace names its own worktree.

Model-created writable agents use the tool call's checked parent executor directly. Manual writable startup queues a main-session call to the same tool with a stored, one-use token. Enable `mini_agents` in the parent tool configuration. Queued startup is visible and cancellable, and expires after one minute. Children cannot call this model-only management tool or recursively delegate through the nested executor.

## Model selection

Each agent's model comes from the first of these that applies:

1. `model` in the model tool's start call (`provider/model-id`)
2. the saved model from `/mini-agents config model`
3. purpose routing, when `routing` is on
4. the parent session's model

The thinking level is `thinking` from the start call when given; otherwise the routed tier's level. A model chosen by `model` or the saved default takes the parent's level, capped while routing is on at the level its purpose's tier would get: under a `high` parent a lookup gets `low` and a review stays `high`, and a lower parent level is never raised. With routing off, agents use the parent's level.

Routing picks a model and thinking level from the purpose text. Lookups and listings get a cheap, low-thinking model. Reviews, debugging and refactors get a strong, high-thinking one. It only uses the newest version of each model family, and it stays on the parent's provider when that provider has a fitting model. Routing never fails a start: any error or no pick uses the parent model. A settings file that can't be read is ignored with a warning. A model needs room for the conversation plus a quarter of its window (at least 16K) for what the child adds. Start results and `status` include `model`, `tier` and `thinking`.

Escalation is a cost guard. A routed, read-only agent is retried once on the next tier up, and only on its first execution with no messages from the parent. A fast agent that finishes with `Confidence: low` is retried on default. An agent that fails is retried from fast or default; strong is never retried, and a default agent that finishes with low confidence is not. Nothing is retried with less than five minutes of the 30-minute run time left. The retry reuses the purpose and the same run: same ID, with its tokens and cost added together. It never picks the model that just failed. If the retry fails, the first answer is kept: the run ends done with `confidence low` when the first attempt had finished, and the log and report note `retry on <model> failed: <reason>`. The run then shows the first model, without `escalated from`. Writers, follow-ups, and agents with an explicit or saved model never retry. A successful retry's result notes `escalated from <model>`, and the widget and dashboard show `↻` before the new model.

Fallback handles a model or provider that can't serve the run: quota or usage limits, rate limits, auth or subscription errors, retired or unknown models, overload and network failures, recognised from the error text the same way for every provider. Such a run moves once to another model, on another provider first, picked for the same tier from your available models and blocks. A writer moves only if it hasn't run a tool yet, so no edit repeats. A follow-up message never falls back, because the other model wouldn't have the conversation. A run gets one retry in total, fallback or escalation, whether or not it succeeds. The result notes `fell back from <model>`. A task failure (no answer, a cut-off response) never falls back.

Sonnet 5.5 is never used, in any spelling: routing skips it, the model menu hides it, an explicit request for it is refused, and a parent on Sonnet 5.5 falls back to another model. That block can't be removed. `deny` blocks only routing; an explicit or saved model is used as chosen. Blocking the newest version of a family never falls back to an older one.

## Settings

`/mini-agents config` is the one settings command. In the terminal it opens a panel, and every change is saved at once:

- **Model**: `auto (by purpose)`, or one saved model for every agent. Selecting it opens the searchable model list with `auto` first. Sonnet 5.5 is never listed.
- **Routing**, **Budget**, **Include free models** and **Thinking** per tier: the keys in the table below.
- **Blocked models**: Enter lists them. Select one to unblock it, or choose Add pattern to block a glob. Commas separate several patterns, and quotes are stripped.

The panel previews the model and thinking level each tier gets now, with the parent model. A saved model gets a note that routing applies only when Model is `auto`. A settings file that cannot be parsed is never overwritten; the panel shows the error instead.

Direct forms work in every mode, and tab completes the words. Outside the terminal UI, bare `config` prints the same settings and preview as text.

```text
/mini-agents config                                   panel in the terminal; prints settings and preview elsewhere
/mini-agents config model <provider/id|auto>          save one model default, or auto (by purpose) to clear it
/mini-agents config routing on|off
/mini-agents config budget <frugal|balanced|max>
/mini-agents config free on|off
/mini-agents config thinking <fast|default|strong> <level>
/mini-agents config deny                              list blocks and the built-in Sonnet 5.5 block
/mini-agents config deny add *-preview*               block globs; shows which available models match
/mini-agents config deny add *Claude Sonnet*, *luna*  commas separate patterns that contain spaces
/mini-agents config deny remove *luna*
/mini-agents config deny clear
```

The settings file is `~/.pi/agent/mini-agents-models.json`, next to the saved `model`. Change its values with `/mini-agents config`; the table is the reference. Missing or invalid values fall back to defaults, and a file that is not valid JSON is never overwritten. Thinking levels are `off`, `minimal`, `low`, `medium`, `high`, `xhigh` and `max`.

| Key | Default | Meaning |
|---|---|---|
| `routing` | `true` | Route agents with no explicit or saved model by purpose |
| `deny` | `[]` | Glob patterns (`*`, `?`) of models routing must not use. Matched against `provider/id`, the id and the display name |
| `budget` | `"balanced"` | `"frugal"`, `"balanced"` or `"max"`: how far up the model range each tier goes |
| `includeFree` | `false` | Allow zero-priced models from providers that also sell priced ones |
| `thinking` | `{"fast":"low","default":"medium","strong":"high"}` | Thinking level per tier |
| `keepRunsDays` | `30` | Days a finished run's folder is kept; older ones are deleted once per Pi start. Live, interrupted and worktree runs are never deleted. `0` keeps them forever |

## Workspace and permissions

Each agent captures its launch directory, Git branch and commit. Relative paths, resource discovery and GitHub PR resolution use that directory, including after queued startup. Detached HEAD, unborn branches and unavailable Git state are explicit. A writable child rejects an executor from a different directory.

By default writable agents share the current checkout with the parent. Only one such writer can be active at a time, including queued startup and question waiting, and a completed one can resume only when no other shared writer is active. There is no branch lock or rollback. Avoid simultaneous edits to the same files and review changes before committing.

### Parallel writers

A writer started with `--worktree` (tool: `isolation: "worktree"`, with `readOnly: false`) gets its own Git worktree in its run folder, `<run folder>/worktree`, on a new branch `mini-agents/<id>-<name>-<random>` from the launch checkout's `HEAD`. Your uncommitted changes to tracked files are copied in and committed there as the branch's base, so the branch's diff holds only the agent's work; untracked files are not copied. Worktree writers don't hold the shared writer slot, so several run at once, next to at most one shared writer. The launch directory must be a folder Git tracks, in a repository with at least one commit; read-only agents can't use it. If setting up the worktree fails, nothing is left behind.

The child works in the worktree: its working directory and launch details point there. Its edits still go through the parent's tools and live permission checks, with the arguments pointed at the worktree: a relative `path` resolves in the worktree, a path into the launch checkout (`~` and symlinked spellings included) moves to the same place in the worktree, and each `bash` command runs as one group after `cd` into it, so it starts in the worktree even after `&` or a failed `cd` (a command that names your checkout's absolute paths can still reach them; the permission gate checks it). A `write` or `edit` that would land outside the worktree, through a symlink too, is refused. A worktree writer gets only the parent's `read`, `write`, `edit`, `grep`, `find`, `ls` and `bash`, the tools that can be pointed at it. `git_changes` reads the worktree. The permission gate counts the repository's worktrees as the project, so ordinary work there doesn't ask, and its sandbox can write there.

When the run settles (done, failed or cancelled), everything in the worktree is committed to its branch as `mini-agent #<id>: <name>`, with the repository's Git identity (or `mini-agents <mini-agents@localhost>` when none is set), skipping hooks and signing. The commit is refused if the worktree is no longer its own checkout on its branch. The report and the result notice give the branch, the worktree path and `git diff --stat` of the branch's work. A follow-up message continues in the same worktree and commits again.

- `apply` (`/mini-agents apply <id>`, dashboard `a`) first commits any work still uncommitted in the worktree, then merges the branch's work since the last apply into your checkout's working tree with a three-way merge. Your own uncommitted edits are kept and your index is not touched, so nothing is staged. It reports the files changed and any conflicts, which are left as conflict markers to resolve. Applying again after a follow-up brings only the new work.
- `discard` (`/mini-agents discard <id>`, dashboard `d`) removes the worktree and deletes the branch, and warns first when it holds work never applied. The branch is deleted only while Git still has the worktree checked out on it, so a branch of the same name created later is never touched. The agent can't take messages after that.

Both refuse while the agent is running or still finishing, and one at a time: while one runs, the agent takes no messages. `discard` always asks you first; when the main agent requests either action, you confirm it in the terminal UI (outside it, the request is refused). The worktree and branch are kept until you discard them, the run stays listed until then, and its folder is never pruned.

Parent-proxied tools keep validation, permission mode, approvals and result hooks live. Callable custom/MCP tools are included unless limited with `tools`; hidden and model-only tools are excluded. Removed or disabled tools fail rather than falling back to unrestricted implementations. Fixed read-only helpers and optional web tools run locally in the child. Tool restrictions are not an OS sandbox; files read by a child go to its model provider.

PR snapshots use authenticated `gh`, without checking out or fetching refs. `pr_file` pins source to the saved head/base commits, including forks. `github_data` reads live comments, reviews, resolution/outdated status, checks and Actions jobs/logs, including Copilot feedback. Collections paginate; thread summaries cap comments at 100 and flag incomplete threads. Full inline history is available through comments. These reads cannot post, resolve threads or rerun pipelines. Remote evidence is live, not pinned to the saved diff.

## Storage, resume and traces

Each run has a folder under `~/.pi/agent/mini-agents-runs/` with:

- `run.json`: the run's record, saved as it starts, finishes and changes model;
- the child's conversation (`.jsonl`), so the run can continue later;
- `results.md` and `agent.log` (the last 500 log entries);
- `trace.jsonl`: one timestamped line per model response (latency, input, cache and output tokens, stop reason, errors) and per tool call (duration, errors), plus the end state. Report notes, `status` and `list` show the totals, such as `12 turns · model 41s · 8 tools 3s · in 120K · out 4.1K`.

Nothing is saved when the main session itself isn't (`--no-session`): no records and no child conversations. When two Pi processes open the same session, the first one owns its agents; the other warns and neither restores nor saves them. Runs come back with their main session: after `/reload`, a resume or a restart, `list`, `status` and the dashboard show them again, and IDs continue from the highest. A run that was live when the session closed comes back `interrupted`; a message resumes its saved conversation, or restarts it from its purpose (with the message added) if it closed before its first model request. A PR review resumes only on its saved snapshot, never a newer revision. Skills are matched by name again on resume (a writer only through the model's `mini_agents message`, which supplies the checked executor). Finished results stay readable. Model settings use `~/.pi/agent/mini-agents-models.json`. The session keeps at most the 50 most recent finished agents in memory. Finished run folders older than `keepRunsDays` (default 30) are deleted once per Pi start.

Each execution stops at a 30-minute safety cutoff, including question waiting and any retry, and ends cancelled with the answer it has. It's there for hung runs, not as a budget; `MINI_AGENTS_RUN_LIMIT_MS` overrides it. Idle completed agents don't time out. Child token costs are not added to the parent's totals.

## Test

```bash
node --test pi-extensions/extensions/mini-agents/tests/*.test.mjs
```

Tests use Pi's installed SDK, local fake model servers and mocked GitHub reads. They find the npm installation through `pi` on PATH, or an explicit `PI_BIN`. For standalone Pi installations, install the matching `@earendil-works/pi-coding-agent` npm version into a temporary directory and set `PI_PACKAGE_DIR` to that package directory. Nested and hoisted npm dependencies are supported. Terminal rendering still needs an interactive check.

## Benchmarks

`bench/bench.mjs` measures the in-process cost of a batch of agents against a local scripted model, so it needs no credentials and changes nothing under `~/.pi`: wall time, startup to the first model request, request sizes, widget updates, main-thread CPU and event-loop lag. `TUI=1` drives Pi's real terminal renderer over a fake terminal and counts the frames drawn. `MODEL=provider/id REPO=<path>` runs a real model instead, which uses that provider's quota. `bench/startup.mjs` times the pieces of one child start. Both print JSON; see the comments at the top of each file for the settings.
