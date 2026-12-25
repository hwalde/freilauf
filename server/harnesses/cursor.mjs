// Freilauf — coding agent plugin: cursor (cursor-agent CLI).
//
// cursor runs like claude only on its subscription: no provider, no --effort.
// The ~200 flat model IDs are base × effort level × fast, already multiplied
// out — the effort level is PART of the model ID ('claude-opus-5-xhigh'), and
// the ID goes out verbatim, exactly as `cursor-agent models` printed it. An
// assembled ID could simply not exist.
import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { HTTP_5XX } from './patterns.mjs'
import { transcriptPath } from '../cursor-transcript.mjs'
import { runCli, cliFailure } from './cli-llm.mjs'
import { env } from '../env.mjs'

const execFileAsync = promisify(execFile)

/**
 * Where the CLI may keep its login, in the order they are asked. Since December
 * 2026 `cursor-agent` is Grok Build and writes `~/.grok/auth.json`; an older one
 * wrote `~/.config/cursor/auth.json`, which the update leaves behind.
 * FREILAUF_CURSOR_AUTH replaces both: it is the suites' fence.
 */
const authFiles = (home = homedir()) => env('CURSOR_AUTH') ? [env('CURSOR_AUTH')]
  : [join(process.env.GROK_HOME || join(home, '.grok'), 'auth.json'), join(home, '.config/cursor/auth.json')]

/**
 * `{ token, refreshToken, writtenAtMs, expiresAtMs }` from the first store that
 * holds a CURSOR login, or null. By content, not by existence: Grok keeps logins
 * of other kinds in the same file, and one of those must not hide the old store.
 * The tokens never leave this file except into a sandboxed run's own home.
 */
export function readCursorLogin(files = authFiles()) {
  for (const file of files) {
    try {
      const o = JSON.parse(readFileSync(file, 'utf8'))
      const s = o?.['cursor::session']
      const token = s?.key ?? o?.accessToken
      if (!token) continue
      const expires = Date.parse(s?.expires_at ?? '')
      return { token, refreshToken: s?.refresh_token ?? o?.refreshToken ?? null, writtenAtMs: statSync(file).mtimeMs,
        expiresAtMs: Number.isFinite(expires) ? expires : null }
    } catch { /* missing or unreadable: the next one */ }
  }
  return null
}
const API = () => env('CURSOR_API') ?? 'https://api2.cursor.sh'

function cents(v) {
  if (v == null || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? Math.round(n) : null
}

function usd(c) {
  return c == null ? null : c / 100
}

function round1(n) {
  if (n == null || n === '' || !Number.isFinite(Number(n))) return null
  return Math.round(Number(n) * 10) / 10
}

/** The percentage in one of Cursor's own sentences, or null when it has none. */
export function pctFromCursorMessage(text) {
  if (text == null || text === '') return null
  const m = String(text).match(/(\d+(?:\.\d+)?)\s*%/)
  return m ? round1(m[1]) : null
}

/**
 * The free credit Cursor granted the account (GetCreditGrantsBalance), or null
 * when there is none or the endpoint stays silent. Named models keep running on
 * it after the API pool reads 100 %, so without it the panel says "used up"
 * about an account that still answers.
 */
export function cursorCredit(grants) {
  const totalC = cents(grants?.totalCents)
  // A zero may be left out of the answer; the used amount then says the same.
  const usedC = cents(grants?.usedCents)
  const leftC = cents(grants?.creditBalanceCents) ?? (totalC != null && usedC != null ? totalC - usedC : null)
  if (!grants?.hasCreditGrants || !totalC || leftC == null) return null
  const left = Math.min(Math.max(0, leftC), totalC)
  return {
    credit_total_usd: usd(totalC),
    credit_remaining_usd: usd(left),
    credit_pct: round1((1 - left / totalC) * 100),
  }
}

/**
 * Turn GetCurrentPeriodUsage (+ aggregation fallback, + credit grants) into
 * the panel's shape. Pure, so it can be tested without talking to
 * api2.cursor.sh.
 *
 * The account has two pools, and the payload three percentages:
 *
 *   - `autoPercentUsed`: Cursor's own models (Auto, Composer, Grok).
 *   - `apiPercentUsed`: named third-party models.
 *   - `totalPercentUsed`: the weighted mean of the two, NOT a pool. Cursor's
 *     `autoModelSelectedDisplayMessage` ("4% of your included total usage")
 *     quotes this one: with the API pool full and Auto untouched it says 4 %,
 *     so that sentence must never be shown as the Auto pool's figure.
 *
 * `namedModelSelectedDisplayMessage` does quote its own pool and stays the
 * first source for the API figure. Dollars (`includedSpend` / `limit`) reach
 * 100 % of the plan's price while calls still go through; they stay in the
 * tooltip and are the bar only when the payload carries no percentage.
 *
 * proto3 omits zeros: `remaining` missing while includedSpend equals
 * limit means 0 remaining, not "unknown".
 */
export function cursorPeriodUsage({ period, agg, profile, grants, includedFallback = 20 } = {}) {
  if (!profile && !agg && !period) return null
  const plan = period?.planUsage ?? null
  const limitC = cents(plan?.limit)
  const includedC = cents(plan?.includedSpend)
  const bonusC = cents(plan?.bonusSpend)
  const totalC = cents(plan?.totalSpend) ?? cents(agg?.totalCostCents)
  const remainingC = cents(plan?.remaining)

  let included = usd(limitC)
  let estimated = false
  if (included == null) {
    included = Number(includedFallback) || 20
    estimated = true
  }
  const includedCents = included == null ? null : Math.round(included * 100)

  let spentC = includedC
  if (spentC == null && remainingC != null && includedCents != null) {
    spentC = Math.max(0, includedCents - remainingC)
  }
  if (spentC == null && totalC != null && bonusC != null) {
    spentC = Math.max(0, totalC - bonusC)
  }
  if (spentC == null) spentC = totalC

  let remainC = remainingC
  if (remainC == null && spentC != null && includedCents != null) {
    remainC = Math.max(0, includedCents - spentC)
  }

  const dollarPct = spentC != null && includedCents
    ? Math.min(100, Math.round((spentC / includedCents) * 1000) / 10)
    : null
  const apiPct = pctFromCursorMessage(period?.namedModelSelectedDisplayMessage) ?? round1(plan?.apiPercentUsed)
  const autoPct = round1(plan?.autoPercentUsed)
  const totalPct = round1(plan?.totalPercentUsed) ?? pctFromCursorMessage(period?.autoModelSelectedDisplayMessage)
  const spending = autoPct != null || apiPct != null
    ? Math.max(autoPct ?? 0, apiPct ?? 0)
    : totalPct
  const endMs = Number(period?.billingCycleEnd)
  return {
    kind: 'cursor',
    plan: profile?.membershipType ?? profile?.individualMembershipType ?? null,
    spent_usd: usd(spentC),
    included_usd: included,
    ...(estimated ? { included_estimated: true } : {}),
    ...(bonusC ? { bonus_usd: usd(bonusC) } : {}),
    remaining_usd: usd(remainC),
    auto_pct: autoPct,
    api_pct: apiPct,
    total_pct: totalPct,
    ...cursorCredit(grants),
    pct: spending ?? dollarPct,
    cycle_end: Number.isFinite(endMs) && endMs > 0 ? new Date(endMs).toISOString() : null,
  }
}

const plugin = {
  id: 'cursor',
  label: 'Cursor CLI',
  bin: 'cursor-agent',
  installHint: 'curl https://cursor.com/install -fsS | bash   (then: cursor-agent login)',
  sessionTag: 'cu-',         // tmux sessions: fl-cu-<name>

  /**
   * How bin/fl-start calls this CLI (see claude.mjs for why the built-in `case`
   * in that script, not this block, is what a cursor run is launched from).
   *
   * The prompt is a POSITIONAL argument after `--`, never `-p`: `-p/--print`
   * prints and exits, so the tmux session would be gone immediately. `--trust`
   * is mandatory — without it the TUI hangs on "Do you trust the contents of
   * this directory?". Both measured, both load-bearing.
   */
  launch: {
    promptMode: 'argv',
    args: ['--force', '--trust', { when: 'model', args: ['--model', '{model}'] }, '--', '{prompt}'],
    interactiveArgs: ['--force', '--trust', { when: 'model', args: ['--model', '{model}'] }],
    // The resume form (fl-start --resume): `--resume <chat id>` with the
    // prompt as the next turn; the chat id is read out of the transcript
    // (resumeId below). Measured end to end through fl-start (2026.09.02):
    // the code word from the first turn came back, and the SAME transcript
    // file grew — so the watcher's activity and end-of-turn sources keep
    // reading the file they already read.
    resume: ['--force', '--trust', { when: 'model', args: ['--model', '{model}'] }, '--resume', '{resume_id}', '--', '{prompt}'],
  },

  subscription: true,
  providers: [],
  keyFreeProviders: [],

  // cursor talks to api2.cursor.sh — there is no open endpoint one could ping
  // without authentication. Better no pulse than an invented one: null means
  // explicitly "not monitored", not "healthy".
  pulseId: () => null,
  pulseTargets: {},

  /**
   * The turn end IS the end of the run. cursor's TUI stays standing after the
   * work is done ('→ Add a follow-up'), so the pane never dies and the last
   * safety net every other harness has does not exist here. Without this flag a
   * cursor run whose agent forgot `fl-report done` stood on 'running' FOREVER —
   * and since a single run with the start mode "when no other run of this repo
   * is going" waits for exactly that, one forgotten report blocked the whole
   * queue behind it (observed 2026-08-25: four runs, among them the one meant to
   * fix this).
   *
   * reports.mjs closes the run on `_turn_end` when this is set — but only from
   * status 'running': a `fl-report help` puts the run on 'waiting_help' and the
   * agent ends its turn exactly as it should while waiting for the answer.
   */
  turnEndsRun: true,

  /**
   * Did this hook fire for a subagent? A subagent's Task turn ends in
   * `subagentStop`, but a turn it wakes up for by itself — a background command
   * of its finished — ends in the plain `stop` entry (measured with 2.0.25).
   * Only the payload's `transcript_path` tells: a subagent's lies in the
   * `subagents` directory of the conversation it belongs to.
   */
  subagentHook: (body) => /\/agent-transcripts\/[^/]+\/subagents\//.test(String(body?.transcript_path ?? '')),

  /**
   * What a turn end leaves running (docs/plugins.md). Grok Build's own `Stop`
   * names every background command, monitor, subagent and scheduled prompt it
   * will wake the agent for; a process the agent detached itself (`nohup … &`)
   * is not among them, and nothing wakes it for one. The same event fires when
   * the session shuts down, with another `reason`: that is no turn end. A CLI
   * before Grok Build sends neither field and stays "nothing pending".
   */
  pendingWork(body) {
    if (body?.reason && body.reason !== 'end_turn') return null
    return Array.isArray(body?.background) ? body.background : []
  },

  /**
   * Hook files the hub writes into the worktree before the start (runner.mjs).
   * cursor reads <workspace>/.cursor/hooks.json; the format is one flat list of
   * { command } objects per event — NOT claude's { matcher, hooks: [...] } shape.
   *
   * 'stop' fires when the agent finishes its turn while the session stays alive
   * (measured with 2026.08.11-e8db854: payload status "completed", and the
   * session's environment — FL_RUN_ID included — is inherited, which is what
   * makes fl-report work from here at all). 'sessionEnd' is the second net for
   * the case where the process really exits; it detaches with setsid because a
   * hook a dying process takes down with it reports nothing (the lesson from
   * claude's StopFailure).
   *
   * 'beforeSubmitPrompt' is the agent's attention (docs/plugins.md,
   * "Attention"): measured with 2026.08.25 and 2.0.25 (Grok Build), it fires for
   * the launch prompt and for every follow-up typed into the TUI at "→ Add a
   * follow-up", with the whole prompt in its payload, and the stop hook then
   * fires again at the end of that turn. A message sent while the agent works is
   * queued and fires it when its own turn starts, minutes later if need be. A
   * hook that prints nothing lets the prompt through.
   *
   * `.grok/hooks/freilauf.json` is Grok Build's own format, and only its `Stop`
   * carries what `pendingWork` reads. Both files name the SAME command on
   * purpose: Grok then skips the cursor entry and the turn end arrives once
   * (measured with 2.0.25), while an older cursor-agent reads only the first
   * file. It also reaches a repository that brings its own `.cursor/hooks.json`.
   *
   * `task_complete` announces the one turn no payload does: a command that ends
   * DURING a turn is listed no more at its end, and Grok wakes the agent for it
   * right after. Only an agent that collected the result in that turn is not
   * woken; `idle_prompt`, a minute after the last turn, says so.
   */
  hookFiles({ flReport }) {
    const cmd = (...args) => `${flReport} ${args.join(' ')}`
    // Grok kills a Notification hook after 5 s by default; fl-report may wait 10 s for the hub before it
    // falls back to the inbox, and a lost `_task_end` closes the run too early.
    const native = (...args) => [{ type: 'command', command: cmd(...args), timeout: 30 }]
    return [{
      path: '.cursor/hooks.json',
      content: JSON.stringify({
        version: 1,
        hooks: {
          beforeSubmitPrompt: [{ command: cmd('_working', 'prompt') }],
          stop: [{ command: cmd('_turn_end') }],
          sessionEnd: [{ command: `setsid -f ${cmd('_exit')} >/dev/null 2>&1` }],
        },
      }, null, 2) + '\n',
    }, {
      path: '.grok/hooks/freilauf.json',
      ignored: true,
      content: JSON.stringify({ hooks: {
        Stop: [{ hooks: native('_turn_end') }],
        Notification: [
          { matcher: 'task_complete', hooks: native('_task_end') },
          { matcher: 'idle_prompt', hooks: native('_settled') },
        ],
      } }, null, 2) + '\n',
    }, {
      // The agent commits with `git add -A`; neither file may travel with it. (Where
      // the repository brings this very file, it decides, and the hook can.)
      path: '.grok/hooks/.gitignore',
      ignored: true,
      content: '/freilauf.json\n/.gitignore\n',
    }]
  },

  /** How the hub learns whether this agent works or waits — see `hookFiles`. */
  attention: { source: 'hookFiles', note: 'beforeSubmitPrompt → _working prompt, stop/Stop → _turn_end' },

  /**
   * Extra prompt lines for this harness (runner.mjs appends them to the platform
   * rules). cursor is the harness that lost the most runs to a missing report,
   * so it gets told twice and concretely: the summary it prints into the TUI is
   * not a report, and the call has to happen inside the turn — after the turn
   * there is nothing left to call from.
   */
  promptRules: [
    'You are running as `cursor-agent` under Freilauf, and your turn ending is what ends this run.',
    'The platform closes the run the moment you stop, so the `fl-report done --file {report_file}`',
    'call below has to be your LAST tool call, inside this same turn — afterwards there is nothing',
    'left to call it from. A summary printed into the chat is not a report: nobody reads the TUI.',
    '`fl-report` is an ordinary program on PATH; run it with your shell tool like any other command.',
    'One exception: while a background command of your own is still running, ending your turn keeps the',
    'run open, and you are woken when the command is over. Stop dev servers before you report.',
  ].join('\n'),

  /**
   * Where cursor looks for agent skills. Read out of the CLI itself
   * (`src/utils/skill-path-utils.ts` in the bundle), which carries the search
   * list verbatim: `.cursor/skills`, `.claude/skills`, `.codex/skills`,
   * `.grok/skills`, `.agents/skills` — each of them both under `$HOME` and
   * inside the workspace, plus the bundled `.cursor/skills-cursor` that
   * belongs to cursor and is deliberately NOT listed here.
   *
   * `.claude/skills` is marked `thirdParty` in that list and is gated on
   * `thirdPartyExtensibilityEnabled`, which defaults to on and has no local
   * switch — the same mechanism that also loads `CLAUDE.md` and
   * `.claude/agents`. Its own directory comes first so a machine with only
   * cursor on it gets the native one.
   */
  skills: {
    user: ['~/.cursor/skills', '~/.claude/skills', '~/.agents/skills'],
    project: ['.cursor/skills', '.claude/skills', '.agents/skills'],
  },

  /**
   * Running cursor inside the Freilauf sandbox (docs/plugins.md, "The sandbox
   * declaration"; SANDBOX.md).
   */
  sandbox: {
    supported: true,

    // Version pin: MEASURED on this machine on 2026-09-05, before this machine
    // had a container runtime — the rules were read out of this very build
    // (see SANDBOX.md).
    image: { dockerfile: 'sandbox/images/cursor.Dockerfile', args: { CURSOR_VERSION: '2026.09.02-c22c1a3' } },

    // Cursor's own enterprise network list
    // (https://cursor.com/docs/enterprise/network-configuration).
    //
    // READ AGAINST `hostGlobMatch()`, not transcribed. That page carries three
    // lists — a recommended wildcard set (`*.cursor.sh`, `*.cursor-cdn.com`,
    // `*.cursorapi.com`), an SSL-inspection exclusion set, and an enumerated
    // fallback "if your firewall mandates granular subdomain allowlists without
    // wildcards" — and this declaration is the granular one. In presets.mjs a
    // bare domain means THAT host and nothing else, so wherever the vendor's own
    // granular list names subdomains of an entry, the entry has to be dotted or
    // the subdomains would be denied by a line that reads as if it allowed them
    // (the failure measured on opencode's `models.opencode.ai`, 2026-09-05).
    // Three entries earn the dot, and only those three:
    //
    //   `.api5.cursor.sh`         the vendor's NAL section names six more —
    //                             agent, agentn, agent.us, agentn.us,
    //                             agent.global, agentn.global — of which this
    //                             list carried exactly one.
    //   `.authentication.cursor.sh`  `prod.authentication.cursor.sh` is listed
    //                             next to the apex.
    //   `.cursor-cdn.com`         the wildcard list says `*.cursor-cdn.com`; a
    //                             CDN that serves only its apex is not one.
    //
    // The rest stay bare because the vendor enumerates them as leaves and
    // nothing under them is documented or resolves [measured 2026-09-05:
    // no subdomain of `downloads.cursor.com` or `marketplace.cursorapi.com`].
    // `*.gcpp.cursor.sh` stays a subdomain-only wildcard: `gcpp.cursor.sh`
    // itself does not resolve.
    domains: [
      'api2.cursor.sh',
      'api3.cursor.sh',
      'api4.cursor.sh',
      '.api5.cursor.sh',
      'repo42.cursor.sh',
      '*.gcpp.cursor.sh',
      '.authentication.cursor.sh',
      'marketplace.cursorapi.com',
      'downloads.cursor.com',
      '.cursor-cdn.com',
    ],

    // No cursor-specific auto-update or telemetry switch is documented; the
    // vendor-neutral one is, and the image is what pins the CLI either way.
    env: { DO_NOT_TRACK: '1' },

    /**
     * `CURSOR_API_KEY` is cursor's documented credential and is passed as a
     * variable. Deliberately **no `injection`**: which header cursor sends it
     * in is nowhere established, and an injection aimed at the wrong header
     * would strip the key from every request while the run looked like a
     * provider outage. §7.8 says the same in one line — for cursor, `env` with
     * the API key is the reliable mode.
     */
    credentials: [{ key: 'api_key', envKeys: ['CURSOR_API_KEY'] }],

    // What the hub reads back: the transcript is cursor's only activity source
    // AND the channel `finishByTurnEnd()` works from, and its directory name is
    // the id `resumeId()` answers with. cursor keeps state under TWO roots —
    // the transcripts under `~/.cursor` (or `$CURSOR_DATA_DIR`), the token
    // under `~/.config/cursor` [measured, §11a.4] — so the seed and the read
    // are two different paths, and only the read is state.
    stateDirs: ['.cursor/projects'],

    /**
     * `--sandbox disabled`, and the reason is the reason the whole feature
     * exists once rather than twice: cursor's own sandbox falls back to
     * bubblewrap, and nested bubblewrap fails inside an unprivileged container
     * (§2.4 measured the failure on the host already). Nested Landlock would be
     * harmless but adds nothing the container does not already do, and cursor's
     * "shall I run this outside the sandbox?" prompt is one `--force` answers
     * anyway. Two boundaries are not stronger than one.
     */
    launchOverrides: () => ({ sandbox: 'disabled' }),

    /**
     * The per-run home: cursor's own token file, and nothing else — always in
     * the shape and place of the CLI the image pins, which predates Grok Build.
     *
     * `~/.cursor/cli-config.json` is named in §7.7 as well and is deliberately
     * left out: §3.4 establishes the KEYS it holds (`sandbox.mode`,
     * `sandbox.networkAccess`) but not the values, and the switch this run
     * needs is already made on the command line, where the vocabulary
     * (`enabled|disabled`) IS documented. A guessed value in a config file
     * would be a run that refuses to start for a reason nothing names.
     */
    seedHome({ spec = {} } = {}) {
      if (spec.secrets?.mode === 'inject') return []
      const login = readCursorLogin()
      // No login on the host: the run authenticates with CURSOR_API_KEY.
      if (!login) return []
      const content = JSON.stringify({ accessToken: login.token,
        ...(login.refreshToken ? { refreshToken: login.refreshToken } : {}) })
      return [{ path: '.config/cursor/auth.json', content, mode: 0o600 }]
    },
  },

  // cursor has NO hook for API errors (its hook enum knows beforeShellExecution,
  // afterFileEdit, stop, sessionEnd, beforeSubmitPrompt — nothing for a failed
  // call), so the log scan and the screen (`screens` below) are the only sources.
  // 'Cannot use this model' is cursor's loud rejection of an unknown model ID; it
  // comes right at start and is a safe hit.
  logPatterns: [
    // First: a subagent's refusal says "Rate limited: "You've hit your usage limit …".
    { typ: 'billing_error', re: /(^\W*|rate limited:\W*)You['’]ve hit your usage limit\b/i },
    { typ: 'rate_limit', re: /rate.?limit|\b429\b|too many requests|usage limit reached|out of (requests|credits)/i },
    { typ: 'auth_error', re: /\b(401|403)\b|not (logged in|authenticated)|unauthori[sz]ed|please run .?cursor-agent login|choose a sign-in method|invalid api key/i },
    { typ: 'billing_error', re: /\b402\b|insufficient (credits|funds)|billing|subscription (expired|required)|hard limit/i },
    { typ: 'model_error', re: /Cannot use this model/i },
    { typ: 'provider_error', re: new RegExp(`${HTTP_5XX.source}|overloaded|unavailable|connection (error|refused|closed)|ECONNRE|ETIMEDOUT|fetch failed|stream (error|disconnected)`, 'i') },
  ],

  /**
   * The dialogs Grok Build stops at (measured with 2.0.21 and 2.0.25). It paints
   * the whole screen and prints no line, so `logPatterns` never sees them.
   *
   * The usage limit is `billing_error`, not `rate_limit`: it lasts until the
   * monthly cycle ends, and every way out before that (a spend limit, a bigger
   * plan, another model) is a person's decision. Waiting and retrying are not.
   */
  screens: [
    { typ: 'billing_error', frame: /┃/, without: /[╭╰]─/, lines: [
      /┃\s+You['’]ve hit your usage limit\b/i,
      /┃\s+1 \(.\) \S/,
      /┃\s+↑\/↓ navigate/,
    ] },
    { typ: 'auth_error', without: /[╭╰]─/, lines: [/^\s+Choose a sign-in method\s*$/i, /^\s+(▶ )?Sign in with /i, /^\s*Select ↑\/↓/] },
  ],

  /**
   * The included amount of the running period.
   *
   * Cursor documents it NOWHERE (the pricing page says only "a set amount of
   * model usage") and its public APIs are admin-only, so the account's own
   * dashboard endpoint is the one source — and it has no contract. This field
   * is the fallback for when it stays silent, and it is a plain setting rather
   * than a gate field because the usage PANEL reads it too: a number the bar
   * measures against does not belong behind a budget-gate switch.
   */
  settings: [
    { key: 'included_usd', settingKey: 'cursor_included_usd', type: 'number', default: 20, min: 0, step: 1, labelKey: 'settings.cursor_included', hintKey: 'settings.cursor_included_hint' },
  ],

  // Deliberately no `gate`: Cursor refuses a call itself when nothing is left,
  // and no figure it reports predicts that — a full API pool goes on running on
  // granted credit.

  /**
   * cursor can answer the hub's own small questions on its subscription.
   *
   * `--mode ask` is the only way to make cursor-agent read-only, and `--trust`
   * is mandatory: without it the CLI sits at "Do you trust the contents of this
   * directory?" and nothing happens at all. There is no schema flag and no
   * system-prompt flag, hence `schema: 'prompt'` and the system text folded
   * into the prompt.
   */
  llm: {
    schema: 'prompt',
    overhead: true,
    async models() { return plugin.fetchModels() },
    async complete(ctx, req = {}) {
      const prompt = req.system ? `${req.system}\n\n${req.prompt ?? ''}` : String(req.prompt ?? '')
      const args = ['-p', '--output-format', 'json']
      if (req.model) args.push('--model', String(req.model))
      args.push('--trust', '--mode', 'ask', prompt)
      const r = await runCli('cursor-agent', args, { timeoutMs: req.timeoutMs ?? 180_000 })
      let j = null
      try { j = JSON.parse(r.stdout.trim()) } catch { /* handled below */ }
      // cursor is the one of the four that reports on STDERR — the others all
      // keep their complaint in the stream the answer comes on.
      if (r.code !== 0 || !j) throw cliFailure('cursor-agent', r, String(r.stderr || '').trim() || null)
      const text = typeof j.result === 'string' ? j.result : JSON.stringify(j.result ?? '')
      return { text, usage: j.usage ?? null, raw: j }
    },
  },

  /**
   * Model list. The single authoritative source is `cursor-agent models`: the
   * list is ACCOUNT-BOUND (it comes from the server, not the binary), and the
   * CLI names exactly this list when rejecting an unknown model.
   *
   * Line format: '<id> - <display name>', and since Grok Build '  - <id>' with
   * '*' for the default and no display name. IDs ending in '-fast' are cursor's
   * fast mode (more expensive) — they sort last and are marked, the normal case
   * is the variant without. 'auto - Auto (default)' is part of the list and is
   * therefore a valid --model value like any other; cursor then routes to its
   * own models (composer/vega/grok), which draw on the Cursor-models pool of
   * the included usage instead of the third-party one.
   */
  async fetchModels() {
    const { stdout } = await execFileAsync('cursor-agent', ['models'], { timeout: 30_000 })
    const models = []
    for (const line of stdout.split('\n')) {
      // The header ('Available models') and the tip at the end have no ' - '
      // or no ID shape; both fall out of this pattern by themselves.
      const m = line.trim().match(/^([A-Za-z0-9][\w.\-]*)\s+-\s+(.+)$/)
        ?? line.match(/^\s+[-*]\s+([A-Za-z0-9][\w.\-]*)(?:\s+\(default\))?\s*$/)
      if (!m) continue
      const [, id, name = id] = m
      models.push({
        id, name,
        ctx: /\b1M\b/.test(name) ? 1_000_000 : null,
        tools: true,
        fast: id.endsWith('-fast'),
        auto: id === 'auto' || id === 'default',
      })
    }
    if (!models.length) throw new Error('cursor-agent models returned no models')
    // 'auto' first: it is cursor's own default and the only entry that does not
    // name a model — between 200 sorted IDs it would otherwise disappear.
    return models.sort((a, b) => (b.auto - a.auto) || (a.fast - b.fast) || a.id.localeCompare(b.id))
  },

  /**
   * No effort field: cursor-agent has no --effort. The level is part of the
   * model ID, i.e. already decided with the model choice. An extra dropdown
   * could only produce an ID that does not exist.
   */
  async effortOptions() {
    return { stufen: null, hinweisKey: 'effort.cursor_in_id' }
  },

  /**
   * `cursor-agent --resume [chatId]` (measured against the CLI's own --help).
   * The chat id is the transcript's directory name — the same file the hub reads
   * for activity and for the end of a turn, so no second source is needed.
   * Without a transcript there is no id, and then there is no command either.
   */
  resumeCommand(run) {
    const id = this.resumeId(run)
    if (!id || !run?.workdir_effective) return null
    return `cd ${run.workdir_effective} && cursor-agent --resume ${id}`
  },

  /**
   * The chat id the hub resumes with (runner.mjs, resumeRun): the transcript
   * file's basename. `null` when there is no transcript — then there is
   * nothing to continue, and a fresh agent takes over, handed the run's whole
   * record (runner.mjs, handoverPrompt).
   */
  resumeId(run) {
    const path = transcriptPath(run)
    return path ? path.split('/').pop().replace(/\.jsonl$/, '') : null
  },

  /**
   * The transcript capability (docs/plugins.md): the tail of this run's own
   * transcript — the file `resumeId()` names. `null` without one; the hub then
   * falls back to the screen. Lazy import — the plugin rule.
   */
  async transcript(run, { tail = 40 } = {}) {
    const path = transcriptPath(run)
    if (!path) return null
    const { readTailBytes } = await import('../transcript.mjs')
    const { messagesFromJsonl } = await import('../cursor-transcript.mjs')
    const { text, truncated } = readTailBytes(path)
    const messages = messagesFromJsonl(text, { truncated })
    return messages.length ? { source: 'transcript', messages: messages.slice(-Math.max(1, tail)) } : null
  },

  /** CLI arguments for fl-start: --model with a verbatim ID from `cursor-agent models`, and the hook switch. */
  modelArgs(run, _ctx = null) {
    // Grok Build runs the entries of `.cursor/hooks.json` only with this switch,
    // and without them the hub never learns that a turn ended (measured with
    // 2.0.25). An older cursor-agent ignores the variable.
    const args = ['--env', 'GROK_CURSOR_HOOK_ENTRIES=1']
    if (run.model) args.push('--model', run.model)
    return { args, fehlt: [] }
  },

  /** When the login store was last written and until when it holds. Never the token. */
  loginState() {
    const l = readCursorLogin()
    return l && { present: true, writtenAtMs: l.writtenAtMs, expiresAtMs: l.expiresAtMs }
  },

  /**
   * Subscription usage via the CLI's own token (readCursorLogin above):
   *   - auth/full_stripe_profile                  → plan ("pro", …)
   *   - DashboardService/GetCurrentPeriodUsage    → included amount, included
   *     spend (not totalSpend — that one also holds bonusSpend) and billing
   *     cycle of the running period, all in CENTS ('limit': 2000 on Pro)
   *   - DashboardService/GetAggregatedUsageEvents → total of the period, used
   *     only as the fallback when the period endpoint answers nothing
   *
   * Cursor documents no included amount anywhere (the pricing page says only
   * "a set amount of model usage", Pro+/Ultra are "3x/20x Pro limits"), and the
   * public APIs are admin-only — GetCurrentPeriodUsage is the endpoint the
   * account itself answers, and the one the community's usage extensions read.
   * It is internal and has no contract: when it fails, included_usd stays null
   * and usage.mjs falls back to the configured amount.
   */
  async usage(ctx = null) {
    const token = readCursorLogin()?.token
    if (!token) return null
    const headers = { Authorization: `Bearer ${token}`, 'content-type': 'application/json' }
    const get = (path, init) => fetch(`${API()}${path}`, { headers, signal: AbortSignal.timeout(12_000), ...init })
      .then(r => (r.ok ? r.json() : null)).catch(() => null)
    const post = (path) => get(path, { method: 'POST', body: '{}' })
    const [profile, agg, period, grants] = await Promise.all([
      get('/auth/full_stripe_profile'),
      post('/aiserver.v1.DashboardService/GetAggregatedUsageEvents'),
      post('/aiserver.v1.DashboardService/GetCurrentPeriodUsage'),
      post('/aiserver.v1.DashboardService/GetCreditGrantsBalance'),
    ])
    return cursorPeriodUsage({
      period, agg, profile, grants,
      includedFallback: Number(ctx?.setting?.('included_usd', 20)) || 20,
    })
  },
}

export default plugin
