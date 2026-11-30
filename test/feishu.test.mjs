import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test } from 'node:test'

import {
  FEISHU_ERROR_WINDOW_MS,
  FEISHU_PENDING_GRACE_MS,
  FEISHU_SETTLE_MS,
  feishuConfigOf,
  feishuMessage,
  feishuSignature,
  feishuWebhookBody,
  installFeishuNotifier,
  isTopLevelSession,
  sendFeishuMessage,
  sessionLabelOf,
} from '../lib/feishu.js'

const WEBHOOK = 'https://open.feishu.cn/open-apis/bot/v2/hook/test-hook'
const SECRET = 'test-secret'

/** Minimal Host context: event emitter, effect cleanup, and service lookup. */
function fakeContext(services = {}) {
  const listeners = new Map()
  const cleanups = []
  const warnings = []
  return {
    on(name, listener, options) {
      const bucket = listeners.get(name) ?? []
      if (options?.prepend === true) bucket.unshift(listener)
      else bucket.push(listener)
      listeners.set(name, bucket)
      return () => {
        const index = bucket.indexOf(listener)
        if (index !== -1) bucket.splice(index, 1)
      }
    },
    effect(callback) {
      const cleanup = callback()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
      return () => {}
    },
    get(name) {
      return services[name]
    },
    logger: {
      warn(...args) {
        warnings.push(args)
      },
    },
    emit(name, ...args) {
      for (const listener of [...(listeners.get(name) ?? [])]) listener(...args)
    },
    handlers(name) {
      return [...(listeners.get(name) ?? [])]
    },
    listenerCount(name) {
      return (listeners.get(name) ?? []).length
    },
    dispose() {
      for (const cleanup of cleanups.splice(0)) cleanup()
    },
    warnings,
  }
}

function fakeSession(id = 's1', header = { cwd: '/work/demo' }) {
  return { id, header }
}

function fakeAgent(session, status = 'idle') {
  return { id: session.id, session, status }
}

/** Capture the webhook requests issued through the global fetch. */
function stubFetch(t) {
  const original = globalThis.fetch
  const requests = []
  globalThis.fetch = async (url, init) => {
    requests.push({ url: String(url), init, body: JSON.parse(init.body) })
    return { ok: true, status: 200, json: async () => ({ code: 0, msg: 'success' }) }
  }
  t.after(() => {
    globalThis.fetch = original
  })
  return requests
}

async function flush() {
  await new Promise((resolve) => setImmediate(resolve))
}

test('the signature matches the Feishu HMAC vector', () => {
  assert.equal(feishuSignature('test-secret', '1599360473'), 'wSds2BzzFIIGf/WrhUO+NI1q/9j+FRJd3JNHKAq0NZY=')
})

test('the webhook body signs a timestamp only when a secret is set', () => {
  const unsigned = feishuWebhookBody('hello', { now: 1599360473000 })
  assert.deepEqual(unsigned, { msg_type: 'text', content: { text: 'hello' } })
  const signed = feishuWebhookBody('hello', { secret: SECRET, now: 1599360473000 })
  assert.deepEqual(signed, {
    msg_type: 'text',
    content: { text: 'hello' },
    timestamp: '1599360473',
    sign: 'wSds2BzzFIIGf/WrhUO+NI1q/9j+FRJd3JNHKAq0NZY=',
  })
})

test('the message copy mirrors the browser notification copy', () => {
  assert.deepEqual(feishuMessage('complete', 'Demo'), {
    title: '任务完成：Demo',
    body: 'Agent 现在空闲，可以查看结果。',
  })
  assert.deepEqual(feishuMessage('error', 'Demo', { message: '401 Unauthorized\nstack' }), {
    title: '任务失败：Demo',
    body: '401 Unauthorized',
  })
  assert.deepEqual(feishuMessage('approval', 'Demo', { toolName: 'bash' }), {
    title: '需要批准：Demo',
    body: '工具 bash 等待你的批准。',
  })
  assert.deepEqual(feishuMessage('plan-review', 'Demo'), {
    title: '需要确认计划：Demo',
    body: '计划等待你的确认。',
  })
  assert.deepEqual(feishuMessage('question', 'Demo'), {
    title: '需要你的输入：Demo',
    body: 'Agent 正在等待你的回答。',
  })
})

test('sendFeishuMessage posts signed text and accepts code 0', async () => {
  const requests = []
  const accepted = await sendFeishuMessage({
    webhook: WEBHOOK,
    secret: SECRET,
    text: 'hello',
    now: 1599360473000,
    fetchImpl: async (url, init) => {
      requests.push({ url: String(url), init })
      return { ok: true, status: 200, json: async () => ({ code: 0, msg: 'success' }) }
    },
  })
  assert.equal(accepted, true)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].url, WEBHOOK)
  assert.equal(requests[0].init.method, 'POST')
  assert.deepEqual(JSON.parse(requests[0].init.body), {
    msg_type: 'text',
    content: { text: 'hello' },
    timestamp: '1599360473',
    sign: 'wSds2BzzFIIGf/WrhUO+NI1q/9j+FRJd3JNHKAq0NZY=',
  })
})

test('sendFeishuMessage posts to a real HTTP endpoint', async (t) => {
  const requests = []
  const server = createServer((request, response) => {
    let body = ''
    request.setEncoding('utf8')
    request.on('data', (chunk) => {
      body += chunk
    })
    request.on('end', () => {
      requests.push({ method: request.method, url: request.url, headers: request.headers, body })
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end('{"code":0,"msg":"success"}')
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const { port } = server.address()
  const accepted = await sendFeishuMessage({
    webhook: `http://127.0.0.1:${port}/hook`,
    secret: SECRET,
    text: 'hello',
    now: 1599360473000,
  })
  assert.equal(accepted, true)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].method, 'POST')
  assert.equal(requests[0].url, '/hook')
  assert.match(requests[0].headers['content-type'], /application\/json/u)
  assert.deepEqual(JSON.parse(requests[0].body), {
    msg_type: 'text',
    content: { text: 'hello' },
    timestamp: '1599360473',
    sign: 'wSds2BzzFIIGf/WrhUO+NI1q/9j+FRJd3JNHKAq0NZY=',
  })
})

test('sendFeishuMessage reports HTTP and business failures without throwing', async () => {
  const warnings = []
  const logger = { warn: (...args) => warnings.push(args) }
  const httpFailure = await sendFeishuMessage({
    webhook: WEBHOOK,
    text: 'hello',
    logger,
    fetchImpl: async () => ({ ok: false, status: 502, json: async () => ({}) }),
  })
  assert.equal(httpFailure, false)
  const businessFailure = await sendFeishuMessage({
    webhook: WEBHOOK,
    text: 'hello',
    logger,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ code: 19021, msg: 'sign match fail' }) }),
  })
  assert.equal(businessFailure, false)
  const emptySuccess = await sendFeishuMessage({
    webhook: WEBHOOK,
    text: 'hello',
    logger,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({}) }),
  })
  assert.equal(emptySuccess, false)
  const invalidJson = await sendFeishuMessage({
    webhook: WEBHOOK,
    text: 'hello',
    logger,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => {
        throw new Error('invalid json')
      },
    }),
  })
  assert.equal(invalidJson, false)
  assert.equal(
    await sendFeishuMessage({
      webhook: WEBHOOK,
      text: 'hello',
      logger,
      fetchImpl: async () => {
        throw new Error('boom')
      },
    }),
    false,
  )
  assert.equal(
    await sendFeishuMessage({
      webhook: 'http://example.test/hook',
      text: 'hello',
      logger,
      fetchImpl: async () => assert.fail('must not fetch'),
    }),
    false,
  )
  const reported = warnings.map((entry) => String(entry[0])).join('\n')
  assert.match(reported, /19021/u)
  assert.match(reported, /boom/u)
  assert.match(reported, /recognised success payload/u)
  assert.match(reported, /must use https/u)
  assert.equal(reported.includes(WEBHOOK), false)
  assert.equal(
    await sendFeishuMessage({ webhook: '', text: 'hello', fetchImpl: async () => assert.fail('must not fetch') }),
    false,
  )
  assert.equal(
    await sendFeishuMessage({ webhook: 'not-url', text: 'hello', fetchImpl: async () => assert.fail('must not fetch') }),
    false,
  )
})

test('feishuConfigOf reads volatile fields and trims them', () => {
  assert.deepEqual(feishuConfigOf({ feishuWebhook: '  https://example.test/hook  ', feishuSecret: ' s ' }), {
    webhook: 'https://example.test/hook',
    secret: 's',
  })
  assert.deepEqual(feishuConfigOf({ feishuWebhook: { get: () => 'https://live.test/h' }, feishuSecret: { get: () => '' } }), {
    webhook: 'https://live.test/h',
    secret: '',
  })
  assert.deepEqual(feishuConfigOf({}), { webhook: '', secret: '' })
  assert.deepEqual(feishuConfigOf(undefined), { webhook: '', secret: '' })
})

test('session labels prefer the title service and fall back to the directory', () => {
  const session = fakeSession('s1', { cwd: '/work/my-app/' })
  assert.equal(sessionLabelOf({ get: () => ({ get: () => ({ title: 'Named task' }) }) }, session), 'Named task')
  assert.equal(sessionLabelOf({ get: () => undefined }, session), 'my-app')
  assert.equal(sessionLabelOf({ get: () => ({ get: () => ({ title: '' }) }) }, fakeSession()), 'demo')
  assert.equal(sessionLabelOf({}, { id: 's1', header: {} }), '会话')
})

test('top-level sessions exclude subagents but keep ordinary forks', () => {
  assert.equal(isTopLevelSession(fakeSession()), true)
  assert.equal(isTopLevelSession(fakeSession('s1', { origin: 'subagent' })), false)
  assert.equal(isTopLevelSession(fakeSession('s1', { delegationDepth: 1 })), false)
  // `parentSession` is also recorded on ordinary historical forks.
  assert.equal(isTopLevelSession(fakeSession('s1', { parentSession: 'parent' })), true)
})

test('the notifier mirrors a settled completion after the settle delay', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 })
  const requests = stubFetch(t)
  const ctx = fakeContext({ sessionTitle: { get: () => ({ title: 'Fix deploy' }) } })
  const config = { feishuWebhook: WEBHOOK, feishuSecret: SECRET }
  assert.equal(installFeishuNotifier(ctx, config), true)
  const session = fakeSession()
  const agent = fakeAgent(session)
  ctx.emit('agent/status', { agent, status: 'running' })
  agent.status = 'idle'
  ctx.emit('agent/status', { agent, status: 'idle' })
  t.mock.timers.tick(FEISHU_SETTLE_MS - 1)
  await flush()
  assert.equal(requests.length, 0)
  t.mock.timers.tick(1)
  await flush()
  assert.equal(requests.length, 1)
  assert.match(requests[0].body.content.text, /任务完成：Fix deploy/u)
  assert.equal(requests[0].body.sign, feishuSignature(SECRET, String(Math.floor(Date.now() / 1000))))
})

test('a retry before the settle delay cancels the completion message', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'], now: 1_000_000 })
  const requests = stubFetch(t)
  const ctx = fakeContext()
  installFeishuNotifier(ctx, { feishuWebhook: WEBHOOK })
  const session = fakeSession()
  const agent = fakeAgent(session)
  ctx.emit('agent/status', { agent, status: 'idle' })
  t.mock.timers.tick(1000)
  ctx.emit('agent/status', { agent, status: 'running' })
  t.mock.timers.tick(FEISHU_SETTLE_MS * 2)
  await flush()
  assert.equal(requests.length, 0)
})

test('a recent Agent error becomes a failure message', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'], now: 1_000_000 })
  const requests = stubFetch(t)
  const ctx = fakeContext()
  installFeishuNotifier(ctx, { feishuWebhook: WEBHOOK })
  const session = fakeSession()
  const agent = fakeAgent(session)
  ctx.emit('agent/error', {
    agent,
    error: new Error('DeepSeek request failed', { cause: new Error('401 Unauthorized') }),
  })
  ctx.emit('agent/status', { agent, status: 'idle' })
  t.mock.timers.tick(FEISHU_SETTLE_MS)
  await flush()
  assert.equal(requests.length, 1)
  assert.match(requests[0].body.content.text, /任务失败：demo/u)
  assert.match(requests[0].body.content.text, /DeepSeek request failed: 401 Unauthorized/u)
})

test('a stale Agent error falls back to a completion message', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 })
  const requests = stubFetch(t)
  const ctx = fakeContext()
  installFeishuNotifier(ctx, { feishuWebhook: WEBHOOK })
  const session = fakeSession()
  const agent = fakeAgent(session)
  ctx.emit('agent/error', { agent, error: 'old failure' })
  t.mock.timers.tick(FEISHU_ERROR_WINDOW_MS + 1)
  ctx.emit('agent/status', { agent, status: 'idle' })
  t.mock.timers.tick(FEISHU_SETTLE_MS)
  await flush()
  assert.equal(requests.length, 1)
  assert.match(requests[0].body.content.text, /任务完成/u)
})

test('subagent sessions stay quiet', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const requests = stubFetch(t)
  const ctx = fakeContext()
  installFeishuNotifier(ctx, { feishuWebhook: WEBHOOK })
  const child = fakeSession('child', { origin: 'subagent' })
  const agent = fakeAgent(child)
  ctx.emit('agent/error', { agent, error: 'subagent failed' })
  ctx.emit('agent/status', { agent, status: 'idle' })
  t.mock.timers.tick(FEISHU_SETTLE_MS)
  await flush()
  assert.equal(requests.length, 0)
})

test('an ordinary forked session still reports completion', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const requests = stubFetch(t)
  const ctx = fakeContext()
  installFeishuNotifier(ctx, { feishuWebhook: WEBHOOK })
  const fork = fakeSession('fork', { parentSession: 'parent', cwd: '/work/demo' })
  ctx.emit('agent/status', { agent: fakeAgent(fork), status: 'idle' })
  t.mock.timers.tick(FEISHU_SETTLE_MS)
  await flush()
  assert.equal(requests.length, 1)
  assert.match(requests[0].body.content.text, /任务完成：demo/u)
})

test('a new turn clears a stale Agent error', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 })
  const requests = stubFetch(t)
  const ctx = fakeContext()
  installFeishuNotifier(ctx, { feishuWebhook: WEBHOOK })
  const session = fakeSession()
  const agent = fakeAgent(session)
  ctx.emit('agent/error', { agent, error: 'transient failure' })
  agent.status = 'running'
  ctx.emit('agent/status', { agent, status: 'running' })
  agent.status = 'idle'
  ctx.emit('agent/status', { agent, status: 'idle' })
  t.mock.timers.tick(FEISHU_SETTLE_MS)
  await flush()
  assert.equal(requests.length, 1)
  assert.match(requests[0].body.content.text, /任务完成：demo/u)
})

test('an empty webhook ignores every event', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const requests = stubFetch(t)
  const ctx = fakeContext()
  installFeishuNotifier(ctx, { feishuWebhook: '', feishuSecret: SECRET })
  const session = fakeSession()
  const agent = fakeAgent(session)
  ctx.emit('agent/status', { agent, status: 'idle' })
  ctx.emit('agent/error', { agent, error: 'boom' })
  ctx.emit('session/event', session, { type: 'approval/asked', data: { id: 'a1', toolName: 'bash' } })
  ctx.emit('user-questions/request', { agent, questions: [{ id: 'q' }] }, () => new Promise(() => {}))
  t.mock.timers.tick(FEISHU_SETTLE_MS + FEISHU_PENDING_GRACE_MS)
  await flush()
  assert.equal(requests.length, 0)
})

test('an approval prompt sends only after the grace period and a decision cancels it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const requests = stubFetch(t)
  const ctx = fakeContext()
  installFeishuNotifier(ctx, { feishuWebhook: WEBHOOK })
  const session = fakeSession()
  ctx.emit('session/event', session, { type: 'approval/asked', data: { id: 'a1', toolName: 'bash' } })
  ctx.emit('session/event', session, { type: 'approval/decided', data: { id: 'a1', outcome: 'allowed-once' } })
  t.mock.timers.tick(FEISHU_PENDING_GRACE_MS)
  await flush()
  assert.equal(requests.length, 0)

  ctx.emit('session/event', session, { type: 'approval/asked', data: { id: 'a2', toolName: 'bash' } })
  t.mock.timers.tick(FEISHU_PENDING_GRACE_MS)
  await flush()
  assert.equal(requests.length, 1)
  assert.match(requests[0].body.content.text, /需要批准：demo/u)
  assert.match(requests[0].body.content.text, /bash/u)
})

test('a question announces only while unanswered past the grace period', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const requests = stubFetch(t)
  const ctx = fakeContext()
  installFeishuNotifier(ctx, { feishuWebhook: WEBHOOK })
  const session = fakeSession()
  const agent = fakeAgent(session)

  const answered = Promise.resolve({ answers: [] })
  ctx.emit('user-questions/request', { agent, questions: [{ id: 'q1' }] }, () => answered)
  await flush()
  t.mock.timers.tick(FEISHU_PENDING_GRACE_MS)
  await flush()
  assert.equal(requests.length, 0)

  let settle
  const pending = new Promise((resolve) => {
    settle = resolve
  })
  ctx.emit(
    'user-questions/request',
    { agent, questions: [{ id: 'q2', intent: { kind: 'plan-review' } }] },
    () => pending,
  )
  t.mock.timers.tick(FEISHU_PENDING_GRACE_MS)
  await flush()
  assert.equal(requests.length, 1)
  assert.match(requests[0].body.content.text, /需要确认计划：demo/u)
  settle({ answers: [] })

  ctx.emit('user-questions/request', { agent, questions: [{ id: 'q3' }] }, () => ({ answers: [] }))
  t.mock.timers.tick(FEISHU_PENDING_GRACE_MS)
  await flush()
  assert.equal(requests.length, 1)
})

test('the question observer sits in front of a claiming answerer', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const requests = stubFetch(t)
  const ctx = fakeContext()
  let claimed = 0
  // The remote settings gateway claims the waterfall without calling next().
  ctx.on('user-questions/request', () => {
    claimed += 1
    return new Promise(() => {})
  })
  installFeishuNotifier(ctx, { feishuWebhook: WEBHOOK })
  const session = fakeSession()
  const agent = fakeAgent(session)
  const handlers = ctx.handlers('user-questions/request')
  assert.equal(handlers.length, 2)
  const request = { agent, questions: [{ id: 'q' }] }
  const answer = handlers[0](request, () =>
    handlers[1](request, () => Promise.reject(new Error('no answerer'))),
  )
  assert.equal(typeof answer.then, 'function')
  t.mock.timers.tick(FEISHU_PENDING_GRACE_MS)
  await flush()
  assert.equal(claimed, 1)
  assert.equal(requests.length, 1)
  assert.match(requests[0].body.content.text, /需要你的输入：demo/u)
})

test('clearing the webhook disables delivery without a reinstall', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const requests = stubFetch(t)
  let webhook = WEBHOOK
  const ctx = fakeContext()
  installFeishuNotifier(ctx, {
    feishuWebhook: { get: () => webhook },
    feishuSecret: { get: () => '' },
  })
  const session = fakeSession()
  const agent = fakeAgent(session)
  ctx.emit('agent/status', { agent, status: 'idle' })
  t.mock.timers.tick(FEISHU_SETTLE_MS)
  await flush()
  assert.equal(requests.length, 1)

  webhook = ''
  ctx.emit('agent/status', { agent, status: 'idle' })
  t.mock.timers.tick(FEISHU_SETTLE_MS)
  await flush()
  assert.equal(requests.length, 1)
})

test('disposal clears pending timers and listeners', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const requests = stubFetch(t)
  const ctx = fakeContext()
  installFeishuNotifier(ctx, { feishuWebhook: WEBHOOK })
  assert.equal(ctx.listenerCount('agent/status'), 1)
  const session = fakeSession()
  const agent = fakeAgent(session)
  ctx.emit('agent/status', { agent, status: 'idle' })
  ctx.dispose()
  assert.equal(ctx.listenerCount('agent/status'), 0)
  t.mock.timers.tick(FEISHU_SETTLE_MS)
  await flush()
  assert.equal(requests.length, 0)
})
