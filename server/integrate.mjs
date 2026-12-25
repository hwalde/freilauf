// Freilauf — integration: a run is done when its work is on the base branch.
//
// Before this module a run ended when the agent called `fl-report done`. What it
// had committed then sat in its worktree and its branch, and whether it ever
// reached `main` depended on whether the agent did it itself — which is how a
// repository's reflog came to hold two resets on main, a cherry-pick duplicate
// and a finished branch lying unmerged for days.
//
// The ground rule now, and it holds everywhere: NO AGENT MERGES OR PUSHES TO THE
// BASE BRANCH. Agents make branches mergeable; the hub integrates. It does that
// in a worktree of its own (~/agents/integrate/<repo>) and pushes to origin —
// never in the operator's checkout, where git refuses to push into the branch
// that is checked out there anyway.
//
// Three things happen here, in this order:
//
//   the finish gate   the `done` report is checked instead of believed: is the
//                     worktree clean, does the branch still merge? If not, the
//                     agent — which is still alive at that moment, and the only
//                     one that knows what it changed — is told what is missing
//                     and reports again. `runs.finish_state` carries that as a
//                     SUB-state of 'running': runs.status has a CHECK, and a new
//                     value there would be a table rebuild.
//   the integrator    one serial queue per repo. Hub, scheduler and watcher share
//                     one process, so a queue is a promise chain — the same
//                     argument events.mjs is built on.
//   the escalation    when the agent does not deliver: a fresh conflict run, and
//                     as the last step a human, with an incident and a notification.
//
// All of it is off unless the repo says `merge_mode='hub'`.
import { existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { join, resolve as resolvePath } from 'node:path'
import { homedir } from 'node:os'
import db, { getRepo, getRun, addEvent, getSetting } from './db.mjs'
import { RUNS_DIR, shortId, sh, sendHubMessage, parseDbUtc } from './util.mjs'
import { harnessOwnedPaths, applyExtras } from './runner.mjs'
import { notifyRun, doneText, completeFollowUp } from './reports.mjs'
import { reportIncident, openIncidentsOf, dismissIncident } from './incidents.mjs'
import { getHarness } from './harnesses/index.mjs'
import { fallbackTitle, TITLE_MAX } from './title.mjs'
// The seam of SANDBOX.md. Every git command this module runs
// against a RUN's working copy goes through it, because on a sandboxed run that
// directory is a clone whose `.git/config` and `.git/hooks` belong to the agent
// — and `core.fsmonitor`, `core.sshCommand` and `diff.external` are commands
// git executes. What stays on the host, deliberately, is every `git -C
// repo.path` and every command in the integration worktree: those are the hub's
// own repository and the hub's own worktree, and no agent ever writes in them.
import { runGit, specOf } from './sandbox/exec.mjs'
import { collectRunTip, isClone } from './sandbox/clone.mjs'
import { t } from './i18n.mjs'
import { env } from './env.mjs'

export const INTEGRATE_DIR = env('INTEGRATE_DIR') ?? join(homedir(), 'agents', 'integrate')

/** The states the check loop owns. 'merging' belongs to the integrator alone. */
export const LOOP_STATES = ['checking', 'awaiting_commit', 'awaiting_merge', 'check_failed']

/** At most two git checks at a time — a repo with ten runs finishing must not fork twenty. */
const CHECK_PARALLEL = Number(env('FINISH_PARALLEL') ?? 2) || 2

// ---------------------------------------------------------------- the texts
//
// Constants with {placeholders}, like PLATFORM_RULES in runner.mjs: these go to
// an AGENT or into a notification, not to the UI — they are never translated.

export const M1 = `Freilauf: report received — but the run is NOT finished yet.
Your worktree has uncommitted changes:
{files}
A run is only done when its work is committed. Either commit them (\`git add … && git commit\`) or discard them if they are not part of the work (\`git checkout -- <file>\`, \`git clean -f <file>\`). Do not move files outside the worktree to get around this.
Then run \`fl-report done --file {report_file}\` again. Freilauf re-checks every few seconds and closes the run as soon as the worktree is clean; after {timeout} minutes it escalates to the operator.`

export const M2 = `Freilauf: report received — but the run is NOT finished yet.
Your branch cannot be merged into {base}: origin/{base} has moved, and the merge conflicts in
{files}
Resolve it now, while you still know what you changed and why:
  git fetch origin && git merge origin/{base}
Resolve every conflict so that BOTH intentions survive — yours and what already landed on {base} (listed below). Then run the tests, commit the merge, push if your branch has an upstream, and run \`fl-report done --file {report_file}\` again.
Do NOT merge into or push to {base} yourself: Freilauf merges your branch once it is clean.
Landed on {base} since you started:
{landed_runs}`

export const M3 = `Freilauf: report received. Worktree clean, branch mergeable — Freilauf is merging it into {base} now. Nothing more to do; stay in this session.`

export const M4 = `Freilauf: your branch merges cleanly into {base}, but the merge check failed on the merged result:
  $ {merge_check}
{output_tail}
Fix the cause on your branch (fetch and merge origin/{base} first if you have not), commit, and run \`fl-report done --file {report_file}\` again.`

export const M5A = `Freilauf: {base} has moved — run "{title}" was merged ({sha7}). It changed files you are working on too:
{overlap_files}
Bring the change in now, before you build further on the old state:
  git fetch origin && git merge origin/{base}
Resolve conflicts so that both intentions survive, then continue with your task.`

export const M5B = `Freilauf: FYI — {base} has moved: run "{title}" was merged ({sha7}), {n} file(s) changed, none of them touched by you so far. No action needed now. As usual, merge origin/{base} into your branch before you report done.`

export const P_CONFLICT = `Your task: make the branch \`{branch}\` mergeable into \`{base}\` again.

A previous run — "{orig_title}" (Freilauf run {orig_id}) — did the work on this branch and has ended. The branch cannot be merged into origin/{base}: {reason}. Files involved:
{files}

Do this:
1. \`git fetch origin && git merge origin/{base}\`
2. Resolve every conflict so that BOTH intentions survive: what the previous run wanted (its report is below) and what already landed on {base} (listed below). Do not drop either side just to make the conflict disappear. If the two really cannot coexist, stop and ask: \`fl-report help "<what conflicts and why>"\`.
3. {check_line}
4. Commit the merge. Keep the branch's history: no rebase, no force-push. Push if the branch has an upstream.
5. Report done as described in the platform rules. Freilauf merges the branch into {base} itself — never push to {base} yourself.

--- Report of the previous run ---
{orig_report}

--- Landed on {base} since the branch started ---
{landed_runs}
{resolver_extra}`

/** One paragraph per assessment of a run that did NOT end with done. */
export const T_ASSESS = {
  // "never reported as finished" rather than "did not end with done": since
  // `abandonFollowUp()` asks the same question of a follow-up whose session
  // went away, this paragraph is printed under runs that DID end with done —
  // and a first sentence that is false about half its readers is worse than a
  // vaguer one that is true about all of them.
  unmerged_commits: 'Not merged — this work was never reported as finished. The branch has {n} commit(s) and no uncommitted changes, so git could merge them safely. But look first: work nobody reported as done is not automatically wanted. To merge anyway, use "Merge now" on the run\'s detail page.',
  unmerged_both: 'Not merged. The branch has {n} commit(s), BUT the worktree also has {m} uncommitted file(s). Nothing was merged. On the detail page you can commit or discard the leftovers and merge, or leave everything as it is.',
  unmerged_dirty: 'Nothing to merge: no commits, but {m} uncommitted file(s) in the worktree. They stay there until you decide — detail page: commit & merge, or discard.',
  nothing: 'Nothing to merge: no commits and no uncommitted changes.',
}

export const T_BLOCKED_DIRTY = `🔴 Finished with uncommitted changes and did not clean up within {timeout} min:
{files}
Nothing was merged. Decide on the detail page: commit & merge, discard & merge, or skip.{backup}
Attach: tmux attach -t ={session}
Resume: {resume_cmd}`

export const T_DIVERGED = `🔴 {repo}: local {base} has diverged from origin/{base} ({n} local, {m} remote commits). Freilauf never force-pushes — please reconcile by hand in {path}. Until then those local commits are not backed up; Freilauf's own merges land on origin only.`

export const T_BLOCKED_CONFLICT = `🔴 Branch {branch} could not be merged into {base}: {attempts} conflict run(s) did not get it clean. Files:
{files}
Detail page: retry the resolver, merge by hand, or skip.
Resume: {resume_cmd}`

export const T_BLOCKED_ERROR = `🔴 Could not integrate branch {branch} into {base}: {reason}. Nothing was merged. Detail page: "Merge now" retries.`

/** No "Merge now" in this one: there is nothing it could read. */
export const T_BLOCKED_NO_TIP = `🔴 Could not integrate branch {branch} into {base}: {reason}. Nothing was merged. If the branch or its backup on origin still holds the work, merge it by hand; otherwise "Skip merge" on the detail page closes this.`

/** The branch merges cleanly; what stays red is the check on the result. Never the word "conflict". */
export const T_BLOCKED_CHECK = `🔴 Branch {branch} merges cleanly into {base}, but the merge check stays red on the merged result ({attempts} conflict run(s) tried):
  $ {merge_check}
{output_tail}
Nothing was merged. The cause may lie outside the branch. Once it is fixed, "Merge now" on the detail page retries.
Resume: {resume_cmd}`

export const T_RESOLVING_CHECK = `🟡 "{title}" merges cleanly into {base}, but the merge check stays red and its agent did not fix it — started conflict run {resolver_short} on branch {branch} (attempt {attempt}/{max}).`

export const T_RESOLVING = `🟡 "{title}" conflicts with {base} and its agent is gone — started conflict run {resolver_short} on branch {branch} (attempt {attempt}/{max}).`

/**
 * {placeholder} substitution, like platformSuffix does it. The value goes in
 * through a function: as a plain string, `$'` or `$&` in a build's output would
 * splice the template into itself.
 */
export function fill(template, vars = {}) {
  let out = String(template)
  for (const [k, v] of Object.entries(vars)) out = out.replaceAll(`{${k}}`, () => String(v ?? ''))
  return out
}

/**
 * A file list as the agent sees it: indented, capped. Thirty paths are already
 * more than anybody reads, and a run that touched four hundred would otherwise
 * push the actual instruction off the screen.
 */
export function formatFiles(files, max = 30) {
  const list = (files ?? []).filter(Boolean)
  if (!list.length) return '  (none)'
  const shown = list.slice(0, max).map(f => `  ${f}`)
  if (list.length > max) shown.push(`  … and ${list.length - max} more`)
  return shown.join('\n')
}

// ---------------------------------------------------------------- pure logic

/**
 * The excerpt of a git/hook failure that a human is shown.
 *
 * A verdict comes LAST. git prints its detail and then `error: failed to push
 * some refs`; a pre-push hook prints every line it examined and then the
 * sentence that says why it refused. So a cap that keeps the FIRST n characters
 * keeps the part nobody needs, and this file has now paid for that twice:
 *
 *  - 2026-09-04 the recorded reason was `stderr || stdout`, and the hook had
 *    said why on stdout — fixed by joining both streams and raising the cap
 *    from 300 to 1200, with the comment "a cap that ends inside the noise is
 *    the same failure as dropping stdout entirely";
 *  - 2026-09-07, run 149a666b: the same hook refused a push over a committed
 *    file holding scratchpad paths, and printed 33 lines of `excused:` before
 *    it. The cause sat at offset 3325 of 4089 characters, the stored 1200 held
 *    none of it, and `merge_status` again said `blocked_error` with a reason
 *    that named no error.
 *
 * Raising the cap again would only move the cliff. Both ENDS are kept instead,
 * tail-weighted because that is where the verdict is, and what was dropped is
 * named rather than silently missing — 4000 characters for the event, which is
 * what `finish_check_failed` next door already keeps of a red merge check, so
 * the two records of "this did not go through" agree.
 *
 * Whole lines only, so nothing is cut mid-path. A single line longer than the
 * budget keeps its end, for the same reason the split is tail-weighted.
 *
 * The marker in the middle stays **English and does not go through `t()`**, and
 * that is a decision rather than an oversight. What it sits inside is git's and
 * a hook's own output, which is English whatever the operator's UI language —
 * one translated sentence in the middle of an untranslated wall reads worse
 * than none. It is also frozen into the `merge_error` event at merge time and
 * reused for the notification, so translating it here would pin it to whatever
 * language happened to be set that minute and push it into a message that is
 * English by rule.
 */
export function failureExcerpt(text, max = 4000, headShare = 0.25) {
  const s = String(text ?? '').trim()
  if (s.length <= max) return s
  const lines = s.split('\n')
  const head = []
  let used = 0
  for (const line of lines) {
    if (used + line.length + 1 > Math.floor(max * headShare)) break
    head.push(line); used += line.length + 1
  }
  const tail = []
  for (let i = lines.length - 1; i >= head.length; i--) {
    if (used + lines[i].length + 1 > max) break
    tail.unshift(lines[i]); used += lines[i].length + 1
  }
  const dropped = lines.length - head.length - tail.length
  if (dropped <= 0) return s
  // Neither end fitted: one very long line. Its end is the verdict.
  if (!head.length && !tail.length) return s.slice(-max)
  return [...head, `[… ${dropped} line(s) omitted by Freilauf …]`, ...tail].join('\n')
}

/**
 * How long until the next check of a waiting run.
 *
 * Dense at the start, because an agent that is told "commit first" usually does
 * it within seconds and should not then sit around for half a minute; slower
 * afterwards, because a run that has not moved in five minutes will not move in
 * the next five either. A pure function of the elapsed time, so the tests can
 * state the ladder instead of measuring it.
 */
export function nextCheckDelayMs(elapsedMs) {
  if (!Number.isFinite(elapsedMs) || elapsedMs < 60_000) return 5_000
  if (elapsedMs < 5 * 60_000) return 15_000
  return 30_000
}

/**
 * `git status --porcelain` minus what the HUB itself put into the worktree —
 * the worktree extras and the harness's hook files. Without this filter a
 * symlinked `referenz` or a `.cursor/hooks.json` makes every worktree dirty
 * forever: the cleanup never removes one, and the finish gate would never let a
 * cursor run through.
 *
 * git names the DIRECTORY ('?? .cursor/') when everything below it is untracked
 * and the single file ('?? .cursor/hooks.json') when it is not, so both forms
 * have to be covered. Lifted out of cleanupWorktrees() in watcher.mjs, which was
 * its only home; both callers use this one now.
 */
export function foreignChanges(porcelain, ownPaths = []) {
  const own = (ownPaths ?? []).map(p => String(p).replace(/\/+$/, ''))
  return String(porcelain ?? '').split('\n').filter(Boolean)
    .map(z => z.slice(3).trim().replace(/\/+$/, ''))
    .filter(p => p && !own.some(e => p === e || p.startsWith(`${e}/`)))
}

/** The paths of a worktree that belong to the hub rather than to the agent. */
export function ownWorktreePaths(repo, harness) {
  return [...(repo?.extras ?? []).map(x => String(x.path)), ...harnessOwnedPaths(harness)]
}

/**
 * The finish gate's verdict, as a pure decision. The order is the point:
 * uncommitted work outranks everything (nothing gets merged while the worktree
 * is dirty — half a run's work on the base branch is the more expensive
 * mistake), then "did it commit at all", then "does it still merge".
 */
export function decideFinish({ dirty, commits, conflict }) {
  if (dirty) return 'awaiting_commit'
  if (!commits) return 'nothing'
  if (conflict) return 'awaiting_merge'
  return 'merging'
}

/**
 * What a run that did NOT end with 'done' leaves behind. Never merged
 * automatically — a failed run's work is not automatically wanted — but named,
 * so the operator can decide with one click instead of going looking.
 */
export function classifyUnmerged({ commits, dirty }) {
  if (commits > 0 && dirty > 0) return 'unmerged_both'
  if (commits > 0) return 'unmerged_commits'
  if (dirty > 0) return 'unmerged_dirty'
  return 'nothing'
}

/**
 * The conflicting paths out of `git merge-tree --write-tree --name-only`: the
 * first line is the tree oid, then one path per line, then a blank line and
 * git's own prose about what it auto-merged.
 */
export function conflictFilesFromMergeTree(stdout) {
  const lines = String(stdout ?? '').split('\n')
  const out = []
  for (const line of lines.slice(1)) {
    if (!line.trim()) break
    out.push(line.trim())
  }
  return out
}

/** Does this repo want the hub to integrate? Everything here hangs on it. */
export function hubMerges(repo) {
  return repo?.merge_mode === 'hub'
}

/**
 * Is this run a tool of the integrator rather than a piece of work in its own
 * right?
 *
 * A conflict run shares a lot with a normal run — the start path, a worktree, a
 * session, the watcher's activity and incident handling, and its row in the
 * overview. Everything else is switched OFF, and this predicate is the single
 * place that says so, because the alternative is nine scattered conditions that
 * drift.
 *
 * Two reasons, and the second is the load-bearing one. The operator did not ask
 * for this run and must not be told about it: he hears about the ORIGINAL run —
 * T-RESOLVING when a resolver starts, the done line naming the resolver when it
 * lands, T-BLOCKED-CONFLICT when it does not. And a conflict run must never
 * produce a conflict run: everything that goes wrong here is mapped onto the
 * original (`escalate(original, 'resolver_failed')`), which is where the attempt
 * counter lives. Without that, a failing resolver would spawn a resolver for
 * itself, forever.
 */
export function isResolverRun(run) {
  return !!run?.resolves_run_id
}

/**
 * What to do with the operator's own commits on the base branch of the main
 * checkout. The remote is the backup: a commit that exists only on this machine
 * is one power supply away from gone.
 *
 *   'skip'      nothing local that origin does not have
 *   'push'      local is ahead and origin has nothing new — a fast-forward
 *   'diverged'  both sides moved. NEVER --force: that would drop somebody's
 *               commits. A human reconciles this, and hears about it.
 */
export function decidePush({ ahead, behind }) {
  if (!ahead) return 'skip'
  return behind ? 'diverged' : 'push'
}

/**
 * What the last integration attempt of a run broke on, out of `runs.merge_failure`:
 *   { why: 'check', tip, base, check, detail }   the merge check was red on tip + base
 *   { why: 'git', tip, base, detail }            git or a hook refused a merge without a conflict
 * or null. In the database and not in memory: a restart must not forget that this
 * very state was already tried.
 */
export function mergeFailure(run) {
  try { return JSON.parse(run?.merge_failure || 'null') } catch { return null }
}

/**
 * May the escalation try the merge once more before it asks somebody else?
 *
 * The bound of the whole ladder: a retry that fails comes back as
 * 'retry_failed' and is never followed by another one, so there is at most one
 * retry per escalation of the gate and one per conflict run that ended.
 *
 * A red check is only worth repeating when its input changed: another tip,
 * another base, another command. A conflict run that ended counts as a change
 * too — it may have repaired what the branch cannot carry and delivered no
 * commit. A git failure names no input one could compare (a lock, a hook, a
 * race for the base branch), so it gets its one retry regardless.
 */
export function retryWorthwhile(failure, { tip, base, check, reason }) {
  if (reason === 'retry_failed') return false
  if (failure?.why !== 'check' || reason === 'resolver_failed') return true
  return failure.tip !== tip || failure.base !== base || failure.check !== check
}

// ---------------------------------------------------------------- git access

const fetchedAt = new Map()      // repoId → ms of the last `git fetch origin`
const lastTip = new Map()        // runId → the tip the conflict dry run last saw
const nextCheckAt = new Map()    // runId → ms
const lastMessage = new Map()    // runId → { key, ms } — the repeat guard, see deliver()
const chains = new Map()         // repoId → Promise (the serial integration queue)
const queued = new Set()         // runIds currently in a chain
const pushFails = new Map()      // runId → consecutive non-conflict push failures
const pushRetry = new Map()      // runId → { at: ms, opts } — a failed push waits before the next try
const escalating = new Set()     // runIds inside escalate() — see there
let ticking = false              // a pass of integrateTick() is under way
const startingResolver = new Set() // runIds whose conflict run is being started

/** How long a run waits after a push that failed for a reason that is not a conflict. */
const PUSH_RETRY_MS = 60_000

/** `git fetch origin`, at most once per repo every 10 s. */
async function fetchThrottled(repo, nowMs = Date.now()) {
  const last = fetchedAt.get(repo.id) ?? 0
  if (nowMs - last < 10_000) return
  fetchedAt.set(repo.id, nowMs)
  await sh('git', ['-C', repo.path, 'fetch', 'origin'], { timeout: 120_000 })
}

async function hasOrigin(repo) {
  return (await sh('git', ['-C', repo.path, 'remote', 'get-url', 'origin'])).ok
}

/**
 * The commit a run delivers — and, for a sandboxed run, the step that makes it
 * reachable from the operator's repository at all (§7.4.3).
 *
 * `collectRunTip()` is called UNCONDITIONALLY and is exactly the old `rev-parse
 * HEAD` for a linked worktree; only a clone's tip needs the extra fetch. It sits
 * here, in `tipOf()`, rather than at the head of the finish gate, because every
 * question that follows a tip — the merge-base, the merge-tree dry run, the
 * merge itself, the backup branch, a conflict run's start point — is asked in
 * `repo.path` about a sha this function returned. One call site, so a new
 * consumer of a tip cannot forget the collection and quietly merge nothing.
 */
async function tipOf(run) {
  if (!run.workdir_effective || !existsSync(run.workdir_effective)) return null
  return collectRunTip(run)
}
/** The same, for reports.mjs: "has the worktree moved past what was merged?" */
export const tipOfRun = tipOf

/**
 * Where the run started. Normally recorded at launch; a run from before that
 * column existed falls back to the merge base with the base branch, which is the
 * same commit in every case that matters.
 */
async function baseShaOf(run, repo, tip) {
  if (run.base_sha) return run.base_sha
  if (!tip) return null
  const r = await sh('git', ['-C', repo.path, 'merge-base', tip, `origin/${repo.base_branch}`])
  return r.ok ? r.stdout.trim() : null
}

/**
 * Uncommitted work that is the AGENT's — `{ files, unknown }`.
 *
 * The second field is the whole point, and it was a latent trap before the
 * sandbox made it fire: this used to answer `[]` when the git call FAILED, and
 * at every call site `[]` means "clean", which means "merge it". Through
 * `runGit()` a sandboxed run whose container is gone gets a REFUSAL rather than
 * an answer (running `status` on an agent-owned clone would execute a
 * `filter.<n>.clean` driver a tracked `.gitattributes` selects — measured), and
 * a refusal read as "clean" would let the finish gate merge a run whose
 * uncommitted state nobody ever looked at. That is precisely the failure this
 * check exists to prevent.
 *
 * So `unknown: true` means "nobody could tell", and every caller holds on it —
 * the same instinct `cleanupWorktrees()` already had with `!dirty.ok`, and the
 * same family as `--no-optional-locks` returning an empty status.
 */
export async function dirtyFiles(run, repo) {
  if (!run.workdir_effective || !existsSync(run.workdir_effective)) return { files: [], unknown: false }
  // --no-optional-locks so the hub does not fight the agent's own git commands
  // over the index lock: a status that refreshes the index can block one.
  // --no-optional-locks is a GIT-level option and has to stand before the
  // subcommand; after it, git rejects it as unknown and the status comes back
  // empty — which reads as "clean" and would let every dirty worktree through.
  // The seam puts `-C <workdir>` in front of it, on the host or in the
  // container; the option order that matters is preserved either way.
  const r = await runGit(run, ['--no-optional-locks', 'status', '--porcelain'])
  if (!r.ok) return { files: [], unknown: true }
  return { files: foreignChanges(r.stdout, ownWorktreePaths(repo, run.harness)), unknown: false }
}

/**
 * A short git summary of a run's worktree, for somebody who LOOKS (the
 * supervisor's bundle) — read-only, built from what the finish gate already
 * asks, and never a fetch, a collection of a clone's tip, or a merge dry run.
 *
 * Every field nobody could read is `null` — never 0, never `[]`, never "clean":
 *   exists        the worktree directory is there (false: removed, null: no path recorded)
 *   branch        what HEAD is on ('HEAD' when detached)
 *   head          HEAD's sha and subject, and its commit time in ms
 *   base          the sha the run started from
 *   ahead         commits on HEAD that the base does not have
 *   dirty         the agent's uncommitted paths (hub-owned paths excluded), first 20
 *   dirty_count   how many there are
 * plus `merge_status` / `finish_state` from the row, which the integrator owns.
 * HEAD, branch and the count are `rev-parse` / `rev-list`, which `runGit()` lets
 * through even for a sandboxed clone whose container is gone; the status is
 * `dirtyFiles()`, the one `git status` the hub has.
 */
export async function worktreeSummary(run, repo = getRepo(run?.repo_id)) {
  const out = { worktree: run?.workdir_effective ?? null, exists: null, branch: null, head: null, base: null,
    ahead: null, dirty: null, dirty_count: null,
    merge_status: run?.merge_status ?? null, finish_state: run?.finish_state ?? null }
  if (!run?.workdir_effective) return out
  out.exists = existsSync(run.workdir_effective)
  if (!out.exists) return out
  const br = await runGit(run, ['rev-parse', '--abbrev-ref', 'HEAD'])
  if (br.ok && br.stdout.trim()) out.branch = br.stdout.trim()
  const hd = await runGit(run, ['rev-list', '-1', '--format=%H%x09%ct%x09%s', 'HEAD'])
  if (hd.ok) {
    const line = hd.stdout.split('\n').find(l => /^[0-9a-f]{40,64}\t/.test(l))
    if (line) {
      const [sha, ct, ...subject] = line.split('\t')
      const atMs = Number(ct) * 1000
      out.head = { sha, subject: subject.join('\t'), at_ms: Number.isFinite(atMs) && ct !== '' ? atMs : null }
    }
  }
  out.base = run.base_sha || null
  if (out.base && out.head) {
    const n = await runGit(run, ['rev-list', '--count', `${out.base}..HEAD`])
    const s = n.ok ? n.stdout.trim() : ''
    if (/^\d+$/.test(s)) out.ahead = Number(s)
  }
  if (repo) {
    const d = await dirtyFiles(run, repo)
    if (!d.unknown) { out.dirty = d.files.slice(0, 20); out.dirty_count = d.files.length }
  }
  return out
}

/**
 * Would this tip merge into origin/{base}? `git merge-tree --write-tree` answers
 * that WITHOUT touching a worktree — measured with git 2.43: exit 1 on conflict,
 * the conflicting paths on stdout, `git status` afterwards empty. Anything that
 * checked out a branch here would fight the agent for its own worktree.
 */
async function mergeDryRun(repo, tip) {
  const r = await sh('git', ['-C', repo.path, 'merge-tree', '--write-tree', '--name-only',
    `origin/${repo.base_branch}`, tip])
  if (r.ok) return { conflict: false, files: [] }
  if (r.code === 1) return { conflict: true, files: conflictFilesFromMergeTree(r.stdout) }
  return { error: (r.stderr || r.stdout).trim() || 'merge-tree failed' }
}

// ------------------------------------------------- origin is the backup
//
// The operator runs the remote as his backup, and that is a rule beyond the
// integrator: nothing may exist only on this machine. Three consequences, and
// the first one is already how integrateOne() works — the integrator knows no
// local merge. Its only way out is `push origin HEAD:{base}`; a merge that
// cannot be pushed is not a merge, it is thrown away and escalated. There is no
// state "merged, but only locally".

const pushedAt = new Map()   // repoId → ms of the last operator-commit push

/**
 * Push what the OPERATOR committed on the base branch of the main checkout.
 *
 * A push does not touch a working tree, which is why it is the one git command
 * the hub is allowed to run in the operator's checkout — merge, checkout and
 * reset stay forbidden there, and for good reason (a branch belongs to exactly
 * one worktree, and that one has files in it somebody is editing).
 *
 * Never --force. A diverged base branch is a human's problem, and the hub says
 * so once (global incident + notification) instead of picking a winner.
 */
export async function pushOperatorBase(nowMs = Date.now()) {
  const repos = db.prepare(`SELECT * FROM repos WHERE merge_mode='hub'`).all()
  for (const row of repos) {
    const repo = getRepo(row.id)
    if (!repo) continue
    if (nowMs - (pushedAt.get(repo.id) ?? 0) < 60_000) continue
    pushedAt.set(repo.id, nowMs)
    try { await pushOneRepo(repo) } catch (err) { console.error('[integrate]', err.message) }
  }
}

async function pushOneRepo(repo) {
  if (!await hasOrigin(repo)) return
  await fetchThrottled(repo)
  const base = repo.base_branch
  const counts = await sh('git', ['-C', repo.path, 'rev-list', '--left-right', '--count',
    `${base}...origin/${base}`])
  if (!counts.ok) return
  const [ahead = 0, behind = 0] = counts.stdout.trim().split(/\s+/).map(Number)
  const typ = `merge_blocked:${repo.name}`
  const decision = decidePush({ ahead, behind })
  if (decision === 'skip') {
    for (const v of openIncidentsOf(null)) if (v.typ === typ) dismissIncident(v.id, 'base branch back in sync')
    return
  }
  if (decision === 'diverged') {
    const { ereignis } = await reportIncident(null, {
      typ, quelle: 'integrate', schwere: 'rot', noNotify: true,
      beleg: `${base} has diverged from origin/${base}: ${ahead} local, ${behind} remote commits`,
    })
    if (['neu', 'wieder'].includes(ereignis)) {
      const { notify } = await import('./notify.mjs')
      await notify({ kind: 'repo', text: fill(T_DIVERGED, { repo: repo.name, base, n: ahead, m: behind, path: repo.path }) })
    }
    return
  }
  const r = await sh('git', ['-C', repo.path, 'push', 'origin', `${base}:${base}`], { timeout: 180_000 })
  if (!r.ok) return
  db.prepare(`UPDATE repos SET last_push_at=datetime('now') WHERE id=?`).run(repo.id)
  fetchedAt.delete(repo.id)
  console.log(`[integrate] pushed ${ahead} operator commit(s) on ${repo.name}/${base}`)
}

/**
 * Put a blocked or unmerged run's commits on origin. Same intention as the
 * existing `anomaly:unpushed` — only carried out instead of reported: work that
 * nobody merged is exactly the work that must not sit on one disk.
 *
 * The run's own branch where it has one, `run/<short id>` for a detached
 * worktree. Returns the ref, or null when there was nothing to save.
 */
export async function backupBranch(runId) {
  const run = getRun(runId)
  if (!run) return null
  const repo = getRepo(run.repo_id)
  if (!hubMerges(repo) || !await hasOrigin(repo)) return null
  const tip = await tipOf(run)
  if (!tip || !run.base_sha || tip === run.base_sha) return null
  const branch = run.branch_reported || run.branch_expected
  const ref = branch || `run/${shortId(runId)}`
  // The push from the run's own working copy is the readable one — it sets the
  // upstream the agent's branch then carries. It is only available where that
  // working copy's `origin` IS the remote, which a linked worktree's is and a
  // sandboxed run's CLONE is not: there `origin` is the operator's repository
  // (§7.4.2), so pushing "to origin" from inside would write into the checkout
  // instead of the backup. `tipOf()` has just made the tip reachable in
  // repo.path, so the second form is exactly as good and is what a clone takes.
  const fromWorkdir = branch && !isClone(run)
  const r = fromWorkdir
    ? await runGit(run, ['push', '-u', 'origin', branch], { timeout: 180_000 })
    : await sh('git', ['-C', repo.path, 'push', 'origin', `${tip}:refs/heads/${ref}`], { timeout: 180_000 })
  if (!r.ok) return null
  addEvent(runId, 'branch_backed_up', { ref })
  return ref
}

// ---------------------------------------------------------------- the check

/**
 * One pass of the finish gate. Returns
 *   { state, files, error? } with state ∈ decideFinish() ∪ {'error'}.
 * Cheap on purpose: the conflict dry run only happens when the tip has MOVED
 * since the last one — `rev-parse HEAD` costs nothing, merge-tree does not.
 */
export async function runFinishCheck(run, { force = false } = {}) {
  const repo = getRepo(run.repo_id)
  if (!repo) return { state: 'error', files: [], error: 'repo gone' }
  const dirt = await dirtyFiles(run, repo)
  // Nobody could read the worktree. That is NOT "clean": holding costs a check
  // every few seconds, merging a run whose uncommitted state was never looked at
  // costs the work. 'error' is exactly the hold this needs — applyCheckResult()
  // keeps the run in the gate and schedules the next check.
  if (dirt.unknown) return { state: 'error', files: [], error: 'the working copy could not be read' }
  if (dirt.files.length) return { state: 'awaiting_commit', files: dirt.files }

  const tip = await tipOf(run)
  if (!tip) return { state: 'error', files: [], error: 'worktree gone' }
  const base = await baseShaOf(run, repo, tip)
  if (base && tip === base) return { state: 'nothing', files: [], tip }
  // A follow-up report (reports.mjs) whose worktree still stands where the last
  // integration left it: nothing new to merge. Without this the tip would be
  // dry-run, found mergeable and "merged" a second time as an ancestor.
  if (run.merged_sha && tip === run.merged_sha) return { state: 'nothing', files: [], tip }

  const unchanged = !force && lastTip.get(run.id) === tip
  if (unchanged && run.finish_state === 'awaiting_merge') return { state: 'awaiting_merge', files: [], tip, stale: true }
  // Compared with the stored failure and not with lastTip: that map is empty
  // after a restart, and the check may take minutes.
  if (!force && run.finish_state === 'check_failed' && mergeFailure(run)?.tip === tip) {
    return { state: 'check_failed', files: [], tip, stale: true }
  }

  await fetchThrottled(repo)
  const dry = await mergeDryRun(repo, tip)
  lastTip.set(run.id, tip)
  if (dry.error) return { state: 'error', files: [], error: dry.error, tip }
  return { state: decideFinish({ dirty: false, commits: true, conflict: dry.conflict }), files: dry.files, tip }
}

// ---------------------------------------------------------------- messages

function reportFile(runId) { return join(RUNS_DIR, runId, 'report.md') }

/**
 * What has landed on the base branch since this run started, as the agent needs
 * to read it: the Freilauf runs whose merge commits sit in that range, newest
 * first. A range with no Freilauf run in it says so instead of staying blank —
 * "nothing changed" and "somebody pushed by hand" are different facts.
 */
export async function landedRuns(repo, run, max = 5) {
  const base = run.base_sha
  if (!base) return '- (no Freilauf runs; changes came from outside)'
  const r = await sh('git', ['-C', repo.path, 'rev-list', `${base}..origin/${repo.base_branch}`])
  if (!r.ok) return '- (no Freilauf runs; changes came from outside)'
  const shas = new Set(r.stdout.split('\n').map(s => s.trim()).filter(Boolean))
  if (!shas.size) return '- (no Freilauf runs; changes came from outside)'
  const rows = db.prepare(`SELECT id, title, merged_sha, report_md FROM runs
    WHERE repo_id=? AND merged_sha IS NOT NULL ORDER BY merged_at DESC LIMIT 50`).all(repo.id)
  const lines = []
  for (const row of rows) {
    if (!shas.has(row.merged_sha)) continue
    const summary = fallbackTitle(row.report_md ?? '', 160) || '(no report)'
    lines.push(`- "${row.title ?? shortId(row.id)}" (${row.merged_sha.slice(0, 7)}): ${summary}`)
    if (lines.length >= max) break
  }
  return lines.length ? lines.join('\n') : '- (no Freilauf runs; changes came from outside)'
}

/** The message that belongs to a check result. */
async function messageFor(run, repo, result) {
  const timeout = repo.finish_timeout_min ?? 15
  switch (result.state) {
    case 'awaiting_commit':
      return fill(M1, { files: formatFiles(result.files), report_file: reportFile(run.id), timeout })
    case 'awaiting_merge':
      return fill(M2, {
        base: repo.base_branch, files: formatFiles(result.files),
        report_file: reportFile(run.id), landed_runs: await landedRuns(repo, run),
      })
    case 'merging':
      return fill(M3, { base: repo.base_branch })
    default:
      return null
  }
}

/**
 * Deliver a message to the agent.
 *
 * `via='http'` means the agent is standing in its `fl-report` call right now:
 * the answer travels back as the tool's own output, which is the cheapest moment
 * there is. Every other channel (the inbox fallback, cursor's turn-end
 * detection) has no such call to answer, so the text is typed into the tmux
 * session instead.
 *
 * The check loop comes by every few seconds and would type the same message each
 * time, so it only goes out again when `key` changed or two minutes passed. An
 * answer that travelled over HTTP counts: the agent has it, and typing it a
 * second later would only queue a stale copy. The commit request's key names no
 * files: the list changes with every file a busy agent writes, and each change
 * sent another copy into its queue. A conflict's key names the tip, because the
 * loop reports each tip once and a message held back there never comes again.
 */
async function deliver(run, message, via, key) {
  if (!message) return false
  if (via === 'http') {                               // the caller returns it
    lastMessage.set(run.id, { key, ms: Date.now() })
    return false
  }
  if (!run.tmux_session || run.tmux_closed_at) return false
  if (via === 'internal') {
    const last = lastMessage.get(run.id)
    if (last && last.key === key && Date.now() - last.ms < 120_000) return false
  }
  lastMessage.set(run.id, { key, ms: Date.now() })
  await sendHubMessage(run.tmux_session, message)
  addEvent(run.id, 'finish_message_sent', { via })
  return true
}

// ------------------------------------------------------------- the finish gate

/**
 * The `done` report, checked instead of believed.
 *
 * Returns null when this repo does not want the hub to integrate (or the run has
 * no worktree) — the caller then does exactly what it always did. Otherwise:
 *   { hold: true, message }   the run stays 'running', the agent has work left
 *   { hold: false, mergeLine} nothing to merge: close it as before, with a line
 *                             in the notification text saying so
 */
export async function finishGate(runId, text, via = 'http') {
  const run = getRun(runId)
  if (!run) return null
  const repo = getRepo(run.repo_id)
  // `runs.worktree` is NULL when the run worked in the repo itself (legacy rows).
  // The hub never runs the gate against the operator's checkout: a dirty file
  // there is HIS, and a merge there is the thing this whole module avoids.
  if (!hubMerges(repo) || !run.worktree || !existsSync(run.worktree)) return null

  // The report is safe from this moment on, whatever the agent does next.
  // A report also takes the run back from an escalation's retry (nextAfterFailure()):
  // its agent is here, so a red check is its to fix again, and the deadline,
  // long over, starts anew.
  const first = !run.finish_state
  db.prepare(`UPDATE runs SET report_md=COALESCE(?, report_md), finish_state='checking',
              merge_status=CASE WHEN merge_status='merging' THEN NULL ELSE merge_status END,
              finish_started_at=CASE WHEN merge_status='merging' THEN datetime('now')
                                     ELSE COALESCE(finish_started_at, datetime('now')) END WHERE id=?`)
    .run(text || null, runId)
  if (first) addEvent(runId, 'finish_started', {})

  const fresh = getRun(runId)
  if (fresh.keep_on_branch) return finishKept(fresh, repo, via)
  const result = await runFinishCheck(fresh, { force: true })
  return applyCheckResult(fresh, repo, result, via)
}

/**
 * "Keep the work on its branch": everything the gate does about DIRT still
 * applies — a run is only over when its work is committed — but nothing after
 * it. No dry run, no merge, and the branch is pushed to origin instead, because
 * work that nobody merges is exactly the work that must not live on one disk.
 */
async function finishKept(run, repo, via) {
  const dirt = await dirtyFiles(run, repo)
  // Same rule as the gate's: not knowing whether there is uncommitted work is a
  // reason to wait, never to push the branch and call the run over.
  if (dirt.unknown) {
    if (run.finish_state !== 'checking') addEvent(run.id, 'finish_error', { error: 'the working copy could not be read' })
    setFinishState(run.id, 'checking')
    scheduleNext(run)
    return { hold: true, message: null }
  }
  const dirty = dirt.files
  if (dirty.length) {
    setFinishState(run.id, 'awaiting_commit')
    if (run.finish_state !== 'awaiting_commit' || via === 'http') {
      addEvent(run.id, 'finish_dirty', { files: dirty.slice(0, 30) })
    }
    const message = fill(M1, {
      files: formatFiles(dirty), report_file: reportFile(run.id),
      timeout: repo.finish_timeout_min ?? 15,
    })
    await deliver(run, message, via, 'awaiting_commit')
    scheduleNext(run)
    return { hold: true, message }
  }
  const branch = run.branch_reported || run.branch_expected
  const ref = await backupBranch(run.id)
  if (!ref) {
    // The operator wants nothing living only here, so a branch that cannot be
    // pushed is an escalation, exactly like a merge that cannot be pushed.
    addEvent(run.id, 'merge_error', { reason: `could not push branch ${branch ?? '?'} to origin` })
    await escalate(run.id, 'merge_error')
    return { hold: true, message: null }
  }
  db.prepare(`UPDATE runs SET merge_status='kept_on_branch', finish_state=NULL WHERE id=?`).run(run.id)
  addEvent(run.id, 'branch_kept', { branch: ref })
  return { hold: false, mergeLine: `Kept on branch ${ref} — not merged, as configured` }
}

/**
 * Write down what a check found and answer accordingly. The single place a
 * finish_state is written, so every transition carries an event — there is no
 * silent `UPDATE runs` on this path.
 */
async function applyCheckResult(run, repo, result, via) {
  const changed = result.state !== run.finish_state
  switch (result.state) {
    case 'error': {
      if (changed) addEvent(run.id, 'finish_error', { error: result.error })
      setFinishState(run.id, 'checking')
      scheduleNext(run)
      return { hold: true, message: null }
    }
    case 'awaiting_commit': {
      setFinishState(run.id, 'awaiting_commit')
      if (changed || via === 'http') addEvent(run.id, 'finish_dirty', { files: result.files.slice(0, 30) })
      const message = await messageFor(run, repo, result)
      await deliver(run, message, via, 'awaiting_commit')
      scheduleNext(run)
      return { hold: true, message }
    }
    case 'awaiting_merge': {
      setFinishState(run.id, 'awaiting_merge')
      if (changed || via === 'http') addEvent(run.id, 'finish_conflict', { files: result.files.slice(0, 30) })
      const message = result.stale ? null : await messageFor(run, repo, result)
      await deliver(run, message, via, `awaiting_merge:${result.tip}:${result.files.join(',')}`)
      scheduleNext(run)
      return { hold: true, message }
    }
    case 'check_failed': {
      // The merge check is still red and nothing moved — keep waiting quietly.
      scheduleNext(run)
      return { hold: true, message: null }
    }
    case 'nothing': {
      setFinishState(run.id, null)
      // A follow-up that brought no commits leaves the run's merge status as it
      // is: its earlier work IS merged, and "nothing" would say the opposite.
      if (run.followup_open) {
        addEvent(run.id, 'merge_nothing', { followup: true })
        return { hold: false, mergeLine: 'Nothing to merge (no new commits)' }
      }
      db.prepare(`UPDATE runs SET merge_status='nothing' WHERE id=?`).run(run.id)
      addEvent(run.id, 'merge_nothing', {})
      return { hold: false, mergeLine: 'Nothing to merge (no commits)' }
    }
    default: {
      // Code review (server/review.mjs): a reviewed run is SUBMITTED here where
      // it would be merged — unless this very commit was approved.
      const review = await import('./review.mjs')
      if (review.wantsReview(run, result.tip)) {
        addEvent(run.id, 'finish_clean', { review: true })
        const r = await review.submitForReview(run, repo, result.tip)
        if (r.message) await deliver(run, r.message, via, `review:${result.tip}`)
        return r
      }
      setFinishState(run.id, 'merging')
      addEvent(run.id, 'finish_clean', {})
      const message = await messageFor(run, repo, result)
      await deliver(run, message, via, 'merging')
      enqueueIntegration(run.id)
      return { hold: true, message }
    }
  }
}

/**
 * A kept run that became clean while the loop was watching. The report path
 * closes such a run in reports.mjs (that is where a `done` becomes a `done`);
 * reached from the loop, the same three things have to happen here.
 */
async function closeKept(runId, repo, mergeLine) {
  nextCheckAt.delete(runId)
  // A follow-up that kept its work on the branch: the run was done already —
  // only the follow-up is closed, announced as such (reports.mjs).
  if (getRun(runId)?.followup_open) return completeFollowUp(runId, { mergeLine, merged: false })
  db.prepare(`UPDATE runs SET status='done', ended_at=COALESCE(ended_at, datetime('now')) WHERE id=?`).run(runId)
  addEvent(runId, 'done')
  const run = getRun(runId)
  await notifyRun(runId, 'done', doneText(run, run.report_md, mergeLine),
    { fileName: `report-${runId.slice(0, 8)}.md`, fileContent: run.report_detail_md ?? run.report_md ?? '' })
  import('./flows/triggers.mjs').then(m => m.flowsTick()).catch(e => console.error('[flows]', e.message))
}

function setFinishState(runId, state) {
  db.prepare('UPDATE runs SET finish_state=? WHERE id=?').run(state, runId)
}

function scheduleNext(run, nowMs = Date.now()) {
  const started = parseDbUtc(run.finish_started_at)
  const elapsed = Number.isFinite(started) ? nowMs - started : 0
  nextCheckAt.set(run.id, nowMs + nextCheckDelayMs(elapsed))
}

// ---------------------------------------------------------------- the loop

/**
 * One pass of the check loop AND the safety net the watcher calls.
 *
 * Takes the time as a parameter for the same reason pickUpScheduled() does: a
 * test advances the clock instead of waiting fifteen minutes for a deadline.
 *
 * One pass at a time: the timer and the watcher do not wait for a pass that
 * takes longer than their interval, and a second one would check and escalate
 * the same runs next to it.
 */
export async function integrateTick(nowMs = Date.now()) {
  if (ticking) return
  ticking = true
  try { await tickOnce(nowMs) } finally { ticking = false }
}

async function tickOnce(nowMs) {
  const rows = db.prepare(`SELECT * FROM runs WHERE finish_state IN (${LOOP_STATES.map(() => '?').join(',')})`)
    .all(...LOOP_STATES)
  // Deadlines first: a run that is out of time must not be checked again, it
  // must be escalated. While it is waiting_help the clock does not run — the
  // agent is waiting for a HUMAN there, not the other way round. Nor while the
  // agent waits for background work of its own (reports.mjs, noteBackgroundWait):
  // a clean worktree is then not yet the end of the work.
  const due = []
  for (const { id } of rows) {
    // Read again: the escalation of the run before it may have taken a while,
    // and this one may have moved on — or been escalated — meanwhile.
    const run = getRun(id)
    if (!LOOP_STATES.includes(run?.finish_state) || run.status === 'waiting_help' || run.background_wait) continue
    const started = parseDbUtc(run.finish_started_at)
    const repo = getRepo(run.repo_id)
    const timeout = Math.max(1, repo?.finish_timeout_min ?? 15) * 60_000
    if (Number.isFinite(started) && nowMs - started > timeout) {
      await escalate(run.id, 'timeout')
      continue
    }
    if ((nextCheckAt.get(run.id) ?? 0) <= nowMs) due.push(run)
  }
  due.sort((a, b) => (nextCheckAt.get(a.id) ?? 0) - (nextCheckAt.get(b.id) ?? 0))

  // At most CHECK_PARALLEL git checks at once; whatever does not get a turn
  // stays due and is at the front of the next pass, so nothing starves.
  for (let i = 0; i < due.length; i += CHECK_PARALLEL) {
    await Promise.all(due.slice(i, i + CHECK_PARALLEL).map(async ({ id }) => {
      const run = getRun(id)
      if (!LOOP_STATES.includes(run?.finish_state) || run.background_wait) return
      try {
        const repo = getRepo(run.repo_id)
        if (!repo) return
        if (run.keep_on_branch) {
          const r = await finishKept(run, repo, 'internal')
          // Nothing left to merge — close it the way the report path would have.
          if (!r.hold) await closeKept(run.id, repo, r.mergeLine)
          return
        }
        const result = await runFinishCheck(run)
        const r = await applyCheckResult(run, repo, result, 'internal')
        // Submitted for review from the loop: close it the way the report path would.
        if (r?.review && !r.hold) await closeKept(run.id, repo, r.mergeLine)
      } catch (err) {
        console.error('[integrate]', run.id, err.message)
      }
    }))
  }

  // A push that failed for a reason that is not a conflict waits before the
  // next try, and THIS loop is the clock it waits on — see integrateOne(). It
  // carries the original `opts` so a manual "Merge now" stays manual across the
  // wait; `enqueueIntegration` marks the run queued synchronously, so the sweep
  // below cannot pick it up a second time in the same pass.
  for (const [id, r] of [...pushRetry]) {
    if (r.at > nowMs || queued.has(id)) continue
    pushRetry.delete(id)
    enqueueIntegration(id, r.opts)
  }

  // Runs that were merging when the hub went down: the queue is in memory, the
  // state is in the database — so put them back. A run inside its retry window
  // is skipped, which is what keeps five attempts four minutes apart instead of
  // five passes of this loop.
  for (const run of db.prepare(`SELECT id FROM runs WHERE finish_state='merging'`).all()) {
    if (queued.has(run.id) || pushRetry.has(run.id)) continue
    enqueueIntegration(run.id)
  }

  // Conflict runs that ended without delivering — done without commits, failed,
  // aborted. Asked here rather than hooked into the five places a run can end:
  // one place cannot be forgotten, and the original would otherwise sit in
  // 'resolving' forever.
  const stranded = db.prepare(`SELECT r.* FROM runs r JOIN runs o ON o.id = r.resolves_run_id
    WHERE r.resolves_run_id IS NOT NULL AND r.status IN ('done','failed','aborted')
      AND r.finish_state IS NULL AND o.merge_status='resolving' AND o.resolver_run_id = r.id
      -- a reviewed conflict run waiting for its reviewer has delivered; review.mjs maps its end
      AND COALESCE(r.merge_status,'') NOT IN ('in_review','changes_requested','approved')`).all()
  for (const r of stranded) {
    if (r.merge_status === 'merged') continue
    await resolverEnded(r)
  }
  await startWaitingResolvers()
  // External reviews are asked for their state here — once a minute per run.
  try { await (await import('./review.mjs')).pollReviews(nowMs) } catch (err) { console.error('[review]', err.message) }
}

let timer = null
/**
 * Off switch for the test suites: with two processes (the hub and the suite)
 * driving the same integration worktree, a timer in the background is a race
 * nobody wants to debug. The hub still integrates on the report path — the
 * suite simply owns the clock.
 */
export function integratorTimerOff() { return env('INTEGRATOR_OFF') === '1' }

export function startIntegrator() {
  if (timer || integratorTimerOff()) return
  timer = setInterval(() => integrateTick().catch(e => console.error('[integrate]', e.message)), 5_000)
  // Nothing is lost across a restart: every waiting run is checked right away.
  for (const run of db.prepare(`SELECT id FROM runs WHERE finish_state IS NOT NULL`).all()) {
    nextCheckAt.set(run.id, 0)
  }
  resumeEscalations().catch(e => console.error('[integrate]', e.message))
}

/**
 * Finish the escalations the last hub process died in. An escalation takes the
 * run out of the gate first and asks git, pushes a backup and tells the operator
 * afterwards, so in between no other search finds the run. Only at startup: later
 * on, a set `escalation` is simply one under way.
 */
export async function resumeEscalations() {
  for (const { id } of db.prepare('SELECT id FROM runs WHERE escalation IS NOT NULL').all()) {
    // Read again: while the one before it took its time, the operator may have
    // merged or skipped this one, which settles it.
    const reason = getRun(id)?.escalation
    if (!reason) continue
    try { await escalate(id, reason, { resumed: true }) } catch (err) { console.error('[integrate]', id, err.message) }
  }
}
export function stopIntegrator() { clearInterval(timer); timer = null }

// ---------------------------------------------------------------- integrator

/**
 * The serial merge queue, one chain per repo. Hub, scheduler and watcher run in
 * ONE process, which is why this needs neither a broker nor a database lock —
 * the same argument events.mjs is built on. Errors are caught inside the chain
 * so it can never tear.
 */
export function enqueueIntegration(runId, opts = {}) {
  const run = getRun(runId)
  if (!run) return
  queued.add(runId)
  const repoId = run.repo_id
  const chain = (chains.get(repoId) ?? Promise.resolve())
    .then(() => integrateOne(runId, opts))
    .catch(err => console.error('[integrate]', runId, err.message))
    .finally(() => queued.delete(runId))
  chains.set(repoId, chain)
  return chain
}

/** The hub's own worktree for this repo — detached, disposable, never the operator's checkout. */
async function integrationWorktree(repo) {
  const dir = join(INTEGRATE_DIR, repo.name)
  if (existsSync(dir)) {
    await sh('git', ['-C', dir, 'merge', '--abort'])
    await sh('git', ['-C', dir, 'reset', '--hard'])
    await sh('git', ['-C', dir, 'clean', '-fd'])
  } else {
    mkdirSync(INTEGRATE_DIR, { recursive: true })
    await sh('git', ['-C', repo.path, 'worktree', 'prune'])
    const r = await sh('git', ['-C', repo.path, 'worktree', 'add', '--detach', dir,
      `origin/${repo.base_branch}`])
    if (!r.ok) return { error: (r.stderr || r.stdout).trim() }
  }
  // A merge check like `node test/unit.mjs` needs the linked node_modules just
  // as much as an agent does — the same extras, the same function.
  try { applyExtras(repo, dir) } catch { /* an extra is convenience, never a blocker */ }
  return { dir }
}

// ---------------------------------------------------------------------------
// The merge check, and the one box that decides where it runs (§8.7)
// ---------------------------------------------------------------------------
//
// `repos.merge_check` is an operator-written shell string executed against the
// MERGED RESULT of an untrusted agent's work. Without the box below that is
// host execution of merged code as the hub user, which is exactly the implicit
// execution path the sandbox exists for: `package.json` scripts, Makefiles, a
// CI config an agent can change and something later runs.
//
// `repos.merge_check_sandboxed` moves it into a container. What the box can and
// cannot promise, in three lines, because the difference is the whole feature:
//
//  * the run was sandboxed → the check runs in an EPHEMERAL container of the
//    run's own image, under the run's network policy, with the integration
//    worktree bind-mounted. Not a `docker exec` into the run's own container:
//    that container has the run's CLONE mounted and knows nothing of the
//    integration worktree, so the check would either not find the merged result
//    at all or fail on a working directory that does not exist inside.
//  * the box is ticked, the run was sandboxed, and the container cannot be
//    started (no runtime, no daemon, no image) → **refusal**. Nothing merges,
//    the operator gets `blocked_error` with the reason and the "Merge now"
//    button. A security control that quietly degrades to the thing it prevents
//    is worse than no control.
//  * the box is ticked and the run was NOT sandboxed → the host, with a
//    `merge_check_host` event naming why. That run's agent already worked on
//    this host unconfined, so its merged code executing here is not a new
//    exposure — and refusing would block every merge on a repo that ticked the
//    box while the hub's sandbox is off. It is never silent: the event is what
//    makes "the box is on and this check ran on the host" readable afterwards.

/** The check container's timeout and output cap — unchanged from the host call. */
const MERGE_CHECK_TIMEOUT_MS = 10 * 60_000
const MERGE_CHECK_MAXBUFFER = 8 * 1024 * 1024

/**
 * Does this run carry enough of a sandbox for a check container to be built out
 * of it — and if not, WHY not? The reason is the whole point of the return shape:
 * "the run was never boxed" and "the run was boxed and I cannot build a container
 * out of its record" are opposite answers, and this function used to give both of
 * them as a bare `null`.
 *
 * What that cost is defect 1 of the review. `ensureImage()` resolved the harness's
 * default image at launch and nothing wrote it back, so a sandboxed run's row said
 * `image.ref: null`; this function read that as "not boxed", the caller fell
 * through to the host, and the event said `run_not_boxed` about a run that had
 * spent its whole life in a container. A security control that degrades into the
 * execution it prevents, wearing a reason that is not true.
 *
 * So: `{ spec }` when a container can be described, `{ reason }` when it cannot.
 * Only two reasons mean the host — the run really did work unconfined, so its
 * merged code executing here is not a new exposure. Every other reason is a
 * REFUSAL at the call site, which is what the section banner above promises.
 */
export function checkableSandbox(run) {
  // The hub's own kill switch. The run's container did not exist under it either,
  // so this is the "not boxed" family — but it is named as itself, never as a
  // property of the run.
  if (env('SANDBOX_OFF') === '1') return { spec: null, reason: 'sandbox_off' }
  // Never wanted, or bypassed: the break-glass writes `runs.sandbox = 0` and
  // `sandbox:bypassed`, which is the same reading this puts on it.
  if (!run?.sandbox) return { spec: null, reason: 'run_unsandboxed' }
  const spec = specOf(run)
  if (!spec) return { spec: null, reason: 'no_spec' }
  if (!spec.image?.ref) return { spec: null, reason: 'no_image' }
  return { spec, reason: null }
}

/** The two reasons that really mean "this run's agent already worked on the host". */
const HOST_CHECK_REASONS = new Set(['sandbox_off', 'run_unsandboxed'])

/**
 * The image reference a spec names, digest-pinned when it has one. Repeated
 * rather than imported: `imageRef()` in runtime.mjs is that module's private
 * helper, and this is three lines of string handling, not a policy.
 */
function specImageRef(spec) {
  const ref = String(spec?.image?.ref ?? '').trim()
  if (!ref) return null
  const digest = String(spec?.image?.digest ?? '').trim()
  if (!digest || ref.includes('@')) return ref
  return `${ref}@${digest.includes(':') ? digest : `sha256:${digest}`}`
}

/** A value the operator really set — `''` is "not set" and never a configured 0. */
function setValue(v) { return v !== null && v !== undefined && String(v).trim() !== '' }

/**
 * `docker run` for the merge check, as an argv. Pure — no daemon is asked and
 * nothing is written — so the whole shape is unit-testable without a runtime,
 * which is the only way the network policy above is ever going to be checked.
 *
 * `ctx`: { name, runId, dir, check, uid, gid, network, proxyUrl, mounts: [{source,target,mode}] }
 *
 * Deliberately NOT `--read-only`: a merge check builds, installs and writes
 * temporary files, and the box's promise is about the agent's code meeting the
 * run's image and the run's network — not about a filesystem policy written for
 * an interactive agent. `HOME` is a tmpfs for the same reason: a check whose
 * toolchain writes a cache must not write it into the integration worktree,
 * where the next job's `git clean -fd` would be the only thing that noticed.
 */
export function mergeCheckArgv(spec, ctx = {}) {
  const dir = String(ctx.dir ?? '')
  const image = specImageRef(spec)
  if (!dir.startsWith('/')) throw new Error('mergeCheckArgv: no absolute working directory')
  if (!image) throw new Error('mergeCheckArgv: the run\'s sandbox spec names no image')

  const args = ['run', '--rm', '--init']
  if (ctx.name) args.push('--name', String(ctx.name))
  // Labelled as a CHECK and never as a run: the orphan reaper filters on
  // `freilauf.run`, and a container wearing that label would be reconciled as
  // if it were the run's own agent.
  args.push('--label', `freilauf.merge_check=${String(ctx.runId ?? '')}`)
  if (setValue(ctx.uid)) args.push('--user', `${ctx.uid}:${setValue(ctx.gid) ? ctx.gid : ctx.uid}`)
  args.push('--cap-drop', 'ALL')
  args.push('--security-opt', 'no-new-privileges')

  // The same three network modes the run itself had (§7.5.1). `open` writes no
  // flag — that IS the default bridge. Under `allowlist` the check joins the
  // run's internal network and gets the run's proxy; where that network is not
  // known any more the answer is `none`, because deny is the safe direction and
  // a check that needs the network then fails readably instead of reaching the
  // internet from a policy that said it must not.
  const mode = spec?.network?.mode ?? 'allowlist'
  if (mode === 'none') {
    args.push('--network', 'none')
  } else if (mode === 'allowlist') {
    args.push('--network', ctx.network ? String(ctx.network) : 'none')
    if (ctx.network && ctx.proxyUrl) {
      for (const key of ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY',
        'https_proxy', 'http_proxy', 'all_proxy']) args.push('-e', `${key}=${ctx.proxyUrl}`)
      for (const key of ['NO_PROXY', 'no_proxy']) args.push('-e', `${key}=`)
    }
  }

  const r = spec?.resources ?? {}
  if (setValue(r.pidsLimit)) args.push('--pids-limit', String(r.pidsLimit))
  if (setValue(r.memory)) args.push('--memory', String(r.memory))
  if (setValue(r.memorySwap)) args.push('--memory-swap', String(r.memorySwap))
  if (setValue(r.cpus)) args.push('--cpus', String(r.cpus))
  if (setValue(r.shmSize)) args.push('--shm-size', String(r.shmSize))

  // `exec` has to be NAMED. Docker's --tmpfs defaults to `noexec,nodev`, and
  // the options given here are ADDED to those defaults rather than replacing
  // them — measured against Docker 29.8.0 (§11b): `chmod +x /tmp/x && /tmp/x`
  // exits 126 without this word. A merge check is `node test/unit.mjs` and its
  // kind, and a toolchain that unpacks a helper into /tmp and runs it would
  // fail here while the run that produced the code succeeds — a red check that
  // says nothing about the work.
  args.push('--tmpfs', '/tmp:rw,exec,nosuid')
  args.push('-e', 'HOME=/tmp')
  args.push('-e', 'LANG=C.UTF-8')
  args.push('-v', `${dir}:${dir}:rw`)
  for (const m of ctx.mounts ?? []) {
    if (!m?.source) continue
    args.push('-v', `${m.source}:${m.target ?? m.source}:${m.mode === 'rw' ? 'rw' : 'ro'}`)
  }
  args.push('-w', dir)
  args.push(image)
  args.push('bash', '-lc', String(ctx.check ?? ''))
  return args
}

/**
 * Everything outside the integration worktree that the check still has to see,
 * at its identical path. Two families, and each is a way the check would
 * otherwise fail for a reason that has nothing to do with the code under test:
 *
 *  * the repository's git directory. `~/agents/integrate/<repo>` is a LINKED
 *    worktree, so its `.git` is a file pointing at `<repo>/.git/worktrees/<n>`;
 *    without those two paths `git` inside the container answers "not a git
 *    repository". The common directory goes in read-only — it is the operator's
 *    repository and holds their hooks and remotes — and only this worktree's own
 *    administrative directory is writable, because that is where `git status`
 *    refreshes its index.
 *  * every `link`-mode worktree extra, read-only at the path its symlink points
 *    at. `applyExtras()` links `node_modules` into the integration worktree for
 *    exactly this check; a symlink whose target is not mounted is a dangling
 *    link inside the container.
 */
async function checkMounts(repo, dir) {
  const mounts = []
  const common = (await sh('git', ['-C', dir, 'rev-parse', '--git-common-dir'])).stdout.trim()
  const own = (await sh('git', ['-C', dir, 'rev-parse', '--absolute-git-dir'])).stdout.trim()
  if (common.startsWith('/')) mounts.push({ source: common, target: common, mode: 'ro' })
  if (own.startsWith('/') && own !== common) mounts.push({ source: own, target: own, mode: 'rw' })
  for (const extra of repo?.extras ?? []) {
    if (extra?.mode !== 'link') continue
    try {
      const src = realpathSync(resolvePath(repo.path, extra.path))
      mounts.push({ source: src, target: src, mode: 'ro' })
    } catch { /* an extra that is not there was never applied either */ }
  }
  return mounts
}

/**
 * What `prepareSandbox()` resolved for this run, out of the document it wrote
 * next to the run — the uid posture, the network name and the proxy URL. Three
 * facts nobody can reconstruct from the spec alone (they depend on whether the
 * daemon is rootless and on which proxy engine answered), and all three are
 * optional: a run from before that document existed simply gets no `--user` and
 * a `none` network, which is the conservative reading of every one of them.
 */
function sandboxDoc(runId) {
  try {
    return JSON.parse(readFileSync(join(RUNS_DIR, String(runId), 'sandbox.json'), 'utf8'))?.ctx ?? {}
  } catch { return {} }
}

/**
 * Did `docker run` refuse to START the container, as opposed to the check
 * inside it answering non-zero? The two must never be confused: the first is a
 * refusal (nothing was tested), the second is a red check the agent has to fix.
 *
 * `125` is the runtime's own "I could not run this" exit code; `notFound()`
 * covers a missing image or a network that is gone; the daemon-down text is the
 * runtime module's own reading. Everything else — 126, 127, a failing test
 * suite — happened INSIDE the container and is the check's answer.
 */
function containerRefused(r, rt) {
  if (r?.ok) return null
  // `sh()` passes `err.code` through, and for a binary that could not be
  // executed at all that is a STRING (`ENOENT`, `EACCES`) rather than an exit
  // status. A timeout is not one of these — it comes back as `ok:false` with a
  // numeric 0, and a check that ran and hung is a red check, not a refusal.
  if (typeof r?.code === 'string') return `the runtime binary could not be run (${r.code})`
  if (r?.code === 125) return 'the runtime refused to start the check container'
  if (rt?.notFound?.(r)) return 'the run\'s image or network is gone'
  if (rt?.runtimeVerdict?.(r) === 'no_daemon') return 'the container runtime is not running'
  return null
}

/**
 * Run `repo.merge_check` against the merged result in `dir`, in the place the
 * repo asked for. Returns `{ r }` with `sh()`'s shape, or `{ refused }` with a
 * sentence for the operator — never a host execution the operator did not get
 * to read about.
 */
async function runMergeCheck(run, repo, check, dir) {
  const shOpts = { cwd: dir, timeout: MERGE_CHECK_TIMEOUT_MS, maxBuffer: MERGE_CHECK_MAXBUFFER }
  if ((repo?.merge_check_sandboxed ?? 0) !== 1) return { r: await sh('bash', ['-lc', check], shOpts) }

  const { spec, reason } = checkableSandbox(run)
  if (!spec) {
    // A run that really was unconfined: the host, with the reason named — never
    // the blanket `run_not_boxed` this used to write about boxed runs too.
    if (HOST_CHECK_REASONS.has(reason)) {
      addEvent(run.id, 'merge_check_host', { reason })
      return { r: await sh('bash', ['-lc', check], shOpts) }
    }
    // A run that WAS boxed and whose record cannot describe a container. This is
    // the refusal the section banner promises for "no runtime, no daemon, no
    // image": nothing merges, and the operator gets the reason and the button.
    addEvent(run.id, 'merge_check_refused', { reason })
    return {
      refused: `merge_check_sandboxed is on and this run WAS sandboxed, but its record cannot describe a check `
        + `container (${reason === 'no_image' ? 'its frozen spec names no image' : 'it carries no sandbox spec'}) — `
        + 'nothing was merged, and the check was NOT run on the host',
    }
  }

  let rt
  try { rt = await import('./sandbox/runtime.mjs') } catch { rt = null }
  if (!rt?.runtimeBin) {
    return { refused: 'merge_check_sandboxed is on and this hub has no container runtime module — nothing was merged' }
  }

  let bin
  try { bin = rt.runtimeBin(spec.runtime) } catch (err) {
    return { refused: `merge_check_sandboxed is on and the runtime "${spec.runtime}" is not usable: ${err.message}` }
  }

  const name = `fl-check-${run.id}`
  // A leftover from an attempt whose client was killed by the timeout holds the
  // name, and `--name` refuses a name that is taken. Best effort, exactly like
  // `stopOrphan()` on the launch path.
  try { await rt.removeContainer?.(name, { runtime: spec.runtime, force: true }) } catch { /* best effort */ }

  const doc = sandboxDoc(run.id)
  let args
  try {
    args = mergeCheckArgv(spec, {
      name, runId: run.id, dir, check,
      uid: doc.uid, gid: doc.gid,
      network: doc.network && doc.network !== 'none' ? doc.network : null,
      proxyUrl: doc.proxyUrl,
      mounts: await checkMounts(repo, dir),
    })
  } catch (err) {
    return { refused: `merge_check_sandboxed is on and the check container could not be described: ${err.message}` }
  }

  addEvent(run.id, 'merge_check_sandboxed', {
    image: specImageRef(spec), network: spec?.network?.mode ?? null, runtime: spec.runtime ?? null,
  })
  const r = await sh(bin, args, { timeout: MERGE_CHECK_TIMEOUT_MS, maxBuffer: MERGE_CHECK_MAXBUFFER })
  const refused = containerRefused(r, rt)
  if (refused) {
    return { refused: `merge_check_sandboxed is on and the check could not be run in the sandbox `
      + `(${refused}) — nothing was merged, and it was NOT run on the host` }
  }
  return { r }
}

/**
 * Who has the next word after a merge attempt that failed:
 *   'gate'    the run's agent — it is told, and the deadline runs
 *   'ladder'  the escalation: this was its own retry (`merge_status='merging'`,
 *             written by tryResolver() alone) or "Merge now" on a run outside
 *             the gate. Handing it back to the gate, whose deadline is long over,
 *             escalates it again on the next tick — 375 merge checks in 71
 *             minutes, and nobody told.
 *   'nobody'  the operator ended the run while the attempt was under way
 * Reads the run as it stands NOW: a report that came in meanwhile puts it back
 * into the gate.
 */
function nextAfterFailure(runId, manual) {
  const run = getRun(runId)
  if (!run?.finish_state) return manual ? 'ladder' : 'nobody'
  return run.merge_status === 'merging' ? 'ladder' : 'gate'
}

function setMergeFailure(runId, failure) {
  db.prepare('UPDATE runs SET merge_failure=? WHERE id=?').run(failure ? JSON.stringify(failure) : null, runId)
}

async function integrateOne(runId, opts = {}) {
  const run = getRun(runId)
  if (!run) return
  const repo = getRepo(run.repo_id)
  if (!hubMerges(repo) && !opts.manual) return

  if (!await hasOrigin(repo)) {
    db.prepare(`UPDATE runs SET merge_status='blocked_no_remote' WHERE id=?`).run(runId)
    addEvent(runId, 'merge_error', { reason: 'no origin remote' })
    return escalate(runId, 'blocked_no_remote')
  }

  // A reviewed run merges exactly the commit its approval binds to — never a
  // tip that moved after the reviewer looked (server/review.mjs).
  const reviewed = run.review_platform && run.review_platform !== 'none'
  // Nothing approved yet — every path that reaches this point ("Merge now",
  // an escalation whose conflict dissolved, a restart) submits instead.
  if (reviewed && !run.review_approved_sha) {
    const cur = await tipOf(run)
    if (!cur) {
      addEvent(runId, 'merge_error', { reason: 'worktree gone' })
      return escalate(runId, 'merge_error')
    }
    const r = await (await import('./review.mjs')).submitForReview(run, repo, cur)
    if (!r.hold && run.status === 'running') await closeKept(runId, repo, r.mergeLine)
    return
  }
  const tip = reviewed ? run.review_approved_sha : await tipOf(run)
  if (!tip) {
    addEvent(runId, 'merge_error', { reason: 'worktree gone' })
    return escalate(runId, 'merge_error')
  }

  const wt = await integrationWorktree(repo)
  if (wt.error) {
    addEvent(runId, 'merge_error', { reason: wt.error })
    return escalate(runId, 'merge_error')
  }
  const dir = wt.dir

  await fetchThrottled(repo, Date.now())
  const co = await sh('git', ['-C', dir, 'checkout', '--detach', `origin/${repo.base_branch}`])
  if (!co.ok) {
    addEvent(runId, 'merge_error', { reason: (co.stderr || co.stdout).trim() })
    return escalate(runId, 'merge_error')
  }

  // Somebody merged this branch outside the hub: nothing to do, and saying so is
  // more honest than a second, empty merge commit.
  const already = await sh('git', ['-C', repo.path, 'merge-base', '--is-ancestor', tip,
    `origin/${repo.base_branch}`])
  if (already.ok) {
    await finishMerged(runId, tip, repo, { already: true })
    return
  }

  const beforeSha = (await sh('git', ['-C', dir, 'rev-parse', 'HEAD'])).stdout.trim()
  const title = run.title ?? shortId(runId)
  const merged = await sh('git', ['-C', dir,
    '-c', 'user.name=Freilauf', '-c', 'user.email=Freilauf@localhost',
    'merge', '--no-ff', '-m', `Merge run ${shortId(runId)}: ${title}\n\nFreilauf run ${runId}`, tip])
  if (!merged.ok) {
    await sh('git', ['-C', dir, 'merge', '--abort'])
    // The approved commit does not merge any more: whatever resolves it is new
    // code, and new code is reviewed again.
    if (reviewed) dropApproval(runId)
    return backToConflict(runId, repo, { tip, base: beforeSha, detail: [merged.stderr, merged.stdout].filter(Boolean).join('\n'), manual: opts.manual })
  }

  // The merge check runs on the MERGED result — that is the state that would
  // land, and the only one worth testing.
  const check = String(repo.merge_check ?? '').trim()
  if (check) {
    const outcome = await runMergeCheck(run, repo, check, dir)
    // The box was ticked and the check could not be put in a box: nothing is
    // merged and nobody is told a check passed. See runMergeCheck().
    if (outcome.refused) {
      await sh('git', ['-C', dir, 'reset', '--hard', `origin/${repo.base_branch}`])
      addEvent(runId, 'merge_error', { reason: outcome.refused })
      return escalate(runId, 'merge_error')
    }
    const r = outcome.r
    if (!r.ok) {
      const tail = [r.stdout, r.stderr].filter(Boolean).join('\n').split('\n').slice(-60).join('\n')
      await sh('git', ['-C', dir, 'reset', '--hard', `origin/${repo.base_branch}`])
      const next = nextAfterFailure(runId, opts.manual)
      setMergeFailure(runId, { why: 'check', tip, base: beforeSha, check, detail: tail.slice(-4000) })
      if (reviewed) dropApproval(runId)
      addEvent(runId, 'finish_check_failed', { tail: tail.slice(-4000) })
      if (next === 'ladder') return escalate(runId, 'retry_failed')
      if (next === 'nobody') return
      setFinishState(runId, 'check_failed')
      const fresh = getRun(runId)
      await deliver(fresh, fill(M4, {
        base: repo.base_branch, merge_check: check, output_tail: tail,
        report_file: reportFile(runId),
      }), 'internal', `check_failed:${tip}`)
      scheduleNext(fresh)
      return
    }
  }

  const push = await sh('git', ['-C', dir, 'push', 'origin', `HEAD:${repo.base_branch}`], { timeout: 180_000 })
  if (!push.ok) {
    // BOTH streams, not `stderr || stdout`. A pre-push hook that refuses a push
    // usually says WHY on stdout and leaves stderr to its own noise — measured
    // 2026-09-04: the operator's private-value guard rejected a push over one
    // line in a test file, and the recorded reason held nothing but three
    // unrelated shell warnings from the same hook. `merge_status` said
    // `blocked_error` with a reason that named no error, and finding the real
    // one took an hour of reading git by hand. The one place a blocked merge
    // gets explained must not drop half of the explanation.
    const err = [push.stderr, push.stdout].filter(Boolean).join('\n').trim()
    // Somebody was faster: fetch and try once more from the top. A second
    // rejection is treated as a conflict — the branch really does need work.
    if (/non-fast-forward|fetch first|rejected/i.test(err)) {
      if (!opts.retriedPush) {
        fetchedAt.delete(repo.id)
        return integrateOne(runId, { ...opts, retriedPush: true })
      }
      if (reviewed) dropApproval(runId)
      return backToConflict(runId, repo, { tip, base: beforeSha, detail: err, manual: opts.manual })
    }
    const n = (pushFails.get(runId) ?? 0) + 1
    pushFails.set(runId, n)
    // Both ENDS, not the first n characters: a hook's verdict is its last line
    // and its evidence is everything before it (failureExcerpt() carries the
    // two measurements). This is the one place a blocked merge is explained.
    addEvent(runId, 'merge_error', { reason: failureExcerpt(err), attempt: n })
    // A merge that cannot be pushed is not a merge. Throw it away rather than
    // leave a "merged, but only locally" state behind — origin is the truth.
    await sh('git', ['-C', dir, 'reset', '--hard', `origin/${repo.base_branch}`])
    if (n >= 5) { pushFails.delete(runId); pushRetry.delete(runId); return escalate(runId, 'merge_error') }
    // The wait is a DUE TIME that integrateTick() honours, never a timer of its
    // own. A `setTimeout(…, 60_000)` outlives the decision it was scheduled
    // under: the fifth failure escalates the run to a human, and the four
    // timers from the failures before it then walk the whole merge again —
    // measured on run 0c1fc610, where one broken pre-push hook produced 28 push
    // attempts, five `merge_blocked` escalations, five force-pushed backup
    // branches and five notifications about the same problem inside ten
    // minutes. The escalation above clears this entry, so nothing is left that
    // could resurrect a run a human has been called about.
    //
    // It is also what makes the wait a wait at all: the tick re-enqueues every
    // run still in `finish_state='merging'` on every 5-second pass, so before
    // this the five attempts collapsed into twenty seconds instead of the four
    // minutes the interval promises.
    pushRetry.set(runId, { at: Date.now() + PUSH_RETRY_MS, opts })
    return
  }
  pushFails.delete(runId)
  pushRetry.delete(runId)

  const mergedSha = (await sh('git', ['-C', dir, 'rev-parse', 'HEAD'])).stdout.trim()
  await finishMerged(runId, tip, repo, { mergedSha, beforeSha, dir })
}

/** An approval that can no longer be merged as it stands — the fix goes back to review. */
function dropApproval(runId) {
  db.prepare(`UPDATE runs SET review_approved_sha=NULL, review_state='open', merge_status='changes_requested' WHERE id=?`).run(runId)
  addEvent(runId, 'review_approval_dropped', {})
}

/**
 * A conflict found by the integrator puts the run back in front of its agent —
 * or, outside the gate, one step up the ladder. The dry run decides whether it
 * was a conflict at all: a refusing hook or a protected base branch ends here
 * too, and then git's own words are kept for the message.
 */
async function backToConflict(runId, repo, { tip: tried, base, detail, manual }) {
  const run = getRun(runId)
  const tip = await tipOf(run)
  const dry = tip ? await mergeDryRun(repo, tip) : { files: [] }
  setMergeFailure(runId, dry.conflict ? null : { why: 'git', tip: tried, base, detail: failureExcerpt(detail) })
  addEvent(runId, 'finish_conflict', { files: (dry.files ?? []).slice(0, 30), reason: 'merge conflict' })
  const next = nextAfterFailure(runId, manual)
  if (next === 'ladder') return escalate(runId, 'retry_failed')
  if (next === 'nobody') return
  setFinishState(runId, 'awaiting_merge')
  const fresh = getRun(runId)
  await deliver(fresh, fill(M2, {
    base: repo.base_branch, files: formatFiles(dry.files ?? []),
    report_file: reportFile(runId), landed_runs: await landedRuns(repo, fresh),
  }), 'internal', `awaiting_merge:${tip}:${(dry.files ?? []).join(',')}`)
  scheduleNext(fresh)
}

/**
 * The run's work is on the base branch. ONLY now is it done — that is the whole
 * point of this module — and only now does the operator hear about it, the other
 * agents of the repo learn that the base branch moved, and the flows fire.
 */
/**
 * A reviewed run whose review was merged ON ITS PLATFORM (server/review.mjs).
 * The same bookkeeping as the hub's own merge, read in the operator's
 * repository: what the merge commit changed, and who has to hear about it.
 */
export async function finishMergedExternally(runId, repo, { tip, mergedSha = null }) {
  if (!mergedSha) return finishMerged(runId, tip, repo, { already: true })
  return finishMerged(runId, tip, repo, { mergedSha, beforeSha: `${mergedSha}^1`, dir: repo.path })
}

async function finishMerged(runId, tip, repo, { mergedSha = null, beforeSha = null, dir = null, already = false } = {}) {
  const sha = mergedSha ?? tip
  // What this merge actually changed on the base branch. Computed once and
  // carried in the event: "main has moved" needs it to judge urgency, and the
  // flow trigger that reacts to a merge reads it from there.
  const files = (!already && dir && beforeSha && mergedSha)
    ? (await sh('git', ['-C', dir, 'diff', '--name-only', `${beforeSha}..${mergedSha}`]))
      .stdout.split('\n').map(x => x.trim()).filter(Boolean)
    : []
  // …and how many commits of the run's own came with it (merge commits not
  // counted) — the size of the work, for the deputy (server/report-context.mjs).
  // A git that did not answer is "unknown" (null), never "0 commits".
  let commits = null
  if (!already && dir && beforeSha && mergedSha) {
    const c = await sh('git', ['-C', dir, 'rev-list', '--count', '--no-merges', `${beforeSha}..${mergedSha}`])
    const n = c.ok && c.stdout.trim() !== '' ? Number(c.stdout.trim()) : NaN
    commits = Number.isInteger(n) ? n : null
  }
  // Read BEFORE the update: whether this integration belongs to a follow-up
  // report is a fact about the run as it stood when the merge started, and a
  // follow-up's run is 'done' on both sides of the update. A failed run whose
  // work is merged by hand ("Merge now") is deliberately NOT a follow-up — that
  // is why the column exists instead of a guess from the status.
  const followUp = !!getRun(runId)?.followup_open
  db.prepare(`UPDATE runs SET merge_status='merged', merged_sha=?, merged_at=datetime('now'),
              merge_failure=NULL, escalation=NULL, finish_state=NULL, status=CASE WHEN followup_open=1 THEN status ELSE 'done' END,
              ended_at=COALESCE(ended_at, datetime('now')) WHERE id=?`)
    .run(tip, runId)
  addEvent(runId, 'merged', already ? { already: true, sha: tip, files, followup: followUp } : { sha, files, commits, followup: followUp })
  nextCheckAt.delete(runId)
  lastTip.delete(runId)

  const run = getRun(runId)
  const line = `Merged into ${repo.base_branch}: ${String(tip).slice(0, 7)}`
  if (followUp) {
    // "FOLLOW-UP REPORT #n" instead of a second "Done" — and the flows fire
    // again, the merged ones included (reports.mjs, completeFollowUp).
    await completeFollowUp(runId, { mergeLine: line, merged: true })
  } else if (run.review_sha) {
    // A reviewed run said "done — in review" when it was submitted; this is
    // the second, separate piece of news.
    await notifyRun(runId, 'review_merged', `✅ Review approved and merged: "${run.title ?? shortId(runId)}" — ${line}${run.pr_url ? `\n${run.pr_url}` : ''}`, { dedupe: false })
  } else {
    await notifyRun(runId, 'done', doneText(run, run.report_md, line),
      { fileName: `report-${runId.slice(0, 8)}.md`, fileContent: run.report_detail_md ?? run.report_md ?? '' })
  }

  // A conflict run works FOR another run: the result counts for both, and the
  // original — which has been sitting in 'resolving' without a done message —
  // gets its own now.
  if (run.resolves_run_id) {
    const orig = getRun(run.resolves_run_id)
    if (orig) {
      db.prepare(`UPDATE runs SET merge_status='merged', merge_failure=NULL, escalation=NULL, merged_sha=?, merged_at=datetime('now') WHERE id=?`)
        .run(tip, orig.id)
      // The same payload the original would have carried had it merged itself:
      // whatever reads a merge — "main has moved", the flow trigger — must not
      // have to care which run happened to carry it over the line.
      addEvent(orig.id, 'merged', { sha: tip, files, by_resolver: runId, followup: !!orig.followup_open })
      closeMergeIncidents(orig.id)
      const fresh = getRun(orig.id)
      const origLine = `Merged into ${repo.base_branch}: ${String(tip).slice(0, 7)} (by conflict run ${shortId(runId)})`
      if (orig.followup_open) {
        await completeFollowUp(orig.id, { mergeLine: origLine, merged: true })
      } else {
        await notifyRun(orig.id, 'done', doneText(fresh, fresh.report_md, origLine),
          { fileName: `report-${orig.id.slice(0, 8)}.md`, fileContent: fresh.report_detail_md ?? fresh.report_md ?? '' })
      }
    }
  }
  closeMergeIncidents(runId)

  if (!already && mergedSha && dir) await notifyBaseMoved(repo, run, { files, mergedSha })

  // Flows see a run whose work really is on the base branch. (A follow-up's
  // merge was already dispatched by completeFollowUp; a second tick is idle.)
  import('./flows/triggers.mjs').then(m => m.flowsTick()).catch(e => console.error('[flows]', e.message))
}

function closeMergeIncidents(runId) {
  for (const v of openIncidentsOf(runId)) {
    if (v.typ === 'merge_blocked') dismissIncident(v.id, 'merged after all')
  }
}

// ------------------------------------------------------- "the base has moved"

/**
 * After every merge, tell the OTHER running agents of this repo — urgently when
 * the merge touched files they are working on too.
 *
 * Built into the hub rather than offered as a flow, deliberately: a flow would
 * have to be attached to every agent, and a forgotten attachment is invisible.
 *
 * Not to a run in 'waiting_help': a text typed into a session that is waiting for
 * a human's answer is read by the agent AS that answer — which is exactly why
 * the send route and the flow step switch such a run back to 'running' first.
 * Runs in the finish gate DO get it; an 'awaiting_merge' one needs it most.
 */
async function notifyBaseMoved(repo, mergedRun, { files, mergedSha }) {
  if (!repo.notify_running) return
  const changed = new Set(files ?? [])
  const targets = db.prepare(`SELECT * FROM runs WHERE repo_id=? AND status='running'
    AND tmux_session IS NOT NULL AND tmux_closed_at IS NULL AND id<>?`).all(repo.id, mergedRun.id)
  const ids = [], urgentIds = []
  for (const other of targets) {
    if (other.id === mergedRun.resolves_run_id) continue
    // A conflict run is a tool, not a colleague — it has exactly one job and a
    // notice about a moving base branch is noise inside it.
    if (isResolverRun(other)) continue
    const mine = await filesOfRun(other, repo)
    const overlap = [...changed].filter(f => mine.has(f))
    const text = overlap.length
      ? fill(M5A, {
        base: repo.base_branch, title: mergedRun.title ?? shortId(mergedRun.id),
        sha7: String(mergedSha).slice(0, 7), overlap_files: formatFiles(overlap),
      })
      : fill(M5B, {
        base: repo.base_branch, title: mergedRun.title ?? shortId(mergedRun.id),
        sha7: String(mergedSha).slice(0, 7), n: changed.size,
      })
    // sendHubMessage() directly and NOT actions.sendToRun(): the latter switches
    // a help call back to 'running', and this message is not an answer.
    const r = await sendHubMessage(other.tmux_session, text)
    if (!r.ok) continue
    ids.push(other.id)
    if (overlap.length) urgentIds.push(other.id)
    addEvent(other.id, 'main_moved', { sha: String(mergedSha).slice(0, 7), urgent: overlap.length > 0 })
  }
  if (ids.length) addEvent(mergedRun.id, 'main_moved_notified', { run_ids: ids, urgent_ids: urgentIds })
}

/** Which files a run has touched so far — committed since its base, plus uncommitted. */
async function filesOfRun(run, repo) {
  const out = new Set()
  if (!run.workdir_effective || !existsSync(run.workdir_effective)) return out
  if (run.base_sha) {
    const r = await runGit(run, ['diff', '--name-only', run.base_sha])
    if (r.ok) for (const f of r.stdout.split('\n').map(s => s.trim()).filter(Boolean)) out.add(f)
  }
  // A refused read adds nothing here: this list only decides how URGENTLY the
  // other running agents are told that the base branch moved, and an empty
  // answer degrades that to the ordinary note (§"main has moved").
  for (const f of (await dirtyFiles(run, repo)).files) out.add(f)
  return out
}

// ---------------------------------------------------------------- escalation

/**
 * The agent did not deliver. The run leaves the finish gate — its agent will not
 * do anything more — and what is still missing hangs on the merge_status from
 * here on.
 *
 * `resolver_failed` is the one reason that arrives for a run which is already
 * 'done': a conflict run worked for it and did not get there. The status steps
 * are skipped then, only the situation is judged again. `retry_failed` is the
 * escalation's own retry, or "Merge now", coming back without a merge.
 *
 * One escalation per run at a time, and one per cause: the same end arrives over
 * several paths, and a second pass would start a second conflict run or send a
 * second message. `runs.escalation` holds the reason until the outcome stands,
 * for resumeEscalations().
 */
export async function escalate(runId, reason, { resumed = false } = {}) {
  if (escalating.has(runId)) return
  escalating.add(runId)
  try { return await escalateOnce(runId, reason, resumed) } finally {
    escalating.delete(runId)
    db.prepare('UPDATE runs SET escalation=NULL WHERE id=? AND escalation IS NOT NULL').run(runId)
  }
}

async function escalateOnce(runId, reason, resumed) {
  const run = getRun(runId)
  if (!run) return
  const repo = getRepo(run.repo_id)
  if (!repo) return
  // 'merging' belongs to the integrator, and only to it: the agent's session
  // going away while the hub is pushing says nothing about the merge, and
  // pulling the run out from under the job would leave it half done.
  if (run.finish_state === 'merging' && reason === 'agent_gone') return
  // Both are said about a run in the gate. One that has left it was escalated
  // by somebody else while this call was on its way.
  if (['timeout', 'agent_gone'].includes(reason) && !run.finish_state && !resumed) return
  // A conflict run never gets a merge_status of its own beyond 'merged', never
  // an incident and above all never a conflict run: whatever went wrong here
  // counts against the ORIGINAL run's attempts.
  if (isResolverRun(run) && reason !== 'resolver_failed') {
    if (run.finish_state) {
      db.prepare(`UPDATE runs SET finish_state=NULL, status='done',
                  ended_at=COALESCE(ended_at, datetime('now')) WHERE id=?`).run(runId)
      addEvent(runId, 'finish_escalated', { reason })
    }
    nextCheckAt.delete(runId)
    return resolverEnded(run)
  }
  db.prepare('UPDATE runs SET escalation=? WHERE id=?').run(reason, runId)
  const wasWaiting = !!run.finish_state
  // In both cases the worktree was judged when the attempt that failed began.
  const judged = ['resolver_failed', 'retry_failed'].includes(reason)
  const dirt = await dirtyFiles(run, repo)
  // The escalation is the end of the ladder — there is nothing left to hold for,
  // so "could not tell" is treated as "there may be leftovers": the operator is
  // shown the block rather than being told the branch was clean. Naming nothing
  // and merging would be the one irreversible reading of an unread worktree.
  // A plain English literal, like every other text in this block: it travels
  // into a notification and into the agent's session, never into the UI.
  const dirty = dirt.unknown ? ['(the working copy could not be read — check it by hand)'] : dirt.files

  if (wasWaiting) {
    // A follow-up keeps the status the run already had: a 'failed' run whose
    // follow-up got stuck must not come out of it as 'done'.
    db.prepare(`UPDATE runs SET finish_state=NULL,
                status=CASE WHEN followup_open=1 THEN status ELSE 'done' END,
                ended_at=COALESCE(ended_at, datetime('now')) WHERE id=?`).run(runId)
    // The run really ended here, so what hangs on its end has to fire — the
    // ordinary 'done' path does this too.
    import('./flows/triggers.mjs').then(m => m.flowsTick()).catch(e => console.error('[flows]', e.message))
  }
  nextCheckAt.delete(runId)
  addEvent(runId, 'finish_escalated', { reason })

  if (reason === 'blocked_no_remote') {
    return blockRun(runId, repo, 'blocked_no_remote', fill(T_BLOCKED_ERROR, {
      branch: branchOf(run), base: repo.base_branch,
      reason: 'the repository has no origin remote — Freilauf never merges in the operator\'s checkout',
    }))
  }
  if (reason === 'merge_error') {
    const last = db.prepare(`SELECT payload FROM events WHERE run_id=? AND kind='merge_error' ORDER BY id DESC LIMIT 1`).get(runId)
    let why = 'git error'
    try { why = JSON.parse(last?.payload ?? '{}').reason ?? why } catch {}
    // …and the message the operator gets is excerpted the same way. It used to
    // keep the first 300 characters of a reason whose own first 300 characters
    // are git's "failed to push" — which the word `blocked_error` beside it had
    // already said. Six hundred, both ends, so the sentence that names the
    // cause travels to the phone rather than only to the detail page.
    return blockRun(runId, repo, 'blocked_error', fill(T_BLOCKED_ERROR, {
      branch: branchOf(run), base: repo.base_branch, reason: failureExcerpt(why, 600),
    }))
  }
  // A run that was told to keep its work on its branch is not merged because
  // its agent vanished: the setting says what happens to this branch, and an
  // escalation is not a licence to overrule it. Push it and be done.
  if (run.keep_on_branch && !dirty.length && !judged) {
    const ref = await backupBranch(runId)
    if (ref) {
      db.prepare(`UPDATE runs SET merge_status='kept_on_branch' WHERE id=?`).run(runId)
      addEvent(runId, 'branch_kept', { branch: ref })
      return
    }
    return blockRun(runId, repo, 'blocked_error', fill(T_BLOCKED_ERROR, {
      branch: branchOf(run), base: repo.base_branch, reason: 'the branch could not be pushed to origin',
    }))
  }
  if (dirty.length && !judged) {
    // NOTHING is merged, not even the committed part: half a run's work on the
    // base branch is the more expensive mistake, and the operator has three
    // one-click answers on the detail page.
    return blockRun(runId, repo, 'blocked_dirty', fill(T_BLOCKED_DIRTY, {
      timeout: repo.finish_timeout_min ?? 15, files: formatFiles(dirty),
      session: run.tmux_session ?? '?', resume_cmd: resumeCommand(run) ?? worktreeHint(run),
    }))
  }
  return tryResolver(runId, repo, reason)
}

function branchOf(run) {
  return run.branch_reported || run.branch_expected || `run ${shortId(run.id)}`
}
function worktreeHint(run) {
  return `no resume for this coding agent; the worktree is at ${run.workdir_effective ?? '?'}`
}

/**
 * A conflict (or a red merge check) gets a conflict run — up to
 * repos.merge_max_attempts of them. The loop guard sits here and nowhere else:
 * a conflict run that fails itself counts against the ORIGINAL run's attempts,
 * so no conflict run can ever start a conflict run, and the merge itself is
 * tried again only where retryWorthwhile() says so.
 */
async function tryResolver(runId, repo, reason) {
  const run = getRun(runId)
  const origId = run.resolves_run_id ?? runId
  const orig = getRun(origId)
  if (!orig) return

  // Maybe it merges by itself now: the base branch may have moved on in a way
  // that dissolves the conflict, and asking is two git calls.
  const tip = await tipOf(run)
  if (!tip) return blockNoTip(orig, repo)
  await fetchThrottled(repo, Date.now())
  const dry = await mergeDryRun(repo, tip)
  if (!dry.error && !dry.conflict) {
    const failure = mergeFailure(run)
    const base = (await sh('git', ['-C', repo.path, 'rev-parse', `origin/${repo.base_branch}`])).stdout.trim()
    const check = String(repo.merge_check ?? '').trim()
    if (retryWorthwhile(failure, { tip, base, check, reason })) {
      db.prepare(`UPDATE runs SET merge_status='merging', finish_state='merging', escalation=NULL WHERE id=?`).run(runId)
      addEvent(runId, 'finish_clean', { after: reason })
      enqueueIntegration(runId)
      return
    }
    // Nothing for a conflict run to resolve: git or a hook said no.
    if (failure?.why === 'git') return blockUnresolved(orig, repo)
  }

  if (!resolverSetup().harness) return blockUnresolved(orig, repo, NO_RESOLVER)
  if ((orig.merge_attempts ?? 0) >= Math.max(0, repo.merge_max_attempts ?? 2)) return blockUnresolved(orig, repo)

  // The outcome stands with this line: whatever is left to do, the tick does too.
  db.prepare(`UPDATE runs SET merge_status='resolving', resolver_run_id=NULL, escalation=NULL WHERE id=?`).run(origId)
  addEvent(origId, 'resolver_pending', { reason })
  await startWaitingResolvers()
}

const NO_RESOLVER = 'No conflict resolver configured (Settings → Merge).'

/** The commits cannot be read — no merge, no conflict run, nothing to wait for. */
function blockNoTip(orig, repo) {
  const reason = `the run's commits cannot be read (its worktree: ${orig.workdir_effective ?? '?'})`
  addEvent(orig.id, 'merge_error', { reason })
  return blockRun(orig.id, repo, 'blocked_error', fill(T_BLOCKED_NO_TIP, { branch: branchOf(orig), base: repo.base_branch, reason }))
}

/**
 * The end of the ladder, in the words of what is really in the way: conflicting
 * files, a red merge check, or git's own refusal. `note` is one more line for
 * the operator (no resolver configured, its setup unusable).
 */
async function blockUnresolved(orig, repo, note = '') {
  const attempts = orig.merge_attempts ?? 0
  const branch = branchOf(orig), base = repo.base_branch
  const resume_cmd = resumeCommand(orig) ?? worktreeHint(orig)
  const tail = note ? `\n${note}` : ''
  const { conflict, files } = await conflictOf(repo, orig)
  const failure = conflict ? null : mergeFailure(orig)
  if (failure?.why === 'check') {
    // The detail page reads its "why" from this event (mergeBlockReason()).
    addEvent(orig.id, 'merge_error', { reason: `the merge check failed on the merged result:\n$ ${failure.check}\n${failure.detail}` })
    return blockRun(orig.id, repo, 'blocked_error', fill(T_BLOCKED_CHECK, {
      branch, base, attempts, resume_cmd, merge_check: failure.check, output_tail: failureExcerpt(failure.detail, 600),
    }) + tail, `merge check red: ${failure.check}`)
  }
  if (failure?.why === 'git') {
    addEvent(orig.id, 'merge_error', { reason: failure.detail })
    return blockRun(orig.id, repo, 'blocked_error', fill(T_BLOCKED_ERROR, {
      branch, base, reason: failureExcerpt(failure.detail, 600),
    }) + tail)
  }
  // The conflict is the original's; its last conflict run may have resolved it
  // and stood at a red check instead.
  const last = mergeFailure(db.prepare(`SELECT merge_failure FROM runs WHERE resolves_run_id=? ORDER BY rowid DESC LIMIT 1`).get(orig.id))
  const lastCheck = last?.why === 'check'
    ? `\nThe last conflict run merged cleanly, but the merge check failed on its result:\n  $ ${last.check}\n${failureExcerpt(last.detail, 600)}` : ''
  return blockRun(orig.id, repo, 'blocked_conflict', fill(T_BLOCKED_CONFLICT, {
    branch, base, attempts, files: formatFiles(files), resume_cmd,
  }) + lastCheck + tail)
}

async function conflictOf(repo, run) {
  const tip = await tipOf(run)
  const dry = tip ? await mergeDryRun(repo, tip) : {}
  return { conflict: !!dry.conflict, files: dry.files ?? [] }
}

/**
 * The whole "needs a human" step: status, backup, incident, notification.
 *
 * The backup comes first and on purpose: a run whose work did not reach the base
 * branch is exactly the run whose commits would otherwise live on this disk
 * alone. Uncommitted files cannot be saved this way, and the message says so
 * rather than letting the word "backed up" cover more than it does.
 *
 * The incident pages nobody itself (`noNotify`): the message below says the same
 * thing with the reason in it, and ten minutes later a second one would follow.
 */
async function blockRun(runId, repo, status, text, evidence = '') {
  // Marked here as well: a conflict run that cannot start blocks outside escalate().
  db.prepare(`UPDATE runs SET merge_status=?, escalation=COALESCE(escalation, 'retry_failed') WHERE id=?`).run(status, runId)
  addEvent(runId, 'merge_blocked', { status })
  const ref = await backupBranch(runId)
  await reportIncident(runId, {
    typ: 'merge_blocked', quelle: 'integrate', schwere: 'rot', noNotify: true,
    beleg: `${status}: ${branchOf(getRun(runId))} → ${repo.base_branch}${evidence ? ` (${evidence})` : ''}`,
  })
  // Never deduplicated: a run blocked once, merged by hand, and blocked again
  // on a FOLLOW-UP is blocked twice, and the second time is news too.
  await notifyRun(runId, 'merge_blocked', fill(text, {
    backup: ref ? `\nCommitted part backed up as origin/${ref}; the uncommitted files exist only in the worktree.` : '',
  }), { dedupe: false })
  // A blocked follow-up leaves the gate here. The block was just announced, so
  // the follow-up itself stays quiet — but its flows fire, like at any end.
  if (getRun(runId)?.followup_open) {
    await completeFollowUp(runId, { mergeLine: `Not merged (${status})`, merged: false, notify: false })
  }
  db.prepare('UPDATE runs SET escalation=NULL WHERE id=?').run(runId)
}

// ------------------------------------------------------------- conflict runs

/** The saved setup of the conflict resolver (Settings → Merge). */
export function resolverSetup() {
  return {
    harness: getSetting('merge_resolver_harness') || '',
    provider: getSetting('merge_resolver_provider') || '',
    orProvider: getSetting('merge_resolver_or_provider') || '',
    orRouting: (() => { try { return JSON.parse(getSetting('merge_resolver_or_routing') || '') ?? null } catch { return null } })(),
    model: getSetting('merge_resolver_model') || '',
    effort: getSetting('merge_resolver_effort') || '',
    skills: getSetting('merge_resolver_skills') || null,
    prompt: getSetting('merge_resolver_prompt') || '',
  }
}

/**
 * Start the conflict runs that are waiting for a slot — oldest first, at most
 * repos.conflict_parallel per repo at a time. One is the sensible default for a
 * small repository where every task touches the same files: parallel resolvers
 * there invalidate each other and only the first one's work survives.
 */
async function startWaitingResolvers() {
  const waiting = db.prepare(`SELECT id FROM runs WHERE merge_status='resolving' AND resolver_run_id IS NULL
    ORDER BY started_at`).all()
  for (const { id } of waiting) {
    // Read again: starting the one before it takes a while.
    const orig = getRun(id)
    if (orig?.merge_status !== 'resolving' || orig.resolver_run_id) continue
    const repo = getRepo(orig.repo_id)
    if (!repo) continue
    const busy = db.prepare(`SELECT count(*) c FROM runs WHERE repo_id=? AND resolves_run_id IS NOT NULL
      AND status IN ('running','waiting_help')`).get(repo.id).c
    if (busy >= Math.max(1, repo.conflict_parallel ?? 1)) continue
    await startResolver(orig, repo)
  }
}

/**
 * A conflict run is a NORMAL single run: same start path, same budget gate, same
 * watcher, same finish gate. The only thing special about it is where it works.
 *
 * It gets a branch of its OWN (`resolve/<short id of the original>`), never the
 * original's: git grants a branch to exactly one worktree, and the original's
 * worktree holds it — taking it away under a session that may still be standing
 * is the trap AGENTS.md warns about. A fresh branch at the same tip has the same
 * content and costs nothing.
 */
async function startResolver(orig, repo) {
  // Starting one takes longer than a tick, and until it stands the original
  // still reads as "waiting for its conflict run".
  if (startingResolver.has(orig.id)) return
  startingResolver.add(orig.id)
  try { return await startResolverOnce(orig, repo) } finally { startingResolver.delete(orig.id) }
}

async function startResolverOnce(orig, repo) {
  const setup = resolverSetup()
  if (!setup.harness) return blockUnresolved(orig, repo, NO_RESOLVER)
  const { runDefFromForm } = await import('./run-def.mjs')
  const { setupToFormBody } = await import('./run-def.mjs')
  const { startRun } = await import('./scheduler.mjs')

  const source = orig.resolver_run_id ? getRun(orig.resolver_run_id) : null
  const tipRun = source && await tipOf(source) ? source : orig
  const tip = await tipOf(tipRun)
  if (!tip) return blockNoTip(orig, repo)

  const attempt = (orig.merge_attempts ?? 0) + 1
  const branch = `resolve/${shortId(orig.id)}${attempt > 1 ? `-${attempt}` : ''}`
  const made = await sh('git', ['-C', repo.path, 'branch', branch, tip])
  if (!made.ok && !/already exists/i.test(made.stderr)) {
    addEvent(orig.id, 'merge_error', { reason: `branch ${branch}: ${made.stderr.trim()}` })
    return blockRun(orig.id, repo, 'blocked_error', fill(T_BLOCKED_ERROR, {
      branch, base: repo.base_branch, reason: made.stderr.trim().slice(0, 300),
    }))
  }

  const { conflict, files } = await conflictOf(repo, tipRun)
  const check = String(repo.merge_check ?? '').trim()
  // From the record: escalate() has already cleared `finish_state`.
  const failure = conflict ? null : mergeFailure(tipRun)
  const red = failure?.why === 'check' ? failure : null
  const prompt = fill(P_CONFLICT, {
    branch, base: repo.base_branch,
    orig_title: orig.title ?? shortId(orig.id), orig_id: orig.id,
    reason: red
      ? `git merges it without a conflict, but the merge check "${red.check}" failed on the merged result (output below). The cause may lie outside this branch`
      : 'merge conflict',
    files: formatFiles(files) + (red ? `\n${red.detail}` : ''),
    check_line: check ? `Run the merge check and make it pass: \`${check}\`` : 'Run the project\'s tests if it has any.',
    orig_report: truncateReport(orig),
    landed_runs: await landedRuns(repo, orig),
    resolver_extra: setup.prompt.trim()
      ? `\n--- Operator's instructions for conflict runs ---\n${setup.prompt.trim()}` : '',
  })

  const problems = []
  const def = await runDefFromForm({
    ...setupToFormBody(setup),
    prompt,
    branch_mode: 'fest',
    branch_pattern: branch,
    expected_minutes: '30',
    repo_id: String(repo.id),
  }, problems)
  if (problems.length) {
    // A stored setup the run form would refuse is not a resolver — say so once
    // instead of retrying it on every tick.
    addEvent(orig.id, 'merge_error', { reason: `resolver setup: ${problems.join(' · ')}` })
    return blockUnresolved(orig, repo, `The conflict resolver's setup is not usable: ${problems.join(' · ')}`)
  }
  def.flows = null
  // A conflict run carries the original's work to the base branch, so under
  // code review it is reviewed like the original would have been.
  if (orig.review_platform && orig.review_platform !== 'none') def.review = 'on'

  const title = `Resolve conflicts: ${orig.title ?? shortId(orig.id)}`.slice(0, TITLE_MAX)
  const r = await startRun(def, { repoId: repo.id, title })
  if (!r.ok || !r.runId) {
    addEvent(orig.id, 'merge_error', { reason: r.error ?? 'resolver start failed' })
    return blockRun(orig.id, repo, 'blocked_error', fill(T_BLOCKED_ERROR, {
      branch, base: repo.base_branch, reason: String(r.error ?? 'resolver start failed').slice(0, 300),
    }))
  }
  markAsResolver(r.runId, orig.id)
  db.prepare(`UPDATE runs SET resolver_run_id=?, merge_attempts=merge_attempts+1,
              merge_status='resolving' WHERE id=?`).run(r.runId, orig.id)
  addEvent(orig.id, 'resolver_started', { run_id: r.runId, branch, attempt })
  await notifyRun(orig.id, 'resolving', fill(red ? T_RESOLVING_CHECK : T_RESOLVING, {
    title: orig.title ?? shortId(orig.id), base: repo.base_branch,
    resolver_short: shortId(r.runId), branch, attempt,
    max: Math.max(0, repo.merge_max_attempts ?? 2),
  }))
}

/**
 * Stamp a fresh run as the integrator's tool. Both dispatch flags are set HERE
 * and not when it ends: a flow must not fire for a run nobody asked for, and
 * those flags are exactly what the triggers poll on. The merge of a conflict run
 * belongs to the run it worked FOR — `dispatchMerges()` skips it for the same
 * reason, so the two sides agree rather than depend on each other.
 */
function markAsResolver(runId, origId) {
  db.prepare(`UPDATE runs SET resolves_run_id=?, flows=NULL,
              flow_dispatched=1, merge_dispatched=1 WHERE id=?`).run(origId, runId)
}

/** The original's report as context — capped, and saying so where it was cut. The DETAILED version is the useful one for a resolver; the short report falls back. */
export function truncateReport(run, max = 20 * 1024) {
  const text = String(run.report_detail_md ?? run.report_md ?? '')
  if (text.length <= max) return text || '(no report)'
  const file = run.report_detail_md ? 'report-detail.md' : 'report.md'
  return text.slice(0, max) + `\n[… truncated by Freilauf, full report: ${join(RUNS_DIR, run.id, file)}]`
}

/**
 * A conflict run that ended without delivering. Not silently 'nothing': the
 * original would then hang in 'resolving' forever. Either the branch merges by
 * itself by now, or the next attempt is due.
 *
 * Its end arrives more than once (the assessment of the ended run, the tick's
 * search), so it counts only while the original is still waiting for THIS run:
 * a late second word would block it twice, or overrule an operator who skipped.
 */
export async function resolverEnded(resolverRun) {
  const origId = resolverRun.resolves_run_id
  if (!origId) return
  const orig = getRun(origId)
  if (orig?.merge_status !== 'resolving' || orig.resolver_run_id !== resolverRun.id) return
  await escalate(origId, 'resolver_failed')
}

// ------------------------------------------------- failed / aborted: assess

/**
 * What a run that did NOT end with 'done' left behind. Two git calls, and no
 * merge under any circumstance: whether a failed run's work is wanted is a
 * human's decision, and the detail page has the buttons for it.
 * Returns the status, or null when there is nothing to judge.
 *
 * `keepWhenEmpty` is for the one caller that asks a SECOND time — a follow-up
 * commission that was given up (reports.mjs, `abandonFollowUp`). There an empty
 * answer means "the follow-up added nothing", which is not a verdict about the
 * run at all: writing 'nothing' over a `merged` would take the run's own record
 * of where its work went away from it.
 */
export async function assessUnmerged(runId, { keepWhenEmpty = false } = {}) {
  const run = getRun(runId)
  if (!run) return null
  const repo = getRepo(run.repo_id)
  if (!hubMerges(repo) || !run.worktree || !existsSync(run.worktree)) return null
  // A conflict run leaves nothing behind that is anybody's decision: it either
  // delivered or the original needs another answer.
  if (isResolverRun(run)) { await resolverEnded(run); return null }
  // What this run still wants merged is measured from the last point at which
  // the hub ITSELF put its work on origin — `merged_sha` where there is one,
  // the worktree's own start otherwise. For a first attempt the two are the
  // same (nothing has been merged yet), which is why this read the start alone
  // for as long as only first attempts asked. After a merge they are not, and
  // `base_sha` would count every commit the hub has already pushed a second
  // time. It is the same reference `wantsTurnEndFollowUp()` compares a tip
  // against, for the same question.
  const since = run.merged_sha ?? run.base_sha
  if (!since) return null
  const dirt = await dirtyFiles(run, repo)
  const r = await runGit(run, ['rev-list', '--count', `${since}..HEAD`])
  const commits = r.ok ? Number(r.stdout.trim()) || 0 : 0
  // "Could not tell" counts as leftovers here. This assessment decides whether
  // the operator is shown a run's remains at all, and 'nothing' is the one
  // answer that makes them invisible — never the right reading of a worktree
  // nobody managed to look at. The event says which of the two it was.
  const dirtyCount = dirt.unknown ? 1 : dirt.files.length
  const status = classifyUnmerged({ commits, dirty: dirtyCount })
  if (keepWhenEmpty && status === 'nothing') return null
  db.prepare('UPDATE runs SET merge_status=? WHERE id=?').run(status, runId)
  addEvent(runId, 'merge_assessed', { status, commits, dirty: dirtyCount, dirty_unknown: dirt.unknown || undefined })
  // Commits nobody merged are commits that must not live on one disk alone.
  if (['unmerged_commits', 'unmerged_both'].includes(status)) await backupBranch(runId)
  return { status, commits, dirty: dirtyCount, dirtyUnknown: dirt.unknown }
}

/** The paragraph that belongs under a failed/aborted notification. */
export function assessText(run, assessment) {
  if (!assessment) return ''
  const body = fill(T_ASSESS[assessment.status] ?? '', { n: assessment.commits, m: assessment.dirty })
  const resume = resumeCommand(run)
  const tail = resume
    ? `Resume the session: ${resume}`
    : `This coding agent's session cannot be resumed; the worktree is at ${run.workdir_effective ?? '?'}.`
  return `${body}\n${tail}`
}

// ---------------------------------------------------------------- resume

/**
 * The shell command a human continues this run's session with — a plugin
 * capability (`resumeCommand(run)`), because only the plugin knows how its CLI
 * names a session. null where the CLI has no answer.
 */
export function resumeCommand(run) {
  try { return getHarness(run?.harness)?.resumeCommand?.(run) ?? null } catch { return null }
}

// ------------------------------------------------------------- manual actions

/**
 * "Merge now" / "Commit leftovers & merge" / "Discard leftovers & merge" from the
 * detail page. An explicit click bypasses the attempt limit — the operator has
 * decided — but still counts, so the history stays honest.
 */
export async function mergeByHand(runId, leftovers = null) {
  const run = getRun(runId)
  if (!run) return { ok: false, error: t('api.unknown_run') }
  const repo = getRepo(run.repo_id)
  if (!repo) return { ok: false, error: t('api.unknown_repo') }
  addEvent(runId, 'merge_manual', { action: leftovers ? `${leftovers}+merge` : 'merge' })
  // The operator has decided: nothing a restart left half done is resumed on top.
  db.prepare('UPDATE runs SET escalation=NULL WHERE id=?').run(runId)

  // The rescue path, all four of it through the seam: this WRITES in the run's
  // working copy, which is the one place where running host git against an
  // agent-written `.git` would be command execution rather than a display fact.
  // `hostFallback: 'masked'` on all four: these WRITE in the run's working copy,
  // and on a sandboxed clone whose container is gone the plain host fallback is
  // refused by design — a tracked `.gitattributes` naming a `filter.<n>.clean`
  // driver still fires on `status`, `add -A` and `diff HEAD` under the ordinary
  // hardened flags (measured). Masking renames the clone's `.git/config` aside
  // for the duration of the call, which was measured inert against exactly these
  // commands. It is the operator's explicit click, and it has to happen
  // somewhere.
  const rescue = { hostFallback: 'masked' }
  if (leftovers === 'commit') {
    await runGit(run, ['add', '-A'], rescue)
    // This is the AGENT's worktree, not the operator's checkout — committing
    // here is the hub tidying up after its own run, which is why it is allowed.
    await runGit(run, ['-c', 'user.name=Freilauf', '-c', 'user.email=Freilauf@localhost',
      'commit', '-m', `Leftover changes from run ${shortId(runId)}, committed by Freilauf on the operator's request`], rescue)
  } else if (leftovers === 'discard') {
    await runGit(run, ['checkout', '--', '.'], rescue)
    await runGit(run, ['clean', '-fd'], rescue)
  }

  const dirt = await dirtyFiles(run, repo)
  // Not knowing is not permission. "Merge now" is deliberate, but it is a
  // decision about work the operator was shown — and here nobody was shown
  // anything, so the answer is a readable refusal rather than a merge.
  if (dirt.unknown) {
    db.prepare(`UPDATE runs SET merge_status='blocked_dirty' WHERE id=?`).run(runId)
    return { ok: false, error: t('sandbox.lifecycle.dirt_unknown') }
  }
  if (dirt.files.length) {
    db.prepare(`UPDATE runs SET merge_status='blocked_dirty' WHERE id=?`).run(runId)
    return { ok: false, error: t('merge.err_still_dirty') }
  }
  // A branch that was deliberately kept can still be integrated later — the
  // ordinary way, dry run and all. `keep_on_branch` describes what happened
  // automatically at the end of the run, not a verdict for all time.
  db.prepare('UPDATE runs SET keep_on_branch=0 WHERE id=?').run(runId)
  const tip = await tipOf(run)
  // Unreadable is not empty: the commits exist, and "nothing to merge" would hide them.
  if (!tip) return { ok: false, error: t('merge.err_no_tip') }
  if (tip === run.base_sha) {
    db.prepare(`UPDATE runs SET merge_status='nothing' WHERE id=?`).run(runId)
    return { ok: true, nothing: true }
  }
  await fetchThrottled(repo, Date.now())
  const dry = await mergeDryRun(repo, tip)
  if (dry.conflict) {
    db.prepare(`UPDATE runs SET merge_status='resolving', resolver_run_id=NULL WHERE id=?`).run(runId)
    const setup = resolverSetup()
    if (!setup.harness) {
      db.prepare(`UPDATE runs SET merge_status='blocked_conflict' WHERE id=?`).run(runId)
      return { ok: false, error: t('merge.err_no_resolver') }
    }
    await startResolver(getRun(runId), repo)
    return { ok: true, resolving: true }
  }
  if (dry.error) return { ok: false, error: dry.error }
  enqueueIntegration(runId, { manual: true })
  return { ok: true, merging: true }
}

/** "Skip merge": the operator has decided this one stays where it is. */
export function skipMerge(runId) {
  db.prepare(`UPDATE runs SET merge_status='skipped_by_operator', escalation=NULL WHERE id=?`).run(runId)
  addEvent(runId, 'merge_manual', { action: 'skip' })
  for (const v of openIncidentsOf(runId)) {
    if (v.typ === 'merge_blocked') dismissIncident(v.id, 'skipped by the operator')
  }
}

/** Retry clears every trace of the integration — the run starts over. */
export function resetIntegration(runId) {
  db.prepare(`UPDATE runs SET finish_state=NULL, finish_started_at=NULL, merge_status=NULL, merge_failure=NULL, escalation=NULL,
              merged_sha=NULL, merged_at=NULL, resolver_run_id=NULL, followup_open=0 WHERE id=?`).run(runId)
  nextCheckAt.delete(runId)
  lastTip.delete(runId)
  lastMessage.delete(runId)
  pushFails.delete(runId)
  pushRetry.delete(runId)
}
