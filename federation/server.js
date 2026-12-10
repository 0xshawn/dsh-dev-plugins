/**
 * Federation gateway: one browser origin in front of several dsh web
 * processes.
 *
 * Routing is id-based. The gateway learns which upstream owns a workspace or
 * session by watching `workspace/follow` baselines and `session/list`
 * responses, then sends every later call that names one of those ids to that
 * upstream. Ids travel unchanged in both directions, so the browser keeps
 * speaking the official protocol and no client plugin is required.
 */

import { createServer } from 'node:http'
import { WebSocketServer, WebSocket } from 'ws'
import { copyHeaders } from './upstream.js'
import { Upstream } from './upstream.js'

/** The one shared Remote channel. */
const API_PREFIX = '/api/'
/** WebSocket carrying every logical Remote stream. */
const MUX_PATH = '/api/remote.mux'
/** Unary endpoint merged across every upstream. */
const SESSION_LIST = 'session/list'
/** Unary endpoint whose workspace names the upstream that must run it. */
const SESSION_CREATE = 'session/create'
/** Stream merged across every upstream so one sidebar shows every node. */
const WORKSPACE_FOLLOW = 'workspace/follow'
/** Gateway-owned forwarded-event stream carrying approvals and user questions. */
const EVENT_STREAM = '$events'
/** Unary endpoint answering one forwarded event. */
const EVENT_RESULT = '$events/result'
/** Endpoints whose arguments name a machine path instead of an owned id. */
const MACHINE_SCOPED = new Set(['directoryPicker/list', 'directoryPicker/createDirectory', 'workspace/create'])
/** Browser cookie naming the upstream that machine-scoped calls go to. */
const NODE_COOKIE = 'dsh-fed-node'
/** Virtual root that lists the machines before any real directory. */
const NODE_ROOT = '/@node/'

/**
 * Start the gateway.
 * @param config - normalized configuration from `normalizeConfig`.
 * @param logger - sink for warnings and lifecycle lines.
 * @returns the listening HTTP server.
 */
export function createFederationServer(config, logger = console) {
  const upstreams = new Map()
  // The hub answers with its own trusted authority and the browser's cookie: the
  // deployment's reverse proxy already preserves both, so the gateway stays a
  // plain pass-through for it. Nodes are reached as a loopback browser instead.
  upstreams.set(config.hub.id, new Upstream({ ...config.hub, transparent: true }))
  for (const node of config.nodes) upstreams.set(node.id, new Upstream(node))
  const hub = upstreams.get(config.hub.id)
  /** Identifier to owning upstream id; learned from list and follow results. */
  const owner = new Map()
  /** Forwarded-event id to the upstream generation that asked for it. */
  const events = new Map()

  const remember = (id, upstreamId) => {
    if (typeof id === 'string' && id !== '') owner.set(id, upstreamId)
  }
  const forget = id => owner.delete(id)
  const ownerOf = id => owner.get(id) ?? null

  /**
   * Pick the upstream that owns any identifier in a JSON value.
   * @param value - parsed request args or stream payload.
   * @returns the owning upstream, defaulting to the hub.
   */
  const upstreamFor = (value) => {
    for (const id of collectStrings(value)) {
      const owned = ownerOf(id)
      if (owned !== null) return upstreams.get(owned)
    }
    return hub
  }

  /**
   * Read a JSON request body.
   * @param request - browser request.
   * @returns parsed body, or undefined when it is not JSON.
   */
  const readJsonBody = async (request) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    if (chunks.length === 0) return { body: Buffer.alloc(0), json: undefined }
    const body = Buffer.concat(chunks)
    try {
      return { body, json: JSON.parse(body.toString('utf8')) }
    } catch {
      return { body, json: undefined }
    }
  }

  /**
   * Merge `session/list` across every upstream.
   */
  const mergeSessionList = async (request, response, body, json) => {
    const calls = [...upstreams.values()].map(async (upstream) => {
      const result = await upstream.call({ method: request.method, path: request.url, headers: request.headers, body })
      let envelope
      try {
        envelope = JSON.parse(result.body.toString('utf8'))
      } catch {
        logger.warn?.(`dsh-federation: ${upstream.id} answered session/list with ${String(result.status)}`)
        return { upstream, items: [], envelope: undefined }
      }
      if (result.status !== 200 || envelope?.result?.ok !== true) {
        logger.warn?.(`dsh-federation: ${upstream.id} refused session/list with ${String(result.status)}`)
      }
      const items = Array.isArray(envelope?.result?.value?.items) ? envelope.result.value.items : []
      for (const item of items) remember(item?.sessionId, upstream.id)
      return { upstream, items, envelope }
    })
    const settled = await Promise.allSettled(calls)
    const merged = []
    let template
    let failure
    for (const outcome of settled) {
      if (outcome.status === 'rejected') {
        logger.warn?.(`dsh-federation: session/list failed: ${String(outcome.reason?.message ?? outcome.reason)}`)
        continue
      }
      const { upstream, items, envelope } = outcome.value
      merged.push(...items)
      if (upstream === hub && envelope !== undefined) template = envelope
      if (upstream === hub && envelope?.result?.ok === false) failure = envelope
    }
    if (merged.length === 0 && failure !== undefined) {
      return sendJson(response, failure)
    }
    const rpcId = json?.rpcId ?? ''
    const envelope = {
      type: 'server-response',
      rpcId,
      result: { ok: true, value: { items: merged } },
    }
    return sendJson(response, envelope)
  }

  /**
   * Route `session/create` by the requested workspace.
   */
  const routeSessionCreate = async (request, response, body, json) => {
    const target = upstreamFor(requestArgs(json))
    const result = await target.call({ method: request.method, path: request.url, headers: request.headers, body })
    const envelope = parseJson(result.body)
    const sessionId = envelope?.result?.value?.sessionId
    if (typeof sessionId === 'string') {
      remember(sessionId, target.id)
      const workspaceId = requestArgs(json).workspaceId
      if (typeof workspaceId === 'string' && ownerOf(workspaceId) === null) remember(workspaceId, target.id)
    }
    return writeResponse(response, result, target.transparent)
  }

  /**
   * Answer one forwarded event on the upstream generation that asked for it.
   *
   * The browser answers with the client id of the generation it saw ready, but
   * the asking upstream validates its own id; the gateway rewrites it and
   * forwards the answer to that upstream.
   */
  const routeEventResult = async (request, response, body, json) => {
    const args = requestArgs(json)
    const generation = events.get(args?.eventId)
    if (generation === undefined) return await forwardApi(request, response, body, json)
    const rewritten = JSON.parse(body.toString('utf8'))
    rewritten.payload = { ...rewritten.payload, args: { ...args, clientId: generation.clientId } }
    const result = await generation.upstream.call({
      method: request.method,
      path: request.url,
      headers: request.headers,
      body: Buffer.from(JSON.stringify(rewritten)),
    })
    const envelope = parseJson(result.body)
    if (envelope?.result?.ok === true) events.delete(args.eventId)
    return writeResponse(response, result, generation.upstream.transparent)
  }

  /**
   * The upstream a machine-scoped call should reach, from the routing cookie.
   *
   * Directory browsing and workspace creation carry paths, not ids: the id map
   * cannot route them, so the browser states the machine once and the cookie
   * carries it for those calls.
   */
  const machineUpstream = (request) => {
    const id = cookieValue(request.headers.cookie, NODE_COOKIE)
    if (id === undefined || id === '' || id === config.hub.id) return { upstream: hub }
    const upstream = upstreams.get(id)
    return upstream === undefined ? { upstream: hub } : { upstream }
  }

  /** Forward one machine-scoped call to the selected upstream. */
  const forwardMachineScoped = async (request, response, body) => {
    const { upstream } = machineUpstream(request)
    const result = await upstream.call({
      method: request.method,
      path: request.url,
      headers: request.headers,
      body,
    })
    return writeResponse(response, result, upstream.transparent)
  }

  /** Split a virtual `/@node/<id>` path into its upstream and real path. */
  const splitNodePath = (path) => {
    if (typeof path !== 'string' || !path.startsWith(NODE_ROOT)) return undefined
    const rest = path.slice(NODE_ROOT.length)
    const slash = rest.indexOf('/')
    const id = slash === -1 ? rest : rest.slice(0, slash)
    const upstream = upstreams.get(id)
    if (upstream === undefined) return undefined
    const real = slash === -1 ? undefined : rest.slice(slash)
    return { upstream, real }
  }

  /** Rewrite one upstream listing so every path stays under the node root. */
  const prefixListing = (listing, prefix, label) => {
    const prefixed = path => path === '/' ? prefix : prefix + path
    return {
      ...listing,
      path: prefixed(listing.path),
      home: prefixed(listing.home),
      crumbs: [{ name: label, path: prefix, hidden: false }, ...listing.crumbs.map(crumb => ({ ...crumb, path: prefixed(crumb.path) }))],
      entries: listing.entries.map(entry => ({ ...entry, path: prefix + entry.path })),
    }
  }

  /**
   * Serve directory browsing with a machine step in front of real directories.
   *
   * The add-workspace dialog opens with an undefined path; that request answers
   * the machine list instead of the hub's home, so the user picks a node before
   * choosing a directory. Later listings carry the `/@node/<id>` prefix, which
   * this handler strips before forwarding and restores on the way back.
   */
  const forwardDirectoryList = async (request, response, body, json) => {
    const path = requestArgs(json).path
    if (path === undefined || path === null || path === '') {
      const entries = [{ id: config.hub.id, label: config.hub.label }, ...config.nodes]
        .map(node => ({ name: node.label, path: `${NODE_ROOT}${node.id}`, hidden: false }))
      return respondValue(response, json, { path: '/', home: '/', crumbs: [], entries, truncated: false })
    }
    const virtual = splitNodePath(path)
    if (virtual === undefined) {
      const upstream = machineUpstream(request).upstream
      const result = await upstream.call({ method: request.method, path: request.url, headers: request.headers, body: rewriteArgs(json, { path }) })
      return writeResponse(response, result, upstream.transparent)
    }
    const { upstream, real } = virtual
    const forwarded = await upstream.call({
      method: request.method,
      path: request.url,
      headers: request.headers,
      body: rewriteArgs(json, real === undefined ? {} : { path: real }),
    })
    const envelope = parseJson(forwarded.body)
    if (envelope?.result?.ok !== true) return writeResponse(response, forwarded, upstream.transparent)
    envelope.result.value = prefixListing(envelope.result.value, `${NODE_ROOT}${upstream.id}`, upstream.label)
    return writeJson(response, envelope, forwarded.status)
  }

  /** Forward a directory creation under the selected machine. */
  const forwardCreateDirectory = async (request, response, body, json) => {
    const args = requestArgs(json)
    const virtual = splitNodePath(args.path)
    if (virtual === undefined) return await forwardMachineScoped(request, response, body)
    const { upstream, real } = virtual
    const forwarded = await upstream.call({
      method: request.method,
      path: request.url,
      headers: request.headers,
      body: rewriteArgs(json, { ...args, path: real ?? '/' }),
    })
    const envelope = parseJson(forwarded.body)
    if (envelope?.result?.ok === true && typeof envelope.result.value === 'string') {
      envelope.result.value = `${NODE_ROOT}${upstream.id}${envelope.result.value}`
      return writeJson(response, envelope, forwarded.status)
    }
    return writeResponse(response, forwarded, upstream.transparent)
  }

  /** Create a workspace on the machine named by the virtual path. */
  const forwardWorkspaceCreate = async (request, response, body, json) => {
    const virtual = splitNodePath(requestArgs(json).request?.path)
    if (virtual === undefined || virtual.real === undefined) {
      return await forwardMachineScoped(request, response, body)
    }
    const rewritten = rewriteArgs(json, { request: { ...requestArgs(json).request, path: virtual.real } })
    const result = await virtual.upstream.call({ method: request.method, path: request.url, headers: request.headers, body: rewritten })
    return writeResponse(response, result, virtual.upstream.transparent)
  }

  /** Serve the machine selector: `GET /federation` and `?node=<id>`. */
  const serveFederation = (request, response) => {
    const url = new URL(request.url, 'http://federation.local')
    const selected = url.searchParams.get('node')
    if (selected !== null) {
      const known = selected === config.hub.id || upstreams.has(selected)
      const cookie = known
        ? `${NODE_COOKIE}=${encodeURIComponent(selected)}; Path=/; SameSite=Strict; Max-Age=2592000`
        : `${NODE_COOKIE}=; Path=/; SameSite=Strict; Max-Age=0`
      response.writeHead(303, { location: '/', 'set-cookie': cookie })
      response.end()
      return
    }
    const current = cookieValue(request.headers.cookie, NODE_COOKIE) ?? config.hub.id
    const rows = [{ id: config.hub.id, label: config.hub.label }, ...config.nodes]
      .map(node => `<li><a href="/federation?node=${encodeURIComponent(node.id)}">${escapeHtml(node.label)}</a> <code>${escapeHtml(node.id)}</code>${node.id === current ? ' <strong>← 当前</strong>' : ''}</li>`)
      .join('\n')
    const html = `<!doctype html><html lang="zh"><meta charset="utf-8"><title>联合节点</title>
<body style="font-family:system-ui;max-width:36rem;margin:3rem auto;line-height:1.6">
<h1>添加工作区使用的节点</h1>
<p>选择后，目录浏览与新建工作区都发给该节点；已经存在的会话不受影响。</p>
<ul>${rows}</ul>
<p><a href="/">返回</a></p></body></html>`
    const body = Buffer.from(html)
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': String(body.byteLength) })
    response.end(body)
  }

  /** Forward one API call, choosing the upstream by owned ids in its args. */
  const forwardApi = async (request, response, body, json) => {
    const target = upstreamFor(requestArgs(json))
    const result = await target.call({ method: request.method, path: request.url, headers: request.headers, body })
    const envelope = parseJson(result.body)
    if (envelope?.result?.ok === true) {
      for (const [id, upstreamId] of Object.entries(envelope.result.value ?? {})) {
        if (upstreamId === target.id && looksLikeId(id)) remember(id, target.id)
      }
      for (const item of [envelope.result.value]) {
        if (typeof item?.sessionId === 'string') remember(item.sessionId, target.id)
        if (typeof item?.workspaceId === 'string') remember(item.workspaceId, target.id)
      }
    }
    return writeResponse(response, result, target.transparent)
  }

  const handler = async (request, response) => {
    try {
      const path = request.url ?? '/'
      if (path === '/federation' || path.startsWith('/federation?')) {
        if (request.method === 'GET') return serveFederation(request, response)
        response.writeHead(405)
        response.end('method not allowed')
        return
      }
      if (path.startsWith(MUX_PATH)) {
        response.writeHead(400)
        response.end('websocket expected')
        return
      }
      if (path.startsWith(API_PREFIX) && request.method === 'POST') {
        const { body, json } = await readJsonBody(request)
        const endpoint = path.slice(API_PREFIX.length).split('?', 1)[0]
        if (endpoint === SESSION_LIST) return await mergeSessionList(request, response, body, json)
        if (endpoint === SESSION_CREATE) return await routeSessionCreate(request, response, body, json)
        if (endpoint === EVENT_RESULT) return await routeEventResult(request, response, body, json)
        if (endpoint === 'directoryPicker/list') return await forwardDirectoryList(request, response, body, json)
        if (endpoint === 'directoryPicker/createDirectory') return await forwardCreateDirectory(request, response, body, json)
        if (endpoint === 'workspace/create') return await forwardWorkspaceCreate(request, response, body, json)
        if (MACHINE_SCOPED.has(endpoint)) return await forwardMachineScoped(request, response, body)
        return await forwardApi(request, response, body, json)
      }
      return await hub.pipe({
        method: request.method,
        path,
        headers: request.headers,
        body: request,
      }, response)
    } catch (error) {
      logger.warn?.(`dsh-federation: ${String(error?.message ?? error)}`)
      if (!response.headersSent) response.writeHead(502)
      response.end('federation upstream failed')
    }
  }

  const server = createServer((request, response) => { void handler(request, response) })
  const wss = new WebSocketServer({ noServer: true })
  server.on('upgrade', (request, socket, head) => {
    if (!(request.url ?? '').startsWith(MUX_PATH)) {
      socket.destroy()
      return
    }
    wss.handleUpgrade(request, socket, head, (client) => {
      attachBrowser(client, request, {
        upstreams,
        upstreamFor,
        remember,
        events,
        logger,
        baselineTimeoutMs: config.baselineTimeoutMs,
      })
    })
  })

  return { server, upstreams, owner, remember, forget }
}

/**
 * Bridge one browser mux socket to the upstream sockets it needs.
 */
function attachBrowser(client, request, context) {
  const { upstreams, upstreamFor, events, logger, baselineTimeoutMs } = context
  /** streamId to the upstream handling a pass-through stream, or the fan-in state. */
  const streams = new Map()
  /** upstream id to its lazily opened socket. */
  const sockets = new Map()
  /** upstream id to the open WebSocket, once connected. */
  const pending = new Map()

  const send = (frame) => {
    if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify(frame))
  }

  /**
   * Learn which upstream owns each workspace and its sessions.
   * @param items - WorkspaceView entries from a baseline, replace, or upsert.
   * @param upstreamId - the upstream that served them.
   */
  const rememberWorkspaces = (items, upstreamId) => {
    for (const item of items ?? []) {
      if (typeof item?.workspaceId === 'string') context.remember(item.workspaceId, upstreamId)
      for (const sessionId of item?.sessionIds ?? []) context.remember(sessionId, upstreamId)
    }
  }

  const socketFor = async (upstream, browserHeaders = {}) => {
    const existing = sockets.get(upstream.id)
    if (existing?.readyState === WebSocket.OPEN) return existing
    const inflight = pending.get(upstream.id)
    if (inflight !== undefined) return await inflight
    const socket = upstream.openMux({ host: browserHeaders.host, origin: browserHeaders.origin, cookie: browserHeaders.cookie })
    const opened = new Promise((resolve, reject) => {
      socket.once('open', () => resolve(socket))
      socket.once('error', reject)
    })
    pending.set(upstream.id, opened)
    socket.on('message', (data) => onUpstreamMessage(upstream, socket, data))
    socket.on('close', () => {
      sockets.delete(upstream.id)
      for (const [streamId, record] of streams) {
        if (record.upstream?.id === upstream.id) streams.delete(streamId)
      }
    })
    socket.on('error', (error) => {
      // A browser that closes its mux, or an upstream that restarts under us,
      // tears the socket down; reconnection is ordinary churn, not a fault.
      const message = String(error?.message ?? error)
      if (client.readyState !== WebSocket.OPEN) return
      if (/socket hang up|ECONNRESET|ECONNREFUSED/.test(message)) return
      logger.warn?.(`dsh-federation: ${upstream.id} mux error: ${message}`)
    })
    try {
      const ready = await opened
      sockets.set(upstream.id, ready)
      return ready
    } finally {
      pending.delete(upstream.id)
    }
  }

  const openFollow = async (message) => {
    const record = { kind: 'follow', streamId: message.streamId, nodes: new Map(), buffered: [], sent: false, timer: undefined }
    streams.set(message.streamId, record)
    for (const upstream of upstreams.values()) {
      record.nodes.set(upstream.id, { items: new Map(), order: [], archived: new Set(), pinned: [], baseline: false })
    }
    const openAll = [...upstreams.values()].map(async (upstream) => {
      const socket = await socketFor(upstream, request.headers)
      socket.send(JSON.stringify(message))
    })
    await Promise.allSettled(openAll)
    record.timer = setTimeout(() => {
      if (!record.sent) emitBaseline(record)
    }, baselineTimeoutMs)
    record.timer.unref?.()
  }

  /**
   * Subscribe the forwarded-event stream on every upstream.
   *
   * Approvals and user questions travel as Agent-scoped waterfalls on this
   * stream, so a node's prompts reach the browser only when its own generation
   * is open. The browser sees one ready frame and one id space; the gateway
   * remembers which generation asked for each event so answers go back to it.
   */
  const openEvents = async (message) => {
    const record = {
      kind: 'events',
      streamId: message.streamId,
      ready: false,
      buffered: [],
      eventIds: new Set(),
      nodes: new Map(),
    }
    streams.set(message.streamId, record)
    const openAll = [...upstreams.values()].map(async (upstream) => {
      const socket = await socketFor(upstream, request.headers)
      socket.send(JSON.stringify(message))
    })
    await Promise.allSettled(openAll)
  }

  const emitBaseline = (record) => {
    if (record.sent) return
    record.sent = true
    if (record.timer !== undefined) clearTimeout(record.timer)
    const items = []
    const archived = new Set()
    const pinned = []
    for (const state of record.nodes.values()) {
      items.push(...state.order.map(id => state.items.get(id)).filter(Boolean))
      for (const id of state.archived) archived.add(id)
      for (const id of state.pinned) if (!pinned.includes(id)) pinned.push(id)
    }
    send({ type: 'item', streamId: record.streamId, value: { type: 'baseline', value: {
      items,
      archivedSessionIds: [...archived],
      pinnedSessionIds: pinned,
    } } })
    for (const frame of record.buffered.splice(0)) send(frame)
  }

  const onFollowFrame = (record, upstreamId, frame) => {
    const state = record.nodes.get(upstreamId)
    if (state === undefined) return
    switch (frame?.type) {
      case 'baseline': {
        state.items.clear()
        state.order = []
        for (const item of frame.value?.items ?? []) {
          state.items.set(item.workspaceId, item)
          state.order.push(item.workspaceId)
        }
        state.archived = new Set(frame.value?.archivedSessionIds ?? [])
        state.pinned = [...(frame.value?.pinnedSessionIds ?? [])]
        state.baseline = true
        if ([...record.nodes.values()].every(value => value.baseline)) emitBaseline(record)
        return
      }
      case 'upsert': {
        state.items.set(frame.workspace.workspaceId, frame.workspace)
        if (!state.order.includes(frame.workspace.workspaceId)) state.order.push(frame.workspace.workspaceId)
        forward(record, { type: 'upsert', workspace: frame.workspace })
        return
      }
      case 'remove': {
        state.items.delete(frame.workspaceId)
        state.order = state.order.filter(id => id !== frame.workspaceId)
        forward(record, { type: 'remove', workspaceId: frame.workspaceId })
        return
      }
      case 'archived': {
        state.archived = new Set(frame.archivedSessionIds ?? [])
        const merged = new Set()
        for (const value of record.nodes.values()) for (const id of value.archived) merged.add(id)
        forward(record, { type: 'archived', archivedSessionIds: [...merged] }, 'archived')
        return
      }
      case 'pinned': {
        state.pinned = [...(frame.pinnedSessionIds ?? [])]
        const merged = []
        for (const value of record.nodes.values()) for (const id of value.pinned) if (!merged.includes(id)) merged.push(id)
        forward(record, { type: 'pinned', pinnedSessionIds: merged }, 'pinned')
        return
      }
      case 'replace': {
        state.items.clear()
        state.order = []
        for (const item of frame.value?.items ?? []) {
          state.items.set(item.workspaceId, item)
          state.order.push(item.workspaceId)
        }
        state.archived = new Set(frame.value?.archivedSessionIds ?? [])
        state.pinned = [...(frame.value?.pinnedSessionIds ?? [])]
        if (!record.sent) return
        for (const item of frame.value?.items ?? []) forward(record, { type: 'upsert', workspace: item })
        return
      }
      default:
        return
    }
  }

  const forward = (record, frame, coalesceKey) => {
    const message = { type: 'item', streamId: record.streamId, value: frame }
    if (!record.sent) {
      if (coalesceKey === undefined) return
      record.buffered = record.buffered.filter(existing => existing.value?.type !== coalesceKey)
      record.buffered.push(message)
      return
    }
    send(message)
  }

  const onUpstreamMessage = (upstream, socket, data) => {
    let frame
    try {
      frame = JSON.parse(data.toString('utf8'))
    } catch {
      return
    }
    if (frame?.type === 'item') {
      const value = frame.value
      const baseline = value?.type === 'baseline' || value?.type === 'replace' ? value.value : undefined
      if (baseline !== undefined) rememberWorkspaces(baseline.items, upstream.id)
      if (value?.type === 'upsert') rememberWorkspaces([value.workspace], upstream.id)
    }
    const record = streams.get(frame?.streamId)
    if (record?.kind === 'events') {
      const value = frame?.value
      if (value?.type === 'ready') {
        record.nodes.set(upstream.id, value.clientId)
        if (!record.ready) {
          record.ready = true
          send({ type: 'item', streamId: record.streamId, value })
          for (const buffered of record.buffered.splice(0)) send(buffered)
        }
        return
      }
      if (value?.type === 'waterfall') {
        record.eventIds.add(value.eventId)
        events.set(value.eventId, { upstream, clientId: record.nodes.get(upstream.id) })
      }
      if (value?.type === 'cancel') {
        record.eventIds.delete(value.eventId)
        events.delete(value.eventId)
      }
      const item = { type: 'item', streamId: record.streamId, value }
      if (!record.ready) {
        record.buffered.push(item)
        return
      }
      send(item)
      return
    }
    if (record?.kind === 'follow') {
      onFollowFrame(record, upstream.id, frame.value)
      return
    }
    if (client.readyState === WebSocket.OPEN) client.send(data.toString('utf8'))
  }

  client.on('message', (data) => {
    let message
    try {
      message = JSON.parse(data.toString('utf8'))
    } catch {
      client.close(1003, 'invalid frame')
      return
    }
    if (message?.type === 'open' && message.endpoint === EVENT_STREAM) {
      void openEvents(message).catch(error => {
        logger.warn?.(`dsh-federation: $events failed: ${String(error?.message ?? error)}`)
      })
      return
    }
    if (message?.type === 'open' && message.endpoint === WORKSPACE_FOLLOW) {
      void openFollow(message).catch(error => {
        logger.warn?.(`dsh-federation: workspace/follow failed: ${String(error?.message ?? error)}`)
        send({ type: 'error', streamId: message.streamId, error: { code: 'federation/upstream', message: 'workspace/follow failed', details: {} } })
      })
      return
    }
    if (message?.type === 'open') {
      const target = upstreamFor(message.payload)
      streams.set(message.streamId, { kind: 'pass', upstream: target })
      void socketFor(target, request.headers).then(socket => socket.send(JSON.stringify(message))).catch(() => {
        send({ type: 'error', streamId: message.streamId, error: { code: 'federation/upstream', message: `${target.id} is unavailable`, details: {} } })
      })
      return
    }
    const record = streams.get(message?.streamId)
    if (record === undefined) return
    if (record.kind === 'events') {
      if (message.type === 'cancel' || message.type === 'end') {
        for (const upstream of upstreams.values()) {
          const socket = sockets.get(upstream.id)
          if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'end', streamId: message.streamId }))
        }
        for (const eventId of record.eventIds) events.delete(eventId)
        streams.delete(message.streamId)
      }
      return
    }
    if (record.kind === 'follow') {
      if (message.type === 'cancel' || message.type === 'end') {
        for (const upstream of upstreams.values()) {
          const socket = sockets.get(upstream.id)
          if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'end', streamId: message.streamId }))
        }
        streams.delete(message.streamId)
        if (record.timer !== undefined) clearTimeout(record.timer)
      }
      return
    }
    const socket = sockets.get(record.upstream.id)
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message))
  })

  client.on('close', () => {
    for (const socket of sockets.values()) socket.close()
    sockets.clear()
  })

}

/**
 * Write one buffered upstream response back to the browser.
 */
function writeResponse(response, result, keepCookies = false) {
  response.writeHead(result.status, copyHeaders(result.headers, keepCookies))
  response.end(result.body)
}

/**
 * Write one JSON envelope.
 */
function sendJson(response, envelope) {
  const body = Buffer.from(JSON.stringify(envelope))
  response.writeHead(200, { 'content-type': 'application/json', 'content-length': String(body.byteLength) })
  response.end(body)
}

/**
 * Read the Remote call arguments from a client request envelope.
 */
function requestArgs(json) {
  const payload = json?.payload
  if (payload !== null && typeof payload === 'object' && payload.args !== undefined) return payload.args
  return payload ?? {}
}

/**
 * Parse a response body as JSON.
 */
function parseJson(body) {
  try {
    return JSON.parse(body.toString('utf8'))
  } catch {
    return undefined
  }
}

/** Re-serialize one client request with replaced arguments. */
function rewriteArgs(json, args) {
  const rewritten = JSON.parse(JSON.stringify(json))
  rewritten.payload = { ...rewritten.payload, args }
  return Buffer.from(JSON.stringify(rewritten))
}

/** Answer one success envelope for a client request. */
function respondValue(response, json, value) {
  return writeJson(response, {
    type: 'server-response',
    rpcId: json?.rpcId ?? '',
    result: { ok: true, value },
  })
}

/** Write one JSON envelope with the given status. */
function writeJson(response, value, status = 200, headers = {}) {
  const body = Buffer.from(JSON.stringify(value))
  response.writeHead(status, { 'content-type': 'application/json', 'content-length': String(body.byteLength), ...headers })
  response.end(body)
}

/**
 * Read one cookie value from a Cookie header.
 */
function cookieValue(header, name) {
  if (typeof header !== 'string') return undefined
  for (const segment of header.split(';')) {
    const at = segment.indexOf('=')
    if (at === -1) continue
    if (segment.slice(0, at).trim() !== name) continue
    return decodeURIComponent(segment.slice(at + 1).trim())
  }
  return undefined
}

/** Escape text for the selector HTML. */
function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch])
}

/**
 * Collect every string in a JSON value.
 */
function collectStrings(value, out = []) {
  if (typeof value === 'string') out.push(value)
  else if (Array.isArray(value)) for (const item of value) collectStrings(item, out)
  else if (value !== null && typeof value === 'object') for (const item of Object.values(value)) collectStrings(item, out)
  return out
}

/**
 * Whether a property name looks like an identifier field rather than a value.
 */
function looksLikeId(key) {
  return /Id$/.test(key) || key === 'id'
}
