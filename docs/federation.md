# Federation gateway deployment

The gateway serves the dsh Web UI from one origin while several `dsh web`
processes own the Workspaces and Sessions behind it. This note covers the
deployment this bundle was written for and the checks that decide whether it
works.

## Topology

```
browser ──TLS──> Caddy (dsh.example.com:8443)
                    │  preserves Host/Origin, forwards upgrades
                    ▼
             federation gateway (127.0.0.1:3099)
                    │            │
                    │            └──> node A: 127.0.0.1:13082 (tunnel to another host)
                    ▼
             hub: dsh web 127.0.0.1:3080
```

The hub stays the source of the UI shell and of every endpoint the gateway does
not merge. A node only has to be reachable from the gateway on loopback: an SSH
reverse tunnel already provides that.

## Configuration

```json
{
  "listen": { "host": "127.0.0.1", "port": 3099 },
  "hub": { "baseUrl": "http://127.0.0.1:3080" },
  "nodes": [
    {
      "id": "mac",
      "label": "macOS",
      "baseUrl": "http://127.0.0.1:13082",
      "token": "<node launch token>"
    }
  ]
}
```

`hub.token` may be omitted: the gateway forwards the browser's own cookie to
the hub, which is the authority the reverse proxy already delivers. Every node
needs its token unless the tunnel injects a cookie itself.

Keep the file mode `0600` when it holds a node token, and do not commit it.

## Proxy and service

- Caddy keeps serving the public authority and points its upstream at
  `127.0.0.1:3099` instead of `127.0.0.1:3080`. It must keep preserving `Host`,
  stripping the mount prefix, and forwarding the `Upgrade` header.
- The hub keeps `--public-url` and its `--trusted-host`/`DSH_DEV_PLUGINS_TRUSTED_HOSTS`
  entries; nothing changes there.
- Nodes need no `--trusted-host`: the gateway calls them with a loopback `Host`
  and `Origin`. They must listen on loopback and, for a tunnel, be forwarded to
  a loopback port on the gateway host.
- Start the gateway as its own unit after dsh is listening:
  `node <profile>/node_modules/dsh-dev-plugins/federation/index.js` with
  `DSH_FEDERATION_CONFIG` in the environment.

## Version lock

The gateway speaks one wire contract: the dsh 0.2.x Remote envelope on
`POST /api/<namespace>/<method>` and the `open`/`item`/`end` mux frames. It
probes `session/list` on every upstream at startup and, with the default
`"protocol": "strict"`, refuses to listen when an upstream answers a different
shape. That is the only version check that does not require importing dsh; keep
`dsh-release.env` and this bundle pinned together and the probe reports drift
before Caddy can route traffic to a broken gateway.

## Verification

Run these against the gateway, not against dsh directly:

1. The UI shell loads and a page reload keeps the session: `GET /` returns the
   shell, and `POST /api/session/list` returns one merged list.
2. A node Workspace appears in the sidebar. It only does so after the merged
   `workspace/follow` baseline arrives; check the browser console for
   `workspace/follow` frames when it does not.
3. Opening a node Session renders its history and streams live events. The
   gateway routes `session/*` streams by the `sessionId` in the payload, so a
   missing stream means the id was never learned: reload the page once so
   `session/list` runs before the stream opens.
4. Creating a Session inside a node Workspace creates it on that node: the new
   Session id must not appear in the hub's own session directory.
5. Approval and question cards from a node Session render and answer normally.
   They arrive on the forwarded-event stream: the gateway opens `$events` on
   every node and rewrites the answer back to the generation that asked. A card
   that appears but does not resolve means the `$events/result` rewrite is
   wrong; a card that never appears means the node's `$events` generation did
   not open.

Record which steps were run and what the result was. Installation and a
successful `session/list` do not establish that a node Session streams.
