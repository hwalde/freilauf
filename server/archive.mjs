// Freilauf — putting finished runs into the archive.
//
// Three callers, one rule and one write: the button in a row, the overview's
// multi-select (both server/web.mjs) and the watcher's pass over old runs
// (autoArchive() below). What may be archived at all is `archivable()`; what may
// go WITHOUT somebody asking for it is the stricter `autoArchiveDue()`. Both are
// pure and live in run-state.mjs.
import db, { getRepo, addEvent, announceRun, allSettings } from './db.mjs'
import { parseDbUtc } from './util.mjs'
import { t } from './i18n.mjs'
import { archivable, followUpActive, inOpenReview, autoArchiveDue, autoArchiveDays, FINISHED } from './run-state.mjs'

/**
 * Move ONE run into the archive — the record (report, log, incidents) stays
 * intact and reachable, it only leaves the overview. ONLY finished runs: a
 * running one is still being watched, and a deferred/scheduled one would simply
 * start later anyway — the archive must not hide a run that still has work to do.
 * `archivable()` (run-state.mjs) is that rule, and it also covers the finished
 * run that is working AGAIN because a follow-up commission is open: archiving
 * closes the session, and there somebody is in it.
 *
 * It only writes the RECORD and returns the session that should go with it —
 * closing that session is the caller's step, so a bulk archive can end forty
 * sessions in one call instead of one at a time.
 */
export function archiveRecord(run) {
  if (!archivable(run)) {
    // Two refusals, because they are two different facts about the run: one is
    // not finished at all, the other is finished and back at work. A message
    // saying "only finished runs" about a run whose record says `done` would
    // send the reader looking for the wrong thing.
    const key = followUpActive(run) ? 'api.archive_followup_open'
      : inOpenReview(run) ? 'api.archive_review_open' : 'api.archive_only_finished'
    return { error: t(key), session: null }
  }
  db.prepare(`UPDATE runs SET archived_at=COALESCE(archived_at, datetime('now')) WHERE id=?`).run(run.id)
  announceRun(run.id, 'archived')
  return { error: null, session: run.tmux_session || null }
}

/**
 * Take a run back out. The event is not decoration: autoArchive() counts from
 * it, or the next pass — thirty seconds later — would put the run straight back.
 */
export function unarchiveRecord(run) {
  db.prepare(`UPDATE runs SET archived_at=NULL WHERE id=?`).run(run.id)
  addEvent(run.id, 'unarchived')
}

/**
 * The last thing that happened to a finished run, in ms, or NaN when the record
 * holds no readable time. `ended_at` is the FIRST attempt's end: a run that got a
 * follow-up, a merge decision or its way out of the archive yesterday is not old.
 * So every event counts except the hub tidying up after the run — a new kind of
 * event then keeps a run standing longer, never shorter. The case file counts too:
 * an answer, an unparking or a resolved escalation is written only there, and the
 * supervisor's next round still has to read it.
 */
function lastTouchedMs(run) {
  const ev = db.prepare(`SELECT MAX(ts) ts FROM events WHERE run_id=?
    AND kind NOT IN ('tmux_closed','worktree_removed','auto_archived')`).get(run.id)?.ts
  const entry = db.prepare('SELECT MAX(ts) ts FROM case_entries WHERE run_id=?').get(run.id)?.ts
  const times = [run.ended_at, run.last_activity_at, run.started_at, ev, entry]
    .map(x => x ? parseDbUtc(x) : NaN).filter(Number.isFinite)
  return times.length ? Math.max(...times) : NaN
}

/**
 * Does something outside the run's own row still wait on this run? A supervisor's
 * unanswered question, a case it parked for the operator, an escalation nobody has
 * resolved, a merge incident — and a `done` run without any merge state in a
 * repository the hub merges, which supervision reads as "done, but not merged".
 *
 * Deliberately NOT here: any other open incident. A failed run nearly always
 * carries one (an expired login, an empty balance), so it would keep exactly the
 * old failures standing this pass exists for. The incident stays open, and the
 * sidebar goes on counting it as open in the archive.
 */
function stillWaited(run) {
  if (run.status === 'done' && !run.merge_status && getRepo(run.repo_id)?.merge_mode === 'hub') return true
  return !!db.prepare(`SELECT 1 WHERE
    EXISTS (SELECT 1 FROM case_entries q WHERE q.run_id=$id AND q.kind='question'
      AND NOT EXISTS (SELECT 1 FROM case_entries a WHERE a.run_id=$id AND a.kind='answer' AND a.id > q.id))
    OR EXISTS (SELECT 1 FROM case_state WHERE run_id=$id AND parked_at IS NOT NULL AND closed_at IS NULL)
    OR EXISTS (SELECT 1 FROM escalations WHERE run_id=$id AND resolved_at IS NULL)
    OR EXISTS (SELECT 1 FROM incidents WHERE run_id=$id AND typ='merge_blocked' AND geloest_am IS NULL)`).get({ $id: run.id })
}

/**
 * Archive what has been finished for `auto_archive_days`. Nothing is deleted and
 * no session is closed: a run whose session still stands is left to the ordinary
 * retention first (autoArchiveDue), so this can never cut a longer keep time short.
 * Synchronous from read to write, so nothing can reopen a run in between.
 */
export function autoArchive(nowMs = Date.now()) {
  const days = autoArchiveDays(allSettings())
  if (!days) return 0
  const rows = db.prepare(`SELECT * FROM runs WHERE archived_at IS NULL
    AND status IN (${FINISHED.map(() => '?').join(',')})`).all(...FINISHED)
  let n = 0
  for (const run of rows) {
    if (!autoArchiveDue(run, days, lastTouchedMs(run), nowMs) || stillWaited(run)) continue
    if (archiveRecord(run).error) continue
    addEvent(run.id, 'auto_archived', { days })
    n++
  }
  if (n) console.log(`[archive] ${n} run(s) finished more than ${days} day(s) ago archived`)
  return n
}
