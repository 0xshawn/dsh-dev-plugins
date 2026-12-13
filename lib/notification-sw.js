/**
 * Notification service worker for the dsh-dev-plugins browser half.
 *
 * Chrome does not always deliver a page notification's click back to the page:
 * once it drops the source document it opens the page URL in a new tab instead,
 * so the click never reaches `Notification.onclick`. A service-worker
 * notification survives the page: its `notificationclick` handler runs in this
 * worker, focuses an existing dsh tab, and posts the notified Session id there.
 *
 * The Host serves this file at `dsh-dev-plugins/sw.js` with
 * `Service-Worker-Allowed: /`; the page registers it with its own directory as
 * the scope. Only messages and notification clicks are handled: there is no
 * fetch handler, so the worker never intercepts page traffic.
 */

/** A page reported the Session its main view shows. */
const VIEW_MESSAGE = 'dsh-dev-plugins:viewing'
/** The worker asks the focused page to open a Session. */
const OPEN_MESSAGE = 'dsh-dev-plugins:open-session'
/** Session id and focus flag of every live tab, by Client id. */
const viewing = new Map()

self.addEventListener('install', () => {
  self.skipWaiting()
})

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim())
})

self.addEventListener('message', (event) => {
  const data = event.data
  if (data === null || typeof data !== 'object' || data.type !== VIEW_MESSAGE) return
  const id = event.source === null || event.source === undefined ? undefined : event.source.id
  if (typeof id !== 'string' || id === '') return
  const sessionId = typeof data.sessionId === 'string' && data.sessionId !== '' ? data.sessionId : undefined
  if (sessionId === undefined) {
    viewing.delete(id)
    return
  }
  viewing.set(id, { sessionId, focused: data.focused === true })
})

self.addEventListener('notificationclick', (event) => {
  const notification = event.notification
  const data = notification === null || notification === undefined ? undefined : notification.data
  const sessionId =
    data !== null && typeof data === 'object' && typeof data.sessionId === 'string' && data.sessionId !== ''
      ? data.sessionId
      : undefined
  try {
    notification.close()
  } catch {
    /* an already-closed notification cannot be closed again */
  }
  event.waitUntil(openSession(sessionId))
})

/**
 * Focus one dsh tab and ask it to open the notified Session.
 * @param sessionId - the notified Session, when the notification carries one.
 * @returns completion after the tab is focused, or after a new tab is opened.
 */
async function openSession(sessionId) {
  const scope = self.registration.scope
  const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
  const clients = all.filter((client) => typeof client.url === 'string' && client.url.startsWith(scope))
  // Drop tabs that closed or navigated away so the table does not grow forever.
  const live = new Set(clients.map((client) => client.id))
  for (const id of viewing.keys()) {
    if (!live.has(id)) viewing.delete(id)
  }
  const showing =
    sessionId === undefined
      ? []
      : clients.filter((client) => {
          const state = viewing.get(client.id)
          return state !== undefined && state.sessionId === sessionId
        })
  const candidates = []
  const prefer = (client) => {
    if (client !== undefined && client !== null && !candidates.includes(client)) candidates.push(client)
  }
  prefer(showing.find((client) => viewing.get(client.id).focused === true))
  for (const client of showing) prefer(client)
  prefer(clients.find((client) => client.focused === true))
  for (const client of clients) prefer(client)
  for (const client of candidates) {
    try {
      await client.focus()
    } catch {
      // A tab can be gone or refuse focus; try the next candidate.
      continue
    }
    if (sessionId !== undefined) {
      try {
        client.postMessage({ type: OPEN_MESSAGE, sessionId })
      } catch {
        /* the focused tab can still show the Session by other means */
      }
    }
    return
  }
  await self.clients.openWindow(scope)
}
