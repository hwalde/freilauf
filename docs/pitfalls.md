# Measured traps in the tools we drive

Behaviour of tmux, git, docker, the browser and the agent CLIs that the code
cannot show and that hurt when unknown. One line each, grouped by tool; the
version measured is named where it matters. The generic ones that bite on any
change are in `AGENTS.md`.

## tmux (3.4)

- Pane targets need the colon: `-t '=name:'` for `pipe-pane`, `set-hook`,
  `capture-pane`, `display -p`; the bare form answers empty or "can't find
  pane". `tmux display -p -t '=name'` exits 0 for a session that does not
  exist — use `has-session`.
- "No server" and "I could not answer" share an exit code; only the stderr
  tells them apart (`tmuxVerdict()`).
- A running server with NO session answers `has-session -t '=name'` with
  `no current target`, not `can't find session` — the state after every
  reboot under `tmux -D`; `list-sessions` there exits 0 with empty output.
- A dead pane sometimes records neither exit status nor signal nor death
  time, permanently (about one in six); a missing exit code is not a `0`. A
  pane killed by a signal has an empty `pane_dead_status` and a filled
  `pane_dead_signal`; a shell reports its child's signal death as `128+n`.
- When a `pipe-pane` reader dies, tmux turns the pipe off (`#{pane_pipe}` 0) and the
  pane goes on undisturbed. A reader that stops reading blocks nothing either: tmux
  buffers the output in its own memory, one to one, and delivers it later.
- `session_activity` moves on attach/select, not on output; `window_activity`
  is the activity signal.
- `attach -r` is `-f read-only,ignore-size`, and `ignore-size` does nothing
  while `window-size` is `latest`: every attached client rewraps the agent's
  window.
- A bracketed paste plus Enter lands on the screen before the hub writes the
  event; a test that captures the pane and reads events in the same breath
  races itself.
- With `mouse on` a drag is a mouse report handled by tmux's copy-mode; the
  copied text reaches the client as OSC 52 with an empty target field. A
  terminal mode written into xterm from the client is undone by tmux's next
  redraw; set modes in the pane.

## git (2.43)

- `--no-optional-locks` goes before the subcommand; after it, git rejects it
  and returns an empty status.
- A branch belongs to exactly one worktree; `worktree add` refuses the base
  branch the main checkout holds, and `--force` would leave the agent's
  commits as reverse modifications in that checkout.
- `merge-tree --write-tree --name-only origin/base tip` is a dry run: exit 1
  on conflict, the paths on stdout, no worktree touched.
- A `.gitignore` rule with a trailing slash does not match a symlink; write it
  without the slash for linked worktree extras.
- A push refused by a hook or a protected branch prints `rejected` like a
  non-fast-forward does; only a clean `merge-tree` tells that it is no conflict.
- `git push` touches no working tree; `merge`/`checkout`/`reset` in the
  operator's checkout lose work.
- An emptied `.git/config` on a sha256 repository makes `ls-remote` answer
  exit 0 with an all-zero sha; mask a config with a minimal replacement, never
  an empty file. A denylist of config keys is not a boundary: a
  `filter.<n>.clean` driver selected by a tracked `.gitattributes` still runs.
## Docker (29)

- `--tmpfs` options are added to the defaults (`noexec,nodev`), not
  substituted; write `exec` out.
- `network inspect --format '{{.Gateway}}'` prints the literal `invalid IP`
  for an isolated network; read the JSON. `gateway_mode_ipv4=isolated` is
  `--internal`-only.
- A `-v` source path that does not exist becomes a directory, so a socket
  mount that was never created is a directory named like a socket.
- `docker exec -u <name>` needs an account the image has; use numeric ids.
- Docker 29 no longer says `Cannot connect to the Docker daemon`; classify on
  exit status and socket presence, print the message.
- `aa-status --enabled` exits 0 as any user and says nothing about
  confinement; read the daemon's `SecurityOptions`.
- Under a rootless daemon a container cannot reach the host on any network
  and `host-gateway` may resolve to a stale bridge; a proxy in the hub process
  cannot serve it.
- No image may set `XDG_*_HOME`, `CLAUDE_CONFIG_DIR`, `CURSOR_DATA_DIR` or
  `HERMES_HOME`: XDG outranks `HOME` for opencode and the CLI's state lands
  where the hub does not read.
## claude (Claude Code 2.1.x)

- Hook settings are `{ matcher?, hooks: [{ type, command }] }` lists per
  event; a bare command list makes claude drop the whole settings file and
  hang at a dialog.
- `StopFailure` exists but claude does not wait for it: the hook must detach
  (`setsid -f`). `SessionEnd` is awaited.
- A bracketed paste over 800 characters becomes a `[Pasted text #n]`
  placeholder, never parsed as a slash command; type the command word, paste
  the argument. The prompt hook gets the text, wrapped in `<pasted_content id=…>`:
  whatever has to lead the line must be typed, not pasted.
- `/goal <x>` reaches the prompt hook as typed in an idle session and as
  `Goal set: <x>` when it was queued behind a turn.
- `--resume <id>` without a prompt waits for input in every permission mode;
  with a prompt it continues.
- `--session-id <id>` refuses an id whose transcript exists ("Session ID … is
  already in use") and exits; renaming `<id>.jsonl` is enough to reuse it.
- Claude rewrites transcripts it is not working in, in batches: a file's mtime
  is not the agent's activity; read the newest record's timestamp.
- Background subagent completions arrive as `<task-notification>` user
  messages and fire `UserPromptSubmit`; `SubagentStop` fires with the main
  session's id.
- `--json-schema` is a forced tool call the model may decline; fall back to
  `result`.
- The transcript is written ~20 ms after the Stop hook runs.
- The usage endpoint sends `null` for windows the account lacks and
  rate-limits the caller; `Number(null)` is 0.

## coreutils

- `dd` without `conv=notrunc` truncates a regular stdout to its own offset when it
  ends; on an `O_APPEND` descriptor that wrote nothing that offset is 0, so a `dd`
  that only saw end of input empties the file. `head -c` holds its output in a stdio
  buffer, so a slow writer's line does not reach the file until the buffer fills.
- `pgrep -f`/`pkill -f` also match the calling shell when the pattern is in its own
  command line.

## opencode 2 (2.2.5)

- `opencode upgrade --major` installs another package (`@opencode/cli`, no longer
  `opencode-ai`); the first start migrates `opencode.db` in place and v1 tables stay
  behind, unused. Back the file up before going back.
- The TUI has no `--model` (it fails with `Unrecognized flag`) and `--pure` is gone;
  the model goes through config `model`, the effort still through
  `agent.<name>.{model,variant}`.
- Without `--standalone`, the TUI and every CLI subcommand attach to a permanent
  background service (276 MB) whose environment knows nothing about a run.
- Plugins must `export default { id, setup }` and take events from
  `ctx.event.subscribe()`; a v1 factory only logs a WARN, so the failure is silent.
  A `plugin` config entry must be a directory.
- Sessions are in `session_v2` and `session_message` (parts inside the row). Provider
  errors stand on the assistant message; the ERROR log lines have no `session.id`.
- The dialog for a used-up free tier redraws at about 770 KB/s; a normal idle
  session writes nothing.
- `opencode run` waits for stdin to close before it starts.
- A provider error lands on an assistant row long after its `time_created`; read
  new errors by `time_updated`.
- `opencode.log` is trimmed in place on upgrade, keeping its inode.
- Zen's free limit is one counter for all free models, with one `Retry-After`;
  switching free models does not help.

## opencode (1.18.x)

- `--prompt` past ~2 KB is not submitted by itself and past ~4 KB the session
  is never created; the launcher nudges Enter and offloads a long task to a
  file.
- `--session <id> --prompt` and `--continue --prompt` drop the prompt in the
  TUI; paste the continuation after the status bar shows `ctrl+p`.
  `--continue` is scoped to the project, never to a worktree — a resume must
  not rely on it.
- "Free usage limit reached" stands in no message and no part, only in
  `opencode.log`: the TUI waits for the next attempt (`retrying in 20h 53m`) and
  shows it as "Free usage exceeded", so `session.error` never fires.
- `started_at` of a revived run can be later than its first session.
- `--auto` auto-rejects `external_directory`; every path outside the worktree
  needs an explicit allow, and a blocked run looks like a hung provider.
- An unknown model answers `UnknownError: Unexpected server error`, byte for
  byte an outage; check the id against `opencode models --pure` first.
  Zen `*-free` models rotate through 429/500/503.
- The task tool opens a child session per subagent in the same directory;
  "the newest session here" is usually a finished subagent.
- An unknown reasoning variant is discarded silently; the variant only works
  in the same config block as the model.

## cursor (cursor-agent)

- `cursor-agent` is a link to Grok Build since December 2026 (measured with
  2.0.25): login in `~/.grok/auth.json`, transcripts below
  `~/.grok/agent-host/projects`, no `turn_ended` record, and `.cursor/hooks.json`
  entries run only with `GROK_CURSOR_HOOK_ENTRIES=1`. The update drops the old login.
  A repository with its own `.cursor/hooks.json` keeps that file of the hub's out;
  the turn end still arrives through `.grok/hooks/freilauf.json`.
- Grok Build positions every row with `CSI row;col H` and redraws only the cells that
  changed: a recording of 3.5 MB holds one line break, and a sentence can stand in it
  in pieces (`You'v`, `hit your u`, `age limit`). Only the rendered pane
  (`capture-pane`) has the text. claude and opencode record without line breaks
  too (measured December 2026); their errors come by hook, transcript and store.
- The usage limit and the sign-in are dialogs that wait for a key: no hook fires, the
  process lives, the transcript stands still.
- The model list depends on the account's plan: a free account knows one model and
  refuses every other id. Ids with the effort suffix (`…-medium`) are accepted
  although the list no longer shows them.
- `-p` prints and exits; the prompt goes as a positional after `--`; without
  `--trust` the session hangs at the trust dialog.
- Hooks are `{ version, hooks: { <event>: [{ command }] } }` (flat lists —
  claude's nesting is silently ignored); no hook for API errors; no pulse
  endpoint.
- The TUI stays at "Add a follow-up" forever; the end is the `stop` hook or
  `turn_ended` in the transcript.
- `stop` also fires for a subagent (2.0.25): its Task turn ends in `subagentStop`,
  but a turn it wakes up for when its background command finishes ends in `stop`,
  while the main agent works on. Only `transcript_path` (`…/subagents/…`) and the
  session id differ.
- The main agent's `stop` also fires while a background command of its own still
  runs, and again after the turn it wakes up for. The `.cursor/hooks.json` payload
  does not say so; Grok's own `Stop` (`.grok/hooks/*.json`, matcher groups) lists
  shells, monitors and subagents in `backgroundTasks` (2.0.25). A process detached
  with `nohup … &` is not listed and wakes nobody. The process tree is no
  substitute: MCP servers are children of the CLI too.
- Grok's own `Stop` fires once more when the session shuts down, with
  `reason: "shutdown"` instead of `end_turn` and no `backgroundTasks`; the
  `.cursor/hooks.json` entry does not.
- When both files name the same command, Grok runs only its own format's hook;
  with different commands it runs both.
- The turn a finished background task wakes the agent for fires no prompt hook. A
  task that ends during a turn is listed no more at its end and still wakes the
  agent once after it (two such tasks: one turn), unless the agent collected the
  result in that turn (`AwaitShell`). Grok's own `Notification` hook tells:
  `task_complete` the moment a task ends, `idle_prompt` 60 s after the last turn,
  that one also while a background command still runs. A background subagent that
  ends during a turn wakes the agent as well, but fires `SubagentStop` only.
- Grok Build writes a turn into the transcript when the turn ends, not while it
  runs: the file's mtime is the last turn's end, and a long turn looks silent.
- A line typed while a background command runs does not stop the command; the agent
  answers it and is still woken.
- A message sent while the agent works is queued, and `beforeSubmitPrompt` fires
  only when its turn starts; the payload carries the whole text, long pastes
  included.
- The bracket syntax `model[effort=…]` is model-dependent; only a flat id from
  `cursor-agent models` is reliable; effort is part of the id.
- Cursor reads `CLAUDE.md`, `.claude/skills`, `.claude/agents`, settings and
  hooks; there is no local switch.
- The status line `⠠⠛ Globbing  555 tokens` matches `\b5\d\d\b`; an HTTP
  status counts only next to an error word.
- The dashboard usage endpoint has no contract; the spending percentage is in
  the display sentences, not the numeric fields.

## hermes (0.21)

- Splits a hook command itself and runs no shell: `VAR=x cmd` is "command not
  found".
- Does not validate `--reasoning` and runs with the default on nonsense;
  swallows an unknown model silently; `post_api_request` fires only on
  success.
- `-q` on a TTY seeds an interactive session and stays; `-Q`/`--oneshot` are
  one-shot. No per-run provider routing.

## OpenRouter (chat completions)

- A thinking model may spend all of `max_tokens` thinking and answer
  `content: null` with `finish_reason: "length"` (deepseek-v4-flash: ~4.8k
  reasoning tokens for one daily digest).
- `reasoning: {enabled: false}` is refused with HTTP 400 "Reasoning is
  mandatory" by many models (R1, GPT-5-mini, Gemini 3.5 Flash Lite, gpt-oss,
  Claude Sonnet 5.5); all of them accept `{effort: "low"}`.
  `deepseek-v4-flash-0731` accepts both and thinks to the limit anyway.
- A recovery call pinned to a re-selected provider (`allow_fallbacks: false`)
  can answer 404 "no endpoints" for a model that is in the catalog — not a
  sign the model id is wrong.

## Browser and Node

- `statSync().mtimeMs` is a float and `Date.now()` an integer; a file written
  in the current millisecond sorts as "newer than now".
- A denied CONNECT socket needs its `error` listener before the DNS lookup or
  the process dies on curl's reset of the refused tunnel.
- xterm stops propagation on its own element; listeners for real drags must be
  in the capture phase, and tests must drive a real mouse.
- Under the native Fullscreen API only the fullscreen element's subtree
  renders; move the toast box inside.
- A browser opens at most six HTTP/1.1 connections per origin and an
  EventSource holds one forever; `pipe()` does not destroy an upstream whose
  destination went away.
- `confirm(${JSON.stringify(x)})` inside a `"` attribute needs HTML escaping
  after the JSON.
- An `<input hidden>` companion `0` before a checkbox is what makes "off" and
  "not on the page" different requests; `hidden` alone still submits — use
  `disabled` too.
- A skill or hermes hook that runs Python in place writes `__pycache__` into
  the installed copy.

## The log scanner

- Menu text (`Upgrade to Max for higher rate limits`), the hub's own section
  headings, a test's success lines and a source line with a quoted argument
  list all match an incident pattern when an agent working on this repository
  scrolls them through its screen.
