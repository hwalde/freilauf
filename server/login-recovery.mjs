// Freilauf — a coding agent's login came back: take the runs that stopped at the
// dead one off the operator's hands.
//
// An expired login stops an agent mid-turn and leaves its session standing at a
// prompt. The run stays `running`, so its agent counts as busy and every later
// slot of its schedule is skipped — also after the operator has logged in again,
// because nothing types into that session. This pass is the missing half: once
// the login is provably newer than the failure, the run is either resumed or
// ended in favour of its agent's next slot (`recoveryAction()`).
//
// No model and no network is asked. The proof is the CLI's own login store
// (`loginState()` in the harness plugin): written after the agent stopped, and
// not expired. A CLI rewrites it on `/login` and on every token refresh. It may
// also rewrite it for something else (claude keeps MCP tokens there); the expiry
// catches most of that, `LOGIN_RESUME_MAX` the rest.
import db, { addEvent, getRepo, getSetting } from './db.mjs'
import { sh, parseDbUtc, lastMissedSlot, shortId } from './util.mjs'
import { getHarness } from './harnesses/index.mjs'
import { terminalText } from './detect.mjs'
import { resolveIncident } from './incidents.mjs'
import { notify, notifyOnFor } from './notify.mjs'
import { repoInactive } from './scheduler.mjs'
import { paneTarget, endRun, closeSessionForResume } from './sessions.mjs'
import { dirtyFiles } from './integrate.mjs'
import { runGit } from './sandbox/exec.mjs'

/**
 * How long both the agent and the login store must have been quiet. An agent may
 * still be retrying, and an operator who logged in inside this very session gets
 * this long to carry on there: the activity then takes the run out of this pass.
 */
export const LOGIN_QUIET_MS = 5 * 60_000
/** A run whose agent has a slot within this time is ended: that slot does the work, at the time its schedule planned. */
export const NEXT_SLOT_MS = 24 * 60 * 60_000
/** A login that keeps failing right after a resume is not the old failure any more. */
export const LOGIN_RESUME_MAX = 3

export const LOGIN_RESUME_PROMPT = `Your session stopped because the coding agent's login had expired. The operator has logged in again, and Freilauf has resumed your conversation in a new tmux session; the worktree is exactly as you left it.

{context}

Continue the task from where you were. Check \`git status\` and \`git log\` first so you do not redo work that is already committed. Time has passed since you stopped, so check again whatever may have changed meanwhile. Everything the platform rules said still applies: commit your work, write the two report files and run \`fl-report done\` exactly as instructed.`

/**
 * Is the login provably back? Pure. `login` is a plugin's `loginState()`:
 * `{ present, writtenAtMs, expiresAtMs }` or null (could not be read). Only a
 * store written AFTER the agent stopped and not expired says yes.
 */
export function loginIsBack(login, stoppedMs, nowMs = Date.now()) {
  if (!login?.present || !Number.isFinite(login.writtenAtMs) || !Number.isFinite(stoppedMs)) return false
  if (login.expiresAtMs != null && !(login.expiresAtMs > nowMs)) return false
  return login.writtenAtMs > stoppedMs
}

/**
 * What to do with a run whose login is back. Pure.
 *   'end'    its agent runs again within a day and there is no work to lose.
 *            Resuming would run several agents at once that their schedules keep
 *            apart, with a task from another day.
 *   'resume' everything else: a single run, a weekly agent, a run with work.
 *   null     resumed often enough: leave it to the operator.
 */
export function recoveryAction({ nextSlotSoon, hasWork, resumes }) {
  if (nextSlotSoon && !hasWork) return 'end'
  return resumes >= LOGIN_RESUME_MAX ? null : 'resume'
}

/** Does the visible end of the session show this CLI's own login failure? */
export function showsLoginFailure(harness, screen) {
  const patterns = (getHarness(harness)?.logPatterns ?? []).filter(p => p.typ === 'auth_error')
  const tail = terminalText(screen).split('\n').filter(z => z.trim()).slice(-25)
  return tail.some(line => patterns.some(p => p.re.test(line)))
}

/** Uncommitted files, or commits the hub has not merged. Unknown counts as work. */
async function hasWork(run) {
  if (!run.worktree) return true   // it worked in a directory this pass cannot judge
  const dirt = await dirtyFiles(run, getRepo(run.repo_id))
  if (dirt.unknown || dirt.files.length) return true
  const since = run.merged_sha ?? run.base_sha
  if (!since) return true
  const r = await runGit(run, ['rev-list', '--count', `${since}..HEAD`])
  return !r.ok || r.stdout.trim() !== '0'
}

/** Will a due slot of this repo start at all? */
function scheduleRuns(repoId) {
  return getSetting('pipeline_on') === '1' && !repoInactive(repoId)
}

/** One pass. Returns `{ resumed: [], ended: [] }` with the run ids. */
export async function recoverLogins(nowMs = Date.now()) {
  const out = { resumed: [], ended: [] }
  // `running` only: a run waiting for help has asked a question, and that is the
  // operator's. A sandboxed run logs in with its own token, not with this store.
  const rows = db.prepare(`SELECT r.*, min(i.erst_gesehen) AS auth_seen FROM runs r
    JOIN incidents i ON i.run_id = r.id AND i.typ = 'auth_error' AND i.geloest_am IS NULL
    WHERE r.status = 'running' AND r.finish_state IS NULL AND COALESCE(r.resume_pending, 0) = 0
      AND r.tmux_session IS NOT NULL AND r.tmux_closed_at IS NULL AND COALESCE(r.sandbox, 0) != 1
    GROUP BY r.id`).all()
  const names = { resumed: [], ended: [] }
  for (const run of rows) {
    try {
      const stoppedMs = Math.max(parseDbUtc(run.last_activity_at) || 0, parseDbUtc(run.auth_seen) || 0)
      if (!stoppedMs || nowMs - stoppedMs < LOGIN_QUIET_MS) continue
      const login = getHarness(run.harness)?.loginState?.() ?? null
      if (!loginIsBack(login, stoppedMs, nowMs) || nowMs - login.writtenAtMs < LOGIN_QUIET_MS) continue
      const pane = await sh('tmux', ['capture-pane', '-p', '-t', paneTarget(run.tmux_session)])
      if (!pane.ok || !showsLoginFailure(run.harness, pane.stdout)) continue

      const agent = run.agent_id ? db.prepare('SELECT * FROM agents WHERE id=? AND active=1').get(run.agent_id) : null
      const nextSlotSoon = !!agent && !agent.supervisor && scheduleRuns(run.repo_id)
        && !!lastMissedSlot(agent, nowMs, nowMs + NEXT_SLOT_MS)
      const resumes = db.prepare(`SELECT count(*) c FROM events WHERE run_id=? AND kind='login_resume'`).get(run.id).c
      const action = recoveryAction({ nextSlotSoon, hasWork: nextSlotSoon ? await hasWork(run) : true, resumes })
      if (!action) continue

      const settle = () => {
        for (const i of db.prepare(`SELECT id FROM incidents WHERE run_id=? AND typ='auth_error' AND geloest_am IS NULL`).all(run.id)) {
          resolveIncident(i.id, 'login_restored')
        }
      }
      if (action === 'end') {
        await endRun(run.id, { by: 'hub', reason: 'login_restored' })
        settle()
        out.ended.push(run.id)
      } else {
        const { resumeRun } = await import('./runner.mjs')
        addEvent(run.id, 'login_resume', { attempt: resumes + 1 })
        await closeSessionForResume(run)
        const r = await resumeRun(run.id, { reason: 'login_restored', text: LOGIN_RESUME_PROMPT })
        if (!r.ok && !r.retry) {
          // Its session is gone and no new one comes: without an end the run
          // would block its agent again, now with nothing to look at.
          addEvent(run.id, 'resume_refused', { error: r.error })
          await endRun(run.id, { by: 'hub', reason: 'login_restored' })
          settle()
          out.ended.push(run.id)
        } else {
          settle()
          out.resumed.push(run.id)
        }
      }
      const list = out.ended.at(-1) === run.id ? names.ended : names.resumed
      if (notifyOnFor(run.id)) list.push(run.title || agent?.name || shortId(run.id))
    } catch (e) { console.error(`[login] ${run.id}:`, e.message) }
  }
  if (names.resumed.length || names.ended.length) {
    const lines = ['🔑 The login is back — Freilauf cleared the runs that had stopped at the expired one:']
    if (names.resumed.length) lines.push(`Resumed: ${names.resumed.join(', ')}`)
    if (names.ended.length) lines.push(`Ended (for a scheduled agent its next slot takes over): ${names.ended.join(', ')}`)
    await notify({ kind: 'system', text: lines.join('\n') })
  }
  return out
}
