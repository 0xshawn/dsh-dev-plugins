/**
 * Federation gateway configuration.
 *
 * The gateway sits in front of one dsh web process (the hub) and routes calls
 * to other dsh web processes (nodes) by the ids they own. Configuration is a
 * JSON document, read from a file named by DSH_FEDERATION_CONFIG or from
 * DSH_FEDERATION_JSON when the file variable is empty.
 */

import { readFileSync } from 'node:fs'

/** Default listen address; the gateway always serves loopback in front of dsh. */
export const DEFAULT_LISTEN = { host: '127.0.0.1', port: 3099 }

/** Default workspace-follow merge deadline in milliseconds. */
export const DEFAULT_BASELINE_TIMEOUT_MS = 5000

/**
 * Read the gateway configuration from the environment.
 * @param env - environment bag, normally `process.env`.
 * @returns validated configuration.
 */
export function loadConfig(env = process.env) {
  const file = env.DSH_FEDERATION_CONFIG ?? ''
  const inline = env.DSH_FEDERATION_JSON ?? ''
  if (file === '' && inline === '') {
    throw new Error('dsh-federation: set DSH_FEDERATION_CONFIG to a JSON file or DSH_FEDERATION_JSON')
  }
  const text = file === '' ? inline : readFileSync(file, 'utf8')
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new Error(`dsh-federation: configuration is not valid JSON: ${String(error.message)}`)
  }
  return normalizeConfig(parsed)
}

/**
 * Validate a parsed configuration document.
 * @param raw - parsed JSON value.
 * @returns configuration with defaults applied and ids made unique.
 */
export function normalizeConfig(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('dsh-federation: configuration must be a JSON object')
  }
  const hub = normalizeNode(raw.hub, 'hub')
  const nodes = []
  const seen = new Set([hub.id])
  for (const [index, value] of (Array.isArray(raw.nodes) ? raw.nodes : []).entries()) {
    const node = normalizeNode(value, `node-${String(index + 1)}`)
    if (seen.has(node.id)) throw new Error(`dsh-federation: duplicate node id "${node.id}"`)
    seen.add(node.id)
    nodes.push(node)
  }
  const listen = raw.listen ?? {}
  const port = listen.port ?? DEFAULT_LISTEN.port
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('dsh-federation: listen.port must be an integer between 1 and 65535')
  }
  const protocol = raw.protocol ?? 'strict'
  if (protocol !== 'strict' && protocol !== 'warn') {
    throw new Error('dsh-federation: protocol must be "strict" or "warn"')
  }
  const baselineTimeoutMs = raw.baselineTimeoutMs ?? DEFAULT_BASELINE_TIMEOUT_MS
  if (!Number.isInteger(baselineTimeoutMs) || baselineTimeoutMs < 0) {
    throw new Error('dsh-federation: baselineTimeoutMs must be a non-negative integer')
  }
  return {
    listen: { host: listen.host ?? DEFAULT_LISTEN.host, port },
    hub,
    nodes,
    protocol,
    baselineTimeoutMs,
  }
}

/**
 * Validate one upstream entry.
 * @param value - configuration entry.
 * @param fallbackId - id used when the entry names none.
 * @returns normalized upstream.
 */
function normalizeNode(value, fallbackId) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`dsh-federation: entry "${fallbackId}" must be an object`)
  }
  if (typeof value.baseUrl !== 'string') {
    throw new Error(`dsh-federation: entry "${fallbackId}" needs a baseUrl string`)
  }
  let url
  try {
    url = new URL(value.baseUrl)
  } catch {
    throw new Error(`dsh-federation: entry "${fallbackId}" has an invalid baseUrl`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`dsh-federation: entry "${fallbackId}" must use http or https`)
  }
  const id = value.id ?? fallbackId
  if (typeof id !== 'string' || id === '') {
    throw new Error(`dsh-federation: entry "${fallbackId}" has an invalid id`)
  }
  const token = value.token ?? ''
  if (typeof token !== 'string') {
    throw new Error(`dsh-federation: entry "${id}" has an invalid token`)
  }
  return {
    id,
    label: typeof value.label === 'string' && value.label !== '' ? value.label : id,
    baseUrl: url.origin,
    token,
  }
}
