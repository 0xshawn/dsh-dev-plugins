/**
 * One upstream dsh web process: browser-token authentication, buffered unary
 * calls, streamed pass-through, and the Remote stream mux socket.
 */

import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import WebSocket from 'ws'

/** Response headers the gateway must not copy back to the browser. */
const DROP_RESPONSE_HEADERS = new Set(['connection', 'content-length', 'keep-alive', 'transfer-encoding', 'set-cookie'])

/** Request headers the gateway rewrites or must not forward verbatim. */
// `accept-encoding` stays out: the gateway parses and merges JSON bodies, so an
// upstream must answer in plain text rather than gzip.
const DROP_REQUEST_HEADERS = new Set([
  'accept-encoding',
  'connection',
  'content-length',
  'cookie',
  'host',
  'origin',
  'upgrade',
])

/**
 * One configured upstream.
 *
 * The gateway always presents itself to the upstream as a loopback browser:
 * `Host` and `Origin` name the upstream's own authority, which the `/api`
 * browser-trust fence admits without `--trusted-host`. Authentication stays a
 * server-side launch-token exchange; the browser never sees an upstream
 * cookie.
 */
export class Upstream {
  /**
   * @param node - normalized configuration entry.
   */
  constructor(node) {
    this.transparent = node.transparent === true
    this.id = node.id
    this.label = node.label
    this.baseUrl = node.baseUrl
    this.token = node.token
    this.url = new URL(node.baseUrl)
    this.authority = this.url.host
    this.origin = this.url.origin
    this.cookie = ''
    this.secure = this.url.protocol === 'https:'
  }

  /** HTTP client for this upstream's scheme. */
  get requester() {
    return this.secure ? httpsRequest : httpRequest
  }

  /**
   * Exchange this upstream's launch token for a session cookie.
   * A node without a token is assumed to need none (for example one already
   * authenticated by a tunnel that injects its own cookie).
   * @param timeoutMs - exchange deadline.
   * @returns true when a cookie was obtained or no token was configured.
   */
  async authenticate(timeoutMs = 10000) {
    if (this.token === '') return true
    const target = new URL(this.baseUrl)
    target.searchParams.set('token', this.token)
    return await new Promise((resolve, reject) => {
      const req = this.requester({
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port,
        path: `${target.pathname}${target.search}`,
        method: 'GET',
        timeout: timeoutMs,
        headers: { host: this.authority, origin: this.origin },
      }, (res) => {
        res.resume()
        res.on('end', () => {
          const cookies = (res.headers['set-cookie'] ?? []).map(value => value.split(';', 1)[0])
          if (cookies.length > 0) this.cookie = cookies.join('; ')
          resolve(cookies.length > 0)
        })
      })
      req.on('timeout', () => req.destroy(new Error(`dsh-federation: token exchange with ${this.id} timed out`)))
      req.on('error', reject)
      req.end()
    })
  }

  /**
   * Run one buffered HTTP call against this upstream.
   * @param options - method, path (including query), body, and extra headers.
   * @returns status, headers, and the complete body.
   */
  call(options) {
    const body = options.body ?? Buffer.alloc(0)
    const headers = this.requestHeaders(options.headers)
    headers['content-length'] = String(body.byteLength)
    return new Promise((resolve, reject) => {
      const req = this.requester({
        protocol: this.url.protocol,
        hostname: this.url.hostname,
        port: this.url.port,
        path: options.path,
        method: options.method,
        timeout: options.timeoutMs ?? 30000,
        headers,
      }, (res) => {
        const chunks = []
        let size = 0
        res.on('data', (chunk) => {
          size += chunk.byteLength
          if (size > (options.maxResponseBytes ?? 256 * 1024 * 1024)) {
            req.destroy(new Error(`dsh-federation: response from ${this.id} is too large`))
            return
          }
          chunks.push(chunk)
        })
        res.on('end', () => resolve({ status: res.statusCode ?? 502, headers: res.headers, body: Buffer.concat(chunks) }))
        res.on('error', reject)
      })
      req.on('timeout', () => req.destroy(new Error(`dsh-federation: ${this.id} timed out`)))
      req.on('error', reject)
      req.end(body)
    })
  }

  /**
   * Stream one HTTP response from this upstream into the browser response.
   * @param options - method, path, incoming stream, and extra headers.
   * @param response - browser response to write into.
   * @returns resolves once the upstream response has ended.
   */
  pipe(options, response) {
    return new Promise((resolve, reject) => {
      const req = this.requester({
        protocol: this.url.protocol,
        hostname: this.url.hostname,
        port: this.url.port,
        path: options.path,
        method: options.method,
        headers: this.requestHeaders(options.headers),
      }, (res) => {
        const headers = copyHeaders(res.headers, this.transparent)
        response.writeHead(res.statusCode ?? 502, headers)
        res.pipe(response)
        res.on('end', resolve)
        res.on('error', reject)
      })
      req.on('error', reject)
      options.body.pipe(req)
    })
  }

  /**
   * Open this upstream's Remote stream mux socket.
   * @returns an open WebSocket ready for logical-stream frames.
   */
  openMux(extra = {}) {
    if (this.transparent) {
      const protocol = this.secure ? 'wss:' : 'ws:'
      const headers = {}
      for (const name of ['host', 'origin', 'cookie']) {
        if (typeof extra[name] === 'string' && extra[name] !== '') headers[name] = extra[name]
      }
      return new WebSocket(`${protocol}//${this.authority}/api/remote.mux`, { headers })
    }
    const protocol = this.secure ? 'wss:' : 'ws:'
    return new WebSocket(`${protocol}//${this.authority}/api/remote.mux`, {
      headers: { host: this.authority, origin: this.origin, cookie: this.cookie },
    })
  }

  /**
   * Compose upstream request headers: forwarding browser headers except the
   * ones the gateway owns, and always presenting a loopback authority.
   * @param extra - headers from the browser request.
   * @returns header object safe for the upstream.
   */
  requestHeaders(extra = {}) {
    const headers = {}
    for (const [name, value] of Object.entries(extra)) {
      const lower = name.toLowerCase()
      if (value === undefined) continue
      if (DROP_REQUEST_HEADERS.has(lower) && !(this.transparent && (lower === 'host' || lower === 'origin' || lower === 'cookie'))) continue
      headers[lower] = value
    }
    if (this.transparent) return headers
    headers.host = this.authority
    headers.origin = this.origin
    if (this.cookie !== '') headers.cookie = this.cookie
    return headers
  }
}

/**
 * Copy upstream response headers, dropping hop-by-hop and cookie headers.
 * @param source - Node response headers.
 * @returns a header object for the browser response.
 */
export function copyHeaders(source, keepCookies = false) {
  const headers = {}
  for (const [name, value] of Object.entries(source)) {
    const lower = name.toLowerCase()
    if (value === undefined) continue
    if (lower === 'set-cookie') {
      if (keepCookies) headers[name] = value
      continue
    }
    if (DROP_RESPONSE_HEADERS.has(lower)) continue
    headers[name] = value
  }
  return headers
}
