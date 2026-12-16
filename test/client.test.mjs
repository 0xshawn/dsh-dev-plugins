import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'

const CLIENT_URL = new URL('../lib/client.js', import.meta.url)

/** Load the hand-written client bundle through a fake module loader. */
async function loadClientBundle(requireMap = {}) {
  const source = await readFile(CLIENT_URL, 'utf8')
  let exports
  const window = {
    __ModuleLoader__: {
      load(registration) {
        assert.equal(registration.id, 'dsh-dev-plugins')
        exports = registration.factory((name) => {
          if (Object.hasOwn(requireMap, name)) return requireMap[name]
          throw new Error(`unexpected require(${name})`)
        })
      },
    },
  }
  new Function('window', source)(window)
  return exports
}

class FakeNotification {
  static permission = 'granted'
  static requests = 0
  static sent = []

  constructor(title, options) {
    this.title = title
    this.options = options
    this.closed = false
    FakeNotification.sent.push(this)
  }

  close() {
    this.closed = true
    this.onclose?.()
  }

  static requestPermission() {
    FakeNotification.requests += 1
    return Promise.resolve(FakeNotification.permission)
  }

  static reset(permission = 'granted') {
    FakeNotification.permission = permission
    FakeNotification.requests = 0
    FakeNotification.sent = []
  }
}

function installBrowser(overrides = {}) {
  const previous = {
    Notification: globalThis.Notification,
    document: globalThis.document,
    localStorage: globalThis.localStorage,
    config: globalThis.__DSH_DEV_PLUGINS_NOTIFY__,
  }
  const store = new Map()
  const listeners = new Map()
  const document = {
    baseURI: overrides.baseURI ?? 'https://dsh.test/',
    visibilityState: overrides.visibilityState ?? 'hidden',
    hasFocus: () => overrides.focused ?? false,
    addEventListener(type, listener) {
      listeners.set(type, listener)
    },
  }
  globalThis.Notification = FakeNotification
  globalThis.document = document
  globalThis.localStorage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
    removeItem: (key) => store.delete(key),
  }
  delete globalThis.__DSH_DEV_PLUGINS_NOTIFY__
  if (overrides.config !== undefined) globalThis.__DSH_DEV_PLUGINS_NOTIFY__ = overrides.config
  return {
    document,
    listeners,
    restore() {
      globalThis.Notification = previous.Notification
      globalThis.document = previous.document
      if (previous.localStorage === undefined) delete globalThis.localStorage
      else globalThis.localStorage = previous.localStorage
      if (previous.config === undefined) delete globalThis.__DSH_DEV_PLUGINS_NOTIFY__
      else globalThis.__DSH_DEV_PLUGINS_NOTIFY__ = previous.config
    },
  }
}

/** Let pending promises run. */
function settle() {
  return new Promise((resolve) => setImmediate(resolve))
}

/** Fake service-worker container that records registrations, notifications, and posts. */
function installServiceWorker(overrides = {}) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const listeners = new Set()
  const calls = { register: [], shown: [], posted: [] }
  const active = {
    postMessage(message) {
      calls.posted.push(message)
    },
  }
  const registration = {
    active: overrides.active === false ? null : active,
    showNotification(title, options) {
      calls.shown.push({ title, options })
      return overrides.rejectShown === true ? Promise.reject(new Error('rejected')) : Promise.resolve()
    },
  }
  const container = {
    controller: active,
    ready: Promise.resolve(registration),
    register(url, options) {
      calls.register.push({ url, options })
      return Promise.resolve(registration)
    },
    addEventListener(type, listener) {
      if (type === 'message') listeners.add(listener)
    },
    removeEventListener(type, listener) {
      if (type === 'message') listeners.delete(listener)
    },
  }
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { language: 'en-US', serviceWorker: container },
  })
  return {
    calls,
    container,
    registration,
    emitMessage(data) {
      for (const listener of listeners) listener({ data })
    },
    restore() {
      if (previous === undefined) delete globalThis.navigator
      else Object.defineProperty(globalThis, 'navigator', previous)
    },
  }
}

function fakeContext(sessions = {}) {
  const listeners = []
  let snapshot = new Map()
  const source = {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.push(listener)
      return () => {
        const index = listeners.indexOf(listener)
        if (index !== -1) listeners.splice(index, 1)
      }
    },
  }
  const remoteHandlers = new Map()
  return {
    ctx: {
      uiSession: { sessionStatus: source },
      sessions: {
        list: {
          getSnapshot: () => ({ byId: sessions }),
        },
      },
      remote: {
        $on(key, listener) {
          remoteHandlers.set(key, listener)
          return () => {
            remoteHandlers.delete(key)
          }
        },
      },
      effect(callback) {
        const disposer = callback()
        this.disposers.push(disposer)
      },
      inject(dependencies, callback) {
        callback(this)
      },
      disposers: [],
    },
    push(next) {
      snapshot = next
      for (const listener of [...listeners]) listener()
    },
    listeners,
    remoteHandlers,
  }
}

function row(title, extra = {}) {
  return { title, ...extra }
}

function sessionContext(rows, subagentIds = []) {
  return {
    sessions: {
      list: {
        getSnapshot: () => ({ byId: rows }),
      },
      subagentAddress: (sessionId) => (subagentIds.includes(sessionId) ? { kind: 'subagent', sessionId } : undefined),
    },
  }
}

test('client bundle exports the Cordis plugin shape', async () => {
  const client = await loadClientBundle()
  assert.equal(client.name, 'dsh-dev-plugins-notifications')
  assert.deepEqual(client.inject, ['remote', 'remote.credentials', 'sessions', 'uiSession'])
  assert.equal(typeof client.apply, 'function')
  assert.equal(typeof client.__test.handleStatusChange, 'function')
})

test('notifications can be disabled by the host-injected config', async () => {
  const client = await loadClientBundle()
  const browser = installBrowser({ config: { enabled: false } })
  try {
    assert.equal(client.__test.enabled(), false)
  } finally {
    browser.restore()
  }
})

test('a finished non-subagent session emits one completion notification', async () => {
  const client = await loadClientBundle()
  const sent = []
  const sessions = { s1: row('Fix the deploy') }
  const previous = new Map([['s1', { running: true, pendingInteraction: undefined }]])
  const next = new Map([['s1', { running: false, pendingInteraction: undefined }]])
  client.__test.handleStatusChange(previous, next, sessionContext(sessions), (message) => sent.push(message))
  assert.equal(sent.length, 1)
  assert.match(sent[0].title, /Task finished: Fix the deploy/u)
  assert.match(sent[0].tag, /s1:complete/u)
})

test('an agent error replaces the completion notification and keeps the detail', async () => {
  const client = await loadClientBundle()
  const sent = []
  const sessions = { s1: row('Broken model') }
  const errors = new Map()
  client.__test.recordAgentError(errors, 's1', 'DeepSeek request failed: 401 Unauthorized', 1000)
  const previous = new Map([['s1', { running: true, pendingInteraction: undefined }]])
  const next = new Map([['s1', { running: false, pendingInteraction: undefined }]])
  client.__test.handleStatusChange(previous, next, sessionContext(sessions), (message) => sent.push(message), errors, 1000)
  assert.equal(sent.length, 1)
  assert.match(sent[0].title, /Task failed: Broken model/u)
  assert.match(sent[0].body, /401 Unauthorized/u)
  assert.match(sent[0].tag, /s1:error/u)
  assert.equal(errors.size, 0)
})

test('a stale agent error falls back to a completion notification', async () => {
  const client = await loadClientBundle()
  const sent = []
  const sessions = { s1: row('Old failure') }
  const errors = new Map()
  client.__test.recordAgentError(errors, 's1', 'old failure', 1000)
  const previous = new Map([['s1', { running: true, pendingInteraction: undefined }]])
  const next = new Map([['s1', { running: false, pendingInteraction: undefined }]])
  client.__test.handleStatusChange(previous, next, sessionContext(sessions), (message) => sent.push(message), errors, 30000)
  assert.equal(sent.length, 1)
  assert.match(sent[0].title, /Task finished: Old failure/u)
  assert.equal(errors.size, 0)
})

test('an unlisted session is not guessed into a notification', async () => {
  const client = await loadClientBundle()
  const sent = []
  const previous = new Map([['missing', { running: true, pendingInteraction: undefined }]])
  const next = new Map([['missing', { running: false, pendingInteraction: undefined }]])
  client.__test.handleStatusChange(previous, next, sessionContext({}), (message) => sent.push(message))
  assert.deepEqual(sent, [])
})

test('a team subagent row is skipped by origin/depth without a parent link', async () => {
  const client = await loadClientBundle()
  const sent = []
  const sessions = {
    team: row('Team reviewer', { origin: 'subagent' }),
    child: row('Child row', { depth: 1 }),
  }
  const previous = new Map([
    ['team', { running: true, pendingInteraction: undefined }],
    ['child', { running: true, pendingInteraction: undefined }],
  ])
  const next = new Map([
    ['team', { running: false, pendingInteraction: undefined }],
    ['child', { running: false, pendingInteraction: undefined }],
  ])
  client.__test.handleStatusChange(previous, next, sessionContext(sessions), (message) => sent.push(message))
  assert.deepEqual(sent, [])
})

test('a main-view session still emits for the background visibility gate', async () => {
  const client = await loadClientBundle()
  const sent = []
  const sessions = { s1: row('Current task', { retainedBy: { mainView: 1 } }) }
  const previous = new Map([['s1', { running: true, pendingInteraction: undefined }]])
  const next = new Map([['s1', { running: false, pendingInteraction: undefined }]])
  client.__test.handleStatusChange(previous, next, sessionContext(sessions), (message) => sent.push(message))
  assert.equal(sent.length, 1)
  assert.match(sent[0].title, /Task finished: Current task/u)
})

test('a subagent absent from the session list is still skipped', async () => {
  const client = await loadClientBundle()
  const sent = []
  const previous = new Map([['child', { running: true, pendingInteraction: undefined }]])
  const next = new Map([['child', { running: false, pendingInteraction: undefined }]])
  client.__test.handleStatusChange(
    previous,
    next,
    sessionContext({}, ['child']),
    (message) => sent.push(message),
  )
  assert.deepEqual(sent, [])
})

test('a list row with a projected parentId link is skipped like a subagent', async () => {
  const client = await loadClientBundle()
  const sent = []
  const sessions = { child: row('Managed child', { parentId: 's1' }) }
  const previous = new Map([['child', { running: true, pendingInteraction: undefined }]])
  const next = new Map([['child', { running: false, pendingInteraction: undefined }]])
  client.__test.handleStatusChange(previous, next, sessionContext(sessions), (message) => sent.push(message))
  assert.deepEqual(sent, [])
})

test('a raw parentSessionId row and removed sessions are skipped', async () => {
  const client = await loadClientBundle()
  const sent = []
  const sessions = {
    child: row('Child', { parentSessionId: 's1' }),
    gone: row('Gone', { removed: true }),
  }
  const previous = new Map()
  const next = new Map([
    ['child', { running: false, pendingInteraction: undefined }],
    ['gone', { running: false, pendingInteraction: undefined }],
  ])
  client.__test.handleStatusChange(previous, next, sessionContext(sessions), (message) => sent.push(message))
  assert.deepEqual(sent, [])
})

test('a new pending question emits an unpinned input notification', async () => {
  const client = await loadClientBundle()
  FakeNotification.reset('granted')
  const browser = installBrowser()
  const fixture = fakeContext({ s1: row('Review plan') })
  try {
    client.apply(fixture.ctx)
    fixture.push(new Map([['s1', { running: true, pendingInteraction: undefined }]]))
    fixture.push(new Map([['s1', {
      running: true,
      pendingInteraction: { key: 'question-1', kind: 'question', sessionId: 's1' },
    }]]))
    assert.equal(FakeNotification.sent.length, 1)
    assert.match(FakeNotification.sent[0].title, /Input needed: Review plan/u)
    // A pinned notification takes macOS's out-of-process alert path, whose
    // click races the browser activation and swallows the first page click.
    assert.equal('requireInteraction' in FakeNotification.sent[0].options, false)
  } finally {
    FakeNotification.reset('granted')
    fixture.ctx.disposers.forEach((dispose) => dispose?.())
    browser.restore()
  }
})

test('an approval notification names the tool and is not repeated for the same request', async () => {
  const client = await loadClientBundle()
  const sent = []
  const sessions = { s1: row('Ship it') }
  const pending = { key: 'approval-1', kind: 'approval', toolName: 'bash', sessionId: 's1' }
  const previous = new Map([['s1', { running: true, pendingInteraction: undefined }]])
  const next = new Map([['s1', { running: true, pendingInteraction: pending }]])
  client.__test.handleStatusChange(previous, next, sessionContext(sessions), (message) => sent.push(message))
  assert.match(sent[0].title, /Approval needed: Ship it/u)
  assert.match(sent[0].body, /bash/u)

  const repeated = []
  client.__test.handleStatusChange(next, next, sessionContext(sessions), (message) => repeated.push(message))
  assert.deepEqual(repeated, [])
})

test('a session that finishes after answering does notify completion', async () => {
  const client = await loadClientBundle()
  const sent = []
  const sessions = { s1: row('Demo') }
  const pending = new Map([['s1', {
    running: true,
    pendingInteraction: { key: 'q', kind: 'question', sessionId: 's1' },
  }]])
  const done = new Map([['s1', { running: false, pendingInteraction: undefined }]])
  client.__test.handleStatusChange(pending, done, sessionContext(sessions), (message) => sent.push(message))
  assert.equal(sent.length, 1)
  assert.match(sent[0].title, /Task finished: Demo/u)
})

test('the main session is silent while visible but a background session notifies', async () => {
  const client = await loadClientBundle()
  const browser = installBrowser({ visibilityState: 'visible', focused: true })
  try {
    assert.equal(client.__test.announce({ title: 'Main', body: 'Body', mainSession: true }), undefined)
    assert.equal(FakeNotification.sent.length, 0)
    const sent = client.__test.announce({ title: 'Background', body: 'Body', mainSession: false })
    assert.equal(sent.title, 'Background')
    assert.equal(FakeNotification.sent.length, 1)
  } finally {
    browser.restore()
  }
})

test('the main session notifies once the page is hidden', async () => {
  const client = await loadClientBundle()
  const browser = installBrowser({ visibilityState: 'hidden', focused: false })
  try {
    const sent = client.__test.announce({ title: 'Main hidden', body: 'Body', mainSession: true })
    assert.equal(sent.title, 'Main hidden')
  } finally {
    browser.restore()
  }
})

test('announce respects the browser permission', async () => {
  const client = await loadClientBundle()
  FakeNotification.reset('denied')
  const browser = installBrowser()
  try {
    assert.equal(client.__test.announce({ title: 'Blocked', body: 'Body' }), undefined)
    FakeNotification.reset('granted')
    const notification = client.__test.announce({ title: 'Shown', body: 'Body' })
    assert.equal(notification.title, 'Shown')
    assert.equal(FakeNotification.sent.length, 1)
  } finally {
    browser.restore()
  }
})

test('a notification click opens its session without refocusing the window', async () => {
  const client = await loadClientBundle()
  FakeNotification.reset('granted')
  const browser = installBrowser({ visibilityState: 'hidden' })
  const opened = []
  let focused = false
  const previousFocus = globalThis.focus
  globalThis.focus = () => {
    focused = true
  }
  try {
    client.__test.installSessionOpener({
      get: (name) => (name === 'uiWorkspace' ? { openSession: (sessionId) => opened.push(sessionId) } : undefined),
    })
    const notification = client.__test.announce({
      title: 'Task finished',
      body: 'Done',
      tag: 's1:complete',
      sessionId: 's1',
      mainSession: false,
    })
    assert.ok(notification)
    assert.equal('requireInteraction' in notification.options, false)
    notification.onclick()
    assert.equal(focused, false)
    assert.deepEqual(opened, ['s1'])
    assert.equal(notification.closed, true)
  } finally {
    if (previousFocus === undefined) delete globalThis.focus
    else globalThis.focus = previousFocus
    browser.restore()
  }
})

test('a notification click still closes when workspace navigation is unavailable', async () => {
  const client = await loadClientBundle()
  FakeNotification.reset('granted')
  client.__test.installSessionOpener({ get: () => undefined })
  const browser = installBrowser({ visibilityState: 'hidden' })
  try {
    const notification = client.__test.announce({
      title: 'Task finished',
      body: 'Done',
      tag: 's1:complete',
      sessionId: 's1',
      mainSession: false,
    })
    assert.ok(notification)
    notification.onclick()
    assert.equal(notification.closed, true)
  } finally {
    browser.restore()
  }
})

test('notifications go through the worker once it is active', async () => {
  const client = await loadClientBundle()
  FakeNotification.reset('granted')
  const browser = installBrowser({ visibilityState: 'hidden' })
  const worker = installServiceWorker()
  try {
    const dispose = client.__test.installNotificationWorker()
    await settle()
    assert.deepEqual(worker.calls.register, [
      { url: 'https://dsh.test/dsh-dev-plugins/sw.js', options: { scope: 'https://dsh.test/' } },
    ])
    const shown = client.__test.announce({
      title: 'Task finished',
      body: 'Done',
      tag: 's1:complete',
      sessionId: 's1',
      notifyKind: 'complete',
      mainSession: false,
    })
    assert.equal(shown, undefined)
    assert.equal(worker.calls.shown.length, 1)
    assert.equal(worker.calls.shown[0].title, 'Task finished')
    assert.deepEqual(worker.calls.shown[0].options.data, { sessionId: 's1' })
    assert.equal('requireInteraction' in worker.calls.shown[0].options, false)
    // The page constructor is only the fallback now.
    assert.equal(FakeNotification.sent.length, 0)
    dispose()
  } finally {
    worker.restore()
    browser.restore()
  }
})

test('a rejected worker notification falls back to the page', async () => {
  const client = await loadClientBundle()
  FakeNotification.reset('granted')
  const browser = installBrowser({ visibilityState: 'hidden' })
  const worker = installServiceWorker({ rejectShown: true })
  try {
    const dispose = client.__test.installNotificationWorker()
    await settle()
    client.__test.announce({ title: 'Task finished', body: 'Done', tag: 's1:complete', sessionId: 's1', mainSession: false })
    await settle()
    assert.equal(worker.calls.shown.length, 1)
    assert.equal(FakeNotification.sent.length, 1)
    dispose()
  } finally {
    worker.restore()
    browser.restore()
  }
})

test('a worker message opens the notified session', async () => {
  const client = await loadClientBundle()
  const browser = installBrowser()
  const worker = installServiceWorker()
  const opened = []
  try {
    client.__test.installSessionOpener({
      get: (name) => (name === 'uiWorkspace' ? { openSession: (sessionId) => opened.push(sessionId) } : undefined),
    })
    const dispose = client.__test.installNotificationWorker()
    worker.emitMessage({ type: 'dsh-dev-plugins:open-session', sessionId: 's1' })
    worker.emitMessage({ type: 'dsh-dev-plugins:open-session', sessionId: '' })
    worker.emitMessage({ type: 'dsh-dev-plugins:unknown', sessionId: 's2' })
    assert.deepEqual(opened, ['s1'])
    dispose()
  } finally {
    client.__test.installSessionOpener({ get: () => undefined })
    worker.restore()
    browser.restore()
  }
})

test('the page reports its main session to the worker', async () => {
  const client = await loadClientBundle()
  const browser = installBrowser({ visibilityState: 'hidden' })
  const worker = installServiceWorker()
  try {
    const dispose = client.__test.installNotificationWorker()
    await settle()
    const sessions = { list: { getSnapshot: () => ({ byId: { s1: { retainedBy: { mainView: 1 } } } }) } }
    client.__test.syncViewing(sessions)
    assert.deepEqual(worker.calls.posted, [
      { type: 'dsh-dev-plugins:viewing', sessionId: 's1', focused: false },
    ])
    // An unchanged view is not posted again inside the refresh window.
    client.__test.syncViewing(sessions)
    assert.equal(worker.calls.posted.length, 1)
    dispose()
  } finally {
    worker.restore()
    browser.restore()
  }
})

test('the page reports its main session before the worker controls the tab', async () => {
  const client = await loadClientBundle()
  const browser = installBrowser({ visibilityState: 'hidden' })
  const worker = installServiceWorker()
  worker.container.controller = null
  try {
    const dispose = client.__test.installNotificationWorker()
    await settle()
    const sessions = { list: { getSnapshot: () => ({ byId: { s1: { retainedBy: { mainView: 1 } } } }) } }
    client.__test.syncViewing(sessions)
    assert.deepEqual(worker.calls.posted, [
      { type: 'dsh-dev-plugins:viewing', sessionId: 's1', focused: false },
    ])
    dispose()
  } finally {
    worker.restore()
    browser.restore()
  }
})

test('an unchanged view is re-posted after the refresh window', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] })
  const client = await loadClientBundle()
  const browser = installBrowser({ visibilityState: 'hidden' })
  const worker = installServiceWorker()
  try {
    const dispose = client.__test.installNotificationWorker()
    await settle()
    const sessions = { list: { getSnapshot: () => ({ byId: { s1: { retainedBy: { mainView: 1 } } } }) } }
    client.__test.syncViewing(sessions)
    assert.equal(worker.calls.posted.length, 1)
    t.mock.timers.tick(29999)
    client.__test.syncViewing(sessions)
    assert.equal(worker.calls.posted.length, 1)
    t.mock.timers.tick(2)
    client.__test.syncViewing(sessions)
    assert.equal(worker.calls.posted.length, 2)
    dispose()
  } finally {
    worker.restore()
    browser.restore()
  }
})

test('a worker click that arrives before the workspace resolves still opens the session', async () => {
  const client = await loadClientBundle()
  const browser = installBrowser()
  const worker = installServiceWorker()
  const opened = []
  try {
    client.__test.installSessionOpener({ get: () => undefined })
    const dispose = client.__test.installNotificationWorker()
    worker.emitMessage({ type: 'dsh-dev-plugins:open-session', sessionId: 's1' })
    assert.deepEqual(opened, [])
    client.__test.installSessionOpener({
      get: (name) => (name === 'uiWorkspace' ? { openSession: (sessionId) => opened.push(sessionId) } : undefined),
    })
    assert.deepEqual(opened, ['s1'])
    dispose()
  } finally {
    client.__test.installSessionOpener({ get: () => undefined })
    worker.restore()
    browser.restore()
  }
})

test('a failed worker registration keeps page notifications', async () => {
  const client = await loadClientBundle()
  FakeNotification.reset('granted')
  const browser = installBrowser({ visibilityState: 'hidden' })
  const worker = installServiceWorker()
  worker.container.register = () => Promise.reject(new Error('registration blocked'))
  worker.container.ready = new Promise(() => {})
  try {
    const dispose = client.__test.installNotificationWorker()
    await settle()
    const notification = client.__test.announce({
      title: 'Task finished',
      body: 'Done',
      tag: 's1:complete',
      sessionId: 's1',
      mainSession: false,
    })
    assert.ok(notification)
    assert.equal(worker.calls.shown.length, 0)
    assert.equal(FakeNotification.sent.length, 1)
    dispose()
  } finally {
    worker.restore()
    browser.restore()
  }
})

test('an inactive worker registration keeps page notifications', async () => {
  const client = await loadClientBundle()
  FakeNotification.reset('granted')
  const browser = installBrowser({ visibilityState: 'hidden' })
  const worker = installServiceWorker({ active: false })
  try {
    const dispose = client.__test.installNotificationWorker()
    await settle()
    client.__test.announce({ title: 'Task finished', body: 'Done', tag: 's1:complete', sessionId: 's1', mainSession: false })
    assert.equal(worker.calls.shown.length, 0)
    assert.equal(FakeNotification.sent.length, 1)
    dispose()
  } finally {
    worker.restore()
    browser.restore()
  }
})

test('apply subscribes to sessionStatus and notifies after the idle settle delay', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const client = await loadClientBundle()
  FakeNotification.reset('granted')
  const browser = installBrowser()
  try {
    const fixture = fakeContext({ s1: row('Background task') })
    client.apply(fixture.ctx)
    fixture.push(new Map([['s1', { running: true, pendingInteraction: undefined }]]))
    fixture.push(new Map([['s1', { running: false, pendingInteraction: undefined }]]))
    assert.equal(FakeNotification.sent.length, 0)
    t.mock.timers.tick(client.__test.SETTLE_MS)
    assert.equal(FakeNotification.sent.length, 1)
    assert.match(FakeNotification.sent[0].title, /Task finished: Background task/u)
    assert.equal(fixture.ctx.disposers.length, 5)
    fixture.ctx.disposers.forEach((dispose) => dispose?.())
  } finally {
    browser.restore()
  }
})

test('a missing nested status service keeps the other client features installed', async () => {
  const client = await loadClientBundle()
  FakeNotification.reset('granted')
  const browser = installBrowser()
  try {
    const fixture = fakeContext({ s1: row('Task') })
    delete fixture.ctx.uiSession.sessionStatus
    assert.doesNotThrow(() => client.apply(fixture.ctx))
    assert.ok(fixture.ctx.disposers.length > 0)
    fixture.ctx.disposers.forEach((dispose) => dispose?.())
  } finally {
    browser.restore()
  }
})

test('permission is requested once on the first gesture', async () => {
  const client = await loadClientBundle()
  FakeNotification.reset('default')
  const browser = installBrowser()
  try {
    client.__test.armPermissionRequest(FakeNotification)
    assert.equal(typeof browser.listeners.get('pointerdown'), 'function')
    browser.listeners.get('pointerdown')()
    browser.listeners.get('keydown')?.()
    assert.equal(FakeNotification.requests, 1)
  } finally {
    browser.restore()
  }
})

test('apply forwards api-session/error into a failure notification', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const client = await loadClientBundle()
  FakeNotification.reset('granted')
  const browser = installBrowser()
  try {
    const fixture = fakeContext({ s1: row('Broken task') })
    client.apply(fixture.ctx)
    const onError = fixture.remoteHandlers.get('api-session/error')
    assert.equal(typeof onError, 'function')
    fixture.push(new Map([['s1', { running: true, pendingInteraction: undefined }]]))
    onError('s1', 'connection reset by peer')
    fixture.push(new Map([['s1', { running: false, pendingInteraction: undefined }]]))
    t.mock.timers.tick(client.__test.SETTLE_MS)
    assert.equal(FakeNotification.sent.length, 1)
    assert.match(FakeNotification.sent[0].title, /Task failed: Broken task/u)
    assert.match(FakeNotification.sent[0].options.body, /connection reset by peer/u)
    assert.equal('requireInteraction' in FakeNotification.sent[0].options, false)
    fixture.ctx.disposers.forEach((dispose) => dispose?.())
  } finally {
    browser.restore()
  }
})

test('a quick retry cancels the pending notification', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const client = await loadClientBundle()
  FakeNotification.reset('granted')
  const browser = installBrowser()
  try {
    const fixture = fakeContext({ s1: row('Retrying task') })
    client.apply(fixture.ctx)
    fixture.push(new Map([['s1', { running: true, pendingInteraction: undefined }]]))
    fixture.push(new Map([['s1', { running: false, pendingInteraction: undefined }]]))
    fixture.push(new Map([['s1', { running: true, pendingInteraction: undefined }]]))
    t.mock.timers.tick(client.__test.SETTLE_MS)
    assert.equal(FakeNotification.sent.length, 0)
    fixture.ctx.disposers.forEach((dispose) => dispose?.())
  } finally {
    browser.restore()
  }
})

test('the boot manifest revision is parsed for the stale-page check', async () => {
  const client = await loadClientBundle()
  const html = '<script>globalThis["__DSH_BOOT__"] = {"rev":"boot","entries":[{"id":"other","rev":"x"},{"id":"dsh-dev-plugins","rev":"plugin-rev"}]}</script>'
  assert.equal(client.__test.parseBootRev(html), 'plugin-rev')
  assert.equal(client.__test.parseBootRev('<html></html>'), undefined)
  assert.equal(client.__test.bootEntryRev({ entries: [{ id: 'dsh-dev-plugins', rev: 'r' }] }), 'r')
})

test('another focused tab viewing the session suppresses the notification', async () => {
  const client = await loadClientBundle()
  const browser = installBrowser({ visibilityState: 'visible', focused: true })
  try {
    globalThis.localStorage.setItem('dsh-dev-plugins:viewing', JSON.stringify({
      pageId: 'other-tab',
      sessionId: 's1',
      focused: true,
      at: Date.now(),
    }))
    assert.equal(client.__test.anotherPageViewing('s1'), true)
    assert.equal(client.__test.anotherPageViewing('s2'), false)
  } finally {
    browser.restore()
  }
})

test('one tab claims a notification event so hidden tabs do not duplicate it', async () => {
  const client = await loadClientBundle()
  const browser = installBrowser()
  try {
    assert.equal(client.__test.claimNotification('s1', 'complete'), true)
    globalThis.localStorage.setItem(
      'dsh-dev-plugins:claim:s1:complete',
      JSON.stringify({ pageId: 'other-tab', at: Date.now() }),
    )
    assert.equal(client.__test.claimNotification('s1', 'complete'), false)
    assert.equal(client.__test.claimNotification('s1', 'error'), true)
  } finally {
    browser.restore()
  }
})

test('syncViewing publishes the focused main session and currentMainSessionId finds it', async () => {
  const client = await loadClientBundle()
  const browser = installBrowser({ visibilityState: 'visible', focused: true })
  try {
    const context = sessionContext({ s1: row('Main', { retainedBy: { mainView: 1 } }) })
    assert.equal(client.__test.currentMainSessionId(context.sessions), 's1')
    client.__test.syncViewing(context.sessions)
    const record = JSON.parse(globalThis.localStorage.getItem('dsh-dev-plugins:viewing'))
    assert.equal(record.sessionId, 's1')
    assert.equal(record.focused, true)
  } finally {
    browser.restore()
  }
})

test('apply without a Notification API installs only the composer rewrite', async () => {
  const client = await loadClientBundle()
  const previous = globalThis.Notification
  delete globalThis.Notification
  try {
    const fixture = fakeContext()
    client.apply(fixture.ctx)
    assert.equal(fixture.ctx.disposers.length, 1)
    fixture.ctx.disposers.forEach((dispose) => dispose?.())
  } finally {
    globalThis.Notification = previous
  }
})

test('token counts use compact units', async () => {
  const client = await loadClientBundle()
  assert.equal(client.__test.formatTokens(0), '0')
  assert.equal(client.__test.formatTokens(999), '999')
  assert.equal(client.__test.formatTokens(12345), '12.3K')
  assert.equal(client.__test.formatTokens(3456789), '3.46M')
  assert.equal(client.__test.formatTokens(1200000000), '1.20B')
  assert.equal(client.__test.formatTokens(Number.NaN), '0')
})

test('time presets produce local inclusive ranges', async () => {
  const client = await loadClientBundle()
  const now = new Date(2026, 10, 1, 15, 0, 0).getTime()
  const today = client.__test.rangeForPreset('today', now)
  assert.equal(today.from, new Date(2026, 10, 1, 0, 0, 0, 0).getTime())
  assert.equal(today.to, now)
  const last7 = client.__test.rangeForPreset('7d', now)
  assert.equal(last7.from, new Date(2026, 9, 26, 0, 0, 0, 0).getTime())
  assert.deepEqual(client.__test.rangeForPreset('all', now), { from: null, to: null })
  const custom = client.__test.rangeForPreset('custom', now, '2026-10-01', '2026-10-03')
  assert.equal(custom.from, new Date(2026, 9, 1, 0, 0, 0, 0).getTime())
  assert.equal(custom.to, new Date(2026, 9, 3, 23, 59, 59, 999).getTime())
  assert.deepEqual(client.__test.rangeForPreset('custom', now, 'bad', '2026-10-03'), { from: null, to: null })
  assert.equal(client.__test.parseDateInput('2026-02-30'), undefined)
  assert.equal(client.__test.localDateInputValue(new Date(2026, 0, 2).getTime()), '2026-01-02')
})

test('the data URL keeps the proxy mount prefix and adds query values', async () => {
  const client = await loadClientBundle()
  const url = client.__test.statsDataUrl('https://dsh.example.com/ui/', {
    from: 100,
    to: 200,
    timeZone: 'Asia/Shanghai',
    refresh: true,
  })
  assert.equal(url.pathname, '/ui/dsh-dev-plugins/stats/data')
  assert.equal(url.searchParams.get('from'), '100')
  assert.equal(url.searchParams.get('to'), '200')
  assert.equal(url.searchParams.get('tz'), 'Asia/Shanghai')
  assert.equal(url.searchParams.get('refresh'), '1')
  const root = client.__test.statsDataUrl('https://dsh.example.com/', {})
  assert.equal(root.pathname, '/dsh-dev-plugins/stats/data')
})

test('apply registers the statistics panel and its sidebar entry', async () => {
  const client = await loadClientBundle({ react: { createElement: () => undefined } })
  const browser = installBrowser()
  const previous = globalThis.__DSH_DEV_PLUGINS_STATS__
  const previousRecent = globalThis.__DSH_DEV_PLUGINS_RECENT_TPS__
  const previousDraft = globalThis.__DSH_DEV_PLUGINS_DRAFT__
  delete globalThis.__DSH_DEV_PLUGINS_STATS__
  globalThis.__DSH_DEV_PLUGINS_RECENT_TPS__ = { enabled: false }
  globalThis.__DSH_DEV_PLUGINS_DRAFT__ = { enabled: false }
  try {
    const seats = []
    const registrations = []
    const fixture = fakeContext({ s1: row('Background task') })
    fixture.ctx.slots = {
      inject(seat, callback) {
        seats.push(seat)
        return callback()
      },
      register(registration) {
        registrations.push(registration)
        return () => {}
      },
    }
    fixture.ctx.locale = {
      register: () => () => {},
      bind: () => (key) => key,
    }
    client.apply(fixture.ctx)
    assert.deepEqual(seats, ['main', 'sidebar.panellist'])
    assert.deepEqual(registrations.map((registration) => registration.name), ['main', 'sidebar.panellist'])
    assert.equal(registrations[0].key, 'token-stats')
    assert.equal(registrations[1].id, 'token-stats')
    assert.equal(registrations[1].order, 55)
    fixture.ctx.disposers.forEach((dispose) => dispose?.())
  } finally {
    if (previous === undefined) delete globalThis.__DSH_DEV_PLUGINS_STATS__
    else globalThis.__DSH_DEV_PLUGINS_STATS__ = previous
    if (previousRecent === undefined) delete globalThis.__DSH_DEV_PLUGINS_RECENT_TPS__
    else globalThis.__DSH_DEV_PLUGINS_RECENT_TPS__ = previousRecent
    if (previousDraft === undefined) delete globalThis.__DSH_DEV_PLUGINS_DRAFT__
    else globalThis.__DSH_DEV_PLUGINS_DRAFT__ = previousDraft
    browser.restore()
  }
})

test('a disabled host statistics switch installs no panel', async () => {
  const client = await loadClientBundle({ react: { createElement: () => undefined } })
  const browser = installBrowser()
  const previous = globalThis.__DSH_DEV_PLUGINS_STATS__
  const previousRecent = globalThis.__DSH_DEV_PLUGINS_RECENT_TPS__
  const previousDraft = globalThis.__DSH_DEV_PLUGINS_DRAFT__
  try {
    globalThis.__DSH_DEV_PLUGINS_STATS__ = { enabled: false }
    globalThis.__DSH_DEV_PLUGINS_RECENT_TPS__ = { enabled: false }
    globalThis.__DSH_DEV_PLUGINS_DRAFT__ = { enabled: false }
    const seats = []
    const fixture = fakeContext()
    fixture.ctx.slots = {
      inject(seat, callback) {
        seats.push(seat)
        return callback()
      },
      register: () => () => {},
    }
    fixture.ctx.locale = { register: () => () => {}, bind: () => (key) => key }
    client.apply(fixture.ctx)
    assert.deepEqual(seats, [])
    assert.equal(client.__test.statsEnabled(), false)
    fixture.ctx.disposers.forEach((dispose) => dispose?.())
  } finally {
    if (previous === undefined) delete globalThis.__DSH_DEV_PLUGINS_STATS__
    else globalThis.__DSH_DEV_PLUGINS_STATS__ = previous
    if (previousRecent === undefined) delete globalThis.__DSH_DEV_PLUGINS_RECENT_TPS__
    else globalThis.__DSH_DEV_PLUGINS_RECENT_TPS__ = previousRecent
    if (previousDraft === undefined) delete globalThis.__DSH_DEV_PLUGINS_DRAFT__
    else globalThis.__DSH_DEV_PLUGINS_DRAFT__ = previousDraft
    browser.restore()
  }
})

test('the recent-TPS reading averages settled steps inside the trailing window', async () => {
  const client = await loadClientBundle()
  const now = 1_700_000_000_000
  const nodes = [
    // 500 tokens over 10s.
    { kind: 'assistant', timing: { firstTokenTime: now - 60_000, completedTime: now - 50_000 }, usage: { outputTokens: 500 } },
    // 900 tokens over 10s, completing at the window edge.
    {
      kind: 'assistant',
      timing: {
        firstTokenTime: now - client.__test.RECENT_TPS_WINDOW_MS + 8_000,
        completedTime: now - client.__test.RECENT_TPS_WINDOW_MS + 18_000,
      },
      usage: { outputTokens: 900 },
    },
    // Outside the window.
    { kind: 'assistant', timing: { firstTokenTime: now - 900_000, completedTime: now - 600_001 }, usage: { outputTokens: 9_999 } },
    // No provider usage.
    { kind: 'assistant', timing: { firstTokenTime: now - 10_000, completedTime: now - 5_000 } },
    // Not an assistant step.
    { kind: 'user', timing: { firstTokenTime: now - 10_000, completedTime: now - 5_000 }, usage: { outputTokens: 100 } },
  ]
  assert.equal(client.__test.RECENT_TPS_WINDOW_MS, 300_000)
  assert.equal(client.__test.recentTpsReading(nodes, now), 70)
  // A step that started before the window contributes only its overlap:
  // 10 tok/s for 240s plus 30 tok/s for 10s.
  const overlapping = [
    { kind: 'assistant', timing: { firstTokenTime: now - 600_000, completedTime: now - 60_000 }, usage: { outputTokens: 5_400 } },
    { kind: 'assistant', timing: { firstTokenTime: now - 20_000, completedTime: now - 10_000 }, usage: { outputTokens: 300 } },
  ]
  assert.ok(Math.abs(client.__test.recentTpsReading(overlapping, now) - 10.8) < 1e-9)
  // The Host projection carries the same samples; the fold must match.
  const samples = nodes
    .filter((node) => node.kind === 'assistant' && typeof node.usage?.outputTokens === 'number')
    .map((node) => [node.timing.firstTokenTime, node.timing.completedTime, node.usage.outputTokens])
  assert.equal(client.__test.recentTpsFromSamples(samples, now), 70)
  assert.equal(client.__test.recentTpsFromSamples([], now), null)
  assert.equal(client.__test.recentTpsFromSamples(undefined, now), null)
  assert.equal(
    client.__test.recentTpsFromSamples([[now - 10_000, now - 5_000]], now),
    null,
  )
  assert.equal(client.__test.recentTpsReading(nodes, now, 1_000), null)
  assert.equal(client.__test.recentTpsReading([], now), null)
  assert.equal(client.__test.recentTpsReading(undefined, now), null)
  assert.equal(client.__test.formatTps(70.4), '70')
  assert.equal(client.__test.formatTps(9.94), '9.9')
  assert.equal(client.__test.formatTps(-1), '0')
})

test('the recent-TPS switch is read from the host-injected global', async () => {
  const client = await loadClientBundle()
  const previous = globalThis.__DSH_DEV_PLUGINS_RECENT_TPS__
  try {
    delete globalThis.__DSH_DEV_PLUGINS_RECENT_TPS__
    assert.equal(client.__test.recentTpsEnabled(), true)
    globalThis.__DSH_DEV_PLUGINS_RECENT_TPS__ = { enabled: false }
    assert.equal(client.__test.recentTpsEnabled(), false)
    globalThis.__DSH_DEV_PLUGINS_RECENT_TPS__ = { enabled: true }
    assert.equal(client.__test.recentTpsEnabled(), true)
  } finally {
    if (previous === undefined) delete globalThis.__DSH_DEV_PLUGINS_RECENT_TPS__
    else globalThis.__DSH_DEV_PLUGINS_RECENT_TPS__ = previous
  }
})

test('the recent-TPS reading replaces the activity dock cell', async () => {
  const client = await loadClientBundle({ react: { createElement: () => undefined } })
  const browser = installBrowser()
  try {
    const seats = []
    const registrations = []
    const fixture = fakeContext()
    fixture.ctx.slots = {
      inject(seat, callback) {
        seats.push(seat)
        return callback()
      },
      register(registration) {
        registrations.push(registration)
        return () => {}
      },
    }
    fixture.ctx.locale = { register: () => () => {}, bind: () => (key) => key }
    assert.equal(client.__test.installRecentTpsWith(fixture.ctx), true)
    assert.deepEqual(seats, ['conversation.composer.dock'])
    assert.deepEqual(
      registrations.map(({ name: slot, id, order, priority, locale }) => ({ slot, id, order, priority, locale })),
      [{
        slot: 'conversation.composer.dock',
        id: 'activity',
        order: 0,
        priority: -1,
        locale: 'dsh-dev-plugins.recent-tps',
      }],
    )
    assert.equal(registrations[0].inject, undefined)
    fixture.ctx.disposers.forEach((dispose) => dispose?.())
  } finally {
    browser.restore()
  }
})

/** Fake React surface for the replaced activity pill. */
function activityReact() {
  return {
    Fragment: {},
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useRef: () => ({ current: null }),
    useMemo: (factory) => factory(),
    useEffect: () => {},
  }
}

/** Translate seat that yields readable strings for the pill and its rows. */
function activityTranslate() {
  return (key, params) => {
    switch (key) {
      case 'counts':
        return `${params.turns} turns, ${params.steps} steps`
      case 'tps':
        return `${params.tps} tok/s`
      case 'seconds':
        return `${params.seconds}s`
      case 'minutes':
        return `${params.minutes}m${params.seconds}s`
      default:
        return key
    }
  }
}

/** Every string inside a fake element tree. */
function textsOf(node, out = []) {
  if (typeof node === 'string') out.push(node)
  else if (Array.isArray(node)) node.forEach((child) => textsOf(child, out))
  else if (node !== null && typeof node === 'object') (node.children ?? []).forEach((child) => textsOf(child, out))
  return out
}

test('the replaced activity pill shows only the trailing speed', async () => {
  const client = await loadClientBundle({ react: activityReact() })
  const browser = installBrowser()
  try {
    let component
    const fixture = fakeContext()
    fixture.ctx.slots = {
      inject: (seat, callback) => callback(),
      register: (registration, registered) => {
        component = registered
        return () => {}
      },
    }
    fixture.ctx.locale = { register: () => () => {}, bind: () => activityTranslate() }
    assert.equal(client.__test.installRecentTpsWith(fixture.ctx), true)
    const now = Date.now()
    const sessionStats = {
      turns: 2,
      steps: 3,
      llmMs: 4_000,
      toolMs: 0,
      ttftMs: 2_000,
      ttftSteps: 1,
      decodeMs: 10_000,
      decodeTokens: 1_000,
    }
    const render = ({ samples, nodes = [] } = {}) => component({
      useChat: (selector) => selector({ legacy: { nodes } }),
      useProjection: (key) => {
        if (key === 'sessionStats') return sessionStats
        if (key === 'devPluginsRecentTps') return samples === undefined ? undefined : { samples }
        return undefined
      },
    })
    const recentSamples = [[now - 5_000, now - 1_000, 100]]
    const detailed = render({ samples: recentSamples })
    assert.equal(detailed.props['data-composer-stat'], 'activity')
    // Counts stay in front of the single trailing TPS; the whole-session
    // reading stays in the dialog.
    const detailedText = textsOf(detailed)
    assert.deepEqual(detailedText, ['2 turns, 3 steps', '·', '25 tok/s'])
    assert.equal(detailedText.filter((text) => text.includes('tok/s')).length, 1)

    // Without a trailing reading the pill falls back to the counts, keeping the dialog reachable.
    assert.deepEqual(textsOf(render()), ['2 turns, 3 steps'])

    // The paged Chat nodes still feed the fallback.
    const fallbackNodes = [
      { kind: 'assistant', timing: { firstTokenTime: now - 5_000, completedTime: now - 1_000 }, usage: { outputTokens: 100 } },
    ]
    assert.ok(textsOf(render({ nodes: fallbackNodes })).includes('25 tok/s'))
    fixture.ctx.disposers.forEach((dispose) => dispose?.())
  } finally {
    browser.restore()
  }
})

test('the replaced activity dialog keeps the whole-session rows and adds the trailing one', async () => {
  const client = await loadClientBundle()
  const t = activityTranslate()
  const stats = {
    turns: 2,
    steps: 3,
    llmMs: 61_000,
    toolMs: 5_000,
    ttftMs: 2_000,
    ttftSteps: 1,
    decodeMs: 10_000,
    decodeTokens: 1_000,
  }
  assert.deepEqual(client.__test.activityRows(stats, 100, 25, t), [
    { label: 'modelTime', value: '1m1s' },
    { label: 'toolTime', value: '5s' },
    { label: 'ttft', value: '2s' },
    { label: 'speed', value: '100 tok/s' },
    { label: 'recent', value: '25 tok/s' },
  ])
  const empty = { turns: 0, steps: 0, llmMs: 0, toolMs: 0, ttftMs: 0, ttftSteps: 0, decodeMs: 0, decodeTokens: 0 }
  assert.deepEqual(client.__test.activityRows(empty, null, null, t), [])
})

test('apply installs the replaced activity pill while its host switch is on', async () => {
  const client = await loadClientBundle({ react: { createElement: () => undefined } })
  const browser = installBrowser()
  const previousStats = globalThis.__DSH_DEV_PLUGINS_STATS__
  const previousRecent = globalThis.__DSH_DEV_PLUGINS_RECENT_TPS__
  const previousDraft = globalThis.__DSH_DEV_PLUGINS_DRAFT__
  delete globalThis.__DSH_DEV_PLUGINS_STATS__
  delete globalThis.__DSH_DEV_PLUGINS_RECENT_TPS__
  globalThis.__DSH_DEV_PLUGINS_DRAFT__ = { enabled: false }
  try {
    const seats = []
    const registrations = []
    const fixture = fakeContext()
    fixture.ctx.slots = {
      inject(seat, callback) {
        seats.push(seat)
        return callback()
      },
      register(registration) {
        registrations.push(registration)
        return () => {}
      },
    }
    fixture.ctx.locale = { register: () => () => {}, bind: () => (key) => key }
    client.apply(fixture.ctx)
    assert.ok(seats.includes('conversation.composer.dock'))
    assert.ok(registrations.some((registration) => registration.id === 'activity'))
    fixture.ctx.disposers.forEach((dispose) => dispose?.())

    const offSeats = []
    const offRegistrations = []
    globalThis.__DSH_DEV_PLUGINS_RECENT_TPS__ = { enabled: false }
    const offFixture = fakeContext()
    offFixture.ctx.slots = {
      inject(seat, callback) {
        offSeats.push(seat)
        return callback()
      },
      register(registration) {
        offRegistrations.push(registration)
        return () => {}
      },
    }
    offFixture.ctx.locale = { register: () => () => {}, bind: () => (key) => key }
    client.apply(offFixture.ctx)
    assert.equal(offSeats.includes('conversation.composer.dock'), false)
    assert.equal(offRegistrations.some((registration) => registration.id === 'activity'), false)
    offFixture.ctx.disposers.forEach((dispose) => dispose?.())
  } finally {
    if (previousStats === undefined) delete globalThis.__DSH_DEV_PLUGINS_STATS__
    else globalThis.__DSH_DEV_PLUGINS_STATS__ = previousStats
    if (previousRecent === undefined) delete globalThis.__DSH_DEV_PLUGINS_RECENT_TPS__
    else globalThis.__DSH_DEV_PLUGINS_RECENT_TPS__ = previousRecent
    if (previousDraft === undefined) delete globalThis.__DSH_DEV_PLUGINS_DRAFT__
    else globalThis.__DSH_DEV_PLUGINS_DRAFT__ = previousDraft
    browser.restore()
  }
})

test('the settings section exposes one switch per bundle feature', async () => {
  const calls = []
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
    useEffect: () => {},
  }
  const client = await loadClientBundle({ react })
  const registrations = []
  const components = []
  const effects = []
  let snapshot = {
    status: 'ready',
    writable: true,
    value: {
      loginPage: true,
      notifications: true,
      statsPage: true,
      recentTps: true,
      composerNewline: true,
      draftBox: true,
      browserControl: true,
    },
  }
  const form = {
    subscribe: () => () => {},
    getSnapshot: () => snapshot,
    set: async (field, value) => {
      calls.push([field, value])
      return true
    },
  }
  const ctx = {
    configForms: {
      get(id) {
        assert.equal(id, 'dsh-dev-plugins')
        return form
      },
      whileServed(namespaces, register) {
        assert.deepEqual(namespaces, ['dsh-dev-plugins'])
        return register()
      },
    },
    slots: {
      inject(seat, callback) {
        assert.equal(seat, 'settings.section')
        return callback()
      },
      register(registration, component) {
        registrations.push(registration)
        components.push(component)
        return () => {}
      },
    },
    locale: { register: () => () => {}, bind: () => (key) => key },
    effect(callback, label) {
      effects.push(label)
      return callback()
    },
  }
  assert.equal(client.__test.installSettingsPanelWith(ctx), true)
  assert.equal(registrations.length, 1)
  assert.equal(registrations[0].name, 'settings.section')
  assert.equal(registrations[0].id, 'dsh-dev-plugins')
  assert.equal(registrations[0].order, 40)
  assert.equal(registrations[0].locale, 'dsh-dev-plugins.settings')
  assert.equal(registrations[0].label(), 'nav')
  assert.deepEqual(effects, ['dsh-dev-plugins: settings dictionaries', 'dsh-dev-plugins: settings page'])

  const flatten = (node, out = []) => {
    if (Array.isArray(node)) {
      for (const child of node) flatten(child, out)
      return out
    }
    if (node === null || node === undefined || typeof node !== 'object') return out
    out.push(node)
    for (const child of node.children ?? []) flatten(child, out)
    return out
  }
  const page = components[0]({ t: (key) => key })
  const switches = flatten(page).filter((node) => node.type === 'button' && node.props.role === 'switch')
  assert.equal(switches.length, 8)
  assert.deepEqual(
    switches.map((node) => node.props['aria-label']),
    [
      'loginPage',
      'notifications',
      'statsPage',
      'recentTps',
      'composerNewline',
      'draftBox',
      'browserControl',
      'keyRotationEnabled',
    ],
  )
  assert.equal(switches[0].props['aria-checked'], 'true')
  switches[0].props.onClick()
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(calls, [['loginPage', false]])

  const inputs = flatten(page).filter((node) => node.type === 'input')
  assert.equal(inputs.length, 4)
  assert.deepEqual(inputs.map((node) => node.props.type), ['text', 'password', 'number', 'number'])
  assert.deepEqual(inputs.map((node) => node.props.value), ['', '', '5', '5'])
  const saveButtons = flatten(page).filter((node) => node.type === 'button' && node.props.className === 'dsh-settings-save')
  assert.equal(saveButtons.length, 3)
  assert.equal(saveButtons.slice(0, 2).every((node) => node.props.disabled), true)

  snapshot = { ...snapshot, writable: false }
  const readOnlyPage = components[0]({ t: (key) => key })
  const readOnlySwitches = flatten(readOnlyPage).filter((node) => node.type === 'button' && node.props.role === 'switch')
  assert.equal(readOnlySwitches.every((node) => node.props.disabled), true)
})

test('the key rotation list stores keys and account order', async () => {
  const calls = []
  const hookSlots = []
  let hookIndex = 0
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState: (initial) => {
      const index = hookIndex
      hookIndex += 1
      if (!(index in hookSlots)) hookSlots[index] = typeof initial === 'function' ? initial() : initial
      return [
        hookSlots[index],
        (value) => {
          hookSlots[index] = typeof value === 'function' ? value(hookSlots[index]) : value
        },
      ]
    },
    useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
    useEffect: () => {},
  }
  const client = await loadClientBundle({ react })
  const components = []
  const accounts = [
    { ref: 'OPEN_DESIGN_API_KEY', label: '' },
    { ref: 'OPEN_DESIGN_API_KEY_2', label: '' },
  ]
  const snapshot = {
    status: 'ready',
    writable: true,
    value: {
      keyRotationEnabled: true,
      keyRotationProvider: 'open-design',
      keyRotationCooldownHours: 4,
      keyRotationProbeMinutes: 5,
      keyRotationAccounts: accounts,
    },
  }
  const form = {
    subscribe: () => () => {},
    getSnapshot: () => snapshot,
    set: async (field, value) => {
      calls.push([field, value])
      return true
    },
  }
  const ctx = {
    remote: {
      credentials: {
        set: async (ref, value) => {
          calls.push(['credential', ref, value])
          return { ok: true }
        },
        unset: async (ref) => {
          calls.push(['unset', ref])
          return { ok: true }
        },
      },
    },
    configForms: {
      get: () => form,
      whileServed: (namespaces, register) => register(),
    },
    slots: {
      inject: (seat, callback) => callback(),
      register: (registration, component) => {
        components.push(component)
        return () => {}
      },
    },
    locale: { register: () => () => {}, bind: () => (key) => key },
    effect: (callback) => callback(),
  }
  assert.equal(client.__test.installSettingsPanelWith(ctx), true)
  const flatten = (node, out = []) => {
    if (Array.isArray(node)) {
      for (const child of node) flatten(child, out)
      return out
    }
    if (node === null || node === undefined || typeof node !== 'object') return out
    out.push(node)
    for (const child of node.children ?? []) flatten(child, out)
    return out
  }
  const render = () => {
    hookIndex = 0
    return components[0]({ t: (key) => key })
  }

  let page = render()
  const rows = flatten(page).filter((node) => node.type === 'div' && node.props.className === 'dsh-settings-row')
  const refs = flatten(page)
    .filter((node) => node.type === 'code' && node.props.className === 'dsh-key-rotation-ref')
    .map((node) => node.children[0])
  assert.deepEqual(refs, ['OPEN_DESIGN_API_KEY', 'OPEN_DESIGN_API_KEY_2'])

  const firstRow = rows.find((row) =>
    flatten(row).some((node) => node.type === 'code' && node.children[0] === 'OPEN_DESIGN_API_KEY'),
  )
  const keyInput = flatten(firstRow).find((node) => node.type === 'input')
  keyInput.props.onChange({ target: { value: 'sk-test' } })
  page = render()
  const firstRowAfter = flatten(page).find(
    (row) =>
      row.type === 'div' &&
      row.props.className === 'dsh-settings-row' &&
      flatten(row).some((node) => node.type === 'code' && node.children[0] === 'OPEN_DESIGN_API_KEY'),
  )
  const saveKey = flatten(firstRowAfter).find(
    (node) => node.type === 'button' && node.props.className === 'dsh-settings-save' && node.children[0] === 'save',
  )
  saveKey.props.onClick()
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(calls, [['credential', 'OPEN_DESIGN_API_KEY', 'sk-test']])

  page = render()
  const add = flatten(page).find(
    (node) => node.type === 'button' && node.children[0] === 'keyRotationAdd',
  )
  add.props.onClick()
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(calls.at(-1), [
    'keyRotationAccounts',
    [
      { ref: 'OPEN_DESIGN_API_KEY', label: '' },
      { ref: 'OPEN_DESIGN_API_KEY_2', label: '' },
      { ref: 'OPEN_DESIGN_API_KEY_3', label: '' },
    ],
  ])

  page = render()
  const down = flatten(page).find(
    (node) => node.type === 'button' && node.props['aria-label'] === 'down' && node.props.disabled === false,
  )
  down.props.onClick()
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(calls.at(-1), [
    'keyRotationAccounts',
    [
      { ref: 'OPEN_DESIGN_API_KEY_2', label: '' },
      { ref: 'OPEN_DESIGN_API_KEY', label: '' },
    ],
  ])

  calls.length = 0
  page = render()
  const probeInput = flatten(page).find(
    (node) => node.type === 'input' && node.props['aria-label'] === 'keyRotationProbe',
  )
  probeInput.props.onChange({ target: { value: '15' } })
  page = render()
  const probeInputAfter = flatten(page).find(
    (node) => node.type === 'input' && node.props['aria-label'] === 'keyRotationProbe',
  )
  assert.equal(probeInputAfter.props.value, '15')
  probeInputAfter.props.onBlur()
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(calls, [['keyRotationProbeMinutes', 15]])
})

test('the rotation panel only deletes credentials it generated', async () => {
  const client = await loadClientBundle()
  assert.equal(client.__test.generatedKeyRef('OPEN_DESIGN_API_KEY'), false)
  assert.equal(client.__test.generatedKeyRef('OPEN_DESIGN_API_KEY_2'), true)
  assert.equal(client.__test.generatedKeyRef('CUSTOM_OPEN_DESIGN_API_KEY'), false)
})

test('the Feishu fields save through the config form', async () => {
  const calls = []
  const hookSlots = []
  let hookIndex = 0
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState: (initial) => {
      const index = hookIndex
      hookIndex += 1
      if (!(index in hookSlots)) hookSlots[index] = typeof initial === 'function' ? initial() : initial
      return [
        hookSlots[index],
        (value) => {
          hookSlots[index] = typeof value === 'function' ? value(hookSlots[index]) : value
        },
      ]
    },
    useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
    useEffect: () => {},
  }
  const client = await loadClientBundle({ react })
  const components = []
  let snapshot = { status: 'ready', writable: true, value: { feishuWebhook: '', feishuSecret: '' } }
  const form = {
    subscribe: () => () => {},
    getSnapshot: () => snapshot,
    set: async (field, value) => {
      calls.push([field, value])
      return true
    },
  }
  const ctx = {
    configForms: {
      get: () => form,
      whileServed: (namespaces, register) => register(),
    },
    slots: {
      inject: (seat, callback) => callback(),
      register: (registration, component) => {
        components.push(component)
        return () => {}
      },
    },
    locale: { register: () => () => {}, bind: () => (key) => key },
    effect: (callback) => callback(),
  }
  assert.equal(client.__test.installSettingsPanelWith(ctx), true)
  const flatten = (node, out = []) => {
    if (Array.isArray(node)) {
      for (const child of node) flatten(child, out)
      return out
    }
    if (node === null || node === undefined || typeof node !== 'object') return out
    out.push(node)
    for (const child of node.children ?? []) flatten(child, out)
    return out
  }
  const render = () => {
    hookIndex = 0
    return components[0]({ t: (key) => key })
  }

  let page = render()
  let inputs = flatten(page).filter((node) => node.type === 'input')
  const webhook = 'https://open.feishu.cn/open-apis/bot/v2/hook/example'
  inputs[0].props.onChange({ target: { value: webhook } })
  page = render()
  inputs = flatten(page).filter((node) => node.type === 'input')
  assert.equal(inputs[0].props.value, webhook)
  const save = flatten(page).find((node) => node.type === 'button' && node.props.className === 'dsh-settings-save')
  assert.equal(save.props.disabled, false)
  save.props.onClick()
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(calls, [['feishuWebhook', webhook]])

  page = render()
  inputs = flatten(page).filter((node) => node.type === 'input')
  inputs[1].props.onChange({ target: { value: 'signature-secret' } })
  page = render()
  inputs = flatten(page).filter((node) => node.type === 'input')
  let prevented = false
  inputs[1].props.onKeyDown({
    key: 'Enter',
    preventDefault: () => {
      prevented = true
    },
  })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(prevented, true)
  assert.deepEqual(calls, [
    ['feishuWebhook', webhook],
    ['feishuSecret', 'signature-secret'],
  ])

  snapshot = { ...snapshot, writable: false }
  const readOnlyPage = render()
  const readOnlyInputs = flatten(readOnlyPage).filter((node) => node.type === 'input')
  assert.equal(readOnlyInputs.every((node) => node.props.disabled), true)
})

test('the composer switch is read from the host-injected global', async () => {
  const client = await loadClientBundle()
  const previous = globalThis.__DSH_DEV_PLUGINS_COMPOSER__
  try {
    delete globalThis.__DSH_DEV_PLUGINS_COMPOSER__
    assert.equal(client.__test.composerEnabled(), true)
    globalThis.__DSH_DEV_PLUGINS_COMPOSER__ = { enabled: false }
    assert.equal(client.__test.composerEnabled(), false)
    globalThis.__DSH_DEV_PLUGINS_COMPOSER__ = { enabled: true }
    assert.equal(client.__test.composerEnabled(), true)
  } finally {
    if (previous === undefined) delete globalThis.__DSH_DEV_PLUGINS_COMPOSER__
    else globalThis.__DSH_DEV_PLUGINS_COMPOSER__ = previous
  }
})

/** Minimal KeyboardEvent stand-in for the replay assertion. */
class FakeKeyboardEvent {
  constructor(type, init) {
    this.type = type
    Object.assign(this, init)
  }
}

/** Fake page document that records the capture keydown and composition listeners. */
function composerDocument() {
  const listeners = { keydown: new Set() }
  return {
    listeners,
    addEventListener(type, listener, capture) {
      assert.equal(capture, true)
      assert.equal(type, 'keydown')
      listeners[type].add(listener)
    },
    removeEventListener(type, listener) {
      listeners[type]?.delete(listener)
    },
  }
}

/** Fake keydown target: a Lexical composer editor inside the composer card. */
function composerTarget({ menuOpen = false } = {}) {
  const dispatched = []
  const card = {
    querySelector: (selector) => (selector === '[data-trigger-menu]' && menuOpen ? { selector } : null),
  }
  const editor = {
    closest(selector) {
      if (selector === '[data-lexical-editor="true"]') return editor
      if (selector === '[data-composer-card]') return card
      return null
    },
    dispatchEvent(event) {
      dispatched.push(event)
      return true
    },
  }
  const target = {
    closest: (selector) => (selector === '[data-lexical-editor="true"]' ? editor : null),
    dispatchEvent(event) {
      dispatched.push(event)
      return true
    },
  }
  return { target, dispatched }
}

/** Keydown event stand-in with the flags the rewrite inspects. */
function keydownEvent(target, overrides = {}) {
  const event = {
    key: 'Enter',
    keyCode: 13,
    shiftKey: false,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    isComposing: false,
    target,
    prevented: false,
    stopped: false,
    preventDefault() {
      event.prevented = true
    },
    stopImmediatePropagation() {
      event.stopped = true
    },
    ...overrides,
  }
  return event
}

test('plain Enter in the chat composer becomes a line break, not a send', async () => {
  const client = await loadClientBundle()
  const previous = globalThis.KeyboardEvent
  globalThis.KeyboardEvent = FakeKeyboardEvent
  try {
    const document = composerDocument()
    const { target, dispatched } = composerTarget()
    const dispose = client.__test.installComposerEnterNewline(document)
    assert.equal(document.listeners.keydown.size, 1)
    const event = keydownEvent(target)
    for (const listener of document.listeners.keydown) listener(event)
    assert.equal(event.prevented, true)
    assert.equal(event.stopped, true)
    assert.equal(dispatched.length, 1)
    assert.equal(dispatched[0].type, 'keydown')
    assert.equal(dispatched[0].key, 'Enter')
    assert.equal(dispatched[0].shiftKey, true)
    assert.equal(dispatched[0].bubbles, true)
    dispose()
    assert.equal(document.listeners.keydown.size, 0)
  } finally {
    if (previous === undefined) delete globalThis.KeyboardEvent
    else globalThis.KeyboardEvent = previous
  }
})

test('composer Enter rewrite leaves modifier chords and IME composition alone', async () => {
  const client = await loadClientBundle()
  const previous = globalThis.KeyboardEvent
  globalThis.KeyboardEvent = FakeKeyboardEvent
  try {
    const document = composerDocument()
    const { target, dispatched } = composerTarget()
    client.__test.installComposerEnterNewline(document)
    const cases = [
      { ctrlKey: true },
      { metaKey: true },
      { altKey: true },
      { shiftKey: true },
      { isComposing: true },
      { keyCode: 229 },
      { key: 'a' },
    ]
    for (const overrides of cases) {
      const event = keydownEvent(target, overrides)
      for (const listener of document.listeners.keydown) listener(event)
      assert.equal(event.prevented, false, JSON.stringify(overrides))
    }
    assert.equal(dispatched.length, 0)
    document.listeners.keydown.clear()
  } finally {
    if (previous === undefined) delete globalThis.KeyboardEvent
    else globalThis.KeyboardEvent = previous
  }
})

test('composer Enter rewrite ignores other editors and an open suggestion menu', async () => {
  const client = await loadClientBundle()
  const previous = globalThis.KeyboardEvent
  globalThis.KeyboardEvent = FakeKeyboardEvent
  try {
    const document = composerDocument()
    client.__test.installComposerEnterNewline(document)
    const outsideCardEditor = { closest: () => null }
    const outside = { closest: () => null }
    const outsideEvent = keydownEvent(outside)
    for (const listener of document.listeners.keydown) listener(outsideEvent)
    assert.equal(outsideEvent.prevented, false)
    const { target: menuTarget, dispatched } = composerTarget({ menuOpen: true })
    const menuEvent = keydownEvent(menuTarget)
    for (const listener of document.listeners.keydown) listener(menuEvent)
    assert.equal(menuEvent.prevented, false)
    assert.equal(dispatched.length, 0)
    assert.equal(client.__test.composerLineBreakTarget(menuTarget), false)
    const outsideCardTarget = {
      closest: (selector) => (selector === '[data-lexical-editor="true"]' ? outsideCardEditor : null),
    }
    const outsideCardEvent = keydownEvent(outsideCardTarget)
    for (const listener of document.listeners.keydown) listener(outsideCardEvent)
    assert.equal(outsideCardEvent.prevented, false)
    document.listeners.keydown.clear()
  } finally {
    if (previous === undefined) delete globalThis.KeyboardEvent
    else globalThis.KeyboardEvent = previous
  }
})

test('the draft box stores, reloads, and deletes one plain-text draft', async () => {
  const client = await loadClientBundle()
  const store = new Map()
  const storage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
    removeItem: (key) => store.delete(key),
  }
  assert.deepEqual(client.__test.readDraft(storage), { text: '', savedAt: null })
  const savedAt = client.__test.writeDraft(storage, '第一行\n第二行')
  assert.equal(typeof savedAt, 'number')
  assert.deepEqual(client.__test.readDraft(storage), { text: '第一行\n第二行', savedAt })
  assert.deepEqual(client.__test.readDraft({ getItem: () => '{' }), { text: '', savedAt: null })
  assert.deepEqual(client.__test.readDraft(null), { text: '', savedAt: null })
  assert.equal(client.__test.writeDraft(null, 'x'), null)
  assert.equal(client.__test.writeDraft(storage, 3), null)
  assert.equal(client.__test.deleteDraft(storage), true)
  assert.deepEqual(client.__test.readDraft(storage), { text: '', savedAt: null })
  assert.equal(client.__test.deleteDraft(null), false)
})

test('draft insertion replaces the composer contents through the Lexical state', async () => {
  const client = await loadClientBundle()
  const applied = []
  const editorElement = {
    __lexicalEditor: {
      parseEditorState(serialized) {
        return JSON.parse(serialized)
      },
      setEditorState(state) {
        applied.push(state)
      },
      focus() {
        applied.push('focus')
      },
    },
  }
  assert.equal(client.__test.insertDraftIntoComposer(editorElement, '第一行\n\n第三行'), true)
  assert.equal(applied.length, 2)
  const paragraphs = applied[0].root.children
  assert.deepEqual(
    paragraphs.map((paragraph) => paragraph.children.map((node) => node.text).join('')),
    ['第一行', '', '第三行'],
  )
  assert.deepEqual(paragraphs[1].children, [])
  assert.equal(applied[1], 'focus')
  assert.equal(client.__test.insertDraftIntoComposer(editorElement, '  '), false)
  assert.equal(client.__test.insertDraftIntoComposer({}, 'x'), false)
  assert.equal(
    client.__test.insertDraftIntoComposer(
      {
        __lexicalEditor: {
          parseEditorState() {
            throw new Error('bad state')
          },
          setEditorState() {},
        },
      },
      'x',
    ),
    false,
  )
})

test('draft insertion keeps CRLF out of the composer state', async () => {
  const client = await loadClientBundle()
  const applied = []
  const editorElement = {
    __lexicalEditor: {
      parseEditorState: (serialized) => JSON.parse(serialized),
      setEditorState: (state) => applied.push(state),
      focus() {
        applied.push('focus')
      },
    },
  }
  assert.equal(client.__test.insertDraftIntoComposer(editorElement, '一\r\n二'), true)
  assert.deepEqual(
    applied[0].root.children.map((paragraph) => paragraph.children.map((node) => node.text).join('')),
    ['一', '二'],
  )
})

test('the draft trigger resolves the editor beside its composer card', async () => {
  const client = await loadClientBundle()
  const editor = {}
  const card = {
    querySelector: (selector) => (selector === '[data-lexical-editor="true"]' ? editor : null),
  }
  const root = {
    querySelector: (selector) => (selector === '[data-composer-card]' ? card : null),
  }
  const dock = { parentElement: root }
  const anchor = {
    closest: (selector) => (selector === '[data-composer-dock]' ? dock : null),
  }
  assert.equal(client.__test.composerEditorNear(anchor, null), editor)
})

test('the draft box switch is read from the host-injected global', async () => {
  const client = await loadClientBundle()
  const previous = globalThis.__DSH_DEV_PLUGINS_DRAFT__
  try {
    delete globalThis.__DSH_DEV_PLUGINS_DRAFT__
    assert.equal(client.__test.draftEnabled(), true)
    globalThis.__DSH_DEV_PLUGINS_DRAFT__ = { enabled: false }
    assert.equal(client.__test.draftEnabled(), false)
  } finally {
    if (previous === undefined) delete globalThis.__DSH_DEV_PLUGINS_DRAFT__
    else globalThis.__DSH_DEV_PLUGINS_DRAFT__ = previous
  }
})

test('the draft save time is a 24-hour clock', async () => {
  const client = await loadClientBundle()
  const time = new Date(2026, 11, 14, 17, 5).getTime()
  assert.equal(client.__test.formatDraftTime(time), '17:05')
  assert.equal(client.__test.formatDraftTime(new Date(2026, 11, 14, 9, 30).getTime()), '09:30')
})

test('draft storage failures stay contained and reported', async () => {
  const client = await loadClientBundle()
  const broken = {
    getItem() {
      throw new Error('blocked')
    },
    setItem() {
      throw new Error('quota')
    },
    removeItem() {
      throw new Error('blocked')
    },
  }
  assert.deepEqual(client.__test.readDraft(broken), { text: '', savedAt: null })
  assert.equal(client.__test.writeDraft(broken, 'x'), null)
  assert.equal(client.__test.deleteDraft(broken), false)
})
