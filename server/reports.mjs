// Freilauf — processing of agent reports (fl-report → POST /api/runs/<id>/report
// or fallback inbox.jsonl collected by the watcher). Planning 6 + 11.
import { timingSafeEqual } from 'node:crypto'
import { syncChat } from './opencode-chat.mjs'
import db, { addEvent } from './db.mjs'
// `notifyChannels` and not `notify`: `completeFollowUp()` below takes an option
// literally called `notify`, and a parameter that silently shadows a module
// import is the kind of trap that only shows up the day somebody moves a line.
import { notify as notifyChannels, notifyOnFor, detailUrl } from './notify.mjs'
import { sh, parseDbUtc, HUB_TAG } from './util.mjs'
import { env } from './env.mjs'
import { reportIncident, detectorLog, openIncidentsOf } from './incidents.mjs'
import { typeFromClaudeError, typeFromText, TYPE_TEXT, foreignClaudeSession, isSessionStopped } from './detect.mjs'
import { getHarness } from './harnesses/index.mjs'
import { transcriptState } from './cursor-transcript.mjs'
import { noteReport, routeMessage } from './triage.mjs'

const MAX_REPORT = 200 * 1024   // planning 11: report ≤ 200 kB

/**
 * The kinds the harness hooks deliver through fl-report. A claude hook event
 * carries its own session id — and a claude process the AGENT spawned (a probe,
 * a test) inherits the worktree's hooks and FL_RUN_ID while carrying its own
 * session id. Without the guard its failures land on this run as red incidents.
 */
const HOOK_KINDS = ['_turn_end', '_exit', '_api_error', '_rate_limit', '_idle', '_working', '_waiting', '_task_end', '_settled']

/**
 * A hook that fired for one of the agent's SUBAGENTS, where the CLI uses the
 * main conversation's event for it and only its plugin can tell
 * (`subagentHook`). Dropped whole: read as the run's, a subagent's turn end
 * closes and merges a run whose agent is still working.
 */
function droppedSubagentHook(run, kind, body) {
  if (!HOOK_KINDS.includes(kind) || !getHarness(run.harness)?.subagentHook?.(body)) return false
  detectorLog(run.id, { art: 'verworfen', grund: 'hook report from a subagent of the run', kind, session: body.session_id })
  return true
}

// ------------------------------------------------------------ the run's own token
//
// `runs.report_token` (SANDBOX.md) is the per-run bearer of the
// report socket. It is issued for EVERY run at creation, sandboxed or not,
// because the socket is worth having either way: it is the only channel that
// carries the report route WITHOUT carrying the rest of the hub's API with it.
//
// What the token is NOT: a replacement for `foreignClaudeSession()`. A claude
// process the agent spawns inherits the environment of the session it was
// spawned from — `FL_RUN_TOKEN` exactly as it inherits `FL_RUN_ID` — so it
// authenticates perfectly and is still not this run's own session. The token
// answers "which run is this"; that guard answers "which SESSION of it", and
// the two questions stay two questions.

/**
 * Constant-time equality of two tokens. Pure, and exported because this is the
 * comparison worth a test: `timingSafeEqual` THROWS on differing lengths, so a
 * naive call is an exception on exactly the input an attacker controls — hence
 * the length guard before it, and hence the empty string never matching.
 */
export function tokensMatch(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  if (!a || !b || a.length !== b.length) return false
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

/**
 * Does this bearer belong to this run? A run without a stored token (a row from
 * before the column existed) can never be authenticated — which is right for the
 * socket, whose whole point is that it is not reachable without one; those runs
 * still report over 127.0.0.1 exactly as they did.
 */
export function reportTokenOk(runId, token) {
  if (!token) return false
  const row = db.prepare('SELECT report_token FROM runs WHERE id = ?').get(runId)
  return tokensMatch(row?.report_token ?? '', token)
}

// ------------------------------------------------------------ the agent's attention
//
// "Is the agent working, or is it sitting at its prompt waiting for me?" is a
// question the run's status could not answer. `running` stayed `running` while
// claude had long finished its turn, and a finished run stayed `done` while the
// operator was typing into its terminal — the terminal on the run page writes
// straight into tmux, so the hub never saw the conversation. And the only thing
// that could have said so was the coding agent itself.
//
// So the harnesses' hooks say it (docs/plugins.md, "Attention"): `_working`
// when the CLI starts processing input (claude UserPromptSubmit / PreToolUse,
// cursor beforeSubmitPrompt, opencode session.status busy, hermes
// pre_llm_call), `_waiting` or `_turn_end` when its turn is over and it waits
// for a human (claude Stop / Notification idle_prompt, cursor stop, opencode
// session.status idle, hermes on_session_end). `runs.agent_state` holds the
// last word, and server/run-state.mjs turns it into the status word the pages
// show. Two rules every hook has to keep, because each was measured to go wrong
// otherwise: a SUBAGENT's end is never "waiting" (opencode fires session.idle
// for every child session, claude fires SubagentStop — the parent is still
// working), and an EVENT is only written when the state CHANGES, so a hook
// firing on every tool call costs one UPDATE and no event.

/**
 * Record what the agent's hook said. Returns true when the state changed —
 * and only then writes an event, so the live channel re-renders the row.
 *
 * **The moment is refreshed even when the word repeats**, and that half is
 * load-bearing rather than tidy. `agent_state_at` is one side of
 * `agentWaiting()`'s staleness fence (run-state.mjs): the agent's word counts
 * unless measured activity runs more than `ATTENTION_STALE_MS` past it. A mark
 * that only ever moves on a CHANGE is not "when the agent last said this", it
 * is "when it first said this" — so an agent that keeps re-asserting the same
 * word never renews its own witness, and any activity that ever happened after
 * the first assertion is read as a contradiction for the rest of the run.
 *
 * Measured 2026-09-07 on run 4eeaa0bc (the same run whose latched mark
 * `ATTENTION_STALE_MS` was written for, one turn of the screw further on): its
 * claude ends a turn about every 32 minutes and says `idle` one minute after
 * each one, so the freshest word is always "waiting" — while `agent_state_at`
 * stood at 2026-09-06 16:06:05 and `last_activity_at` at 2026-09-07 11:48:17.
 * `agentWaiting()` therefore answered false all day, the `no_activity`
 * watchdog ran under an agent sitting at its prompt, and the run wrote and
 * retracted `anomaly:no_activity` eight times in four hours — a yellow dot on
 * the overview twice an hour, each write and each retraction a publish on the
 * live channel. The fence still catches what it was built for: during a
 * working stretch no `waiting` hook fires, so the transcript grows past the
 * mark and the contradiction stands.
 */
export function noteAgentState(run, state, source) {
  if (!run || !['working', 'waiting'].includes(state)) return false
  if (run.agent_state === state) {
    db.prepare(`UPDATE runs SET agent_state_at=datetime('now') WHERE id=?`).run(run.id)
    return false
  }
  db.prepare(`UPDATE runs SET agent_state=?, agent_state_at=datetime('now') WHERE id=?`).run(state, run.id)
  addEvent(run.id, state === 'waiting' ? 'agent_waiting' : 'agent_working', { source })
  run.agent_state = state
  return true
}

/**
 * The OPERATOR did something in the session: typed into the browser terminal
 * (`via: 'terminal'`, server/terminal.mjs) or used the send form (`'send'`,
 * web.mjs). "Waiting for input" is a call for exactly that, so the moment it
 * happens the call is answered and the run displays as running again —
 * without waiting for the coding agent's own hook, which comes on Enter
 * (claude, cursor, hermes) or on the first token (opencode), and never at all
 * for a half-typed line, a menu, a scroll through the TUI or a dialog answered
 * with one key. Harness-independent by construction: every one of the four
 * routes its keystrokes through the same WebSocket.
 *
 * Deliberately narrow — `waiting` → `working` and nothing else. A keystroke
 * opens no follow-up commission (that would start the follow-up clock, and
 * its overrun alarm, over a click into the terminal of a finished run) and
 * answers no help call (a key is not yet an answer): both stay with the
 * agent's `_working prompt` hook and the send route, which know that a LINE
 * went in. A run whose harness reports no attention (`agent_state` NULL) is
 * left alone, so nothing new appears in its history. Returns true when the
 * state changed.
 *
 * Why not read the agent's OUTPUT for it instead: the pty output flows through
 * the same WebSocket, but only while a browser is attached, and a TUI redraws
 * for reasons that are not work — claude's spinner, opencode's animation, a
 * clock in a status bar, the operator scrolling. Input is deterministic; output
 * would be a guess in exactly the expensive direction (a run reading "running"
 * while nobody works on it), and the hooks already report real work.
 */
export function noteOperatorInput(runId, via = 'terminal') {
  const run = db.prepare('SELECT id, agent_state FROM runs WHERE id = ?').get(runId)
  if (!run || run.agent_state !== 'waiting') return false
  return noteAgentState(run, 'working', via)
}

/**
 * The session is over (or a new one starts): whatever the old agent said about
 * its attention describes a process that is gone, and so does the background
 * work it waited for. No event — the end itself is recorded by whoever ended it.
 */
export function clearAgentState(runId) {
  clearBackgroundWait(runId)
  db.prepare(`UPDATE runs SET agent_state=NULL, agent_state_at=NULL, background_ended=0
              WHERE id=? AND (agent_state IS NOT NULL OR background_ended<>0)`).run(runId)
}

// ------------------------------------------------ a turn that ended, and work that did not
//
// Where a turn end closes the run (`turnEndsRun`), one that leaves a background
// command of the agent's own running must not: the CLI wakes the agent when the
// command ends, and closing now merges half its work. The plugin says what still
// runs (`pendingWork`). The wait has two ways out besides the next turn end: the
// hub asks the agent once per set of tasks (watcher.mjs, askAboutBackground —
// a dev server never ends by itself), and the overrun alarm of the expected
// duration reaches the operator and a supervisor as for any other silent run.

/** The background work this turn end leaves running; `null` when it is no turn end at all. */
function pendingWork(run, body) {
  const pending = getHarness(run.harness)?.pendingWork?.(body)
  return pending === undefined ? [] : pending
}

/** Stands in the task list for the turn the CLI still owes the agent about work that has ended. */
const WAKE = { id: 'wake', type: 'wake', label: 'a command that has ended, whose result the agent has not read yet' }

/**
 * What this turn end leaves open, and the count of ended tasks starts over.
 * Nothing runs, but a task ended since the last turn end: the CLI wakes the
 * agent once more for it — unless this very turn was that waking, which it was
 * when the agent sat idle behind its work and one task ended.
 */
function openAtTurnEnd(run, body) {
  const pending = pendingWork(run, body)
  const ended = run.background_ended ?? 0
  if (ended) db.prepare('UPDATE runs SET background_ended=0 WHERE id=?').run(run.id)
  if (pending.length) return pending
  const wait = backgroundWait(run)
  const woken = wait && !wait.busy && !onlyWake(wait) ? 1 : 0
  return ended > woken ? [WAKE] : []
}

const onlyWake = (wait) => !!wait && wait.tasks.every(t => t.type === WAKE.type)

/** Somebody typed a line to an agent behind its work: a task that ends now ends during a turn. */
function noteBusyBehindWork(run) {
  const wait = backgroundWait(run)
  if (wait) db.prepare('UPDATE runs SET background_wait=? WHERE id=?').run(JSON.stringify({ ...wait, busy: true }), run.id)
}

const noteTaskEnd = (run) => db.prepare('UPDATE runs SET background_ended=background_ended+1 WHERE id=?').run(run.id)

/** A `_turn_end` its plugin says is none (the session shutting down): dropped whole. */
function droppedTurnEnd(run, kind, body) {
  if (kind !== '_turn_end' || pendingWork(run, body) !== null) return false
  detectorLog(run.id, { art: 'verworfen', grund: 'a stop hook that is not the end of a turn', kind, reason: body.reason })
  return true
}

/** The recorded wait as an object, or null. */
export function backgroundWait(run) {
  try { return run?.background_wait ? JSON.parse(run.background_wait) : null } catch { return null }
}

/** The tasks of a wait in one line, for a message. */
export function backgroundLabels(wait) {
  const names = (wait?.tasks ?? []).map(t => t.label || t.type || t.id).filter(Boolean)
  return names.slice(0, 3).join('; ') + (names.length > 3 ? ` (+${names.length - 3})` : '')
}

/** The same tasks as before keep their clock and the question already asked; any other set starts over. */
function noteBackgroundWait(run, tasks) {
  const key = (list) => list.map(t => t.id).sort().join('\n')
  const before = backgroundWait(run)
  if (before && key(before.tasks) === key(tasks)) {
    db.prepare('UPDATE runs SET background_wait=? WHERE id=?').run(JSON.stringify({ ...before, busy: false }), run.id)
  } else {
    db.prepare('UPDATE runs SET background_wait=? WHERE id=?')
      .run(JSON.stringify({ since: Date.now(), tasks, asked: false }), run.id)
    addEvent(run.id, 'background_wait', { tasks })
  }
  // Not "waiting for input": nobody has to type anything, and the turn the CLI
  // wakes the agent for fires no prompt hook that would say "working" again.
  noteAgentState(run, 'working', 'background')
}

/** Who says this work is done: the agent itself, or the hub because its turn ended (finishByTurnEnd). */
function noteGateOpener(runId, body) {
  db.prepare('UPDATE runs SET gate_by_turn_end=? WHERE id=?').run(body.by_turn_end ? 1 : 0, runId)
}

/** The wait is over. In the finish gate its deadline starts anew: it stood still meanwhile (integrate.mjs, tickOnce). */
export function clearBackgroundWait(runId) {
  db.prepare(`UPDATE runs SET background_wait=NULL,
              finish_started_at=CASE WHEN finish_state IS NULL THEN finish_started_at ELSE datetime('now') END
              WHERE id=? AND background_wait IS NOT NULL`).run(runId)
}

/**
 * Is it the turn end, and not a word of the agent's, that ends this work? Then
 * work left running holds it. True for a running run, and in the finish gate
 * where a turn end opened it: the loop would merge the moment the worktree is
 * clean. An agent that reported, or asked for help, has said where it stands.
 */
async function turnEndDecides(run) {
  if (!getHarness(run.harness)?.turnEndsRun || run.status === 'waiting_help') return false
  if (!run.finish_state) return run.status === 'running'
  if (!run.gate_by_turn_end) return false
  return (await import('./integrate.mjs')).LOOP_STATES.includes(run.finish_state)
}

// ------------------------------------------------ a dead pane, and who killed it
//
// For an ordinary run the pane IS the agent: `remain-on-exit` keeps the screen,
// `pane_dead` means the CLI's own process ended, and a run still `running` at
// that moment ended without reporting. Red, and rightly so — **unless the agent
// did not decide to end.** A process that was killed from outside says nothing
// about the work, and reading it as "ended without a report" is what made a
// restart cost three runs on this installation (see signalDeath below).
//
// For a SANDBOXED run the pane is the `docker` CLIENT that started the container
// and is watching it; the agent is a process inside. So a dead pane has two
// entirely different causes, and until this branch existed both were spent as
// the first one: a restarted daemon, a `permission denied` on the socket or a
// `docker run` that never got past `runc create` set the run `failed` and paged
// the operator about an agent that was either still working or had never started
// at all. That is the acceptance criterion "infrastructure trouble never makes
// runs count as ended", and it is answered the way `tmuxVerdict()` and
// `runtimeVerdict()` answer theirs — three answers, of which only two may act.
//
// **The exit status is a hint and never the verdict on its own.** Measured on
// this machine [2026-09-05, rootless docker 29.8.0]:
//
//   1     a client that could not reach the daemon — and equally an agent that
//         exited 1. The code cannot tell those apart; the daemon can.
//   125   docker's own reserved code, and the one case the daemon cannot settle
//         afterwards: the client never started the container (a failed `runc
//         create`, an image that is not on the machine, a name conflict — all
//         three are classified by name in sandbox/runtime.mjs). The agent never
//         ran, so the container's absence says nothing about the work.
//   42    an inner command's own status, handed through by `docker run`.
//
// So the CONTAINER is asked, and the codes decide only where asking cannot help.

/**
 * The exit status a dead pane carried, or null when it carried none.
 *
 * `Number('')` is 0 and finite, and so is `Number(null)` — the trap this
 * project has an entry about under "Pitfalls". A pane killed by a SIGNAL has an
 * EMPTY `#{pane_dead_status}` (measured, tmux 3.4: SIGKILL gives
 * `pane_dead_signal=9` and no status at all), so a coercion that does not
 * compare first writes `exit_code = 0` for an agent the kernel shot — a run
 * whose record says it exited cleanly and whose agent never got to say
 * anything. Compare, then convert.
 */
export function exitStatus(exit) {
  const raw = exit === null || exit === undefined ? '' : String(exit).trim()
  return raw !== '' && Number.isFinite(Number(raw)) ? Number(raw) : null
}

/**
 * The signals that mean "somebody took this process away", by number and name.
 * The three inclusions and the exclusions are the whole rule, so both are
 * spelled out:
 *
 *   SIGHUP (1)    the session the process hung on went away — a tmux server
 *                 dying, a login shell closing, a hung-up process group
 *   SIGKILL (9)   the OOM killer, `kill -9`, a cgroup being torn down
 *   SIGTERM (15)  systemd stopping a unit, a deploy, `pkill` — the shape a
 *                 restart has, and the one measured below
 *
 * NOT SIGINT (2): that is a human at the keyboard, and putting back what
 * somebody has just interrupted is the opposite of what they asked for. And
 * not SIGQUIT/SIGSEGV/SIGABRT/SIGBUS: a process that faults IS the agent
 * ending, and filing a crash under "infrastructure" would restart a crash loop
 * behind a word that says it is not one.
 */
const KILLED_FROM_OUTSIDE = new Map([[1, 'SIGHUP'], [9, 'SIGKILL'], [15, 'SIGTERM']])

/**
 * Pure: which signal killed this pane's process — or null, because none did.
 *
 * Two fields carry the same fact, and which one a pane produces depends on the
 * shape of the pane rather than on the death. tmux fills `#{pane_dead_signal}`
 * when the pane's OWN process was signalled; where the pane runs a shell — and
 * `fl-start` launches every agent through one — the shell reports its child's
 * signal death the way every shell does, as the exit status 128 + n, and tmux
 * then sees an ordinary exit and fills no signal field at all.
 *
 * Measured on this installation 2026-09-09: three claude runs whose processes a
 * restart killed came back as `{"exit":143,"signal":null}` — 128 + SIGTERM, no
 * signal field. So reading only `#{pane_dead_signal}` would have caught none of
 * the case this function exists for.
 *
 * `exitStatus()` before every comparison, for the reason it exists: `Number('')`
 * and `Number(null)` are both 0 AND finite, and 0 - 128 is not a signal but
 * would be arithmetic all the same.
 */
export function signalDeath(exit, signal = null) {
  const direct = exitStatus(signal)
  if (direct !== null && KILLED_FROM_OUTSIDE.has(direct)) {
    return { signal: direct, name: KILLED_FROM_OUTSIDE.get(direct) }
  }
  const code = exitStatus(exit)
  const n = code !== null && code > 128 ? code - 128 : null
  if (n !== null && KILLED_FROM_OUTSIDE.has(n)) return { signal: n, name: KILLED_FROM_OUTSIDE.get(n) }
  return null
}

/**
 * Pure: what a dead pane means, given the run's sandbox flag, the pane's exit
 * status and signal, and what the daemon said about the container.
 *
 *   `container === null`   there is nothing to ask (an unsandboxed run, or a
 *                          launch that never got a container)
 *   `container.verdict`    'ok' | 'no_daemon' | 'unreachable', straight from
 *                          `containerState()`; anything but 'ok' means the hub
 *                          learned NOTHING
 *
 * Returns `{ verdict, kind?, reason }`:
 *
 *   'agent'    the agent's process ended — the ordinary case, byte for byte the
 *              behaviour every unsandboxed run has always had
 *   'infra'    the agent did not decide to end; the run must not be ended by it.
 *              `kind` says which of the two shapes it is, because they are
 *              written down under different names and read by different people:
 *              'killed' — the process was signalled from outside (every run,
 *              sandboxed or not), 'client' — the runtime client watching a
 *              container died (a sandboxed run only)
 *   'unknown'  nobody answered. Do nothing, ask again next pass.
 *
 * The signal is asked FIRST and for every run, because it is the one piece of
 * evidence that needs nobody: it does not depend on a daemon answering, and it
 * is just as true of an unsandboxed run — which is precisely the case that had
 * no answer at all until now.
 */
export function panePostMortem({ sandboxed = false, exit = null, signal = null, container = null } = {}) {
  const killed = signalDeath(exit, signal)
  if (killed) {
    return {
      verdict: 'infra',
      kind: 'killed',
      signal: killed.signal,
      reason: `the agent's process was killed from outside (${killed.name})`,
    }
  }
  if (!sandboxed) return { verdict: 'agent', reason: 'not sandboxed' }
  const code = exitStatus(exit)
  // Asked BEFORE the daemon, because the daemon cannot answer it: a container
  // that was never created looks exactly like one `--rm` has taken away.
  if (code === 125) {
    return { verdict: 'infra', kind: 'client', reason: 'the runtime client could not start the container (exit 125)' }
  }
  if (!container) return { verdict: 'agent', reason: 'no container to ask about' }
  if (container.verdict !== 'ok') {
    return { verdict: 'unknown', reason: `the container runtime did not answer (${container.verdict})` }
  }
  if (container.running === true) {
    return { verdict: 'infra', kind: 'client', reason: 'the container is still running — the client died, not the agent' }
  }
  // The daemon answered and the container is not running: either `--rm` took it
  // away with the agent's own exit, or it exited and is still there with its
  // status. Both are the ordinary end.
  return {
    verdict: 'agent',
    reason: container.exists === false ? 'the container is gone' : 'the container has exited',
  }
}

/**
 * How often a pane that died through no fault of the agent may be resumed
 * before the run is ended anyway. ONE budget for both shapes: a run whose
 * client dies and a run whose process is killed are the same question asked
 * twice — "how many times do we put this back before we admit it will not
 * stay?" — and two counters would let a run alternate between them for ever.
 *
 * `FREILAUF_SANDBOX_CLIENT_RESUME_MAX` is the name this cap was born under and
 * keeps answering to; it now governs a case that has nothing to do with the
 * sandbox, so `FREILAUF_PANE_RESUME_MAX` is what it is called from here on.
 */
const PANE_RESUME_MAX = (() => {
  // `Number('')` is 0 AND finite — the trap AGENTS.md has its own entry for.
  const raw = env('PANE_RESUME_MAX') ?? env('SANDBOX_CLIENT_RESUME_MAX')
  if (raw === undefined || String(raw).trim() === '') return 3
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? n : 3
})()

/**
 * The two shapes of "the pane died and the agent did not decide to", by the
 * `kind` panePostMortem() answers: the event each is written down as, and the
 * reason `resumeRun()` is given. Both reasons are deliberately NOT
 * 'session_lost', so neither spends the run's RESUME_MAX crash budget — each
 * is capped by PANE_RESUME_MAX above, which counts these very events.
 */
const PANE_INFRA = {
  killed: { event: 'agent_killed', reason: 'agent_killed' },
  client: { event: 'sandbox:client_gone', reason: 'sandbox_client_gone' },
}
const PANE_INFRA_EVENTS = Object.values(PANE_INFRA).map(v => v.event)

/**
 * Ask the daemon about this run's container. Everything sandbox is imported
 * LAZILY (SANDBOX.md: an installation without a container runtime never loads
 * a line of it), and the two failure shapes are kept apart on purpose:
 *
 *   no container NAME    → `null`, which `panePostMortem()` reads as "nothing to
 *                          ask", i.e. the ordinary agent case
 *   a name and no answer → `{ verdict: 'unreachable' }`, i.e. "I learned
 *                          nothing" — never "it is gone"
 */
async function paneCause(run, exit, signal = null) {
  // The signal travels into EVERY branch, the unsandboxed one included: it is
  // the one verdict that needs no daemon, and dropping it here is what made an
  // ordinary run's killed process indistinguishable from a crashed agent.
  if (!run?.sandbox) return panePostMortem({ sandboxed: false, exit, signal })
  const name = run.sandbox_container ? String(run.sandbox_container) : null
  if (!name) return panePostMortem({ sandboxed: true, exit, signal, container: null })
  let state = { verdict: 'unreachable' }
  try {
    const [{ sandboxRuntime }, { specOf }] = await Promise.all([
      import('./sessions.mjs'), import('./sandbox/exec.mjs'),
    ])
    const rt = await sandboxRuntime()
    if (typeof rt?.containerState === 'function') {
      const runtime = env('SANDBOX_RUNTIME') ?? specOf(run)?.runtime ?? undefined
      state = await rt.containerState(name, { runtime }) ?? { verdict: 'unreachable' }
    }
  } catch (err) {
    detectorLog(run.id, { art: 'sandbox', grund: `containerState failed: ${err.message}` })
  }
  return panePostMortem({ sandboxed: true, exit, signal, container: state })
}

/**
 * The pane died and the AGENT did not decide to. Never ends the run over it —
 * that is the whole point — but it does not leave it hanging either:
 *
 *  - a run in the finish gate is the integrator's: it has reported, and its own
 *    deadline (`finish_started_at` + `repos.finish_timeout_min`) escalates by
 *    itself. Escalating here would blame the agent for a client that died.
 *  - a live run is handed to `resumeRun()` — the recovery path that already
 *    exists, and the one §7.11's start order walks through again (a leftover
 *    container of the same name is what `stopOrphan()` is for).
 *  - and that is CAPPED. A client that dies at every start, or a CLI the
 *    machine shoots the moment it draws, must not be restarted every pass for
 *    ever — the same rule `RESUME_MAX` carries, counted here because a
 *    deliberate caller's reason is deliberately not counted there. Past the cap
 *    the run ends after all, and the message names the infrastructure rather
 *    than the agent.
 *
 * It began as the sandbox's own recovery and is now BOTH shapes, because the
 * second one turned out to be the common case: a restart, a reboot or an OOM
 * kill takes the processes inside sessions that survive it, and `remain-on-exit`
 * — the flag that keeps a crashed run's screen readable — is exactly what makes
 * those sessions survive. So `watchRun()` found a live session with a dead pane,
 * and the run was failed for good. Measured 2026-09-09 on this installation:
 * of the runs a restart caught, `a29e5fc2` (whose SESSION went) was resumed and
 * `fd0c57c8`, `902478df` and `174a5f8c` (whose PANES died first, exit 143) were
 * not — a race whose outcome had nothing to do with the runs.
 */
async function paneNotTheAgent(runId, run, cause, exit) {
  const code = exitStatus(exit)
  const shape = PANE_INFRA[cause.kind] ?? PANE_INFRA.client
  addEvent(runId, shape.event, {
    exit: code,
    signal: cause.signal ?? null,
    reason: cause.reason,
    container: run?.sandbox_container ?? null,
  })
  if (run?.finish_state) return
  if (!['running', 'waiting_help'].includes(run?.status)) return
  const tries = db.prepare(`SELECT COUNT(*) AS n FROM events WHERE run_id=? AND kind IN (${
    PANE_INFRA_EVENTS.map(() => '?').join(',')})`).get(runId, ...PANE_INFRA_EVENTS)?.n ?? 1
  let why = `resumed ${tries - 1} time(s) already (cap ${PANE_RESUME_MAX})`
  if (tries <= PANE_RESUME_MAX) {
    const r = await import('./runner.mjs')
      .then(m => m.resumeRun(runId, { reason: shape.reason }))
      .catch(err => ({ ok: false, error: err.message }))
    // `retry` is `launchRun()`'s "could not TRY" — right after a reboot the
    // tmux server itself may be a beat behind — and the run stays
    // `resume_pending` for `retryPendingResumes()`. "Could not try" is not
    // "tried and died", exactly as runner.mjs says: it is a run on its way, so
    // failing it here would undo the very rule this branch exists for.
    if (r?.ok || r?.retry) {
      // Into the watcher's own log, so the operator hears ONE message about a
      // restart that took six agents rather than six about six runs — the same
      // rule announceResumes() was written for, and this path had been outside
      // it. Lazy, because the watcher imports this module.
      import('./watcher.mjs').then(m => m.noteResume(runId, { ...r, reason: shape.reason })).catch(() => {})
      return
    }
    why = r?.error ?? 'the resume was refused'
    addEvent(runId, 'sandbox:client_gone_unrecovered', { error: why, kind: cause.kind ?? null })
  }
  db.prepare(`UPDATE runs SET status='failed', ended_at=datetime('now'), exit_code=? WHERE id=?`)
    .run(code, runId)
  clearAgentState(runId)
  const assessment = await assessAfterEnd(runId)
  await notifyRun(runId, 'pane_died',
    `🔴 ${cause.reason} and the run could not be resumed (${why}).${assessment}`)
}


/**
 * A help call is answered — by the send route with the operator's text, or by
 * the agent's own `_working` hook when the operator typed the answer straight
 * into the terminal (then the hub never saw the text, and `help_answer` stays
 * empty). Either way the run is `running` again and the finish gate's clock,
 * which does not run while a run waits for a HUMAN, starts again from now.
 */
export function answerHelpCall(runId, text, via = 'web', extra = {}) {
  db.prepare(`UPDATE runs SET status='running', help_answer=COALESCE(?, help_answer),
              finish_started_at=CASE WHEN finish_state IS NULL THEN finish_started_at
                                     ELSE datetime('now') END WHERE id=? AND status='waiting_help'`).run(text, runId)
  // `via` says who answered — 'web' the send route, 'session' the hook, 'flow' a
  // flow, 'supervisor' a nudge — because the row's `help_answer` cannot.
  addEvent(runId, 'help_answered', { text: text ? String(text).slice(0, 500) : null, via, ...extra })
}

/**
 * How long after a report a `_working` that is NOT a human prompt is still the
 * tail of the reporting turn. `fl-report done` is a tool call INSIDE the turn,
 * and an agent usually makes two or three more calls after it — prints a
 * summary, runs `git status`, deletes its task file — before it stops.
 * Every one of those arrives as `_working` on a run that is already `done`,
 * and read as a commission it turned every finished run into "waiting for
 * input" the moment the agent went quiet. Two minutes, `FREILAUF_ATTENTION_GRACE_MS`.
 */
export function attentionGraceMs() {
  const raw = process.env.FREILAUF_ATTENTION_GRACE_MS
  if (raw === undefined || raw === '') return 2 * 60_000
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? n : 2 * 60_000
}

/**
 * The submitted lines a HARNESS writes into its own session. `source: 'prompt'`
 * rests on one sentence — "nothing but a person produces it" — and that sentence
 * is false: Claude Code injects a `<task-notification>` as an ordinary user
 * message when a background subagent finishes, and every one of them fires
 * `UserPromptSubmit`.
 *
 * Measured 2026-09-10 on this installation. Run 05246ba4 reported done at
 * 01:35:04 and merged in the same second; in the 72 seconds after that its
 * transcript took six `<task-notification>` messages, and the hub wrote six
 * `agent_working {"source":"prompt"}` + `followup_started` pairs at exactly
 * those instants (01:35:13, :25, :30, :54, 01:36:12, :16 — six for six). Run
 * 1e4ec85e went the same way. Both then stood in the overview as "waiting for
 * input · follow-up in progress since …", one of them for ten hours, over a
 * conversation nobody was having — and a phantom commission is not cosmetic:
 * `runtimeClock()` switches to it (05246ba4 read 266 min against a 45-minute
 * expectation for a run that took 35), `archivable()` refuses the run for as
 * long as it stands, the sidebar counts it as work in flight, and
 * `freilauf drain` waits for it before a planned reboot — which is the one
 * gesture that exists so a reboot cannot lose a live conversation.
 *
 * The list is deliberately NARROW, like every other pattern this project
 * matches against somebody else's output: only blocks that were measured, and
 * matched only at the very start of the line, because a person may legitimately
 * type or paste markup as an instruction. An unknown head — an `fl-report` from
 * before this existed, a harness whose hook carries no text — is NOT injected:
 * absent means "the way it always worked", the same reading
 * `foreignClaudeSession()` gives a missing session id.
 */
const INJECTED_SUBMISSIONS = ['task-notification']

export function injectedSubmission(head) {
  if (typeof head !== 'string' || !head) return false
  const s = head.trimStart()
  return INJECTED_SUBMISSIONS.some(tag => s.startsWith(`<${tag}>`) || s.startsWith(`<${tag} `))
}

/**
 * The attention source as the REST of the hub may read it: a `prompt` the
 * harness wrote to itself becomes `injected`, and everything downstream then
 * says the right thing without a rule of its own — `commissionOnWorking()` and
 * `restartCommissionOnWorking()` both already answer "no" to every word but
 * `prompt`, and the run's own event history records what really arrived.
 *
 * The state stays `working`, which is honest: claude does take a turn to read
 * such a notification. Only the inference "therefore a person is here" was wrong.
 */
export function attentionSource(body, run = null, nowMs = Date.now()) {
  const source = body?.source ?? 'hook'
  if (source !== 'prompt') return source
  const kind = submissionKind(body?.prompt_head, { nudgeTypedAt: run?.nudge_typed_at ?? null, nowMs,
    length: body?.prompt_len ?? null,
    goalEchoes: run?.goal_sent_at ? getHarness(run.harness)?.goal?.echoes?.(run.goal) : null })
  return { injected: 'injected', nudge: 'supervisor', hub: 'hub' }[kind] ?? source
}

/** The sources behind which no person stands: they commission nothing and answer no question. */
const NOT_A_PERSON = ['injected', 'supervisor', 'hub']

/**
 * A supervisor's nudge (server/supervision-acts.mjs) is a THIRD kind of
 * submitted line: neither a person's (it must not open a second commission or
 * read as the operator in the history) nor the harness's own (it is real work
 * for the agent). The hub types the line itself, and it has already done what
 * the line means — opened the follow-up commission, answered the help call —
 * marked as the supervisor's. The agent's own `_working prompt` hook that
 * follows a beat later is its ECHO and must change nothing further.
 *
 * Recognised two ways, because not every hook sends a head:
 *   - by the tag the hub TYPES as the first keystrokes of every nudge (typed,
 *     not pasted, so the head starts with it even when claude collapses a long
 *     paste into a `[Pasted text #n]` placeholder);
 *   - where the hook carries no head at all (a plugin that has no text), by
 *     `runs.nudge_typed_at` within `NUDGE_ECHO_MS` — once: the reader that
 *     spends it clears it, so a person's line after the echo is a person's.
 */
export const NUDGE_TAG = 'freilauf-supervisor'

/** How long after typing a nudge a head-less `_working prompt` is read as its echo. */
export const NUDGE_ECHO_MS = 30_000

export function nudgeSubmission(head) {
  if (typeof head !== 'string' || !head) return false
  const s = head.trimStart()
  return s.startsWith(`<${NUDGE_TAG} `) || s.startsWith(`<${NUDGE_TAG}>`)
}

/**
 * A line the hub typed for itself (util.sendHubMessage), or the goal it typed
 * after the start (`goalEchoes`, the forms the plugin says its prompt hook
 * reports one in). By TEXT and never by time or count: a CLI that queues hands
 * them in one by one, any number of them, minutes after the run was merged.
 */
export function hubSubmission(head, goalEchoes = null, length = null) {
  if (typeof head !== 'string' || !head.trim()) return false
  const s = head.trimStart()
  if (s.startsWith(`<${HUB_TAG}>`)) return true
  // fl-report folds the whitespace and sends the first 120 characters plus the
  // full length: a person may retype a long goal and add a sentence at its end.
  const chars = (x) => [...String(x).replace(/\s+/g, ' ').trim()]
  const cut = (x) => chars(x).slice(0, 120).join('').trim()
  return (goalEchoes ?? []).some(echo => cut(echo) === cut(s)
    && (chars(echo).length <= 119 || chars(echo).length === length))
}

/**
 * Who submitted this line: `'injected'` (the harness wrote it to itself),
 * `'nudge'` (the echo of a supervisor's nudge), `'hub'` (the echo of one of the
 * hub's own messages) or `'human'`. Pure — the head as the hook sent it, the
 * run's `nudge_typed_at`, its goal's echoes, and now. An ABSENT head is a
 * human's, as it always was, unless a nudge was typed within `NUDGE_ECHO_MS`.
 */
export function submissionKind(head, { nudgeTypedAt = null, goalEchoes = null, length = null, nowMs = Date.now() } = {}) {
  if (injectedSubmission(head)) return 'injected'
  if (nudgeSubmission(head)) return 'nudge'
  if (hubSubmission(head, goalEchoes, length)) return 'hub'
  const absent = typeof head !== 'string' || !head.trim()
  const typedMs = parseDbUtc(nudgeTypedAt)
  if (absent && Number.isFinite(typedMs) && nowMs - typedMs >= -5_000 && nowMs - typedMs <= NUDGE_ECHO_MS) return 'nudge'
  return 'human'
}

/** The echo of a nudge was read: the window is spent, the next head-less line is a person's again. */
function spendNudgeEcho(runId) {
  db.prepare('UPDATE runs SET nudge_typed_at=NULL WHERE id=? AND nudge_typed_at IS NOT NULL').run(runId)
}

/**
 * Does a `_working` on a FINISHED run with no open commission open one? Pure,
 * so the rule can be stated in a test.
 *
 *   source 'prompt'   a human submitted a line (claude UserPromptSubmit, cursor
 *                     beforeSubmitPrompt, hermes pre_llm_call): a commission,
 *                     whenever it comes.
 *   source 'injected' the harness wrote that line to itself (see
 *                     `injectedSubmission`): NEVER, at any distance from the
 *                     report. The grace window is the wrong instrument here —
 *                     it asks "is this still the reporting turn finishing?",
 *                     and the answer for a subagent notification is no while
 *                     the conclusion stays just as wrong. Measured: run
 *                     1e4ec85e's still-standing phantom commission arrived
 *                     3389 seconds after the report, comfortably past any window.
 *   source 'hub'      the hub typed that line (see `hubSubmission`): never either.
 *   anything else     a tool call, opencode's busy, an unnamed hook: only once
 *                     the grace window since the last report has passed. Inside
 *                     it, it is the reporting turn finishing.
 */
export function commissionOnWorking(source, sinceReportMs, graceMs = attentionGraceMs()) {
  // 'supervisor': the echo of a nudge, whose commission the nudge itself opened.
  if (NOT_A_PERSON.includes(source)) return false
  if (source === 'prompt') return true
  return !(Number.isFinite(sinceReportMs) && sinceReportMs < graceMs)
}

/**
 * And does a `_working` on a run whose commission is ALREADY open start a NEW
 * one? Its sibling above answers the first instruction; this answers the
 * second, and it had no answer at all: the send route restarted the clock, the
 * terminal did not, and the run page's terminal is the ordinary way in — it
 * writes straight into tmux, which is why "a human typing into the session IS
 * the commissioning" is the rule in the first place.
 *
 * What that cost, measured on run 49a26807: `anomaly:followup_overrun` raised
 * 2026-09-06 18:40, a new instruction typed into the session on 2026-09-07
 * 15:11:35 (`agent_working {"source":"prompt"}`) and answered 57 seconds later
 * — and a day afterwards the run still wore a red dot over "follow-up far over
 * the expected duration". Two ways that is expensive rather than untidy. The
 * operator cannot switch the alarm off: typing the next instruction is exactly
 * the gesture that ought to clear it, and it was the gesture that did nothing.
 * And `notified:followup_overrun` stays set, so the alarm is SPENT — a second
 * instruction that genuinely runs long can never page, because the clock it is
 * measured against started a day before it did.
 *
 * Only a human's line restarts it, for the reason `commissionOnWorking` gives
 * for the same word: a tool call or opencode's `busy` is the agent working,
 * and a clock that any tool call resets is a clock the follow-up overrun could
 * never reach. So opencode — whose plugin cannot tell a typed line from a tool
 * call — keeps the price already named there, and pays no new one.
 */
export function restartCommissionOnWorking(source) {
  return source === 'prompt'
}

/**
 * The moment of the run's latest report — the end of the first attempt, or
 * the latest follow-up's acceptance, whichever is later. Infinity ago when
 * nothing is known, so an unknown never reads as "just now".
 */
export function lastReportMs(run) {
  const stamps = []
  if (run?.ended_at) stamps.push(parseDbUtc(run.ended_at))
  const ev = db.prepare(`SELECT ts FROM events WHERE run_id=? AND kind IN ('done','followup_reported','followup_done','followup_failed')
    ORDER BY id DESC LIMIT 1`).get(run?.id)?.ts
  if (ev) stamps.push(parseDbUtc(ev))
  const known = stamps.filter(Number.isFinite)
  return known.length ? Math.max(...known) : -Infinity
}

/**
 * A finished run is given more work: the operator typed into its session. The
 * send route knows the moment exactly; the terminal on the run page does not
 * pass through the hub, so there the agent's own `_working` hook is what says
 * it. From this moment the run displays as running again and the watcher holds
 * it to its expected duration (watchFollowUps) — every new instruction restarts
 * that clock and retracts the previous commission's "longer than expected".
 */
export function startFollowUpCommission(runId, text, via = 'web', extra = {}) {
  db.prepare(`UPDATE runs SET followup_since=datetime('now') WHERE id=?`).run(runId)
  // `via` 'supervisor' marks a commission a nudge opened: not the operator's,
  // which is what the handover history and the deputy read it for.
  addEvent(runId, 'followup_started', { text: text ? String(text).slice(0, 500) : null, via, ...extra })
  clearAnomalies(runId, ['anomaly:followup_soft_overrun', 'anomaly:followup_overrun',
    ...notifiedFlags('followup_overrun')])
}

/**
 * Process one report event. Returns `{ ok, message? }`.
 *
 * `via` says how the report reached the hub, and the finish gate needs it: with
 * 'http' the agent is standing in its own `fl-report` call and the answer travels
 * back as that tool's output — the cheapest moment there is. Every other channel
 * has no call to answer, so the same text is typed into the tmux session
 * instead (see server/integrate.mjs).
 */
export async function handleReport(runId, body, via = 'http') {
  const run = db.prepare('SELECT * FROM runs WHERE id = ?').get(runId)
  if (!run) return { ok: false, error: 'unknown or already finished run' }
  // A run that is over can still be spoken to — its agent is still sitting in
  // the session, and the operator types more work into it. What it reports
  // then is a FOLLOW-UP (see handleFollowUp), not an error.
  if (['done', 'failed', 'aborted'].includes(run.status)) return handleFollowUp(run, body, via)
  // Planning 11: only accept existing runs in running/waiting_help.
  if (!['running', 'waiting_help'].includes(run.status)) return { ok: false, error: 'unknown or already finished run' }
  const kind = String(body.kind || '')
  // A hook report from a claude session that is NOT this run's own: the agent
  // spawned its own claude (a probe, an error-handling test), which inherited
  // the worktree's hooks and FL_RUN_ID. Its API errors are the run's subject
  // matter, not the run's provider problems — logged for the detector's
  // protocol, ignored otherwise. fl-report only sends session_id when the hook
  // JSON carried one, so an older fl-report changes nothing here.
  if (HOOK_KINDS.includes(kind) && foreignClaudeSession(runId, run.harness, body.session_id)) {
    detectorLog(runId, { art: 'verworfen', grund: 'hook report from a foreign claude session (a process the agent spawned)',
      kind, session: body.session_id })
    return { ok: true, message: null }
  }
  if (droppedSubagentHook(run, kind, body) || droppedTurnEnd(run, kind, body)) return { ok: true, message: null }
  // What the agent says itself outranks what it left running.
  if (['done', 'failed', 'help'].includes(kind)) clearBackgroundWait(runId)
  if (kind === 'done') noteGateOpener(runId, body)
  let text = typeof body.text === 'string' ? body.text : ''
  if (typeof body.file === 'string') {
    if (body.file.length > MAX_REPORT) return { ok: false, error: 'payload too large' }
    text = text ? `${text}\n\n${body.file}` : body.file
  }
  // The DETAILED version of the report (fl-report --detail): the short report
  // is the message text, the detail is the attached document. Optional — a run
  // without one behaves exactly as before, and the document then carries the
  // full report again.
  const detail = typeof body.detail === 'string' ? body.detail : ''
  if (detail.length > MAX_REPORT) return { ok: false, error: 'payload too large' }

  // A terminal report for a CLEANUP run is the moment its work becomes visible
  // in the numbers: the agent freed memory while it worked, and the sidebar's
  // block must not go on serving a reading measured up to eight minutes earlier
  // (refreshSessionMemoryAfterRun in sessions.mjs). Done here, BEFORE the end
  // event below is published — the client answers that event by re-fetching the
  // sidebar fragment ~2 s later, and that render then carries the fresh value.
  // Any other run leaves the cache alone.
  if (['done', 'failed', '_pane_died'].includes(kind)) {
    import('./sessions.mjs').then(m => m.refreshSessionMemoryAfterRun(runId)).catch(() => {})
  }

  switch (kind) {
    case 'done': {
      // The finish gate: with repos.merge_mode='hub' a `done` report is CHECKED
      // rather than believed — is the worktree clean, does the branch still
      // merge? null means this repo does not want the hub to integrate, and
      // then everything below is byte for byte what it always was.
      //
      // The DETAILED report is stored BEFORE the gate runs: when the run has
      // work to merge the gate holds and the notification happens in the
      // integrator, so the detail has to be in the database already by then.
      if (detail) db.prepare(`UPDATE runs SET report_detail_md=? WHERE id=?`).run(detail, runId)
      // The deputy's note, before the first await: it must exist whatever the
      // finish gate does next (server/triage.mjs).
      noteReport(runId, { seq: 0, type: 'done', short: text, detail })
      const gate = await finishGate(runId, text, via)
      if (gate?.hold) return { ok: true, message: gate.message ?? null }
      db.prepare(`UPDATE runs SET status='done', ended_at=datetime('now'), report_md=?,
                  report_detail_md=COALESCE(report_detail_md, ?) WHERE id=?`)
        .run(text || null, detail || null, runId)
      addEvent(runId, 'done')
      // Complete the moment the run says it is: what follows this line may read it.
      syncChat(db.prepare('SELECT * FROM runs WHERE id=?').get(runId))
      await notifyRun(runId, 'done', doneText(db.prepare('SELECT * FROM runs WHERE id=?').get(runId) ?? run, text, gate?.mergeLine ?? null),
        { fileName: `report-${runId.slice(0, 8)}.md`, fileContent: detail || text })
      // Closed, and the agent still has something to read: a submitted code
      // review says where its work went (server/review.mjs).
      if (gate?.message) return { ok: true, message: gate.message }
      break
    }
    case 'failed': {
      db.prepare(`UPDATE runs SET status='failed', ended_at=datetime('now'), report_md=? WHERE id=?`)
        .run(`**Failed:** ${text}`, runId)
      noteReport(runId, { seq: 0, type: 'failed', short: text, detail })
      addEvent(runId, 'failed')
      // Never merged automatically — but named: what a failed run left behind is
      // a fact the operator should not have to go looking for.
      const assessment = await assessAfterEnd(runId)
      await notifyRun(runId, 'failed', `${reportHeader(run)}\n\n${text}\n\n❌ Run failed · ${harnessLabel(run)}${assessment}`, { fileName: `failed-${runId.slice(0, 8)}.md`, fileContent: text })
      break
    }
    case 'help': {
      // A replayed help call (the inbox path) while the run is ALREADY waiting
      // on this very question must not ring again — `dedupe:false` exists so a
      // NEW question is always heard, and `isReplayedReport` guards the other
      // side of it.
      const schon = run.status === 'waiting_help' && run.help_text === text
      db.prepare(`UPDATE runs SET status='waiting_help', help_text=? WHERE id=?`).run(text, runId)
      // The question travels on the event, not only on the row, which keeps just
      // the latest: a successor agent is handed every question with its answer.
      addEvent(runId, 'help', { text: String(text ?? '').slice(0, 2000) })
      // The question MUST arrive completely — truncated it cannot be answered.
      if (!schon) {
        await notifyRun(runId, 'help', `${reportHeader(run)}\n\n${text}\n\n🆘 Help call · ${harnessLabel(run)}`,
          { fileName: `help-${runId.slice(0, 8)}.md`, fileContent: text, dedupe: false })
      }
      break
    }
    case 'access':
      return handleAccessRequest(run, text)
    case 'progress': {
      addEvent(runId, 'progress', { text })
      db.prepare(`UPDATE runs SET last_activity_at=datetime('now') WHERE id=?`).run(runId)
      clearAnomalies(runId, ['anomaly:overrun', 'anomaly:soft_overrun', 'anomaly:no_activity'])
      break
    }
    case 'branch': {
      db.prepare('UPDATE runs SET branch_reported=? WHERE id=?').run(String(body.branch || ''), runId)
      addEvent(runId, 'branch', { branch: body.branch })
      break
    }
    case 'pr': {
      db.prepare('UPDATE runs SET pr_url=? WHERE id=?').run(String(body.pr || ''), runId)
      addEvent(runId, 'pr', { pr: body.pr })
      break
    }
    case '_turn_end': {
      addEvent(runId, 'turn_end')
      const pending = openAtTurnEnd(run, body)
      if (pending.length && await turnEndDecides(run)) {
        noteBackgroundWait(run, pending)
        break
      }
      clearBackgroundWait(runId)
      // A turn that ended is an agent waiting for input — for every harness
      // whose CLI stays up. For one whose process exits with the turn, `_exit`
      // clears it a moment later.
      noteAgentState(run, 'waiting', 'turn_end')
      // For most harnesses the end of a turn is just a note. For cursor it is
      // the end of the RUN (harnesses/cursor.mjs: turnEndsRun) — its TUI stays
      // standing afterwards, so nothing else will ever say the work is over.
      await finishByTurnEnd(runId, 'stop hook')
      break
    }
    case '_task_end':
      noteTaskEnd(run)
      break
    case '_settled':
      // No turn came any more: the agent had read the result already.
      if (!onlyWake(backgroundWait(run))) break
      clearBackgroundWait(runId)
      noteAgentState(run, 'waiting', 'settled')
      await finishByTurnEnd(runId, 'idle notification')
      break
    case '_waiting':
      noteAgentState(run, 'waiting', body.source ?? 'hook')
      break
    case '_working': {
      const source = attentionSource(body, run)
      if (source === 'supervisor') spendNudgeEcho(runId)
      noteBusyBehindWork(run)
      noteAgentState(run, 'working', source)
      // The agent was waiting on a help call and now processes input: somebody
      // answered — by hand, into the terminal, past the send route. The run is
      // running again; the answer's text is unknown and stays empty. A line the
      // HARNESS wrote to itself is the one exclusion, and it is the sharper half
      // of the same fault: a `<task-notification>` landing here would close the
      // question with no answer, take the run out of "needs you", and leave the
      // human who was asked with nothing to see. The echo of a nudge is the
      // other: the nudge answered the call itself, marked as the supervisor's.
      // And a message of the hub's own that was still queued answers nothing.
      if (run.status === 'waiting_help' && !NOT_A_PERSON.includes(source)) answerHelpCall(runId, null, 'session')
      break
    }
    case 'reply':
      return handleReply(run, text)
    case '_exit': {
      addEvent(runId, 'exit')
      clearAgentState(runId)
      const fresh = db.prepare('SELECT status, finish_state FROM runs WHERE id = ?').get(runId)
      // A run in the finish gate HAS reported. Its agent vanishing is not
      // "ended without a report", it is the escalation trigger (3.3).
      if (fresh?.finish_state) { await escalateGone(runId); break }
      if (fresh?.status === 'running') {
        // Process gone without done/failed → red (planning 4.5); the watcher confirms via pane_dead.
        addEventOnce(runId, 'anomaly:exit_without_report')
        await notifyRun(runId, 'exit_without_report', '🔴 Process ended without a report.')
      }
      break
    }
    case '_rate_limit':   // old name, same path
    case '_api_error': {
      // Hook report: claude 'StopFailure' (fixed enum) or opencode
      // 'session.error' (free text). The hook is the most reliable source —
      // immediately red.
      const roh = String(body.error ?? (kind === '_rate_limit' ? 'rate_limit' : 'unknown'))
      // The session being stopped is not a provider fault, and it is very often
      // the HUB doing the stopping (retention, the kill route, a flow, an
      // archive). The end is recorded by whoever ended it; an incident on top
      // of that is an alarm about our own cleanup — see isSessionStopped().
      if (isSessionStopped(text) || isSessionStopped(roh)) break
      let typ = typeFromClaudeError(roh)
      if (typ === null) break                       // e.g. max_output_tokens: not a provider problem
      if (typ === 'unbekannt') typ = typeFromText(`${roh} ${text}`)
      if (typ === 'rate_limit') db.prepare('UPDATE runs SET rate_limit_hits = rate_limit_hits + 1 WHERE id=?').run(runId)
      const beleg = [roh !== 'unknown' ? roh : null, text].filter(Boolean).join(' — ').slice(0, 300) || null
      await reportIncident(runId, { typ, quelle: `hook:${run.harness}`, schwere: 'rot', beleg })
      break
    }
    case '_idle':
      addEvent(runId, 'idle')
      db.prepare(`UPDATE runs SET last_activity_at=datetime('now') WHERE id=?`).run(runId)
      break
    case '_pane_died': {
      // Who killed the pane — the agent, or the runtime client watching it?
      // For every unsandboxed run this is 'agent' without a subprocess, and
      // everything below it is byte for byte what it always was.
      const fresh = db.prepare('SELECT * FROM runs WHERE id = ?').get(runId)
      const cause = await paneCause(fresh, body.exit, body.signal)
      if (cause.verdict === 'unknown') {
        // The daemon did not answer, so the hub knows nothing about the agent.
        // Not knowing is a reason to ask again next pass, never to end somebody's
        // work — and `addEventOnce` is what keeps the watcher's 30-second retry
        // from writing one event per pass for as long as the daemon is out.
        addEventOnce(runId, 'sandbox:pane_unclear', { exit: body.exit ?? null, reason: cause.reason })
        break
      }
      if (cause.verdict === 'infra') { await paneNotTheAgent(runId, fresh, cause, body.exit); break }
      // A pane killed by a SIGNAL carries no exit status — and `Number('')` is
      // 0 AND finite, so the old coercion wrote a confident `exit_code = 0`
      // ("exited cleanly") for an agent the kernel had shot. So did `null`,
      // since `Number(null)` is 0 too. `exitStatus()` compares before it
      // converts, the way every numeric setting in this project has to; the
      // signal is kept next to it rather than thrown away, because "killed by
      // 9" is the answer to why the run ended.
      const signal = body.signal === undefined || body.signal === null || String(body.signal).trim() === ''
        ? null : String(body.signal).trim()
      addEvent(runId, 'pane_died', { exit: body.exit ?? null, signal })
      clearAgentState(runId)
      if (fresh?.finish_state) { await escalateGone(runId); break }
      if (fresh?.status === 'running') {
        db.prepare(`UPDATE runs SET status='failed', ended_at=datetime('now'), exit_code=? WHERE id=?`)
          .run(exitStatus(body.exit), runId)
        const assessment = await assessAfterEnd(runId)
        await notifyRun(runId, 'pane_died', `🔴 Process dead without a report (tmux pane_dead).${assessment}`)
      }
      break
    }
    default:
      return { ok: false, error: `unknown kind '${kind}'` }
  }
  if (['done', 'failed', '_pane_died'].includes(kind)) {
    // The run may have just ended: evaluate the flows' "run finished" triggers
    // now instead of waiting for the next watcher tick (server/flows/).
    import('./flows/triggers.mjs').then(m => m.flowsTick()).catch(e => console.error('[flows]', e.message))
  }
  return { ok: true }
}

/**
 * `fl-report reply "<text>"` — the run answers a supervisor's nudge (or tells
 * its supervisor something unasked). The one report kind that is not about the
 * work: it becomes a `reply` entry in the run's OWN case file and changes
 * nothing else — not progress, not help, not done, not the status — whether the
 * run is working or long finished. It is never pushed into a supervisor's
 * session: the case is due again, and the next round pulls it.
 *
 * Its answer travels back as fl-report's output, like every report's; a refusal
 * is `ok:false`, which fl-report files in the inbox — the empty reply is
 * stopped by fl-report itself before it gets that far.
 */
async function handleReply(run, text) {
  if (!String(text ?? '').trim()) return { ok: false, error: 'a reply needs a text: fl-report reply "<your answer>"' }
  // Lazily, like every hub module a report reaches into: supervision imports this module.
  const { recordReply } = await import('./supervision-acts.mjs')
  const r = recordReply(run.id, text)
  return { ok: true, message: r.duplicate
    ? 'Freilauf: this reply is already in the case file; it was not written twice.'
    : 'Freilauf: your reply is in this run\'s case file. The supervisor reads it on its next round; '
      + 'nobody is waiting in this session for more. Carry on with your work.' }
}

/**
 * `fl-report access "<what you need and why>"` — the agent asking for something
 * the sandbox is keeping from it (SANDBOX.md).
 *
 * It is `help`-like in everything that reaches a person: an incident in the
 * **Needs you** group (`sandbox_access` is in HUMAN_TYPES, because a host, a
 * path or a memory limit is a decision and waiting does not make it), a
 * notification carrying the agent's own words, and never deduplicated — a
 * second, different need is a second question.
 *
 * And it differs from `help` in the one thing that matters: **the run stays
 * `running`.** A help call means the agent has stopped and waits; an access
 * request means the agent has run into a wall and was told, in its own prompt,
 * to carry on with what it can do meanwhile. Putting it into `waiting_help`
 * would say the opposite — the finish gate's deadline would stop, the watcher
 * would treat the silence as deliberate, and the operator's answer would be
 * expected to arrive in the session. None of that is true here: the answer is a
 * policy change, and it reaches the agent through the proxy without anybody
 * typing anything.
 *
 * The incident is opened `noNotify`, i.e. without the ten-minute grace
 * period: that delay exists so an alarm that answers itself never pages, and
 * this one cannot answer itself — the agent asked. The message goes out here
 * instead, at once, which is also what `help` does.
 *
 * A repeat of the SAME request (an agent that hits the same wall twice) counts
 * on the open incident and stays quiet, the way a replayed help call does.
 */
async function handleAccessRequest(run, text, { followup = false } = {}) {
  const runId = run.id
  const beleg = String(text ?? '').trim().slice(0, 300)
  addEvent(runId, 'access_request', { text: String(text ?? '').slice(0, 500), followup })
  const offen = openIncidentsOf(runId).find(v => v.typ === 'sandbox_access')
  const wiederholung = !!offen && offen.beleg === beleg
  await reportIncident(runId, { typ: 'sandbox_access', quelle: 'agent', schwere: 'rot',
    beleg: beleg || null, noNotify: true })
  if (!wiederholung) {
    const kopf = followup ? followUpHeader(run, 'FOLLOW-UP ACCESS REQUEST') : reportHeader(run, 'ACCESS REQUEST')
    await notifyRun(runId, 'access',
      `${kopf}\n\n${text || '(no text)'}\n\n🔒 The sandbox is in the agent's way · ${harnessLabel(run)}`
      + `\n→ Needs you: allow it for this run, allow it for the repo, or tell the agent to do without.`,
      { fileName: `access-${runId.slice(0, 8)}.md`, fileContent: text, dedupe: false })
  }
  // The answer travels back as the agent's own tool output (fl-report prints
  // it), which is the cheapest moment there is to tell it what happens next.
  return { ok: true, message: 'Freilauf: your access request reached the operator. Nothing has been unblocked yet — '
    + 'keep working on what you can do without it. If the policy is widened you will simply get through on your next '
    + 'attempt; if it is not, you will be told in this session. Do not work around the sandbox.' }
}

/** How the note under a report the hub wrote itself begins — and how such a report is recognised. */
const CLOSED_BY_TURN_END = '_(Freilauf closed this run: the agent ended its turn without calling `fl-report done`'

/** Closing words of a later turn, into a report that is only closing words so far. */
function addClosingWords(run, words) {
  const at = String(run.report_md ?? '').lastIndexOf(CLOSED_BY_TURN_END)
  if (at < 0 || !words) return
  const before = run.report_md.slice(0, at).trim()
  if (before.includes(words)) return
  const note = `${CLOSED_BY_TURN_END}. The text above is the agent's own closing messages.)_`
  db.prepare('UPDATE runs SET report_md=? WHERE id=?').run([before, words, note].filter(Boolean).join('\n\n'), run.id)
}

/**
 * The agent ended its turn without reporting — close the run anyway.
 *
 * This exists for one harness shape: cursor works through the task and then
 * stays in its TUI at "→ Add a follow-up". The pane never dies, the process
 * never exits, so `_pane_died` and `_exit` never come. Whoever waits for
 * `fl-report done` there waits forever, and everything the repo has queued
 * behind that run waits with it.
 *
 * Only from status 'running': `waiting_help` means the agent asked a question
 * and is deliberately idle until a human answers — ending its turn is the
 * correct behaviour there, not the end of the work. And a run that reported
 * properly is already 'done' by the time the hook fires (fl-report is a tool
 * call INSIDE the turn, the hook comes after it), so this only ever catches the
 * case it is meant for.
 *
 * The report text comes from the harness's transcript: the agent's own closing
 * words are what a human would have gotten had it called fl-report. Everything
 * else — the notification, events, flows, cost accounting — happens because this goes
 * back through the normal 'done' path instead of writing the row itself.
 *
 * Never from a run in the finish gate either: the check loop is watching it, and
 * the closing words of a later turn — usually the answer to a message the hub
 * typed — would overwrite the agent's report. Where a turn end opened the gate
 * there is no such report, and the later words are ADDED to the earlier ones.
 *
 * Returns true when the run was closed here.
 */
export async function finishByTurnEnd(runId, source) {
  const run = db.prepare('SELECT * FROM runs WHERE id = ?').get(runId)
  if (!run || run.status !== 'running') return false
  if (!getHarness(run.harness)?.turnEndsRun) return false
  const state = run.harness === 'cursor' ? transcriptState(run) : null
  if (run.finish_state) { addClosingWords(run, state?.lastAnswer); return false }
  const note = `${CLOSED_BY_TURN_END} `
    + `— noticed via ${source}. The text above is the agent's own closing message`
    + `${state?.lastAnswer ? '' : ', which the transcript did not yield'}.)_`
  const text = [state?.lastAnswer, note].filter(Boolean).join('\n\n')
  addEvent(runId, 'turn_end_finished', { source, transcript: !!state?.lastAnswer })
  // 'internal': there is no fl-report call to answer here, so the finish gate
  // types its answer into the session instead (server/integrate.mjs).
  await handleReport(runId, { kind: 'done', text, by_turn_end: true }, 'internal')
  return true
}

// ------------------------------------------------------------ follow-up reports
//
// Three of the four coding agents stay in their TUI after `fl-report done`, and
// the run's terminal stays writable for exactly that reason: the operator reads
// the report, sees that something is not finished, and types the rest into the
// same session. The agent does it, commits — and until this existed nothing
// happened next: `handleReport()` refused a finished run, so the commits sat in
// the worktree, no merge, no flow, no message.
//
// A report from a finished run is therefore a FOLLOW-UP REPORT. Deliberately the
// SAME command (`fl-report done --file …`) and not a second one: the agent has
// just used it, it is the one instruction every prompt carries, and a second
// verb would be a second thing to forget. The hub can tell the two apart by
// itself — the run's status says whether this is the first report or another
// one — and the agent does not need to know.
//
// What a follow-up does, in the order it happens:
//   1. the text is appended to `report_md` under its own heading and kept on
//      its own in `followup_md`; `followups` counts them;
//   2. the finish gate runs exactly as for the first report (dirt, commits,
//      conflict), and the integrator merges — `followup_open` is what tells the
//      integrator's end (`finishMerged`, `closeKept`, `blockRun`) that this
//      integration belongs to a follow-up;
//   3. the attached flows fire again (`rearmDispatch`), the merged ones too;
//   4. the configured channels hear "FOLLOW-UP REPORT #n" — never deduplicated,
//      because every follow-up is news, and only while the run's notification
//      checkbox is on.
//
// The status of the run does NOT change: a `done` run stays `done`, a `failed`
// one stays `failed` (its record is the truth about the first attempt; what
// the follow-up delivered is in the merge line and the report).

/**
 * The kinds a finished run still answers to. Hooks are handled apart.
 *
 * `access` is among them because a FOLLOW-UP hits the wall exactly as readily as
 * a first attempt: the operator types "and now push it to the fork" into a
 * finished run's session, and the host for that fork is not on the allowlist.
 * Refusing the request there would leave the agent with a wall and no way to
 * say so.
 */
const FOLLOWUP_KINDS = ['done', 'failed', 'help', 'progress', 'branch', 'pr', 'access', 'reply']

/**
 * Should a turn end on a FINISHED run count as its follow-up report?
 *
 * Only for a coding agent whose turn end is its run end (cursor: the TUI stays
 * standing, nothing else ever says the work is over), and only when there is
 * something to integrate — the worktree's tip has moved past what was merged
 * last. A follow-up that changed nothing (an answer, a list) has to be reported
 * with `fl-report done` by the agent itself; the net exists for the commits
 * that would otherwise never reach the base branch. Pure, so the rule can be
 * stated in a test.
 */
export function wantsTurnEndFollowUp(run, tip, harness) {
  if (!run || !['done', 'failed', 'aborted'].includes(run.status)) return false
  if (run.finish_state || run.followup_open) return false        // already reporting
  if (!harness?.turnEndsRun) return false
  // A run in code review has no merge yet; what it delivered is the reviewed commit.
  const delivered = run.merged_sha ?? run.review_sha
  if (!tip || !delivered) return false                             // nothing to compare against
  return tip !== delivered
}

async function handleFollowUp(run, body, via) {
  const runId = run.id
  const kind = String(body.kind || '')
  if (HOOK_KINDS.includes(kind) && foreignClaudeSession(runId, run.harness, body.session_id)) {
    detectorLog(runId, { art: 'verworfen', grund: 'hook report from a foreign claude session (a process the agent spawned)', kind, session: body.session_id })
    return { ok: true, message: null }
  }
  if (droppedSubagentHook(run, kind, body) || droppedTurnEnd(run, kind, body)) return { ok: true, message: null }
  // The agent of a follow-up in the gate is gone — the escalation, as for a
  // first report. Every other hook on a finished run is what it always was: nothing.
  if (['_exit', '_pane_died'].includes(kind)) {
    clearAgentState(runId)
    if (run.finish_state) { addEvent(runId, kind === '_exit' ? 'exit' : 'pane_died', { exit: body.exit ?? null }); await escalateGone(runId) }
    return { ok: true, message: null }
  }
  // The agent's attention on a FINISHED run: this is where "I typed into the
  // terminal and the run still says done" is answered. `_working` without an
  // open commission IS the commission — the operator gave the agent more work
  // straight through the terminal, past the send route, and the agent is the
  // only one who noticed. With one open, or a follow-up in the gate (the agent
  // committing what the gate asked for), the state is all that changes.
  if (kind === '_working') {
    const source = attentionSource(body, run)
    if (source === 'supervisor') spendNudgeEcho(runId)
    noteBusyBehindWork(run)
    noteAgentState(run, 'working', source)
    // With a commission already open the same call is the SECOND instruction,
    // and it restarts the clock exactly as the send route's does — one
    // function for both, because `startFollowUpCommission()` is the whole
    // statement: clock from now, previous "longer than expected" retracted,
    // notification flag with it. Both exclusions stay: a follow-up in the gate
    // or being merged has reported, and its deadline is the gate's, not this
    // clock's (watchFollowUps() skips exactly that pair).
    if (!run.followup_open && !run.finish_state
        && (run.followup_since
          ? restartCommissionOnWorking(source)
          : commissionOnWorking(source, Date.now() - lastReportMs(run)))) {
      startFollowUpCommission(runId, null, 'session')
    }
    return { ok: true, message: null }
  }
  if (kind === '_waiting') {
    noteAgentState(run, 'waiting', body.source ?? 'hook')
    return { ok: true, message: null }
  }
  if (kind === '_task_end') { noteTaskEnd(run); return { ok: true, message: null } }
  if (kind === '_turn_end' || (kind === '_settled' && onlyWake(backgroundWait(run)))) {
    const pending = kind === '_settled' ? [] : openAtTurnEnd(run, body)
    if (pending.length && run.finish_state && await turnEndDecides(run)) {
      if (!run.followup_since) startFollowUpCommission(runId, null, 'background')
      noteBackgroundWait(run, pending)
      return { ok: true, message: null }
    }
    if (!pending.length) {
      // The commission a hold in the gate opened; the follow-up itself has reported.
      if (run.background_wait && run.finish_state) endFollowUpCommission(runId)
      clearBackgroundWait(runId)
    }
    noteAgentState(run, 'waiting', 'turn_end')
    await followUpByTurnEnd(run, kind === '_settled' ? 'idle notification' : 'stop hook', pending)
    return { ok: true, message: null }
  }
  if (kind === '_settled') return { ok: true, message: null }
  if (kind.startsWith('_')) return { ok: false, error: 'unknown or already finished run' }
  if (!FOLLOWUP_KINDS.includes(kind)) return { ok: false, error: `unknown kind '${kind}'` }
  if (['done', 'failed', 'help'].includes(kind)) clearBackgroundWait(runId)
  if (kind === 'done') noteGateOpener(runId, body)

  let text = typeof body.text === 'string' ? body.text : ''
  if (typeof body.file === 'string') {
    if (body.file.length > MAX_REPORT) return { ok: false, error: 'payload too large' }
    text = text ? `${text}\n\n${body.file}` : body.file
  }
  const detail = typeof body.detail === 'string' ? body.detail : ''
  if (detail.length > MAX_REPORT) return { ok: false, error: 'payload too large' }
  // A reply is not a report about the work, so the follow-up's replay rule —
  // "the same text as the report the run already carries" — is not its rule.
  if (kind === 'reply') return handleReply(run, text)
  // A replayed inbox line (fl-report wrote it because the hub's answer got
  // lost — a slow finish gate, a dropped connection) is the SAME report the
  // run already carried. The run is over, so the replay arrives here as a
  // follow-up — and an identical text must not ring a second time.
  if (isReplayedReport(run, kind, text)) return { ok: true, message: null }
  switch (kind) {
    case 'done':
      return followUpDone(run, text, detail, via)
    case 'failed': {
      // The follow-up did not work out. The run's own status is not touched —
      // it describes the first attempt — but the operator hears it. The
      // commission is over either way: the clock and its "longer than expected"
      // statement go the way they go on a delivered follow-up.
      endFollowUpCommission(runId)
      appendReport(runId, `**Follow-up failed:** ${text}`)
      addEvent(runId, 'followup_failed', { text: text.slice(0, 500) })
      await notifyRun(runId, 'followup_failed', `${followUpHeader(run, 'FOLLOW-UP FAILED')}\n\n${text}\n\n❌ Follow-up failed · ${harnessLabel(run)}`,
        { fileName: `followup-failed-${runId.slice(0, 8)}.md`, fileContent: text, dedupe: false })
      return { ok: true }
    }
    case 'help': {
      db.prepare(`UPDATE runs SET help_text=? WHERE id=?`).run(text, runId)
      addEvent(runId, 'help', { followup: true, text: String(text ?? '').slice(0, 2000) })
      await notifyRun(runId, 'help', `${followUpHeader(run, 'FOLLOW-UP HELP CALL')}\n\n${text}\n\n🆘 Help call · ${harnessLabel(run)}`,
        { fileName: `help-${runId.slice(0, 8)}.md`, fileContent: text, dedupe: false })
      return { ok: true }
    }
    case 'access':
      // Same rule as for a running run, and for the same reason: the status
      // (`done`/`failed`) is the truth about the first attempt and an access
      // request says nothing about it.
      return handleAccessRequest(run, text, { followup: true })
    case 'progress':
      addEvent(runId, 'progress', { text, followup: true })
      db.prepare(`UPDATE runs SET last_activity_at=datetime('now') WHERE id=?`).run(runId)
      // The traffic light falls back while the agent demonstrably works — the
      // same thing a progress report does for a first attempt (above). The
      // notification flag is NOT cleared: like a first run, a follow-up that
      // reported progress does not page about the overrun a second time.
      clearAnomalies(runId, ['anomaly:followup_soft_overrun', 'anomaly:followup_overrun'])
      return { ok: true }
    case 'branch':
      db.prepare('UPDATE runs SET branch_reported=? WHERE id=?').run(String(body.branch || ''), runId)
      addEvent(runId, 'branch', { branch: body.branch })
      return { ok: true }
    case 'pr':
      db.prepare('UPDATE runs SET pr_url=? WHERE id=?').run(String(body.pr || ''), runId)
      addEvent(runId, 'pr', { pr: body.pr })
      return { ok: true }
  }
  return { ok: false, error: `unknown kind '${kind}'` }
}

/** The follow-up text goes UNDER the first report, with a heading that says which one it is. */
function appendReport(runId, text, n = null) {
  const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC'
  const heading = n == null ? `## Follow-up (${stamp})` : `## Follow-up report #${n} (${stamp})`
  const block = `\n\n---\n${heading}\n\n${text || '(no report text)'}`
  db.prepare(`UPDATE runs SET report_md = COALESCE(report_md, '') || ? WHERE id=?`).run(block, runId)
}

/**
 * Has this exact report already been processed? The one real double-send of a
 * report is the inbox replay: `fl-report` writes inbox.jsonl when the hub's
 * HTTP answer is lost (curl timed out after the hub had already processed the
 * report), and the watcher replays it. The run is over by then, so the replay
 * arrives as a follow-up — an identical text must not become a second message.
 *
 * Pure, so the rule can be stated in a test. Compares the report text against
 * what the run already holds: the first report, the latest follow-up, a help
 * question, or a failed report's text.
 */
export function isReplayedReport(run, kind, text) {
  if (!text) return false
  if (kind === 'help') return run?.help_text === text
  if (kind === 'failed') return run?.report_md === `**Failed:** ${text}`
  if (run?.followup_md === text) return true
  if (run?.report_md === text) return true
  // The FIRST report replayed after follow-ups were appended: it is now a
  // prefix of report_md (the follow-ups stand under their own headings).
  return typeof run?.report_md === 'string' && run.report_md.startsWith(text + '\n\n---')
}

/**
 * The follow-up commission is answered or given up: the clock (`followup_since`,
 * set by the send route) stops and the watcher's "longer than expected"
 * statement about it is retracted the same way a raised duration retracts one
 * (run-edit.mjs). While the follow-up is in the gate the run still displays as
 * working — through `followup_open`, which the integrator's ends clear.
 */
function endFollowUpCommission(runId) {
  db.prepare('UPDATE runs SET followup_since=NULL WHERE id=?').run(runId)
  clearAnomalies(runId, ['anomaly:followup_soft_overrun', 'anomaly:followup_overrun',
    ...notifiedFlags('followup_overrun')])
}

/**
 * The commission is given up rather than answered: the session is gone, or the
 * agent's pane is dead. Nothing can report for this run any more — which is
 * exactly the sentence `reconcileClosedSession()` writes down when a RUNNING
 * run's session goes, and there it is followed by `assessLater()`: what the run
 * left behind is named, its commits are pushed to origin, and the detail page
 * offers "Merge now".
 *
 * A follow-up got none of that. Clearing `followup_since` was the whole of it,
 * so work the agent committed after its first report stayed exactly where it
 * was — in a worktree, usually on no branch at all, not on origin — under a run
 * that went on saying whatever its first attempt had earned. Measured on run
 * 9ed29a82: "nothing to merge" over a commit made 39 seconds after the operator
 * typed into the session, invisible on every page, reachable only from a
 * detached HEAD.
 *
 * The assessment is deliberately the SAME one (`assessUnmerged`), asked with
 * `keepWhenEmpty` so a follow-up that added nothing leaves the first attempt's
 * verdict — and its merge — standing. The event that says WHY the commission
 * ended stays with the caller: only the caller knows whether the pane died or
 * the session was closed, and both words already exist.
 */
export function abandonFollowUp(runId, announce = true) {
  const run = db.prepare('SELECT * FROM runs WHERE id=?').get(runId)
  if (!run?.followup_since) return false
  endFollowUpCommission(runId)
  // Floating, like every other integrator call on a path that must not wait for
  // git: `reconcileClosedSession()` is synchronous and has callers that read its
  // answer. A failure here is logged and costs the run nothing it had.
  nameFollowUpLeftovers(runId, announce).catch(err => console.error('[integrate]', err.message))
  return true
}

/** `announce` false where a human clicked the button, like assessLater()'s. */
async function nameFollowUpLeftovers(runId, announce) {
  const m = await import('./integrate.mjs')
  const assessment = await m.assessUnmerged(runId, { keepWhenEmpty: true })
  if (!assessment || !announce) return
  const run = db.prepare('SELECT * FROM runs WHERE id=?').get(runId)
  await notifyRun(runId, 'followup_unmerged',
    `${followUpHeader(run, 'FOLLOW-UP NOT MERGED')}\n\n🟡 The session ended before the follow-up reported.\n${m.assessText(run, assessment)}`)
}

/**
 * A `done` from a finished run. The report is stored first, then the gate runs
 * like it would for a first report — a follow-up whose worktree is dirty is
 * told so in the same words, through the same channel.
 */
async function followUpDone(run, text, detail, via) {
  const runId = run.id
  // A follow-up that is still in the gate: the agent reports again after M1/M2,
  // exactly as a first run does. Its text was already appended; the gate is
  // simply asked again.
  if (run.followup_open && run.finish_state) {
    endFollowUpCommission(runId)   // one that a hold in the gate opened
    if (detail) db.prepare(`UPDATE runs SET followup_detail_md=? WHERE id=?`).run(detail, runId)
    noteReport(runId, { seq: run.followups ?? 0, type: 'followup', detail })
    const gate = await finishGate(runId, '', via)
    if (gate?.hold) return { ok: true, message: gate.message ?? null }
    const fresh = db.prepare('SELECT * FROM runs WHERE id=?').get(runId)
    return completeFollowUp(runId, { mergeLine: gate?.mergeLine ?? null, merged: false, message: true, followups: fresh.followups })
  }
  const n = (run.followups ?? 0) + 1
  noteReport(runId, { seq: n, type: 'followup', short: text, detail })
  // The commission is answered: the clock stops here and its "longer than
  // expected" statement is retracted. While the gate / merge runs the run still
  // displays as working — through `followup_open`, not through the clock.
  endFollowUpCommission(runId)
  appendReport(runId, text, n)
  // `finish_started_at` is reset on purpose: the first gate's clock is long over,
  // and the deadline counts from THIS report. `followup_open` is what the
  // integrator's end reads to announce the merge as a follow-up's.
  db.prepare(`UPDATE runs SET followups=?, followup_md=?, followup_detail_md=?,
              followup_open=1, finish_started_at=NULL WHERE id=?`)
    .run(n, text || null, detail || null, runId)
  addEvent(runId, 'followup_reported', { n })
  const gate = await finishGate(runId, '', via)
  if (gate?.hold) return { ok: true, message: gate.message ?? null }
  return completeFollowUp(runId, { mergeLine: gate?.mergeLine ?? null, merged: false, message: true, followups: n })
}

/**
 * cursor's net, for a follow-up: the turn ended on a finished run, and the
 * worktree holds commits nobody merged. The transcript's last answer is the
 * report, like finishByTurnEnd() does it for a first run.
 *
 * `pending`: background work the agent still waits for. The commits then stay
 * where they are, under an open commission, so its overrun alarm covers a turn
 * end that never comes.
 */
export async function followUpByTurnEnd(run, source, pending = []) {
  const harness = getHarness(run.harness)
  if (!harness?.turnEndsRun) return false
  let tip = null
  try { tip = await (await import('./integrate.mjs')).tipOfRun(run) } catch { tip = null }
  if (!wantsTurnEndFollowUp(run, tip, harness)) return false
  if (pending.length) {
    if (!run.followup_since) startFollowUpCommission(run.id, null, 'background')
    noteBackgroundWait(run, pending)
    return false
  }
  const state = run.harness === 'cursor' ? transcriptState(run) : null
  const note = `_(Freilauf took this as a follow-up report: the agent ended its turn with new commits and without calling \`fl-report done\` — noticed via ${source}.)_`
  const text = [state?.lastAnswer, note].filter(Boolean).join('\n\n')
  addEvent(run.id, 'turn_end_finished', { source, transcript: !!state?.lastAnswer, followup: true })
  noteGateOpener(run.id, { by_turn_end: true })
  await followUpDone(run, text, 'internal')
  return true
}

/**
 * The follow-up has left the gate — merged, nothing to merge, kept on its
 * branch, or blocked. Called from here (no gate, or nothing to merge) and from
 * the integrator's three ends (server/integrate.mjs). One function, so the
 * three things that make a follow-up visible cannot come apart: the event, the
 * flows firing again, the message to the operator.
 *
 * `notify: false` is for a BLOCKED follow-up: the block itself is announced by
 * the integrator (T_BLOCKED_*), and a second message about the same run at the
 * same moment would be one too many.
 */
export async function completeFollowUp(runId, { mergeLine = null, merged = false, notify = true, message = false, followups = null } = {}) {
  const run = db.prepare('SELECT * FROM runs WHERE id=?').get(runId)
  if (!run) return { ok: false, error: 'unknown run' }
  const n = followups ?? run.followups
  // How long the follow-up took: since the previous report of this run.
  const prev = db.prepare(`SELECT ts FROM events WHERE run_id=? AND kind IN ('done','followup_done','followup_failed')
    ORDER BY id DESC LIMIT 1`).get(runId)?.ts
  const prevMs = prev ? Date.parse(prev.replace(' ', 'T') + 'Z') : NaN
  const minutes = Number.isFinite(prevMs) ? Math.round((Date.now() - prevMs) / 60000) : null
  // Merged by hand while it was held: nothing waits any more.
  if (run.background_wait) endFollowUpCommission(runId)
  db.prepare('UPDATE runs SET followup_open=0, background_wait=NULL WHERE id=?').run(runId)
  addEvent(runId, 'followup_done', { n, merged, merge: mergeLine })
  if (notify) {
    await notifyRun(runId, 'followup', followUpText(run, run.followup_md, mergeLine, { n, minutes }),
      { fileName: `followup-${n}-${runId.slice(0, 8)}.md`, fileContent: run.followup_detail_md ?? run.followup_md ?? '', dedupe: false })
  }
  // The run "ended again": whatever hangs on its end runs once more.
  try {
    const m = await import('./flows/db.mjs')
    m.rearmDispatch(runId, { merged })
  } catch (err) { console.error('[flows]', err.message) }
  import('./flows/triggers.mjs').then(m => m.flowsTick()).catch(e => console.error('[flows]', e.message))
  if (!message) return { ok: true }
  return { ok: true, message: `Freilauf: follow-up report #${n} received${mergeLine ? ` — ${mergeLine}` : ''}. It reaches the operator like the first one. Nothing more to do; stay in this session.` }
}

/**
 * The finish gate, reached by a dynamic import so the cycle stays open in one
 * direction only: server/integrate.mjs imports this module for notifyRun() and
 * doneText(). Same pattern the watcher uses for the scheduler.
 */
async function finishGate(runId, text, via) {
  try {
    const m = await import('./integrate.mjs')
    return await m.finishGate(runId, text, via)
  } catch (err) {
    console.error('[integrate]', err.message)
    return null   // fail-soft: a broken gate must never swallow a report
  }
}

/** The agent of a run in the finish gate is gone — that is an escalation, not a failure. */
async function escalateGone(runId) {
  try {
    const m = await import('./integrate.mjs')
    await m.escalate(runId, 'agent_gone')
  } catch (err) { console.error('[integrate]', err.message) }
}

/**
 * What a run that did not end with 'done' left behind, as a paragraph for the
 * notification message. Empty where the repo does not want the hub to integrate.
 */
export async function assessAfterEnd(runId) {
  try {
    const m = await import('./integrate.mjs')
    const assessment = await m.assessUnmerged(runId)
    if (!assessment) return ''
    const run = db.prepare('SELECT * FROM runs WHERE id = ?').get(runId)
    const text = m.assessText(run, assessment)
    return text ? `\n\n${text}` : ''
  } catch (err) {
    console.error('[integrate]', err.message)
    return ''
  }
}

export function addEventOnce(runId, kind, payload = null) {
  const have = db.prepare('SELECT 1 FROM events WHERE run_id = ? AND kind = ? LIMIT 1').get(runId, kind)
  if (!have) addEvent(runId, kind, payload)
}

/**
 * Anomalies "resolve themselves" through progress. The events remain as
 * history but are renamed to 'cleared:*' — the traffic light falls back
 * (pages.mjs searches for 'anomaly:%') and addEventOnce fires again on
 * recurrence. The 'notified:*' flags stay on purpose: the same type must
 * not produce a second message either (planning 4.5).
 *
 * Exported because one other decision belongs to the same rule: when the
 * operator RAISES a running run's expected duration (run-edit.mjs), the
 * "longer than expected" statement the old value produced is retracted the
 * same way — and its notification flag with it, so a genuine overrun of the NEW
 * duration can page once again.
 */
export function clearAnomalies(runId, kinds) {
  const stmt = db.prepare(`UPDATE events SET kind = 'cleared:' || kind WHERE run_id = ? AND kind = ?`)
  for (const kind of kinds) stmt.run(runId, kind)
}

/** "claude/sonnet" — the harness and model as one label for the status line. */
function harnessLabel(run) {
  return `${run.harness}${run.model ? '/' + run.model : ''}`
}

/**
 * The header a report message begins with: which repo, and whether an agent or
 * a single run is reporting. A single run is named by its title, an agent run
 * by "AGENT <name>" — so the message is attributable without a click.
 */
export function reportHeader(run, word = 'REPORT') {
  const p = db.prepare('SELECT name FROM repos WHERE id=?').get(run.repo_id)?.name ?? '?'
  const a = run.agent_id ? db.prepare('SELECT name FROM agents WHERE id=?').get(run.agent_id)?.name : null
  const name = a ? `AGENT ${a}` : (run.title ?? 'run')
  return `${p} / ${name} ${word}:`
}

/**
 * The header of everything a finished run says: the same shape as the first
 * report's, with the word that tells the reader that this is NOT
 * the run's first message — "FOLLOW-UP REPORT #2" instead of "REPORT". Whoever
 * reads it knows without opening the hub that the run was already over and that
 * somebody asked for more.
 */
export function followUpHeader(run, word = 'FOLLOW-UP REPORT', n = null) {
  return reportHeader(run, n ? `${word} #${n}` : word)
}

/**
 * The "follow-up done" message — the counterpart of doneText() for a report
 * after the run's end. `minutes` is the time since the previous report, which
 * is what a follow-up's duration means; the run's own start is long ago.
 */
export function followUpText(run, report, mergeLine = null, { n = 1, minutes = null } = {}) {
  const branch = run.branch_reported || run.branch_expected
  const zeile2 = [minutes != null ? `Follow-up time: ${minutes} min` : null, branch ? `Branch: ${branch}` : null,
    run.pr_url ? `PR: ${run.pr_url}` : null, mergeLine].filter(Boolean).join(' · ')
  const status = `✅ Follow-up #${n} done · ${harnessLabel(run)}${zeile2 ? ' · ' + zeile2 : ''}`
  return `${followUpHeader(run, 'FOLLOW-UP REPORT', n)}\n\n${report || '(no report text)'}\n\n${status}`
}


/**
 * The "done" message. `mergeLine` is what the integration has to say about this
 * run — `Merged into main: abc1234`, or `Nothing to merge (no commits)`. The
 * report itself sits right under the header; the status line with duration,
 * branch, merge result and incidents follows it.
 */
export function doneText(run, report, mergeLine = null) {
  const dur = run.started_at
    ? `Duration: ${Math.round((Date.now() - Date.parse(run.started_at.replace(' ', 'T') + 'Z')) / 60000)} min`
    : ''
  const vorfaelle = db.prepare(`SELECT typ, anzahl FROM incidents WHERE run_id = ? ORDER BY id`).all(run.id)
  const vf = vorfaelle.length ? ' · Incidents: ' + vorfaelle.map(v => `${TYPE_TEXT[v.typ] ?? v.typ} ${v.anzahl}×`).join(', ') : ''
  const branch = run.branch_reported || run.branch_expected
  const zeile2 = [dur, branch ? `Branch: ${branch}` : null, run.pr_url ? `PR: ${run.pr_url}` : null,
    mergeLine].filter(Boolean).join(' · ')
  const status = `✅ Done · ${harnessLabel(run)}${zeile2 ? ' · ' + zeile2 : ''}${vf}`
  // Full report; over 4096 chars the channel truncates the text and sends the
  // whole thing as a file beside it (see the telegram notifier's send()).
  return `${reportHeader(run)}\n\n${report || '(no report text)'}\n\n${status}`
}

/**
 * The per-run "already said this once" flag.
 *
 * It used to be called `telegram_sent:<type>`, and after the notification
 * rebuild that name would be a lie in the data: the flag is set when the
 * message went to WHATEVER channels are configured — a webhook, an e-mail, or
 * nothing at all. So it is `notified:<type>` now, and the old name is still
 * READ (`notifiedFlags()`), because a run that was told about its overrun
 * yesterday must not be told again today just because the hub was deployed in
 * between.
 *
 * `runs.telegram_on`, the column behind the checkbox, deliberately keeps ITS
 * name: renaming a column is a table rebuild, and this project's own rule about
 * `openrouter_min_eur` says that is a migration for nothing. An event kind is
 * different — it is queried by name, rendered into a run's history, and asserted
 * on in the tests.
 */
export const notifiedFlag = (type) => `notified:${type}`

/** Both names of one flag: what is written today, and what older rows carry. */
export function notifiedFlags(type) {
  return [notifiedFlag(type), `telegram_sent:${type}`]
}

/**
 * One message about a run, with dedupe per (run, type) — planning 4.5: only one
 * message per anomaly type, whichever channels carry it.
 */
export async function notifyRun(runId, type, text, lang = null) {
  // A conflict run is the integrator's tool, not work the operator asked for.
  // He hears about it through the run it works FOR — T-RESOLVING at the start,
  // the done line naming it after the merge, T-BLOCKED-CONFLICT when it did not
  // get there. No flag event either: there is nothing to deduplicate.
  if (db.prepare('SELECT resolves_run_id FROM runs WHERE id=?').get(runId)?.resolves_run_id) return false
  const [flag, legacy] = notifiedFlags(type)
  const have = db.prepare('SELECT 1 FROM events WHERE run_id = ? AND kind IN (?,?) LIMIT 1').get(runId, flag, legacy)
  // Help calls are never duplicates: every question needs an answer.
  if (have && lang?.dedupe !== false) return false
  // Which way this message goes (server/triage.mjs): on as always, or to the
  // deputy, who decides about an end of work and writes the short version — or
  // nowhere at all in the "urgent only" mode. What waits for a human is never
  // routed away. The flag is written either way: the hub HAS dealt with it.
  const route = routeMessage(runId, type, text)
  if (!route.send) {
    addEvent(runId, flag, { delivered: false, routed: route.route })
    addEvent(runId, 'notify_routed', { type, route: route.route })
    return false
  }
  // The run's own switch (the checkbox under its terminal). Off means: this
  // message is not sent, and it is written down that it was not — the flag is
  // deliberately NOT set, so switching the box back on lets the same type
  // through again. Everything else about the report happened already.
  if (!notifyOnFor(runId)) {
    addEvent(runId, 'notify_muted', { type })
    return false
  }
  const voll = `${text}\n\nRun: ${runId}\n🔗 ${detailUrl(runId)}`
  // One call, whether or not there is a file: the facade normalizes both, and a
  // channel decides for itself whether a long report travels as an attachment.
  const r = await notifyChannels({
    kind: 'run',
    runId,
    text: voll,
    url: detailUrl(runId),
    attachment: lang?.fileContent ? { fileName: lang.fileName, content: lang.fileContent } : null,
  })
  const ok = r.sent
  // The flag is written whether or not a channel took it — including when there
  // is no channel at all. It records that the hub HAS said this about this run,
  // and a hub with notifications switched off must not queue up a backlog that
  // fires the day one is configured.
  addEvent(runId, flag, { delivered: ok })
  addEvent(runId, 'notified', { type })
  return ok
}

/**
 * Is every commit of this branch already on the remote? Pure, so the rule can
 * be stated in a test — the two callers in the watcher spend it as "there is
 * nothing here that lives only on this machine".
 *
 * `%(upstream:track)` answers `[ahead n]`, `[behind n]`, `[ahead n, behind m]`,
 * `[gone]`, or NOTHING when branch and upstream are identical. Two traps in
 * that list, and this hub has now been caught by both:
 *
 *   - empty is also what a branch with NO upstream reports, so empty alone
 *     never means "pushed" — hence the upstream is asked for as well;
 *   - **behind-only means nothing is outstanding.** Reading any divergence as
 *     "unpushed" is what turned the hub's own merge into a false alarm: the
 *     integrator merges the run's branch into the base branch and pushes THAT,
 *     which leaves the branch exactly one commit BEHIND its upstream with not a
 *     single commit of its own missing from the remote. Measured on run
 *     d4ee07d2 — `merged` at 16:47:56, `anomaly:unpushed {"track":"[behind 1]"}`
 *     at 16:47:58, and a notification to the operator's phone at 16:47:59,
 *     about work that was on `origin/main` by then. `cleanupWorktrees()` had
 *     the right rule in its own comment ("no [ahead]") and asked this function,
 *     which answered something stricter.
 *
 * `[gone]` is deliberately NOT synced: the upstream ref has been deleted, so
 * the remote demonstrably no longer holds what it once did.
 */
export function branchOnRemote(upstream, track) {
  if (!upstream) return false
  const t = String(track ?? '')
  if (t.includes('gone')) return false
  return !/\bahead\b/.test(t)
}

/**
 * git helper check for the watcher: upstream AND tracking state.
 * Returns { upstream, track, synced } — see branchOnRemote() for what `synced`
 * means and for the two ways of getting it wrong.
 */
export async function branchSyncState(repoPath, branch) {
  const r = await sh('git', ['-C', repoPath, 'for-each-ref',
    '--format=%(upstream)%09%(upstream:track)', `refs/heads/${branch}`])
  if (!r.ok) return { upstream: '', track: '', synced: false }
  const [upstream = '', track = ''] = r.stdout.trim().split('\t')
  return { upstream, track, synced: branchOnRemote(upstream, track) }
}
