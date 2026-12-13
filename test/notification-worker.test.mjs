import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'

import { NOTIFICATION_WORKER_PATH, installNotificationWorkerRoute } from '../lib/notification-worker.js'

const SOURCE_URL = new URL('../lib/notification-sw.js', import.meta.url)

/** Response sink for one route call. */
function responseSink() {
  const sink = {
    status: 0,
    headers: {},
    body: '',
    writeHead(status, headers) {
      sink.status = status
      Object.assign(sink.headers, headers)
    },
    end(body) {
      if (body !== undefined) sink.body += String(body)
    },
  }
  return sink
}

/** Fake Host context that registers routes through ctx.inject. */
function injectContext(webServer) {
  const state = { dependencies: undefined, effect: undefined }
  return {
    state,
    inject(dependencies, callback) {
      state.dependencies = dependencies
      callback({
        webServer,
        effect: (register) => {
          state.effect = register()
        },
      })
    },
  }
}

test('the worker route serves the worker script for the deployment root', async () => {
  let route
  const ctx = injectContext({
    register(value) {
      route = value
      return () => {}
    },
  })
  assert.equal(installNotificationWorkerRoute(ctx, () => true), true)
  assert.deepEqual(ctx.state.dependencies, ['webServer'])
  assert.equal(route.kind, 'exact')
  assert.equal(route.path, NOTIFICATION_WORKER_PATH)
  assert.equal(route.auth, 'anonymous')
  const response = responseSink()
  route.handler({ method: 'GET' }, response)
  assert.equal(response.status, 200)
  assert.equal(response.headers['content-type'], 'application/javascript; charset=utf-8')
  assert.equal(response.headers['service-worker-allowed'], '/')
  assert.equal(response.headers['cache-control'], 'no-cache')
  assert.equal(response.headers['x-content-type-options'], 'nosniff')
  assert.equal(response.body, await readFile(SOURCE_URL, 'utf8'))
})

test('the worker route answers HEAD and refuses other methods', () => {
  let route
  const ctx = injectContext({
    register(value) {
      route = value
      return () => {}
    },
  })
  installNotificationWorkerRoute(ctx, () => true)
  const head = responseSink()
  route.handler({ method: 'HEAD' }, head)
  assert.equal(head.status, 200)
  assert.equal(head.body, '')
  assert.equal(head.headers['content-length'] > 0, true)
  const post = responseSink()
  route.handler({ method: 'POST' }, post)
  assert.equal(post.status, 405)
  assert.equal(post.headers.allow, 'GET, HEAD')
})

test('the worker route disappears with the notifications switch', () => {
  let route
  const ctx = injectContext({
    register(value) {
      route = value
      return () => {}
    },
  })
  installNotificationWorkerRoute(ctx, () => false)
  const response = responseSink()
  route.handler({ method: 'GET' }, response)
  assert.equal(response.status, 404)
})

test('the worker route installs through ctx.get without inject', () => {
  let route
  const ctx = {
    get: (name) =>
      name === 'webServer'
        ? {
            register(value) {
              route = value
              return () => {}
            },
          }
        : undefined,
  }
  assert.equal(installNotificationWorkerRoute(ctx, true), true)
  assert.equal(route.path, NOTIFICATION_WORKER_PATH)
  assert.equal(installNotificationWorkerRoute({ get: () => undefined }, true), false)
})

/** Load the worker source with a fake `self` and capture its listeners. */
async function loadWorker() {
  const source = await readFile(SOURCE_URL, 'utf8')
  const listeners = new Map()
  const state = { clients: [], opened: [], matched: [] }
  const self = {
    registration: { scope: 'https://dsh.test/' },
    clients: {
      async matchAll(options) {
        state.matched.push(options)
        return state.clients.slice()
      },
      async claim() {},
      async openWindow(url) {
        state.opened.push(url)
      },
    },
    addEventListener(type, listener) {
      listeners.set(type, listener)
    },
    skipWaiting() {},
  }
  new Function('self', source)(self)
  return {
    state,
    post(source, data) {
      listeners.get('message')({ data, source })
    },
    click(data) {
      let waited
      const notification = {
        data,
        closed: false,
        close() {
          this.closed = true
        },
      }
      listeners.get('notificationclick')({ notification, waitUntil: (promise) => { waited = promise } })
      assert.ok(waited, 'notificationclick waits on the tab focus')
      return { notification, done: waited }
    },
  }
}

/** Fake WindowClient that records focus and messages. */
function browserClient(id, { focused = false, url = 'https://dsh.test/', rejectFocus = false } = {}) {
  const client = {
    id,
    url,
    focused,
    focusCalls: 0,
    messages: [],
    async focus() {
      client.focusCalls += 1
      if (rejectFocus) throw new Error('focus refused')
      client.focused = true
    },
    postMessage(message) {
      client.messages.push(message)
    },
  }
  return client
}

test('a worker click focuses the tab showing the session and posts its id', async () => {
  const worker = await loadWorker()
  const other = browserClient('a', { focused: true })
  const owner = browserClient('b')
  worker.state.clients.push(other, owner)
  worker.post({ id: 'a' }, { type: 'dsh-dev-plugins:viewing', sessionId: 's2', focused: true })
  worker.post({ id: 'b' }, { type: 'dsh-dev-plugins:viewing', sessionId: 's1', focused: false })
  const { notification, done } = worker.click({ sessionId: 's1' })
  await done
  assert.equal(notification.closed, true)
  assert.equal(owner.focusCalls, 1)
  assert.equal(other.focusCalls, 0)
  assert.deepEqual(owner.messages, [{ type: 'dsh-dev-plugins:open-session', sessionId: 's1' }])
  assert.deepEqual(worker.state.matched, [{ type: 'window', includeUncontrolled: true }])
})

test('a worker click falls back to the focused tab when no tab shows the session', async () => {
  const worker = await loadWorker()
  const background = browserClient('a')
  const focused = browserClient('b', { focused: true })
  worker.state.clients.push(background, focused)
  const { done } = worker.click({ sessionId: 's9' })
  await done
  assert.equal(focused.focusCalls, 1)
  assert.equal(background.focusCalls, 0)
  assert.deepEqual(focused.messages, [{ type: 'dsh-dev-plugins:open-session', sessionId: 's9' }])
})

test('a worker click without a session opens the focused tab and posts nothing', async () => {
  const worker = await loadWorker()
  const focused = browserClient('a', { focused: true })
  worker.state.clients.push(focused)
  const { done } = worker.click(undefined)
  await done
  assert.equal(focused.focusCalls, 1)
  assert.deepEqual(focused.messages, [])
})

test('a worker click ignores clients outside the app scope', async () => {
  const worker = await loadWorker()
  const foreign = browserClient('a', { focused: true, url: 'https://other.test/' })
  worker.state.clients.push(foreign)
  const { done } = worker.click({ sessionId: 's1' })
  await done
  assert.equal(foreign.focusCalls, 0)
  assert.deepEqual(worker.state.opened, ['https://dsh.test/'])
})

test('a worker restarted without tab state still opens the focused tab', async () => {
  const worker = await loadWorker()
  const focused = browserClient('a', { focused: true })
  worker.state.clients.push(focused)
  const { done } = worker.click({ sessionId: 's1' })
  await done
  assert.equal(focused.focusCalls, 1)
  assert.deepEqual(focused.messages, [{ type: 'dsh-dev-plugins:open-session', sessionId: 's1' }])
})

test('a worker click falls through when focus is refused', async () => {
  const worker = await loadWorker()
  const refusing = browserClient('a', { focused: true, rejectFocus: true })
  const fallback = browserClient('b')
  worker.state.clients.push(refusing, fallback)
  const { done } = worker.click({ sessionId: 's1' })
  await done
  assert.equal(refusing.focusCalls, 1)
  assert.equal(fallback.focusCalls, 1)
  assert.deepEqual(fallback.messages, [{ type: 'dsh-dev-plugins:open-session', sessionId: 's1' }])
})

test('a worker click opens the app when no tab can be focused', async () => {
  const worker = await loadWorker()
  const refusing = browserClient('a', { focused: true, rejectFocus: true })
  worker.state.clients.push(refusing)
  const { done } = worker.click({ sessionId: 's1' })
  await done
  assert.equal(refusing.focusCalls, 1)
  assert.deepEqual(worker.state.opened, ['https://dsh.test/'])
})

test('a tab that reports no session stops counting as the session owner', async () => {
  const worker = await loadWorker()
  const owner = browserClient('a')
  const focused = browserClient('b', { focused: true })
  worker.state.clients.push(owner, focused)
  worker.post({ id: 'a' }, { type: 'dsh-dev-plugins:viewing', sessionId: 's1', focused: false })
  worker.post({ id: 'a' }, { type: 'dsh-dev-plugins:viewing', sessionId: null, focused: false })
  const { done } = worker.click({ sessionId: 's1' })
  await done
  assert.equal(owner.focusCalls, 0)
  assert.equal(focused.focusCalls, 1)
  assert.deepEqual(focused.messages, [{ type: 'dsh-dev-plugins:open-session', sessionId: 's1' }])
})
