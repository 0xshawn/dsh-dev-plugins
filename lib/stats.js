/**
 * dsh-dev-plugins token statistics: the host half of the sidebar statistics
 * panel.
 *
 * The Host already owns every durable fact this page needs, so the collector
 * reads through the public session services instead of touching session files:
 *
 *  - `ctx.sessionQuery.listSessions` lists every live and persisted Session
 *    (the panel wants the whole history, including subagents and archived
 *    Sessions);
 *  - `ctx.sessionQuery.readSession` returns one validated complete event log,
 *    live-preferred, without activating an Agent;
 *  - `ctx.workspaceRegistry` maps Session directories to workspace records.
 *
 * Token accounting replays the same durable facts the stock `tokenUsage`
 * projection folds: one provider usage sample per settled Turn/step, with a
 * retried step contributing its replacement attempt. Every sample is
 * attributed to the local day of the event that settled it, so a non-forked
 * Session's contribution matches its chat stats pill. A forked Session
 * contributes only its own events: the inherited prefix is already counted
 * under the parent.
 *
 * The data route is read-only and runs the same Host/Origin and launch-token
 * cookie checks as the stock `/api` fence.
 */
import { mkdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname } from 'node:path'

/** Exact pathname of the statistics JSON route. */
export const STATS_DATA_PATH = '/dsh-dev-plugins/stats/data'

/** Bounded session-log read concurrency; persistence is the expensive step. */
const SESSION_READ_CONCURRENCY = 3
/** Safety bound for a filled day series (about ten years). */
const MAX_DAYS = 3660
/** Version of the persisted per-session cache; bump when the fold changes. */
const STATS_CACHE_VERSION = 1
/** The four disjoint provider buckets the page renders. */
const BUCKET_KEYS = ['uncachedInputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']

/** The Host lacks the session services the statistics page needs. */
export class StatsUnavailableError extends Error {
  /**
   * @param message - operator-facing explanation.
   */
  constructor(message) {
    super(message)
    this.name = 'StatsUnavailableError'
  }
}

function isCount(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function zeroBuckets() {
  return {
    uncachedInputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  }
}

function addBuckets(target, source) {
  for (const key of BUCKET_KEYS) target[key] += source[key]
  return target
}

function bucketsTotal(buckets) {
  return BUCKET_KEYS.reduce((sum, key) => sum + buckets[key], 0)
}

function withTotal(buckets) {
  return { ...buckets, totalTokens: bucketsTotal(buckets) }
}

function bucketsEqual(left, right) {
  return BUCKET_KEYS.every((key) => left[key] === right[key])
}

/**
 * Convert one provider usage sample to the projection's disjoint buckets.
 * @param usage - provider `usage` record.
 * @returns buckets, or undefined when the sample is not a safe non-negative count.
 */
function bucketsFromUsage(usage) {
  if (usage === null || typeof usage !== 'object') return undefined
  const buckets = {
    uncachedInputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheReadTokens: usage.cacheReadTokens ?? 0,
    cacheWriteTokens: usage.cacheWriteTokens ?? 0,
  }
  return BUCKET_KEYS.every((key) => isCount(buckets[key])) ? buckets : undefined
}

/**
 * Last `usage` chunk embedded in one compact Assistant stream.
 * @param stream - durable compact stream records.
 * @returns the usage sample, or undefined.
 */
function streamUsage(stream) {
  if (!Array.isArray(stream)) return undefined
  for (let index = stream.length - 1; index >= 0; index -= 1) {
    const record = stream[index]
    if (record?.type === 'chunk' && record.chunk?.type === 'usage') return record.chunk.usage
  }
  return undefined
}

/**
 * Incremental fold of provider usage settlements.
 *
 * Mirrors the stock `tokenUsage` projection: a settlement for the same
 * Turn/step replaces the previous sample, while `llm/retry-started` closes the
 * replacement slot so the retried attempt adds to the total. Fork-inherited
 * events are skipped: they are the parent Session's usage and would otherwise
 * be counted twice across the corpus.
 * @param inheritedEventCount - fork-inherited leading event count.
 * @returns a fold that accepts events one at a time.
 */
function createUsageFolder(inheritedEventCount = 0) {
  const settlements = new Map()
  let last
  let generation = 0
  let lastSeq = -1
  return {
    inheritedEventCount,
    get lastSeq() {
      return lastSeq
    },
    /**
     * Apply one committed Session event.
     * @param event - raw Session event.
     */
    apply(event) {
      const seq = event?.seq
      if (Number.isSafeInteger(seq)) lastSeq = seq
      if (Number.isSafeInteger(seq) && seq < inheritedEventCount) return
      const data = event?.data
      if (event?.type === 'llm/retry-started') {
        if (last !== undefined && last.turn === data?.turn && last.step === data?.step) {
          last = undefined
          generation += 1
        }
        return
      }
      let sample
      if (event?.type === 'assistant/message') sample = data?.usage ?? streamUsage(data?.stream)
      else if (event?.type === 'assistant/attempt') sample = streamUsage(data?.stream)
      if (sample === undefined) return
      const buckets = bucketsFromUsage(sample)
      if (buckets === undefined) return
      const turn = data.turn
      const step = data.step
      const previous = last !== undefined && last.turn === turn && last.step === step ? last.buckets : undefined
      if (previous !== undefined && bucketsEqual(previous, buckets)) return
      settlements.set(`${turn}:${step}:${generation}`, {
        time: Number.isFinite(event.time) ? event.time : 0,
        buckets,
      })
      last = { turn, step, buckets }
    },
    /** @returns one `{ time, buckets }` entry per billed settlement. */
    attempts() {
      return [...settlements.values()]
    },
  }
}

/**
 * Fold one Session log into provider usage settlements.
 * @param events - complete raw Session event log.
 * @param inheritedEventCount - fork-inherited leading event count.
 * @returns one `{ time, buckets }` entry per billed settlement.
 */
export function foldSessionUsage(events, inheritedEventCount = 0) {
  const folder = createUsageFolder(inheritedEventCount)
  for (const event of events ?? []) folder.apply(event)
  return folder.attempts()
}

/**
 * Resolve an IANA time zone to a local-day key function.
 * @param timeZone - requested browser time zone.
 * @returns the effective zone and its `YYYY-MM-DD` key function.
 */
function createDayKey(timeZone) {
  let effective = timeZone
  let formatter
  try {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    })
  } catch {
    effective = 'UTC'
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'UTC',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    })
  }
  return {
    effectiveTimeZone: effective,
    dayKey(time) {
      const parts = formatter.formatToParts(new Date(time))
      const year = parts.find((part) => part.type === 'year')?.value ?? '1970'
      const month = parts.find((part) => part.type === 'month')?.value ?? '01'
      const day = parts.find((part) => part.type === 'day')?.value ?? '01'
      return `${year}-${month}-${day}`
    },
  }
}

/** The next calendar day after one `YYYY-MM-DD` key. */
function nextDayKey(key) {
  const [year, month, day] = key.split('-').map(Number)
  return new Date(Date.UTC(year, month - 1, day + 1)).toISOString().slice(0, 10)
}

function normalizeRange(from, to) {
  const lower = Number.isFinite(from) ? from : null
  const upper = Number.isFinite(to) ? to : null
  if (lower !== null && upper !== null && lower > upper) return { from: upper, to: lower }
  return { from: lower, to: upper }
}

/**
 * Aggregate session settlements into the statistics payload.
 * @param options - session entries, inclusive time range, IANA zone, and clock.
 * @returns the JSON-safe payload the browser panel renders.
 */
export function buildStats({ sessions = [], from = null, to = null, timeZone = 'UTC', now = Date.now() } = {}) {
  const range = normalizeRange(from, to)
  const { effectiveTimeZone, dayKey } = createDayKey(timeZone)
  const days = new Map()
  const workspaces = new Map()
  const totals = zeroBuckets()
  let sessionsInRange = 0

  const dayRow = (key) => {
    let row = days.get(key)
    if (row === undefined) {
      row = { date: key, ...zeroBuckets() }
      days.set(key, row)
    }
    return row
  }

  for (const session of sessions) {
    const workspace = session?.workspace ?? { id: 'unknown', title: '', path: '' }
    let counted = false
    for (const settlement of session?.attempts ?? []) {
      const time = settlement?.time
      if (!Number.isFinite(time)) continue
      if (range.from !== null && time < range.from) continue
      if (range.to !== null && time > range.to) continue
      const buckets = settlement.buckets
      if (buckets === undefined) continue
      addBuckets(totals, buckets)
      addBuckets(dayRow(dayKey(time)), buckets)
      let row = workspaces.get(workspace.id)
      if (row === undefined) {
        row = { id: workspace.id, title: workspace.title ?? '', path: workspace.path ?? '', sessions: 0, ...zeroBuckets() }
        workspaces.set(workspace.id, row)
      }
      addBuckets(row, buckets)
      counted = true
    }
    if (counted) {
      sessionsInRange += 1
      workspaces.get(workspace.id).sessions += 1
    }
  }

  const endKey = range.to !== null ? dayKey(range.to) : dayKey(now)
  let startKey = range.from !== null ? dayKey(range.from) : [...days.keys()].sort()[0]
  if (startKey === undefined) startKey = endKey
  if (startKey > endKey) startKey = endKey
  const series = []
  for (let key = startKey; key <= endKey; key = nextDayKey(key)) {
    series.push(withTotal(dayRow(key)))
    if (series.length >= MAX_DAYS) break
  }

  const workspaceRows = [...workspaces.values()]
    .map((row) => withTotal(row))
    .sort((left, right) => right.totalTokens - left.totalTokens || left.title.localeCompare(right.title))

  return {
    generatedAt: now,
    timeZone: effectiveTimeZone,
    range: { from: range.from, to: range.to },
    totals: withTotal(totals),
    days: series,
    workspaces: workspaceRows,
    sessions: sessionsInRange,
  }
}

/**
 * Bound concurrent session reads without a dependency.
 * @param items - work items.
 * @param limit - maximum concurrent workers.
 * @param worker - async per-item work.
 * @returns one result per item in input order.
 */
async function mapLimit(items, limit, worker) {
  const results = new Array(items.length)
  let next = 0
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = next
      next += 1
      if (index >= items.length) return
      results[index] = await worker(items[index], index)
    }
  })
  await Promise.all(runners)
  return results
}

function fingerprintOf(header) {
  return `${header?.createdAt ?? ''}|${header?.cwd ?? ''}|${header?.isSeeded === true ? 1 : 0}`
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Validate one persisted settlement list before it seeds the cache.
 * @param raw - parsed cache `attempts` value.
 * @returns detached attempts, or undefined when any member is malformed.
 */
function restoreAttempts(raw) {
  if (!Array.isArray(raw)) return undefined
  const attempts = []
  for (const item of raw) {
    const buckets = item?.buckets
    if (
      !Number.isFinite(item?.time) ||
      buckets === null ||
      typeof buckets !== 'object' ||
      !BUCKET_KEYS.every((key) => isCount(buckets[key]))
    ) {
      return undefined
    }
    attempts.push({
      time: item.time,
      buckets: {
        uncachedInputTokens: buckets.uncachedInputTokens,
        outputTokens: buckets.outputTokens,
        cacheReadTokens: buckets.cacheReadTokens,
        cacheWriteTokens: buckets.cacheWriteTokens,
      },
    })
  }
  return attempts
}

/**
 * Parse a persisted stats cache file.
 * @param text - file contents.
 * @returns `[sessionId, { fingerprint, eventCount?, sizeBytes?, attempts }]` pairs,
 *   or undefined for an invalid file.
 */
function parseCacheFile(text) {
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  if (
    parsed?.version !== STATS_CACHE_VERSION ||
    parsed.sessions === null ||
    typeof parsed.sessions !== 'object' ||
    Array.isArray(parsed.sessions)
  ) {
    return undefined
  }
  const entries = []
  for (const [id, saved] of Object.entries(parsed.sessions)) {
    if (typeof saved?.fingerprint !== 'string') continue
    const eventCount = saved.eventCount
    const sizeBytes = saved.sizeBytes
    if (eventCount !== undefined && !isCount(eventCount)) continue
    if (sizeBytes !== undefined && !isCount(sizeBytes)) continue
    if (eventCount === undefined && sizeBytes === undefined) continue
    const attempts = restoreAttempts(saved.attempts)
    if (attempts === undefined) continue
    entries.push([
      id,
      {
        fingerprint: saved.fingerprint,
        ...(eventCount === undefined ? {} : { eventCount }),
        ...(sizeBytes === undefined ? {} : { sizeBytes }),
        attempts,
      },
    ])
  }
  return entries
}

/**
 * Build the stable metadata signature used to validate a cached cold Session.
 * @param snapshot - persistence listing snapshot.
 * @returns the backend-provided stable metrics.
 */
function persistenceMetaOf(snapshot) {
  const meta = {}
  if (isCount(snapshot?.eventCount)) meta.eventCount = snapshot.eventCount
  if (isCount(snapshot?.sizeBytes)) meta.sizeBytes = snapshot.sizeBytes
  return meta
}

/**
 * Whether persistence metadata carries a stable metric.
 * @param meta - metadata from {@link persistenceMetaOf}.
 * @returns true when byte size or event count is known.
 */
function hasStableMetric(meta) {
  return meta !== undefined && (isCount(meta.eventCount) || isCount(meta.sizeBytes))
}

/**
 * Whether a persisted cache row still describes the snapshot metadata now
 * reported for the Session. It compares only the lifecycle fingerprint and
 * backend-provided stable metrics: the revision token is documented as
 * comparable only within one service instance.
 * @param saved - persisted cache row.
 * @param meta - current persistence metadata for the Session.
 * @param header - current Session header.
 * @returns true only when the lifecycle fingerprint and a stable metric match.
 */
function samePersistedSnapshot(saved, meta, header) {
  if (saved.fingerprint !== fingerprintOf(header)) return false
  let compared = false
  if (isCount(saved.sizeBytes) && isCount(meta.sizeBytes)) {
    if (saved.sizeBytes !== meta.sizeBytes) return false
    compared = true
  }
  if (isCount(saved.eventCount) && isCount(meta.eventCount)) {
    if (saved.eventCount !== meta.eventCount) return false
    compared = true
  }
  return compared
}

/**
 * Atomically replace the cache file, keeping owner-only permissions.
 * @param path - destination path.
 * @param content - serialized cache contents.
 */
async function writeCacheFile(path, content) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`
  try {
    await writeFile(temporary, content, { mode: 0o600 })
    await rename(temporary, path)
  } catch (error) {
    await unlink(temporary).catch(() => {})
    throw error
  }
}

/**
 * Build the collector: per-Session replay cache updated incrementally from
 * the live `session/event` feed and persisted across Host restarts.
 * @param ctx - Host context carrying the session query and workspace services.
 * @param options - optional `cachePath` for the persisted per-Session cache.
 * @returns the `collect` entry point used by the data route.
 */
export function createStatsCollector(ctx, options = {}) {
  const cachePath =
    typeof options.cachePath === 'string' && options.cachePath !== '' ? options.cachePath : undefined
  const cache = new Map()
  const dirty = new Set()
  const reading = new Set()
  const realpaths = new Map()
  let loadPromise
  let saveChain = Promise.resolve()
  let cacheDirty = false

  if (typeof ctx?.on === 'function') {
    ctx.on('session/event', (session, event) => {
      const id = session?.id
      if (id === undefined) return
      if (dirty.has(id)) return
      if (reading.has(id)) {
        dirty.add(id)
        return
      }
      const cached = cache.get(id)
      if (
        cached === undefined ||
        cached.error !== undefined ||
        cached.folder === undefined
      ) {
        dirty.add(id)
        return
      }
      const seq = event?.seq
      if (!Number.isSafeInteger(seq) || seq !== cached.folder.lastSeq + 1) {
        dirty.add(id)
        return
      }
      cached.folder.apply(event)
      cached.fromLive = true
    })
  }

  const loadCache = async () => {
    if (cachePath === undefined) return
    let text
    try {
      text = await readFile(cachePath, 'utf8')
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        console.warn('dsh-dev-plugins: token statistics cache read failed:', error)
      }
      return
    }
    const entries = parseCacheFile(text)
    if (entries === undefined) {
      console.warn('dsh-dev-plugins: ignoring invalid token statistics cache')
      return
    }
    for (const [id, saved] of entries) {
      if (cache.has(id)) continue
      cache.set(id, {
        header: undefined,
        fingerprint: saved.fingerprint,
        attempts: saved.attempts,
        folder: undefined,
        error: undefined,
        persisted: saved,
        fromLive: false,
      })
    }
  }
  const ensureCacheLoaded = () => (loadPromise ??= loadCache())

  const loadListing = async (query, signal) => {
    const persistence = ctx?.get?.('sessionPersistence')
    const sessions = ctx?.get?.('sessions')
    const metaById = new Map()
    if (typeof persistence?.list === 'function') {
      const snapshots = await persistence.list(signal === undefined ? undefined : { signal })
      signal?.throwIfAborted?.()
      for (const snapshot of snapshots) {
        if (snapshot?.header?.id !== undefined) {
          metaById.set(snapshot.header.id, persistenceMetaOf(snapshot))
        }
      }
      if (typeof sessions?.list === 'function') {
        const records = new Map()
        for (const snapshot of snapshots) {
          if (snapshot?.header?.id === undefined) continue
          records.set(snapshot.header.id, {
            header: snapshot.header,
            live: false,
            persisted: true,
          })
        }
        for (const session of sessions.list()) {
          const header = session?.header
          if (header?.id === undefined) continue
          records.set(header.id, {
            header,
            live: true,
            persisted: records.has(header.id),
          })
        }
        return { listed: [...records.values()], metaById }
      }
    }
    const listed = await query.listSessions(signal)
    signal?.throwIfAborted?.()
    return { listed, metaById }
  }

  const persistCache = () => {
    if (cachePath === undefined || !cacheDirty) return Promise.resolve()
    cacheDirty = false
    const sessions = {}
    for (const [id, entry] of cache) {
      if (entry.error === undefined && entry.persisted !== undefined) {
        sessions[id] = entry.persisted
      }
    }
    const text = JSON.stringify({ version: STATS_CACHE_VERSION, sessions })
    saveChain = saveChain
      .catch(() => {})
      .then(() => writeCacheFile(cachePath, text))
      .catch((error) => {
        cacheDirty = true
        console.warn('dsh-dev-plugins: token statistics cache write failed:', error)
      })
    return saveChain
  }

  const canonical = async (path) => {
    if (typeof path !== 'string' || path === '') return ''
    if (realpaths.has(path)) return realpaths.get(path)
    let resolved = path
    try {
      resolved = await realpath(path)
    } catch {
      /* a removed directory keeps its recorded spelling */
    }
    realpaths.set(path, resolved)
    return resolved
  }

  const workspaceFor = async (header, headers, byPath) => {
    let cwd = header.cwd
    let current = header
    const seen = new Set([header.id])
    while ((typeof cwd !== 'string' || cwd === '') && current?.parentSession !== undefined) {
      if (seen.has(current.parentSession)) break
      seen.add(current.parentSession)
      current = headers.get(current.parentSession)
      if (current === undefined) break
      cwd = current.cwd
    }
    if (typeof cwd !== 'string' || cwd === '') return undefined
    const resolved = await canonical(cwd)
    return byPath.get(resolved) ?? byPath.get(cwd) ?? {
      id: `cwd:${resolved}`,
      title: basename(resolved) || resolved,
      path: resolved,
    }
  }

  const collectOnce = async (options = {}) => {
    const { from = null, to = null, timeZone = 'UTC', refresh = false, signal, now = Date.now() } = options
    signal?.throwIfAborted?.()
    await ensureCacheLoaded()
    if (refresh) {
      if ([...cache.values()].some((entry) => entry.persisted !== undefined)) cacheDirty = true
      cache.clear()
      dirty.clear()
      realpaths.clear()
    }
    const query = ctx?.get?.('sessionQuery')
    if (
      query === undefined ||
      query === null ||
      typeof query.listSessions !== 'function' ||
      typeof query.readSession !== 'function'
    ) {
      throw new StatsUnavailableError('this dsh version does not expose the session query service')
    }
    const { listed, metaById } = await loadListing(query, signal)
    const headers = new Map(listed.map((record) => [record.header.id, record.header]))
    const visible = new Set(headers.keys())
    for (const id of [...cache.keys()]) {
      if (visible.has(id)) continue
      const entry = cache.get(id)
      if (entry?.persisted !== undefined) cacheDirty = true
      cache.delete(id)
    }
    for (const id of [...dirty]) {
      if (!visible.has(id)) dirty.delete(id)
    }

    const stale = []
    for (const record of listed) {
      const header = record.header
      const cached = cache.get(header.id)
      const meta = metaById.get(header.id)
      let read = false
      if (cached === undefined || cached.error !== undefined) {
        read = true
      } else if (dirty.has(header.id)) {
        read = true
      } else if (record.live === true) {
        read =
          cached.fromLive !== true ||
          cached.folder === undefined ||
          cached.fingerprint !== fingerprintOf(header)
      } else if (cached.fingerprint !== fingerprintOf(header) || cached.fromLive === true) {
        read = true
      } else if (cached.persisted !== undefined) {
        read = !samePersistedSnapshot(cached.persisted, meta, header)
      } else if (hasStableMetric(meta)) {
        read = true
      }
      if (read) stale.push(record)
    }
    for (const record of stale) dirty.delete(record.header.id)

    await mapLimit(stale, SESSION_READ_CONCURRENCY, async (record) => {
      signal?.throwIfAborted?.()
      const header = record.header
      const previous = cache.get(header.id)
      reading.add(header.id)
      try {
        const snapshot = await query.readSession(header.id)
        signal?.throwIfAborted?.()
        const settled = snapshot.session ?? header
        const folder = createUsageFolder(snapshot.inheritedEventCount)
        for (const event of snapshot.events ?? []) folder.apply(event)
        const meta = record.live === true ? undefined : metaById.get(header.id)
        const persisted =
          hasStableMetric(meta)
            ? {
                fingerprint: fingerprintOf(settled),
                ...(meta.eventCount === undefined ? {} : { eventCount: meta.eventCount }),
                ...(meta.sizeBytes === undefined ? {} : { sizeBytes: meta.sizeBytes }),
                attempts: folder.attempts(),
              }
            : undefined
        const entry = {
          header: settled,
          fingerprint: fingerprintOf(settled),
          attempts: undefined,
          folder,
          error: undefined,
          persisted,
          fromLive: record.live === true,
        }
        cache.set(header.id, entry)
        if (persisted !== undefined || previous?.persisted !== undefined) cacheDirty = true
      } catch (error) {
        if (signal?.aborted === true) throw error
        cache.set(header.id, {
          header,
          fingerprint: fingerprintOf(header),
          attempts: [],
          folder: undefined,
          error: messageOf(error),
          persisted: undefined,
          fromLive: false,
        })
        if (previous?.persisted !== undefined) cacheDirty = true
      } finally {
        reading.delete(header.id)
      }
    })
    signal?.throwIfAborted?.()

    const registry = ctx?.get?.('workspaceRegistry')
    let workspaceList = []
    try {
      if (typeof registry?.list === 'function') workspaceList = registry.list()
    } catch {
      workspaceList = []
    }
    const bySession = new Map()
    const byPath = new Map()
    const byWorkspace = new Map()
    const workspaceDirectory = (workspace) => {
      if (typeof workspace?.path === 'string') return workspace.path
      const environments = registry?.environments
      const id = workspace?.defaultEnvironmentId
      if (typeof environments?.mainDirectory !== 'function' || typeof id !== 'string') return ''
      try {
        return environments.mainDirectory(id) ?? ''
      } catch {
        return ''
      }
    }
    for (const workspace of workspaceList ?? []) {
      const path = workspaceDirectory(workspace)
      byWorkspace.set(workspace, path)
      if (path !== '') byPath.set(path, workspace)
      for (const id of workspace?.sessionIds ?? []) bySession.set(id, workspace)
    }

    let skippedSessions = 0
    const sessions = []
    for (const record of listed) {
      const cached = cache.get(record.header.id)
      if (cached?.error !== undefined) skippedSessions += 1
      const header = cached?.header ?? record.header
      let workspace = bySession.get(header.id)
      if (workspace === undefined) workspace = await workspaceFor(header, headers, byPath)
      sessions.push({
        header,
        attempts:
          cached === undefined
            ? []
            : cached.folder !== undefined
              ? cached.folder.attempts()
              : cached.attempts ?? [],
        workspace:
          workspace === undefined
            ? undefined
            : {
                id: workspace.id,
                title: workspace.title,
                path: byWorkspace.get(workspace) ?? '',
              },
      })
    }

    if (cachePath !== undefined) await persistCache()

    return {
      ...buildStats({ sessions, from, to, timeZone, now }),
      scannedSessions: listed.length,
      skippedSessions,
    }
  }

  let collectChain = Promise.resolve()
  const collect = (options = {}) => {
    const run = collectChain.then(() => collectOnce(options))
    collectChain = run.catch(() => {})
    return run
  }

  return { collect }
}

/**
 * Parse route query parameters; malformed numbers degrade to "unbounded" so a
 * stale URL never fails the panel.
 * @param searchParams - request URL search parameters.
 * @returns collector options.
 */
export function parseStatsQuery(searchParams) {
  const number = (value) => {
    if (value === null || value === '') return null
    const parsed = Number(value)
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null
  }
  const timeZone = (searchParams.get('tz') ?? '').trim() || 'UTC'
  return {
    from: number(searchParams.get('from')),
    to: number(searchParams.get('to')),
    timeZone,
    refresh: searchParams.get('refresh') === '1',
  }
}

function writeJson(response, status, body) {
  if (response.writableEnded === true || response.destroyed === true) return
  const text = JSON.stringify(body)
  response.writeHead(status, {
    'cache-control': 'no-store',
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'x-content-type-options': 'nosniff',
  })
  response.end(text)
}

async function handleStatsRequest(collector, request, response) {
  try {
    if (request.method !== 'GET') return writeJson(response, 405, { error: 'method-not-allowed' })
    const controller = new AbortController()
    response.on?.('close', () => {
      if (response.writableEnded !== true) controller.abort()
    })
    const params = parseStatsQuery(new URL(request.url ?? '/', 'http://dsh.invalid').searchParams)
    const data = await collector.collect({ ...params, signal: controller.signal })
    writeJson(response, 200, data)
  } catch (error) {
    if (error instanceof StatsUnavailableError) {
      writeJson(response, 503, { error: 'stats-unavailable', message: error.message })
      return
    }
    console.warn('dsh-dev-plugins: token statistics failed:', error)
    writeJson(response, 500, { error: 'stats-failed' })
  }
}

/**
 * Register the read-only statistics data route.
 * @param ctx - Host context.
 * @param collector - collector returned by {@link createStatsCollector}.
 * @param config - plugin config; a plain `statsPage: false` disables the feature.
 * @param enabled - optional live switch. When supplied the route is always
 *   registered and answers 404 while the switch is off, so volatile settings
 *   edits toggle it without reloading the plugin.
 * @returns true when the route was registered.
 */
export function installStatsRoute(ctx, collector, config, enabled) {
  const live = typeof enabled === 'function'
  const readFlag = () => {
    const value = config?.statsPage
    const resolved = value !== null && typeof value === 'object' && typeof value.get === 'function' ? value.get() : value
    return resolved !== false
  }
  const isEnabled = live ? enabled : readFlag
  if (!live && !isEnabled()) return false
  const handler = (request, response) => {
    if (!isEnabled()) {
      writeJson(response, 404, { error: 'stats-disabled' })
      return
    }
    void handleStatsRequest(collector, request, response)
  }
  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (webCtx) => {
      if (typeof webCtx?.webServer?.register !== 'function') return
      webCtx.effect(
        () =>
          webCtx.webServer.register({
            kind: 'exact',
            path: STATS_DATA_PATH,
            auth: 'required',
            handler,
          }),
        'dsh-dev-plugins: token statistics route',
      )
    })
    return true
  }
  const webServer = ctx?.get?.('webServer')
  if (webServer === undefined || webServer === null || typeof webServer.register !== 'function') return false
  const register = () => webServer.register({ kind: 'exact', path: STATS_DATA_PATH, auth: 'required', handler })
  if (typeof ctx.effect === 'function') {
    ctx.effect(register, 'dsh-dev-plugins: token statistics route')
  } else {
    register()
  }
  return true
}
