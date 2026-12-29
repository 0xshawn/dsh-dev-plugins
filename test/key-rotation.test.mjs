import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

import {
  installKeyRotation,
  isQuotaFailure,
  keyRotationStatePath,
  nextAvailableAccount,
  normalizeAccounts,
  readKeyRotationState,
  writeKeyRotationState,
} from '../lib/key-rotation.js'

const homes = []

after(async () => {
  await Promise.all(homes.map((home) => rm(home, { recursive: true, force: true })))
})

async function tempHome() {
  const home = await mkdtemp(join(tmpdir(), 'dsh-key-rotation-'))
  homes.push(home)
  return home
}

/** Minimal Cordis context with the event and service seams the installer uses. */
function fakeContext(services = {}) {
  const listeners = new Map()
  return {
    get: (name) => services[name],
    on: (event, listener, options = {}) => {
      const bucket = listeners.get(event) ?? []
      if (options.prepend === true) bucket.unshift(listener)
      else bucket.push(listener)
      listeners.set(event, bucket)
    },
    inject: () => {},
    logger: { warn: () => {}, info: () => {} },
    listener: (event, index = 0) => listeners.get(event)?.[index],
  }
}

function liveConfig(accounts, overrides = {}) {
  const values = {
    keyRotationEnabled: true,
    keyRotationProvider: 'open-design',
    keyRotationCooldownHours: 5,
    keyRotationProbeMinutes: 5,
    ...overrides,
  }
  return {
    ...Object.fromEntries(Object.entries(values).map(([key, value]) => [key, { get: () => value }])),
    keyRotationAccounts: { get: () => accounts },
  }
}

/** Build an agent/request-finish payload for a failed model request. */
function requestFinish(options = {}) {
  const { agent = {}, provider = 'open-design', failure = { code: 'QUOTA', message: 'quota exhausted' }, kind = 'error' } = options
  return {
    agent,
    turn: 1,
    step: 1,
    attemptId: 'attempt-1',
    config: { provider },
    reason: { kind, failure },
    startTime: 0,
    endTime: 1,
    retryPolicy: undefined,
    signal: new AbortController().signal,
  }
}

/** Minimal llm service; outcomes map an Authorization value to ok, error, or throw. */
function fakeLlm(ctx, outcomes) {
  const calls = []
  return {
    calls,
    listModels: async (provider) => [{ provider, id: 'probe-model', name: 'Probe model' }],
    resolveModelInfo: async (provider, id) => ({
      provider,
      id,
      name: id,
      reasoning: { efforts: [{ id: 'off', name: 'Off' }] },
    }),
    stream: async function* (options) {
      const headers = new Headers()
      ctx.listener('llm-pi-ai/request-headers')(
        { provider: options.provider, model: options.model, purpose: options.purpose },
        headers,
        () => headers,
      )
      calls.push({
        provider: options.provider,
        model: options.model,
        purpose: options.purpose,
        maxTokens: options.maxTokens,
        reasoningEffort: options.reasoningEffort,
        authorization: headers.get('authorization'),
      })
      const outcome = outcomes[headers.get('authorization')] ?? outcomes.default
      if (outcome === 'throw') throw new Error('probe transport failure')
      if (outcome === 'error') {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'QUOTA', message: 'quota exhausted' } } }
        return
      }
      yield { type: 'text-delta', index: 0, text: 'OK' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
}

test('quota detection separates exhaustion from rate and concurrency limits', () => {
  assert.equal(isQuotaFailure({ code: 'QUOTA', message: 'quota exhausted' }), true)
  assert.equal(isQuotaFailure({ code: 'ACCOUNT_QUOTA' }), true)
  assert.equal(isQuotaFailure({ code: 'AUTH', status: 403, message: '403 insufficient balance' }), true)
  assert.equal(isQuotaFailure({ code: 'RATE_LIMIT', status: 429, message: '429 usage limit reached' }), true)
  assert.equal(isQuotaFailure({ code: 'RATE_LIMIT', status: 429, message: '5h limit exceeded' }), true)
  assert.equal(isQuotaFailure({ code: 'RATE_LIMIT', status: 429, message: 'allowance exhausted' }), true)
  assert.equal(isQuotaFailure({ code: 'RATE_LIMIT', status: 429, message: 'rate limit: insufficient balance' }), true)
  assert.equal(isQuotaFailure({ code: 'RATE_LIMIT', status: 429, message: 'credit limit exceeded' }), true)
  assert.equal(isQuotaFailure({ code: 'RATE_LIMIT', status: 429, message: 'quota depleted' }), true)
  assert.equal(isQuotaFailure({ code: 'RATE_LIMIT', status: 429, message: '余额不足' }), true)
  assert.equal(
    isQuotaFailure({
      code: 'RATE_LIMIT',
      status: 429,
      message: '429: {"code":"rate_limit_exceeded","message":"Request rate temporarily limited; retry later"}',
    }),
    false,
  )
  assert.equal(
    isQuotaFailure({ code: 'RATE_LIMIT', status: 429, message: 'membership concurrency limit exceeded' }),
    false,
  )
  assert.equal(
    isQuotaFailure({ code: 'RATE_LIMIT', status: 429, message: 'rate limit: quota per minute exceeded' }),
    false,
  )
  assert.equal(isQuotaFailure({ code: 'AUTH', status: 401, message: 'invalid api key' }), false)
  assert.equal(isQuotaFailure(undefined), false)
})

test('account normalization drops malformed and duplicate references', () => {
  assert.deepEqual(
    normalizeAccounts([
      { ref: 'OPEN_DESIGN_API_KEY', label: ' main ' },
      { ref: 'OPEN_DESIGN_API_KEY', label: 'duplicate' },
      { ref: 'bad-ref' },
      { ref: 'OPEN_DESIGN_API_KEY_2' },
      null,
    ]),
    [
      { ref: 'OPEN_DESIGN_API_KEY', label: 'main' },
      { ref: 'OPEN_DESIGN_API_KEY_2', label: '' },
    ],
  )
})

test('selection wraps in order and skips cooling or keyless accounts', () => {
  const accounts = [
    { ref: 'A', label: '' },
    { ref: 'B', label: '' },
    { ref: 'C', label: '' },
  ]
  assert.equal(nextAvailableAccount(accounts, 'A', {}, 1000, () => true)?.ref, 'B')
  assert.equal(nextAvailableAccount(accounts, 'C', {}, 1000, () => true)?.ref, 'A')
  assert.equal(nextAvailableAccount(accounts, 'A', { B: 2000 }, 1000, () => true)?.ref, 'C')
  assert.equal(nextAvailableAccount(accounts, 'A', {}, 1000, (ref) => ref === 'C')?.ref, 'C')
  assert.equal(nextAvailableAccount(accounts, 'A', { B: 2000, C: 2000 }, 1000, () => true), undefined)
})

test('state survives a write and tolerates a corrupt file', async () => {
  const home = await tempHome()
  assert.equal(keyRotationStatePath(home, 'web'), join(home, 'dsh-dev-plugins', 'web-key-rotation.json'))
  assert.equal(keyRotationStatePath(home, '../evil'), join(home, 'dsh-dev-plugins', '___evil-key-rotation.json'))
  const path = keyRotationStatePath(home)
  assert.deepEqual(readKeyRotationState(path), { version: 1, activeRef: '', cooldowns: {} })
  assert.equal(writeKeyRotationState(path, { activeRef: 'B', cooldowns: { A: 123 } }), true)
  assert.deepEqual(readKeyRotationState(path), { version: 1, activeRef: 'B', cooldowns: { A: 123 } })
  await rm(path)
  assert.deepEqual(readKeyRotationState(path), { version: 1, activeRef: '', cooldowns: {} })
})

test('the installer injects the active key and rotates only on quota failure', async () => {
  const home = await tempHome()
  const statePath = join(home, 'state.json')
  const accounts = [
    { ref: 'OPEN_DESIGN_API_KEY', label: 'main' },
    { ref: 'OPEN_DESIGN_API_KEY_2', label: 'backup' },
  ]
  const ctx = fakeContext({
    credentials: {
      resolve: async (ref) => ({ value: ref === 'OPEN_DESIGN_API_KEY' ? 'key-one' : 'key-two' }),
      describe: async () => ({ configured: true, masked: 'sk-…' }),
    },
  })
  const controller = installKeyRotation(ctx, liveConfig(accounts), { statePath })
  await controller.reload()

  const headers = new Headers()
  const request = ctx.listener('llm-pi-ai/request-headers')
  request({ provider: 'open-design' }, headers, () => headers)
  assert.equal(headers.get('authorization'), 'Bearer key-one')

  const onFinish = ctx.listener('agent/request-finish')
  const stop = async () => ({ kind: 'stop' })
  const action = await onFinish(requestFinish(), stop)
  assert.deepEqual(action, { kind: 'retry' })
  assert.equal(controller.snapshot().activeRef, 'OPEN_DESIGN_API_KEY_2')
  assert.ok(controller.snapshot().cooldowns.OPEN_DESIGN_API_KEY > Date.now())

  const nextHeaders = new Headers()
  request({ provider: 'open-design' }, nextHeaders, () => nextHeaders)
  assert.equal(nextHeaders.get('authorization'), 'Bearer key-two')

  const second = await onFinish(requestFinish(), stop)
  assert.deepEqual(second, { kind: 'stop' })
  assert.ok(controller.snapshot().cooldowns.OPEN_DESIGN_API_KEY_2 > Date.now())
})

test('a transient 429 leaves the active key untouched', async () => {
  const home = await tempHome()
  const statePath = join(home, 'state.json')
  const accounts = [
    { ref: 'OPEN_DESIGN_API_KEY', label: '' },
    { ref: 'OPEN_DESIGN_API_KEY_2', label: '' },
  ]
  const ctx = fakeContext({
    credentials: {
      resolve: async (ref) => ({ value: ref === 'OPEN_DESIGN_API_KEY' ? 'key-one' : 'key-two' }),
    },
  })
  const controller = installKeyRotation(ctx, liveConfig(accounts), { statePath })
  await controller.reload()
  const onFinish = ctx.listener('agent/request-finish')
  let called = false
  const action = await onFinish(
    requestFinish({ failure: { code: 'RATE_LIMIT', status: 429, message: 'rate_limit_exceeded' } }),
    async () => {
      called = true
      return { kind: 'stop' }
    },
  )
  assert.equal(called, true)
  assert.deepEqual(action, { kind: 'stop' })
  assert.equal(controller.snapshot().activeRef, 'OPEN_DESIGN_API_KEY')
})

test('a successful finish delegates without rotating', async () => {
  const home = await tempHome()
  const statePath = join(home, 'state.json')
  const ctx = fakeContext({
    credentials: {
      resolve: async (ref) => ({ value: ref === 'OPEN_DESIGN_API_KEY' ? 'key-one' : 'key-two' }),
    },
  })
  const controller = installKeyRotation(
    ctx,
    liveConfig([
      { ref: 'OPEN_DESIGN_API_KEY', label: '' },
      { ref: 'OPEN_DESIGN_API_KEY_2', label: '' },
    ]),
    { statePath },
  )
  await controller.reload()
  assert.equal(ctx.listener('agent/request-error'), undefined)
  let nextCalls = 0
  const action = await ctx.listener('agent/request-finish')(
    { ...requestFinish(), reason: { kind: 'stop' } },
    async () => {
      nextCalls += 1
      return { kind: 'stop' }
    },
  )
  assert.deepEqual(action, { kind: 'stop' })
  assert.equal(nextCalls, 1)
  assert.equal(controller.snapshot().activeRef, 'OPEN_DESIGN_API_KEY')
})

test('an aborted quota failure rotates while another provider delegates', async () => {
  const home = await tempHome()
  const ctx = fakeContext({
    credentials: {
      resolve: async (ref) => ({ value: ref === 'OPEN_DESIGN_API_KEY' ? 'key-one' : 'key-two' }),
    },
  })
  const controller = installKeyRotation(
    ctx,
    liveConfig([
      { ref: 'OPEN_DESIGN_API_KEY', label: '' },
      { ref: 'OPEN_DESIGN_API_KEY_2', label: '' },
    ]),
    { statePath: join(home, 'state.json') },
  )
  await controller.reload()
  const next = async () => ({ kind: 'stop' })
  const other = await ctx.listener('agent/request-finish')(requestFinish({ provider: 'other' }), next)
  assert.deepEqual(other, { kind: 'stop' })
  assert.equal(controller.snapshot().activeRef, 'OPEN_DESIGN_API_KEY')

  const action = await ctx.listener('agent/request-finish')(requestFinish({ kind: 'aborted' }), next)
  assert.deepEqual(action, { kind: 'retry' })
  assert.equal(controller.snapshot().activeRef, 'OPEN_DESIGN_API_KEY_2')
})

test('a stale concurrent failure does not cool the newly active key', async () => {
  const home = await tempHome()
  const statePath = join(home, 'state.json')
  const accounts = [
    { ref: 'OPEN_DESIGN_API_KEY', label: '' },
    { ref: 'OPEN_DESIGN_API_KEY_2', label: '' },
    { ref: 'OPEN_DESIGN_API_KEY_3', label: '' },
  ]
  const ctx = fakeContext({
    credentials: {
      resolve: async (ref) => ({ value: `key-${ref.endsWith('_3') ? '3' : ref.endsWith('_2') ? '2' : '1'}` }),
    },
  })
  const controller = installKeyRotation(ctx, liveConfig(accounts), { statePath })
  await controller.reload()
  const headers = ctx.listener('llm-pi-ai/request-headers')
  const requestA = new Headers()
  headers({ provider: 'open-design', sessionId: 's1' }, requestA, () => requestA)
  const requestB = new Headers()
  headers({ provider: 'open-design', sessionId: 's2' }, requestB, () => requestB)
  const onFinish = ctx.listener('agent/request-finish')

  const first = await onFinish(
    requestFinish({ agent: { session: { id: 's1' } } }),
    async () => ({ kind: 'stop' }),
  )
  assert.deepEqual(first, { kind: 'retry' })
  assert.equal(controller.snapshot().activeRef, 'OPEN_DESIGN_API_KEY_2')

  const second = await onFinish(
    requestFinish({ agent: { session: { id: 's2' } } }),
    async () => ({ kind: 'stop' }),
  )
  assert.deepEqual(second, { kind: 'retry' })
  assert.equal(controller.snapshot().activeRef, 'OPEN_DESIGN_API_KEY_2')
  assert.equal(controller.snapshot().cooldowns.OPEN_DESIGN_API_KEY_2, undefined)
})

test('rotation stays terminal when no configured key resolves', async () => {
  const home = await tempHome()
  const ctx = fakeContext({
    credentials: {
      resolve: async () => undefined,
    },
  })
  const controller = installKeyRotation(
    ctx,
    liveConfig([
      { ref: 'OPEN_DESIGN_API_KEY', label: '' },
      { ref: 'OPEN_DESIGN_API_KEY_2', label: '' },
    ]),
    { statePath: join(home, 'state.json') },
  )
  await controller.reload()
  let nextCalls = 0
  const action = await ctx.listener('agent/request-finish')(
    requestFinish(),
    async () => {
      nextCalls += 1
      return { kind: 'stop' }
    },
  )
  assert.deepEqual(action, { kind: 'stop' })
  assert.equal(nextCalls, 1)
})

test('a transient credential failure keeps the last good key', async () => {
  const home = await tempHome()
  let fail = false
  const credentials = {
    resolve: async (ref) => {
      if (fail && ref === 'OPEN_DESIGN_API_KEY') throw new Error('store unavailable')
      return { value: ref === 'OPEN_DESIGN_API_KEY' ? 'key-one' : 'key-two' }
    },
  }
  const ctx = fakeContext({ credentials })
  const controller = installKeyRotation(
    ctx,
    liveConfig([
      { ref: 'OPEN_DESIGN_API_KEY', label: '' },
      { ref: 'OPEN_DESIGN_API_KEY_2', label: '' },
    ]),
    { statePath: join(home, 'state.json') },
  )
  await controller.reload()
  fail = true
  await controller.reload()
  assert.equal(controller.snapshot().activeRef, 'OPEN_DESIGN_API_KEY')
  const headers = new Headers()
  ctx.listener('llm-pi-ai/request-headers')({ provider: 'open-design' }, headers, () => headers)
  assert.equal(headers.get('authorization'), 'Bearer key-one')
})

test('the status route reports the active key, masks, and cooldowns', async () => {
  const home = await tempHome()
  const statePath = join(home, 'state.json')
  let route
  const credentials = {
    resolve: async (ref) => ({ value: ref === 'OPEN_DESIGN_API_KEY' ? 'key-one' : 'key-two' }),
    describe: async (ref) => ({ configured: true, masked: ref === 'OPEN_DESIGN_API_KEY' ? 'sk-…one' : 'sk-…two' }),
  }
  const ctx = fakeContext({
    credentials,
    webServer: {
      register: (entry) => {
        route = entry
        return () => {}
      },
    },
  })
  ctx.inject = (names, callback) =>
    callback({
      credentials,
      webServer: ctx.get('webServer'),
      on: () => {},
      effect: (fn) => fn(),
    })
  const controller = installKeyRotation(
    ctx,
    liveConfig([
      { ref: 'OPEN_DESIGN_API_KEY', label: '' },
      { ref: 'OPEN_DESIGN_API_KEY_2', label: '' },
    ]),
    { statePath },
  )
  await controller.reload()
  assert.equal(route.path, '/dsh-dev-plugins/key-rotation/status')
  assert.equal(route.auth, 'required')

  const onFinish = ctx.listener('agent/request-finish')
  await onFinish(
    requestFinish(),
    async () => ({ kind: 'stop' }),
  )

  const response = {
    status: 0,
    body: '',
    writeHead(status) {
      this.status = status
    },
    end(body) {
      this.body = body
    },
  }
  route.handler({}, response)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(response.status, 200)
  const body = JSON.parse(response.body)
  assert.equal(body.activeRef, 'OPEN_DESIGN_API_KEY_2')
  assert.equal(body.accounts.length, 2)
  assert.equal(body.accounts[0].configured, true)
  assert.equal(body.accounts[0].masked, 'sk-…one')
  assert.equal(body.accounts[0].active, false)
  assert.ok(body.accounts[0].coolingUntil > Date.now())
  assert.equal(body.accounts[1].active, true)

  const rejected = {
    status: 0,
    body: '',
    writeHead(status) {
      this.status = status
    },
    end(body) {
      this.body = body
    },
  }
  route.handler({ method: 'POST' }, rejected)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(rejected.status, 405)
})

test('a successful probe switches back to a cooling earlier key', async () => {
  const home = await tempHome()
  const statePath = join(home, 'state.json')
  writeKeyRotationState(statePath, {
    activeRef: 'OPEN_DESIGN_API_KEY_2',
    cooldowns: { OPEN_DESIGN_API_KEY: Date.now() + 60_000 },
  })
  const services = {
    credentials: {
      resolve: async (ref) => ({ value: ref === 'OPEN_DESIGN_API_KEY' ? 'key-one' : 'key-two' }),
    },
  }
  const ctx = fakeContext(services)
  const llm = fakeLlm(ctx, { 'Bearer key-one': 'ok' })
  services.llm = llm
  const controller = installKeyRotation(
    ctx,
    liveConfig([
      { ref: 'OPEN_DESIGN_API_KEY', label: '' },
      { ref: 'OPEN_DESIGN_API_KEY_2', label: '' },
    ]),
    { statePath },
  )
  await controller.reload()
  await controller.probe()
  assert.equal(controller.snapshot().activeRef, 'OPEN_DESIGN_API_KEY')
  assert.equal(controller.snapshot().cooldowns.OPEN_DESIGN_API_KEY, undefined)
  const persisted = readKeyRotationState(statePath)
  assert.equal(persisted.activeRef, 'OPEN_DESIGN_API_KEY')
  assert.deepEqual(persisted.cooldowns, {})
  assert.equal(llm.calls.length, 1)
  assert.equal(llm.calls[0].provider, 'open-design')
  assert.equal(llm.calls[0].authorization, 'Bearer key-one')
  assert.equal(llm.calls[0].model, 'probe-model')
  assert.equal(llm.calls[0].maxTokens, 8)
  assert.equal(llm.calls[0].reasoningEffort, 'off')
})

test('a probe checks an earlier key after its cooldown deadline has passed', async () => {
  const home = await tempHome()
  const statePath = join(home, 'state.json')
  writeKeyRotationState(statePath, {
    activeRef: 'OPEN_DESIGN_API_KEY_2',
    cooldowns: { OPEN_DESIGN_API_KEY: Date.now() - 60_000 },
  })
  const services = {
    credentials: {
      resolve: async (ref) => ({ value: ref === 'OPEN_DESIGN_API_KEY' ? 'key-one' : 'key-two' }),
    },
  }
  const ctx = fakeContext(services)
  const llm = fakeLlm(ctx, { 'Bearer key-one': 'ok' })
  services.llm = llm
  const controller = installKeyRotation(
    ctx,
    liveConfig([
      { ref: 'OPEN_DESIGN_API_KEY', label: '' },
      { ref: 'OPEN_DESIGN_API_KEY_2', label: '' },
    ]),
    { statePath },
  )
  await controller.reload()
  await controller.probe()
  assert.equal(controller.snapshot().activeRef, 'OPEN_DESIGN_API_KEY')
  assert.equal(controller.snapshot().cooldowns.OPEN_DESIGN_API_KEY, undefined)
  assert.equal(llm.calls.length, 1)
})

test('a later cooling key is not probed while the active key works', async () => {
  const home = await tempHome()
  const statePath = join(home, 'state.json')
  writeKeyRotationState(statePath, {
    activeRef: 'OPEN_DESIGN_API_KEY',
    cooldowns: { OPEN_DESIGN_API_KEY_2: Date.now() + 60_000 },
  })
  const services = {
    credentials: {
      resolve: async (ref) => ({ value: ref === 'OPEN_DESIGN_API_KEY' ? 'key-one' : 'key-two' }),
    },
  }
  const ctx = fakeContext(services)
  const llm = fakeLlm(ctx, { 'Bearer key-two': 'ok' })
  services.llm = llm
  const controller = installKeyRotation(
    ctx,
    liveConfig([
      { ref: 'OPEN_DESIGN_API_KEY', label: '' },
      { ref: 'OPEN_DESIGN_API_KEY_2', label: '' },
    ]),
    { statePath },
  )
  await controller.reload()
  await controller.probe()
  assert.equal(controller.snapshot().activeRef, 'OPEN_DESIGN_API_KEY')
  assert.ok(controller.snapshot().cooldowns.OPEN_DESIGN_API_KEY_2 > Date.now())
  assert.equal(llm.calls.length, 0)
})

test('a cooling active key uses the first probe that succeeds', async () => {
  const home = await tempHome()
  const statePath = join(home, 'state.json')
  writeKeyRotationState(statePath, {
    activeRef: 'OPEN_DESIGN_API_KEY_2',
    cooldowns: {
      OPEN_DESIGN_API_KEY: Date.now() + 60_000,
      OPEN_DESIGN_API_KEY_2: Date.now() + 60_000,
    },
  })
  const services = {
    credentials: {
      resolve: async (ref) => ({ value: ref === 'OPEN_DESIGN_API_KEY' ? 'key-one' : 'key-two' }),
    },
  }
  const ctx = fakeContext(services)
  const llm = fakeLlm(ctx, { 'Bearer key-one': 'error', 'Bearer key-two': 'ok' })
  services.llm = llm
  const controller = installKeyRotation(
    ctx,
    liveConfig([
      { ref: 'OPEN_DESIGN_API_KEY', label: '' },
      { ref: 'OPEN_DESIGN_API_KEY_2', label: '' },
    ]),
    { statePath },
  )
  await controller.reload()
  await controller.probe()
  assert.equal(controller.snapshot().activeRef, 'OPEN_DESIGN_API_KEY_2')
  assert.ok(controller.snapshot().cooldowns.OPEN_DESIGN_API_KEY > Date.now())
  assert.equal(controller.snapshot().cooldowns.OPEN_DESIGN_API_KEY_2, undefined)
  assert.deepEqual(
    llm.calls.map((call) => call.authorization),
    ['Bearer key-one', 'Bearer key-two'],
  )
})

test('a zero probe interval disables background checks', async () => {
  const home = await tempHome()
  const statePath = join(home, 'state.json')
  writeKeyRotationState(statePath, {
    activeRef: 'OPEN_DESIGN_API_KEY_2',
    cooldowns: { OPEN_DESIGN_API_KEY: Date.now() + 60_000 },
  })
  const services = {
    credentials: {
      resolve: async (ref) => ({ value: ref === 'OPEN_DESIGN_API_KEY' ? 'key-one' : 'key-two' }),
    },
  }
  const ctx = fakeContext(services)
  const llm = fakeLlm(ctx, { 'Bearer key-one': 'ok' })
  services.llm = llm
  const controller = installKeyRotation(
    ctx,
    liveConfig(
      [
        { ref: 'OPEN_DESIGN_API_KEY', label: '' },
        { ref: 'OPEN_DESIGN_API_KEY_2', label: '' },
      ],
      { keyRotationProbeMinutes: 0 },
    ),
    { statePath },
  )
  await controller.reload()
  await controller.probe()
  assert.equal(controller.snapshot().activeRef, 'OPEN_DESIGN_API_KEY_2')
  assert.ok(controller.snapshot().cooldowns.OPEN_DESIGN_API_KEY > Date.now())
  assert.equal(llm.calls.length, 0)
})

test('the probe timer recovers a cooling key without a request', async () => {
  const home = await tempHome()
  const statePath = join(home, 'state.json')
  writeKeyRotationState(statePath, {
    activeRef: 'OPEN_DESIGN_API_KEY_2',
    cooldowns: { OPEN_DESIGN_API_KEY: Date.now() + 60_000 },
  })
  const services = {
    credentials: {
      resolve: async (ref) => ({ value: ref === 'OPEN_DESIGN_API_KEY' ? 'key-one' : 'key-two' }),
    },
  }
  const ctx = fakeContext(services)
  const cleanups = []
  ctx.effect = (callback) => {
    const dispose = callback()
    if (typeof dispose === 'function') cleanups.push(dispose)
    return dispose
  }
  const llm = fakeLlm(ctx, { 'Bearer key-one': 'ok' })
  services.llm = llm
  const controller = installKeyRotation(
    ctx,
    liveConfig([
      { ref: 'OPEN_DESIGN_API_KEY', label: '' },
      { ref: 'OPEN_DESIGN_API_KEY_2', label: '' },
    ]),
    { statePath, probeTickMs: 5 },
  )
  await controller.reload()
  try {
    const deadline = Date.now() + 500
    while (controller.snapshot().activeRef !== 'OPEN_DESIGN_API_KEY' && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
  } finally {
    for (const dispose of cleanups.splice(0)) dispose()
  }
  assert.equal(controller.snapshot().activeRef, 'OPEN_DESIGN_API_KEY')
  assert.equal(llm.calls.length, 1)
  assert.equal(llm.calls[0].authorization, 'Bearer key-one')
})

test('unloading the plugin cancels an in-flight probe', async () => {
  const home = await tempHome()
  const statePath = join(home, 'state.json')
  writeKeyRotationState(statePath, {
    activeRef: 'OPEN_DESIGN_API_KEY_2',
    cooldowns: {
      OPEN_DESIGN_API_KEY: Date.now() + 60_000,
      OPEN_DESIGN_API_KEY_2: Date.now() + 60_000,
    },
  })
  const services = {
    credentials: {
      resolve: async (ref) => ({ value: ref === 'OPEN_DESIGN_API_KEY' ? 'key-one' : 'key-two' }),
    },
  }
  const ctx = fakeContext(services)
  const cleanups = []
  ctx.effect = (callback) => {
    const dispose = callback()
    if (typeof dispose === 'function') cleanups.push(dispose)
    return dispose
  }
  const calls = []
  let startedResolve
  const started = new Promise((resolve) => {
    startedResolve = resolve
  })
  services.llm = {
    listModels: async (provider) => [{ provider, id: 'probe-model', name: 'Probe model' }],
    resolveModelInfo: async (provider, id) => ({ provider, id, name: id }),
    stream: async function* (options) {
      const headers = new Headers()
      ctx.listener('llm-pi-ai/request-headers')(
        { provider: options.provider, model: options.model, purpose: options.purpose },
        headers,
        () => headers,
      )
      const authorization = headers.get('authorization')
      calls.push(authorization)
      if (authorization === 'Bearer key-one') {
        startedResolve()
        await new Promise((resolve, reject) => {
          if (options.signal?.aborted) {
            reject(new Error('aborted'))
            return
          }
          options.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
        return
      }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const controller = installKeyRotation(
    ctx,
    liveConfig([
      { ref: 'OPEN_DESIGN_API_KEY', label: '' },
      { ref: 'OPEN_DESIGN_API_KEY_2', label: '' },
    ]),
    { statePath },
  )
  await controller.reload()
  const probe = controller.probe()
  await started
  for (const dispose of cleanups.splice(0)) dispose()
  let settleTimer
  const settled = await Promise.race([
    probe.then(() => 'resolved'),
    new Promise((resolve) => {
      settleTimer = setTimeout(() => resolve('timeout'), 500)
    }),
  ])
  clearTimeout(settleTimer)
  assert.equal(settled, 'resolved')
  assert.deepEqual(calls, ['Bearer key-one'])
  assert.equal(controller.snapshot().activeRef, 'OPEN_DESIGN_API_KEY_2')
  assert.ok(controller.snapshot().cooldowns.OPEN_DESIGN_API_KEY > Date.now())
  assert.ok(controller.snapshot().cooldowns.OPEN_DESIGN_API_KEY_2 > Date.now())
  await controller.probe()
  assert.deepEqual(calls, ['Bearer key-one'])
})

test('all failing probes leave the rotation state unchanged', async () => {
  const home = await tempHome()
  const statePath = join(home, 'state.json')
  const now = Date.now()
  writeKeyRotationState(statePath, {
    activeRef: 'OPEN_DESIGN_API_KEY_2',
    cooldowns: {
      OPEN_DESIGN_API_KEY: now + 60_000,
      OPEN_DESIGN_API_KEY_2: now + 60_000,
    },
  })
  const services = {
    credentials: {
      resolve: async (ref) => ({ value: ref === 'OPEN_DESIGN_API_KEY' ? 'key-one' : 'key-two' }),
    },
  }
  const ctx = fakeContext(services)
  const llm = fakeLlm(ctx, { default: 'error' })
  services.llm = llm
  const controller = installKeyRotation(
    ctx,
    liveConfig([
      { ref: 'OPEN_DESIGN_API_KEY', label: '' },
      { ref: 'OPEN_DESIGN_API_KEY_2', label: '' },
    ]),
    { statePath },
  )
  await controller.reload()
  await controller.probe()
  assert.equal(controller.snapshot().activeRef, 'OPEN_DESIGN_API_KEY_2')
  assert.ok(controller.snapshot().cooldowns.OPEN_DESIGN_API_KEY > Date.now())
  assert.ok(controller.snapshot().cooldowns.OPEN_DESIGN_API_KEY_2 > Date.now())
  assert.deepEqual(
    llm.calls.map((call) => call.authorization),
    ['Bearer key-one', 'Bearer key-two'],
  )
})

test('a failing model lookup skips the probe without throwing', async () => {
  const home = await tempHome()
  const statePath = join(home, 'state.json')
  const now = Date.now()
  writeKeyRotationState(statePath, {
    activeRef: 'OPEN_DESIGN_API_KEY_2',
    cooldowns: { OPEN_DESIGN_API_KEY: now + 60_000 },
  })
  const services = {
    credentials: {
      resolve: async (ref) => ({ value: ref === 'OPEN_DESIGN_API_KEY' ? 'key-one' : 'key-two' }),
    },
    llm: {
      listModels: async () => {
        throw new Error('catalog unavailable')
      },
      stream: async function* () {},
    },
  }
  const ctx = fakeContext(services)
  const controller = installKeyRotation(
    ctx,
    liveConfig([
      { ref: 'OPEN_DESIGN_API_KEY', label: '' },
      { ref: 'OPEN_DESIGN_API_KEY_2', label: '' },
    ]),
    { statePath },
  )
  await controller.reload()
  await controller.probe()
  assert.equal(controller.snapshot().activeRef, 'OPEN_DESIGN_API_KEY_2')
  assert.ok(controller.snapshot().cooldowns.OPEN_DESIGN_API_KEY > now)
})
