# Requirements the code must keep satisfying

One section per area. Each line is an invariant somebody changing that area
must not break; where the reason is not obvious it follows in the same
sentence. The code is the source of truth for *how* any of it is done — a line
here that the code no longer satisfies is removed or corrected, never kept.
Contracts for third parties live elsewhere: `docs/plugins.md`,
`docs/panels.md`, `docs/supervision.md`, `docs/escalations.md`,
`server/flows/AGENTS.md`, `SANDBOX.md`. Which modules
belong to which section is the "Where is what" table in `AGENTS.md`.

Sections: [Deploying and restarts](#deploying-and-restarts) ·
[Launch and resume](#launch-and-resume) · [Run definition](#run-definition) ·
[Scheduling](#scheduling) · [Quota and gates](#quota-and-gates) ·
[Plugins](#plugins) · [LLM layer](#llm-layer) ·
[Pages and live channel](#pages-and-live-channel) · [Panels](#panels) ·
[Integration](#integration) · [Code review](#code-review) ·
[Reports and follow-ups](#reports-and-follow-ups) ·
[Notifications: deputy and daily digest](#notifications-deputy-and-daily-digest) ·
[Attention](#attention) · [Watcher and incidents](#watcher-and-incidents) ·
[Sessions](#sessions) · [Repos and archive](#repos-and-archive) ·
[Supervision](#supervision) · [Skills](#skills) · [Tests](#tests)

## Deploying and restarts

- The service runs from `~/agents/deploy/freilauf` — a clone of its own,
  always detached on a commit, owned by `bin/freilauf-deploy`; no service ever
  starts from a human's working checkout.
- The hub resolves everything inside the repo from `import.meta.url` and
  everything outside from `$HOME`/`FREILAUF_*`, never from the process cwd.
- A deploy is one path: flock, fetch, "already deployed" exit 0 without a
  restart (a restart kills flow runs in flight), checkout, clean minus
  `node_modules`, `npm ci` only when the lockfile hash moved, install scripts,
  unit files only when they differ, restart, health check via HTTP 200 plus
  `is-active`, rollback to `previous-sha` on failure, exit 2 if the rollback is
  unhealthy too.
- The journal is printed but is never a verdict: the hub writes "Error" in
  normal operation.
- A failed deploy always notifies through `bin/fl-notify` (the hub's own
  facade); success only with `--notify`; no channel configured is not an error.
- The sidebar prints the running sha, computed once per process and never via
  `git fetch` per render.
- The tmux server has its own unit (`freilauf-tmux.service`, `tmux -D`,
  `exit-empty off`); no deploy restarts it; `KillMode=process` stays as the
  fence while a server spawned elsewhere is being adopted; `enable-linger` is
  part of setup.
- What a restart or reboot does to a run's session and process is answered
  by resuming, never by aborting — see "Launch and resume".
- Missed schedule slots are caught up once per agent at the newest missed slot,
  bounded by `schedule_catchup_hours`; watcher and scheduler run a first pass
  two seconds after listen.
- `freilauf drain` asks every in-flight run (including `waiting_input`) to
  commit and report, and kills nothing.
- The cc-hub names keep answering for one transition release: `CCHUB_*` env,
  old config/data/deploy/cert dirs and `cc-hub.db`, `cc-*` script shims,
  `CC_RUN_ID`/`CC_HUB_URL`, the `cc-` tmux prefix, and the unit that is
  actually active or enabled. `setup/migrate-from-cc-hub.sh` is the explicit
  end of it and refuses when both an old and a new directory exist.

## Launch and resume

- `launchRun()` reads prompt, repo config (`base_branch`, `prompt`, extras)
  and branch rule at launch time, so edits before the start take effect and a
  started run keeps its text.
- A worktree is refused for a branch checked out elsewhere (`branchWorktree()`)
  with a readable sentence; `runDefFromForm()` blocks it for every form path.
- The platform prompt is four sections in this order: platform rules, the
  operator's suffix (an addition, never a replacement), the harness's own
  lines, and last "how the run ends" (`report.md` outside the worktree, then
  `fl-report done`). Section four can never be removed by a setting.
- The branch sentence the agent reads comes from `BRANCH_MODE_INFO` per merge
  mode; a unit test checks every explanation key exists in `lang/en.json`.
- The goal is typed into the session after the start (`server/goal.mjs`),
  from `launchRun()` and again from the watcher until `goal_sent_at` is set,
  only in status `running`; the command word is typed as keystrokes and only
  the argument is pasted, per the plugin's `goal.typed` prefix.
- A task above the harness's `launch.promptFile.maxBytes` is written to
  `.freilauf/task.md` inside the worktree (gitignored, listed in
  `harnessOwnedPaths()` for every harness) and the CLI gets the framing plus
  the file name.
- Every hook file the hub writes into a worktree (`.cursor/hooks.json`,
  `.grok/hooks/freilauf.json`, `.freilauf/`) is in `harnessOwnedPaths()` so the finish gate does not read
  it as uncommitted work; an existing `.cursor/hooks.json` is never
  overwritten.
- opencode's `external_directory` allows are written for the run directory
  and every linked extra (`runExternalDirs()`).
- `runner.mjs` is the only launcher and always passes a plugin context to
  `modelArgs()`; both env-variable pairs (`FL_*` and `CC_*`) are exported into
  the session.
- A session found LOST (has-session says gone, run still running) is
  resumed, not aborted; every deliberate end goes through
  `reconcileClosedSession()` and still aborts. A run in the finish gate is not
  resumed (its agent vanishing is `agent_gone`).
- Every pass (and the hub's shutdown) records which run sessions stand with a
  live pane (`runs.session_alive_at`); the record is cleared with every new
  session, so only a session a pass has seen alive counts.
- A `done` run whose follow-up (`followup_since`) was in such a session is
  resumed as a follow-up only when the tmux SERVER was lost after the last
  sighting (`#{start_time}` younger, or no server); a single session killed
  while the server stands (memory cleanup, a human) stays a deliberate end,
  and a finished run that only left its screen standing is never brought back
  by itself — both are the Revive button's. Behind a closed budget gate or a
  launch that could not be tried the follow-up stays `resume_pending` and is
  launched again, capped by `RESUME_MAX`; the wait behind the gate comes off
  `followup_since` too, and the run page names the gate's reason.
- An empty tmux server (every reboot, `exit-empty` off) is an answer, not
  silence: `sessionGone()` confirms `no current target` with the listing.
- A pane killed by SIGHUP, SIGKILL or SIGTERM is resumed too (`signalDeath()`
  reads both the signal field and exit `128+n`); SIGINT is a human and is not,
  SIGSEGV/SIGABRT/SIGQUIT are the agent crashing and are not.
- Resume caps: `RESUME_MAX` for lost sessions, `PANE_RESUME_MAX` as one budget
  for both dead-pane shapes; a deliberate resume (button, sandbox
  reconfiguration) spends no budget; a launch that could not be tried leaves
  `resume_pending` standing for the next pass instead of counting as died
  ("could not try" is not "tried and died").
- One announcement per pass for all resumes, not one per run.
- A resume reuses the worktree, keeps `prompt.md`, `base_sha` and the quota
  marks, shifts `started_at` (a follow-up: `followup_since`) by the downtime —
  measured from the later of the last activity and the last pass that saw the
  session alive, so the time the machine was off never counts against the
  expected duration — and launches the CLI in its resume
  form with a continuation prompt that names commits since `base_sha`,
  uncommitted files and the last progress reports. `resumeId()` answers `null`
  whenever the plugin cannot name THIS run's own conversation (claude: no
  transcript under the run id) — a resume never continues a guessed session;
  fresh start wins.
- A fresh start of an existing run is a handover (`handoverPrompt()`): the
  record first (worktree state, every report, progress, questions and
  answers, operator messages), then the original task, then the instructions
  with the platform rules inline; `retireConversation()` files a conversation
  away before the CLI would refuse or reuse its id.
- The operator revives any `done`/`failed`/`aborted` run that ever had a
  working directory, as often as wanted, never beside a live agent and never
  a conflict or archived run (`resumable()` in run-state.mjs, shared by page
  and route). A revived `done` run keeps its status, `started_at`, report and
  merge, needs an instruction and opens a follow-up commission; a failed
  revive of it goes through `reviveFailed()`, never `failRun()`.
- The Sessions page offers revive only through the run page's form (a link,
  never a POST — a finished run needs an instruction), for exactly the runs
  `resumable()` admits.
- A revive whose worktree retention removed recreates it at the same path
  (the resume keeps `branch_expected`), because the CLI finds its
  conversation by that path; a working directory that came back elsewhere is
  a handover, never a `--resume`. After a merge `base_sha` and `merged_sha`
  move to the new HEAD (old values on `worktree_recreated`), or the leftovers
  assessment counts the base's history as the run's.
- `resumeRun()` claims `resume_pending` with a conditional UPDATE before any
  await, so two clicks or passes launch one session; a `done` run left
  pending without a launch in flight (`REVIVE_LAUNCH_GRACE_MS`, longer than
  recreate plus fl-start) is taken back by the watcher (`reviveFailed()`),
  and a launch records its session only while the mark is still its own.
- A resume clears the old life's `pane_died` and `sandbox:released`, or the
  release sweep frees the new container at once or never again.
- Untrusted text (instructions, commit subjects) goes into a prompt through
  `fillTemplate()` — one pass, function replacer — never a string `replace`.
- A takeover's retired claude transcripts (`<id>.before-*.jsonl`) still count
  toward the run's tokens.

## Run definition

- Agent and single run share one definition (`server/run-def.mjs`): form
  block, validation, agent row → definition, save, flow-designer fields, last
  used setup per coding agent. A new run field is one change there plus the
  allowlist in `pickQuickFields`; it is never copied into a second builder.
- `startRun(def, …)` in `scheduler.mjs` is the single way from a definition to
  a run, budget gate included; `startForAgent()` is its wrapper.
- Agent names are unique per repo; delete NULLs `runs.agent_id` first; move
  suffixes a colliding name with a timestamp.
- `keep_on_branch` belongs to the task and is not remembered by
  `rememberRunChoice`.
- Weekly schedules are read through one function, `weeklySlots(agent)`:
  `schedule_slots` (per-day JSON) outranks `schedule_days`+`schedule_time`
  (which may list several times); only the chosen mode is stored;
  `schedule_days` is kept filled in the per-day case.
- The repo prompt (`repos.prompt`) is read live at launch like the other repo
  config, never snapshotted.
- The goal (`agents.goal` → `runs.goal`) is offered only in the agent and
  single-run forms and only for harnesses whose plugin declares `goal`; a
  hidden goal field is disabled so it cannot submit.
- Every run has a title: typed → agent name → `fallbackTitle(prompt)`, and a
  cheap model replaces the fallback in the background without holding the
  start up; a manual rename always wins. Failures are recorded
  (`title_failed`, max three attempts), retried in the watcher pass only for
  runs that were asked at least once (`title_attempts > 0`).
- A single run may start `at` a time, `in` n minutes, when the repo is `idle`,
  or `manual` only; `pickUpScheduled()` runs in the watcher pass (not gated by
  the pipeline switch), starts one run per repo per pass, and defers instead
  of dropping on a blocked budget.
- `runEditAllowed()` is the one table of what a status allows to change
  (duration while running; prompt, repo, branch rule and start time before the
  start); the card renders from it so the form never offers what the endpoint
  refuses; raising the duration retracts the overrun anomalies and the
  notified flag; a prompt edit re-derives a fallback title and resets
  `title_attempts`.
- Favorites store the setup half only (harness, provider, model, serving
  provider, effort, skills, flows) and round-trip through
  `runSetupFromForm()`/`favoriteToFormBody()` — no second definition builder.
  Quick Run takes exactly repo, prompt and the branch fieldset (mode,
  pattern, keep, review) from the request (allowlist), answers JSON, closes at once (`detached`), announces the
  row on creation, and the toast polls the run record until the session
  stands; `failRun()` publishes `start_failed`.
- A run page rendered before the session exists says the start is pending
  (`sessionPending()`) and reloads once, never loops.
- Agents carry a `CHECK` on `harness`, runs do not; a new harness needs the
  table rebuild in `db.mjs`; `dropHarnessCheck()` keeps the agents table free
  of a registry-derived CHECK.
- `node:sqlite` transactions are `BEGIN`/`COMMIT`/`ROLLBACK` via `db.exec`.

## Scheduling

- `scheduleDue()` matches the exact minute; `lastMissedSlot()` uses the same
  function for catch-up.
- A start refused by `repoInactive()`, capacity or busy rules happens before
  `createRun()` so no row is left behind; inactive repos gate the manual path
  too, `max_parallel` gates only scheduled starts.
- A conflict run is counted by `max_parallel` but never blocked by it; its
  ceiling is `conflict_parallel`.
- `resolveRouting()` resolves OpenRouter auto-routing to a concrete order
  before `createRun()`; a routing failure launches unpinned and logs — a start
  never fails on a convenience.
- A relaunch of an existing row (retry, deferred, scheduled, resume) moves
  `started_at`; the orphan sweep's grace period reads it.
- A slot skipped because the agent's run is still open goes through
  `scheduleSkippedBusy()` (tick and catch-up alike): besides the event and the
  `schedule_log` row, a run that has been waiting for input or help, or silent,
  for more than 24 hours is announced as `schedule_blocked`, at most once per
  24 hours per run (a muted notice counts), until it ends — independent of any
  supervisor and of `FREILAUF_SUPERVISION_OFF`.

## Quota and gates

- `budgetGate(harness, model, provider)` names no vendor: it asks the coding
  agent's declared `gate`, else the provider's, else nothing; an agent on its
  own subscription without a gate is not gated by any provider;
  `LEGACY_DEFAULT_GATE='openrouter'` covers a provider-less model slug. The
  on/off switch is read by the caller (`askGate()`), a gate that throws does
  not block, and a blocked start becomes `deferred` with the window and its
  reset time in the reason.
- The Budget gates settings fieldset is generated from `gatePlugins()`; the
  historic keys stay via `settingKey`; a cleared numeric field falls back to
  the field default and `''` never means `0`.
- Claude's windows come from the account endpoint (`claude-usage.mjs`):
  never write `quota.json`, never refresh the OAuth token, fail soft, keep the
  gate read synchronous with an async refresh that backs off on failure and
  honours `Retry-After`. The last live answer is remembered per window; a
  window past its `resets_at` is disregarded, in the memory and in `quota.json`
  alike. An answer without a session window means no 5-hour limit: no bar, no
  gate, no fallback to older readings (decided on the answer, never by plan
  name). No answer at all keeps the fallback, where a file window without a
  `resets_at` ages out only by being rewritten. Otherwise live wins outright,
  then the newest reading, and everything not live is marked `stale` with its age. A
  `null` window is not a reading, and an answer with no window is not an
  answer.
- The general 7-day window binds every claude run, a per-model window only a
  run on that model (`windowAppliesToModel`, matched on the model identifier);
  no model or an unnamed window answers yes. The gate, `quota_full` and the
  cost delta ask `sevenFor()`/`sevenForRun()`; only the display uses the
  maximum.
- `quota_full` is raised only for claude runs and only for a window binding
  that model, names the window, and is retracted when the window refills —
  but only when `quotaKnown()` (no reading, no retraction).
- Provider balances are a `balance()` contract, normalized per currency with
  an availability flag; the budget gate asks the plugin directly through
  `balanceGateBlocked()`/`usageGateBlocked()`, not the aggregator.
- Both panel caches (`usage.mjs`, `balances.mjs`) are keyed on the enabled
  plugin set, stale-while-revalidate, warmed at startup, and release their
  in-flight flag from the promise.
- Cursor has no budget gate: it refuses calls itself, and named models go on
  running on granted credit after the API pool is full.
- Cursor's panel shows the Auto pool (`autoPercentUsed`), the API pool and the
  granted credit (`GetCreditGrantsBalance`). `totalPercentUsed` and Cursor's
  "included total usage" sentence are the mean of both pools, never the Auto
  figure. Dollars are the fallback and `cursor_included_usd` the fallback of
  that.
- OpenRouter routing (`serving provider: auto`): one widget with open/auto/pin;
  a minimum quantization is a lower bound derived from the rank in
  `openrouter-routing.mjs` (never an enumeration stored anywhere); providers
  without a quantization statement are out; the result is an ordered chain,
  cached per model+config, a failure falls back to the stale answer; only
  opencode receives it per run; every hub-side OpenRouter call site carries the
  same three modes.

## Plugins

- Coding agents, model providers and notifiers are descriptors in one mutable
  registry; external packages under `FREILAUF_PLUGIN_DIR` load before anything
  reads the registry; a load failure is collected and shown, never thrown; a
  duplicate id is refused, never overridden. `FREILAUF_PLUGIN_DIR` is also a
  test fence.
- A plugin gets a context (`pluginCtx`), never `process.env` or `db.mjs`;
  `provider(id)` resolves at call time. A plugin file imports hub modules
  lazily inside the function (`claude.mjs`→`quota.mjs`, the provider gates,
  `discovery.mjs`→`runtimeInfo()`); `test/echt.mjs` imports every plugin file
  in its own process to prove it.
- `plugin_config` is what the operator configured (enabled, allowed providers,
  credentials, settings); `coding_agents` stays untouched after its one-time
  migration. An unconfigured coding agent is off, an unconfigured provider is
  on.
- `credentialValue()` resolves stored value → named variable → declared env
  keys, reached everywhere through `ctx.secret()`; `pluginHasCredential()`
  decides whether a provider is offered. A found credential is named, never
  read, in discovery rows.
- Every gate, `llm` source, `launch` spec, `goal`, `attention`, `skills`,
  `hookFiles`, `usage()`, `balance()`, `resumeId()`/`resumeCommand()` and
  `logPatterns` are plugin declarations: the Budget gates fieldset, the model
  pickers, the usage panel and the launch line are generated from them, and no
  vendor URL, credential name, threshold or model list is typed into
  `pages.mjs`, `scheduler.mjs` or `watcher.mjs`. (`LEGACY_DEFAULT_GATE` and the
  `harness === 'claude'` branches for the claude subscription windows are the
  named exceptions.)
- `notify()` dispatches to every enabled notifier, catches everything, never
  throws; nothing configured is a complete installation with no banner and no
  error. The message shape is normalized; the flow step is `notify` with
  `telegram` accepted as an alias; per-run events are `notified:<type>`
  (`telegram_sent:*` still read), the column `runs.telegram_on` keeps its name.
- The Welcome wizard writes through the same functions as the Plugins page;
  every step carries the "do not show again" box with its hidden `0`; every
  exit is a submit of that form; leaving also sets the session cookie.
- Skills are re-synced at startup and after every Plugins-page write.

## LLM layer

- `llmJson()` is the one transport for the hub's own questions and never
  throws; callers keep their own error style, throttle and defaults.
- Sources are `provider:<id>` or `agent:<id>`; a bare value means
  `provider:openrouter`. Strategy follows the source's declared `llm.schema`
  (`native`/`json_object`/`prompt`) with no extra coaxing; `native` still falls
  back to `result` and reprompts on a missing structured output.
- Responses are parsed tolerantly without evaluating text, validated with
  coercion, reprompted exactly once on parse/validate; a transport failure is
  never reprompted but moves down the chain.
- The chain (`job.mjs`): primary then fallbacks (strict comma list, junk means
  none); `transport` → next source at once; `config` → skipped and not
  counted, an all-config chain returns the primary's answer and alerts nobody;
  whole chain down → exponential backoff with jitter up to
  `llm_retry_attempts` (hard cap 10), first walk always complete. An agent
  source needs no model. `jobRouting()` is the one reader of per-job routing.
- An answer cut off at the token limit (`truncated`) is a `parse` failure at
  once, without a repair or recovery round; a recovery round that fails in
  transport reports the answer problem it was meant to repair, never its own
  404 — neither starts the transport backoff.
- A transport error carries the vendor's own words after the status
  (`HTTP 404: …`, `pluginJson()`), and the alert shows them.
- A job may say how much a thinking model may think (`jobReasoning()`,
  `llm_<job>_reasoning`); the deputy and the digest default to `off`, and the
  OpenRouter adapter falls back to `effort: low` (remembered per model) when an
  endpoint refuses `off` with "reasoning is mandatory". Their token limit
  (`jobMaxTokens()`, `llm_<job>_max_tokens`, default 32,000, capped) and a
  five-minute call timeout leave a thinking model room to finish.
- A job may bring its own transport budget (`jobRetry()`: attempts and a
  whole-call deadline, `llm_<job>_retry_*`); unset fields fall back to the
  global policy, and the cap of ten holds for both.
- Alerts: one per failure signature per window, a global hourly ceiling,
  suppressed counts named in the next message, no alert for `config` (the
  deputy's own one-time "no source" message is the documented exception).
- A coding agent as source declares `overhead: true` and the UI says so.

## Pages and live channel

- An opencode run's page shows its `chat.md`, every other run's its recording; no
  chat and no log is a state, not an error. `chat.md` covers ALL root sessions of the
  run and their subagents, stays at or under 2 MB keeping start and end, is complete
  when the run ends, and has mode 600 because it holds tool output.
- The hub has no authentication and binds `127.0.0.1` only; `vpn-proxy.mjs`
  binds exclusively to the VPN address (fail-closed: its unit is not enabled
  at boot), and its host allowlist plus origin check are the rebinding/CSRF
  fence. Nothing may open a second listener or relax either check.
- The hub repeats that fence itself (`hostOriginRejection()` in
  `web-helpers.mjs`, called by `route()` and the `/term` upgrade), because a
  browser on the server reaches 127.0.0.1 without the proxy: Host must be a
  loopback name (any port) or a name the proxy forwards (`FREILAUF_ALLOWED_HOSTS`,
  else `VPN_BIND:VPN_PORT`); a write or upgrade carrying an Origin must match
  that Host. A request without an Origin is not a browser and always passes.
- `events.mjs` imports nothing; the channel hangs on `addEvent()` in
  `db.mjs`, and every status write adds an event; title generation
  and archiving call `announceRun()` explicitly. An event carries a signal,
  never markup; the browser fetches a fragment rendered by the page's own
  function.
- Client rules: a row being renamed is skipped; a run the page does not show
  re-renders the tbody; `#term` is never part of a fragment;
  `location.reload()` after a kill stays (it closes the WebSocket and its tmux
  client); the sidebar swap waits while `#run-edit` or a panel field has
  focus, and the run-detail swap while `#run-edit` or `#run-case` has focus;
  the run multi-select lives in a Set and is re-synced after every swap.
- `vpn-proxy.mjs` is HTTP/2 with `allowHTTP1` for the WebSocket upgrade,
  filters hop-by-hop headers in both directions, turns `:authority` into
  `host` for the allowlist, and destroys the upstream request when the client
  closes. Static files are served from memory with an ETag and `no-cache`,
  validated by one `statSync`.
- `layout()` is async and never waits on a vendor: usage, balances and session
  memory are stale-while-revalidate and warmed at startup; `force` waits.
- The chosen repo travels as the `freilauf_repo` cookie, written by client and
  router through `requestRepo()`; `layout()` resolves `?repo=` → page context →
  cookie → first repo; a page fixed to one repo shows the other-repo banner
  and the live channel listens to both repos while they differ.
- The status sidebar is one aside on every page, refreshed every 30 s, with
  its own `data-repo`; every bar comes out of `quotaBar()`; counts link to the
  filtered overview; the fold lives on `#shell`. Incidents on archived runs are
  counted separately and link to `/archive?repo=&incidents=1`.
- Session memory is one measurement published by whoever measured it
  (`publishSessionMemory()`), invalidated when a cleanup run ends, and the
  block says how often it measures.
- Forms are `form.form-grid`; every grid selector carries `:not([hidden])`.
  The overview has seven titled columns plus the pick column
  (`OVERVIEW_COLS`).
- `settingsKeys()` (pages.mjs) is a function evaluated per save, so plugin
  settings registered after module load are in the allowlist.
- Terminal: write access only with `?ro=0`, set from `data-live` = session
  standing and pane alive, never from the status; OSC 52 from tmux is written
  to the clipboard (never answered for `?`, decoded via `TextDecoder`); while
  the pane has mouse reporting on, drags are forced to select locally
  (shift re-dispatch) and a click never copies; full screen uses the native
  API, cinema mode measures its height; toasts move into `#term-wrap` under
  full screen.

## Panels

- Panels are push, not pull; values are data, never markup; three states
  `fresh`/`stale`/`error`, the last two keep the old numbers dimmed; every
  reading carries its time; a refusal is an answer, never a 500; `''` becomes
  `null`, never `0`.
- Controls are declared data; an action is `argv` with a required `cwd`,
  placeholders substituted inside one element, no shell, no detach; submitted
  values are checked (range, empty number, unknown select value); `store`
  happens only on exit 0 when combined with an action; the outcome is state on
  the panel row (`lost` past its timeout), one command per panel at a time.

## Integration

- No agent merges or pushes to the base branch; the hub integrates when
  `repos.merge_mode='hub'`, and `'off'` is the old behaviour byte for byte.
- The finish gate hangs in `handleReport()` and stores the report first, then
  asks in order: uncommitted changes (`awaiting_commit`, nothing merged while
  dirty), no commits (`tip == base_sha`, closes as before), mergeable
  (`git merge-tree --write-tree --name-only`, touches no worktree).
- `runs.finish_state` is a sub-state of `running`, not a status value; a run
  in a finish state has reported, so pane death and session loss escalate
  `agent_gone` instead of failing it, the watcher raises no overrun or
  no-activity for it, and the deadline
  (`finish_started_at + repos.finish_timeout_min`) pauses during
  `waiting_help`.
- `fl-report` prints the hub's `message`; the report route must answer 2xx;
  channels without a caller get the text typed into the session, and
  `deliver()` repeats one only when its key changes or after two minutes, and an
  answer given over HTTP counts as sent. The commit request's key names no files
  (a busy agent changes the list all the time); a conflict's names the tip.
- The check loop has its own 5-second timer with `nextCheckDelayMs()`, at most
  two git checks at a time, cheap status via `git --no-optional-locks status
  --porcelain`, dry run only when the tip moved; `integrateTick(nowMs)` takes
  the time as a parameter.
- One job queue per repo; merges happen in the hub's own detached worktree
  under `FREILAUF_INTEGRATE_DIR` with the repo's extras applied; `merge
  --no-ff`, optional `merge_check` on the merged result, `push origin
  HEAD:{base}`; a rejected push retries once, a second rejection goes
  back to the agent like a conflict; any other push failure waits on a due time honoured by the loop
  (never a timer of its own), five failures escalate. Only after the push is
  the run `done`, are others told and flows fired — except under code review,
  where the run is `done` on submission and the merge follows the approval.
- Escalation ladder: `blocked_dirty` (three one-click answers),
  `resolving` → `blocked_conflict` after `merge_max_attempts` conflict runs,
  `blocked_error` (the git sentence is stored in `merge_error` and shown via
  `failureExcerpt()`, which keeps both ends), `blocked_no_remote`,
  `unmerged_*` for `failed`/`aborted` (never merged automatically, named,
  backed up, buttons on the detail page).
- The ladder ends: a merge attempt that fails outside the gate (the escalation's
  own retry, "Merge now") goes up the ladder and never back into the gate, whose
  deadline is over (`nextAfterFailure()`). `retryWorthwhile()` allows one retry
  per escalation and one per ended conflict run; a red check is repeated only
  when tip, base or command changed or a conflict run has ended. What the last
  attempt broke on is `runs.merge_failure`, in the database, so a restart neither
  repeats the check nor starts the count again.
- No escalation ends without an outcome: merging, a conflict run, or a block
  somebody is told about. `runs.escalation` holds its reason until then, and
  `resumeEscalations()` finishes at startup what a dying hub left half done.
- A red merge check ends as `blocked_error` and is named as such in the message,
  the incident and the conflict run's task, never as a conflict; a push or merge
  that git refuses without a conflict gets no conflict run.
- One block is one incident and one message: `merge_blocked` does not page by
  itself (`noNotify`), and `escalate()` runs once per run and cause, because the
  end of an agent or of a conflict run is reported over several paths;
  `integrateTick()` has a re-entrancy guard and reads each run again before it acts.
- A conflict run is an ordinary single run on its own `resolve/<short id>`
  branch, its setup from Settings → Merge via `setupToFormBody()`; it never
  starts a conflict run, never notifies, fires no flows
  (`flow_dispatched=1`, `merge_dispatched=1` at creation), gets no generated
  title, carries only `merged`, a review state (it is reviewed when the
  original is) or nothing, and every failure — a rejected review included —
  maps onto the original run.
- After every merge the other running agents of the repo are told (urgently
  when files overlap), never a run in `waiting_help`.
- Nothing lives only on this machine: the integrator knows no local merge; the
  operator's own base-branch commits are pushed by the hub (push only, never
  `--force`, divergence is a global incident); unmerged work is pushed as a
  branch (`branch_backed_up`); remote branches are not deleted.
- `anomaly:unpushed` means only "ahead of origin" (`branchOnRemote()`), and is
  not asked of a run whose `merge_status` is `merged` or `kept_on_branch`
  (`WORK_ON_ORIGIN`, one list, two readers).
- Branch rule under `hub`: no branch = detached, merged at the end, named
  `run/<short id>` where a name is needed; `keep_on_branch` (hub mode only,
  refused with no branch) keeps the dirt check, skips the merge, pushes the
  branch, fires no `run_merged`, and "Merge now" still works.

## Code review

- Optional and off by default; it only exists under `merge_mode='hub'`, and
  a repo or run without it behaves byte for byte as before.
- Three levels, nearest wins: run/agent `review` → repo `review_mode` →
  Settings → Code review `review_default`; the platform comes from the repo, else
  the global setting. `decideReview()` is the one decision, and `launchRun()`
  freezes it into `runs.review_platform` (`NULL` = legacy, not reviewed), so
  the prompt sentence and the end of the run agree.
- `keep_on_branch` and review exclude each other (the form refuses both), and
  a conflict run of a reviewed run is reviewed too.
- The finish gate is unchanged (clean, mergeable); where it would enqueue the
  merge, `submitForReview()` pushes the branch (`run/<short id>` when
  detached), opens or updates the review and closes the run as `done` with
  `merge_status='in_review'`; `run_merged` fires only on the real merge.
- An approval binds to `review_sha`: `integrateOne()` merges exactly
  `review_approved_sha`, and every path that reaches it unapproved submits
  instead; a later commit goes back to review.
- Change requests (internal comment or forwarded platform comments) are typed
  into the live session as a follow-up commission; the follow-up report
  re-submits the same review; with no session the request is refused, never
  dropped.
- External platforms are `review` plugins (`docs/plugins.md`): the platform
  approves and merges under its own rules, the hub polls `status()` once a
  minute from the integrator tick and records a platform merge through the
  same `finishMerged()`; the token stays in the hub process.
- The reviewer's diff is computed in `repo.path` with `--no-ext-diff
  --no-textconv`, never in the agent's working copy; an open review keeps its
  worktree and its session — retention, the cleanup agent and the archive
  skip it (`inOpenReview()`) — and the review states are in `WORK_ON_ORIGIN`.
- An approval is atomic (one conditional `UPDATE`), a platform change request
  the agent already answered is not re-flagged (`staleChangeRequest()`), and a
  platform link is rendered only for `http(s)` (`safeHref()`: `fl-report pr`
  lets an agent write `pr_url`).
- The trust boundary: review holds back what the HUB merges. An unsandboxed
  agent runs as the operator's user and could push to the base branch or call
  the hub's local API itself; only a sandboxed run is actually fenced off, and
  a platform's branch protection is the stronger guarantee.

## Reports and follow-ups

- `handleReport()` accepts a first report only in `running`/`waiting_help`;
  the three cursor end channels together notify exactly once (`notified:*`
  per run). cursor's `finishByTurnEnd()` fires only from `running` and
  never inside the finish gate: a later turn's closing words must not overwrite
  the agent's report; where a turn end opened the gate they are added.
- A hook that fired for a subagent (the plugin's `subagentHook`) is dropped
  whole; read as the run's, it merges work the agent is still doing.
- A turn end that leaves background work of the agent's own running (the plugin's
  `pendingWork`) closes no run and takes up no follow-up; the next turn end
  without any does. `null` from `pendingWork` is no turn end and is dropped.
  The same in the finish gate where a turn end opened it (no check, no deadline
  meanwhile); an agent that reported there is merged whatever still runs.
- A task that ended DURING the turn (`_task_end`) holds the run as well, until the
  next turn end or, where the agent had read the result already, `_settled`; one
  that ended while the agent sat idle behind it does not, because the turn that
  just ended was the one it was woken for. Known gaps, each closing the run one
  turn early: a background subagent that ends during a turn (Grok announces it
  only through `SubagentStop`, which foreground subagents fire too); a monitor
  that ends during a turn one of its own events started; and, where the repository
  brings its own `.cursor/hooks.json` and no prompt hook is installed, a command
  that ends while the agent answers a typed line.
- Whether a turn end opened the gate is `runs.gate_by_turn_end`, written with
  every `done`, never read out of the report's text.
- Such a wait (`runs.background_wait`) never ends a run by the clock, because
  the hub cannot tell a test run from a dev server: after ten silent minutes
  the agent is asked, once per set of tasks (not while an incident is open), and
  the overrun alarm reaches the operator or the supervisor. The agent's own
  report ends the wait, whatever still runs. A held follow-up has an open
  commission, so that its alarm has a clock. A follow-up without new commits is
  not held: there is nothing to merge, and a server the operator asked for stays.
- A report from a finished run is a follow-up: same command, appended to
  `report_md` and kept in `followup_md`, same finish gate with
  `finish_started_at` reset, `followup_open` tells the integrator's three ends
  to call `completeFollowUp()` (event, flows re-armed, notification); the
  status never changes.
- A follow-up commission opens when the operator sends into a finished run
  (`POST /send`), a supervisor nudges it (`followup_started {via:'supervisor'}`)
  or the agent's hook reports a submitted line
  (`_working prompt`); it displays as running, runs the expected duration
  from the commission (`watchFollowUps()`, its own anomalies and notify type),
  restarts its clock on each new human line (`restartCommissionOnWorking()`),
  and measures the runtime pair on that clock (`runtimeClock()`).
- A commission that is given up (`abandonFollowUp()`: closed session, dead
  pane, kill route, the end-followup button) ends the clock and assesses
  leftovers from `merged_sha ?? base_sha`, refusing to write `nothing` over
  an existing answer.
- `fl-report reply` is the one report kind that is not about the work: from a
  working or a finished run it writes a `reply` entry into the run's own case
  file and changes nothing else (no status, progress, help or commission); an
  identical reply with no nudge since is written once, so an inbox replay is
  not a second reply; an empty one is refused by `fl-report` itself, because a
  refusal from the hub would be filed in the inbox.
- `runs.telegram_on` unticked means no message about this run on any
  channel; the suppressed message is written as `notify_muted` and the
  notified flag is not set.
- A message names the run first (title, agent, repo, harness/model).

## Notifications: deputy and daily digest

- `routeFor()` (`server/triage.mjs`, `ROUTES`) decides every `notifyRun()`
  type; a type the table does not know is urgent:

  | Route | Types | In the smart mode |
  |---|---|---|
  | urgent | `help`, `access`, `merge_blocked`, `review_changes`, `review_resolver`, `aborted_unmerged`, `followup_unmerged`, `unpushed`, `start_failed`, `max_runtime`, `supervisor_question`, `escalation`, `supervision_parked`, `supervision_round_stuck`, `schedule_blocked` | sent at once, unchanged (also in "urgent only") |
  | deputy | `done`, `failed`, `followup`, `followup_failed`, `exit_without_report`, `pane_died` | the deputy decides |
  | interim | `overrun`, `followup_overrun` | the deputy decides, without a report |
  | digest | `deferred`, `resolving`, `review_merged`, `review_closed` | only in the digest; judged like interim while the digest is off |
- A supervisor round's own `done` and `followup` are neither sent nor noted
  (`roundQuiet()`, asked by `routeMessage()` and `noteReport()`; `sweep()`
  skips a round that ended `done`), in every mode, because a round per
  interval would be a message per interval; its other types go their usual
  route.
- The modes: `classic` sends as always, `smart` lets the deputy decide,
  `urgent` sends only the urgent route; an update stays `classic` with the
  digest off, so nothing changes and nothing costs until the operator
  switches it on.
- Every end of a piece of work gets one `report_notes` row while the deputy
  or the digest is on, also muted, blocked, aborted and conflict-free runs:
  a report creates its note synchronously before the first `await`, ends
  without a report are found by `sweep()`; only runs that ended after
  `triage_since` are swept, and a conflict run gets none.
- A note's key is (run, report number, `launch_no`); `launch_no` counts every
  launch (start, retry, resume), so a second launch is a second note; a
  follow-up that failed or was abandoned has an `event` note keyed on its
  event, because it has no report number of its own.
- A note is assessed when `resultFixed()` holds (ended, out of the finish
  gate, no follow-up open, no conflict run working — or blocked, kept on its
  branch, in review) and 70 s passed without a non-deputy event, or 6 h after
  it was created; one at a time, oldest first.
- The deputy's system prompt carries the operator's rules (general, then the
  repository's, which win for what they cover); the user prompt carries only
  data, every quoted text masked (`escapeData`) so a report cannot close its
  tag; numbers and comparisons are computed by the hub, and 0 tokens reads as
  "unknown".
- `decideLevel()`: outside the smart mode nothing is sent; the run's mute
  switch wins over everything; a run or follow-up the operator ended
  (`aborted {by:'user'}`, `aborted {source:'web'}`, `followup_abandoned` from
  the page) is summarised but never announced, and one a supervisor ended
  (`{by|source:'supervisor'}`) is not the operator's; "always" turns none into info
  for reports, never for an interim check; "only critical" sends critical
  only.
- A deputy message is the level, project and name, the deputy's sentences
  and one button to the run — no attachment; the model never writes a URL.
- The deputy has its own transport budget (3 attempts within 2 minutes unless
  set); when it cannot answer, the hub writes a fallback line from facts for a
  failure (or for "always"), and the lines are sent as ONE message at most
  every 10 minutes, from the table, so a restart loses none; "only critical"
  does not hold a failure line back (without the deputy nobody can say a
  failure is not critical); the note's summary falls back to the start of the
  short report.
- Switching the deputy or the digest on again expires what was left open when
  it was switched off; nothing older than `triage_since` is assessed or sent.
- A digest counts the schedule slots of its period shifted back by five
  minutes, so a slot whose start is still being written belongs to the next
  digest and no slot is counted twice.
- The smart mode cannot be switched on without a usable source; when the
  source disappears later the deputy says so once itself — the one exception
  to "no alert for `config`" in the LLM layer.
- `notify()` records every message a channel took in `sent_messages` (30
  days); the deputy reads it as "what the operator was told", from any source.
- The daily digest covers the time since the last one (24 h the first time);
  a hub that was off sends ONE catch-up digest; a slot already past when the
  digest is switched on does not fire.
- The digest reads only assessed notes (`done`, `fallback`); one still
  waiting for its result belongs to a later digest.
- An open problem ends with the agent's next good run, also a supervisor's
  finished round, which has no note; a bad assessment is not told once a later
  one of the same run is good (a report that arrived after the run was closed).
- The digest prompt never holds a report: at most five summaries per agent,
  routine agents only as `routine_count`; `quiet`, `open_days`, the counts and
  the missed starts are computed by the hub; what waits for the operator is
  always in it.
- The scheduler writes every due slot to `schedule_log` (one row per agent
  and slot, `starting` before the start and updated with what came of it, also
  when a deferred start goes later); slots the scheduler never saw are added
  from `scheduleDue()` for cron and weekly schedules only.
- A digest link exists only for a ref the hub handed out (`r1`, `a1`); an
  unknown ref renders as its words.
- When the model cannot write the digest, the hub writes it from the same
  facts (`plainDigest()`): what waits, what failed, missed starts, what is
  done, each linked — never only a count. An archived run waits for nobody.
- An agent counts as routine when it ran like yesterday or when every run of
  it succeeded and the deputy found none worth telling; the prompt holds no
  `<waiting_for_you>` block when nothing waits, and a "❓" line is removed
  from the answer then.

## Attention

- `runs.agent_state` (`working`/`waiting`, NULL for a harness without hooks)
  is written only by the agent's own hooks via `_working`/`_waiting`/
  `_turn_end`; root session only, event only on change, `agent_state_at`
  refreshed every time.
- `_working prompt` opens a follow-up commission at once and ends a help
  call; `_working tool`/`busy` only after the grace window since the last
  report; an `injected` head (`injectedSubmission()`, measured shapes at the
  start of the line, bounded, stored nowhere) opens nothing and answers no
  help call.
- A nudge's echo (`submissionKind()` → source `supervisor`) opens nothing,
  restarts nothing and answers no help call, because the nudge already did
  each of them as the supervisor's: it is recognised by the tag the hub types
  first, or — where the hook sends no head — by
  `runs.nudge_typed_at` within `NUDGE_ECHO_MS`, once (the reader clears it);
  any other absent head is a person's, as it always was.
- A message the hub types for itself (gate, "main has moved", review, sandbox
  refusal, a flow's text) goes through `sendHubMessage()`, whose typed tag
  `<freilauf-hub>` makes its echo the source `hub`; the prompt of an automatic
  resume carries the same tag, and the goal is known by the forms its plugin
  names (`goal.echoes`). It opens no commission, restarts none
  and answers no help call, however many arrive and however late, because a CLI
  hands its queue over one by one after the merge. The operator's text from the
  send form and of a revive is a person's and is never tagged. Two exceptions: a
  flow's slash command goes out untagged, and opencode reports `busy` without a
  text, so there only the grace window protects a finished run.
- `agentWaiting()` is the one predicate for the five readers and is the
  agent's word unless `last_activity_at` contradicts it by more than
  `ATTENTION_STALE_MS`; silence never overrules a hook.
- `last_activity_at` is what the agent wrote, never a file mtime that the CLI
  rewrites in batches (`claudeTranscriptReading()` reads the newest record's
  timestamp).
- The first key a person types into the terminal or the send route flips
  `waiting` → `working` and nothing else (`noteOperatorInput()`,
  `isOperatorInput()` drops mouse and focus reports); a nudge does the same
  with the source `supervisor`, never as the operator.
- The two columns are NULLed with the session (exit, pane death, kill,
  retry, resume).

## Watcher and incidents

- An opencode provider error reaches the run whose session it belongs to, and no
  other: `opencode.log` for opencode 1, the store for opencode 2, only new bytes or
  rows, through a claimed cursor. It starts yellow and goes through
  `assessIncidents`. The recording's scan stays next to it, because a sandbox or
  another version can leave this source empty.
- opencode's store and log are only read, never locked and never held open across
  a pass.
- `tick()` has a re-entrancy guard and `claimOffset()` names the log offset it
  replaces, so two readers cannot report one line twice.
- A full-screen TUI prints no lines, so the recording's scan is blind to it: a CLI
  whose blocking dialogs reach no hook, transcript or store declares them as
  `screens`, and the watcher reads the rendered pane. A dialog counts only as a
  whole, near the bottom edge and with no input box below it, so its text on a
  working agent's screen is no hit. It is red at once, one occurrence per standing
  (`screenIsNews()`), and one resolved by hand stays resolved until the agent has
  worked again or the dialog was gone in between.
- That holds for a finished run too while its agent still owes work
  (`finishedButOwesWork()`): `done` closes such an incident only once nobody
  expects anything of that agent any more, or its session is closed.
- cursor's usage limit is `billing_error`: it lasts until the billing cycle ends and
  only a person can lift it earlier. Nothing retries it, and no gate holds cursor
  runs back.
- A hub-ended session is not a provider fault (`isSessionStopped()`); a hook
  report from a foreign claude session id is ignored
  (`foreignClaudeSession()`); a working agent is never escalated
  (`agentCopedAfter()` vetoes repetition, silence, reopen and recurrence on
  an open incident; a dedupe still counts once; an escalating occurrence is
  never an echo); an echo writes no event.
- Silence is an argument only where activity is measured
  (`measureActivity().measured`); an unmeasured harness is unknown, never
  silent, and `no_activity` is not raised while the agent says it waits.
- Both overrun thresholds are measured from the last progress report
  (`overrunClockFrom()`); `notified:overrun` stays set after a retraction.
- `no_activity` is retracted when activity resumes; `quota_full` when the
  window refills; every in-flight anomaly colour ends when the run reaches
  `done` (`anomaliesSettled()`, `IN_FLIGHT_ANOMALIES`; a `failed`/`aborted`
  run keeps its colour; an open commission is not a fence); `unpushed` settles
  when the work is on origin.
- `incidentGoneReason()`: `done` closes everything but `merge_blocked`; red
  on a running run closes only on activity after the last occurrence plus ten
  quiet minutes; yellow after thirty; red on `failed`/`aborted` stays;
  `merge_blocked` and `provider_down:*` never by time.
- A red incident pages after the grace period and only if still open; an
  announced incident announces its recovery.
- `needsHuman(v, run)` takes the run row: auth/billing/model errors always; a
  red incident on a run that did not come through, including a running run
  past the grace period whose agent has not coped since.
- `typeFromText()` files every vendor sentence that means "no money" under
  billing, checked before rate limit; an HTTP status counts only next to an
  error word; the log exception list is case-insensitive and skips source
  lines, test ticks and "is detected" phrasings.
- opencode activity and tokens are read over the run's session TREE (root =
  newest parentless session of the worktree created with the run,
  descendants via `parent_id`, timestamp from session/message/part).
- cursor's end is detected by the `stop` hook and the transcript's
  `turn_ended` (which closes nothing during a `background_wait`); the transcript is its activity source.
- The `_pane_died` format is `|`-separated, `exitStatus()` compares before
  converting, and a missing exit code is never read as 0.
- `pushOperatorBase()` runs for inactive repos too.
- An expired login must not block an agent past the login's return
  (`server/login-recovery.mjs`): a `running` run with an open `auth_error` whose
  screen shows the failure is ended when its agent has a slot within 24 hours that
  will start (pipeline on, repo active) and the run holds no work, otherwise resumed (at most three times). "Back" means the
  CLI's login store was written after the agent stopped, has not expired and has
  been quiet for five minutes (an operator may have logged in inside that
  session); no probe, no model. Resuming scheduled agents instead would start at once what
  their schedules keep apart. Runs waiting for help and sandboxed runs are left alone.
- A run's token counts sum only `output_tokens` as output; the three
  prompt-side fields are input; totals cover the whole transcript.

## Sessions

- A run's `log.txt` stays at or under 5 MB (`bin/fl-log-cap`, for every coding
  agent) and at or over 2 MB after a cut, because the watcher reads up to 2 MB per
  pass. The filter never stops draining stdin and never takes the session with it;
  a running session that lost it gets it back (`ensureLogPipe()`). A log from before
  the cap that is at or over the high-water mark when a run resumes moves aside whole
  (`log.txt.before-cap`); a smaller one simply continues and is cut like any other.
- `runs.log_offset` counts every byte the run ever printed; the file's header says
  how many are gone, and only `server/run-log.mjs` translates between the two.
- `tmuxVerdict()` answers `ok`/`no_server`/`unreachable`; `sessionGone()` is
  tri-state and the watcher skips a run on `null`; a live run's disappearance
  is confirmed by `has-session`; `tmux_gone` and `tmux_unreachable` are global
  incidents that do not resolve by time; the cleanup passes do nothing while
  tmux is unreachable.
- "Last activity" is `window_activity`, overriding the session field only
  where newer.
- The sessions page hides running sessions by default (`displayStatus()`
  decides "running", including an open commission), asks before ending one,
  sorts oldest first, never blocks, and `POST /api/sessions/kill` takes any
  number of names.
- Retention counts from the earlier of the run's end and the pane's death;
  an open commission means not finished; a dead pane wins; automatic closing
  touches only sessions carrying a run of this hub.
- The run's terminal is writable as long as its session and pane are;
  `/api/runs/<id>/kill` on a `failed` run sets `aborted`, on `done`/`aborted`
  only closes the session; the route, a supervisor's `end` and the clock's end
  of a stuck round are one function (`endRun()`, `by` `user`, `supervisor` or
  `hub`), differing only in attribution, and the latter two also announce
  unmerged leftovers, because the operator did not see it happen.
- `reconcileClosedSession()` is the single place a closed session becomes a
  run event (abort with reason, flows fired, commission abandoned).
- Session memory is measured through `listSessionsSnapshot()` for the whole
  machine; a sandboxed session's memory is asked of the runtime.
- One prefix table for the shell tools (`bin/fl-harness-tags.sh`, plus the
  `harness-tags` file for plugin tags).

## Repos and archive

- Only terminal statuses are archivable, and not one with an open follow-up
  commission (`archivable()`, one rule for row, bulk box, page and route);
  every path archives through `archiveRecord()` (`server/archive.mjs`), a refusal per run never holds
  up the rest; archiving closes the session by the `archive_session_*`
  settings on two paths; the watcher, the flows and the incidents keep their
  view of a run whether it is archived or not — only displays that promise
  rows (the sidebar's overview-linked count, the read API's `archived` filter),
  the retention and title-retry passes, the supervisor's refusal and due
  check (an archived run is not a case) and the parked list of Settings →
  Supervision read `archived_at`.
- The watcher archives a finished run by itself `auto_archive_days` (default 7,
  `0` = never) after the last thing that happened to it: its end, its last
  activity, its newest event (a merge or review decision, a follow-up, being
  taken out of the archive) or its newest case file entry (an answer, an
  unparking, a resolved escalation), the hub's own tidying aside (`autoArchive()`, event
  `auto_archived`). It is stricter than the button
  (`autoArchiveDue()`): only a settled merge state, not in the finish gate, not
  about to be resumed, and no standing session, so it never cuts the session
  retention short; nor (`stillWaited()`) with an unanswered supervisor question, a
  parked case, an unresolved escalation, an open `merge_blocked` incident or, in a
  repository the hub merges, `done` without a merge state. Any other open incident
  does not hold it: old failures nearly always carry one, and the sidebar goes on
  counting it as open in the archive. It deletes nothing and closes nothing.
- `repos.active=0` removes the repo from every dropdown and starts nothing
  (manual path included) while history stays reachable through an explicit
  `?repo=`.
- Delete requires the exact name as `confirm`, refuses with work in flight,
  deletes child rows first in one transaction, and touches no checkout,
  worktree or run directory.
- The read API is read-only; `?status=` selects by `displayStatus()` and an
  unknown word is a 400 naming the valid ones; every row carries
  `display_status`; `liveness.pane_alive` is tri-state.

## Supervision

The contracts are `docs/supervision.md` (the supervisor's commands, the nudge,
the case and transcript routes) and `docs/escalations.md` (an external
resolver's routes).

**Who supervises**

- The supervisor flag exists on agents only and is copied to the run
  (`runs.supervisor`): only the agent form can set it (`runDefFromForm()` with
  `agentForm`) and `defFromFlowProps()` forces it off, so no request, favorite,
  Quick Run, conflict resolver, cleanup agent or flow-started run can act on
  other runs.
- Only the supervision clock and "Start now" (`startSupervisorRound()`) start a
  flagged agent: the scheduler's tick and catch-up skip it and a flow's
  `start_agent` and `toggle_agent` answer it like a switched-off agent, because
  a round without a case list costs a full context for nothing.
- One supervisor per hub: `activeSupervisorAgent()` is the lowest id among
  flagged, switched-on agents in active repositories, and the agents page, the
  agent form and Settings → Supervision name the others; unflagging,
  deactivating or deleting it makes the clock quiet and the platform-rules
  lines disappear from the next launch.
- A caller qualifies by its own `runs.supervisor = 1` while it is still working:
  a round keeps working after its agent is unflagged until it ends, and a
  finished round is refused because its token outlives it.
- `runs.supervision_off` is a single-run start option (`runStartFromForm()`),
  never a definition field; every change writes `supervision_off` or
  `supervision_on`; the form checkbox and the run-page switch render on every
  run but a supervisor run, also while no supervisor is active, so a run is
  taken out before a supervisor is switched on.

**The channel**

- `POST /api/runs/<own id>/supervise` is one route on both listeners, served by
  `handleSupervise()`, the bearer required on both and matching the run in the
  path; a new operation is a `registerSupervisorOp()` entry, never a branch in
  the route, and the socket's allowlist stays at its three routes.
- `supervisionRefusal()` is the one authorisation check: the caller is a working
  supervisor run, and the target is not the caller, another supervisor run,
  taken out of supervision, archived or unknown; an ambiguous short id is
  refused with its candidates.
- `FL_RUN_TOKEN` reaches an unsandboxed run only when `runs.supervisor = 1`, so
  every other run's environment stays as it was.
- What an agent reads (refusals, answers, the bundle, the case list, the round's
  block, the nudge header) is an English literal with durations from
  `fmtDurationEn()` and exclusions in words (`EXCLUSION_WORDS`), every age
  computed by the hub; what the operator reads goes through `t()`.

**The case file**

- `server/supervision.mjs` is the only writer of `case_entries` and
  `case_state`; `addCaseEntry()` bounds the text, accepts only the listed kinds
  and authors, and announces the run, because an entry is not an event; the
  hub's own facts go into `data`, so the page renders them through `t()`.
- `case_entries`, `case_state` and `escalations` reference `runs(id) ON DELETE
  CASCADE`, and repository deletion removes their rows explicitly in its
  transaction.
- `GET /api/runs/<id>/case` and `/transcript` are read-only and bounded; only
  the supervisor route's `bundle` records a look (entry, `last_look_at`,
  fingerprint, rounds without a change).
- The case section (`#run-case`) is always rendered and part of the run-detail
  fragment, hidden unless the case file has entries or, on a run that is not a
  supervisor run, a supervisor agent is active; the operator's answer needs a
  text or a choice and is accepted with no question open.

**When a run is a case**

- `dueVerdict()` is the one due predicate — pure, fed by `caseFacts()`, applied
  by `dueCases()` — and its exclusions come before its conditions: a
  supervisor, taken-out, archived or conflict run, or one ended by the operator
  (the kill, or its last follow-up abandoned from the page), a flow or a
  supervisor, is never due.
- `dueCases()` takes as candidates only runs that are working, ended since
  supervision began in a state that can be due, or carry a look-again time or
  unseen news, working runs first, so runs that ended fine never push an old
  stuck run past the candidate fence; a hit fence is said in the answer.
- `supervision_since` is set once, by the first due check while a supervisor
  agent is active, not when the flag is saved; a run that ended before it is
  never due for how it ended, so switching supervision on does not make the
  past a case.
- "Waiting since" is the newest `agent_waiting` event, and waiting for help is
  due only after the same threshold, so the supervisor does not race the
  operator who was paged.
- "Done but unmerged" is a case only where `merge_mode = 'hub'`.
- A closed case or a pending look-again comes back only on news (a reply,
  answer or escalation result newer than the last look or the closing,
  compared by entry id) or when `stateFingerprint()` changed while a due
  condition holds; the fingerprint holds no ages and no activity, so the clock
  alone never changes it.
- Without news a case is not due again within the interval after a look or after
  a round took it (`last_round_at`); the bundle ignores `last_round_at`, so the
  round that took a case sees why.
- A case is parked (`parkCase()`, announced once as `supervision_parked`) after
  `PARK_AFTER` rounds looked at the same fingerprint (a round counts once however
  often it looks, because the fence is about rounds spent; a look outside any
  round counts each time) while it is a case (due, or held
  back only by its interval or look-again time — never a healthy run or a
  closed case), or when it would be handed to a round after that many rounds
  that never looked at it; it comes back only on news, on a changed
  fingerprint with a due condition, or by the operator's un-park (a look-again
  time of now, reopening a closed case too).
- A closed or parked case that is due again is reopened or un-parked for real
  (`applyVerdict()`: a `reopened` entry or an `unpark` action) before a round
  takes it or a look is recorded, or the next look would read it as closed.

**What the supervisor sees**

- The bundle fences untrusted text (titles, prompts, transcripts, entries,
  payloads) in `<data>` with `<`, `>`, `&` escaped, so nothing inside can close
  the fence and read as the hub's words.
- The bundle of a run whose session or worktree is gone still answers and says
  so; what nobody could read is `null` or "unknown", never 0 or "clean", and
  `worktreeSummary()` never fetches, collects a clone's tip or dry-runs a merge.
- One transcript shape for every coding agent: the plugin's `transcript()`
  first, then the live pane's screen (`fallbackPlan()`: an unanswered tmux is
  "unknown" and the screen is not read), then the cleaned recording, `source`
  naming which and everything bounded; what a reader read is never written to a
  log, an event or an entry, because it can hold a secret the agent printed.

**Acting**

- Only the hub writes a nudge (`composeNudge()`): the constant tag
  `<freilauf-supervisor>` as keystrokes — no digits, because in a numbered menu
  a digit is a choice — then a pasted header naming the supervisor run and the
  text, control characters other than newline and tab removed and the
  envelope's tag inside the text neutralised; a text over `NUDGE_TEXT_MAX` is
  refused, never cut, and one nudge per run is typed at a time.
- A nudge reuses the functions behind `POST /send`, never the route, and
  decides what it meant from the run read again after typing:
  `supervisor_message` always, `help_answered` / `followup_started`
  `{via:'supervisor', by}` by the run's state, a `message` entry; nothing a
  nudge writes reads as the operator, and the handover history lists nudges in
  a block of their own.
- A nudge is refused, with nothing typed or recorded, when the run has no live
  session, its pane is dead, tmux cannot say, or it has had
  `supervision_nudge_limit` nudges since the operator's last answer (counted
  from the answer, so an operator who says "go ahead" does not lock the
  supervisor out).
- The header is authenticated only as far as the per-run token reaches: on an
  unsandboxed machine any local process can type into any tmux session, and
  `tmux show-environment` shows a supervisor run's token; a sandbox makes it a
  boundary. The README, `SANDBOX.md` and `docs/supervision.md` say so.
- The platform rules explain the tag and `fl-report reply` only to a run
  launched while a supervisor agent is active that is neither a supervisor run
  nor taken out; a supervisor run gets its own line instead of the help line;
  without an active supervisor the prompt is byte for byte what it was.
- `nudge` and `end` refuse an integrator's conflict run (`resolves_run_id`),
  because acting on it would fight the merge it exists for.
- A case has at most one open question; it goes out on the urgent route with
  `dedupe:false`, a muted run gets the entry and no message, and the supervisor
  is told which happened.

**Escalations**

- `server/escalations.mjs` is the only writer; every transition is one
  conditional UPDATE, so two resolvers cannot both win; `summary` and
  `run.title` leave the hub as one line without control characters, bounded;
  the same class about the same run is refused while one is open or claimed.
- Raising writes an `escalated` entry; resolving or dismissing writes a
  `resolved` entry (author `resolver:<by>`, else `resolver:<claimed_by>`, else
  `operator`), which makes the case due; the escalations page resolves and
  dismisses through its own routes as the operator, so no caller of the
  contract routes can write as the operator.
- With `supervision_escalation_grace_minutes` at 0 the operator hears of an
  escalation when it is raised; the clock's timed announcements
  (`escalationNotices()`) run on every pass whether or not a supervisor is
  active, because an escalation that exists must not be swallowed, and mark
  what they sent, so none is repeated.

**The clock and its rounds**

- The clock is `supervisionTick()` in the watcher pass, fenced by
  `FREILAUF_SUPERVISION_OFF`; no model is asked whether anything is due, and a
  pass that finds nothing due starts no run and writes no event.
- One round at a time: a run carrying a `supervision_round` event that is
  running, waiting for help, deferred, scheduled or has an open follow-up holds
  the clock; a new round starts at most once per interval, measured from the
  newest round's stored start so a restart does not reset it, and the due check
  runs at most once per interval per process.
- A round starts through `startForAgent()` and so passes the budget gate (a
  deferred round holds the clock); a clock-started round needs `pipeline_on` and the agent's
  `active` switch, and counts against its repository's `max_parallel` without
  being gated by it, like the cleanup agent.
- A round's case list is its `supervision_round` event, written by `startRun()`
  before the launch so the agent's first `fl-supervise cases` finds it; `cases`
  answers exactly that list and `cases --due` what is due now; every case it
  took gets `last_round_at` and one more `handouts_unlooked`.
- The round's block (`roundBlock()`) lists at most
  `supervision_cases_per_round` cases most urgent first, fences every title,
  repository and agent name as data, tells the round to look first and never to
  call `fl-report help`, and says "nothing is due" when the list is empty.
- "Start now" runs the due check by hand, ungated by the pipeline, the interval
  or the fence; it is refused for a flagged agent that is not the active
  supervisor, while a round holds the clock, and while another start is in
  progress (one latch shared with the clock, because the round marker is
  written only after `startRun()`'s awaits), so a hub never has two rounds.
- A round open longer than max(2 × interval, 3 × its expected minutes) —
  measured from its open follow-up's commission when there is one, never while
  deferred or scheduled — is ended through `endRun({by:'hub'})` and announced
  once as `supervision_round_stuck`, its follow-up given up whatever its
  status, because a supervisor round is never a case and nothing else would end
  a round that hangs.
- Settings → Supervision writes only its five keys: `''` means the default, a
  value is a whole number in its range, 0 is valid only for the escalation
  grace, and a save with one bad field saves nothing; a value outside the range
  that reached the database otherwise is held to it when read
  (`supervisionSetting()`), so a stored 0 cannot switch nudges off.

## Skills

- Installed at user level only, into the smallest covering set of directories
  (`coveringUserRoots()`), as copies; every installed directory carries
  `.freilauf-skill.json` with the installation's coordinates; removal takes
  back only what the hub wrote (marker-guarded), a foreign or operator-owned
  directory is refused and reported, adoption is an explicit button.
- `skills_install` off removes everything; content refresh only with
  `skills_auto_update`, measured by hash over the whole tree
  (`__pycache__`/`*.pyc` excluded on both ends); `skills_selected` absent means
  all; the `shared` skill rides along and is not listed.
- The three copies of `scripts/fl-options.py` are byte-identical (unit test);
  `check` refuses a provider-based coding agent without a provider, reading
  the rule from `/api/providers`.
- `FREILAUF_SKILLS_HOME` is set by every suite.

## Tests

- The e2e suite is a second hub in `test/sandbox-env.mjs` with its own port,
  database, repo with a bare origin, stub `fl-start` and credential fences;
  the stub writes every session it creates to `sessions.txt`, both suites
  answer SIGINT/SIGTERM/SIGHUP, and a starting sandbox sweeps a dead one's
  list in parallel (`sandboxOrphaned()` never sweeps a live or kept sandbox).
- The suites own the clocks: `FREILAUF_WATCHER_OFF`,
  `FREILAUF_INTEGRATOR_OFF`, `FREILAUF_SANDBOX_REAPER_OFF`,
  `FREILAUF_SUPERVISION_OFF`; watcher passes, `integrateTick(nowMs)` and
  `supervisionTick(nowMs)` are called by the test.
- A green run of the container layer proves the hub's own argument shapes and
  refusals only; anything depending on a daemon or image has to be run once
  against a real one.
- `test/browser.mjs` drives real Chromium (Playwright) and fails on any
  console exception; `test/proxy.mjs` counts upstream sockets; both report
  themselves skipped and green without their dependency. `test/deploy.mjs`
  runs with `HOME`, deploy dir and `PATH` in a sandbox and shim binaries.
- A browser test whose premise can give way (a mode set in the pane) asserts
  the premise again after the gesture; a fixture that tmux may not record
  (exit status) is rebuilt until it is.
