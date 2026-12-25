// Freilauf — SQLite via node:sqlite (zero dependencies; the fallback better-sqlite3
// would be API-compatible enough to swap out this wrapper).
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
// events.mjs imports nothing at all — deliberately, so that the module which
// everything writes through can be imported from anywhere without a cycle.
import { publish } from './events.mjs'
import { env } from './env.mjs'
import { dataDir, dbPath } from './paths.mjs'

const DATA_DIR = dataDir()
mkdirSync(DATA_DIR, { recursive: true })

// `dbPath()` answers both halves of the question at once: the directory may
// still be the one from before the rename, and inside it the file may still be
// called `cc-hub.db`. A database that exists is never left behind.
export const DB_PATH = dbPath()
export const db = new DatabaseSync(DB_PATH)
db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;')

db.exec(`
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT
);
CREATE TABLE IF NOT EXISTS repos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  path TEXT NOT NULL,
  base_branch TEXT NOT NULL DEFAULT 'main',
  worktree_extras TEXT NOT NULL DEFAULT '[]',
  prompt TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS agents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_id INTEGER NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  -- Unique per REPO, not per hub: two repos may each carry an agent called
  -- "nightly". The one-time migration in agentNameUniquePerRepo() rebuilds
  -- existing databases, which still carry the old global UNIQUE on name.
  name TEXT NOT NULL,
  -- No CHECK on the harness: coding agents are PLUGINS, and one may be loaded
  -- from disk after this file ran (see dropHarnessCheck() below).
  harness TEXT NOT NULL,
  model TEXT,
  prompt TEXT NOT NULL,
  branch_mode TEXT NOT NULL CHECK(branch_mode IN ('keiner','neu','fest')),
  branch_pattern TEXT,
  expected_minutes INTEGER NOT NULL DEFAULT 45,
  schedule TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(repo_id, name)
);
-- Favorites: the SETUP half of a run definition under one name (coding agent,
-- provider, model, effort, extra skills, attached flows). Deliberately WITHOUT
-- the prompt, the branch rule and the duration — those belong to the task,
-- not to the setup.
-- Deliberately without a CHECK on harness: see dropHarnessCheck() below —
-- a CHECK rule would be a table rebuild for every new plugin, and since coding
-- agents can be loaded from disk it could not be written at schema time at all.
CREATE TABLE IF NOT EXISTS favorites (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  harness TEXT NOT NULL,
  model TEXT,
  provider TEXT,
  or_provider TEXT,
  or_routing TEXT,
  effort TEXT,
  skills TEXT,
  flows TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  repo_id INTEGER NOT NULL REFERENCES repos(id),
  agent_id INTEGER REFERENCES agents(id),
  started_at TEXT NOT NULL DEFAULT (datetime('now')),
  ended_at TEXT,
  status TEXT NOT NULL DEFAULT 'running'
    CHECK(status IN ('scheduled','deferred','running','waiting_help','done','failed','aborted')),
  -- Definition copy (the run later shows what it was REALLY started with)
  harness TEXT NOT NULL,
  model TEXT,
  prompt TEXT NOT NULL,
  prompt_extra TEXT,
  branch_mode TEXT NOT NULL,
  branch_pattern TEXT,
  expected_minutes INTEGER NOT NULL,
  tmux_session TEXT,
  workdir_effective TEXT,
  worktree TEXT,
  branch_expected TEXT,
  branch_reported TEXT,
  pr_url TEXT,
  main_sha_start TEXT,
  exit_code INTEGER,
  report_md TEXT,
  help_text TEXT,
  help_answer TEXT,
  last_activity_at TEXT,
  quota5_start REAL, quota5_end REAL,
  quota7_start REAL, quota7_end REAL,
  cost_eur REAL, cost_usd REAL,
  tokens_in INTEGER DEFAULT 0, tokens_out INTEGER DEFAULT 0,
  rate_limit_hits INTEGER DEFAULT 0,
  tmux_closed_at TEXT
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  ts TEXT NOT NULL DEFAULT (datetime('now')),
  kind TEXT NOT NULL,
  payload TEXT
);
-- Incidents (rate limit, provider outage, auth …): ONE record per (run, type)
-- that is open, gets resolved, and REOPENS when it recurs — like an auto-alarm.
-- events is not suited for that: an append-only log knows no state.
-- run_id NULL = a global incident (provider pulse), belongs to no run.
CREATE TABLE IF NOT EXISTS incidents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT REFERENCES runs(id) ON DELETE CASCADE,
  typ TEXT NOT NULL,
  quelle TEXT NOT NULL,
  schwere TEXT NOT NULL DEFAULT 'rot' CHECK(schwere IN ('gelb','rot')),
  erst_gesehen TEXT NOT NULL DEFAULT (datetime('now')),
  zuletzt_gesehen TEXT NOT NULL DEFAULT (datetime('now')),
  anzahl INTEGER NOT NULL DEFAULT 1,
  beleg TEXT,
  geloest_am TEXT,
  geloest_von TEXT,
  wieder_geoeffnet INTEGER NOT NULL DEFAULT 0,
  notify_at TEXT,
  gemeldet_am TEXT
);
CREATE INDEX IF NOT EXISTS idx_incidents_run ON incidents(run_id, geloest_am);
CREATE INDEX IF NOT EXISTS idx_runs_repo ON runs(repo_id, started_at);
CREATE INDEX IF NOT EXISTS idx_events_run ON events(run_id, id);
`)

// ---- migrations: retrofit columns without recreating existing DBs ----
function addColumn(table, name, definition) {
  const have = db.prepare(`PRAGMA table_info(${table})`).all().some(c => c.name === name)
  if (!have) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`)
}
// Schedules beyond cron (weekly with weekdays/time, every n weeks, one-off)
addColumn('agents', 'schedule_kind', `TEXT NOT NULL DEFAULT 'manuell'`)
addColumn('agents', 'schedule_days', 'TEXT')      // "1,2,5" — 0=Sun … 6=Sat
addColumn('agents', 'schedule_time', 'TEXT')      // "06:30", or several: "08:00,11:00"
// Different times per weekday: {"2":["08:00","11:00"],"3":["14:17"]}. NULL as long
// as every chosen day runs at the same times — then the two columns above say it.
addColumn('agents', 'schedule_slots', 'TEXT')
addColumn('agents', 'schedule_weeks', 'INTEGER')  // 1 = every week, 2 = every second …
addColumn('agents', 'schedule_anchor', 'TEXT')    // "2026-08-23" start week for every-n-weeks
addColumn('agents', 'run_at', 'TEXT')             // "2026-08-24T06:30" for the one-off start
// Per-repo prompt: additional instructions given to EVERY run of this repo
// (agents and single runs alike), read at launch like base_branch/worktree_extras.
addColumn('repos', 'prompt', 'TEXT')
// Provider choice for opencode/hermes. NULL = as before: 'model' is then the complete,
// hand-typed string and goes to the harness unchanged — existing data stays untouched.
addColumn('agents', 'provider', 'TEXT')
addColumn('agents', 'or_provider', 'TEXT')   // fixed OpenRouter serving provider (tag)
addColumn('runs', 'provider', 'TEXT')
addColumn('runs', 'or_provider', 'TEXT')
// OpenRouter serving-provider routing config (JSON): { mode:'auto', quant_min?,
// location?, max_in?, max_out? } — the pin's tag stays in or_provider, the auto
// config lives here and resolves to a provider order at start (scheduler.mjs).
addColumn('agents', 'or_routing', 'TEXT')
addColumn('runs', 'or_routing', 'TEXT')
addColumn('favorites', 'or_routing', 'TEXT')
// Reasoning effort per run. NULL = as before: the harness uses its own default.
addColumn('agents', 'effort', 'TEXT')
addColumn('runs', 'effort', 'TEXT')
// Extra skills (JSON list of folder names under ~/agents/zusaetze) — opt-in per
// agent/run, NEVER loaded automatically. The run carries the definition copy as usual.
addColumn('agents', 'skills', 'TEXT')
addColumn('runs', 'skills', 'TEXT')
// The goal: a SECOND prompt, part of the run definition (server/goal.mjs). Only
// coding agents whose plugin carries a `goal` spec know one — claude does, as
// `/goal <condition>`. 'goal_sent_at' is the run's own bookkeeping: the command
// exists only inside the session, so it is typed in AFTER the start, and exactly
// once.
addColumn('agents', 'goal', 'TEXT')
addColumn('runs', 'goal', 'TEXT')
addColumn('runs', 'goal_sent_at', 'TEXT')
// Attached flows (JSON list of { flowId, when }) — part of the run definition,
// see server/flows/attach.mjs. The run carries the definition copy as usual, so
// editing an agent never changes what an already running run will trigger.
addColumn('agents', 'flows', 'TEXT')
// Keep the work on its branch instead of merging it into the base branch — only
// meaningful while the repo integrates (repos.merge_mode='hub'), stored either
// way, like every other field of the run definition.
addColumn('agents', 'keep_on_branch', 'INTEGER NOT NULL DEFAULT 0')
addColumn('runs', 'keep_on_branch', 'INTEGER NOT NULL DEFAULT 0')
addColumn('runs', 'flows', 'TEXT')
// The run's title — what the overview and the detail page name it. An agent run
// takes the agent's name, a single run the operator's input or a title derived
// from the prompt (server/title.mjs). Editable per run at any time, WITHOUT
// touching the agent behind it.
addColumn('runs', 'title', 'TEXT')
// Planned start of a single run: 'at' waits for a point in time (UTC, SQLite
// format), 'idle' for the repo to have no other run going. NULL = start
// immediately, exactly as before.
addColumn('runs', 'start_mode', 'TEXT')
addColumn('runs', 'start_at', 'TEXT')
// Read positions of the detectors: only NEW bytes are scanned. Without the offset the
// same hit is counted again on every pass and an old hit "counts" forever.
addColumn('runs', 'log_offset', 'INTEGER NOT NULL DEFAULT 0')
addColumn('runs', 'transcript_offset', 'INTEGER NOT NULL DEFAULT 0')
// The read position in opencode's own log, per file: one file serves every run.
db.exec(`CREATE TABLE IF NOT EXISTS opencode_log_cursor (
  path TEXT PRIMARY KEY, ino INTEGER NOT NULL, offset INTEGER NOT NULL)`)
// Archived: NULL = visible in the overview, set = hidden from it and only reachable
// under the Archive page. A run is moved there when it is over ('done'/'failed'/'aborted')
// and not needed at a glance any more — the record, its report and its log stay intact.
addColumn('runs', 'archived_at', 'TEXT')
// ---- integration: a run is done when its work is on the base branch ----
// Per repo, because a repo decides whether the hub integrates at all
// ('off' = exactly the behaviour before this existed).
addColumn('repos', 'merge_mode', `TEXT NOT NULL DEFAULT 'off'`)   // 'off' | 'hub'
addColumn('repos', 'merge_check', 'TEXT')                          // shell command, empty = none
addColumn('repos', 'finish_timeout_min', 'INTEGER NOT NULL DEFAULT 15')
addColumn('repos', 'merge_max_attempts', 'INTEGER NOT NULL DEFAULT 2')
addColumn('repos', 'conflict_parallel', 'INTEGER NOT NULL DEFAULT 1')
addColumn('repos', 'notify_running', 'INTEGER NOT NULL DEFAULT 1')
addColumn('repos', 'max_parallel', 'INTEGER NOT NULL DEFAULT 0')   // 0 = unlimited
// When the hub last pushed the operator's own base-branch commits to origin.
// The remote is the backup: nothing may exist only on this machine.
addColumn('repos', 'last_push_at', 'TEXT')
// Is this repository still in use? `0` takes it out of every repo dropdown and
// stops it producing new work, while leaving every row it owns intact and
// reachable — the reversible half of "I am done with this project", and the
// alternative the delete dialog offers. DEFAULT 1, so every repo that existed
// before this column stays exactly as it was.
addColumn('repos', 'active', 'INTEGER NOT NULL DEFAULT 1')
// Per run: where it started from, where it stands in the finish gate, and what
// became of its commits. finish_state is a SUB-state of 'running' on purpose —
// runs.status carries a CHECK, and a new value there would be a table rebuild
// (see rebuildTable); besides, the run really is still running: its
// terminal is writable, messages reach it, a human can step in.
addColumn('runs', 'base_sha', 'TEXT')            // HEAD of the worktree right after creation
addColumn('runs', 'finish_state', 'TEXT')        // NULL|checking|awaiting_commit|awaiting_merge|merging|check_failed
addColumn('runs', 'finish_started_at', 'TEXT')
addColumn('runs', 'merge_status', 'TEXT')
addColumn('runs', 'merged_sha', 'TEXT')
addColumn('runs', 'merged_at', 'TEXT')
addColumn('runs', 'merge_attempts', 'INTEGER NOT NULL DEFAULT 0')
addColumn('runs', 'merge_failure', 'TEXT')       // JSON: what the last attempt broke on, mergeFailure() in integrate.mjs; NULL once merged
addColumn('runs', 'escalation', 'TEXT')          // the reason of an escalation under way; found set at startup = the hub died in it
addColumn('runs', 'resolver_run_id', 'TEXT')     // the conflict run working for this run
addColumn('runs', 'resolves_run_id', 'TEXT')     // set on a conflict run: the run it works for
// ---- code review (server/review.mjs): 'inherit' | 'on' | 'off', no CHECK ----
addColumn('repos', 'review_mode', `TEXT NOT NULL DEFAULT 'inherit'`)
addColumn('repos', 'review_platform', 'TEXT')     // NULL = the global platform; 'internal' | plugin id
addColumn('repos', 'review_project', 'TEXT')      // the platform's project path; NULL = derived from origin
addColumn('agents', 'review', `TEXT NOT NULL DEFAULT 'inherit'`)
addColumn('runs', 'review', `TEXT NOT NULL DEFAULT 'inherit'`)
addColumn('runs', 'review_platform', 'TEXT')      // FROZEN at launch: 'none' | 'internal' | plugin id; NULL = legacy, not reviewed
addColumn('runs', 'review_id', 'TEXT')            // the platform's review id (internal: the run id)
addColumn('runs', 'review_sha', 'TEXT')           // the commit that was submitted
addColumn('runs', 'review_approved_sha', 'TEXT')  // the commit an approval binds to — only it is merged
addColumn('runs', 'review_state', 'TEXT')         // open | approved | changes_requested | rejected | closed
// ---- follow-up reports: a finished run can report again ----
// After `done` the coding agent is still sitting in its session, and the
// operator often types more work into it. `fl-report done` from a finished run
// is a FOLLOW-UP report (server/reports.mjs, handleFollowUp): same finish gate,
// same integration, same flows — announced as "FOLLOW-UP REPORT #n".
addColumn('runs', 'followups', 'INTEGER NOT NULL DEFAULT 0')      // follow-up reports accepted so far
addColumn('runs', 'followup_md', 'TEXT')                           // the latest follow-up's own text
addColumn('runs', 'followup_open', 'INTEGER NOT NULL DEFAULT 0')  // 1 while a follow-up is in the gate / being merged
// Follow-up COMMISSION: set the moment a human sends instructions into a finished
// run's session (web.mjs /send), cleared when the follow-up reports, fails or its
// session ends. While it stands the run displays as "running" again (pages.mjs),
// and the watcher holds the run to its expected duration from this moment
// (watcher.mjs watchFollowUps) — a follow-up that never reports is captured.
addColumn('runs', 'followup_since', 'TEXT')
// What the coding agent's own hooks last said about its attention: 'working'
// (processing input) or 'waiting' (its turn ended, it sits at its prompt
// waiting for a human). NULL until the first hook of the session fires, and
// always NULL for a harness that reports none. The display derives "running" /
// "waiting for input" from it (server/run-state.mjs); the record in `status`
// is not touched. Cleared when the session ends or a new one starts.
addColumn('runs', 'agent_state', 'TEXT')
addColumn('runs', 'agent_state_at', 'TEXT')
// ---- two-part reports: the short version is the message, the detail is the document ----
// The agent writes a SHORT report (what it was about + the result, compact and in
// simple language — that is what the notification text carries) and a DETAILED
// report (the full write-up, also in simple language — that is what travels as
// the attached document). Both optional: a run without a detail behaves exactly
// as before, and the document then carries the full report again.
addColumn('runs', 'report_detail_md', 'TEXT')      // the first report's detailed version
addColumn('runs', 'followup_detail_md', 'TEXT')    // the latest follow-up's detailed version
// Notifications per run: the checkbox under the terminal. 0 silences every
// message ABOUT this run (reports, alarms, incidents), on every configured
// channel — nothing else changes: the integration, the flows and the events
// happen exactly as before. The column keeps its original name: renaming one
// means rebuilding the table, and a stored name is not worth a migration (the
// same rule that leaves `openrouter_min_eur` holding dollars).
addColumn('runs', 'telegram_on', 'INTEGER NOT NULL DEFAULT 1')
// ---- surviving a lost tmux server: a run is resumed, not aborted ----
// A session that vanished without the hub ending it (a reboot, a dead tmux
// server) used to abort the run; now the watcher RESUMES it in a new session
// (server/runner.mjs, resumeRun). `resume_pending` = the next launch is a
// resume of the old conversation, not a fresh start — set by resumeRun(), read
// by launchRun(), cleared when the new session stands. `resume_attempts` counts
// the automatic ones, capped (RESUME_MAX) so a CLI that dies at every start is
// not restarted for ever.
addColumn('runs', 'resume_pending', 'INTEGER NOT NULL DEFAULT 0')
addColumn('runs', 'resume_attempts', 'INTEGER NOT NULL DEFAULT 0')
// When a watcher pass (or the hub's shutdown) last SAW this run's session
// standing with a live pane (watcher.mjs, trackLiveSessions). It is the record
// of which sessions were active, read after a restart to know which to resume
// (recoverLostSessions), and the moment a downtime began, so the time the
// machine was off is taken out of the run's duration (runner.mjs, resumeRun).
// NULL again with every new session: only a session seen alive counts.
addColumn('runs', 'session_alive_at', 'TEXT')
// Incidents: the delayed notification (notify_at = when the grace period ends and the
// alarm becomes due) and whether it was EVER announced (gemeldet_am) — the latter
// decides whether an auto-resolve also announces the recovery (server/incidents.mjs).
addColumn('incidents', 'notify_at', 'TEXT')
addColumn('incidents', 'gemeldet_am', 'TEXT')
// ---- running an agent in a sandbox (SANDBOX.md) ----
// A sandbox profile is one JSON document (the spec of §7.2) under a name. The
// hub seeds four of them (`builtin = 1`); editing one writes a copy of its own,
// so an update of the hub can keep its own defaults current without silently
// rewriting what an operator configured.
db.exec(`
CREATE TABLE IF NOT EXISTS sandbox_profiles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT UNIQUE NOT NULL,
  spec TEXT NOT NULL DEFAULT '{}',
  builtin INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`)
// The three layers below the hub's own policy (§7.3). Each says the same three
// things — whether to sandbox, which profile, and what it narrows — and each may
// only ever NARROW what the layer above locked; `resolveSandboxSpec()` in
// server/sandbox/spec.mjs is the one place that applies them.
// 'inherit' | 'on' | 'off' — deliberately no CHECK, for the same reason
// `agents.harness` carries none: the value set is a list in the code, not in the
// schema, and a CHECK is a table rebuild the day it grows.
addColumn('repos', 'sandbox_default', `TEXT NOT NULL DEFAULT 'inherit'`)
addColumn('repos', 'sandbox_profile_id', 'INTEGER')
addColumn('repos', 'sandbox_overrides', `TEXT NOT NULL DEFAULT '{}'`)
addColumn('repos', 'sandbox_image', 'TEXT')                 // an operator image the harness layer is built on top of
addColumn('repos', 'merge_check_sandboxed', 'INTEGER NOT NULL DEFAULT 0')  // §8.7: run the merge check in the sandbox image
addColumn('agents', 'sandbox', `TEXT NOT NULL DEFAULT 'inherit'`)
addColumn('agents', 'sandbox_profile_id', 'INTEGER')
addColumn('agents', 'sandbox_overrides', `TEXT NOT NULL DEFAULT '{}'`)
// On a run the tri-state is already resolved: 0/1, decided by startRun() before
// createRun(), so the row says from its first moment what it will run as.
// A favorite carries the tri-state too: whether a run is fenced off from the
// machine is part of the SETUP one saves under a name, not part of the task —
// the same argument that puts the coding agent and the effort level in there
// and leaves the prompt out.
addColumn('favorites', 'sandbox', `TEXT NOT NULL DEFAULT 'inherit'`)
addColumn('runs', 'sandbox', 'INTEGER NOT NULL DEFAULT 0')
addColumn('runs', 'sandbox_profile_id', 'INTEGER')
addColumn('runs', 'sandbox_overrides', `TEXT NOT NULL DEFAULT '{}'`)
addColumn('runs', 'sandbox_spec', 'TEXT')                   // the resolved spec, FROZEN at launch like every definition field
addColumn('runs', 'sandbox_container', 'TEXT')              // the container name actually created
addColumn('runs', 'sandbox_home', 'TEXT')                   // the run's own HOME (§7.7); NULL = the host home
// 'worktree' (a linked worktree, as always) | 'clone' (§7.4). The integrator asks
// this to know whether a run's tip still has to be collected.
addColumn('runs', 'worktree_kind', `TEXT NOT NULL DEFAULT 'worktree'`)
// The per-run bearer for the report socket (§7.6). Written at creation for EVERY
// run, sandboxed or not — the socket and the token are worth having either way.
addColumn('runs', 'report_token', 'TEXT')
// How often the hub has ASKED a model for this run's title. The generated title
// used to be one fire-and-forget call at the start whose failure was written
// down nowhere and never tried again — so a timeout, a 429 or a hub restarted
// in those seconds cost the run its name for good, and left no trace of why
// (measured 2026-09-09: runs ecc518c4 and 7c31c0c1 kept their prompt's first
// line while a run started between them got a title, same process, same key).
// The counter is what lets the watcher try again and what stops it trying for
// ever; it is incremented BEFORE the call, so a hub that dies mid-question
// cannot spend the budget twice on one attempt.
addColumn('runs', 'title_attempts', 'INTEGER NOT NULL DEFAULT 0')
// …and it is issued by the INSERT itself, not by a caller.
//
// WHY a trigger rather than a line in `createRun()`: the INSERT is the one place
// every run passes, and `createRun()` is not. A run is also inserted by the test
// suites directly, and `createRun()` itself lives in runner.mjs, where the launch
// path is under active change — a token that hangs on somebody remembering to
// add it to an argument list is a token that goes missing on the seventh caller,
// and a missing token here is not a visible fault: the loopback route still
// answers, so the run works and only the socket is quietly unusable.
//
// `randomblob(32)` is SQLite's own CSPRNG stream (seeded from the OS through the
// VFS), and `lower(hex(...))` of it is 64 hex characters — the same 32 bytes a
// `crypto.randomBytes(32).toString('hex')` would produce, from the one layer
// that no caller can bypass.
//
// A row from before this column stays NULL on purpose: its session was started
// without `FL_RUN_TOKEN` in the environment, so a token invented for it now
// would be one nobody holds. Those runs keep reporting over 127.0.0.1, which is
// exactly what the transition rule in server/hub-socket.mjs is for.
db.exec(`
CREATE TRIGGER IF NOT EXISTS runs_report_token AFTER INSERT ON runs
WHEN NEW.report_token IS NULL
BEGIN
  UPDATE runs SET report_token = lower(hex(randomblob(32))) WHERE id = NEW.id;
END;
`)
// ---- the deputy and the daily digest (server/triage.mjs, server/digest.mjs) ----
// Every launch of a run (start, retry, resume — by hand or automatic) counts up
// `launch_no`, and `launched_at` says when. A deputy note is keyed on it:
// `resume_attempts` counts only automatic resumes and a retry resets it, so it
// cannot tell two ends of one run apart.
addColumn('runs', 'launch_no', 'INTEGER NOT NULL DEFAULT 0')
addColumn('runs', 'launched_at', 'TEXT')
// "Report the result": 'auto' (the deputy decides) | 'always' | 'critical'.
// Part of the run definition like every other field; no CHECK, the list is code.
addColumn('agents', 'notify_result', `TEXT NOT NULL DEFAULT 'auto'`)
addColumn('runs', 'notify_result', `TEXT NOT NULL DEFAULT 'auto'`)
// The operator's own notification rules for one repository (free text).
addColumn('repos', 'notify_rules', 'TEXT')
db.exec(`
-- One deputy assessment. kind 'report' = the end of a piece of work, unique per
-- (run, report number, launch); 'event' = a follow-up that ended without a
-- report number of its own (abandoned, failed), unique per event; 'interim' =
-- a message without a report (a run working far longer than expected), no key.
CREATE TABLE IF NOT EXISTS report_notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL DEFAULT 'report',
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL DEFAULT 0,
  launch_no INTEGER NOT NULL DEFAULT 0,
  event_id INTEGER,
  hub_types TEXT NOT NULL DEFAULT '[]',
  report_short TEXT,
  report_detail TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  ready_at TEXT,
  state TEXT NOT NULL DEFAULT 'waiting',
  summary TEXT, agent_purpose TEXT, result TEXT, cause TEXT, reason TEXT,
  attention TEXT, message TEXT, level_sent TEXT, sent_at TEXT, silent_why TEXT,
  source TEXT, model TEXT, tokens_in INTEGER, tokens_out INTEGER, error TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_report_notes_report ON report_notes(run_id, seq, launch_no) WHERE kind = 'report';
DROP INDEX IF EXISTS idx_report_notes_abandoned;
CREATE UNIQUE INDEX IF NOT EXISTS idx_report_notes_event ON report_notes(kind, event_id) WHERE kind = 'event';
CREATE INDEX IF NOT EXISTS idx_report_notes_state ON report_notes(state, id);
CREATE INDEX IF NOT EXISTS idx_report_notes_created ON report_notes(created_at);
-- One daily digest per period.
CREATE TABLE IF NOT EXISTS digests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  period_start TEXT NOT NULL,
  period_end TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  state TEXT NOT NULL DEFAULT 'pending',
  quiet INTEGER NOT NULL DEFAULT 0,
  preview INTEGER NOT NULL DEFAULT 0,
  headline TEXT, body TEXT, refs TEXT, sent_at TEXT,
  source TEXT, model TEXT, tokens_in INTEGER, tokens_out INTEGER, error TEXT
);
-- Every message a channel actually took (notify()), kept 30 days: what the
-- operator was told, from any source, is part of what the deputy reads.
CREATE TABLE IF NOT EXISTS sent_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL DEFAULT (datetime('now')),
  kind TEXT NOT NULL,
  run_id TEXT,
  level TEXT,
  text TEXT
);
CREATE INDEX IF NOT EXISTS idx_sent_messages_ts ON sent_messages(ts);
-- Every schedule slot that came due: started, skipped (with reason), deferred,
-- or missed because the hub was down. One row per (agent, slot), updated.
CREATE TABLE IF NOT EXISTS schedule_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id INTEGER NOT NULL,
  slot TEXT NOT NULL,
  outcome TEXT NOT NULL,
  reason TEXT,
  run_id TEXT,
  ts TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(agent_id, slot)
);
`)
// ---- supervision (server/supervision.mjs owns these; nothing else writes them) ----
// The supervisor flag is part of the AGENT definition and copied to its runs;
// `runs.supervision_off` is a single run's "leave me alone", set at the start or
// switched on the run page. Both are 0/1 and never NULL, so a comparison with 1
// cannot be fooled by a missing value.
addColumn('agents', 'supervisor', 'INTEGER NOT NULL DEFAULT 0')
addColumn('runs', 'supervisor', 'INTEGER NOT NULL DEFAULT 0')
addColumn('runs', 'supervision_off', 'INTEGER NOT NULL DEFAULT 0')
db.exec(`
-- The case file of a run: what the supervisor, the run, the operator, the hub and
-- an external resolver said about it. Not events: an event is the run's own
-- history, an entry is what somebody wrote about the run.
CREATE TABLE IF NOT EXISTS case_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  ts TEXT NOT NULL DEFAULT (datetime('now')),
  kind TEXT NOT NULL,
  author TEXT NOT NULL,
  text TEXT NOT NULL DEFAULT '',
  data TEXT
);
CREATE INDEX IF NOT EXISTS idx_case_entries_run ON case_entries(run_id, id);
-- One row per run that has a case file: where the case stands.
CREATE TABLE IF NOT EXISTS case_state (
  run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
  closed_at TEXT,
  closed_reason TEXT,
  last_look_at TEXT,
  look_again_at TEXT,
  nudges INTEGER NOT NULL DEFAULT 0,
  looks_unchanged INTEGER NOT NULL DEFAULT 0,
  state_fp TEXT,
  parked_at TEXT,
  last_round_at TEXT
);
-- Problems a supervisor handed to somebody outside the hub (server/escalations.mjs,
-- the only writer). The list an external resolver collects through
-- GET /api/escalations; the run it is about keeps the result in its case file.
CREATE TABLE IF NOT EXISTS escalations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  raised_by TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  class TEXT NOT NULL,
  summary TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'open',
  claimed_by TEXT,
  claimed_at TEXT,
  resolved_at TEXT,
  outcome TEXT,
  note TEXT,
  announced_at TEXT,
  reminded_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_escalations_state ON escalations(state, id);
CREATE INDEX IF NOT EXISTS idx_escalations_run ON escalations(run_id);
`)
// When the hub last typed a supervisor's nudge into this run (server/supervision-acts.mjs).
// The agent's own `_working prompt` hook follows a beat later; where the hook
// carries no head this moment is how its echo is recognised.
addColumn('runs', 'nudge_typed_at', 'TEXT')
// The agent ended its turn while background work of its own still ran, on a coding
// agent whose turn end closes the run (server/reports.mjs, noteBackgroundWait):
// JSON { since, tasks: [{id, type, label}], asked }. NULL when it waits for nothing.
addColumn('runs', 'background_wait', 'TEXT')
// Background tasks that ended since the last turn end (`_task_end`), and whether
// the finish gate was opened by a turn end rather than by the agent's report.
addColumn('runs', 'background_ended', 'INTEGER NOT NULL DEFAULT 0')
addColumn('runs', 'gate_by_turn_end', 'INTEGER NOT NULL DEFAULT 0')
// How often the clock handed this case to a round since a supervisor last
// looked at it (server/supervision-clock.mjs): a case no round ever looks at is
// parked like one six rounds found unchanged, not handed out forever.
addColumn('case_state', 'handouts_unlooked', 'INTEGER NOT NULL DEFAULT 0')
/**
 * Drop the CHECK rule on `agents.harness` — once, idempotently.
 *
 * WHY: that CHECK was generated from the harness plugin registry, so db.mjs had
 * to `import { harnessIds }` from it. THAT import is the cycle which made
 * dynamic plugin loading impossible: a plugin loaded from disk arrives long
 * after this file ran, plugins were forbidden to import db.mjs (they would
 * close the cycle), quota.mjs needed a dynamic import to get at a harness, and
 * the budget gate could not go through the aggregators. A coding agent that is
 * only known at runtime cannot be written into a constraint that is written at
 * schema time — so the constraint goes.
 *
 * Nothing is lost by that: which harness is acceptable was NEVER decided by the
 * database. `runDefFromForm()`, `saveAgent()`, `createRun()` and
 * `saveCodingAgent()` all validate against the registry and always did; the
 * CHECK only ever turned a bug into a 500 one layer further down. `runs.harness`
 * has carried no CHECK for exactly this reason since the beginning.
 *
 * The new table header is NOT typed in here but fetched from sqlite_master and
 * edited at that one spot: this guarantees that all retrofitted columns, their
 * defaults and the UNIQUE survive. Copying is done column-wise by name, so the
 * order does not matter.
 */
function dropHarnessCheck() {
  const sql = db.prepare(`SELECT sql FROM sqlite_master WHERE type='table' AND name='agents'`).get()?.sql
  if (!sql) return
  if (!/CHECK\s*\(\s*harness\b/i.test(sql)) return   // fresh database, or already resolved
  const m = sql.match(/,?\s*CHECK\s*\(\s*harness\s+IN\s*\([^)]*\)\s*\)/i)
  if (!m) {
    // Unexpected shape: better touch nothing than rebuild a table blindly.
    console.warn('[db] agents.harness: CHECK rule not recognized — no rebuild')
    return
  }
  // The clause sits inline behind the column type ("harness TEXT NOT NULL
  // CHECK(...)"), so removing it leaves a valid column definition; a leading
  // comma is only swallowed when the match really started with one.
  const neuSql = sql
    .replace(m[0], m[0].trimStart().startsWith(',') ? ',' : '')
    .replace(/CREATE TABLE (IF NOT EXISTS )?["'`]?agents["'`]?/i, 'CREATE TABLE agents_neu')

  rebuildTable(neuSql)
  console.log('[db] agents.harness: CHECK removed — coding agents are plugins now')
}

/**
 * The table-rebuild dance both migrations below share. PRAGMA foreign_keys has
 * no effect inside a transaction — set it beforehand. runs.agent_id points to
 * agents(id); without turning it off, the DROP trips over that. Copying goes
 * column-wise by NAME from the live table, so the column order does not matter.
 */
function rebuildTable(neuSql) {
  db.exec('PRAGMA foreign_keys = OFF')
  try {
    db.exec('BEGIN')
    db.exec(neuSql)
    const spalten = db.prepare(`PRAGMA table_info(agents)`).all().map(c => `"${c.name}"`).join(',')
    db.exec(`INSERT INTO agents_neu(${spalten}) SELECT ${spalten} FROM agents`)
    db.exec('DROP TABLE agents')
    db.exec('ALTER TABLE agents_neu RENAME TO agents')
    db.exec('COMMIT')
  } catch (err) {
    try { db.exec('ROLLBACK') } catch { /* already rolled back */ }
    throw err
  } finally {
    db.exec('PRAGMA foreign_keys = ON')
  }
}

/**
 * Agent names are unique per REPO, not per hub (the CREATE TABLE above carries
 * UNIQUE(repo_id, name)); databases created before that change still hold a
 * column-level UNIQUE on name. SQLite cannot drop such a UNIQUE — so rebuild
 * once, with the same care as dropHarnessCheck(). Idempotent: a fresh
 * database already has the new rule and nothing happens.
 */
function agentNameUniquePerRepo() {
  const sql = db.prepare(`SELECT sql FROM sqlite_master WHERE type='table' AND name='agents'`).get()?.sql
  if (!sql) return
  if (/UNIQUE\s*\(\s*repo_id\s*,\s*name\s*\)/i.test(sql)) return   // already per-repo
  const columnLevel = /name\s+TEXT\s+NOT\s+NULL\s+UNIQUE/i.test(sql)
  const tableLevel = /UNIQUE\s*\(\s*name\s*\)/i.test(sql)
  if (!columnLevel && !tableLevel) {
    // Unexpected shape: better touch nothing than rebuild a table blindly.
    console.warn('[db] agents.name: UNIQUE rule not recognized — no rebuild')
    return
  }
  let neu = sql
    .replace(/name\s+TEXT\s+NOT\s+NULL\s+UNIQUE/i, 'name TEXT NOT NULL')
    .replace(/UNIQUE\s*\(\s*name\s*\)/i, 'UNIQUE(repo_id, name)')
  // The column-level case leaves no table-level constraint behind — add one
  // in front of the closing parenthesis (keeping any trailing semicolon).
  if (!/UNIQUE\s*\(\s*repo_id\s*,\s*name\s*\)/i.test(neu)) {
    neu = neu.replace(/\)(\s*;?\s*)$/, ', UNIQUE(repo_id, name))$1')
  }
  neu = neu.replace(/CREATE TABLE (IF NOT EXISTS )?["'`]?agents["'`]?/i, 'CREATE TABLE agents_neu')

  rebuildTable(neu)
  console.log('[db] agents.name: UNIQUE rebuilt per repo (repo_id, name)')
}
dropHarnessCheck()
agentNameUniquePerRepo()

// Existing agents with a cron expression keep their behavior.
db.exec(`UPDATE agents SET schedule_kind='cron'
         WHERE schedule_kind='manuell' AND schedule IS NOT NULL AND trim(schedule) <> ''`)

export function getSetting(key, fallback = null) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key)
  return row ? row.value : fallback
}
export function setSetting(key, value) {
  db.prepare(
    `INSERT INTO settings(key, value) VALUES(?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  ).run(key, String(value))
}
/**
 * "Most recently used" list behind a settings key (JSON, newest first). Both
 * OpenRouter models the hub picks — the check LLM and the title LLM — offer
 * what was used before instead of making you retype a slug; one implementation,
 * two keys.
 */
export function mruList(key, max = 10) {
  try { return JSON.parse(getSetting(key) || '[]').filter(Boolean).slice(0, max) } catch { return [] }
}
export function mruRemember(key, value, max = 10) {
  const v = String(value ?? '').trim()
  if (!v) return
  setSetting(key, JSON.stringify([v, ...mruList(key, max).filter(x => x !== v)].slice(0, max)))
}

export function allSettings() {
  const out = {}
  for (const r of db.prepare('SELECT key, value FROM settings').all()) out[r.key] = r.value
  return out
}

export function addEvent(runId, kind, payload = null) {
  db.prepare('INSERT INTO events(run_id, kind, payload) VALUES(?, ?, ?)')
    .run(runId, kind, payload === null ? null : JSON.stringify(payload))
  announceRun(runId, kind)
}

/**
 * Tell the live channel that a run changed.
 *
 * It hangs on addEvent() rather than on the 39 `UPDATE runs SET` sites because
 * a run's meaningful transitions are recorded as events — measured, not assumed:
 * of the 18 places that write `status=`, 13 already added an event and the five
 * that did not (kill by hand, answering a help call, retry, and the two flow
 * equivalents) were a gap in the event list itself. They add one now.
 *
 * The payload's `status` is a HINT, not the truth: whether the UPDATE runs
 * before or after the addEvent() differs per call site. That is harmless here
 * because the browser answers a signal by re-fetching the fragment, which the
 * server renders fresh — so there stays exactly one source for what a row says.
 *
 * Never throws: the live channel must not be able to break a database write.
 */
export function announceRun(runId, kind = 'changed') {
  try {
    const row = db.prepare('SELECT repo_id, status FROM runs WHERE id = ?').get(runId)
    if (row) publish('run', { runId, repoId: row.repo_id, status: row.status, kind })
  } catch { /* a silent live channel beats a failed write */ }
}

// The deduplicating variant, addEventOnce(), lives in reports.mjs — next to the
// anomaly handling every one of its callers belongs to.

export function getRepo(id) {
  const r = db.prepare('SELECT * FROM repos WHERE id = ?').get(id)
  if (r) r.extras = JSON.parse(r.worktree_extras || '[]')
  return r
}

export function getRun(id) { return db.prepare('SELECT * FROM runs WHERE id = ?').get(id) }

export default db
