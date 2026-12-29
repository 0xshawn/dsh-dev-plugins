/**
 * Sticky API-key rotation for one OpenAI-compatible provider route.
 *
 * The provider keeps a single `apiKeyEnv`, so the route still authenticates
 * with that credential. A request-header waterfall replaces the Authorization
 * header with the active key from an ordered account list, which keeps the
 * wire authentication independent of the provider configuration.
 *
 * The active account is persisted and only changes when the provider reports
 * an exhausted quota. Rate limits, concurrency limits, and transient failures
 * never rotate, because every rotation loses the provider-side prompt cache.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** Default provider route this feature rotates. */
export const KEY_ROTATION_PROVIDER = 'open-design'

/** Default cooldown for an exhausted key, matching the OpenDesign 5h window. */
export const KEY_ROTATION_COOLDOWN_HOURS = 5

/** Default interval between availability probes of cooling keys. */
export const KEY_ROTATION_PROBE_MINUTES = 5

/** Credential reference the provider row itself resolves. */
export const KEY_ROTATION_PRIMARY_REF = 'OPEN_DESIGN_API_KEY'

/** Read-only status route consumed by the settings page. */
export const KEY_ROTATION_STATUS_PATH = '/dsh-dev-plugins/key-rotation/status'

/** Request-purpose prefix for one synthetic availability probe. */
const KEY_ROTATION_PROBE_PURPOSE = 'dsh-dev-plugins/key-rotation-probe'

/** How often the scheduler checks whether a probe is due. */
const KEY_ROTATION_PROBE_TICK_MS = 60 * 1000

/** Upper bound for one availability probe request. */
const KEY_ROTATION_PROBE_TIMEOUT_MS = 30 * 1000

/** Per-profile state directory under DSH_HOME. */
const KEY_ROTATION_STATE_DIR = 'dsh-dev-plugins'

/** Persisted state file name. */
const KEY_ROTATION_STATE_FILE = 'key-rotation.json'

/**
 * Text that identifies an exhausted quota. The gateway reports window
 * exhaustion with several upstream wordings, including 429 bodies that also
 * carry a generic rate-limit code.
 */
const STRONG_QUOTA_TEXT = [
  /\binsufficient[\s_-]+(?:quota|balance|credits?|funds)\b/iu,
  /\b(?:usage[\s_-]+limit|billing[\s_-]+(?:hard[\s_-]+)?limit)[\s_-]*(?:exceeded|exhausted|reached|depleted)\b/iu,
  /\b(?:out[\s_-]+of|no)[\s_-]+(?:credits?|balance|funds)\b/iu,
  /\b(?:balance|credits?)[\s_-]+(?:exhausted|depleted|empty)\b/iu,
  /\b(?:window|allowance)[\s_-]+(?:exhausted|exceeded|reached|depleted)\b/iu,
  /\b(?:5h|7d|five[\s_-]+hour|seven[\s_-]+day)[\s_-]+(?:limit|window|quota)[\s_-]*(?:exceeded|reached|exhausted)\b/iu,
  /\bworkspace[\s_-]+is[\s_-]+out[\s_-]+of[\s_-]+credits\b/iu,
  /\badd[\s_-]+credits[\s_-]+to[\s_-]+continue\b/iu,
  /\brequire(?:s|d)?[\s_-]+more[\s_-]+credits\b/iu,
  /(?:额度|余额)(?:不足|耗尽|已用尽|用完)/u,
  /预扣费额度失败/u,
  /配额(?:不足|耗尽|已用尽)/u,
]

/** Quota wording that can also describe a short-term rate cap. */
const GENERAL_QUOTA_TEXT = [
  /\b(?:quota|credit[\s_-]+limit)[\s_-]*(?:exceeded|exhausted|reached|depleted)\b/iu,
  /\bexceed(?:ed|s)?[\s_-]+(?:(?:your|the)[\s_-]+)?(?:current[\s_-]+)?quota\b/iu,
]

/** Text that proves a 429 is a short-term cap rather than an empty account. */
const TRANSIENT_TEXT = [
  /\brate[\s_-]?limit(?:ed|_exceeded)?\b/iu,
  /\btoo[\s_-]+many[\s_-]+requests\b/iu,
  /\bconcurrency[\s_-]+limit\b/iu,
  /\brpm[\s_-]+limit\b/iu,
  /\btemporarily[\s_-]+limited\b/iu,
  /\bper[\s_-]+(?:minute|second|hour)\b/iu,
  /请求(?:过于)?频繁/u,
  /并发(?:超限|上限)/u,
  /速率限制/u,
]

/**
 * Build the persisted state path for a DSH home and profile.
 * @param {string} home - DSH home directory.
 * @param {string} [profile] - profile name, keeping profiles from sharing state.
 * @returns {string} absolute state file path.
 */
export function keyRotationStatePath(home, profile = '') {
  const clean = profile.trim().replace(/[^A-Za-z0-9_-]/gu, '_')
  const prefix = clean === '' ? '' : `${clean}-`
  return join(home, KEY_ROTATION_STATE_DIR, `${prefix}${KEY_ROTATION_STATE_FILE}`)
}

/**
 * Read configured accounts, dropping malformed and duplicate entries.
 * @param {unknown} value - raw config value.
 * @returns {Array<{ ref: string, label: string }>} normalized list in order.
 */
export function normalizeAccounts(value) {
  if (!Array.isArray(value)) return []
  const seen = new Set()
  const accounts = []
  for (const entry of value) {
    if (entry === null || typeof entry !== 'object') continue
    const ref = typeof entry.ref === 'string' ? entry.ref.trim() : ''
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(ref) || seen.has(ref)) continue
    seen.add(ref)
    accounts.push({
      ref,
      label: typeof entry.label === 'string' ? entry.label.trim() : '',
    })
  }
  return accounts
}

/**
 * Whether a provider failure means the account's quota is exhausted.
 *
 * @param {unknown} failure - `LlmFailure` from `agent/request-finish`'s reason.
 * @returns {boolean} true when the key should be rotated.
 */
export function isQuotaFailure(failure) {
  if (failure === null || typeof failure !== 'object') return false
  if (failure.code === 'QUOTA' || failure.code === 'ACCOUNT_QUOTA') return true
  if (failure.status === 402) return true
  const messageText = typeof failure.message === 'string' ? failure.message : ''
  const text = `${messageText}\n${typeof failure.code === 'string' ? failure.code : ''}`
  if (STRONG_QUOTA_TEXT.some((pattern) => pattern.test(text))) return true
  // The machine code itself contains "RATE_LIMIT", so transient wording must
  // be read from the provider message alone; otherwise no RATE_LIMIT failure
  // could ever match a general quota wording.
  if (TRANSIENT_TEXT.some((pattern) => pattern.test(messageText))) return false
  if (GENERAL_QUOTA_TEXT.some((pattern) => pattern.test(text))) return true
  return false
}

/**
 * Pick the next usable account after `activeRef`, wrapping around the list.
 * @param {Array<{ ref: string }>} accounts - configured order.
 * @param {string} activeRef - account that just failed.
 * @param {Record<string, number>} cooldowns - ref to epoch-ms cooldown end.
 * @param {number} now - current epoch milliseconds.
 * @param {(ref: string) => boolean} hasKey - whether a ref resolves to a key.
 * @returns {{ ref: string, label: string } | undefined} next account.
 */
export function nextAvailableAccount(accounts, activeRef, cooldowns, now, hasKey) {
  if (accounts.length === 0) return undefined
  const found = accounts.findIndex((account) => account.ref === activeRef)
  const start = found < 0 ? -1 : found
  for (let offset = 1; offset <= accounts.length; offset += 1) {
    const account = accounts[((start + offset) % accounts.length + accounts.length) % accounts.length]
    if (account === undefined || account.ref === activeRef) continue
    if (typeof hasKey === 'function' && !hasKey(account.ref)) continue
    const until = Number(cooldowns?.[account.ref] ?? 0)
    if (Number.isFinite(until) && until > now) continue
    return account
  }
  return undefined
}

/**
 * Read persisted rotation state, tolerating a missing or corrupt file.
 * @param {string} path - state file path.
 * @returns {{ version: 1, activeRef: string, cooldowns: Record<string, number> }} state.
 */
export function readKeyRotationState(path) {
  const empty = { version: 1, activeRef: '', cooldowns: {} }
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8'))
    if (raw === null || typeof raw !== 'object') return empty
    const cooldowns = {}
    if (raw.cooldowns !== null && typeof raw.cooldowns === 'object') {
      for (const [ref, until] of Object.entries(raw.cooldowns)) {
        if (typeof until === 'number' && Number.isFinite(until) && until > 0) cooldowns[ref] = until
      }
    }
    return {
      version: 1,
      activeRef: typeof raw.activeRef === 'string' ? raw.activeRef : '',
      cooldowns,
    }
  } catch {
    return empty
  }
}

/**
 * Persist rotation state, creating a private directory first.
 * @param {string} path - state file path.
 * @param {{ activeRef: string, cooldowns: Record<string, number> }} state - state to write.
 * @returns {boolean} true when the file was written.
 */
export function writeKeyRotationState(path, state) {
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    const temporary = `${path}.${process.pid}.tmp`
    writeFileSync(
      temporary,
      `${JSON.stringify({ version: 1, activeRef: state.activeRef, cooldowns: state.cooldowns }, null, 2)}\n`,
      { mode: 0o600 },
    )
    renameSync(temporary, path)
    return true
  } catch {
    return false
  }
}

/** Read a live plugin config value, resolving volatile wrappers. */
function configValue(config, key, fallback) {
  const value = config?.[key]
  const resolved = value !== null && typeof value === 'object' && typeof value.get === 'function' ? value.get() : value
  return resolved === undefined ? fallback : resolved
}

/** Resolve one service without letting an unmounted service throw. */
function serviceOf(ctx, name) {
  try {
    return typeof ctx?.get === 'function' ? ctx.get(name) : undefined
  } catch {
    return undefined
  }
}

/** Write a JSON response with no-store caching. */
function sendJson(response, status, body) {
  if (response.destroyed === true || response.writableEnded === true) return
  response.writeHead(status, {
    'cache-control': 'no-store',
    'content-type': 'application/json; charset=utf-8',
    'x-content-type-options': 'nosniff',
  })
  response.end(JSON.stringify(body))
}

/**
 * Install header replacement, quota-driven rotation, and the status route.
 * @param {object} ctx - Host Cordis context.
 * @param {object} config - validated plugin config with live fields.
 * @param {object} [options] - test and deployment overrides.
 * @param {string} [options.home] - DSH home for the state file.
 * @param {string} [options.statePath] - explicit state file path.
 * @param {string} [options.env] - environment used when no credential service exists.
 * @param {number} [options.probeTickMs] - probe scheduler tick for tests.
 * @returns {{ reload: () => Promise<void>, probe: () => Promise<void>, status: () => Promise<object>, snapshot: () => object }} controller.
 */
export function installKeyRotation(ctx, config, options = {}) {
  const env = options.env ?? process.env
  const configuredHome = (env.DSH_HOME ?? '').trim()
  const home = options.home ?? (configuredHome !== '' ? configuredHome : join(env.HOME ?? '', '.dsh'))
  const statePath = options.statePath ?? keyRotationStatePath(home, options.profile ?? '')
  const probeTickMs = options.probeTickMs > 0 ? options.probeTickMs : KEY_ROTATION_PROBE_TICK_MS
  const state = readKeyRotationState(statePath)
  const keys = new Map()
  const probeTargets = new Map()
  const switchBudget = new WeakMap()
  const usedRefBySession = new Map()
  let ready = false
  let reloadGeneration = 0
  let lastSaved = ''
  let probeSequence = 0
  let probing = false
  let lastProbeAt = 0
  let disposed = false
  let probeCycle

  const enabled = () => configValue(config, 'keyRotationEnabled', false) === true
  const provider = () => {
    const value = configValue(config, 'keyRotationProvider', KEY_ROTATION_PROVIDER)
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : KEY_ROTATION_PROVIDER
  }
  const cooldownMs = () => {
    const value = Number(configValue(config, 'keyRotationCooldownHours', KEY_ROTATION_COOLDOWN_HOURS))
    const hours = Number.isFinite(value) && value >= 0 ? value : KEY_ROTATION_COOLDOWN_HOURS
    return hours * 60 * 60 * 1000
  }
  const probeMinutes = () => {
    const value = Number(configValue(config, 'keyRotationProbeMinutes', KEY_ROTATION_PROBE_MINUTES))
    return Number.isFinite(value) && value >= 0 ? value : KEY_ROTATION_PROBE_MINUTES
  }
  const accounts = () => normalizeAccounts(configValue(config, 'keyRotationAccounts', []))

  const persist = () => {
    const serialized = JSON.stringify({ activeRef: state.activeRef, cooldowns: state.cooldowns })
    if (serialized === lastSaved) return
    if (!writeKeyRotationState(statePath, state)) {
      ctx.logger?.warn?.('dsh-dev-plugins: could not persist key-rotation state')
      return
    }
    lastSaved = serialized
  }

  const resolveKey = async (ref) => {
    const credentials = serviceOf(ctx, 'credentials')
    if (credentials !== undefined && typeof credentials.resolve === 'function') {
      const hit = await credentials.resolve(ref)
      if (typeof hit?.value === 'string' && hit.value.trim() !== '') return hit.value.trim()
      return undefined
    }
    const value = env[ref]
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
  }

  const chooseInitial = (list, available, now) => {
    const usable = list.find((account) => available.has(account.ref) && !(Number(state.cooldowns[account.ref] ?? 0) > now))
    if (usable !== undefined) return usable.ref
    return list.find((account) => available.has(account.ref))?.ref ?? ''
  }

  const reload = async () => {
    const generation = ++reloadGeneration
    const list = accounts()
    const resolved = new Map()
    await Promise.all(
      list.map(async (account) => {
        try {
          const key = await resolveKey(account.ref)
          if (key !== undefined) resolved.set(account.ref, key)
        } catch (error) {
          // A transient store failure is not an exhausted account; keep the
          // last good key so the active account does not silently move.
          const previous = keys.get(account.ref)
          if (previous !== undefined) resolved.set(account.ref, previous)
          ctx.logger?.warn?.(`dsh-dev-plugins: could not resolve key rotation account ${account.ref}: ${String(error)}`)
        }
      }),
    )
    if (generation !== reloadGeneration) return
    keys.clear()
    for (const [ref, key] of resolved) keys.set(ref, key)
    for (const ref of Object.keys(state.cooldowns)) {
      if (!list.some((account) => account.ref === ref)) delete state.cooldowns[ref]
    }
    if (state.activeRef === '' || !list.some((account) => account.ref === state.activeRef && keys.has(account.ref))) {
      state.activeRef = chooseInitial(list, keys, Date.now())
    }
    ready = true
    persist()
  }

  /**
   * Accounts the periodic probe may reconsider. While the active key is
   * cooling, every usable account is a candidate; otherwise only earlier
   * accounts with a stored cooldown can justify switching back.
   */
  const probeCandidates = (list, now) => {
    const activeIndex = list.findIndex((account) => account.ref === state.activeRef)
    const active = activeIndex < 0 ? undefined : list[activeIndex]
    const activeCooling = active === undefined || Number(state.cooldowns[active.ref] ?? 0) > now
    if (activeCooling) return list
    return list.slice(0, activeIndex).filter((account) => Number(state.cooldowns[account.ref] ?? 0) > 0)
  }

  /** Send one minimal completion and report whether the key can serve a call. */
  const probeAccount = async (llm, providerId, modelId, modelInfo, ref, cycleSignal) => {
    if (cycleSignal?.aborted) return false
    const purpose = `${KEY_ROTATION_PROBE_PURPOSE}:${++probeSequence}`
    const abort = new AbortController()
    const onCycleAbort = () => abort.abort()
    if (cycleSignal !== undefined) cycleSignal.addEventListener('abort', onCycleAbort, { once: true })
    const timer = setTimeout(() => abort.abort(), KEY_ROTATION_PROBE_TIMEOUT_MS)
    timer.unref?.()
    probeTargets.set(purpose, ref)
    try {
      const off = modelInfo?.reasoning?.efforts?.find?.((effort) => effort?.id === 'off')
      let usable = false
      for await (const chunk of llm.stream({
        provider: providerId,
        model: modelId,
        messages: [
          {
            id: `${purpose}:message`,
            role: 'user',
            content: [{ type: 'text', text: 'Reply with OK.' }],
            source: { kind: 'user' },
          },
        ],
        maxTokens: 8,
        ...(off === undefined ? {} : { reasoningEffort: off.id }),
        purpose,
        signal: abort.signal,
      })) {
        if (chunk?.type !== 'finish') continue
        usable = chunk.reason?.kind !== 'error' && chunk.reason?.kind !== 'aborted'
        break
      }
      return usable
    } catch {
      return false
    } finally {
      clearTimeout(timer)
      cycleSignal?.removeEventListener('abort', onCycleAbort)
      probeTargets.delete(purpose)
    }
  }

  /**
   * Probe cooling accounts for quota recovery and switch back when a recovered
   * key is earlier in the configured order, or when the active key is still
   * cooling. A successful probe clears that account's cooldown.
   */
  const probeAvailable = async () => {
    if (disposed || !enabled() || probing || probeMinutes() <= 0) return
    probing = true
    const cycle = new AbortController()
    probeCycle = cycle
    try {
      if (!ready) await reload()
      if (disposed || cycle.signal.aborted) return
      const list = accounts().filter((account) => keys.has(account.ref))
      const now = Date.now()
      const candidates = probeCandidates(list, now)
      if (candidates.length === 0) return
      const llm = serviceOf(ctx, 'llm')
      if (llm === undefined || typeof llm.listModels !== 'function' || typeof llm.stream !== 'function') return
      lastProbeAt = now
      const providerId = provider()
      let models
      try {
        models = await llm.listModels(providerId)
      } catch {
        return
      }
      if (disposed || cycle.signal.aborted) return
      const model = Array.isArray(models)
        ? models.find(
            (entry) =>
              entry !== null && typeof entry === 'object' && typeof entry.id === 'string' && entry.id !== '',
          )
        : undefined
      if (model === undefined) return
      let modelInfo
      if (typeof llm.resolveModelInfo === 'function') {
        try {
          modelInfo = await llm.resolveModelInfo(providerId, model.id, cycle.signal)
        } catch {
          modelInfo = undefined
        }
      }
      if (disposed || cycle.signal.aborted) return
      for (const account of candidates) {
        if (disposed || cycle.signal.aborted) return
        const cooldownBefore = state.cooldowns[account.ref]
        const usable = await probeAccount(llm, providerId, model.id, modelInfo, account.ref, cycle.signal)
        if (disposed || cycle.signal.aborted) return
        if (!usable) continue
        if (!enabled() || provider() !== providerId) return
        const current = accounts().filter((entry) => keys.has(entry.ref))
        const recoveredIndex = current.findIndex((entry) => entry.ref === account.ref)
        if (recoveredIndex < 0 || state.cooldowns[account.ref] !== cooldownBefore) continue
        const activeBefore = state.activeRef
        const activeIndex = current.findIndex((entry) => entry.ref === activeBefore)
        const activeCooling = activeIndex < 0 || Number(state.cooldowns[activeBefore] ?? 0) > Date.now()
        delete state.cooldowns[account.ref]
        if (activeCooling || recoveredIndex < activeIndex) state.activeRef = account.ref
        persist()
        if (state.activeRef !== activeBefore) {
          ctx.logger?.info?.(
            `dsh-dev-plugins: ${account.ref} is available again; switched ${providerId} from ${activeBefore} to ${account.ref}`,
          )
        } else {
          ctx.logger?.info?.(`dsh-dev-plugins: ${account.ref} is available again`)
        }
        break
      }
    } finally {
      if (probeCycle === cycle) probeCycle = undefined
      probing = false
    }
  }

  const maybeProbe = async () => {
    if (disposed || !enabled()) return
    const minutes = probeMinutes()
    if (minutes <= 0) return
    if (Date.now() - lastProbeAt < minutes * 60 * 1000) return
    await probeAvailable()
  }

  const rotate = async (payload) => {
    const reason = payload?.reason
    if (reason?.kind !== 'error' && reason?.kind !== 'aborted') return undefined
    if (!enabled() || payload?.config?.provider !== provider()) return undefined
    if (!isQuotaFailure(reason.failure)) return undefined
    if (!ready) await reload()
    const list = accounts()
    if (list.length === 0) return undefined
    const now = Date.now()
    const budgetAgent = payload.agent !== null && typeof payload.agent === 'object' ? payload.agent : undefined
    const budget = (budgetAgent === undefined ? undefined : switchBudget.get(budgetAgent)) ?? {
      turn: -1,
      step: -1,
      count: 0,
    }
    if (budget.turn !== payload.turn || budget.step !== payload.step) {
      budget.turn = payload.turn
      budget.step = payload.step
      budget.count = 0
    }
    if (budgetAgent !== undefined) switchBudget.set(budgetAgent, budget)
    const current = state.activeRef
    if (current === '' || !list.some((account) => account.ref === current)) {
      const initial = chooseInitial(list, keys, now)
      if (initial === '') {
        ctx.logger?.warn?.('dsh-dev-plugins: no configured key resolved; leaving the quota failure terminal')
        return undefined
      }
      if (budget.count >= list.length - 1) return undefined
      budget.count += 1
      state.activeRef = initial
      persist()
      ctx.logger?.warn?.(`dsh-dev-plugins: selected ${initial} for ${provider()}`)
      return { kind: 'retry' }
    }
    const previous = state.activeRef
    const sessionId = payload.agent?.session?.id
    const remembered = typeof sessionId === 'string' ? usedRefBySession.get(sessionId) : undefined
    const failedRef = typeof remembered === 'string' ? remembered : previous
    state.cooldowns[failedRef] = now + cooldownMs()
    persist()
    if (budget.count >= list.length - 1) return undefined
    // A concurrent request may have advanced the active key while this request
    // was in flight. Retry with that key instead of cooling a key it never used.
    if (failedRef !== previous && keys.has(previous) && !(Number(state.cooldowns[previous] ?? 0) > now)) {
      budget.count += 1
      ctx.logger?.warn?.(`dsh-dev-plugins: ${failedRef} quota exhausted; retrying with active ${previous}`)
      return { kind: 'retry' }
    }
    const next = nextAvailableAccount(list, failedRef, state.cooldowns, now, (ref) => keys.has(ref))
    if (next === undefined) {
      ctx.logger?.warn?.(`dsh-dev-plugins: ${previous} quota exhausted and no other key is available`)
      return undefined
    }
    budget.count += 1
    state.activeRef = next.ref
    persist()
    ctx.logger?.warn?.(`dsh-dev-plugins: ${failedRef} quota exhausted; switched ${provider()} to ${next.ref}`)
    return { kind: 'retry' }
  }

  const onHeaders = (request, headers, next) => {
    if (!enabled() || request?.provider !== provider() || !(headers instanceof Headers)) return next()
    const probeRef = typeof request?.purpose === 'string' ? probeTargets.get(request.purpose) : undefined
    if (probeRef !== undefined && !keys.has(probeRef)) return next()
    let active = state.activeRef
    if (probeRef !== undefined) {
      active = probeRef
    } else if (active === '' || !keys.has(active)) {
      active = accounts().find((account) => keys.has(account.ref))?.ref ?? ''
      if (active !== '') state.activeRef = active
    }
    const key = active === '' ? undefined : keys.get(active)
    if (key !== undefined) {
      let installed = false
      try {
        headers.set('authorization', `Bearer ${key}`)
        installed = true
      } catch {
        /* leave the provider's own credential in place when the value is not header-safe */
      }
      if (
        installed &&
        probeRef === undefined &&
        active !== '' &&
        typeof request.sessionId === 'string' &&
        request.sessionId !== ''
      ) {
        usedRefBySession.set(request.sessionId, active)
        if (usedRefBySession.size > 1000) {
          const oldest = usedRefBySession.keys().next().value
          if (oldest !== undefined) usedRefBySession.delete(oldest)
        }
      }
    }
    return next()
  }

  const onRequestFinish = async (payload, next) => {
    try {
      const action = await rotate(payload)
      if (action?.kind === 'retry') return action
    } catch (error) {
      ctx.logger?.warn?.(`dsh-dev-plugins: key rotation failed: ${String(error)}`)
    }
    return next()
  }

  const status = async () => {
    if (!ready) await reload()
    const list = accounts()
    const now = Date.now()
    const credentials = serviceOf(ctx, 'credentials')
    const described = new Map()
    if (credentials !== undefined && typeof credentials.describe === 'function') {
      await Promise.all(
        list.map(async (account) => {
          try {
            described.set(account.ref, await credentials.describe(account.ref))
          } catch {
            /* describe is diagnostic; a missing description must not fail the route */
          }
        }),
      )
    }
    return {
      enabled: enabled(),
      provider: provider(),
      cooldownHours: cooldownMs() / (60 * 60 * 1000),
      activeRef: state.activeRef,
      accounts: list.map((account) => {
        const coolingUntil = Number(state.cooldowns[account.ref] ?? 0)
        return {
          ref: account.ref,
          label: account.label,
          configured: keys.has(account.ref),
          masked: described.get(account.ref)?.masked ?? '',
          active: account.ref === state.activeRef,
          coolingUntil: Number.isFinite(coolingUntil) && coolingUntil > now ? coolingUntil : null,
          available: keys.has(account.ref) && !(coolingUntil > now),
        }
      }),
    }
  }

  ctx.on('llm-pi-ai/request-headers', onHeaders, { prepend: true })
  ctx.on('agent/request-finish', onRequestFinish, { prepend: true })
  ctx.on('loader/volatile-update', () => {
    void reload()
  })

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => {
      const timer = setInterval(() => {
        void maybeProbe().catch((error) => {
          ctx.logger?.warn?.(`dsh-dev-plugins: key availability probe failed: ${String(error)}`)
        })
      }, probeTickMs)
      timer.unref?.()
      return () => {
        disposed = true
        clearInterval(timer)
        probeCycle?.abort()
      }
    }, 'dsh-dev-plugins: key rotation availability probe')
  }

  if (typeof ctx.inject === 'function') {
    ctx.inject(['credentials'], (credentialCtx) => {
      if (typeof credentialCtx?.on !== 'function') return
      credentialCtx.on('credentials/reference-updated', () => {
        void reload()
      })
      void reload()
    })
    ctx.inject(['webServer'], (webCtx) => {
      const register = () => {
        if (typeof webCtx?.webServer?.register !== 'function') return
        webCtx.effect?.(
          () =>
            webCtx.webServer.register({
              kind: 'exact',
              path: KEY_ROTATION_STATUS_PATH,
              auth: 'required',
              handler: (request, response) => {
                if (typeof request?.method === 'string' && request.method !== 'GET' && request.method !== 'HEAD') {
                  sendJson(response, 405, { error: 'method-not-allowed' })
                  return
                }
                void status()
                  .then((data) => sendJson(response, 200, data))
                  .catch(() => sendJson(response, 500, { error: 'key-rotation-status-failed' }))
              },
            }),
          'dsh-dev-plugins: key rotation status route',
        )
      }
      register()
    })
  }

  void reload()

  return {
    reload,
    probe: probeAvailable,
    status,
    snapshot: () => ({ activeRef: state.activeRef, cooldowns: { ...state.cooldowns } }),
  }
}
