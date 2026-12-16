/**
 * dsh-dev-plugins — host half of a dsh web bundle that serves the GUI through
 * a non-localhost authority (reverse proxy, SSH tunnel, or LAN address).
 *
 * Upstream `dsh web` is built for a browser on the same machine:
 *
 *  - the `/api` Host/Origin fence trusts loopback, the listener's bind address,
 *    and every `--trusted-host` authority — never the address a proxy exposes;
 *  - every dsh process mints a random launch token, so the authenticated URL
 *    in the service log changes on every restart.
 *
 * The bundle patch declares the fence authorities. This module closes the
 * remaining gap without patching the installed dsh: it keeps the deployment
 * token from plugin config or `DSH_WEB_TOKEN` as a login alias for the random
 * process token dsh 0.3 mints. The alias does not weaken authentication: the
 * stock exchange still turns the process token into the signed, authority-bound
 * session cookie, and the Host / Origin fence still runs before admission.
 */
import { timingSafeEqual } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import z from '@deepseek-ai/schemastery'

import { installFeishuNotifier } from './feishu.js'
import { installKeyRotation } from './key-rotation.js'
import { installNotificationWorkerRoute } from './notification-worker.js'
import { installRecentTpsProjection } from './recent-tps.js'
import { createStatsCollector, installStatsRoute } from './stats.js'

/** Stable Cordis plugin name. */
export const name = 'dsh-dev-plugins'

/** Connection admits index requests; authentication is the nested provider registry. */
export const inject = ['connection', 'connection.authentication']

export const Config = z.object({
  /**
   * Stable login-token alias. dsh 0.3 mints a random process token; a request
   * carrying this value is redirected to the process token. Empty falls back
   * to `DSH_WEB_TOKEN`. Prefer the environment variable: plugin configuration
   * is stored in plain text in the profile.
   */
  launchToken: z.string().default('').description(
    'Stable login-token alias; empty falls back to DSH_WEB_TOKEN, and the stock random process token stays authoritative.',
  ),
  /**
   * Serve a token entry form to an unauthenticated browser that opens the
   * site without the printed `?token=` URL. The form posts the token back to
   * the same index path, so the stock token exchange and cookie flow is used.
   */
  loginPage: z.boolean().default(true).volatile().description(
    'Serve a launch-token entry form for unauthenticated index requests instead of the plain 401.',
  ),
  /**
   * Enable the browser-notification client half. The page still asks for the
   * browser's notification permission once; this flag lets a deployment turn
   * the whole feature off without uninstalling the bundle.
   */
  notifications: z.boolean().default(true).volatile().description(
    'Enable browser notifications for finished sessions and pending input.',
  ),
  /**
   * Feishu custom-bot webhook URL. Empty disables the Host-side mirror, so the
   * feature stays off until the URL is filled in on the settings page.
   */
  feishuWebhook: z.string().default('').volatile().description(
    'Feishu custom-bot webhook URL; empty disables Feishu messages.',
  ),
  /**
   * Feishu custom-bot signature secret. Empty sends unsigned messages, which
   * only works for a bot without signature verification.
   */
  feishuSecret: z.string().default('').volatile().description(
    'Feishu custom-bot signature secret; empty sends unsigned messages.',
  ),
  /**
   * Enable the sidebar token statistics page and the read-only Host route it
   * reads. The page replays the durable session logs on first use.
   */
  statsPage: z.boolean().default(true).volatile().description(
    'Enable the sidebar token statistics page and its read-only Host data route.',
  ),
  /**
   * Show the trailing five-minute output speed in the composer statistics pill
   * and as one row in its dialog. The client half replaces the shipped
   * `activity` cell and reads the host-injected
   * `__DSH_DEV_PLUGINS_RECENT_TPS__` switch.
   */
  recentTps: z.boolean().default(true).volatile().description(
    'Show the past five minutes of output speed under the composer and in session statistics.',
  ),
  /**
   * Rewrite a plain Enter in the chat composer into the Shift+Enter line break.
   * The client half reads the host-injected `__DSH_DEV_PLUGINS_COMPOSER__`
   * switch, so a change applies after the page reloads.
   */
  composerNewline: z.boolean().default(true).volatile().description(
    'Make Enter insert a line break in the chat composer; Cmd/Ctrl+Enter still sends.',
  ),
  /**
   * Add a plain-text draft box under the composer. The browser stores one
   * draft in localStorage and inserts it into the stock composer on demand.
   */
  draftBox: z.boolean().default(true).volatile().description(
    'Add a plain-text draft box under the composer; it bypasses the chat composer and its IME handling.',
  ),
  /**
   * Enable the browser-control MCP tools. The bridge is a child process owned
   * by the MCP client row, so a change applies after `dsh web` restarts. The
   * derived feature-state file lets the bridge read the value at boot.
   */
  browserControl: z.boolean().default(true).volatile().description(
    'Enable the browser-control MCP tools; takes effect after dsh web restarts.',
  ),
  /**
   * Rotate the `open-design` provider between an ordered list of API-key
   * credential references. The active reference is sticky, changes on quota
   * exhaustion, and switches back when a recovery probe finds an earlier key
   * usable again.
   */
  keyRotationEnabled: z.boolean().default(false).volatile().description(
    'Rotate the OpenDesign route between the listed API keys on quota exhaustion.',
  ),
  /** Provider route the rotation applies to. */
  keyRotationProvider: z.string().default('open-design').volatile().description(
    'Provider route whose Authorization header is replaced by the active account key.',
  ),
  /** How long an exhausted account stays out of the rotation. */
  keyRotationCooldownHours: z.number().default(5).volatile().description(
    'Hours an exhausted key stays out of rotation before it can be selected again.',
  ),
  /**
   * How often cooling keys are probed with a minimal completion. A successful
   * probe clears the key's cooldown and lets an earlier key take over again;
   * zero disables probes.
   */
  keyRotationProbeMinutes: z.number().default(5).volatile().description(
    'Minutes between quota-availability probes of cooling keys; 0 disables probes.',
  ),
  /**
   * Ordered accounts. Each entry stores only a credential reference and an
   * optional display label; key material lives in the credential store.
   */
  keyRotationAccounts: z
    .array(
      z.object({
        ref: z.string(),
        label: z.string().default(''),
      }),
    )
    .default([])
    .volatile()
    .description('Ordered credential references for the rotation.'),
})

/**
 * Read one feature switch from plugin config. Settings-editable schema fields
 * are `volatile()`, so the Loader hands `apply` live references read with
 * `.get()`; partial plain configs (tests, older callers) still work.
 * @param config - plugin config, normally a validated {@link Config}.
 * @param key - feature switch name.
 * @param fallback - value used when the field is absent or not a boolean.
 * @returns the current boolean value of the switch.
 */
export function featureEnabled(config, key, fallback = true) {
  const value = config?.[key]
  const resolved = value !== null && typeof value === 'object' && typeof value.get === 'function' ? value.get() : value
  return typeof resolved === 'boolean' ? resolved : fallback
}

/**
 * Cross-instance login-page switch. A Host plugin reload can leave the previous
 * middleware installed; every copy reads this shared value, so a later settings
 * change still disables the form without nesting guards.
 */
const LOGIN_PAGE_STATE = Symbol.for('dsh-dev-plugins/login-page-state')

/** Current per-process login-page state. */
function loginPageState() {
  return globalThis[LOGIN_PAGE_STATE] ?? { enabled: true }
}

/** Whether the current process should serve the launch-token form. */
function loginPageEnabled() {
  return loginPageState().enabled !== false
}

/**
 * Publish the live login-page switch for every installed middleware.
 * @param config - plugin config.
 * @returns the published boolean.
 */
export function syncLoginPageState(config) {
  const enabled = featureEnabled(config, 'loginPage')
  globalThis[LOGIN_PAGE_STATE] = { enabled }
  return enabled
}

/**
 * Resolve the dsh home directory the derived feature-state file lives under.
 * @param env - environment bag, normally `process.env`.
 * @returns `$DSH_HOME`, or `~/.dsh` when it is unset or empty.
 */
export function resolveDshHome(env = process.env) {
  const value = (env?.DSH_HOME ?? '').trim()
  return value !== '' ? value : join(homedir(), '.dsh')
}

/**
 * Path of the derived feature-state file the browser-control bridge reads at
 * startup. The plugin config stays authoritative; this file only carries the
 * switch across the process boundary.
 * @param env - environment bag, normally `process.env`.
 * @returns the absolute feature-state path.
 */
export function featureStatePath(env = process.env) {
  return join(resolveDshHome(env), 'dsh-dev-plugins', 'features.json')
}

/**
 * Persist the derived browser-control switch for the bridge.
 * @param browserControl - resolved boolean value of the switch.
 * @param env - environment bag, normally `process.env`.
 * @returns true when a file was written.
 */
export function writeFeatureState(browserControl, env = process.env) {
  if (typeof browserControl !== 'boolean') return false
  const path = featureStatePath(env)
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  writeFileSync(path, `${JSON.stringify({ browserControl })}\n`, { mode: 0o600 })
  return true
}

/**
 * Resolve the launch token to pin.
 * @param config - validated plugin config.
 * @param env - environment bag, normally `process.env`.
 * @returns the configured token, the DSH_WEB_TOKEN value, or '' for "keep the
 * random per-process token".
 */
export function resolveLaunchToken(config, env) {
  const configured = config?.launchToken ?? ''
  if (configured !== '') return configured
  return env?.DSH_WEB_TOKEN ?? ''
}

/**
 * Process launch token contributed through `webserver/entry-url`, shared across
 * Host plugin reloads. dsh 0.3 mints one random token per process and offers no
 * setting that pins it.
 */
const PROCESS_TOKEN = Symbol.for('dsh-dev-plugins/process-token')

/**
 * Remember the launch token dsh minted for this process. The token row is
 * labelled `dsh web`; a row whose URL does not match this server's base URL is
 * skipped so another plugin's invitation token cannot win.
 * @param entries - `WebEntryUrl` rows emitted by the web app.
 * @param baseUrl - the server base URL the rows were collected for.
 * @returns the captured token, or '' when no row carries one.
 */
export function captureProcessToken(entries, baseUrl = '') {
  const rows = entries ?? []
  const preferred = rows.find((entry) => entry?.label === 'dsh web') ?? undefined
  const candidates = preferred === undefined ? rows : [preferred, ...rows.filter((entry) => entry !== preferred)]
  let origin = ''
  try {
    origin = baseUrl === '' ? '' : new URL(baseUrl).origin
  } catch {
    origin = ''
  }
  for (const entry of candidates) {
    let url
    try {
      url = new URL(entry?.url)
    } catch {
      continue
    }
    if (origin !== '' && url.origin !== origin) continue
    const token = url.searchParams.get('token')
    if (typeof token === 'string' && token !== '') {
      globalThis[PROCESS_TOKEN] = token
      return token
    }
  }
  return ''
}

/** Compare two launch tokens in constant time for equal lengths. */
export function tokenMatches(actual, expected) {
  const left = Buffer.from(actual, 'utf8')
  const right = Buffer.from(expected, 'utf8')
  return left.byteLength === right.byteLength && timingSafeEqual(left, right)
}

const LOGIN_PAGE_STYLE = `:root{color-scheme:dark;font-family:system-ui,sans-serif}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b0c10;color:#e8e8ea}
main{width:min(360px,90vw);padding:32px;border:1px solid #2a2c33;border-radius:12px;background:#14151a}
h1{font-size:18px;margin:0 0 8px}
p{margin:0 0 20px;color:#a5a7b0;font-size:13px;line-height:1.5}
p.error{color:#ff8a8a}
label{display:block;font-size:12px;margin-bottom:6px;color:#c7c9d1}
input{box-sizing:border-box;width:100%;padding:10px;border-radius:8px;border:1px solid #33353d;background:#0f1014;color:inherit;font:inherit}
button{margin-top:14px;width:100%;padding:10px;border:0;border-radius:8px;background:#4d6bfe;color:#fff;font:inherit;font-weight:600;cursor:pointer}`

/**
 * Render the first-login token form. The form deliberately uses a relative
 * action so a proxy mount prefix is preserved: submitting from `/ui/` posts to
 * `/ui/?token=...`, which the proxy forwards as the `/` token exchange.
 * @param error - whether the request carried a token that was not accepted.
 * @returns a complete HTML document.
 */
export function loginPageHtml(error = false) {
  const message = error
    ? 'That launch token was not accepted. Try again.'
    : 'Enter the launch token printed by the dsh web service.'
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>DeepSeek Harness — sign in</title>
<style>${LOGIN_PAGE_STYLE}</style>
</head>
<body>
<main>
<h1>DeepSeek Harness</h1>
<p${error ? ' class="error"' : ''}>${message}</p>
<form method="get" action=".">
<label for="token">Launch token</label>
<input id="token" name="token" type="password" autocomplete="off" spellcheck="false" required autofocus>
<button type="submit">Sign in</button>
</form>
</main>
</body>
</html>
`
}

function writeLoginPage(response, error) {
  response.writeHead(401, {
    'cache-control': 'no-store',
    'content-type': 'text/html; charset=utf-8',
    'content-security-policy':
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
  })
  response.end(loginPageHtml(error))
}

/**
 * Serve the configured fixed token as a login alias and the token form to an
 * unauthenticated browser. dsh 0.3 mints a random launch token per process and
 * validates only that value, so a fixed token cannot be pinned; an index
 * request carrying the fixed token is redirected to the process-token URL,
 * after which the stock exchange mints the session cookie. The middleware runs
 * before the stock token exchange, which never calls `next()`.
 * @param ctx - Host context.
 * @param connection - the Host Connection service.
 * @param config - plugin config; the live `loginPage` switch disables the form.
 * @returns true when the middleware was installed.
 */
export function installTokenAlias(ctx, connection, config) {
  syncLoginPageState(config)
  const fixedToken = resolveLaunchToken(config, process.env)

  /** Admit one index request without letting a verifier failure break the page. */
  const admit = (request, url) => {
    if (typeof connection?.admit !== 'function') return undefined
    try {
      return connection.admit({
        headers: request.headers ?? {},
        method: request.method,
        url: url.href,
      })
    } catch {
      /* the stock route answers 400/401/503 when admission is unavailable */
      return undefined
    }
  }
  /** Whether the admission result proves the authority may see this page. */
  const trusted = (admission) => admission !== undefined && admission.rejection !== 403 && admission.rejection !== 503
  /** Answer the index request with the alias redirect, or false. */
  const redirectToProcessToken = (response, processToken) => {
    if (response.destroyed === true || response.writableEnded === true) return false
    response.writeHead(303, {
      'cache-control': 'no-store',
      location: `./?token=${encodeURIComponent(processToken)}`,
      'referrer-policy': 'no-referrer',
    })
    response.end()
    return false
  }

  ctx.on('webserver/entry-url', (baseUrl, entries) => {
    // The token row is contributed by another listener; read the complete table
    // after every synchronous listener has run.
    queueMicrotask(() => captureProcessToken(entries, baseUrl))
  })
  const handler = (request, response, next) => {
    if (request?.method !== 'GET') return next()
    let url
    try {
      url = new URL(request.url ?? '/', 'http://dsh.invalid')
    } catch {
      return next()
    }
    // The frontend serves the document at both the dist root and index.html.
    if (url.pathname !== '/' && url.pathname !== '/index.html') return next()
    const tokens = url.searchParams.getAll('token')
    if (tokens.length > 1) return next()
    const admission = admit(request, url)
    const formAllowed = loginPageEnabled() && admission?.rejection === 401
    if (tokens.length === 1) {
      const token = tokens[0] ?? ''
      const processToken = globalThis[PROCESS_TOKEN] ?? ''
      // The stock exchange already accepts the process token; never shadow it.
      if (processToken !== '' && tokenMatches(token, processToken)) return next()
      if (fixedToken !== '' && tokenMatches(token, fixedToken) && trusted(admission)) {
        if (processToken !== '') return redirectToProcessToken(response, processToken)
        // No captured token, for example printUrl: false: offer the token form
        // so an operator can paste the token printed by the service.
        if (formAllowed) {
          writeLoginPage(response, false)
          return false
        }
        return next()
      }
      // Report a token this Host knows is not the process token. Without a
      // captured token the request may be the printed URL itself, so the stock
      // exchange must see it.
      if (formAllowed && processToken !== '' && !tokenMatches(token, processToken)) {
        writeLoginPage(response, true)
        return false
      }
      return next()
    }
    if (!formAllowed) return next()
    writeLoginPage(response, false)
    return false
  }
  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (webCtx) => {
      webCtx.on('webserver/request', handler, { prepend: true })
    })
    return true
  }
  return false
}

/**
 * Mount the plugin contributions.
 * @param ctx - Host Cordis context carrying the Connection service.
 * @param config - validated {@link Config}.
 */
export function apply(ctx, config) {
  /** Keep the derived bridge state in sync with live setting edits. */
  const syncFeatureState = () => {
    try {
      writeFeatureState(featureEnabled(config, 'browserControl'))
    } catch (error) {
      ctx.logger?.warn?.('dsh-dev-plugins: could not write the browser-control feature state:', error)
    }
  }
  ctx.on('webserver/index-inject', (table) => {
    table.push({
      kind: 'global',
      name: '__DSH_DEV_PLUGINS_NOTIFY__',
      value: { enabled: featureEnabled(config, 'notifications') },
    })
    table.push({
      kind: 'global',
      name: '__DSH_DEV_PLUGINS_STATS__',
      value: { enabled: featureEnabled(config, 'statsPage') },
    })
    table.push({
      kind: 'global',
      name: '__DSH_DEV_PLUGINS_COMPOSER__',
      value: { enabled: featureEnabled(config, 'composerNewline') },
    })
    table.push({
      kind: 'global',
      name: '__DSH_DEV_PLUGINS_DRAFT__',
      value: { enabled: featureEnabled(config, 'draftBox') },
    })
    table.push({
      kind: 'global',
      name: '__DSH_DEV_PLUGINS_RECENT_TPS__',
      value: { enabled: featureEnabled(config, 'recentTps') },
    })
  })
  ctx.on('loader/volatile-update', () => {
    syncFeatureState()
    syncLoginPageState(config)
  })
  syncFeatureState()
  installTokenAlias(ctx, ctx.get('connection'), config)
  installKeyRotation(ctx, config, { home: resolveDshHome(), profile: process.env.DSH_PROFILE ?? '' })
  installStatsRoute(
    ctx,
    createStatsCollector(ctx, {
      cachePath: join(resolveDshHome(), 'dsh-dev-plugins', 'stats-cache.json'),
    }),
    config,
    () => featureEnabled(config, 'statsPage'),
  )
  installNotificationWorkerRoute(ctx, () => featureEnabled(config, 'notifications'))
  // The trailing-window samples come from the durable log; the browser cannot
  // rebuild first-token times from its paged Chat window.
  installRecentTpsProjection(ctx)
  // Host-side Feishu mirror: independent of the browser half, enabled by URL.
  installFeishuNotifier(ctx, config)
  // The bundle owns a custom settings page, so suppress the generic
  // auto-generated page the settings domain would otherwise offer.
  if (typeof ctx.inject === 'function') {
    ctx.inject(['settings'], (settingsCtx) => {
      settingsCtx.effect?.(() => settingsCtx.settings.configure({ auto: false }, ctx.fiber), 'dsh-dev-plugins: settings page policy')
    })
  }
}
