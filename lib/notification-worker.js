/**
 * Host half of the notification service worker: serve the worker script the
 * browser half registers.
 *
 * The client half shows notifications through this worker instead of a page
 * `Notification`, because Chrome can drop the page as the click target and open
 * the page URL in a new tab. The worker's `notificationclick` handler focuses an
 * existing tab and posts the notified Session id there, so a click returns to
 * the tab that was already open.
 */
import { readFileSync } from 'node:fs'

/** Absolute pathname the browser registers the worker from. */
export const NOTIFICATION_WORKER_PATH = '/dsh-dev-plugins/sw.js'

/** The worker source; it is a classic worker script, not an importable module. */
const SOURCE = readFileSync(new URL('./notification-sw.js', import.meta.url), 'utf8')
const SOURCE_LENGTH = Buffer.byteLength(SOURCE)

/**
 * Answer the worker script request.
 * @param request - node request carrying the method.
 * @param response - node response owned by this route.
 * @param isEnabled - live feature switch.
 */
function serveWorker(request, response, isEnabled) {
  if (!isEnabled()) {
    response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
    response.end('not found')
    return
  }
  const method = request?.method ?? 'GET'
  if (method !== 'GET' && method !== 'HEAD') {
    response.writeHead(405, { allow: 'GET, HEAD', 'cache-control': 'no-store' })
    response.end()
    return
  }
  response.writeHead(200, {
    'content-type': 'application/javascript; charset=utf-8',
    'content-length': SOURCE_LENGTH,
    // The page registers a script under its own directory but needs the
    // deployment root as its scope, which may be a proxy-mounted prefix.
    'service-worker-allowed': '/',
    // A page load must pick up a new worker, not a cached older one.
    'cache-control': 'no-cache',
    'x-content-type-options': 'nosniff',
  })
  response.end(method === 'HEAD' ? undefined : SOURCE)
}

/**
 * Register the notification worker route on the Host web server.
 * @param ctx - Host Cordis context.
 * @param enabled - live predicate for the `notifications` switch.
 * @returns true when a route was registered or awaited through `ctx.inject`.
 */
export function installNotificationWorkerRoute(ctx, enabled) {
  const isEnabled = () => (typeof enabled === 'function' ? enabled() === true : enabled !== false)
  const handler = (request, response) => {
    serveWorker(request, response, isEnabled)
  }
  // Anonymous: the script is static and carries no deployment state, and the
  // browser may update it without a fresh tab. Registration is same-origin, so
  // another site cannot register it.
  const route = { kind: 'exact', path: NOTIFICATION_WORKER_PATH, auth: 'anonymous', handler }
  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (webCtx) => {
      if (typeof webCtx?.webServer?.register !== 'function') return
      webCtx.effect(() => webCtx.webServer.register(route), 'dsh-dev-plugins: notification worker route')
    })
    return true
  }
  const webServer = ctx?.get?.('webServer')
  if (webServer === undefined || webServer === null || typeof webServer.register !== 'function') return false
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => webServer.register(route), 'dsh-dev-plugins: notification worker route')
  } else {
    webServer.register(route)
  }
  return true
}
