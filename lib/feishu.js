/**
 * Host-side Feishu custom-bot delivery for Session attention events.
 *
 * The browser half raises Web Notifications only while a page is open. This
 * unit watches the Host's own Agent and interaction signals instead, so a
 * configured Feishu webhook also receives:
 *
 *  - a settled top-level Session that went idle (completion or failure);
 *  - a new approval request that stays unanswered past a short grace period;
 *  - a new user question or plan review that stays unanswered past the same
 *    grace period.
 *
 * The webhook URL is the feature switch: an empty value drops every message and
 * every pending timer. The signature secret is optional; when set, each request
 * carries the Feishu `timestamp`/`sign` pair.
 *
 * @module dsh-dev-plugins/feishu
 */
import { createHmac } from 'node:crypto'

/** Wait for an idle Session to stay idle before reporting it finished. */
export const FEISHU_SETTLE_MS = 3000
/** Let an interaction settle before reporting it, so auto-answered prompts stay quiet. */
export const FEISHU_PENDING_GRACE_MS = 1500
/** How long a Host Agent error pairs with the following idle transition. */
export const FEISHU_ERROR_WINDOW_MS = 15000
/** Upper bound for one webhook request. */
export const FEISHU_TIMEOUT_MS = 10000

/**
 * Feishu custom-bot signature: base64(HMAC-SHA256(key = timestamp + "\n" + secret, data = "")).
 * @param secret - the bot's signature secret.
 * @param timestamp - decimal Unix seconds, sent with the signature.
 * @returns the base64 signature.
 */
export function feishuSignature(secret, timestamp) {
  return createHmac('sha256', `${timestamp}\n${secret}`).update('').digest('base64')
}

/**
 * Request body for one text message.
 * @param text - plain text shown in the chat.
 * @param options - optional signature secret and clock.
 * @returns the webhook JSON body.
 */
export function feishuWebhookBody(text, { secret = '', now = Date.now() } = {}) {
  const body = { msg_type: 'text', content: { text } }
  if (secret === '') return body
  const timestamp = String(Math.floor(now / 1000))
  return { ...body, timestamp, sign: feishuSignature(secret, timestamp) }
}

/** First non-empty line, bounded the way the browser notification detail is. */
function firstLine(value) {
  if (value === undefined || value === null) return ''
  return String(value).trim().split('\n')[0].slice(0, 180)
}

/**
 * Render one Agent error for the message body: the message plus a distinct
 * cause, matching the shape of dsh's own error chain without importing it.
 * @param value - thrown value or Agent error payload.
 * @param depth - remaining cause levels.
 * @returns a one-line description.
 */
function errorDetail(value, depth = 0) {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') return value
  if (depth > 2) return String(value)
  const message = typeof value?.message === 'string' && value.message !== '' ? value.message : undefined
  if (message === undefined) return String(value)
  const cause = errorDetail(value.cause, depth + 1)
  return cause === '' || cause === message ? message : `${message}: ${cause}`
}

/**
 * Compose one Feishu message. The copy mirrors the browser half's Chinese
 * dictionary because the Host has no page locale to read.
 * @param kind - `complete`, `error`, `approval`, `plan-review`, or `question`.
 * @param label - Session title, or its fallback.
 * @param detail - optional `toolName` or `message` detail.
 * @returns title and body text.
 */
export function feishuMessage(kind, label, detail = {}) {
  const toolName = typeof detail?.toolName === 'string' && detail.toolName !== '' ? detail.toolName : undefined
  switch (kind) {
    case 'error': {
      const reason = firstLine(detail?.message)
      return {
        title: `任务失败：${label}`,
        body: reason === '' ? 'Agent 因错误停止。' : reason,
      }
    }
    case 'approval':
      return {
        title: `需要批准：${label}`,
        body: toolName === undefined ? '有工具调用等待你的批准。' : `工具 ${toolName} 等待你的批准。`,
      }
    case 'plan-review':
      return { title: `需要确认计划：${label}`, body: '计划等待你的确认。' }
    case 'question':
      return { title: `需要你的输入：${label}`, body: 'Agent 正在等待你的回答。' }
    default:
      return { title: `任务完成：${label}`, body: 'Agent 现在空闲，可以查看结果。' }
  }
}

/**
 * Read one live config string. Settings-editable fields are `volatile()`, so
 * every read goes through `.get()`; plain strings keep tests and older callers
 * working.
 * @param value - config field.
 * @returns the trimmed string, or ''.
 */
function liveString(value) {
  const resolved = value !== null && typeof value === 'object' && typeof value.get === 'function' ? value.get() : value
  return typeof resolved === 'string' ? resolved.trim() : ''
}

/**
 * Resolve the two Feishu settings at call time so a settings edit applies
 * without a plugin reload.
 * @param config - plugin config.
 * @returns webhook URL and signature secret.
 */
export function feishuConfigOf(config) {
  return {
    webhook: liveString(config?.feishuWebhook),
    secret: liveString(config?.feishuSecret),
  }
}

/**
 * Whether a webhook target is a local test endpoint. A real Feishu webhook is
 * always HTTPS; plain HTTP is only tolerated for loopback tests.
 * @param hostname - URL hostname.
 * @returns true for localhost, 127.0.0.1, or [::1].
 */
function isLoopbackHostname(hostname) {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]'
}

/**
 * POST one text message to a Feishu custom bot.
 * @param options - webhook URL, optional secret, text, and test seams.
 * @returns true when Feishu accepted the message.
 */
export async function sendFeishuMessage({ webhook, secret = '', text, fetchImpl, logger, now = Date.now() }) {
  if (typeof webhook !== 'string' || webhook.trim() === '') return false
  let url
  try {
    url = new URL(webhook.trim())
  } catch {
    logger?.warn?.('dsh-dev-plugins: the Feishu webhook URL is not a valid URL')
    return false
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopbackHostname(url.hostname))) {
    logger?.warn?.('dsh-dev-plugins: the Feishu webhook URL must use https (http is accepted only for loopback)')
    return false
  }
  const fetchFn = fetchImpl ?? globalThis.fetch
  if (typeof fetchFn !== 'function') return false
  const signal =
    typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(FEISHU_TIMEOUT_MS)
      : undefined
  try {
    const response = await fetchFn(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify(feishuWebhookBody(text, { secret, now })),
      ...(signal === undefined ? {} : { signal }),
    })
    if (!response.ok) {
      logger?.warn?.(`dsh-dev-plugins: Feishu webhook answered HTTP ${response.status}`)
      return false
    }
    const payload = await response.json().catch(() => undefined)
    const code = payload?.code ?? payload?.StatusCode
    if (payload !== null && typeof payload === 'object' && typeof code === 'number') {
      if (code === 0) return true
      const message = typeof payload?.msg === 'string' ? payload.msg : 'unknown error'
      logger?.warn?.(`dsh-dev-plugins: Feishu webhook rejected the message (${code}: ${message})`)
      return false
    }
    logger?.warn?.('dsh-dev-plugins: Feishu webhook did not return a recognised success payload')
    return false
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    logger?.warn?.(`dsh-dev-plugins: Feishu webhook request failed: ${reason}`)
    return false
  }
}

/**
 * Whether one Session is a top-level conversation. Only the explicit subagent
 * marker and a non-zero delegation depth classify a child: `parentSession`
 * alone is also recorded on ordinary historical forks, which still belong to
 * the user's top-level list.
 * @param session - a dsh Session.
 * @returns true for a top-level Session.
 */
export function isTopLevelSession(session) {
  const header = session?.header
  if (header === undefined || header === null) return true
  if (header.origin === 'subagent') return false
  if (typeof header.delegationDepth === 'number' && header.delegationDepth > 0) return false
  return true
}

/**
 * Resolve the Session label: the folded title, then the workspace directory
 * name, then a generic label.
 * @param ctx - Host context; `sessionTitle` is optional.
 * @param session - a dsh Session.
 * @returns the display label.
 */
export function sessionLabelOf(ctx, session) {
  try {
    const title = ctx?.get?.('sessionTitle')?.get?.(session)?.title
    if (typeof title === 'string' && title.trim() !== '') return title.trim()
  } catch {
    /* a missing title service leaves the directory fallback */
  }
  const cwd = session?.header?.cwd
  if (typeof cwd === 'string' && cwd.trim() !== '') {
    const base = cwd.trim().replace(/[\\/]+$/u, '').split(/[\\/]/u).pop()
    if (base !== undefined && base !== '') return base
  }
  return '会话'
}

/**
 * Observe Host Agent and interaction signals and mirror them to Feishu.
 *
 * The browser half is untouched: messages fire even while no page is open.
 * The URL is read live, so an empty value disables delivery immediately.
 * @param ctx - Host Cordis context.
 * @param config - plugin config with the two Feishu fields.
 * @returns true when listeners were installed.
 */
export function installFeishuNotifier(ctx, config) {
  if (typeof ctx?.on !== 'function') return false
  const timers = new Map()
  const errors = new Map()
  let pendingSequence = 0

  const webhookConfigured = () => feishuConfigOf(config).webhook !== ''

  const deliver = (kind, session, detail) => {
    const { webhook, secret } = feishuConfigOf(config)
    if (webhook === '') return
    const message = feishuMessage(kind, sessionLabelOf(ctx, session), detail)
    const text = message.body === '' ? message.title : `${message.title}\n${message.body}`
    void sendFeishuMessage({ webhook, secret, text, logger: ctx.logger })
  }

  const clearTimer = (key) => {
    const timer = timers.get(key)
    if (timer === undefined) return
    clearTimeout(timer)
    timers.delete(key)
  }

  const schedule = (key, delay, callback) => {
    clearTimer(key)
    const timer = setTimeout(() => {
      timers.delete(key)
      callback()
    }, delay)
    timer.unref?.()
    timers.set(key, timer)
  }

  const onStatus = (payload) => {
    const agent = payload?.agent
    const status = payload?.status
    const sessionId = agent?.id
    if (sessionId === undefined) return
    const idleKey = `idle:${sessionId}`
    if (status === 'running') {
      clearTimer(idleKey)
      // A new turn supersedes the previous failure; pairing it with this turn's
      // idle transition would mislabel a recovered Session.
      errors.delete(sessionId)
      return
    }
    if (status !== 'idle') return
    const session = agent.session
    if (session === undefined || !isTopLevelSession(session)) {
      clearTimer(idleKey)
      errors.delete(sessionId)
      return
    }
    if (!webhookConfigured()) {
      clearTimer(idleKey)
      errors.delete(sessionId)
      return
    }
    schedule(idleKey, FEISHU_SETTLE_MS, () => {
      // A retry, continuation, or new pending input resumed the Session.
      if (agent.status !== 'idle' || !webhookConfigured()) return
      const failure = errors.get(sessionId)
      errors.delete(sessionId)
      if (failure !== undefined && Date.now() - failure.at <= FEISHU_ERROR_WINDOW_MS) {
        deliver('error', session, failure)
        return
      }
      deliver('complete', session)
    })
  }

  const onError = (payload) => {
    const agent = payload?.agent
    const sessionId = agent?.id
    if (sessionId === undefined || !webhookConfigured()) return
    if (agent.session === undefined || !isTopLevelSession(agent.session)) return
    errors.set(sessionId, {
      message: errorDetail(payload?.error),
      at: Date.now(),
    })
  }

  const onSessionEvent = (session, event) => {
    if (event?.type === 'approval/decided') {
      const requestId = event.data?.id
      if (requestId !== undefined && session?.id !== undefined) {
        clearTimer(`approval:${session.id}:${requestId}`)
      }
      return
    }
    if (event?.type !== 'approval/asked') return
    if (session === undefined || session === null || !isTopLevelSession(session)) return
    if (!webhookConfigured()) return
    const requestId = event.data?.id
    if (requestId === undefined) return
    const toolName = event.data?.toolName
    schedule(`approval:${session.id}:${requestId}`, FEISHU_PENDING_GRACE_MS, () => {
      if (!webhookConfigured()) return
      deliver('approval', session, { toolName })
    })
  }

  const onQuestion = (request, next) => {
    const answer = typeof next === 'function' ? next() : undefined
    try {
      const session = request?.agent?.session
      if (session !== undefined && isTopLevelSession(session) && webhookConfigured()) {
        const kind = request?.questions?.[0]?.intent?.kind === 'plan-review' ? 'plan-review' : 'question'
        let settled = false
        const markSettled = () => {
          settled = true
        }
        if (answer !== undefined && typeof answer.then === 'function') {
          answer.then(markSettled, markSettled)
        } else {
          // A synchronous answer, or a listener that vetoed without one, has
          // already settled the request.
          markSettled()
        }
        pendingSequence += 1
        schedule(`question:${session.id}:${pendingSequence}`, FEISHU_PENDING_GRACE_MS, () => {
          if (!settled && webhookConfigured()) deliver(kind, session)
        })
      }
    } catch {
      /* never break the question waterfall */
    }
    return answer
  }

  const disposers = [
    ctx.on('agent/status', onStatus),
    ctx.on('agent/error', onError),
    ctx.on('session/event', onSessionEvent),
    // The remote settings gateway also consumes this waterfall and never calls
    // `next()`, so the observer must sit outermost to see every request.
    ctx.on('user-questions/request', onQuestion, { prepend: true }),
  ]
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      for (const dispose of disposers) dispose?.()
      for (const timer of timers.values()) clearTimeout(timer)
      timers.clear()
      errors.clear()
    }, 'dsh-dev-plugins: Feishu notifications')
  }
  return true
}
