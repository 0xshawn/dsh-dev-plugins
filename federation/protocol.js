/**
 * Upstream protocol conformance.
 *
 * The gateway neither patches dsh nor shares its types: it speaks the Remote
 * envelope of the release it was written against. A probe request at startup
 * turns a silent shape drift into one explicit failure, which is the version
 * lock this directory can actually enforce.
 */

/** The dsh release line whose envelope and endpoints this gateway speaks. */
export const PROTOCOL_BASELINE = '0.2.x'

/** Envelope the probe sends; `session/list` is the cheapest read that proves shape. */
const PROBE_REQUEST = {
  type: 'client-request',
  rpcId: 'dsh-federation-conformance',
  method: 'session/list',
  payload: { args: { _request: {} } },
}

/**
 * Ask one upstream whether it answers the expected Remote envelope.
 * @param upstream - configured upstream client.
 * @returns `{ ok: true, items }` or `{ ok: false, reason }`.
 */
export async function probeProtocol(upstream) {
  // A transparent upstream answers with the browser's credentials, which the
  // gateway does not hold: probing it would only produce a 401.
  if (upstream.transparent) {
    return { ok: true, skipped: true, reason: 'forwards browser credentials' }
  }
  let result
  try {
    result = await upstream.call({
      method: 'POST',
      path: '/api/session/list',
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify(PROBE_REQUEST)),
      timeoutMs: 15000,
    })
  } catch (error) {
    return { ok: false, reason: `unreachable: ${String(error?.message ?? error)}` }
  }
  if (result.status !== 200) {
    return { ok: false, reason: `HTTP ${String(result.status)} (needs this process's launch token)` }
  }
  let envelope
  try {
    envelope = JSON.parse(result.body.toString('utf8'))
  } catch {
    return { ok: false, reason: 'response is not JSON (a compressed body or a non-dsh server)' }
  }
  if (envelope?.type !== 'server-response') return { ok: false, reason: 'missing the server-response envelope' }
  if (envelope.rpcId !== PROBE_REQUEST.rpcId) return { ok: false, reason: 'the response does not echo rpcId' }
  if (envelope.result?.ok !== true) {
    return { ok: false, reason: `session/list refused: ${String(envelope.result?.error?.code ?? 'unknown')}` }
  }
  if (!Array.isArray(envelope.result.value?.items)) {
    return { ok: false, reason: 'session/list returned no items array' }
  }
  return { ok: true, items: envelope.result.value.items.length }
}

/**
 * Probe every upstream and report the ones that drift.
 * @param upstreams - configured upstreams.
 * @returns one entry per upstream.
 */
export async function probeAll(upstreams) {
  const entries = await Promise.all([...upstreams.values()].map(async upstream => ({
    id: upstream.id,
    ...await probeProtocol(upstream),
  })))
  return entries
}
