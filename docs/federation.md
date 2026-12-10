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

## Adding a Workspace on another machine

Directory listings carry paths rather than ids, so the gateway puts the machines
in front of the filesystem: an add-workspace dialog that opens without a path
receives the node list, and every later listing carries a `/@node/<id>` prefix.
The gateway strips the prefix before forwarding to that node, restores it in the
answer, and routes `workspace/create` by the same prefix, so a Workspace is
created on the machine the user picked and the merged sidebar picks it up on the
next follow frame.

`/federation` still sets a `dsh-fed-node` cookie, which routes absolute paths a
user types without the prefix; it is a fallback, not the normal flow.

## Version lock

The gateway speaks one wire contract: the dsh 0.2.x Remote envelope on
`POST /api/<namespace>/<method>` and the `open`/`item`/`end` mux frames. It
probes `session/list` on every upstream at startup and, with the default
`"protocol": "strict"`, refuses to listen when an upstream answers a different
shape. That is the only version check that does not require importing dsh; keep
`dsh-release.env` and this bundle pinned together and the probe reports drift
before Caddy can route traffic to a broken gateway.

## Approval check, without touching a real Session

The approved escalation path can be exercised on a throwaway node instead of a
user's Session:

1. Start a second dsh with its own `DSH_HOME` (copy `.credentials.yaml` and a
   profile patch whose `permission` row defaults to `workspace-write`), on its
   own port with its own launch token.
2. Create a throwaway workspace on it, then point a local gateway at it as a
   node and at an existing instance as the hub.
3. Open `$events` through the gateway, create a Session in that workspace, and
   prompt it to run `bash` with `sandbox_permissions: "danger-full-access"`
   for a command that writes outside the workspace.
4. The approval waterfall must arrive on the browser-visible stream; answer it
   with `{"clientId": <ready clientId>, "eventId": <waterfall eventId>,
   "outcome": {"kind": "result", "value": "allowed-once"}}` against
   `/api/$events/result`. The command then runs and its target file appears.

A run of this procedure returned `waterfallAnswered: true, fileSeen: true` with
the gateway log showing the answer forwarded to the node generation. Start the
gateway with `DSH_FEDERATION_DEBUG=1` to log ready frames, waterfall ownership,
and answer routing while checking it.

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
