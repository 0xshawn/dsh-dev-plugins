# Changelog

## 0.19.0 — 2026-12-29

Support dsh 0.4.0-rc.1.

- Key rotation listens to the `agent/request-finish` waterfall and reads the
  provider from `config.provider` and the failure from `reason.failure`.
  Non-failure finish reasons delegate to the next listener without rotating.
- Token statistics resolve each workspace directory through
  `workspaceRegistry.environments.mainDirectory(defaultEnvironmentId)` and
  follow dsh 0.4's `sessionIds` membership: an unregistered Session keeps its
  per-directory fallback row instead of being attached by cwd, and a subagent
  inherits the first workspace on its parent chain.
- Associated Cordis service keys use the 0.4 colon form:
  `connection:authentication` on the Host and `remote:credentials` and
  `uiSession:sessionStatus` on the Client.
- `engines.dsh` is now `>=0.4.0-0 <0.5.0-0`.
- Checked the upgrade guides from dsh 0.3.0-rc.4 through 0.4.0-alpha.3
  against every Host and Client surface the plugin uses, and exercised an
  isolated Web profile on dsh 0.4.0-rc.1: token alias redirect, login form,
  five injected feature globals, Token usage page, draft dialog, Dev plugins
  settings section, notification worker route, and key-rotation status route.

## 0.18.1 — 2026-12-18

Verify compatibility with dsh 0.3.0-rc.4.

- Checked the upgrade guides from dsh 0.3.0-alpha.1 through 0.3.0-rc.4
  against every Host and Client surface used by the plugin; no breaking
  change affects it.
- Exercised an isolated Web profile running dsh 0.3.0-rc.4: token alias
  redirect, login form, token statistics and notification worker routes,
  key-rotation status route, five injected feature globals, client plugin
  activation, the Token statistics sidebar entry, and the draft dialog. The
  full deployment Web bundle set also composed and booted under rc.4.
- No runtime code change; `engines.dsh` remains `>=0.3.0-0 <0.4.0-0`.

## 0.18.0 — 2026-12-16

Probe cooling OpenDesign keys for recovered quota and switch back automatically.

- A cooling active key triggers probes of every configured key; a working
  active key only probes earlier cooling keys, so recovered primary accounts
  can take over without probing later accounts forever. Each probe sends a
  minimal completion through the rotation provider and its first model, using
  a one-shot Authorization header for the account under test.
- Probes run at most once per `keyRotationProbeMinutes` (default 5; `0`
  disables them), and the settings group exposes the interval. Each probe is a
  real model request and consumes a small amount of quota.
- A successful probe clears that key's cooldown and makes it active when it is
  earlier in the configured order or the active key is still cooling.
- Unloading the Host plugin cancels the probe scheduler and the probe in
  progress, so a stale probe cannot switch keys or clear cooldowns after the
  plugin is gone.

## 0.17.0 — 2026-12-16

Make token statistics incremental and persistent across Host restarts.

- Contiguous live `session/event` events now fold directly into the cached
  per-Session usage state, so an active Session no longer forces a full log
  reread on the next statistics request. Out-of-order events still fall back
  to a full reread.
- Cold Session folds are persisted atomically to
  `$DSH_HOME/dsh-dev-plugins/stats-cache.json`. A restart validates the stored
  rows against the session persistence service's stable metric (byte size or
  event count) plus the Session lifecycle fingerprint and only rereads
  Sessions whose log changed or that are absent from the cache. The opaque
  persistence revision is not persisted because dsh documents it as comparable
  only within one service instance. The validation also runs on every later
  request, and live Sessions always read the live log so unflushed events are
  not hidden by an old row.
- When `ctx.sessions` and `ctx.sessionPersistence` are available, the Session
  listing merges both directly; otherwise it falls back to
  `ctx.sessionQuery.listSessions`.
- The first request after installation or an upgrade still scans the complete
  history once; the page's **Refresh** action keeps forcing a full rescan.
  Without `ctx.sessionPersistence`, the cache remains process-local.

## 0.16.2 — 2026-12-14

Fix saving OpenDesign rotation keys from the settings page.

- The client half now injects `remote.credentials` before using it. Without
  that service dependency the settings page reached the save handler with
  `ctx.remote.credentials` undefined and returned before writing anything, so
  a pasted `OPEN_DESIGN_API_KEY_2` never reached the credential store.

## 0.16.1 — 2026-12-14

Combine the OpenDesign key-rotation work with the draft box.

- This release is the 0.16.0 key-rotation branch merged with 0.15.0–0.15.2
  from `main`: the plain-text draft box, its simplified dialog, autosave, and
  the removal of the old composition-end guard are all present.
- Fix key-row removal deleting the provider's baseline
  `OPEN_DESIGN_API_KEY` credential; only panel-generated `_N` refs are removed.

## 0.16.0 — 2026-12-14

Add sticky OpenDesign API-key rotation.

- Keep an ordered list of credential references and replace the
  `open-design` route's Authorization header with the active key, without
  changing the provider row.
- Rotate only on a quota-exhaustion signal (`QUOTA`/`ACCOUNT_QUOTA`, HTTP 402,
  or quota/balance wording). Rate, concurrency, and RPM limits do not rotate,
  so the provider-side prompt cache stays warm.
- The active key is sticky and persisted per profile under
  `$DSH_HOME/dsh-dev-plugins/`; exhausted keys cool for five hours by default
  and never switch back while the current key still works.
- New settings group supports N keys with add, remove, reorder, per-key
  storage in the DSH credential store, and read-only active/cooldown status.
- New config: `keyRotationEnabled` (off by default), `keyRotationProvider`,
  `keyRotationCooldownHours`, and `keyRotationAccounts`.

## 0.15.2 — 2026-12-14

Autosave the draft while typing.

- Every edit is persisted to `localStorage` 300 ms after the last input, and a
  `pagehide` handler flushes a pending write before reload or navigation.
  **Save draft** remains as an immediate manual flush, and closing or inserting
  flushes any pending write first. A process crash inside the 300 ms debounce
  can still lose the last edit.
- The status line shows `Saving…` / `正在保存…` during the debounce and the save
  time after the write.

## 0.15.1 — 2026-12-14

Streamline the draft dialog.

- Remove the dialog title and subtitle. The textarea starts at the top of the
  panel and uses a one-word `Draft` / `草稿` placeholder.
- Deleting a draft now closes the dialog after clearing the stored copy. A
  failed deletion keeps the dialog open with its error.

## 0.15.0 — 2026-12-14

Add a plain-text draft box; drop the composition-end guard.

- The composer's IME path still loses Android WeType transcripts, and no
  client-side rewrite fixed it reliably: the input method can commit a
  complete but garbled string, not only a truncated one. The `compositionend`
  trailing-newline rewrite from 0.13.1 is removed, because it never covered
  that case and changed event data that the browser had already applied.
- New **Draft** trigger in the composer tools row opens a full-screen plain
  `<textarea>` that does not touch the chat composer or its Lexical/IME
  handling. On phones it fills the viewport; on desktop it is a centered
  dialog.
- **Save draft** stores the text in `localStorage` under one key per origin,
  with the save time shown in the status line. **Insert into composer**
  replaces the composer contents through the composer's own Lexical editor
  state (one paragraph per line), closes the dialog, and leaves the stock Send
  button to the user.
  **Delete draft** clears both the box and the stored copy.
- Closing with unsaved changes saves them first; `Escape` closes. The
  insertion asks for confirmation when the composer already has text.
- New `draftBox` switch, injected as `__DSH_DEV_PLUGINS_DRAFT__`, plus a
  settings row. Default on.

## 0.14.0 — 2026-12-14

Clicking a notification returns to the open tab again.

- Chrome can drop the page as a page notification's click target. The click
  then opens the page URL in a new tab and `Notification.onclick` never runs, so
  the notified Session did not open in the tab the user already had.
- The client now registers a notification service worker served by the Host at
  `/dsh-dev-plugins/sw.js` with the deployment root as its scope, and shows
  notifications through `registration.showNotification`. The worker has no
  fetch handler.
  Its `notificationclick` handler focuses an existing dsh tab, preferring one
  that reports the notified Session, and posts the Session id back so the page
  opens it.
- Each page reports its main Session to the worker, so a click lands in the tab
  that already shows that Session rather than an arbitrary one.
- Fallbacks: an unavailable worker (insecure context, blocked registration)
  keeps page notifications with the browser's own activation; a rejected
  `showNotification` falls back to a page notification; with no open tab the
  click opens the deployment root.
- The worker route is anonymous because it serves a static script, and service
  worker registration is same-origin only. `notifications: false` stops serving
  it.

## 0.13.1 — 2026-12-13

Keep IME auto-formatting from submitting half a draft.

- A voice input method that auto-formats its transcript (WeType, for example)
  can end a composition commit with a newline. The bundled Lexical then
  dispatches `ENTER_COMMAND` with a null event, and the stock dsh keymap treats
  it as a real Enter and submits the draft without any send chord.
- The client half now removes the trailing newline run from `compositionend`
  data inside the composer before Lexical sees it. dsh already trims trailing
  whitespace at the message edges, so a commit at the end of a draft sends the
  same text.
- The plain Enter rewrite, the Cmd/Ctrl+Enter send chord, the suggestion-menu
  skip, and the IME composition guard are unchanged.

## 0.13.0 — 2026-12-12

Remove the loopback page view.

- The bundle no longer injects `globalThis.__DSH_TRANSPORT__ = { ownsHost: true }`
  into the served index and the `loopback` config switch is gone. On dsh 0.3 the
  only stock consumer of that flag was the General settings **Open configuration
  file** action; every settings page and mutation runs over the owner-authenticated
  Remote API and keeps working through a trusted public authority.
- A non-loopback page now keeps the stock per-authority view. The server-side
  `settings/openSettingsDocument` method remains owner-only, but the UI entry is
  gone; use the profile patch on the host to edit the settings document.
- Existing profile patches that still set `loopback` are tolerated and ignored.
  The **Dev plugins** settings form loses that switch.
- No change to the token alias, login form, trusted-host fence, notifications,
  Token usage, Feishu mirror, composer rewrite, TPS pill, or browser control.

## 0.12.0 — 2026-12-12

Support dsh 0.3 (`0.3.0-alpha.1`) and keep the deployment's fixed login URL.

- Declared range is now `engines.dsh >=0.3.0-0 <0.4.0-0`. dsh 0.3 removed
  `connection.browserAuth`, `connection.authorizeIndex`, and the writable launch
  token, so 0.2.x rows no longer activate against it. 0.11.1 remains the last
  release for dsh 0.2.x.
- The fixed `DSH_WEB_TOKEN`/`launchToken` is a stable alias instead of a pinned
  token: the plugin captures the process token from `webserver/entry-url` and a
  prepended `webserver/request` listener answers `GET /?token=<alias>` with a
  `303` to `./?token=<process token>`. The stock exchange then mints the cookie.
  Configured aliases no longer throw at boot on a dsh that hides the token.
- The login form moved from the removed `authorizeIndex` wrapper to the same
  request middleware and admits through `connection.admit`, so a trusted but
  unauthenticated bare index request gets the HTML `401` form as before.
- The token-statistics route registers with `auth: 'required'` instead of
  re-checking `browserAuth.isAuthenticated`; the route answered `401` to every
  request on dsh 0.3.
- The notification subscription resolves the nested `uiSession.sessionStatus`
  service that dsh 0.3 split out of `uiSession` inside `ctx.inject`, so a host
  without it loses notifications only, not the rest of the client bundle.
- Verified on an isolated Web profile against dsh `0.3.0-alpha.1`: fixed-token
  redirect, login form, cookie exchange, page load, loopback/stats/composer/TPS
  globals, the statistics panel, and the settings section. `npm test` covers the
  middleware, token capture, and route policy.

## 0.11.1 — 2026-12-10

Notification clicks land on the first click under macOS Chrome.

- Notifications drop `requireInteraction`, so Chrome no longer pins them.
  Chrome maps the option to `never_timeout`, and macOS routes such a
  notification to an out-of-process alert helper; the click then involves two
  processes and can leave the window frontmost but not key, swallowing the next
  page click. Ordinary notifications come from the browser process, so the
  notified Session opens on the first click. The tradeoff: a pending-input
  notification leaves the screen after a few seconds, but macOS keeps it in
  Notification Center, where it stays clickable. How a notification looks still
  follows the per-app style in System Settings → Notifications.
- The click handler no longer calls `window.focus()`; Chrome already activates
  the notified tab, and the extra call was a second activation on the same
  window.
- Tests assert both notification paths build an unpinned notification and that
  a click opens the Session without refocusing the window.

## 0.11.0 — 2026-12-01

Mirror Session attention to a Feishu custom bot from the Host.

- New host module `lib/feishu.js`: an idle top-level Session sends
  `任务完成` / `任务失败` after the same three-second settle the browser half
  uses; approval, question, and plan-review prompts send after a 1.5-second
  grace unless they settle first. Subagent and parent-linked Sessions are
  skipped, and the 15-second Agent-error window matches the browser pairing.
- Delivery is Host-side, so it does not need an open dsh page. The webhook URL
  is the switch: empty disables the mirror and its timers. The optional
  signature secret signs each request with
  `base64(HMAC-SHA256(timestamp + "\n" + secret, ""))` and is sent as the
  Feishu `timestamp`/`sign` pair.
- Settings → **Dev plugins** gains `feishuWebhook` and `feishuSecret` text
  fields; both are volatile config, so a save applies to the next message
  without a reload or restart. Both stay plain text in the profile patch;
  the README documents the credential exposure.
- Tests cover the signature vector, request payload, Host event mapping,
  settle/grace timers, subagent filtering, live enable/disable, and disposal.

## 0.10.1 — 2026-11-21

Keep the turn/step counts in front of the trailing TPS.

- 0.10.0 dropped `X 轮 Y 步` from the composer pill; it is back. The pill now
  reads `2 轮 325 步 · 189 tok/s` — counts, one separator, the trailing
  five-minute TPS, no window prefix. An empty window still falls back to the
  counts alone so the dialog stays reachable.
- The plugin-owned dialog is unchanged: whole-session rows plus
  `近 5 分钟 TPS`.

## 0.10.0 — 2026-11-21

Under the composer, only one TPS shows, and it is the recent one.

- The shipped composer `activity` statistics cell is replaced through the
  documented same-id/order registration at a lower priority: the pill shows one
  reading, the trailing five-minute output speed, instead of the whole-session
  average; the turn/step counts move into the dialog. An empty window falls
  back to the counts so the dialog stays reachable.
- The plugin now owns the **会话统计** dialog instead of appending a row to the
  stock DOM: the whole-session rows (LLM time, tool time, TTFT, whole-session
  TPS) remain, plus the `近 5 分钟 TPS` row. The body/list
  `MutationObserver` row injection is gone.
- `recentTps: false` restores the shipped pill untouched.
- Both READMEs and the compatibility notes describe the replaced cell and the
  remaining seams.

## 0.9.1 — 2026-11-21

Fix the recent-output-speed reading for paged Sessions.

- The reading now folds a host-side `devPluginsRecentTps` session projection
  that keeps each settled step's first-token time and provider output tokens.
  The paged Chat window cannot supply those: durable replay reports
  `timing.firstTokenTime: null` once a step's chunk events leave the loaded
  event window, so the 0.9.0 reading stayed hidden in long Sessions.
- The projection keeps six minutes of samples as compact
  `[firstToken, completedTime, outputTokens]` triples (capped at 256, state
  version 2), pruned against the event clock and re-clipped on read relative to
  the newest sample, so the wire payload stays bounded. A retried step keeps the
  first token from its earliest attempt, and a forked Session skips its
  parent's inherited prefix. The client still falls back to the Chat nodes when
  the Host half predates it.
- Tests cover compact-stream first-token extraction, retry attempts, the fork
  prefix, retention and the sample cap, the wire view's pruning and identity,
  and the sample fold.

## 0.9.0 — 2026-11-21

Recent output speed, under the composer and inside session statistics.

- A new `conversation.composer.dock` pill shows the output speed of the last
  five minutes (clock icon, `近 5 分钟 52 tok/s`) next to the stock session
  statistics.
- The stock **会话统计** dialog gains one row with the same reading, appended to
  its `dl[data-session-stats-details]` list and borrowing that list's styles, so
  closing the dialog leaves the value visible under the input box. A body-level
  MutationObserver plus a five-second tick re-appends and updates the row.
- The reading clips each settled step's decode span to the trailing five-minute
  window, prorates its provider output tokens by the overlap, and divides the
  summed tokens by the summed time. Steps without provider usage are skipped,
  and a window with no step shows no pill.
- New `recentTps` switch, injected as `__DSH_DEV_PLUGINS_RECENT_TPS__`, with a
  Settings → **Dev plugins** row; defaults to on. Both READMEs document the
  feature, and the compatibility notes record the dialog-marker dependency.

## 0.8.3 — 2026-11-07

Compatibility with the deployed dsh 0.2.2-rc.1 release.

- Browser notifications also suppress rows whose client session-list entry
  carries `parentId`. The client list projects the raw `parentSessionId` field
  onto rows as `parentId`, but the filter only checked the raw name, so a child
  row could notify as a finished top-level Session. Both shapes are accepted.
- Compatibility docs record dsh `0.2.2-rc.1` as tested for both halves on the
  three deployed endpoints (login and settings flows on the workstation origin
  and its proxy). The declared `engines.dsh` range is unchanged; dsh 0.2.2
  evaluates it with prereleases participating, so `0.2.2-rc.1` passes the
  compatibility gate without a version exemption (install and boot share that
  evaluator).
- The bundle patch comment now records that 0.2.1 and later publish only
  `webStartup`, and that the trusted-host expression relies on `ctx.get`
  returning `undefined` for the absent `webRuntime` service.

## 0.8.2 — 2026-11-03

Live login-page switch survives a Host plugin reload.

- The launch-token form wrapper now reads a shared per-process switch instead of
  the plugin instance's captured config. Reloads of this release reuse one
  tagged wrapper and refcount its disposal, so turning **Token sign-in page**
  off takes effect without stacking another wrapper. An untouched wrapper left
  in process memory by 0.8.1 or earlier is not recognised, so upgrading across
  that boundary still clears it with the required `dsh web` restart.
- The `loader/volatile-update` handler refreshes that switch together with the
  derived browser-control state, and the TLS flag for the auth cookie check is
  refreshed when the `webServer` service resolves.

## 0.8.1 — 2026-11-02

Notification click opens the notified Session.

- Clicking a browser notification now calls `ctx.uiWorkspace.openSession(id)`
  after focusing the window, so the click lands on the Session that finished or
  needs input instead of leaving the tab on the previously viewed Session.
- The navigation capability is resolved lazily through `uiWorkspace`; when a dsh
  version does not expose it, the click still focuses the window and closes the
  notification.

## 0.8.0 — 2026-11-02

Feature switches: a Settings page for the whole bundle.

- New **Settings → Dev plugins** section with one switch per feature, all on by
  default: loopback page view, token sign-in page, browser notifications, token
  usage page, composer Enter rewrite, and browser control.
- Switches read and write the plugin config through the Host configuration form
  (`ctx.configForms`), so they persist in the profile patch like a hand-written
  override. The editable fields are `volatile()`, so the running plugin reads
  host-side changes live instead of remounting; the page shows a reload banner
  when a switch changes the browser half.
- New `composerNewline` config switch, injected as
  `__DSH_DEV_PLUGINS_COMPOSER__`; the client half installs the Enter rewrite only
  when it is on.
- New `browserControl` config switch. The browser-control bridge is a boot-time
  MCP child process, so the Host writes the derived
  `$DSH_HOME/dsh-dev-plugins/features.json`, the bridge reads it at startup, and
  the switch takes effect after `dsh web` restarts.
- `DSH_BROWSER_BRIDGE=0` still disables the bridge directly; the settings switch
  writes the same intent through plugin config.

## 0.7.2 — 2026-11-02

Built-in bridge token: the Chrome extension needs no pairing step.

- The bridge and extension now share a fixed built-in token
  (`dsh-dev-plugins-browser-bridge-v1`), so loading the extension is enough:
  it connects to the bridge automatically once `dsh web` restarts, with no
  token file to read or paste.
- `DSH_BROWSER_BRIDGE_TOKEN` still overrides the token on the bridge side; the
  popup gained an optional **Token override** field for matching private
  deployments. The token file in `$DSH_HOME/browser-bridge` is no longer
  created or read, and the randomly generated 64-hex token stored by
  0.7.0/0.7.1 is cleared once on the next extension start. A custom hex-shaped
  override has to be re-entered once after the upgrade.
- The listener stays loopback-only and still validates
  `Origin: chrome-extension://<id>`; `DSH_BROWSER_BRIDGE_EXTENSION_ID` can pin
  the accepted extension id.
- No change to the tools or their behaviour.

## 0.7.1 — 2026-11-02

Token statistics contrast fix.

- The time-range preset control now uses theme-defined color aliases
  (`--dsw-alias-bg-layer-2` and `--dsw-alias-interactive-bg-active`) instead of
  the undefined `--dsw-alias-fill-l1`/`--dsw-alias-fill-l2`, whose near-black
  fallbacks made the labels unreadable in the light theme.

## 0.7.0 — 2026-11-02

Browser control: a Chrome extension plus a local MCP bridge that exposes the
model's own Chrome as dsh tools.

- New `bridge/` Node process, spawned by the bundle's `mcp-browser`
  `@deepseek-ai/dsh-mcp-client` row on stdio, with a WebSocket relay on
  `127.0.0.1:8790` for the extension.
- Sixteen tools (`mcp__browser__*`): `tabs`, `navigate`, `observe`,
  `screenshot`, `wait`, `click`, `type`, `key`, `scroll`, `dialog`,
  `evaluate`, `network`, `upload`, `download`, `cookies`, `storage`.
- New hand-written MV3 extension in `extension/` (no build step; Load unpacked)
  that owns `chrome.debugger` and relays CDP commands and events. Control is
  fully automatic: the bridge attaches and switches tabs on demand.
- Pairing uses a local token file plus `Origin: chrome-extension://<id>`
  validation; every tool call is audited; uploads are limited to configured
  local roots, bridge-side URL downloads to a configured directory
  (page-triggered downloads keep Chrome's own folder), screenshots returned as
  image blocks only, and network bodies kept in memory with a 2 MB cap.
- `DSH_BROWSER_BRIDGE=0` disables the bridge and its tools;
  `DSH_BROWSER_BRIDGE_DISABLE` disables individual tools. Full knob list and
  the wire contract are in `docs/browser-control-protocol.md`.
- No change to the existing notifications, statistics, login-form, or composer
  behaviour.


## 0.6.0 — 2026-11-01

Composer Enter inserts a line break.

- A plain Enter in the dsh chat composer now inserts a line break instead of
  submitting the draft, matching Shift+Enter. Send with Cmd/Ctrl+Enter or the
  Send button.
- The rewrite runs as a capture-phase keydown listener on the page document,
  filtered to the composer's Lexical editor, and replays the Shift+Enter chord
  the stock composer already handles, so the rewritten key never submits.
- The rewrite is unconditional: there is no plugin-config switch, and
  `notifications: false` leaves it active.
- Stock behaviour is preserved for modifier chords, IME composition, inputs
  outside the composer, and an open slash-command, mention, or file menu.

## 0.5.0 — 2026-11-01

Renamed the bundle from `dsh-remote-access` to `dsh-dev-plugins`.

- The npm package, profile row id, client module id, feature-flag globals
  (`__DSH_DEV_PLUGINS_NOTIFY__`, `__DSH_DEV_PLUGINS_STATS__`), stats route
  (`/dsh-dev-plugins/stats/data`), browser storage keys, and notification tags
  (`dsh-dev-plugins:*`) are renamed.
- `DSH_REMOTE_ACCESS_TRUSTED_HOSTS` is renamed to
  `DSH_DEV_PLUGINS_TRUSTED_HOSTS`. Update the service environment and the
  profile row (`dsh plugin --profile web remove dsh-remote-access`, then add
  this package).
- No behaviour change. Browser storage keys are renamed, so open tabs rebuild
  their cross-tab state after the reload that the bundle revision triggers. A
  notification still on screen under the old tag is left in place by the
  browser; new notifications use the new tag.
- Entries below keep the identifiers that shipped with them: a deployment
  pinned before 0.5.0 still uses `dsh-remote-access`,
  `DSH_REMOTE_ACCESS_TRUSTED_HOSTS`, `__DSH_REMOTE_ACCESS_*`, and
  `/dsh-remote-access/stats/data`. Their current spellings are used above.

## 0.4.0 — 2026-11-01

Workspace token statistics page.

- New sidebar **Token usage** page (`statsPage`, default on): a full main panel
  plus a `sidebar.panellist` entry. It aggregates provider-billed tokens across
  every live and persisted Session on the Host, including subagents, and groups
  them by workspace and local day.
- Time presets are today, last 7 days, last 30 days, all time, and a custom
  range; the day boundary uses the browser's IANA time zone. The page renders
  summary cards (total, uncached input, output, cache read, cache write), a
  daily bar chart, and a workspace table with session counts.
- The Host replays each Session log through the same provider usage samples the
  stock `tokenUsage` projection folds (replacement and retry aware) and skips
  fork-inherited prefixes. A per-Session fold cache is invalidated by
  `session/event`; the page's Refresh button forces a full rescan.
- New read-only route `GET /dsh-dev-plugins/stats/data` on `ctx.webServer`,
  guarded by the same trusted-authority and launch-token cookie checks as
  `/api`. It returns token totals, workspace paths, and day keys only.
- The first request scans the complete history and may take a few seconds;
  later requests are incremental. Sessions without a workspace registration
  fall back to a per-directory row.

## 0.3.8 — 2026-10-31

Multi-tab coordination and stale-page reload.

- A focused tab publishes its main Session in local storage; other tabs suppress
  notifications for that Session, and a per-event claim prevents hidden tabs from
  duplicating the same notification.
- Poll the served boot manifest every 15 seconds and reload the page when the
  `dsh-dev-plugins` bundle revision changes, so an open page stops running old
  notification code after a hot update. The first release with this check still
  needs one manual refresh to install it.
- Keep the per-session notification rules: background Sessions notify even when
  the page is focused; the main Session notifies only while hidden/unfocused.

## 0.3.7 — 2026-10-31

Background-session notifications while the page is focused.

- A ts-dev task completed in a background Session while the page was focused;
  the 0.3.6 page-level gate suppressed it. Completion/failure notices for
  non-main Sessions now fire even when the page is focused; the Session open in
  the page still waits for hidden/unfocused. Pending interactions are not gated.
- Subagent/unlisted filtering, the 3s settle delay, and failure details remain.

## 0.3.6 — 2026-10-31

Restore background completion notifications.

- Remove the unconditional main-view suppression from 0.3.4: it also
  suppressed a main Session's completion while the page was hidden, causing a
  real finished task to notify nothing. The existing visibility/focus gate
  still keeps active-page completions silent; pending interactions still notify.
- Subagent/unlisted filtering, the 3s settle delay, and failure details remain.

## 0.3.5 — 2026-10-30

Hardened subagent filter.

- Diagnosed a remaining subagent notification: a team subagent's client list row
  can omit `parentSessionId`, and the Session can be unlisted, so the previous
  label fallback emitted a notification named "Session".
- Check `ctx.sessions.subagentAddress` independently from the row lookup, skip
  `origin: subagent` and `depth > 0` rows, and skip unknown/unlisted Sessions
  instead of guessing a label.
- Includes the 0.3.4 main-view suppression.

## 0.3.4 — 2026-10-30

Main-session notification filter.

- Skip completion and failure notifications for the Session currently open in
  the page (its list row has `retainedBy.mainView`), because the user can already
  see that state. Pending approval/question notifications still fire.
- This removes the invalid completion notice after a user aborts the turn in the
  Session they are viewing.

## 0.3.3 — 2026-10-30

Settled-notification delay.

- Hold completion and failure notifications for three seconds after a session
  goes idle. Cancel the pending notification when a retry, queued continuation,
  or new pending interaction resumes the session, so transient failures that
  immediately retry do not produce an invalid notification.
- Pending-interaction notifications stay immediate; they are never delayed.
- Includes the 0.3.2 subagent filter (`ctx.sessions.subagentAddress`) so
  subagent completions and failures never notify.

## 0.3.2 — 2026-10-30

Subagent notification filter.

- Detect subagents with `ctx.sessions.subagentAddress()` before consulting the
  session-list row, so a subagent absent from the main list no longer raises a
  notification for its completion or failure. The row-parent check remains as a
  fallback for older service layouts.
- Subagent and removed sessions are documented as skipped; no other notification
  behavior changes.

## 0.3.1 — 2026-10-29

Failure notifications.

- Listen to the forwarded `api-session/error` event and pair it with the
  following running-to-idle transition, so a failed model call or aborted turn
  raises `Task failed: <title>` with the first line of the error instead of a
  generic completion notification.
- Stale errors (older than 15 seconds) fall back to the completion copy.
- Document the covered interactions: approval, user questions, and plan review
  are registered pending domains; any future `uiSession` pending domain gets the
  generic `Input needed` notification.

## 0.3.0 — 2026-10-28

Browser notifications.

- Add a `dsh.client` browser half (hand-written bundle, no build step) that
  raises Web Notifications when a top-level Session stops running, or when a
  session starts waiting for approval, plan review, or an answer.
- Notifications fire only while the page is hidden or unfocused and after the
  browser grants permission; the page asks once on the first click or keypress.
  Subagent and removed sessions are skipped, and clicking a notification
  focuses the dsh window.
- Add the `notifications` host config (default on) and inject
  `__DSH_DEV_PLUGINS_NOTIFY__` for the client half.
- Limitations documented: page-based Web Notifications, no Web Push, page must
  stay open, requires a secure context, and titles appear in OS notifications.

## 0.2.0 — 2026-10-27

First-login form.

- Serve a token entry form (`loginPage`, default on) when an unauthenticated
  browser opens the bare deployment URL instead of the printed `?token=` URL.
  The form posts the token back to the relative index path and reuses the stock
  token exchange, cookie, proxy-mount, and clean-URL redirect.
- Only a request authority that already passes the Host/Origin fence receives
  the form; untrusted authorities keep the plain `401`, and a rejected token
  re-renders the form with an error.
- Implemented by wrapping `connection.authorizeIndex`; the stock method is
  restored on plugin disposal, and a missing seam disables the form without
  affecting the rest of the bundle.

## 0.1.0 — 2026-10-26

Initial release.

- Bundle patch appends `DSH_DEV_PLUGINS_TRUSTED_HOSTS` authorities to the
  `/api` Host/Origin fence, keeping the invocation's `--trusted-host` values.
  One expression covers the dsh 0.2.0 `webRuntime` and 0.2.1 `webStartup`
  service layouts; `webRuntime` is preferred so a 0.2.0 wildcard bind keeps its
  bind-derived LAN authorities.
- Host plugin injects the host-owned transport hook into the served index so an
  authenticated non-loopback page reports the loopback view (`loopback`,
  default on).
- Host plugin pins the launch token from plugin config or `DSH_WEB_TOKEN`, so
  the authenticated URL survives restarts.
- Unit tests for config defaults, token resolution, index injection, and patch
  shape. Verified end to end on dsh 0.2.1-rc.2, 0.2.1-rc.3, and 0.2.0-rc.2.
