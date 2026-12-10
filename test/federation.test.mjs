/**
 * Federation gateway tests: one gateway in front of two fake dsh web
 * processes, covering list merging, id routing, session creation, stream
 * routing, and the workspace-follow fan-in.
 */

import { createServer } from 'node:http'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import WebSocket, { WebSocketServer } from 'ws'
import { normalizeConfig } from '../federation/config.js'
import { probeProtocol } from '../federation/protocol.js'
import { Upstream } from '../federation/upstream.js'
import { createFederationServer } from '../federation/server.js'

/**
 * Start one fake dsh web process.
 * @param options - sessions and workspaces this node owns.
 * @returns the base URL, observed calls, and a close function.
 */
async function startFakeDsh(options = {}) {
  const sessions = options.sessions ?? []
  const workspaces = options.workspaces ?? []
  const calls = []
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    if (request.method === 'GET' && url.pathname === '/') {
      response.writeHead(302, { 'set-cookie': 'dsh-auth-fake=cookie; Path=/; HttpOnly; SameSite=Strict', location: './' })
      response.end()
      return
    }
    const chunks = []
    request.on('data', chunk => chunks.push(chunk))
    request.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      const endpoint = url.pathname.startsWith('/api/') ? url.pathname.slice(5) : ''
      calls.push({ endpoint, body, host: request.headers.host, origin: request.headers.origin, cookie: request.headers.cookie })
      const envelope = JSON.parse(body === '' ? '{}' : body)
      const respond = value => {
        if (options.legacy === true && endpoint === 'session/list') {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ type: 'legacy-response', items: [] }))
        return
      }
      const text = JSON.stringify({ type: 'server-response', rpcId: envelope.rpcId, result: { ok: true, value } })
        response.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'upstream-only=1; Path=/' })
        response.end(text)
      }
      if (endpoint === '$events/result') return respond({ answered: true })
      if (endpoint === 'directoryPicker/list') {
        const requested = envelope.payload?.args?.path ?? '/home'
        return respond({
          path: requested,
          home: '/home',
          crumbs: [{ name: '/', path: '/', hidden: false }],
          entries: [{ name: options.name ?? 'node', path: `${requested}/child`, hidden: false }],
          truncated: false,
        })
      }
      if (endpoint === 'directoryPicker/createDirectory') {
        return respond(`${envelope.payload?.args?.path ?? ''}/${envelope.payload?.args?.name ?? ''}`)
      }
      if (endpoint === 'workspace/create') {
        return respond({ workspace: { workspaceId: `${options.name ?? 'node'}-ws`, path: envelope.payload?.args?.request?.path ?? '' } })
      }
      if (endpoint === 'session/list') return respond({ items: sessions })
      if (endpoint === 'session/create') return respond({ sessionId: `${options.name ?? 'node'}-created` })
      return respond({ echo: endpoint, owner: options.name ?? 'node', args: envelope.args })
    })
  })
  const wss = new WebSocketServer({ server })
  wss.on('connection', (socket) => {
    socket.on('message', (data) => {
      const frame = JSON.parse(data.toString('utf8'))
      if (frame.type !== 'open') return
      if (frame.endpoint === '$events') {
        socket.send(JSON.stringify({
          type: 'item',
          streamId: frame.streamId,
          value: { type: 'ready', clientId: `${options.name ?? 'node'}-client`, host: { home: '/' } },
        }))
        if (options.waterfall !== undefined) {
          socket.send(JSON.stringify({
            type: 'item',
            streamId: frame.streamId,
            value: {
              type: 'waterfall',
              event: 'approval/request',
              eventId: options.waterfall,
              agentId: 'agent-1',
              request: {},
            },
          }))
        }
        return
      }
      if (frame.endpoint === 'workspace/follow') {
        socket.send(JSON.stringify({
          type: 'item',
          streamId: frame.streamId,
          value: {
            type: 'baseline',
            value: {
              items: workspaces,
              archivedSessionIds: [],
              pinnedSessionIds: [],
            },
          },
        }))
        return
      }
      socket.send(JSON.stringify({
        type: 'item',
        streamId: frame.streamId,
        value: { echo: frame.endpoint, owner: options.name ?? 'node' },
      }))
      socket.send(JSON.stringify({ type: 'end', streamId: frame.streamId }))
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    url: `http://127.0.0.1:${String(port)}`,
    calls,
    close: () => new Promise((resolve) => { wss.close(); server.close(resolve) }),
  }
}

/**
 * Start a gateway in front of two fake nodes.
 */
async function startGateway(hub, node, extra = {}) {
  const config = normalizeConfig({
    hub: { id: 'hub', baseUrl: hub.url, token: 'hub-token' },
    nodes: [{ id: 'mac', baseUrl: node.url, token: 'mac-token' }],
    baselineTimeoutMs: 50,
    ...extra,
  })
  const gateway = createFederationServer(config, { warn: () => {} })
  for (const upstream of gateway.upstreams.values()) await upstream.authenticate()
  await new Promise(resolve => gateway.server.listen(0, '127.0.0.1', resolve))
  const { port } = gateway.server.address()
  return { ...gateway, url: `http://127.0.0.1:${String(port)}`, close: () => new Promise((resolve) => gateway.server.close(resolve)) }
}

/** POST one Remote call. */
async function post(base, endpoint, payload) {
  const response = await fetch(`${base}/api/${endpoint}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId: 'rpc-1', method: endpoint, payload: { args: payload.args ?? {} } }),
  })
  return await response.json()
}

/** Open the mux and collect frames for one stream until it ends. */
function collectStream(base, open, until = frame => frame.type === 'end' || frame.type === 'error') {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`${base.replace('http', 'ws')}/api/remote.mux`)
    const frames = []
    const timer = setTimeout(() => { socket.close(); reject(new Error('stream timed out')) }, 2000)
    socket.on('open', () => socket.send(JSON.stringify(open)))
    socket.on('message', (data) => {
      const frame = JSON.parse(data.toString('utf8'))
      frames.push(frame)
      if (until(frame)) {
        clearTimeout(timer)
        socket.close()
        resolve(frames)
      }
    })
    socket.on('error', reject)
  })
}

const workspace = (id, name) => ({ workspaceId: id, path: `/${name}`, title: name, sessionIds: [], createdAt: '', updatedAt: '' })

test('session/list merges every upstream and learns session owners', async () => {
  const hub = await startFakeDsh({ name: 'hub', sessions: [{ sessionId: 's-hub', cwd: '/hub' }], workspaces: [workspace('w-hub', 'hub')] })
  const node = await startFakeDsh({ name: 'mac', sessions: [{ sessionId: 's-mac', cwd: '/mac' }], workspaces: [workspace('w-mac', 'mac')] })
  const gateway = await startGateway(hub, node)
  try {
    const listed = await post(gateway.url, 'session/list', { args: {} })
    const ids = listed.result.value.items.map(item => item.sessionId).sort()
    assert.deepEqual(ids, ['s-hub', 's-mac'])
    assert.equal(gateway.owner.get('s-mac'), 'mac')
    assert.equal(gateway.owner.get('s-hub'), 'hub')
  } finally {
    await gateway.close(); await hub.close(); await node.close()
  }
})

test('calls naming a remote session route to its upstream', async () => {
  const hub = await startFakeDsh({ name: 'hub', sessions: [{ sessionId: 's-hub', cwd: '/hub' }], workspaces: [workspace('w-hub', 'hub')] })
  const node = await startFakeDsh({ name: 'mac', sessions: [{ sessionId: 's-mac', cwd: '/mac' }], workspaces: [workspace('w-mac', 'mac')] })
  const gateway = await startGateway(hub, node)
  try {
    await post(gateway.url, 'session/list', { args: {} })
    const state = await post(gateway.url, 'session/state', { args: { sessionId: 's-mac' } })
    assert.equal(state.result.value.owner, 'mac')
    assert.equal(hub.calls.filter(call => call.endpoint === 'session/state').length, 0)
    assert.equal(node.calls.filter(call => call.endpoint === 'session/state').length, 1)
  } finally {
    await gateway.close(); await hub.close(); await node.close()
  }
})

test('session/create follows the requested workspace owner', async () => {
  const hub = await startFakeDsh({ name: 'hub', workspaces: [workspace('w-hub', 'hub')] })
  const node = await startFakeDsh({ name: 'mac', workspaces: [workspace('w-mac', 'mac')] })
  const gateway = await startGateway(hub, node)
  try {
    // The workspace owner is learned from the merged follow baseline.
    await collectStream(
      gateway.url,
      { type: 'open', streamId: 'follow-1', endpoint: 'workspace/follow', payload: { args: {} } },
      frame => frame.value?.type === 'baseline',
    )
    const created = await post(gateway.url, 'session/create', { args: { workspaceId: 'w-mac' } })
    assert.equal(created.result.value.sessionId, 'mac-created')
    assert.equal(gateway.owner.get('mac-created'), 'mac')
    assert.equal(node.calls.filter(call => call.endpoint === 'session/create').length, 1)
  } finally {
    await gateway.close(); await hub.close(); await node.close()
  }
})

test('mux streams naming a remote session open on that upstream', async () => {
  const hub = await startFakeDsh({ name: 'hub', sessions: [{ sessionId: 's-hub', cwd: '/hub' }], workspaces: [workspace('w-hub', 'hub')] })
  const node = await startFakeDsh({ name: 'mac', sessions: [{ sessionId: 's-mac', cwd: '/mac' }], workspaces: [workspace('w-mac', 'mac')] })
  const gateway = await startGateway(hub, node)
  try {
    await post(gateway.url, 'session/list', { args: {} })
    const frames = await collectStream(gateway.url, {
      type: 'open',
      streamId: 'stream-1',
      endpoint: 'session/observeEvent',
      payload: { args: { sessionId: 's-mac' } },
    })
    assert.equal(frames[0].value.owner, 'mac')
  } finally {
    await gateway.close(); await hub.close(); await node.close()
  }
})

test('workspace/follow merges the baseline of every upstream', async () => {
  const hub = await startFakeDsh({ name: 'hub', workspaces: [workspace('w-hub', 'hub')] })
  const node = await startFakeDsh({ name: 'mac', workspaces: [workspace('w-mac', 'mac')] })
  const gateway = await startGateway(hub, node)
  try {
    const frames = await collectStream(
      gateway.url,
      { type: 'open', streamId: 'follow-1', endpoint: 'workspace/follow', payload: { args: {} } },
      frame => frame.value?.type === 'baseline',
    )
    const baseline = frames[0].value
    assert.equal(baseline.type, 'baseline')
    assert.deepEqual(baseline.value.items.map(item => item.workspaceId).sort(), ['w-hub', 'w-mac'])
    assert.equal(gateway.owner.get('w-mac'), 'mac')
    assert.equal(gateway.owner.get('w-hub'), 'hub')
  } finally {
    await gateway.close(); await hub.close(); await node.close()
  }
})

test('the hub keeps its Set-Cookie while node cookies stay server-side', async () => {
  const hub = await startFakeDsh({ name: 'hub', sessions: [], workspaces: [] })
  const node = await startFakeDsh({ name: 'mac', sessions: [], workspaces: [] })
  const gateway = await startGateway(hub, node)
  try {
    const exchange = await fetch(`${gateway.url}/?token=hub-token`, { redirect: 'manual' })
    assert.equal(exchange.status, 302)
    assert.match(exchange.headers.get('set-cookie') ?? '', /dsh-auth-fake/)
    const entry = await fetch(`${gateway.url}/api/session/list`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId: 'r3', method: 'session/list', payload: { args: { _request: {} } } }),
    })
    assert.equal(entry.headers.get('set-cookie'), null)
  } finally {
    await gateway.close(); await hub.close(); await node.close()
  }
})

test('upstream requests present the upstream authority and its own cookie', async () => {
  const hub = await startFakeDsh({ name: 'hub', workspaces: [workspace('w-hub', 'hub')] })
  const node = await startFakeDsh({ name: 'mac', workspaces: [workspace('w-mac', 'mac')] })
  const gateway = await startGateway(hub, node)
  try {
    await fetch(`${gateway.url}/api/session/list`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: 'public-session=1', origin: 'https://dsh.example.com' },
      body: JSON.stringify({ type: 'client-request', rpcId: 'r0', method: 'session/list', payload: { args: {} } }),
    })
    const nodeCall = node.calls[0]
    assert.equal(nodeCall.cookie, 'dsh-auth-fake=cookie')
    assert.equal(`http://${nodeCall.host}`, node.url)
    assert.equal(nodeCall.origin, node.url)
    // The hub keeps the authority and cookie the public proxy delivered.
    const hubCall = hub.calls[0]
    assert.equal(hubCall.cookie, 'public-session=1')
    assert.equal(hubCall.origin, 'https://dsh.example.com')
    // The browser never receives an upstream cookie.
    const response = await fetch(`${gateway.url}/api/session/list`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId: 'r2', method: 'session/list', payload: { args: {} } }),
    })
    assert.equal(response.headers.get('set-cookie'), null)
  } finally {
    await gateway.close(); await hub.close(); await node.close()
  }
})

test('forwarded events fan out and answers return to the asking upstream', async () => {
  const hub = await startFakeDsh({ name: 'hub', sessions: [], workspaces: [], waterfall: 'event-hub' })
  const node = await startFakeDsh({ name: 'mac', sessions: [], workspaces: [], waterfall: 'event-mac' })
  const gateway = await startGateway(hub, node)
  try {
    const frames = await collectFrame(base => base, gateway.url, {
      type: 'open',
      streamId: 'events-1',
      endpoint: '$events',
      payload: { args: {} },
    }, frame => frame.value?.type === 'waterfall', 2)
    const ready = frames.filter(frame => frame.value?.type === 'ready')
    assert.equal(ready.length, 1, 'the browser sees one ready frame')
    const waterfalls = frames.filter(frame => frame.value?.type === 'waterfall')
    assert.deepEqual(waterfalls.map(frame => frame.value.eventId).sort(), ['event-hub', 'event-mac'])

    const answerMac = await post(gateway.url, '$events/result', {
      args: { clientId: ready[0].value.clientId, eventId: 'event-mac', outcome: { kind: 'next' } },
    })
    assert.equal(answerMac.result.ok, true)
    const macAnswer = node.calls.find(call => call.endpoint === '$events/result')
    assert.deepEqual(JSON.parse(macAnswer.body).payload.args.clientId, 'mac-client')

    await post(gateway.url, '$events/result', {
      args: { clientId: ready[0].value.clientId, eventId: 'event-hub', outcome: { kind: 'next' } },
    })
    const hubAnswer = hub.calls.find(call => call.endpoint === '$events/result')
    assert.deepEqual(JSON.parse(hubAnswer.body).payload.args.clientId, 'hub-client')
  } finally {
    await gateway.close(); await hub.close(); await node.close()
  }
})

/** Collect frames until a predicate matched `count` times. */
function collectFrame(_unused, base, open, until, count = 1) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`${base.replace('http', 'ws')}/api/remote.mux`)
    const frames = []
    const timer = setTimeout(() => { socket.close(); reject(new Error('stream timed out')) }, 3000)
    socket.on('open', () => socket.send(JSON.stringify(open)))
    socket.on('message', (data) => {
      const frame = JSON.parse(data.toString('utf8'))
      frames.push(frame)
      if (frames.filter(until).length >= count) {
        clearTimeout(timer)
        socket.close()
        resolve(frames)
      }
    })
    socket.on('error', reject)
  })
}

test('the protocol probe accepts a 0.2.x envelope', async () => {
  const hub = await startFakeDsh({ name: 'hub', sessions: [{ sessionId: 's1', cwd: '/hub' }], workspaces: [] })
  try {
    const upstream = new Upstream({ id: 'hub', label: 'hub', baseUrl: hub.url, token: 'hub-token' })
    await upstream.authenticate()
    assert.deepEqual(await probeProtocol(upstream), { ok: true, items: 1 })
  } finally {
    await hub.close()
  }
})

test('the protocol probe refuses a drifted envelope', async () => {
  const hub = await startFakeDsh({ name: 'hub', legacy: true })
  try {
    const upstream = new Upstream({ id: 'hub', label: 'hub', baseUrl: hub.url, token: 'hub-token' })
    await upstream.authenticate()
    const probe = await probeProtocol(upstream)
    assert.equal(probe.ok, false)
    assert.match(probe.reason, /server-response envelope/)
  } finally {
    await hub.close()
  }
})

test('a transparent upstream without a token is skipped, not failed', async () => {
  const upstream = new Upstream({ id: 'hub', label: 'hub', baseUrl: 'http://127.0.0.1:1', token: '' })
  upstream.transparent = true
  const probe = await probeProtocol(upstream)
  assert.equal(probe.ok, true)
  assert.equal(probe.skipped, true)
})

test('protocol mode defaults to strict and rejects an unknown value', () => {
  assert.equal(normalizeConfig({ hub: { baseUrl: 'http://127.0.0.1:1' } }).protocol, 'strict')
  assert.throws(
    () => normalizeConfig({ hub: { baseUrl: 'http://127.0.0.1:1' }, protocol: 'loose' }),
    /protocol must be/,
  )
})

test('machine-scoped calls follow the routing cookie', async () => {
  const hub = await startFakeDsh({ name: 'hub', sessions: [], workspaces: [] })
  const node = await startFakeDsh({ name: 'mac', sessions: [], workspaces: [] })
  const gateway = await startGateway(hub, node)
  try {
    const scoped = async (cookie) => {
      const response = await fetch(`${gateway.url}/api/directoryPicker/list`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(cookie === undefined ? {} : { cookie }) },
        body: JSON.stringify({ type: 'client-request', rpcId: 'd1', method: 'directoryPicker/list', payload: { args: { path: '/' } } }),
      })
      return await response.json()
    }
    assert.equal((await scoped(undefined)).result.value.entries[0].name, 'hub')
    assert.equal((await scoped('dsh-fed-node=mac')).result.value.entries[0].name, 'mac')
    assert.equal(hub.calls.filter(call => call.endpoint === 'directoryPicker/list').length, 1)
    assert.equal(node.calls.filter(call => call.endpoint === 'directoryPicker/list').length, 1)
  } finally {
    await gateway.close(); await hub.close(); await node.close()
  }
})

test('the selector page lists nodes and stores the choice', async () => {
  const hub = await startFakeDsh({ name: 'hub', sessions: [], workspaces: [] })
  const node = await startFakeDsh({ name: 'mac', sessions: [], workspaces: [] })
  const gateway = await startGateway(hub, node)
  try {
    const page = await fetch(`${gateway.url}/federation`)
    const html = await page.text()
    assert.equal(page.status, 200)
    assert.match(html, />hub</)
    assert.match(html, />mac</)

    const choose = await fetch(`${gateway.url}/federation?node=mac`, { redirect: 'manual' })
    assert.equal(choose.status, 303)
    assert.match(choose.headers.get('set-cookie') ?? '', /dsh-fed-node=mac/)
  } finally {
    await gateway.close(); await hub.close(); await node.close()
  }
})

test('directory browsing starts with the machine list', async () => {
  const hub = await startFakeDsh({ name: 'hub', sessions: [], workspaces: [] })
  const node = await startFakeDsh({ name: 'mac', sessions: [], workspaces: [] })
  const gateway = await startGateway(hub, node)
  try {
    const listed = await post(gateway.url, 'directoryPicker/list', { args: {} })
    assert.equal(listed.result.ok, true)
    assert.deepEqual(listed.result.value.entries.map(entry => entry.path), ['/@node/hub', '/@node/mac'])
  } finally {
    await gateway.close(); await hub.close(); await node.close()
  }
})

test('a machine path is stripped for the node and prefixed on the way back', async () => {
  const hub = await startFakeDsh({ name: 'hub', sessions: [], workspaces: [] })
  const node = await startFakeDsh({ name: 'mac', sessions: [], workspaces: [] })
  const gateway = await startGateway(hub, node)
  try {
    const listed = await post(gateway.url, 'directoryPicker/list', { args: { path: '/@node/mac/Users/shawn' } })
    assert.equal(listed.result.value.path, '/@node/mac/Users/shawn')
    assert.equal(listed.result.value.entries[0].path, '/@node/mac/Users/shawn/child')
    assert.deepEqual(listed.result.value.crumbs[0], { name: 'mac', path: '/@node/mac', hidden: false })
    const nodeCall = node.calls.find(call => call.endpoint === 'directoryPicker/list')
    assert.equal(JSON.parse(nodeCall.body).payload.args.path, '/Users/shawn')

    const created = await post(gateway.url, 'workspace/create', {
      args: { request: { path: '/@node/mac/Users/shawn/code' } },
    })
    assert.equal(created.result.value.workspace.workspaceId, 'mac-ws')
    const createCall = node.calls.find(call => call.endpoint === 'workspace/create')
    assert.equal(JSON.parse(createCall.body).payload.args.request.path, '/Users/shawn/code')
  } finally {
    await gateway.close(); await hub.close(); await node.close()
  }
})

test('creating a directory keeps the name and prefixes the answer', async () => {
  const hub = await startFakeDsh({ name: 'hub', sessions: [], workspaces: [] })
  const node = await startFakeDsh({ name: 'mac', sessions: [], workspaces: [] })
  const gateway = await startGateway(hub, node)
  try {
    const created = await post(gateway.url, 'directoryPicker/createDirectory', {
      args: { path: '/@node/mac/Users/shawn/code', name: 'new-dir' },
    })
    assert.equal(created.result.value, '/@node/mac/Users/shawn/code/new-dir')
    const call = node.calls.find(entry => entry.endpoint === 'directoryPicker/createDirectory')
    assert.deepEqual(JSON.parse(call.body).payload.args, { path: '/Users/shawn/code', name: 'new-dir' })
  } finally {
    await gateway.close(); await hub.close(); await node.close()
  }
})
