import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'

import {
  apply,
  Config,
  featureEnabled,
  captureProcessToken,
  featureStatePath,
  inject,
  installTokenAlias,
  loginPageHtml,
  name,
  resolveDshHome,
  resolveLaunchToken,
  tokenMatches,
  writeFeatureState,
} from '../lib/index.js'

/** Read the settings-editable switches out of a resolved config. */
function featureFlags(config) {
  const flags = {}
  for (const key of [
    'loginPage',
    'notifications',
    'statsPage',
    'recentTps',
    'composerNewline',
    'draftBox',
    'browserControl',
    'keyRotationEnabled',
  ]) {
    flags[key] = featureEnabled(config, key)
  }
  return flags
}

/** Every apply() writes the derived bridge state; keep it inside a temp home. */
let testHome
let previousDshHome
before(async () => {
  previousDshHome = process.env.DSH_HOME
  testHome = await mkdtemp(join(tmpdir(), 'dsh-dev-plugins-tests-'))
  process.env.DSH_HOME = testHome
})
after(async () => {
  if (previousDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousDshHome
  await rm(testHome, { recursive: true, force: true })
})

/** Minimal Cordis context: one event emitter plus a `get` service lookup. */
function fakeContext(connection) {
  const listeners = new Map()
  return {
    get: (service) => (service === 'connection' ? connection : undefined),
    on: (event, listener) => {
      const bucket = listeners.get(event) ?? []
      bucket.push(listener)
      listeners.set(event, bucket)
    },
    emit: (event, ...args) => {
      for (const listener of listeners.get(event) ?? []) listener(...args)
    },
    listenerCount: (event) => (listeners.get(event) ?? []).length,
  }
}

function fakeConnection() {
  return { browserAuth: { launchToken: 'random-process-token' } }
}

test('plugin metadata follows the Cordis plugin shape', () => {
  assert.equal(name, 'dsh-dev-plugins')
  assert.deepEqual(inject, ['connection', 'connection.authentication'])
})

test('Config defaults keep the patch behaviour', () => {
  const defaults = Config({})
  // Settings pages are served only for volatile fields: the Host filters the
  // entry out of the describe form otherwise, so pin the editable shape here.
  for (const key of [
    'loginPage',
    'notifications',
    'feishuWebhook',
    'feishuSecret',
    'statsPage',
    'recentTps',
    'composerNewline',
    'draftBox',
    'browserControl',
    'keyRotationEnabled',
    'keyRotationProvider',
    'keyRotationCooldownHours',
    'keyRotationProbeMinutes',
    'keyRotationAccounts',
  ]) {
    assert.equal(typeof defaults[key]?.get, 'function', `${key} must be volatile`)
  }
  assert.equal(defaults.feishuWebhook.get(), '')
  assert.equal(defaults.feishuSecret.get(), '')
  assert.equal(defaults.keyRotationEnabled.get(), false)
  assert.equal(defaults.keyRotationProvider.get(), 'open-design')
  assert.equal(defaults.keyRotationCooldownHours.get(), 5)
  assert.equal(defaults.keyRotationProbeMinutes.get(), 5)
  assert.deepEqual(defaults.keyRotationAccounts.get(), [])
  assert.equal(Config({ feishuWebhook: 'https://example.test/hook' }).feishuWebhook.get(), 'https://example.test/hook')
  assert.equal(typeof defaults.launchToken, 'string', 'launchToken stays out of the settings form')
  assert.equal('loopback' in defaults, false, 'the loopback switch is gone')
  // Stale profile patches keep working: unknown keys are preserved and unused.
  assert.doesNotThrow(() => Config({ loopback: true }))
  assert.equal(Config({ loopback: true }).loopback, true)
  assert.deepEqual(featureFlags(defaults), {
    loginPage: true,
    notifications: true,
    statsPage: true,
    recentTps: true,
    composerNewline: true,
    draftBox: true,
    browserControl: true,
    keyRotationEnabled: false,
  })
  assert.equal(Config({}).launchToken, '')
  assert.deepEqual(
    featureFlags(
      Config({
        launchToken: 'fixed',
        loginPage: false,
        notifications: false,
        statsPage: false,
        recentTps: false,
        composerNewline: false,
        draftBox: false,
        browserControl: false,
        keyRotationEnabled: true,
      }),
    ),
    {
      loginPage: false,
      notifications: false,
      statsPage: false,
      recentTps: false,
      composerNewline: false,
      draftBox: false,
      browserControl: false,
      keyRotationEnabled: true,
    },
  )
  assert.equal(
    Config({
      launchToken: 'fixed',
    }).launchToken,
    'fixed',
  )
  assert.deepEqual(featureFlags(Config({ notifications: false, statsPage: false })), {
    loginPage: true,
    notifications: false,
    statsPage: false,
    recentTps: true,
    composerNewline: true,
    draftBox: true,
    browserControl: true,
    keyRotationEnabled: false,
  })
  assert.throws(() => Config({ loginPage: 'yes' }), /expected boolean/u)
})

test('feature state resolves the dsh home and writes the browser-control switch', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-dev-plugins-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  assert.equal(resolveDshHome({ DSH_HOME: home }), home)
  assert.equal(featureStatePath({ DSH_HOME: home }), join(home, 'dsh-dev-plugins', 'features.json'))
  assert.equal(writeFeatureState(undefined, { DSH_HOME: home }), false)
  assert.equal(writeFeatureState(false, { DSH_HOME: home }), true)
  assert.deepEqual(JSON.parse(await readFile(join(home, 'dsh-dev-plugins', 'features.json'), 'utf8')), {
    browserControl: false,
  })
})

test('resolveLaunchToken prefers config, then DSH_WEB_TOKEN, then the random token', () => {
  assert.equal(resolveLaunchToken({ launchToken: 'from-config' }, { DSH_WEB_TOKEN: 'from-env' }), 'from-config')
  assert.equal(resolveLaunchToken({ launchToken: '' }, { DSH_WEB_TOKEN: 'from-env' }), 'from-env')
  assert.equal(resolveLaunchToken({ launchToken: '' }, {}), '')
  assert.equal(resolveLaunchToken(undefined, undefined), '')
})

test('apply injects the feature switches into the served index', () => {
  const ctx = fakeContext(fakeConnection())
  apply(ctx, { launchToken: '', loopback: true })
  assert.equal(ctx.listenerCount('webserver/index-inject'), 1)
  const table = []
  ctx.emit('webserver/index-inject', table, { principal: { kind: 'owner' } })
  assert.deepEqual(table, [
    { kind: 'global', name: '__DSH_DEV_PLUGINS_NOTIFY__', value: { enabled: true } },
    { kind: 'global', name: '__DSH_DEV_PLUGINS_STATS__', value: { enabled: true } },
    { kind: 'global', name: '__DSH_DEV_PLUGINS_COMPOSER__', value: { enabled: true } },
    { kind: 'global', name: '__DSH_DEV_PLUGINS_DRAFT__', value: { enabled: true } },
    { kind: 'global', name: '__DSH_DEV_PLUGINS_RECENT_TPS__', value: { enabled: true } },
  ])
  // The Feishu mirror watches the Host even when its URL is still empty; the
  // statistics collector owns the other session/event listener.
  assert.equal(ctx.listenerCount('agent/status'), 1)
  assert.equal(ctx.listenerCount('agent/error'), 1)
  assert.equal(ctx.listenerCount('user-questions/request'), 1)
  assert.equal(ctx.listenerCount('session/event'), 2)
})

test('apply persists the browser-control switch for the bridge to read at boot', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-dev-plugins-apply-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(async () => {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await rm(home, { recursive: true, force: true })
  })
  const ctx = fakeContext(fakeConnection())
  apply(ctx, { launchToken: '', browserControl: false })
  const table = []
  ctx.emit('webserver/index-inject', table, { principal: { kind: 'owner' } })
  assert.deepEqual(
    table.filter((row) => row.kind === 'global').map((row) => row.name),
    ['__DSH_DEV_PLUGINS_NOTIFY__', '__DSH_DEV_PLUGINS_STATS__', '__DSH_DEV_PLUGINS_COMPOSER__', '__DSH_DEV_PLUGINS_DRAFT__', '__DSH_DEV_PLUGINS_RECENT_TPS__'],
  )
  assert.deepEqual(JSON.parse(await readFile(join(home, 'dsh-dev-plugins', 'features.json'), 'utf8')), {
    browserControl: false,
  })
  // The feature-state sync and the key-rotation reload both watch live config.
  assert.equal(ctx.listenerCount('loader/volatile-update'), 2)
})

test('a volatile settings edit refreshes the derived feature state and page globals', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-dev-plugins-live-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(async () => {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await rm(home, { recursive: true, force: true })
  })
  const live = { browserControl: true, composerNewline: true, draftBox: true, notifications: true, statsPage: true, recentTps: true, loginPage: true }
  const config = Object.fromEntries(Object.keys(live).map((key) => [key, { get: () => live[key] }]))
  const ctx = fakeContext(fakeConnection())
  apply(ctx, { ...config, launchToken: '' })
  live.browserControl = false
  live.composerNewline = false
  live.draftBox = false
  live.recentTps = false
  ctx.emit('loader/volatile-update', [['browserControl']])
  assert.deepEqual(JSON.parse(await readFile(join(home, 'dsh-dev-plugins', 'features.json'), 'utf8')), {
    browserControl: false,
  })
  const table = []
  ctx.emit('webserver/index-inject', table, { principal: { kind: 'owner' } })
  const composer = table.find((row) => row.name === '__DSH_DEV_PLUGINS_COMPOSER__')
  assert.deepEqual(composer?.value, { enabled: false })
  const draft = table.find((row) => row.name === '__DSH_DEV_PLUGINS_DRAFT__')
  assert.deepEqual(draft?.value, { enabled: false })
  const recent = table.find((row) => row.name === '__DSH_DEV_PLUGINS_RECENT_TPS__')
  assert.deepEqual(recent?.value, { enabled: false })
})

test('bundle patch declares deployment authorities for the /api fence', async () => {
  const patch = await readFile(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  assert.match(patch, /id: connection/u)
  assert.match(patch, /DSH_DEV_PLUGINS_TRUSTED_HOSTS/u)
  assert.match(patch, /ctx\.get\('webStartup'\)/u)
  assert.doesNotMatch(patch, /webRuntime/u)
  assert.match(patch, /name: dsh-dev-plugins/u)
})

/** Read the `trustedHosts` expression from the shipped bundle patch. */
async function patchTrustedHostsExpression() {
  const patch = await readFile(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  const match = /trustedHosts: !!js "(?<expression>.+)"/u.exec(patch)
  assert.ok(match?.groups?.expression, 'trustedHosts expression missing from cordis.patch.yml')
  return match.groups.expression
}

/** Evaluate the patch expression the loader would evaluate. */
function evaluatePatch(expression, services, env) {
  const ctx = { get: (name) => services[name] }
  return new Function('ctx', 'process', `return (${expression})`)(ctx, { env })
}

test('bundle patch keeps the invocation authorities', async () => {
  const expression = await patchTrustedHostsExpression()
  const startup = { trustedHosts: ['cli.example.test'] }
  assert.deepEqual(evaluatePatch(expression, { webStartup: startup }, {}), ['cli.example.test'])
})

test('bundle patch appends trimmed environment authorities and ignores empties', async () => {
  const expression = await patchTrustedHostsExpression()
  assert.deepEqual(
    evaluatePatch(expression, {}, {
      DSH_DEV_PLUGINS_TRUSTED_HOSTS: ' env.example.test , env2.example.test:8443 , ',
    }),
    ['env.example.test', 'env2.example.test:8443'],
  )
  assert.deepEqual(evaluatePatch(expression, {}, { DSH_DEV_PLUGINS_TRUSTED_HOSTS: '' }), [])
})


function fakeResponse() {
  const response = { status: undefined, headers: undefined, body: undefined, ended: false }
  response.writeHead = (status, headers) => {
    response.status = status
    response.headers = headers
  }
  response.end = (body) => {
    response.body = body
    response.ended = true
  }
  return response
}

function fakeRequest(url = '/', method = 'GET', headers = {}) {
  return { url, method, headers }
}

/** Context whose `inject` callback captures the request middleware. */
function middlewareContext(connection) {
  const state = { handler: undefined, prepend: false, listeners: new Map() }
  const ctx = {
    get: (service) => (service === 'connection' ? connection : undefined),
    on: (event, listener) => {
      const bucket = state.listeners.get(event) ?? []
      bucket.push(listener)
      state.listeners.set(event, bucket)
    },
    emit: (event, ...args) => {
      for (const listener of state.listeners.get(event) ?? []) listener(...args)
    },
    listenerCount: (event) => (state.listeners.get(event) ?? []).length,
    inject: (services, callback) => {
      if (!services.includes('webServer')) return
      callback({
        on: (event, listener, options) => {
          if (event !== 'webserver/request') return
          state.handler = listener
          state.prepend = options?.prepend === true
        },
      })
    },
  }
  return { ctx, state }
}

function aliasFixture(options = {}) {
  const connection = {
    admit: () => options.admission ?? { rejection: 401 },
  }
  const { ctx, state } = middlewareContext(connection)
  const installed = installTokenAlias(ctx, connection, {
    loginPage: options.loginPage ?? true,
    launchToken: options.launchToken ?? 'fixed-token',
  })
  return { connection, ctx, state, installed }
}

/** Run the captured middleware once; `next` records whether it was reached. */
function runMiddleware(fixture, request) {
  const response = fakeResponse()
  let nextCalls = 0
  const handled = fixture.state.handler(request, response, () => {
    nextCalls += 1
  })
  return { response, nextCalls, handled }
}

test('tokenMatches compares exact tokens', () => {
  assert.equal(tokenMatches('abc', 'abc'), true)
  assert.equal(tokenMatches('abc', 'abd'), false)
  assert.equal(tokenMatches('abc', 'abcd'), false)
  assert.equal(tokenMatches('', ''), true)
})

test('loginPageHtml renders the token form and error state', () => {
  const form = loginPageHtml(false)
  assert.match(form, /<form method="get" action="\.">/u)
  assert.match(form, /name="token"/u)
  assert.match(form, /type="password"/u)
  assert.doesNotMatch(form, /not accepted/u)
  assert.match(loginPageHtml(true), /not accepted/u)
})

test('captureProcessToken reads the token from the entry URL rows', () => {
  delete globalThis[Symbol.for('dsh-dev-plugins/process-token')]
  assert.equal(
    captureProcessToken([{ label: 'dsh web', url: 'http://127.0.0.1:3080/?token=process-token', open: true }]),
    'process-token',
  )
  assert.equal(captureProcessToken([]), '')
  assert.equal(captureProcessToken([{ url: 'not a url' }]), '')
})

test('the fixed token redirects to the process token', () => {
  delete globalThis[Symbol.for('dsh-dev-plugins/process-token')]
  captureProcessToken([{ url: 'http://127.0.0.1:3080/?token=process-token' }])
  const fixture = aliasFixture()
  assert.equal(fixture.installed, true)
  assert.equal(fixture.state.prepend, true)
  const { response, nextCalls, handled } = runMiddleware(fixture, fakeRequest('/?token=fixed-token'))
  assert.equal(handled, false)
  assert.equal(nextCalls, 0)
  assert.equal(response.status, 303)
  assert.equal(response.headers.location, './?token=process-token')
})

test('a token equal to the process token keeps the stock exchange', () => {
  delete globalThis[Symbol.for('dsh-dev-plugins/process-token')]
  captureProcessToken([{ url: 'http://127.0.0.1:3080/?token=process-token' }])
  const fixture = aliasFixture({ launchToken: 'process-token' })
  const { nextCalls } = runMiddleware(fixture, fakeRequest('/?token=process-token'))
  assert.equal(nextCalls, 1)
})

test('a rejected token re-renders the form with the error state', () => {
  const fixture = aliasFixture()
  const { response, nextCalls } = runMiddleware(fixture, fakeRequest('/?token=wrong'))
  assert.equal(nextCalls, 0)
  assert.equal(response.status, 401)
  assert.match(response.body, /not accepted/u)
})

test('an untrusted authority never receives the alias redirect', () => {
  const fixture = aliasFixture({ admission: { rejection: 403 } })
  const { response, nextCalls } = runMiddleware(fixture, fakeRequest('/?token=fixed-token'))
  assert.equal(nextCalls, 1)
  assert.equal(response.status, undefined)
})

test('a missing captured token offers the form instead of guessing', () => {
  delete globalThis[Symbol.for('dsh-dev-plugins/process-token')]
  const fixture = aliasFixture()
  const { response, nextCalls } = runMiddleware(fixture, fakeRequest('/?token=fixed-token'))
  assert.equal(nextCalls, 0)
  assert.equal(response.status, 401)
  assert.match(response.body, /Enter the launch token/u)
})

test('without a captured token the printed process-token URL reaches the stock exchange', () => {
  delete globalThis[Symbol.for('dsh-dev-plugins/process-token')]
  const fixture = aliasFixture()
  const { nextCalls } = runMiddleware(fixture, fakeRequest('/?token=printed-process-token'))
  assert.equal(nextCalls, 1)
})

test('a known wrong token is reported even when no alias is configured', () => {
  delete globalThis[Symbol.for('dsh-dev-plugins/process-token')]
  captureProcessToken([{ url: 'http://127.0.0.1:3080/?token=process-token' }])
  const fixture = aliasFixture({ launchToken: '' })
  const { response, nextCalls } = runMiddleware(fixture, fakeRequest('/?token=wrong'))
  assert.equal(nextCalls, 0)
  assert.equal(response.status, 401)
  assert.match(response.body, /not accepted/u)
})

test('the alias also answers the index.html document path', () => {
  delete globalThis[Symbol.for('dsh-dev-plugins/process-token')]
  captureProcessToken([{ url: 'http://127.0.0.1:3080/?token=process-token' }])
  const fixture = aliasFixture()
  const { response } = runMiddleware(fixture, fakeRequest('/index.html?token=fixed-token'))
  assert.equal(response.status, 303)
  assert.equal(response.headers.location, './?token=process-token')
})

test('captureProcessToken prefers the dsh web row and this origin', () => {
  delete globalThis[Symbol.for('dsh-dev-plugins/process-token')]
  const token = captureProcessToken(
    [
      { label: 'invite', url: 'http://elsewhere.test/?token=foreign' },
      { label: 'dsh web', url: 'http://127.0.0.1:3080/?token=process-token' },
    ],
    'http://127.0.0.1:3080',
  )
  assert.equal(token, 'process-token')
  assert.equal(
    captureProcessToken([{ url: 'http://elsewhere.test/?token=foreign' }], 'http://127.0.0.1:3080'),
    '',
  )
})

test('an unauthenticated browser receives the token form', () => {
  const fixture = aliasFixture({ admission: { rejection: 401 } })
  const { response, nextCalls } = runMiddleware(fixture, fakeRequest('/'))
  assert.equal(nextCalls, 0)
  assert.equal(response.status, 401)
  assert.match(response.headers['content-type'], /text\/html/u)
  assert.match(response.headers['content-security-policy'], /form-action 'self'/u)
  assert.match(response.body, /Enter the launch token/u)
})

test('an authenticated browser keeps the stock index path', () => {
  const fixture = aliasFixture({ admission: { peer: {} } })
  const { nextCalls } = runMiddleware(fixture, fakeRequest('/'))
  assert.equal(nextCalls, 1)
})

test('an untrusted authority keeps the stock behavior', () => {
  const fixture = aliasFixture({ admission: { rejection: 403 } })
  const { nextCalls } = runMiddleware(fixture, fakeRequest('/'))
  assert.equal(nextCalls, 1)
})

test('non-GET requests keep the stock behavior', () => {
  const fixture = aliasFixture()
  const { nextCalls } = runMiddleware(fixture, fakeRequest('/', 'HEAD'))
  assert.equal(nextCalls, 1)
})

test('loginPage: false keeps the stock 401', () => {
  const fixture = aliasFixture({ loginPage: false })
  const { nextCalls } = runMiddleware(fixture, fakeRequest('/'))
  assert.equal(nextCalls, 1)
})

test('a re-applied login config updates the installed middleware', () => {
  const fixture = aliasFixture()
  try {
    assert.equal(runMiddleware(fixture, fakeRequest('/')).response.status, 401)
    installTokenAlias(fixture.ctx, fixture.connection, { loginPage: false })
    assert.equal(runMiddleware(fixture, fakeRequest('/')).nextCalls, 1)
  } finally {
    delete globalThis[Symbol.for('dsh-dev-plugins/login-page-state')]
  }
})

test('a volatile login config updates the live switch', () => {
  const live = { loginPage: true }
  const fixture = aliasFixture()
  const config = { launchToken: 'fixed-token', loginPage: { get: () => live.loginPage } }
  try {
    installTokenAlias(fixture.ctx, fixture.connection, config)
    assert.equal(runMiddleware(fixture, fakeRequest('/')).response.status, 401)
    live.loginPage = false
    installTokenAlias(fixture.ctx, fixture.connection, config)
    assert.equal(runMiddleware(fixture, fakeRequest('/')).nextCalls, 1)
  } finally {
    delete globalThis[Symbol.for('dsh-dev-plugins/login-page-state')]
  }
})

test('the entry-url listener captures the process token', async () => {
  delete globalThis[Symbol.for('dsh-dev-plugins/process-token')]
  const fixture = aliasFixture()
  assert.equal(fixture.ctx.listenerCount('webserver/entry-url'), 1)
  fixture.ctx.emit('webserver/entry-url', 'http://127.0.0.1:3080', [
    { label: 'dsh web', url: 'http://127.0.0.1:3080/?token=late-token', open: true },
  ])
  // The listener defers capture until every synchronous entry-url listener ran.
  await new Promise((resolve) => setImmediate(resolve))
  const { response } = runMiddleware(fixture, fakeRequest('/?token=fixed-token'))
  assert.equal(response.headers.location, './?token=late-token')
})
