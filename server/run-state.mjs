// Freilauf — what a run DISPLAYS as, derived from what the database holds.
//
// Pure: no imports, no database. `runs.status` is the record of the attempt
// (scheduled … done/failed/aborted) and never lies about it; this module
// answers the question the operator actually asks — "is somebody working on
// this right now, and if not, what is it waiting for?" — out of three columns:
//
//   status            the attempt's own state
//   followup_since /  a finished run the operator typed new work into
//   followup_open     (web.mjs /send, or the agent's own `_working` hook)
//   agent_state       what the coding agent's hooks last said about ITSELF:
//                     'working' (it is processing input) or 'waiting' (its
//                     turn ended and it sits at its prompt waiting for a
//                     human). NULL = the harness has not said anything, which
//                     is the state of every run before the first hook fires
//                     and of every harness that reports no attention at all.
//
// The same rule has to hold in SQL — the overview's status filter and the
// sidebar's counts select rows — so the WHERE fragments live next to the
// JavaScript and a unit test holds the two to be the same statement.

export const FINISHED = ['done', 'failed', 'aborted']

/**
 * Is a FINISHED run working again? True while a follow-up commission is open:
 * the operator typed new work into the session (`followup_since`, cleared when
 * the follow-up reports or its session ends), or a follow-up is in the gate /
 * being merged (`followup_open`). The run's `status` keeps telling the truth
 * about the first attempt — what changed is displayed.
 */
export function followUpActive(run) {
  return !!run && FINISHED.includes(run.status) && !!(run.followup_since || run.followup_open)
}

/**
 * Is a finished run's agent still expected to do something? A follow-up, or work the
 * hub has not merged: the finish gate gives up after a while and calls the run done,
 * and goes on asking its agent to clean up or to fix a failed merge check. `mergeMode` is the
 * repo's. A failed or aborted run without a follow-up owes nothing.
 */
export function finishedButOwesWork(run, mergeMode) {
  if (followUpActive(run)) return true
  if (run?.status !== 'done') return false
  if (run.finish_state) return true
  if (run.merge_status == null) return mergeMode === 'hub'
  return run.merge_status === 'merging' || String(run.merge_status).startsWith('blocked_')
}

/**
 * How far `last_activity_at` may run past the moment the agent said it waits
 * before the hub stops believing the word.
 *
 * A `waiting` mark is set by the agent's OWN hook and cleared by its own
 * `_working` hook — so where only half of that pair arrives, the mark latches
 * and never comes off. That is not hypothetical: the `_working` hooks
 * (UserPromptSubmit, PreToolUse) are younger than the `_turn_end`/`_waiting`
 * ones, `--settings` is passed INLINE at launch, and a claude started before
 * they existed goes on emitting `turn_end` and `idle` for days with nothing in
 * between. `PreToolUse` is also fired detached (`setsid -f … >/dev/null 2>&1`),
 * so a hook that cannot run says so to nobody. Measured on run 4eeaa0bc:
 * `agent_state='waiting'` since 03:49, `turn_end` events every few minutes
 * after it, and the run's own transcript still growing four and a half hours
 * later — while every page read "waiting for input" and the `no_activity`
 * watchdog stayed switched off for it.
 *
 * `last_activity_at` is the only independent witness there is, and it is what
 * the AGENT wrote (watcher.mjs `measureActivity()`, and for claude the newest
 * record's own timestamp rather than the transcript's mtime), never the time of
 * the measurement — so it moves when, and only when, the agent writes. The
 * margin exists because the two are legitimately near-simultaneous at a real
 * turn end: claude writes its transcript ~20 ms AFTER the Stop hook has run.
 * Two minutes is four orders of magnitude above that measurement and four
 * orders below the failure it catches, so it can be a constant rather than a
 * setting nobody would ever tune.
 *
 * The other side of the comparison has to be as honest: `agent_state_at` is
 * "when the agent last said this", so `noteAgentState()` renews it on every
 * assertion and not only on a change (see the reason written down there). A
 * mark that stood still while the agent kept repeating itself turned this
 * fence into a permanent verdict of "latched" — the exact opposite failure,
 * measured on the very same run.
 */
export const ATTENTION_STALE_MS = 120_000

/** A database timestamp (`YYYY-MM-DD HH:MM:SS`, UTC) as epoch ms, or NaN. */
function dbMs(s) {
  return typeof s === 'string' && s ? Date.parse(s.replace(' ', 'T') + 'Z') : NaN
}

/**
 * Does the agent really wait for a human?
 *
 * Its own word, unless measured activity contradicts it — see
 * `ATTENTION_STALE_MS`. Only a CONTRADICTION counts: no activity source (hermes
 * measures none, so `last_activity_at` never moves) and no mark are both silence,
 * and silence never overrules the hook. The SQL twin below has to say the same,
 * because the overview's filter and the sidebar's counts select rows.
 */
export function agentWaiting(run) {
  if (!run || run.agent_state !== 'waiting') return false
  const said = dbMs(run.agent_state_at)
  const acted = dbMs(run.last_activity_at)
  if (!Number.isFinite(said) || !Number.isFinite(acted)) return true
  return acted - said <= ATTENTION_STALE_MS
}

/**
 * …the same sentence in SQL. `julianday` gives days, so the margin is scaled.
 *
 * Both COALESCEs are load-bearing, and the parity test found them: SQL's third
 * truth value is not `false`. `agent_state = 'waiting'` on a NULL column is
 * NULL, so a bare `NOT (…)` around it selects NOTHING — which is why the rule
 * this replaced was already written as `COALESCE(agent_state,'') <> 'waiting'`.
 * The inner comparison can go NULL too (`julianday` of anything it cannot
 * parse), and a witness the database cannot read is no contradiction.
 */
const WAITING_SQL = `(COALESCE(agent_state, '') = 'waiting' AND NOT COALESCE(
  julianday(last_activity_at) - julianday(agent_state_at) > ${ATTENTION_STALE_MS / 86_400_000}, 0))`

/**
 * WHICH clock the "duration / expectation" pair is about.
 *
 *   'none'      the run has not started — there is no duration yet
 *   'followup'  a follow-up commission is open: measure from `followup_since`
 *   'attempt'   the ordinary one, `started_at` → `ended_at` (or now)
 *
 * The pair is two numbers about one expectation, and they came from two
 * different clocks. `watchFollowUps()` measures a commission from
 * `followup_since` against `runs.expected_minutes` and raises
 * `anomaly:followup_overrun` off THAT — while the cell that shows a duration
 * against that very expectation went on showing the first attempt's. Measured
 * 2026-09-07 on run 49a26807: its overview row read "477 Min. / 800 Min." —
 * comfortably inside — with a red dot and "follow-up far over the expected
 * duration" in the cell beside it, because the commission had been open for 24
 * hours. Neither cell was wrong on its own and together they were unreadable:
 * the number that would have explained the alarm was the one number the row
 * did not show.
 *
 * Everything else about such a row has already switched to the follow-up's
 * frame — the status word (`displayStatus()`), the sort, the sidebar's counts,
 * the anomaly and the message it sends — so this is the pair catching up with
 * them, not a new opinion.
 *
 * `followup_open` with no `followup_since` stays on the attempt's clock
 * deliberately: that is a follow-up in the finish gate, where the deadline is
 * the gate's own and `watchFollowUps()` raises nothing at all.
 *
 * Pure, like everything here — the caller parses the timestamps, this only
 * says which of them to read.
 */
export function runtimeClock(run) {
  if (!run || run.status === 'scheduled' || run.status === 'deferred') return 'none'
  return followUpActive(run) && run.followup_since ? 'followup' : 'attempt'
}

/**
 * The moment the expected duration is measured FROM — the run's start, or the
 * last progress report if there has been one.
 *
 * A progress report says "here is where I stand, and I need longer", which the
 * platform prompt explicitly asks for. `handleReport()` answers it by RETRACTING
 * what the silence produced (`clearAnomalies()` renames the two overrun events
 * to `cleared:*`, so `addEventOnce()` can raise them again — its own comment
 * says exactly that). That is the right mechanism and it was already there.
 *
 * The watcher carried a SECOND copy of the same rule in the wrong shape: the red
 * `anomaly:overrun` was skipped whenever the run had EVER written a progress
 * event. A veto with no time bound, and it defeated the re-arming the retraction
 * promises — so one progress line in the first ten minutes bought a run immunity
 * from the overrun alarm for the rest of its life. Measured on this
 * installation: 12 runs past their expectation with a progress report and no
 * overrun among them, the worst at 413 % (71d69a4d, 186 min against 45).
 *
 * Run 48ceead7 shows why that is worse than merely missing: it earned a red at
 * 09:31 and was notified, two progress reports at 10:21 retracted red AND
 * yellow, the YELLOW came back three seconds later (it never had the veto) and
 * the red could not — so the run finished at 276 % of its expectation wearing
 * "approaching the expected duration", the weaker of the two statements, with
 * the stronger one permanently spent.
 *
 * Measuring from the last progress report is what "the agent told you where it
 * stands" actually buys: another expected duration's worth of time, earned by
 * saying so, and a fresh alarm if it goes past that too. It is the same shape as
 * `agentCopedAfter()` in detect.mjs — a comparison against the moment we measure
 * against, never a flag that latches — and it stops the yellow flapping, because
 * the retracted statement now has a fresh 80 % to cross before it can return.
 *
 * Pure: the caller has already parsed the timestamps.
 */
export function overrunClockFrom(startedMs, lastProgressMs) {
  return Number.isFinite(lastProgressMs) && lastProgressMs > startedMs ? lastProgressMs : startedMs
}

/**
 * The status word a run displays under.
 *
 *   waiting_input   the agent's turn is over and it waits for a human — on a
 *                   running run (the agent stopped without reporting, or
 *                   stopped inside the finish gate) and on a finished one with
 *                   an open follow-up (it answered and waits for the next
 *                   instruction). Deliberately NOT for `waiting_help`: that
 *                   run asked a question through `fl-report help`, and the
 *                   question is what the operator has to see, not the idle.
 *   running         a running run whose agent is working or has said nothing,
 *                   and a finished run with an open follow-up whose agent works
 *   everything else the record itself
 */
export function displayStatus(run) {
  if (!run) return null
  if (followUpActive(run)) return agentWaiting(run) ? 'waiting_input' : 'running'
  if (run.status === 'running' && agentWaiting(run)) return 'waiting_input'
  return run.status
}

/**
 * May this run be put into the archive?
 *
 * Archiving is the operator's "put this finished work away", and it CLOSES the
 * run's tmux session (web.mjs, closeArchivedSessions). So the question is not
 * only whether the RECORD is terminal but whether anybody is still working in
 * that session — and a finished run with an open follow-up commission is
 * exactly such a run: `displayStatus()` puts it back under `running`, the
 * overview row and the detail page say so, and the operator is typing into its
 * terminal right now. Measured on run 49a26807: the row read "running —
 * follow-up in progress" and offered the archive button in the very same row,
 * where one click would have killed a live session mid-conversation.
 *
 * The rule lives here, next to `displayStatus()`, because it is the same kind
 * of question — what does this run's state MEAN now — and because three places
 * carried their own copy of it (the row's button, the row's bulk checkbox, the
 * detail page) next to the one the server enforces in `archiveRecord()`. Two
 * copies of the "only finished runs" rule is how one of them eventually
 * archives a run that is still being worked on.
 */
export function archivable(run) {
  return !!run && FINISHED.includes(run.status) && !followUpActive(run) && !inOpenReview(run)
}

/** The merge statuses of a code review that is not decided yet (server/review.mjs). */
export const OPEN_REVIEW_STATES = ['in_review', 'changes_requested', 'approved']

/**
 * Is this run's work waiting in an open code review? Such a run is `done`, but
 * its session is where change requests go and its worktree is what an approval
 * merges — so retention, the cleanup agent and the archive leave it standing.
 */
export function inOpenReview(run) {
  const p = run?.review_platform
  return !!p && p !== 'none' && OPEN_REVIEW_STATES.includes(String(run?.merge_status ?? ''))
}

/**
 * The merge states in which nothing is left to decide. A list of what is SETTLED,
 * not of what is open: a state added later then keeps a run standing until
 * somebody says it may go, instead of hiding work that waits for the operator.
 * '' (no merge state) is settled only where the hub does not merge; archive.mjs
 * asks the repository.
 */
const SETTLED_MERGE = ['', 'merged', 'nothing', 'kept_on_branch', 'skipped_by_operator', 'review_rejected']

/** Days after which a finished run archives itself. 0 = never; the default is 7. */
export function autoArchiveDays(settings = {}) {
  const raw = settings.auto_archive_days
  if (raw == null || String(raw).trim() === '') return 7
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? n : 7
}

/**
 * May the hub archive this run by itself? Stricter than `archivable()`, because
 * nobody is looking: a blocked or unfinished merge, a run in the finish gate or
 * about to be resumed, and a session that still stands all keep it in the
 * overview. `lastMs` is the last thing that happened to it (archive.mjs).
 */
export function autoArchiveDue(run, days, lastMs, nowMs = Date.now()) {
  if (!days || !archivable(run) || run.archived_at) return false
  if (!SETTLED_MERGE.includes(String(run.merge_status ?? ''))) return false
  if (run.finish_state || run.resume_pending) return false
  if (run.tmux_session && !run.tmux_closed_at) return false
  return Number.isFinite(lastMs) && nowMs - lastMs >= days * 86_400_000
}

/**
 * May the operator pick this ended run back up where it stopped?
 *
 * The hub resumes by itself everything it can prove was not the agent's doing —
 * a lost session, a killed process (reports.mjs, paneNotTheAgent). This is the
 * other half: the cases it cannot prove, and the ones it refused. An agent that
 * exited 1 in the middle of its work, a run past the resume cap, a run the
 * operator stopped and now wants back — the evidence there is a human's, and a
 * button is how a human states it.
 *
 * It is deliberately NOT "retry". Retry throws the work away and starts the
 * same task afresh; resume keeps the worktree, the commits and — where the
 * coding agent has a resume form — the conversation. For a run with 37 commits
 * in its worktree those are not the same offer, and the overview used to make
 * only the destructive one.
 *
 * A `done` run is revived too, but only once nobody is left in its session
 * (`live` false): while the agent still sits there, typing into it IS the
 * follow-up, and a second session beside it would be two agents on one
 * worktree. A revived `done` run stays `done` — what is launched is a
 * follow-up commission, so the caller insists on the instruction.
 *
 * The worktree does not have to stand: `launchRun()` recreates it at the same
 * path (retention removes it once the work is merged), and the same path is
 * what lets a CLI find its conversation again. Refused:
 *
 *  - anything but `done`/`failed`/`aborted` — `scheduled`/`deferred` have not
 *    started, a running run needs nothing.
 *  - a run that never got a working directory: it never ran.
 *  - a live agent (see above).
 *  - never a conflict run — the way back in there is "Merge now" on the run it
 *    worked for, which starts a fresh resolver with a fresh branch (the rule
 *    the retry button already keeps).
 *  - not an archived one: it was deliberately put away; unarchive it first.
 */
export function resumable(run, { live = false } = {}) {
  return !!run && ['done', 'failed', 'aborted'].includes(run.status)
    && !!run.workdir_effective && !live && !run.resolves_run_id && !run.archived_at
}

/**
 * "There is no session" and "there is no session YET" are two different facts,
 * and until this existed the detail page could only say the first one.
 *
 * A run is launched in the hub, not in the browser: a Quick Run answers its
 * dialog the moment the budget gate has spoken and hands `launchRun()` back to
 * the hub (`detached` in scheduler.mjs), and that stretch is `git fetch`, a
 * worktree checkout — measured at 4.1 s for a repository of 16 000 files —
 * `fl-start` and the tmux session. An operator who follows the toast's link
 * inside those seconds lands on a page rendered before `runs.tmux_session`
 * exists, and the terminal box said "no tmux session anymore" over a run that
 * was starting perfectly well.
 *
 * Worse, it said so for good: `#term` is deliberately never part of the
 * run-detail fragment (swapping it would tear the xterm instance off the DOM
 * and leak a tmux client), so no live event can ever put the terminal there.
 * The page was right at the moment it was rendered and wrong a second later,
 * with no way back but a reload the operator had to think of themselves.
 *
 * Pending means: the hub is on its way to a session for this run — the launch
 * is in flight, or a resume is (`resume_pending`, whose row looks exactly the
 * same). Deliberately only `running`/`waiting_help`: a `scheduled` or
 * `deferred` run has no session either, but nobody is fetching one for it right
 * now, and a page that says "starting…" about a run planned for tomorrow would
 * be the same kind of lie one layer out. A finished run can never be pending,
 * which is what keeps the client's wait from becoming a loop.
 */
export function sessionPending(run) {
  return !!run && !run.tmux_session && !run.tmux_closed_at
    && ['running', 'waiting_help'].includes(run.status)
}

/**
 * The anomalies that are statements about a run IN FLIGHT — "nothing is
 * happening", "this is taking longer than planned", "its session vanished".
 *
 * Every one of them is already retracted (`clearAnomalies()` renames the event
 * to `cleared:*`) somewhere in the hub the moment it is overtaken: by a
 * progress report, by a raised expected duration, by a resume, by activity
 * coming back. Which is the whole point — a statement about a run that has
 * been overtaken must not go on colouring the run's traffic light.
 *
 * The run REACHING ITS END is the last and most complete of those overtaking
 * events, and it was the one nobody had wired up. Measured on this
 * installation: run 9b6bfee6 ran 52 minutes against an expectation of 45,
 * reported done and had its work merged into `main` — and sat in the overview
 * with a RED dot titled "needs attention", next to a run that had genuinely
 * called for help and was green. `12c30c75`, `f2d4af1d` and `01c8a3b9` wore
 * the same yellow for the same reason, all three done and merged.
 *
 * `settledAnomalies()` is therefore the anomaly half of what
 * `incidentGoneReason()` does for incidents ("Gone is gone": a run that reached
 * `done` has answered them). The record stays — the anomaly event is not
 * touched, and the status cell still prints it as the dim history line next to
 * a duration column that says 52/45. What ends is the CALL FOR ATTENTION.
 */
export const IN_FLIGHT_ANOMALIES = [
  'anomaly:no_activity', 'anomaly:soft_overrun', 'anomaly:overrun', 'anomaly:session_gone',
  // A sandbox denial belongs here for the same reason the four above do: it is a
  // statement about a run IN FLIGHT ("the boundary refused something"), and a run
  // that reached `done` has answered it — whatever was blocked, the work came
  // through. The watcher already retracts it while the run lives (work after the
  // hit, then a settle window); without this entry a run that never had to cope
  // would carry a yellow dot for ever, which is exactly the "it spends the
  // colour" failure the section above this list exists to prevent.
  'anomaly:sandbox_denied',
]

/**
 * Has this run come through, so that the statements above are history?
 *
 * `done` only. A `failed` or `aborted` run KEEPS its anomalies and their
 * colour, because there the anomaly is the explanation of why it did not come
 * through. A `done` run whose work is stuck off the base branch is red through
 * its `merge_blocked` incident, which is the integrator's ladder and not this.
 *
 * A follow-up commission is deliberately NOT asked about, and it used to be.
 * The reasoning was "such a run is working right now" — true of the run, and
 * not of the statements above: every one of them was raised by `watchRun()`
 * about the FIRST ATTEMPT, measured from `started_at` against
 * `expected_minutes`, and that attempt is over. What a commission is working on
 * has its own clock (`runtimeClock()`), its own alarms
 * (`anomaly:followup_soft_overrun` / `followup_overrun`, raised by
 * `watchFollowUps()`) and its own retraction — and none of those kinds is in
 * the list above, so settling here can never silence a live one. Every writer
 * of an `IN_FLIGHT_ANOMALIES` kind sits inside `watchRun()`, whose query is
 * `status IN ('running','waiting_help')`: a `done` run cannot acquire one.
 *
 * What the guard cost, measured 2026-09-09 on run ecc518c4: it reported done at
 * 17:35:22 and the integrator merged it into `main` one second later — and
 * because the operator typed into its session six seconds after that, the
 * `anomaly:overrun` from 17:04, during an attempt that had since succeeded,
 * went on colouring the row RED with "needs attention" for hours. Beside it
 * 7c31c0c1 — done, merged, carrying the same kind of overrun anomaly and
 * nobody talking to it — was green. Two runs in the same state, told apart by
 * something that says nothing about either anomaly. And it was not transient:
 * a commission stays open until the follow-up reports or the session closes,
 * so the one gesture that would clear the alarm is the gesture that keeps it.
 */
export function anomaliesSettled(run) {
  return !!run && run.status === 'done'
}

/**
 * The merge statuses that mean: the hub ITSELF put this run's work on `origin`.
 * `merged` pushed it into the base branch, `kept_on_branch` and the review
 * states pushed the branch —
 * integrate.mjs knows no purely local merge, so either word is proof that
 * nothing of this run lives only on this machine.
 */
export const WORK_ON_ORIGIN = ['merged', 'kept_on_branch',
  // A submitted code review pushed the branch before it opened (review.mjs).
  'in_review', 'changes_requested', 'approved', 'review_rejected']

/** …as a question about one run. */
export function workOnOrigin(run) {
  return !!run && WORK_ON_ORIGIN.includes(String(run.merge_status ?? ''))
}

/**
 * The anomaly kinds this run's own state has ANSWERED — the WHERE fragment in
 * pages.mjs subtracts exactly these, so they stop colouring the traffic light.
 *
 * Two rules, and they are independent because they answer different statements:
 *
 *   the run came through   → `IN_FLIGHT_ANOMALIES` (see above)
 *   its work is on origin  → `anomaly:unpushed`
 *
 * The second one is the writer's own rule, read back. `checkFinishedBranches()`
 * never ASKS whether a merged run's branch is pushed — the hub put the work on
 * origin itself — but that fence only stops NEW events; one already on the run
 * went on speaking for ever, because `unpushed` is deliberately not an
 * in-flight anomaly (for an unmerged run it stays true after the end, which is
 * the whole point of it). Measured on run d4ee07d2: `merged` into main at
 * 16:47:56, `anomaly:unpushed` two seconds later, and a day afterwards the
 * overview still showed a YELLOW dot titled "worth a look" over the dim line
 * "branch not pushed" — about work that was on `origin/main`. Same family as
 * the false alarm reports.mjs fixed, one layer further out: the writer learned
 * the rule and the reader did not.
 *
 * It is NOT tied to `done`. `checkFinishedBranches()` asks about `failed` runs
 * too, and a failed run's leftovers can be merged by hand from the detail page
 * — once they are on origin, "not pushed" is just as false there.
 */
export function settledAnomalies(run) {
  if (!run) return []
  const settled = anomaliesSettled(run) ? [...IN_FLIGHT_ANOMALIES] : []
  if (workOnOrigin(run) && !settled.includes('anomaly:unpushed')) settled.push('anomaly:unpushed')
  return settled
}

/**
 * Is what the browser terminal just sent into the session a HUMAN doing
 * something — a key, a pasted line, Ctrl-C — as opposed to the terminal
 * talking to the application by itself?
 *
 * "Waiting for input" is a call for the operator's attention, and the moment
 * the operator types into the terminal that call is answered, whatever the
 * coding agent's own hooks say and however long before they say it (claude's
 * UserPromptSubmit fires on Enter, opencode's busy on the first token — a
 * half-typed line, a menu, a permission dialog answered with one key fire
 * nothing at all). The WebSocket in server/terminal.mjs is the one place
 * every keystroke passes through, for every harness alike, so it says so —
 * but only for bytes a person produced. xterm.js also sends what the
 * application asked it for: mouse reports (SGR `CSI < b;x;y M/m`, X10
 * `CSI M` + three bytes) while a TUI has mouse reporting on, focus reports
 * (`CSI I` / `CSI O`) when mode 1004 is set. A click to focus the tab, the
 * wheel over the pane or the window coming to the front are not "the
 * operator is talking to the agent". Pure, so the rule can be stated in a test.
 */
const TERMINAL_REPORTS = /\x1b\[<\d+;\d+;\d+[mM]|\x1b\[M[\s\S]{3}|\x1b\[[IO]/g

export function isOperatorInput(s) {
  if (typeof s !== 'string' || !s) return false
  return s.replace(TERMINAL_REPORTS, '').length > 0
}

/** The statuses the overview can be filtered by and the sidebar counts, in reading order. */
export const WORK_STATUSES = ['running', 'waiting_input', 'waiting_help', 'scheduled', 'deferred']

/**
 * `followUpActive()` in SQL — and it has to name BOTH columns, because a
 * follow-up spends part of its life carrying only the second one.
 *
 * `followUpDone()` answers the commission (`endFollowUpCommission()` sets
 * `followup_since` back to NULL, which stops the follow-up's overrun clock)
 * and sets `followup_open=1` in the same breath; the flag comes off only at
 * the integrator's end (`completeFollowUp()`). So from the report until the
 * merge is through — minutes for an ordinary merge, the whole
 * `finish_timeout_min` for a worktree the gate holds as dirty, indefinitely
 * for a merge that is blocked — the row has `followup_since IS NULL` and
 * `followup_open = 1`.
 *
 * While the column was missing here the two languages said different things
 * about exactly that stretch: the row's status chip and the JSON API's
 * liveness verdict (both `displayStatus()`) read "running", while the
 * sidebar's counts did not count the run at all, `?status=running` did not
 * list it, and `overviewRuns()`' ORDER BY sorted it below the finished runs —
 * so the overview showed a running row that its own "running" filter denied.
 * Same family as the archived runs' incident count: a number and the list
 * behind it are one set.
 *
 * `COALESCE` because the column is only `NOT NULL` in the hub's own schema —
 * the rule must not go NULL (and select nothing) against any other table.
 */
const FOLLOWUP_SQL = `(status IN ('done','failed','aborted')
  AND (followup_since IS NOT NULL OR COALESCE(followup_open, 0) = 1))`

/**
 * The WHERE fragment that selects the rows `displayStatus()` would put under
 * `status`. No parameters: every value is a literal, so it can be inlined into
 * the overview query and the sidebar's counts alike.
 */
export function displayStatusSql(status) {
  switch (status) {
    case 'running':
      return `((status = 'running' OR ${FOLLOWUP_SQL}) AND NOT ${WAITING_SQL})`
    case 'waiting_input':
      return `((status = 'running' OR ${FOLLOWUP_SQL}) AND ${WAITING_SQL})`
    default:
      return `(status = '${String(status).replace(/'/g, '')}' AND NOT ${FOLLOWUP_SQL})`
  }
}

/**
 * Who ended an `aborted` run, from the payload of its newest `aborted` event:
 * 'operator' (the kill button `{by:'user'}`, a session closed from the page
 * `{source:'web'}`), 'flow' (`{by:'flow'}`), 'supervisor' (`{by:'supervisor'}`),
 * or 'hub' for every other writer (the watcher, retention, max runtime, the
 * archive). Pure over the parsed payload; null for no payload. One reading for
 * the deputy's silence (`endedByOperator()`) and the supervisor's due check.
 */
export function abortedByFrom(payload) {
  if (!payload || typeof payload !== 'object') return null
  if (payload.by === 'user' || payload.source === 'web') return 'operator'
  if (payload.by === 'flow') return 'flow'
  if (payload.by === 'supervisor') return 'supervisor'
  return 'hub'
}
