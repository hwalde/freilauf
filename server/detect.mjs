// Freilauf — detection of rate limits and provider failures from text. Pure
// logic: no database, no filesystem — everything here is testable with fixed
// inputs.
//
// Why this is needed at all: on a rate limit or provider outage the agent
// itself can no longer report — without an API there is no tool call, so no
// fl-report. The platform has to see it from the outside. There are four
// sources, the first two unambiguous, the log only a suspicion:
//
//   hook        claude 'StopFailure' (delivers a fixed error enum), opencode
//               plugin 'session.error'. hermes has NO hook for API errors —
//               its 'post_api_request' only fires after a SUCCESSFUL response.
//   transcript  claude transcript (JSONL) with isApiErrorMessage:true + error:<enum>
//   log         pipe-pane capture of the tmux session (all harnesses). Raw,
//               with ANSI control codes, menu text and redraws — hence
//               per-harness patterns (defined in the harness plugins) and an
//               assessment whether the hit is really a problem.
//   screen      what the pane shows right now, for a CLI that stops at a dialog
//               (`screens` in the harness plugins). A full-screen TUI paints cells
//               instead of printing lines, so its log has next to no line to scan.
import { HARNESS_PLUGINS } from './harnesses/index.mjs'
import { HTTP_5XX, SANDBOX_PATTERNS } from './harnesses/patterns.mjs'
import { parseDbUtc } from './util.mjs'

/** Incident types. Anything else would be guesswork — better 'unbekannt' than wrong. */
export const INCIDENT_TYPES = ['rate_limit', 'provider_error', 'auth_error', 'billing_error', 'model_error',
  // Not a provider problem at all: the hub could not get a finished run's work
  // onto the base branch (server/integrate.mjs). It sits in the same table
  // because it answers the same question — is anything waiting for me?
  'merge_blocked',
  // The sandbox (SANDBOX.md). Two of them, and they are two
  // because they ask two different things of the reader: the proxy turned a
  // host away (maybe exactly as the policy intended — `sandbox_blocked`), and
  // the AGENT said it needs something it cannot reach (`sandbox_access`, which
  // nobody but a human can answer). The container runtime going silent is the
  // `tmux_unreachable` twin and belongs in the same table for the same reason.
  'sandbox_blocked', 'sandbox_access', 'docker_unreachable',
  'unbekannt']

/**
 * Claude's StopFailure enum (as of 2.1.241, read from the binary) → our
 * incident type. Exactly the same enum appears in the transcript under 'error'.
 */
const CLAUDE_ENUM = {
  rate_limit: 'rate_limit',
  overloaded: 'provider_error',
  server_error: 'provider_error',
  authentication_failed: 'auth_error',
  oauth_org_not_allowed: 'auth_error',
  account_on_hold: 'billing_error',
  billing_error: 'billing_error',
  model_not_found: 'model_error',
  invalid_request: 'model_error',
  max_output_tokens: null,   // not a provider problem, the agent keeps running
  unknown: 'unbekannt',
}
export function typeFromClaudeError(enumValue) {
  const v = CLAUDE_ENUM[String(enumValue ?? '')]
  return v === undefined ? 'unbekannt' : v
}

/**
 * Is this error report just the agent's process being stopped?
 *
 * An error hook fires while the process dies, and the hub is very often the one
 * killing it — the retention pass closing an idle session, the kill route, a
 * flow's `kill_run`, archiving. opencode's `session.error` then reports the
 * bare word "Aborted", and until this existed that opened a RED incident: the
 * hub called a human about its own cleanup. Measured on run c532df45 — the
 * retention pass closed the session at 02:14:32, the incident was opened in the
 * same second, the `aborted {"source":"retention"}` event followed ten seconds
 * later, and because a red incident on an aborted run never resolves by itself
 * ("that is WHY the run did not come through") it was still asking for hands
 * two days later.
 *
 * The end of the run is recorded anyway — `aborted`, `tmux_closed`,
 * `pane_died` — so nothing is lost by not also filing it as a provider fault.
 * Narrow on purpose, like every pattern in this module: only the shapes that
 * say "stopped", never a message that merely CONTAINS one of those words next
 * to a real error.
 */
export function isSessionStopped(text) {
  return /^\s*(the (operation|request) was )?abort(ed|error)?\.?\s*$/i.test(String(text ?? ''))
    || /^\s*(sigterm|sigkill|sigint|canceled|cancelled|killed)\.?\s*$/i.test(String(text ?? ''))
}

/**
 * Free text (opencode plugin, log line) → type. The order is deliberate: auth
 * and billing before rate limit, otherwise "402 … rate" would be misfiled.
 *
 * The billing branch also carries the wordings a spend cap is refused with,
 * and they are here because they were MEASURED costing an operator a night.
 * On 2026-09-04 four opencode runs hit the OpenRouter key's daily credit cap
 * within 22 minutes and got back
 *
 *     "This request requires more credits, or fewer max_tokens. You requested
 *      up to 32000 tokens, but can only afford 20932 … adjust the key's daily
 *      limit"
 *     "Prompt tokens limit exceeded: 365512 > 344659 … adjust the key's daily
 *      limit"
 *
 * Neither says "402", "billing", "insufficient credits" or "credit balance",
 * so both fell through to `unbekannt` — which renders as "API error" and,
 * because `unbekannt` is not in HUMAN_TYPES, files under "Noticed, nothing to
 * do: the hub carried on by itself (deferred, retried, or the agent simply
 * kept working)". The hub had carried on with none of those: run 98d81463 had
 * burned $72.66, stopped dead at the first refusal and stood in `running` for
 * eight hours. `incidents.needs_you_hint` names credits in its first three
 * words for exactly this case.
 */
export function typeFromText(text) {
  const t = String(text ?? '')
  if (/\b(401|403)\b|authentication|unauthori[sz]ed|invalid (api )?key|api key (is )?(invalid|missing)|please run \/login|oauth/i.test(t)) return 'auth_error'
  // Before the rate limit below, which also matches "usage limit". A free tier that
  // is used up does not pass by retrying; measured wording of opencode Zen:
  // "Free usage limit reached. Free models work in OpenCode …"
  if (/free usage (limit reached|exceeded)|free[.-]limit|key limit exceeded/i.test(t)) return 'billing_error'
  if (/\b402\b|billing|insufficient (credits|funds|balance)|credit balance|account (is )?on hold|payment/i.test(t)) return 'billing_error'
  // Narrow like every pattern in this module: each alternative names money or
  // the key's own spend cap, never a bare "limit".
  if (/(requires|needs|add) more credits|can only afford|out of credits|adjust the key'?s? (daily |weekly |monthly )?limit|set a spend limit/i.test(t)) return 'billing_error'
  if (/\b429\b|rate.?limit|too many requests|usage limit|hit your (session|usage|weekly|daily)? ?limit|quota exceeded|resource.?exhausted/i.test(t)) return 'rate_limit'
  if (/model (not found|does not exist)|unknown model|no such model|not a valid model/i.test(t)) return 'model_error'
  if (HTTP_5XX.test(t) || /ProviderHeaderTimeoutError|A Timeout Occurred|\bprovider\.[a-z-]+|overload|unavailable|no endpoints|stream error|AI_APICallError|ECONNRE|ENOTFOUND|ETIMEDOUT|socket (hang up|connection was closed)|fetch failed|upstream|provider error|temporarily/i.test(t)) return 'provider_error'
  return 'unbekannt'
}

/** Strip ANSI CSI, OSC (window titles) and CR; \r redraws become lines. */
export function terminalText(s) {
  return String(s ?? '')
    .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '')     // OSC … BEL / ST
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')            // CSI
    .replace(/\x1b[@-Z\\-_]/g, '')                         // single ESC sequences
    .replace(/\r\n?/g, '\n')
}

/**
 * Per-harness patterns come from the coding agent plugins (logPatterns) —
 * adding a harness means adding a plugin file, nothing here. Each pattern set
 * is deliberately NARROW: better one case fewer than a menu line raising an
 * alarm ("Upgrade to Max for higher rate limits" once landed in the DB as a
 * rate limit on a production run).
 */
const MUSTER = Object.fromEntries(
  Object.values(HARNESS_PLUGINS).map(p => [p.id, p.logPatterns ?? []]))

/**
 * Lines that contain hits but are NOT errors. This collects what has already
 * misfired in practice — plus the obvious relatives.
 */

/**
 * "This line is about the hub's own code, not about the hub's own trouble."
 *
 * Pulled out under its own name because the SANDBOX family below cannot use it
 * as it stands: the built-in proxy's 403 body begins with the word Freilauf, so
 * an exception matching that word would silently swallow the one message the
 * whole escalation path hangs on. The sandbox variant therefore names files and
 * documents instead of the product.
 */
const OUR_OWN_CODE = /freilauf|cc-hub|detect\.mjs|incidents?\b|test\/(unit|e2e)/i

const EXCEPTIONS = [
  /upgrade to max/i,                       // Claude command menu: "/upgrade … higher rate limits"
  /\/(upgrade|usage|usage-credits|status|help)\b/,  // menu lines with slash command
  /^\s*[│|]?\s*(rate|usage) limit(s)?\s*[│|]?\s*$/i, // bare heading (e.g. /usage table)
  /\bgrep\b|\brg\b|\bsed\b|\bawk\b/,        // the agent itself searches for the word
  // Work on exactly this code. Case-insensitive since a capital "Incidents:"
  // (the hub's own section heading, scrolling through the agent's terminal)
  // slipped past the lowercase version and landed in the DB as a rate limit.
  OUR_OWN_CODE,
  /\b(describe|it|test|expect)\(/,          // test code
  /retry_after|retryAfter|rateLimit[A-Z]|rate_limit_hits|RATE_LIMIT/, // identifiers in source
  // A call with a quoted/bracketed argument list is source code, not output —
  // the error text sits INSIDE a string literal. This repo's own test lines
  // (`scanLines('cursor', ['API Error: 503', …])`) scrolled through a
  // claude run's terminal and opened two red incidents on it. No real harness
  // error message has this shape: they print `API Error: 529 {…}`,
  // `upstream connection error (503)`, `Retrying in 12.0s (…)`.
  /\w+\(\s*['"`\[]/,
  // A line that REPORTS a detection is not one. The e2e suite's own output
  // ('✓ cursor: … and "Cannot use this model" is detected') opened a
  // "Model unavailable" incident on the run that was executing that suite.
  /^[✓✔✗✘×]\s/,
  /\b(is|are) (detected|recognized|reported)\b/i,
  // cursor's TUI status line: braille spinner, activity, token count. The
  // number is a count, not a status code — '555 tokens' is not a 5xx.
  /^[⠀-⣿\s]*[\w ]{0,24}\s\d[\d.,]*\s*k? ?tokens?\b/i,
]

/**
 * The exception list for the SANDBOX family (§7.12.1). Everything the ordinary
 * one carries except the product name — see OUR_OWN_CODE — plus the three
 * shapes in which this repository writes its own errno vocabulary down. All
 * three were adversarial cases before they were exceptions:
 *
 *   `EROFS` in backticks   SANDBOX.md lists the whole family in one prose line.
 *   a JSON key line        lang/*.json carries `sandbox.proxy.denied`, which IS
 *                          the 403 body — an agent editing the translations
 *                          prints the very sentence the pattern hunts for.
 *   `re: /…/` and `\bX\b`  patterns.mjs and this file, read out loud by an agent
 *                          working on exactly this feature.
 */
const SANDBOX_EXCEPTIONS = [
  ...EXCEPTIONS.filter(a => a !== OUR_OWN_CODE),
  /cc-hub|detect\.mjs|patterns\.mjs|watcher\.mjs|SANDBOX(_RESEARCH)?\.md|AGENTS\.md|lang\/\w+\.json|test\/(unit|e2e)/i,
  // The vocabulary quoted as code — documentation, a changelog entry, a comment.
  /`[^`\n]{0,80}(EACCES|EROFS|ENOSPC|ENETUNREACH|read-only file system|no space left on device|could not resolve host|cannot connect to the docker daemon|fl-report access)[^`\n]{0,80}`/i,
  // A JSON object member: `"key": "value"` — a translation file, a fixture.
  /^"[\w.$-]+"\s*:\s*["[{]/,
  // A regular expression written down, in any of the shapes this repo uses.
  /\bre:\s*\/|\/\^|\\b[A-Z]{4,}\\b|\[\^\\n\]/,
  // A call whose LATER argument is the quoted error text — `helper(id, 'EROFS…')`.
  // The shared list only knows `helper('EROFS…')`, and this suite's own
  // `logAnhaengen(id, 'Error: ENOSPC…')` walked straight through it.
  /\w+\([^\n)]{0,160},\s*['"`]/,
  // An escaped newline inside a string literal: no terminal ever prints one.
  /\\n['"`]/,
]

/** Shared body of the two scanners — one loop, two pattern sets, two exception lists. */
function scanLinesWith(muster, ausnahmen, zeilen) {
  const treffer = []
  zeilen.forEach((roh, index) => {
    const zeile = roh.trim()
    if (!zeile || zeile.length > 2000) return
    if (ausnahmen.some(a => a.test(zeile))) return
    for (const m of muster) {
      if (m.re.test(zeile)) { treffer.push({ typ: m.typ, zeile: zeile.slice(0, 300), index }); break }
    }
  })
  return treffer
}

/**
 * Scans cleaned lines with the patterns of one harness.
 * Returns [{ typ, zeile, index }] — each line at most once (first pattern wins).
 */
export function scanLines(harness, zeilen) {
  return scanLinesWith(MUSTER[harness] ?? [], EXCEPTIONS, zeilen)
}

/**
 * The same, with the sandbox family — the wall an agent runs into, in its own
 * words (§7.12.1). Harness-independent on purpose: a read-only mount answers
 * every CLI the same way. The caller applies it only to a SANDBOXED run.
 */
export function scanSandboxLines(zeilen) {
  return scanLinesWith(SANDBOX_PATTERNS, SANDBOX_EXCEPTIONS, zeilen)
}

/**
 * Scan new bytes of a log. 'text' is the chunk starting at the old offset.
 * The last, possibly incomplete line is NOT evaluated and also not "consumed":
 * the new offset points at its start, so it arrives complete on the next pass.
 * Otherwise a line break in the middle of a word would tear the hit apart.
 */
export function scanNewBytes(harness, text, oldOffset, { sandbox = false } = {}) {
  const sauber = terminalText(text)
  const letzterUmbruch = sauber.lastIndexOf('\n')
  if (letzterUmbruch < 0) return { treffer: [], sandboxTreffer: [], neuerOffset: oldOffset }
  const komplett = sauber.slice(0, letzterUmbruch)
  // The offset counts RAW bytes; the cleanup changes lengths. So the remainder
  // is computed from the raw length of the incomplete trailing line.
  const rohRest = Buffer.byteLength(text.slice(text.lastIndexOf('\n') + 1), 'utf8')
  const neuerOffset = oldOffset + Buffer.byteLength(text, 'utf8') - rohRest
  const zeilen = komplett.split('\n')
  // One cleaning, one offset, two questions: the log is read once and the
  // sandbox family only asked where there is a sandbox to be blocked by.
  return {
    treffer: scanLines(harness, zeilen),
    sandboxTreffer: sandbox ? scanSandboxLines(zeilen) : [],
    neuerOffset,
  }
}

const SCREENS = Object.fromEntries(
  Object.values(HARNESS_PLUGINS).map(p => [p.id, p.screens ?? []]))

/** Does this harness declare a screen it stops at? */
export function hasScreens(harness) { return (SCREENS[harness] ?? []).length > 0 }

/**
 * How far above the last drawn row a dialog's footer may stand: cursor has four rows
 * there with its sidebar, and a narrow terminal wraps its line of key hints.
 */
const SCREEN_FOOT_ROWS = 8

/**
 * Is the CLI standing at one of its own dialogs? `screen` is the RENDERED pane
 * (`capture-pane -p`), never the recording: a TUI redraws only the cells that
 * changed, so the recording holds "You'v", "hit your u", "age limit" in pieces.
 *
 * Every pattern of a declaration has to match, in order, on rows of its own, and
 * the last one near the bottom edge with nothing that matches `without` below it.
 * That is the CLI's input box, and it is what tells a dialog from its text: an agent
 * that reads or writes the same words has the box below them.
 * `frame` has to match on every row from the first to the last, so a quoted dialog
 * and the footer of a different one below it do not add up to a hit.
 * Returns { typ, zeile } or null.
 */
export function scanScreen(harness, screen) {
  const rows = terminalText(screen).trimEnd().split('\n')
  for (const { typ, lines, frame, without } of SCREENS[harness] ?? []) {
    let from = rows.length - 1
    let to = Math.max(0, rows.length - 1 - SCREEN_FOOT_ROWS)
    const found = []
    for (const re of [...lines].reverse()) {
      let i = from
      while (i >= to && !re.test(rows[i])) i--
      if (i < to) break
      found.unshift(i)
      from = i - 1
      to = 0
    }
    if (found.length !== lines.length) continue
    if (frame && !rows.slice(found[0], found.at(-1) + 1).every(z => frame.test(z))) continue
    if (without && rows.slice(found.at(-1) + 1).some(z => without.test(z))) continue
    // The evidence: header and explanation, without the frame and what is left of it.
    const text = rows.slice(found[0], found[1] ?? found[0] + 1)
      .map(z => z.replace(/^.*[│┃]/, '').trim()).filter(Boolean).join(' ')
    return { typ, zeile: text.slice(0, 300) }
  }
  return null
}

/**
 * A dialog stands there on every pass; when is it an occurrence? `last` is the
 * run's newest incident of this type. Once per standing: again only when the agent
 * worked in between. One a person resolved stays resolved until then, or closing
 * it would be undone 30 seconds later. `wasGone`: an earlier pass saw the pane without
 * the dialog, so it is a new refusal, which no transcript records.
 */
export function screenIsNews(last, lastActivityMs, wasGone = false) {
  if (!last) return true
  if (last.geloest_am == null) {
    return last.schwere !== 'rot' || agentCopedAfter(lastActivityMs, parseDbUtc(last.zuletzt_gesehen))
  }
  return wasGone || last.geloest_von !== 'web' || agentCopedAfter(lastActivityMs, parseDbUtc(last.geloest_am))
}

/**
 * Claude transcript (JSONL): API errors appear as own lines with
 * isApiErrorMessage:true and error:<enum>. Returns [{ typ, ts, text }].
 */
export function transcriptErrors(jsonlText) {
  const out = []
  for (const line of String(jsonlText ?? '').split('\n')) {
    if (!line.includes('"isApiErrorMessage":true')) continue
    try {
      const j = JSON.parse(line)
      if (!j?.isApiErrorMessage) continue
      const typ = typeFromClaudeError(j.error)
      if (typ === null) continue
      const c = j.message?.content
      const text = typeof c === 'string' ? c
        : Array.isArray(c) ? c.map(x => x?.text ?? '').join(' ') : ''
      out.push({ typ, ts: j.timestamp ?? null, text: text.trim().slice(0, 300), enum: j.error ?? null })
    } catch { /* half a line — next pass */ }
  }
  return out
}

/**
 * Assessment of a LOG hit (hooks and transcript do not need this, they are
 * unambiguous). The criterion: a real limit stands AT THE END — nothing
 * happens after it. A hit after which the agent keeps working was a retry or a
 * menu line.
 *
 *   rot   – several hits in a short time (retry loop) OR silence (no activity)
 *           since the last hit for longer than 'stilleMs'
 *   gelb  – first, single hit: note it, traffic light yellow, NO notification
 *
 * Measurable work AFTER the last hit vetoes BOTH paths. An agent that is still
 * producing output is demonstrably not blocked by an API error, so the hit was
 * text on its screen — source code, a test line, a report it is writing. Without
 * that veto the repetition path fired on an agent that merely scrolled through a
 * file: five hits in two minutes, red, while the run was working normally.
 *
 * This costs nothing where it matters: hermes, for which the log is
 * the ONLY source, has no activity measurement at all, so the veto never applies to
 * it. The three it does apply to each have a channel that reports a real API error
 * red immediately and independently of the log: claude and opencode a hook and a
 * transcript or store, cursor its screen.
 *
 * 'lastActivityMs === null' means UNKNOWN, not silent — and unknown never
 * escalates by silence. measureActivity() returns nothing for hermes,
 * so treating null as silence turned EVERY yellow log hit there into a
 * red alarm exactly stilleMs after it — while the agent was working. Repetition
 * and the check LLM stay as escalation paths there.
 */
export function rateLogHit({ anzahl, firstSeenMs, lastSeenMs, lastActivityMs, jetztMs,
  fensterMs = 10 * 60_000, stilleMs = 5 * 60_000, schwelle = 2 }) {
  if (agentCopedAfter(lastActivityMs, lastSeenMs)) return 'gelb'
  if (anzahl >= schwelle && (lastSeenMs - firstSeenMs) <= fensterMs) return 'rot'
  if (lastActivityMs != null && (jetztMs - lastSeenMs) >= stilleMs) return 'rot'
  return 'gelb'
}

/**
 * THE veto, on its own: did the agent demonstrably keep working after the thing
 * we are about to alarm about?
 *
 * It stood as the first line of rateLogHit() and is a named function now
 * because a second caller arrived — the sandbox's proxy denials (§7.12.1 asks
 * for "the rateLogHit() veto" by name). A second COPY of it is the one
 * thing that must not happen: this rule is what keeps an agent that merely read
 * an error message off its own screen from turning its run red, and two copies
 * is two chances for one of them to be forgotten.
 *
 * `null` is UNKNOWN, never "silent": measureActivity() has no source for hermes,
 * and Number(null) being 0 and finite is the trap this repo has an entry for.
 */
export function agentCopedAfter(lastActivityMs, seitMs) {
  return lastActivityMs != null && Number.isFinite(Number(lastActivityMs))
    && Number(lastActivityMs) > Number(seitMs)
}

/**
 * The proxy's denials, collapsed the way the incident module throttles: ONE
 * denial per host per window (§7.12.1, ten minutes). An `npm install` behind a
 * wall produces a hundred 403s about one host, and a hundred occurrences would
 * say "this run is very blocked" where the truth is "one registry is missing".
 *
 * Pure. `denials` is [{ host, atMs }] in any order; the answer carries the
 * DISTINCT hosts (which is what the escalation counts), the collapsed number of
 * occurrences and the timeline.
 */
export function sandboxDenialSummary(denials, { fensterMs = 10 * 60_000 } = {}) {
  const proHost = new Map()
  for (const d of denials ?? []) {
    const host = String(d?.host ?? '').trim()
    const at = Number(d?.atMs)
    if (!host || !Number.isFinite(at)) continue
    if (!proHost.has(host)) proHost.set(host, [])
    proHost.get(host).push(at)
  }
  let count = 0
  let erstMs = Infinity
  let zuletztMs = -Infinity
  for (const stamps of proHost.values()) {
    stamps.sort((a, b) => a - b)
    let letzteGezaehlt = -Infinity
    for (const at of stamps) {
      if (at - letzteGezaehlt >= fensterMs) { count += 1; letzteGezaehlt = at }
      if (at < erstMs) erstMs = at
      if (at > zuletztMs) zuletztMs = at
    }
  }
  return {
    hosts: [...proHost.keys()],
    count,
    erstMs: Number.isFinite(erstMs) ? erstMs : null,
    zuletztMs: Number.isFinite(zuletztMs) ? zuletztMs : null,
  }
}

/**
 * Yellow or red for a `sandbox_blocked` incident (§7.12.1).
 *
 * Yellow to begin with, because a single denial may be exactly what the policy
 * intended — that is the whole reason the sandbox exists. Red when the wall is
 * demonstrably in the agent's way: several DISTINCT hosts turned away (one
 * missing entry is a policy that is nearly right; two is a policy written for a
 * different job), or silence since the denial.
 *
 * And before either of those, the veto: work after the denial says the agent
 * coped, and then neither repetition nor silence may promote it. That is
 * rateLogHit()'s own judgment, so this is rateLogHit() with the
 * distinct host count in place of the occurrence count — a wrapper and not a
 * copy, so the veto can never drift between the two callers.
 */
export function sandboxBlockedSeverity(summary, { lastActivityMs = null, jetztMs = Date.now(),
  hostSchwelle = 2, fensterMs = 10 * 60_000, stilleMs = 5 * 60_000 } = {}) {
  if (!summary || !summary.hosts?.length || summary.zuletztMs == null) return 'gelb'
  return rateLogHit({
    anzahl: summary.hosts.length,
    firstSeenMs: summary.erstMs, lastSeenMs: summary.zuletztMs,
    lastActivityMs, jetztMs, fensterMs, stilleMs, schwelle: hostSchwelle,
  })
}

/**
 * Is this hook report from the run's OWN claude session?
 *
 * The hub launches claude with `--session-id <run id>` (runner.mjs), so the run's
 * own session carries the run id as its session id — and every Claude hook event
 * delivers that id on stdin. A claude process the AGENT spawns (a probe, a test of
 * error handling, a sub-harness) inherits the worktree's hooks AND FL_RUN_ID, but
 * gets its own session id: its failures are the run's subject matter, not the run's
 * provider problems. Measured 2026-08-30: an agent testing a fake model id
 * (`nosuch/model-xyz`) opened a red "Model unavailable" incident on its own,
 * perfectly healthy run. Unknown (no session id, older fl-report) → the run's own —
 * the guard may only ever narrow, never swallow.
 */
export function foreignClaudeSession(runId, harness, sessionId) {
  if (harness !== 'claude') return false
  const s = String(sessionId ?? '').trim()
  return s !== '' && s !== String(runId ?? '')
}

/**
 * Should an open incident close itself because its condition demonstrably went
 * away? Returns the reason (→ resolve) or null (→ leave open). Pure logic — the
 * caller supplies the run's state, the watcher applies it.
 *
 *   merge_blocked        the integrator's decision (merge now / skip), never time's.
 *   provider_down:*      the pulse has its own recovery loop.
 *   run done             the run answered what the hiccup meant: nothing.
 *                        (A red incident on a failed/aborted run stays — that is
 *                        WHY it did not come through, the operator decides.)
 *   running + red        measurable work AFTER the last occurrence and no
 *                        recurrence since: the error demonstrably did not block
 *                        the agent (the same veto rateLogHit applies).
 *                        Silence proves nothing here — a genuinely blocked agent
 *                        also produces none — so red resolves only on positive
 *                        evidence.
 *   yellow               the existing rule, generalized: 30 min without recurrence
 *                        was noise. Unknown activity counts as non-recurrence for
 *                        yellow only.
 */
export function incidentGoneReason({ typ, schwere, runStatus, lastActivityMs, lastSeenMs, jetztMs,
  arbeitMs = 10 * 60_000, stilleMs = 30 * 60_000 }) {
  // tmux_gone/tmux_unreachable say something about the MACHINE, not about this
  // run: tmux answering again does not undo the sessions that died, and the
  // watcher closes the transient one itself the moment it gets an answer.
  // docker_unreachable is the same kind of statement about the MACHINE, and the
  // watcher owns its recovery: dockerAnswered() closes it the moment the daemon
  // replies. Time must not, or the incident would clear itself while every
  // sandboxed run on the box is still standing behind a runtime that is gone.
  if (typ === 'merge_blocked' || typ === 'tmux_gone' || typ === 'tmux_unreachable'
      || typ === 'docker_unreachable'
      || String(typ).startsWith('provider_down:')) return null
  // The agent ASKED for something (§7.12.1). It was told to continue with what
  // it can do meanwhile, so it goes on working — and under the ordinary rule
  // that very evidence ("the agent kept working after it") would close the
  // request ten minutes later, with nobody having decided anything. A question
  // to a human is answered by a decision, like merge_blocked; the one thing
  // that makes it moot is the run coming through anyway.
  if (typ === 'sandbox_access') return runStatus === 'done' ? 'run finished successfully' : null
  const zuletzt = Number(lastSeenMs)
  // Number(null) is 0 AND finite — the trap this repo has been bitten by before.
  // null means "no activity source", never "activity at the epoch".
  const hatAktivitaet = lastActivityMs != null
  const aktiv = Number(lastActivityMs)
  if (runStatus === 'done') return 'run finished successfully'
  if (runStatus === 'running' || runStatus === 'waiting_help') {
    if (schwere === 'rot') {
      if (hatAktivitaet && Number.isFinite(aktiv) && aktiv > zuletzt && jetztMs - zuletzt >= arbeitMs)
        return 'agent kept working after it'
      return null
    }
    if (hatAktivitaet && Number.isFinite(aktiv) && aktiv > zuletzt && jetztMs - zuletzt >= stilleMs)
      return 'expired: agent kept working'
    if (!hatAktivitaet && jetztMs - zuletzt >= stilleMs) return 'expired: no recurrence'
    return null
  }
  if (runStatus === 'failed' || runStatus === 'aborted') {
    if (schwere === 'gelb' && jetztMs - zuletzt >= stilleMs) return 'expired: run ended'
    return null
  }
  return null
}

/**
 * Human-readable name per type (overview, notifications). English fallback — the
 * web UI translates via i18n key `incident.<typ>` and only uses this map when
 * a key is missing.
 */
export const TYPE_TEXT = {
  rate_limit: 'Rate limit',
  provider_error: 'Provider error',
  auth_error: 'Login/token',
  billing_error: 'Credits/billing',
  model_error: 'Model unavailable',
  provider_down: 'Provider unreachable',
  merge_blocked: 'Not merged',
  tmux_gone: 'All tmux sessions gone',
  tmux_unreachable: 'tmux not answering',
  sandbox_blocked: 'Sandbox turned a host away',
  sandbox_access: 'Agent needs access',
  docker_unreachable: 'Container runtime not answering',
  unbekannt: 'API error',
}
