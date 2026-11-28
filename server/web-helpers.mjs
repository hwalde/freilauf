// Freilauf — small HTTP helpers shared by pages.mjs and web.mjs.
import { env } from './env.mjs'

// ---------------- the hub's own host and origin fence ----------------
// vpn-proxy.mjs fences the VPN path, but a browser ON the server (an agent's
// automated Chromium) reaches 127.0.0.1 without it: a cross-site form POST or a
// DNS-rebound name would otherwise start runs here. Clients without an Origin
// (the CLI, curl, fl-report, agents) are not browsers and stay untouched.
const LOOPBACK_NAMES = new Set(['127.0.0.1', 'localhost', '[::1]'])
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

/** The names the VPN proxy lets through — the same list and default it computes. */
function proxiedHosts() {
  const bind = env('VPN_BIND')
  const raw = env('ALLOWED_HOSTS') ?? (bind ? `${bind}:${env('VPN_PORT') ?? 8790}` : '')
  return raw.split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
}

/**
 * Why a request must not reach the router, or null. A loopback name passes on
 * any port (an SSH tunnel keeps its own port; a rebinding page can never send
 * one); any other Host must be one the VPN proxy forwards. A writing request or
 * a WebSocket upgrade that carries an Origin must come from the host it addresses.
 */
export function hostOriginRejection(method, headers, { upgrade = false } = {}) {
  const host = String(headers.host ?? '').toLowerCase()
  if (host && !LOOPBACK_NAMES.has(host.replace(/:\d+$/, '')) && !proxiedHosts().includes(host)) {
    return `host '${host}' not allowed`
  }
  const origin = headers.origin
  if (origin !== undefined && (upgrade || !SAFE_METHODS.has(method))
      && origin !== `http://${host}` && origin !== `https://${host}`) {
    return `origin '${origin}' does not match host '${host}'`
  }
  return null
}

export function redirect(res, loc) {
  res.writeHead(303, { location: loc }).end()
}

export function body(req) {
  return new Promise((resolve, reject) => {
    let data = ''
    req.on('data', c => { data += c; if (data.length > 1_000_000) req.destroy() })
    req.on('end', () => resolve(data))
    req.on('error', reject)
  })
}

/**
 * Form data as a flat object. Fields occurring multiple times (checkbox groups like
 * the weekdays) would be lost down to the last value with Object.fromEntries() —
 * they are therefore additionally available as a list under "<name>_list".
 */
export function parseForm(text) {
  const params = new URLSearchParams(text)
  const out = {}
  for (const key of new Set(params.keys())) {
    const alle = params.getAll(key)
    out[key] = alle[alle.length - 1]
    out[`${key}_list`] = alle
  }
  return out
}

// ---------------- the repo choice cookie ----------------
// The repo selected in the header is remembered in a cookie, so navigation to a
// page that carries no ?repo= itself keeps the choice instead of falling back to
// the first repo. The client writes it when the switcher changes; the server
// (re-)writes it whenever a page request arrives with a valid ?repo=, so a URL
// someone followed also becomes the persisted choice.

const REPO_COOKIE = 'freilauf_repo'

/** The repo id stored in the freilauf_repo cookie, or null. */
export function cookieRepo(req) {
  const m = /(?:^|;\s*)freilauf_repo=(\d+)(?:;|$)/.exec(req.headers.cookie ?? '')
  return m ? Number(m[1]) : null
}

/** Remember the chosen repo in the browser for a year (until the user changes it). */
export function rememberRepo(res, id) {
  res.setHeader('set-cookie', `${REPO_COOKIE}=${id}; Path=/; Max-Age=31536000; SameSite=Lax`)
}

/**
 * The repo id a request names in its query string, or null.
 *
 * That is the switcher speaking: it appends `?repo=<id>` to the page one stands
 * on, whatever page that is. The router reads it to write the cookie, and
 * `layout()` reads it to decide which repo the header shows — one signal, two
 * readers, so the persisted choice and the visible one cannot disagree.
 */
export function requestRepo(req) {
  const q = String(req?.url ?? '')
  const i = q.indexOf('?')
  if (i < 0) return null
  const raw = new URLSearchParams(q.slice(i + 1)).get('repo')
  if (raw == null) return null
  const id = Number(raw)
  return Number.isInteger(id) && id > 0 ? id : null
}
