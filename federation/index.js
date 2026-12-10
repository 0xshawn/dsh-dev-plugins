#!/usr/bin/env node
/**
 * Command-line entry for the federation gateway.
 *
 *   DSH_FEDERATION_CONFIG=/etc/dsh/federation.json node federation/index.js
 *
 * The gateway listens on loopback and is meant to sit behind the same reverse
 * proxy that already serves the hub, so browsers keep one origin.
 */

import { pathToFileURL } from 'node:url'
import { loadConfig } from './config.js'
import { createFederationServer } from './server.js'

/**
 * Load configuration, authenticate every upstream, and listen.
 * @param env - environment bag, normally `process.env`.
 * @returns the listening server.
 */
export async function main(env = process.env) {
  const config = loadConfig(env)
  const { server, upstreams } = createFederationServer(config)
  for (const upstream of upstreams.values()) {
    try {
      const authenticated = await upstream.authenticate()
      if (!authenticated) {
        console.warn(`dsh-federation: ${upstream.id} answered the token exchange without a session cookie`)
      }
    } catch (error) {
      console.warn(`dsh-federation: ${upstream.id} is unreachable at startup: ${String(error?.message ?? error)}`)
    }
  }
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(config.listen.port, config.listen.host, resolve)
  })
  const { host, port } = config.listen
  const nodes = [config.hub, ...config.nodes].map(node => `${node.id}<${node.baseUrl}>`).join(' ')
  console.log(`dsh-federation: listening on http://${host}:${String(port)} for ${nodes}`)
  return server
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}
