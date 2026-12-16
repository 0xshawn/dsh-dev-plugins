window.__ModuleLoader__.load({
  id: 'dsh-dev-plugins',
  factory: (require) => {
    var module = { exports: {} };

    /** Stable client plugin name. */
    const name = 'dsh-dev-plugins-notifications'
    /** Session list supplies titles; the nested status table is optional. */
    const inject = ['remote', 'remote.credentials', 'sessions', 'uiSession']
    /** Host-injected feature switch. */
    const CONFIG_GLOBAL = '__DSH_DEV_PLUGINS_NOTIFY__'
    /** Host-injected token-statistics switch. */
    const STATS_CONFIG_GLOBAL = '__DSH_DEV_PLUGINS_STATS__'
    /** Host-injected composer switch. */
    const COMPOSER_CONFIG_GLOBAL = '__DSH_DEV_PLUGINS_COMPOSER__'
    /** Host-injected draft-box switch. */
    const DRAFT_CONFIG_GLOBAL = '__DSH_DEV_PLUGINS_DRAFT__'
    /** Locale namespace and sidebar identity of the statistics panel. */
    const STATS_NS = 'dsh-dev-plugins.stats'
    const STATS_PANEL_ID = 'token-stats'
    /** Locale namespace and settings-section identity of the feature switches. */
    const SETTINGS_NS = 'dsh-dev-plugins.settings'
    const SETTINGS_SECTION_ID = 'dsh-dev-plugins'
    /** Read-only key-rotation status route. */
    const KEY_ROTATION_STATUS_PATH = 'dsh-dev-plugins/key-rotation/status'
    /** Credential reference the provider itself resolves. */
    const KEY_ROTATION_PRIMARY_REF = 'OPEN_DESIGN_API_KEY'
    /** Whether the panel generated this credential ref and may delete it. */
    function generatedKeyRef(ref) {
      return ref !== KEY_ROTATION_PRIMARY_REF && /^OPEN_DESIGN_API_KEY_\d+$/u.test(ref)
    }
    /** Refresh interval while the settings page stays open. */
    const KEY_ROTATION_POLL_MS = 10000
    /** Relative data route; resolved against the served page base. */
    const STATS_DATA_PATH = 'dsh-dev-plugins/stats/data'
    const DAY_MS = 86400000
    /** Notifications kept alive until the browser closes them. */
    const live = new Set()
    /** Opens the notified Session in this page; resolved from `uiWorkspace`. */
    let openNotifiedSession
    /** Session a worker click asked for before `uiWorkspace` resolved. */
    let pendingNotifiedSession
    /** Host route that serves the notification service worker. */
    const NOTIFICATION_WORKER_PATH = 'dsh-dev-plugins/sw.js'
    /** Worker messages: one asks this page to open a Session, one reports its view. */
    const WORKER_OPEN_MESSAGE = 'dsh-dev-plugins:open-session'
    const WORKER_VIEW_MESSAGE = 'dsh-dev-plugins:viewing'
    /** Re-post an unchanged view so a restarted worker rebuilds its tab table. */
    const WORKER_VIEW_REFRESH_MS = 30000
    /** Active notification worker registration, once the browser provides one. */
    let notificationWorker
    /** Last view posted to the worker, and when it was posted. */
    let postedWorkerView
    let postedWorkerViewAt = 0
    /** How long a Host agent error is paired with the following idle transition. */
    const ERROR_WINDOW_MS = 15000
    /** Wait for an idle session to stay idle before notifying; retries/continuations resume. */
    const SETTLE_MS = 3000
    /** dsh chat composer markers: the Lexical editor inside the composer card. */
    const COMPOSER_CARD = '[data-composer-card]'
    const COMPOSER_EDITOR = '[data-lexical-editor="true"]'
    /** One plain-text draft per browser profile. */
    const DRAFT_STORAGE_KEY = 'dsh-dev-plugins:draft'
    const DRAFT_NS = 'dsh-dev-plugins.draft'
    /** Debounce for the automatic draft save while typing. */
    const DRAFT_AUTOSAVE_MS = 300
    /** An open slash-command, mention, or file menu consumes Enter itself. */
    const SUGGESTION_MENU = '[data-trigger-menu]'
    /** Cross-tab coordination: which visible tab is viewing which Session. */
    const VIEW_KEY = 'dsh-dev-plugins:viewing'
    const CLAIM_PREFIX = 'dsh-dev-plugins:claim:'
    const PEER_TTL_MS = 6000
    const CLAIM_TTL_MS = 5000
    /** Detect a stale browser bundle and reload the page after a hot update. */
    const UPDATE_POLL_MS = 15000
    const RELOAD_GUARD_KEY = 'dsh-dev-plugins:reload-rev'
    const PAGE_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
    /** The one open draft dialog, so a second trigger focuses it. */
    let activeDraftDialog = null

    /** Whether the deployment enabled the client half. */
    function enabled() {
      const config = globalThis[CONFIG_GLOBAL]
      return !(config !== null && typeof config === 'object' && config.enabled === false)
    }

    /** Whether the deployment enabled the token statistics panel. */
    function statsEnabled() {
      const config = globalThis[STATS_CONFIG_GLOBAL]
      return !(config !== null && typeof config === 'object' && config.enabled === false)
    }

    /** Whether the deployment enabled the composer Enter rewrite. */
    function composerEnabled() {
      const config = globalThis[COMPOSER_CONFIG_GLOBAL]
      return !(config !== null && typeof config === 'object' && config.enabled === false)
    }

    /** Whether the deployment enabled the plain-text draft box. */
    function draftEnabled() {
      const config = globalThis[DRAFT_CONFIG_GLOBAL]
      return !(config !== null && typeof config === 'object' && config.enabled === false)
    }

    /**
     * Resolve the composer card that contains an event target.
     * @param target - the event target.
     * @returns the composer card, or null outside the Lexical editor.
     */
    function composerCardOf(target) {
      if (target === null || typeof target !== 'object' || typeof target.closest !== 'function') return null
      const editor = target.closest(COMPOSER_EDITOR)
      if (editor === null) return null
      const card = editor.closest(COMPOSER_CARD)
      return card !== null && typeof card.querySelector === 'function' ? card : null
    }

    /**
     * Whether a keydown target is the dsh chat composer with no suggestion menu
     * open.
     * @param target - the keydown target.
     * @returns true when a plain Enter should insert a line break.
     */
    function composerLineBreakTarget(target) {
      const card = composerCardOf(target)
      return card !== null && card.querySelector(SUGGESTION_MENU) === null
    }

    /**
     * Rewrite a plain Enter in the dsh chat composer into the Shift+Enter chord
     * the stock composer already inserts a line break for. Cmd/Ctrl+Enter keeps
     * its stock accelerated submit.
     * @param documentRef - the page document.
     * @returns disposer that removes the capture listeners.
     */
    function installComposerEnterNewline(documentRef = globalThis.document) {
      if (documentRef === undefined || documentRef === null || typeof documentRef.addEventListener !== 'function') {
        return () => {}
      }
      const onKeyDown = (event) => {
        if (event.key !== 'Enter' || event.isComposing === true || event.keyCode === 229) return
        if (event.shiftKey === true || event.altKey === true || event.ctrlKey === true || event.metaKey === true) return
        if (!composerLineBreakTarget(event.target)) return
        event.preventDefault()
        event.stopImmediatePropagation()
        event.target.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Enter',
            code: 'Enter',
            shiftKey: true,
            bubbles: true,
            cancelable: true,
            composed: true,
          }),
        )
      }
      documentRef.addEventListener('keydown', onKeyDown, true)
      return () => {
        if (typeof documentRef.removeEventListener === 'function') {
          documentRef.removeEventListener('keydown', onKeyDown, true)
        }
      }
    }

    /** Empty draft value. */
    function emptyDraft() {
      return { text: '', savedAt: null }
    }

    /**
     * Read the browser-stored draft.
     * @param storage - localStorage-like storage.
     * @returns the stored text and save time, or an empty draft.
     */
    function readDraft(storage = localStorageOrUndefined()) {
      if (storage === undefined || storage === null || typeof storage.getItem !== 'function') return emptyDraft()
      try {
        const raw = storage.getItem(DRAFT_STORAGE_KEY)
        if (raw === null) return emptyDraft()
        const value = JSON.parse(raw)
        if (value === null || typeof value !== 'object' || typeof value.text !== 'string') return emptyDraft()
        return {
          text: value.text,
          savedAt: Number.isFinite(value.savedAt) ? value.savedAt : null,
        }
      } catch {
        return emptyDraft()
      }
    }

    /**
     * Store the draft in the browser.
     * @param storage - localStorage-like storage.
     * @param text - draft text.
     * @returns the save timestamp, or null when storage is unavailable.
     */
    function writeDraft(storage, text) {
      if (storage === undefined || storage === null || typeof storage.setItem !== 'function') return null
      if (typeof text !== 'string') return null
      const savedAt = Date.now()
      try {
        storage.setItem(DRAFT_STORAGE_KEY, JSON.stringify({ text, savedAt }))
        return savedAt
      } catch {
        return null
      }
    }

    /**
     * Remove the stored draft.
     * @param storage - localStorage-like storage.
     * @returns true when the removal succeeded.
     */
    function deleteDraft(storage) {
      if (storage === undefined || storage === null || typeof storage.removeItem !== 'function') return false
      try {
        storage.removeItem(DRAFT_STORAGE_KEY)
        return true
      } catch {
        return false
      }
    }

    /**
     * 24-hour local time for the draft status line.
     * @param time - epoch milliseconds.
     * @returns `HH:MM`.
     */
    function formatDraftTime(time) {
      const date = new Date(time)
      const hours = String(date.getHours()).padStart(2, '0')
      const minutes = String(date.getMinutes()).padStart(2, '0')
      return `${hours}:${minutes}`
    }

    /**
     * Find the composer editor belonging to the same composer as the draft
     * trigger, with a visible-editor fallback for unusual slot layouts.
     * @param anchor - the clicked draft trigger.
     * @param documentRef - the page document.
     * @returns the Lexical editor, or null when no composer is mounted.
     */
    function composerEditorNear(anchor, documentRef = globalThis.document) {
      const dock = anchor?.closest?.('[data-composer-dock]')
      const root = dock?.parentElement
      const localCard = root?.querySelector?.(COMPOSER_CARD) ?? anchor?.closest?.(COMPOSER_CARD)
      const localEditor = localCard?.querySelector?.(COMPOSER_EDITOR)
      if (localEditor !== undefined && localEditor !== null) return localEditor
      const editors = documentRef?.querySelectorAll?.(`${COMPOSER_CARD} ${COMPOSER_EDITOR}`)
      if (editors === undefined || editors === null) return null
      for (const editor of editors) {
        if (editor?.offsetParent !== null || editors.length === 1) return editor
      }
      return null
    }

    /**
     * Lexical editor-state JSON for plain draft text: one paragraph per line.
     * @param text - draft text.
     * @returns a serialized editor state Lexical can parse.
     */
    function draftEditorState(text) {
      const paragraphs = String(text)
        .replace(/\r\n?/gu, '\n')
        .split('\n')
        .map((line) => ({
          children:
            line === ''
              ? []
              : [{ detail: 0, format: 0, mode: 'normal', style: '', text: line, type: 'text', version: 1 }],
          direction: null,
          format: '',
          indent: 0,
          type: 'paragraph',
          version: 1,
          textFormat: 0,
          textStyle: '',
        }))
      return {
        root: {
          children: paragraphs,
          direction: null,
          format: '',
          indent: 0,
          type: 'root',
          version: 1,
        },
      }
    }

    /**
     * Replace the composer contents with plain draft text through the
     * composer's own Lexical state. No composition event and no synthetic key
     * press is involved, so the input method is not re-entered.
     * @param editorElement - the Lexical editor root element.
     * @param text - draft text.
     * @returns true when the composer accepted the state.
     */
    function insertDraftIntoComposer(editorElement, text) {
      if (editorElement === undefined || editorElement === null || typeof text !== 'string' || text.trim() === '') {
        return false
      }
      const editor = editorElement.__lexicalEditor
      if (editor === undefined || editor === null) return false
      if (typeof editor.parseEditorState !== 'function' || typeof editor.setEditorState !== 'function') return false
      try {
        editor.setEditorState(editor.parseEditorState(JSON.stringify(draftEditorState(text))))
        editor.focus?.()
        return true
      } catch {
        return false
      }
    }

    /** Draft-box copy. */
    const DRAFT_EN = {
      button: 'Draft',
      title: 'Draft',
      placeholder: 'Draft',
      save: 'Save draft',
      insert: 'Insert into composer',
      delete: 'Delete draft',
      close: 'Close',
      empty: 'No saved draft yet.',
      savedAt: 'Saved at {time}.',
      saving: 'Saving…',
      saveFailed: 'This browser could not store the draft.',
      deleteFailed: 'This browser could not delete the stored draft.',
      insertFailed: 'Could not insert the draft. Copy it manually instead.',
      composerBusy: 'The composer is busy. Try again when it is idle.',
      noComposer: 'Open a chat composer first.',
      replaceConfirm: 'The composer already has text. Replace it with this draft?',
      deleteConfirm: 'Delete this draft?',
      editorLabel: 'Draft content',
    }
    /** Chinese draft-box copy. */
    const DRAFT_ZH = {
      button: '草稿',
      title: '草稿',
      placeholder: '草稿',
      save: '保存草稿',
      insert: '填入输入框',
      delete: '删除草稿',
      close: '关闭',
      empty: '还没有保存的草稿。',
      savedAt: '保存于 {time}。',
      saving: '正在保存…',
      saveFailed: '这个浏览器无法保存草稿。',
      deleteFailed: '这个浏览器无法删除已保存的草稿。',
      insertFailed: '没能填入输入框，请手动复制。',
      composerBusy: '输入框正在忙，等它空闲后再试。',
      noComposer: '请先打开一个聊天输入框。',
      replaceConfirm: '聊天输入框已有内容，要用这份草稿替换吗？',
      deleteConfirm: '删除这份草稿吗？',
      editorLabel: '草稿内容',
    }

    /**
     * Open the full-screen plain-text draft dialog.
     * @param options - trigger anchor, translator, document, and storage.
     * @returns true when the dialog was opened or already open.
     */
    function openDraftDialog({ anchor, t, documentRef = globalThis.document, storage = localStorageOrUndefined() } = {}) {
      if (documentRef === undefined || documentRef === null || typeof documentRef.createElement !== 'function') return false
      if (activeDraftDialog !== null) {
        activeDraftDialog.focus()
        return true
      }
      const body = documentRef.body
      if (body === undefined || body === null || typeof body.appendChild !== 'function') return false
      const draft = readDraft(storage)
      const overlay = documentRef.createElement('div')
      overlay.className = 'dsh-draft-overlay'
      overlay.dataset.dshDraft = ''
      const dialog = documentRef.createElement('div')
      dialog.className = 'dsh-draft-dialog'
      dialog.setAttribute('role', 'dialog')
      dialog.setAttribute('aria-modal', 'true')
      dialog.setAttribute('aria-label', t('title'))

      const textarea = documentRef.createElement('textarea')
      textarea.className = 'dsh-draft-textarea'
      textarea.value = draft.text
      textarea.placeholder = t('placeholder')
      textarea.setAttribute('aria-label', t('editorLabel'))
      textarea.setAttribute('autocomplete', 'off')
      textarea.setAttribute('autocapitalize', 'off')
      textarea.spellcheck = false

      const footer = documentRef.createElement('footer')
      footer.className = 'dsh-draft-footer'
      const status = documentRef.createElement('p')
      status.className = 'dsh-draft-status'
      status.setAttribute('role', 'status')
      status.setAttribute('aria-live', 'polite')
      const actions = documentRef.createElement('div')
      actions.className = 'dsh-draft-actions'

      const button = (label, className, handler) => {
        const element = documentRef.createElement('button')
        element.type = 'button'
        element.className = className
        element.textContent = label
        element.addEventListener('click', handler)
        return element
      }
      const deleteButton = button(t('delete'), 'dsh-draft-button dsh-draft-danger', () => {
        if (typeof globalThis.confirm === 'function' && !globalThis.confirm(t('deleteConfirm'))) return
        cancelAutosave()
        if (!deleteDraft(storage)) {
          setStatus(t('deleteFailed'), true)
          return
        }
        cleanup()
        restoreFocus()
      })
      const closeButton = button(t('close'), 'dsh-draft-button', () => close())
      const saveButton = button(t('save'), 'dsh-draft-button', () => {
        persist()
      })
      const insertButton = button(t('insert'), 'dsh-draft-button dsh-draft-primary', () => {
        const text = textarea.value
        if (text.trim() === '') {
          textarea.focus()
          return
        }
        const editor = composerEditorNear(anchor, documentRef)
        if (editor === null) {
          setStatus(t('noComposer'), true)
          return
        }
        if (editor.__lexicalEditor?.isEditable?.() === false) {
          setStatus(t('composerBusy'), true)
          return
        }
        if (!persist()) return
        const current = typeof editor.innerText === 'string' ? editor.innerText.trim() : ''
        if (current !== '' && typeof globalThis.confirm === 'function' && !globalThis.confirm(t('replaceConfirm'))) return
        if (!insertDraftIntoComposer(editor, text)) {
          setStatus(t('insertFailed'), true)
          return
        }
        cleanup()
        editor.focus?.()
      })
      actions.appendChild(deleteButton)
      actions.appendChild(closeButton)
      actions.appendChild(saveButton)
      actions.appendChild(insertButton)
      footer.appendChild(status)
      footer.appendChild(actions)
      dialog.appendChild(textarea)
      dialog.appendChild(footer)
      overlay.appendChild(dialog)

      let savedAt = draft.savedAt
      let dirty = false
      let active = true
      const previousOverflow = body.style?.overflow ?? ''
      const savedLabel = () => (savedAt === null ? t('empty') : t('savedAt', { time: formatDraftTime(savedAt) }))
      const setStatus = (text, error = false) => {
        status.textContent = text
        status.classList.toggle('dsh-draft-error', error)
      }
      const updateInsert = () => {
        insertButton.disabled = textarea.value.trim() === ''
      }
      let saveTimer = null
      const cancelAutosave = () => {
        if (saveTimer === null) return
        clearTimeout(saveTimer)
        saveTimer = null
      }
      const persist = () => {
        cancelAutosave()
        const at = writeDraft(storage, textarea.value)
        if (at === null) {
          setStatus(t('saveFailed'), true)
          return false
        }
        savedAt = at
        dirty = false
        setStatus(savedLabel())
        return true
      }
      const cleanup = () => {
        if (!active) return
        active = false
        cancelAutosave()
        documentRef.removeEventListener?.('keydown', onKeyDown)
        documentRef.defaultView?.removeEventListener?.('pagehide', onPageHide)
        overlay.parentNode?.removeChild(overlay)
        if (body.style !== undefined) body.style.overflow = previousOverflow
        activeDraftDialog = null
      }
      const restoreFocus = () => {
        if (typeof anchor?.focus === 'function' && anchor.isConnected !== false) {
          try {
            anchor.focus()
          } catch {
            // The trigger may have unmounted with its composer.
          }
        }
      }
      let forcedClose = false
      const close = () => {
        // A failed save must not trap the dialog: the first close reports the
        // error and keeps the text on screen, the next one closes anyway.
        if (dirty && !persist() && !forcedClose) {
          forcedClose = true
          setStatus(t('saveFailed'), true)
          return
        }
        cleanup()
        restoreFocus()
      }
      const onKeyDown = (event) => {
        if (event.key !== 'Escape' || event.isComposing === true) return
        event.preventDefault()
        close()
      }
      textarea.addEventListener('input', () => {
        dirty = true
        updateInsert()
        setStatus(t('saving'))
        cancelAutosave()
        saveTimer = setTimeout(() => {
          saveTimer = null
          if (active) persist()
        }, DRAFT_AUTOSAVE_MS)
      })
      const onPageHide = () => {
        if (!active) return
        cancelAutosave()
        if (dirty) persist()
      }
      overlay.addEventListener('click', (event) => {
        if (event.target === overlay) close()
      })
      documentRef.addEventListener?.('keydown', onKeyDown)
      documentRef.defaultView?.addEventListener?.('pagehide', onPageHide)
      if (body.style !== undefined) body.style.overflow = 'hidden'
      body.appendChild(overlay)
      activeDraftDialog = { focus: () => textarea.focus() }
      updateInsert()
      setStatus(savedLabel())
      textarea.focus()
      textarea.setSelectionRange?.(textarea.value.length, textarea.value.length)
      return true
    }

    /** Inject the draft-box styles once per page. */
    function installDraftStyle() {
      const documentRef = globalThis.document
      if (documentRef === undefined || typeof documentRef.createElement !== 'function') return
      const tagId = 'dsh-dev-plugins/draft'
      if (documentRef.querySelector?.(`style[data-plugin-css=${JSON.stringify(tagId)}]`) !== null) return
      const style = documentRef.createElement('style')
      style.dataset.plugin = 'dsh-dev-plugins'
      style.dataset.pluginCss = tagId
      style.textContent = `
.dsh-draft-trigger{display:inline-flex;align-items:center;gap:5px;border:0;border-radius:var(--dsw-radius-sm);padding:1px 8px;background:transparent;color:var(--dsw-alias-label-tertiary);font:inherit;font-size:calc(var(--dsh-content-font-size-secondary,13px) - 1px);line-height:calc(20px + var(--dsh-content-font-delta-secondary,0px));cursor:pointer}
.dsh-draft-trigger svg{width:14px;height:14px;flex:none}
@media (hover:hover){.dsh-draft-trigger:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}}
.dsh-draft-overlay{position:fixed;inset:0;z-index:1200;display:flex;align-items:center;justify-content:center;padding:16px;background:rgba(0,0,0,.45);backdrop-filter:blur(2px)}
.dsh-draft-dialog{box-sizing:border-box;display:flex;flex-direction:column;width:min(920px,100%);height:min(82dvh,760px);max-height:100%;overflow:hidden;border:1px solid var(--dsw-alias-border-l2,#2a2c33);border-radius:16px;background:var(--dsw-alias-bg-layer-1,#14151a);box-shadow:var(--dsw-elevation-prominent);color:var(--dsw-alias-label-primary,#e8e8ea)}
.dsh-draft-textarea{box-sizing:border-box;flex:1;min-height:160px;width:100%;resize:none;border:0;border-bottom:1px solid var(--dsw-alias-border-l2,#2a2c33);border-radius:0;background:var(--dsw-alias-bg-layer-1,#14151a);color:var(--dsw-alias-label-primary,#e8e8ea);padding:14px 20px;font:inherit;font-size:15px;line-height:1.6;outline:none}
.dsh-draft-textarea::placeholder{color:var(--dsw-alias-label-caption,#6f727d)}
.dsh-draft-textarea:focus{border-color:var(--dsw-alias-state-business-primary,#4d6bfe)}
.dsh-draft-footer{display:flex;flex:none;flex-wrap:wrap;align-items:center;gap:8px 12px;padding:10px 14px}
.dsh-draft-status{flex:1;min-width:140px;margin:0;color:var(--dsw-alias-label-tertiary,#8b8d98);font-size:12px;line-height:18px}
.dsh-draft-status.dsh-draft-error{color:var(--dsw-alias-state-error-primary,#ff8a8a)}
.dsh-draft-actions{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:8px;margin-left:auto}
.dsh-draft-button{border:1px solid var(--dsw-alias-border-l3,#3a3c44);border-radius:8px;padding:6px 10px;background:var(--dsw-alias-bg-layer-2,#232324);color:var(--dsw-alias-label-secondary,#a5a7b0);font:inherit;font-size:12px;line-height:18px;cursor:pointer}
.dsh-draft-button:disabled{opacity:.5;cursor:default}
.dsh-draft-danger{color:var(--dsw-alias-state-error-primary,#ff8a8a)}
.dsh-draft-primary{border-color:transparent;background:var(--dsw-alias-state-business-primary,#4d6bfe);color:#fff}
@media (hover:hover){.dsh-draft-button:not(:disabled):hover{filter:brightness(1.08)}}
@media (max-width:720px){.dsh-draft-overlay{padding:0}.dsh-draft-dialog{width:100%;height:100dvh;max-height:100dvh;border:0;border-radius:0}.dsh-draft-textarea{font-size:16px;padding-top:max(14px,env(safe-area-inset-top))}.dsh-draft-footer{padding-bottom:max(10px,env(safe-area-inset-bottom))}}
`
      documentRef.head.appendChild(style)
    }

    /**
     * Register the plain-text draft trigger beside the composer tools. The
     * seat exists in both the new-session hero composer and the chat composer,
     * unlike `conversation.composer.dock`, which the hero omits.
     * @param ctx - Client Cordis context.
     * @returns true when the trigger was installed.
     */
    function installDraftComposer(ctx) {
      if (!draftEnabled()) return false
      if (typeof ctx?.inject === 'function') {
        let installed = false
        ctx.inject(['slots', 'locale'], (draftCtx) => {
          installed = installDraftComposerWith(draftCtx)
        })
        return installed
      }
      return installDraftComposerWith(ctx)
    }

    /**
     * Register the draft trigger on a context that already carries `slots`
     * and `locale`.
     * @param ctx - Client Cordis context with the slot and locale services.
     * @returns true when the trigger was installed.
     */
    function installDraftComposerWith(ctx) {
      if (typeof ctx?.slots?.inject !== 'function' || typeof ctx?.locale?.bind !== 'function') return false
      let react
      try {
        react = require('react')
      } catch {
        return false
      }
      if (typeof react?.createElement !== 'function') return false
      installDraftStyle()
      if (typeof ctx.effect === 'function') {
        ctx.effect(
          () => ctx.locale.register(DRAFT_NS, { en: DRAFT_EN, zh: DRAFT_ZH }),
          'dsh-dev-plugins: draft dictionary',
        )
      } else {
        ctx.locale.register(DRAFT_NS, { en: DRAFT_EN, zh: DRAFT_ZH })
      }
      const t = ctx.locale.bind(DRAFT_NS)
      const h = react.createElement
      function DraftTrigger() {

        return h(
          'button',
          {
            type: 'button',
            className: 'dsh-draft-trigger',
            'aria-haspopup': 'dialog',
            title: t('button'),
            onClick: (event) => {
              event.stopPropagation()
              openDraftDialog({ anchor: event.currentTarget, t })
            },
          },
          h(
            'svg',
            { viewBox: '0 0 16 16', width: 14, height: 14, 'aria-hidden': 'true' },
            h('path', {
              d: 'M3 1.5h7.5L13 4v10.5H3V1.5Zm1 1V13.5h8V4.5H9.5V2.5H4Zm6.5.7v1.3H12L10.5 3.2Z',
              fill: 'currentColor',
            }),
          ),
          h('span', null, t('button')),
        )
      }
      ctx.slots.inject('conversation.input.left', () =>
        ctx.slots.register(
          {
            name: 'conversation.input.left',
            id: 'dsh-draft',
            order: 10,
            locale: DRAFT_NS,
          },
          DraftTrigger,
        ),
      )
      return true
    }

    /** Compact token count: 517 / 12.2K / 3.4M / 1.2B. */
    function formatTokens(value) {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return '0'
      if (value >= 1e9) return `${(value / 1e9).toFixed(2)}B`
      if (value >= 1e6) return `${(value / 1e6).toFixed(2)}M`
      if (value >= 1e4) return `${(value / 1e3).toFixed(1)}K`
      return String(Math.round(value))
    }

    /** Local calendar day start for one epoch millisecond value. */
    function startOfLocalDay(time) {
      const date = new Date(time)
      date.setHours(0, 0, 0, 0)
      return date.getTime()
    }

    /** Local calendar day end for one epoch millisecond value. */
    function endOfLocalDay(time) {
      const date = new Date(time)
      date.setHours(23, 59, 59, 999)
      return date.getTime()
    }

    /** `YYYY-MM-DD` value for a `<input type="date">` in local time. */
    function localDateInputValue(time) {
      const date = new Date(time)
      const month = String(date.getMonth() + 1).padStart(2, '0')
      const day = String(date.getDate()).padStart(2, '0')
      return `${date.getFullYear()}-${month}-${day}`
    }

    /** Parse one local `YYYY-MM-DD` date input, or undefined when invalid. */
    function parseDateInput(value) {
      if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) return undefined
      const [year, month, day] = value.split('-').map(Number)
      const date = new Date(year, month - 1, day)
      if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return undefined
      return date.getTime()
    }

    /** Inclusive epoch range for one preset, or a custom pair. */
    function rangeForPreset(preset, now = Date.now(), customFrom, customTo) {
      if (preset === 'all') return { from: null, to: null }
      if (preset === 'custom') {
        const from = parseDateInput(customFrom)
        const to = parseDateInput(customTo)
        if (from === undefined || to === undefined) return { from: null, to: null }
        return { from: startOfLocalDay(from), to: endOfLocalDay(to) }
      }
      const days = preset === 'today' ? 1 : preset === '30d' ? 30 : 7
      return { from: startOfLocalDay(now) - (days - 1) * DAY_MS, to: now }
    }

    /** Build the statistics data URL from a page base URL. */
    function statsDataUrl(baseUrl, { from, to, timeZone, refresh } = {}) {
      const url = new URL(STATS_DATA_PATH, baseUrl)
      if (typeof from === 'number') url.searchParams.set('from', String(from))
      if (typeof to === 'number') url.searchParams.set('to', String(to))
      if (typeof timeZone === 'string' && timeZone !== '') url.searchParams.set('tz', timeZone)
      if (refresh === true) url.searchParams.set('refresh', '1')
      return url
    }

    /** Token statistics copy. */
    const STATS_EN = {
      panel: 'Token usage',
      title: 'Token usage',
      description: 'Provider-billed tokens across every workspace and session on this Host, including subagents.',
      refresh: 'Refresh',
      loading: 'Scanning session logs…',
      error: 'Could not load token usage.',
      retry: 'Retry',
      empty: 'No token usage in the selected time range.',
      today: 'Today',
      last7: 'Last 7 days',
      last30: 'Last 30 days',
      all: 'All time',
      custom: 'Custom',
      from: 'From',
      to: 'To',
      total: 'Total',
      input: 'Input',
      output: 'Output',
      cacheRead: 'Cache read',
      cacheWrite: 'Cache write',
      byDay: 'Daily usage',
      byWorkspace: 'By workspace',
      workspace: 'Workspace',
      sessions: 'Sessions',
      unknownWorkspace: 'Other sessions',
      generated: 'Updated',
      scanned: '{count} sessions scanned',
      skipped: '{count} unreadable',
    }
    /** Chinese statistics copy. */
    const STATS_ZH = {
      panel: 'Token 统计',
      title: 'Token 统计',
      description: '本机全部工作区与会话（含子代理）的 provider 计费 token。',
      refresh: '刷新',
      loading: '正在扫描会话日志…',
      error: '无法加载 token 用量。',
      retry: '重试',
      empty: '所选时间范围内没有 token 消耗。',
      today: '今天',
      last7: '近 7 天',
      last30: '近 30 天',
      all: '全部',
      custom: '自定义',
      from: '开始',
      to: '结束',
      total: '总数',
      input: '输入',
      output: '输出',
      cacheRead: '缓存读',
      cacheWrite: '缓存写',
      byDay: '按天用量',
      byWorkspace: '按工作区',
      workspace: '工作区',
      sessions: '会话数',
      unknownWorkspace: '其他会话',
      generated: '更新于',
      scanned: '已扫描 {count} 个会话',
      skipped: '{count} 个读取失败',
    }

    /** Inject the panel stylesheet once per page. */
    function installStatsStyle() {
      const documentRef = globalThis.document
      if (documentRef === undefined || typeof documentRef.createElement !== 'function') return
      const tagId = 'dsh-dev-plugins/stats'
      if (documentRef.querySelector?.(`style[data-plugin-css=${JSON.stringify(tagId)}]`) !== null) return
      const style = documentRef.createElement('style')
      style.dataset.plugin = 'dsh-dev-plugins'
      style.dataset.pluginCss = tagId
      style.textContent = `
.dsh-stats-root{height:100%;overflow:auto;padding:24px 32px 48px;color:var(--dsw-alias-label-primary,#e8e8ea);background:var(--dsw-alias-bg-base,#0b0c10)}
.dsh-stats-header{display:flex;flex-wrap:wrap;gap:8px 16px;align-items:baseline;justify-content:space-between;margin-bottom:16px}
.dsh-stats-title{margin:0;font-size:20px;font-weight:600}
.dsh-stats-description{margin:4px 0 0;color:var(--dsw-alias-label-secondary,#a5a7b0);font-size:13px;line-height:1.5}
.dsh-stats-controls{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:20px}
.dsh-stats-segmented{display:inline-flex;flex-wrap:wrap;gap:4px;padding:3px;border:1px solid var(--dsw-alias-border-l2,#2a2c33);border-radius:10px;background:var(--dsw-alias-bg-layer-2,#14151a)}
.dsh-stats-preset{border:0;border-radius:7px;padding:6px 10px;background:transparent;color:inherit;font:inherit;font-size:12px;cursor:pointer}
.dsh-stats-preset[data-active=true]{background:var(--dsw-alias-interactive-bg-active,#24262e);font-weight:600}
.dsh-stats-custom{display:inline-flex;gap:8px;align-items:center;font-size:12px;color:var(--dsw-alias-label-secondary,#a5a7b0)}
.dsh-stats-custom input{border:1px solid var(--dsw-alias-border-l2,#2a2c33);border-radius:7px;background:var(--dsw-alias-bg-layer-1,#14151a);color:inherit;font:inherit;font-size:12px;padding:5px 7px}
.dsh-stats-refresh{margin-left:auto;border:1px solid var(--dsw-alias-border-l2,#2a2c33);border-radius:8px;padding:6px 12px;background:transparent;color:inherit;font:inherit;font-size:12px;cursor:pointer}
.dsh-stats-refresh:disabled{opacity:.5;cursor:default}
.dsh-stats-cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin-bottom:24px}
.dsh-stats-card{border:1px solid var(--dsw-alias-border-l2,#2a2c33);border-radius:12px;padding:14px 16px;background:var(--dsw-alias-bg-layer-1,#14151a)}
.dsh-stats-card-label{font-size:12px;color:var(--dsw-alias-label-secondary,#a5a7b0)}
.dsh-stats-card-value{margin-top:6px;font-size:22px;font-weight:600;font-variant-numeric:tabular-nums}
.dsh-stats-section{margin-bottom:28px}
.dsh-stats-section-title{margin:0 0 12px;font-size:14px;font-weight:600}
.dsh-stats-chart{display:flex;align-items:flex-end;gap:4px;height:200px;padding:8px 0;border-bottom:1px solid var(--dsw-alias-border-l2,#2a2c33);overflow-x:auto}
.dsh-stats-bar-column{display:flex;flex:1 0 18px;flex-direction:column;align-items:stretch;justify-content:flex-end;height:100%;min-width:18px}
.dsh-stats-bar{width:100%;min-height:2px;border-radius:4px 4px 0 0;background:var(--dsw-alias-state-business-primary,#4d6bfe);opacity:.85}
.dsh-stats-bar:hover{opacity:1}
.dsh-stats-bar-label{margin-top:6px;color:var(--dsw-alias-label-secondary,#a5a7b0);font-size:10px;text-align:center;white-space:nowrap}
.dsh-stats-table{width:100%;border-collapse:collapse;font-size:13px}
.dsh-stats-table th,.dsh-stats-table td{padding:9px 10px;border-bottom:1px solid var(--dsw-alias-border-l2,#2a2c33);text-align:right;white-space:nowrap}
.dsh-stats-table th:first-child,.dsh-stats-table td:first-child{text-align:left}
.dsh-stats-table th{color:var(--dsw-alias-label-secondary,#a5a7b0);font-weight:500}
.dsh-stats-path{margin-top:2px;max-width:420px;overflow:hidden;color:var(--dsw-alias-label-secondary,#a5a7b0);font-size:11px;text-overflow:ellipsis;white-space:nowrap}
.dsh-stats-state{padding:48px 0;color:var(--dsw-alias-label-secondary,#a5a7b0);font-size:14px;text-align:center}
.dsh-stats-error{color:var(--dsw-alias-state-error-primary,#ff8a8a)}
.dsh-stats-error button{margin-left:12px}
.dsh-stats-meta{margin-top:18px;color:var(--dsw-alias-label-secondary,#a5a7b0);font-size:11px}
`
      documentRef.head.appendChild(style)
    }

    /**
     * Register the sidebar statistics panel when the client slot services are
     * available. The panel reads its data from the Host's read-only route.
     * @param ctx - Client Cordis context.
     * @returns true when the panel was installed.
     */
    function installStatsPanel(ctx) {
      if (!statsEnabled()) return false
      if (typeof ctx?.inject === 'function') {
        let installed = false
        ctx.inject(['slots', 'locale'], (statsCtx) => {
          installed = installStatsPanelWith(statsCtx)
        })
        return installed
      }
      return installStatsPanelWith(ctx)
    }

    /**
     * Register the panel on a context that already carries `slots` and
     * `locale`; notifications stay independent of those services.
     * @param ctx - Client Cordis context with the slot and locale services.
     * @returns true when the panel was installed.
     */
    function installStatsPanelWith(ctx) {
      if (typeof ctx?.slots?.inject !== 'function' || typeof ctx?.locale?.bind !== 'function') return false
      let react
      try {
        react = require('react')
      } catch {
        return false
      }
      const h = react.createElement
      installStatsStyle()
      if (typeof ctx.effect === 'function') {
        ctx.effect(() => ctx.locale.register(STATS_NS, { en: STATS_EN, zh: STATS_ZH }), 'dsh-dev-plugins: stats dictionaries')
      } else {
        ctx.locale.register(STATS_NS, { en: STATS_EN, zh: STATS_ZH })
      }
      const t = ctx.locale.bind(STATS_NS)

      /** One summary card. */
      function card(key, value) {
        return h(
          'div',
          { className: 'dsh-stats-card', key },
          h('div', { className: 'dsh-stats-card-label' }, t(key)),
          h('div', { className: 'dsh-stats-card-value' }, value),
        )
      }

      /** One daily bar chart of the returned day series. */
      function chart(days) {
        const maximum = Math.max(1, ...days.map((day) => day.totalTokens))
        const step = Math.max(1, Math.ceil(days.length / 12))
        return h(
          'div',
          { className: 'dsh-stats-chart' },
          days.map((day, index) =>
            h(
              'div',
              { className: 'dsh-stats-bar-column', key: day.date },
              h('div', {
                className: 'dsh-stats-bar',
                style: { height: `${Math.max(2, (day.totalTokens / maximum) * 100)}%` },
                title: `${day.date} · ${t('total')}: ${formatTokens(day.totalTokens)}`,
              }),
              index % step === 0
                ? h('span', { className: 'dsh-stats-bar-label' }, day.date.slice(5))
                : null,
            ),
          ),
        )
      }

      /** The workspace totals table. */
      function table(workspaces) {
        const headers = [t('workspace'), t('sessions'), t('total'), t('input'), t('output'), t('cacheRead'), t('cacheWrite')]
        return h(
          'table',
          { className: 'dsh-stats-table' },
          h('thead', null, h('tr', null, headers.map((label) => h('th', { key: label }, label)))),
          h(
            'tbody',
            null,
            workspaces.length === 0
              ? h('tr', null, h('td', { colSpan: headers.length, className: 'dsh-stats-state' }, t('empty')))
              : workspaces.map((workspace) =>
                  h(
                    'tr',
                    { key: workspace.id },
                    h(
                      'td',
                      null,
                      h('div', null, workspace.title === '' ? t('unknownWorkspace') : workspace.title),
                      workspace.path === '' ? null : h('div', { className: 'dsh-stats-path' }, workspace.path),
                    ),
                    h('td', null, String(workspace.sessions)),
                    h('td', null, formatTokens(workspace.totalTokens)),
                    h('td', null, formatTokens(workspace.uncachedInputTokens)),
                    h('td', null, formatTokens(workspace.outputTokens)),
                    h('td', null, formatTokens(workspace.cacheReadTokens)),
                    h('td', null, formatTokens(workspace.cacheWriteTokens)),
                  ),
                ),
          ),
        )
      }

      /** The statistics page registered into the `main` slot. */
      function StatsPage() {
        const [preset, setPreset] = react.useState('7d')
        const [customFrom, setCustomFrom] = react.useState(() => localDateInputValue(Date.now() - 6 * DAY_MS))
        const [customTo, setCustomTo] = react.useState(() => localDateInputValue(Date.now()))
        const [refreshToken, setRefreshToken] = react.useState(0)
        const [state, setState] = react.useState({ status: 'loading', data: null, error: null })
        const appliedRefresh = react.useRef(0)

        react.useEffect(() => {
          const controller = new AbortController()
          const refresh = refreshToken !== appliedRefresh.current
          appliedRefresh.current = refreshToken
          setState((previous) => ({ ...previous, status: 'loading', error: null }))
          const range = rangeForPreset(preset, Date.now(), customFrom, customTo)
          let timeZone
          try {
            timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
          } catch {
            timeZone = undefined
          }
          const base = globalThis.document?.baseURI ?? globalThis.location?.href ?? '/'
          const url = statsDataUrl(base, { ...range, timeZone, refresh })
          if (typeof globalThis.fetch !== 'function') {
            setState({ status: 'error', data: null, error: t('error') })
            return () => controller.abort()
          }
          globalThis
            .fetch(url, { credentials: 'same-origin', cache: 'no-store', signal: controller.signal })
            .then(async (response) => {
              if (!response.ok) throw new Error(`${response.status} ${response.statusText}`)
              return response.json()
            })
            .then((data) => setState({ status: 'ready', data, error: null }))
            .catch((error) => {
              if (error?.name === 'AbortError') return
              setState({ status: 'error', data: null, error: error?.message ?? t('error') })
            })
          return () => controller.abort()
        }, [preset, customFrom, customTo, refreshToken])

        const presets = [
          ['today', 'today'],
          ['7d', 'last7'],
          ['30d', 'last30'],
          ['all', 'all'],
          ['custom', 'custom'],
        ]
        const controls = h(
          'div',
          { className: 'dsh-stats-controls' },
          h(
            'div',
            { className: 'dsh-stats-segmented' },
            presets.map(([value, label]) =>
              h(
                'button',
                {
                  key: value,
                  type: 'button',
                  className: 'dsh-stats-preset',
                  'data-active': preset === value ? 'true' : 'false',
                  onClick: () => setPreset(value),
                },
                t(label),
              ),
            ),
          ),
          preset === 'custom'
            ? h(
                'div',
                { className: 'dsh-stats-custom' },
                h('span', null, t('from')),
                h('input', {
                  type: 'date',
                  value: customFrom,
                  onChange: (event) => setCustomFrom(event.target.value),
                }),
                h('span', null, t('to')),
                h('input', {
                  type: 'date',
                  value: customTo,
                  onChange: (event) => setCustomTo(event.target.value),
                }),
              )
            : null,
          h(
            'button',
            {
              type: 'button',
              className: 'dsh-stats-refresh',
              disabled: state.status === 'loading',
              onClick: () => setRefreshToken((value) => value + 1),
            },
            t('refresh'),
          ),
        )

        let body
        if (state.status === 'loading') {
          body = h('div', { className: 'dsh-stats-state' }, t('loading'))
        } else if (state.status === 'error') {
          body = h(
            'div',
            { className: 'dsh-stats-state dsh-stats-error' },
            `${t('error')} ${state.error ?? ''}`,
            h(
              'button',
              { type: 'button', className: 'dsh-stats-refresh', onClick: () => setRefreshToken((value) => value + 1) },
              t('retry'),
            ),
          )
        } else {
          const data = state.data
          const empty = data.totals.totalTokens === 0
          body = h(
            'div',
            null,
            h(
              'div',
              { className: 'dsh-stats-cards' },
              card('total', formatTokens(data.totals.totalTokens)),
              card('input', formatTokens(data.totals.uncachedInputTokens)),
              card('output', formatTokens(data.totals.outputTokens)),
              card('cacheRead', formatTokens(data.totals.cacheReadTokens)),
              card('cacheWrite', formatTokens(data.totals.cacheWriteTokens)),
            ),
            empty ? h('div', { className: 'dsh-stats-state' }, t('empty')) : null,
            h(
              'section',
              { className: 'dsh-stats-section' },
              h('h2', { className: 'dsh-stats-section-title' }, t('byDay')),
              chart(data.days),
            ),
            h(
              'section',
              { className: 'dsh-stats-section' },
              h('h2', { className: 'dsh-stats-section-title' }, t('byWorkspace')),
              table(data.workspaces),
            ),
            h(
              'div',
              { className: 'dsh-stats-meta' },
              `${t('scanned').replace('{count}', String(data.scannedSessions))} · ${t('generated')} ${new Date(data.generatedAt).toLocaleString()}`,
              data.skippedSessions > 0 ? ` · ${t('skipped').replace('{count}', String(data.skippedSessions))}` : '',
            ),
          )
        }

        return h(
          'div',
          { className: 'dsh-stats-root' },
          h(
            'header',
            { className: 'dsh-stats-header' },
            h('div', null, h('h1', { className: 'dsh-stats-title' }, t('title')), h('p', { className: 'dsh-stats-description' }, t('description'))),
          ),
          controls,
          body,
        )
      }

      /** Sidebar icon for the panel list. */
      function StatsIcon({ size = 16 }) {
        return h(
          'svg',
          { width: size, height: size, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
          h('path', {
            d: 'M2 13.5V9h2.5v4.5H2Zm4.5 0V6H9v7.5H6.5Zm4.5 0V2.5h2.5v11H11Z',
            fill: 'currentColor',
          }),
        )
      }

      ctx.slots.inject('main', () =>
        ctx.slots.register({ name: 'main', key: STATS_PANEL_ID, locale: STATS_NS }, StatsPage),
      )
      ctx.slots.inject('sidebar.panellist', () =>
        ctx.slots.register(
          { name: 'sidebar.panellist', id: STATS_PANEL_ID, order: 55, locale: STATS_NS, label: () => t('panel') },
          StatsIcon,
        ),
      )
      return true
    }

    /** Host-injected recent-TPS switch. */
    const RECENT_TPS_CONFIG_GLOBAL = '__DSH_DEV_PLUGINS_RECENT_TPS__'
    /** Locale namespace of the reading and of the replaced statistics pill. */
    const RECENT_TPS_NS = 'dsh-dev-plugins.recent-tps'
    /** Host projection carrying settled decode samples; see lib/recent-tps.js. */
    const RECENT_TPS_PROJECTION = 'devPluginsRecentTps'
    /** Shipped composer-dock cell the reading replaces. */
    const ACTIVITY_STAT_ID = 'activity'
    /** Static compositions shadow the shipped cell with this; the dynamic loader allocates its own. */
    const ACTIVITY_STAT_PRIORITY = -1
    /** Steps that completed inside this trailing window feed the reading. */
    const RECENT_TPS_WINDOW_MS = 5 * 60 * 1000
    /** How often the trailing window re-evaluates while the page is open. */
    const RECENT_TPS_TICK_MS = 5000
    /** Recent-TPS copy plus the statistics copy the replaced pill renders. */
    const RECENT_TPS_EN = {
      counts: '{turns} turns, {steps} steps',
      title: 'Session statistics',
      modelTime: 'LLM time',
      toolTime: 'Tool time',
      ttft: 'Avg time to first token (TTFT)',
      speed: 'Output speed (TPS)',
      recent: 'Last 5 min TPS',
      tps: '{tps} tok/s',
      seconds: '{seconds}s',
      minutes: '{minutes}m{seconds}s',
    }
    /** Chinese recent-TPS copy plus the replaced pill's statistics copy. */
    const RECENT_TPS_ZH = {
      counts: '{turns} 轮 {steps} 步',
      title: '会话统计',
      modelTime: '模型用时',
      toolTime: '工具调用用时',
      ttft: '首 token 平均（TTFT）',
      speed: '输出速度（TPS）',
      recent: '近 5 分钟 TPS',
      tps: '{tps} tok/s',
      seconds: '{seconds}秒',
      minutes: '{minutes}分{seconds}秒',
    }
    /** Whole-session figures the replaced pill's dialog renders. */
    const EMPTY_SESSION_STATS = {
      turns: 0,
      steps: 0,
      llmMs: 0,
      toolMs: 0,
      ttftMs: 0,
      ttftSteps: 0,
      decodeMs: 0,
      decodeTokens: 0,
    }

    /** Whether the deployment enabled the recent-TPS reading. */
    function recentTpsEnabled() {
      const config = globalThis[RECENT_TPS_CONFIG_GLOBAL]
      return !(config !== null && typeof config === 'object' && config.enabled === false)
    }

    /**
     * Decode throughput as a display number without its unit; the stock
     * statistics pills use the same ten-token cut.
     * @param value - tokens per second.
     * @returns whole tokens from ten up, one decimal below.
     */
    function formatTps(value) {
      const clamped = Math.max(0, value)
      return clamped >= 10 ? String(Math.round(clamped)) : String(Math.round(clamped * 10) / 10)
    }

    /**
     * Trailing-window decode speed over settled assistant steps. A step's
     * decode span (first token to message) is clipped to the window and its
     * provider-reported output tokens are prorated by the overlay, so each
     * step contributes the same tokens-per-second rate it shows on its own.
     * @param nodes - the Chat target's settled conversation nodes.
     * @param now - reference instant in epoch ms.
     * @param windowMs - trailing window length in ms.
     * @returns tokens per second, or null when no windowed step reports usage.
     */
    function recentTpsReading(nodes, now = Date.now(), windowMs = RECENT_TPS_WINDOW_MS) {
      if (!Array.isArray(nodes)) return null
      const since = now - windowMs
      let outputTokens = 0
      let decodeMs = 0
      for (const node of nodes) {
        if (node?.kind !== 'assistant') continue
        const timing = node.timing
        if (timing === null || typeof timing !== 'object') continue
        if (typeof timing.firstTokenTime !== 'number' || typeof timing.completedTime !== 'number') continue
        const totalMs = timing.completedTime - timing.firstTokenTime
        if (!(totalMs > 0)) continue
        const from = Math.max(timing.firstTokenTime, since)
        const to = Math.min(timing.completedTime, now)
        if (to <= from) continue
        const output = node.usage?.outputTokens
        if (typeof output !== 'number' || !Number.isFinite(output) || output < 0) continue
        const elapsed = to - from
        decodeMs += elapsed
        outputTokens += output * (elapsed / totalMs)
      }
      return decodeMs > 0 && outputTokens > 0 ? outputTokens / (decodeMs / 1000) : null
    }

    /**
     * Trailing-window decode speed over Host-projected settled samples. Each
     * sample is `[firstTokenTime, completedTime, outputTokens]`; its decode
     * span is clipped to the window and its tokens are prorated by the overlap,
     * the same fold {@link recentTpsReading} applies to Chat nodes.
     * @param samples - the `devPluginsRecentTps` projection value.
     * @param now - reference instant in epoch ms.
     * @param windowMs - trailing window length in ms.
     * @returns tokens per second, or null when no windowed sample reports usage.
     */
    function recentTpsFromSamples(samples, now = Date.now(), windowMs = RECENT_TPS_WINDOW_MS) {
      if (!Array.isArray(samples)) return null
      const since = now - windowMs
      let outputTokens = 0
      let decodeMs = 0
      for (const sample of samples) {
        if (!Array.isArray(sample)) continue
        const first = sample[0]
        const completed = sample[1]
        const output = sample[2]
        if (typeof first !== 'number' || typeof completed !== 'number' || typeof output !== 'number') continue
        const totalMs = completed - first
        if (!(totalMs > 0)) continue
        const from = Math.max(first, since)
        const to = Math.min(completed, now)
        if (to <= from) continue
        const elapsed = to - from
        decodeMs += elapsed
        outputTokens += output * (elapsed / totalMs)
      }
      return decodeMs > 0 && outputTokens > 0 ? outputTokens / (decodeMs / 1000) : null
    }

    /**
     * Fold settled Chat nodes into the whole-session figures; the stock pill's
     * fallback for an assembly without the `sessionStats` projection.
     * @param nodes - the Chat target's settled conversation nodes.
     * @returns whole-session counts and wall times.
     */
    function nodeSessionStats(nodes) {
      const stats = { ...EMPTY_SESSION_STATS }
      const turns = new Set()
      for (const node of Array.isArray(nodes) ? nodes : []) {
        if (node?.kind === 'tool-result') {
          if (typeof node.callTime === 'number' && typeof node.time === 'number') {
            stats.toolMs += Math.max(0, node.time - node.callTime)
          }
          continue
        }
        if (node?.kind !== 'assistant') continue
        turns.add(node.turn)
        stats.steps += 1
        const timing = node.timing
        if (timing === null || typeof timing !== 'object') continue
        if (typeof timing.stepStartTime === 'number' && typeof timing.completedTime === 'number') {
          stats.llmMs += Math.max(0, timing.completedTime - timing.stepStartTime)
        }
        if (typeof timing.stepStartTime === 'number' && typeof timing.firstTokenTime === 'number') {
          stats.ttftMs += Math.max(0, timing.firstTokenTime - timing.stepStartTime)
          stats.ttftSteps += 1
        }
        const output = node.usage?.outputTokens
        if (
          typeof timing.firstTokenTime === 'number'
          && typeof timing.completedTime === 'number'
          && typeof output === 'number'
          && Number.isFinite(output)
          && output >= 0
        ) {
          stats.decodeMs += Math.max(0, timing.completedTime - timing.firstTokenTime)
          stats.decodeTokens += output
        }
      }
      stats.turns = turns.size
      return stats
    }

    /**
     * Resolve the whole-session stats from the projection, falling back to the
     * settled Chat nodes.
     * @param projected - the `sessionStats` projection value, if served.
     * @param nodes - the Chat target's settled conversation nodes.
     * @returns whole-session figures.
     */
    function sessionStatsOf(projected, nodes) {
      if (projected !== null && typeof projected === 'object') return projected
      return nodeSessionStats(nodes)
    }

    /**
     * Whole-session decode speed.
     * @param stats - folded or projected whole-session figures.
     * @returns tokens per second, or null without timed tokens.
     */
    function wholeSessionSpeed(stats) {
      return stats.decodeMs > 0 && stats.decodeTokens > 0 ? stats.decodeTokens / (stats.decodeMs / 1000) : null
    }

    /**
     * Compact duration: 45.2s under a minute, 2m42s from there on.
     * @param ms - duration in milliseconds.
     * @param t - recent-TPS translate seat.
     * @returns display string.
     */
    function formatActivityDuration(ms, t) {
      const seconds = ms / 1000
      if (seconds < 60) return t('seconds', { seconds: Math.round(seconds * 10) / 10 })
      const whole = Math.round(seconds)
      return t('minutes', { minutes: Math.floor(whole / 60), seconds: whole % 60 })
    }

    /**
     * Dialog rows for the replaced pill: whole-session timings and speed, then
     * the trailing-window speed.
     * @param stats - whole-session figures.
     * @param speed - whole-session tokens per second, or null.
     * @param recent - trailing-window tokens per second, or null.
     * @param t - recent-TPS translate seat.
     * @returns ordered label/value rows.
     */
    function activityRows(stats, speed, recent, t) {
      const rows = []
      if (stats.llmMs > 0) rows.push({ label: t('modelTime'), value: formatActivityDuration(stats.llmMs, t) })
      if (stats.toolMs > 0) rows.push({ label: t('toolTime'), value: formatActivityDuration(stats.toolMs, t) })
      if (stats.ttftSteps > 0) {
        rows.push({ label: t('ttft'), value: formatActivityDuration(stats.ttftMs / stats.ttftSteps, t) })
      }
      if (speed !== null) rows.push({ label: t('speed'), value: t('tps', { tps: formatTps(speed) }) })
      if (recent !== null) rows.push({ label: t('recent'), value: t('tps', { tps: formatTps(recent) }) })
      return rows
    }

    /** Inject the replaced pill and dialog styles once per page. */
    function installRecentTpsStyle() {
      const documentRef = globalThis.document
      if (documentRef === undefined || typeof documentRef.createElement !== 'function') return
      const tagId = 'dsh-dev-plugins/activity'
      if (documentRef.querySelector?.(`style[data-plugin-css=${JSON.stringify(tagId)}]`) !== null) return
      const style = documentRef.createElement('style')
      style.dataset.plugin = 'dsh-dev-plugins'
      style.dataset.pluginCss = tagId
      style.textContent = `
.dsh-activity-anchor{display:inline-flex;min-width:0;font-size:calc(var(--dsh-content-font-size-secondary,13px) - 1px);line-height:calc(20px + var(--dsh-content-font-delta-secondary,0px))}
.dsh-activity-pill{display:inline-flex;align-items:center;gap:6px;box-sizing:border-box;max-width:100%;padding:1px 8px;border:none;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-tertiary);font:inherit;font-variant-numeric:tabular-nums;line-height:inherit;white-space:nowrap}
.dsh-activity-pill svg{width:14px;height:14px;flex:none}
button.dsh-activity-pill{cursor:pointer}
button.dsh-activity-pill[aria-expanded=true]{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}
@media (hover:hover){button.dsh-activity-pill:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}}
.dsh-activity-label{min-width:0;overflow:hidden;text-overflow:ellipsis}
.dsh-activity-sep{color:var(--dsw-alias-separator-primary);margin:0 6px}
.dsh-activity-panel{position:fixed;z-index:1100;box-sizing:border-box;width:max-content;min-width:min(300px,calc(100vw - 24px));max-width:min(440px,calc(100vw - 24px));padding:16px;border:0;border-radius:var(--dsw-radius-lg);background:var(--dsw-specific-menu);backdrop-filter:var(--dsw-menu-backdrop-filter);--dsw-elevation-stroke-color:var(--dsw-alias-border-l1);box-shadow:var(--dsw-elevation-prominent);font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);cursor:default;max-height:calc(100dvh - 12px - max(12px,var(--dsh-frame-overlay-top,12px)));overflow-x:hidden;overflow-y:auto;--dsh-scrollbar-thumb:var(--dsw-alias-scrollbar-bg-l2);--dsh-scrollbar-thumb-hover:var(--dsw-alias-scrollbar-hover-l2);position-area:none;top:max(12px,var(--dsh-frame-overlay-top,12px));bottom:max(12px,calc(anchor(top) + 8px));left:max(12px,anchor(left));right:12px;position-try-fallbacks:--dsh-activity-window,--dsh-activity-opposite,--dsh-activity-wide-opposite,--dsh-activity-tall,--dsh-activity-viewport;align-self:end;justify-self:start;height:fit-content;min-height:0;margin:0}
.dsh-activity-title{display:flex;justify-content:space-between;gap:16px;margin-bottom:8px;color:var(--dsw-alias-label-primary);font-weight:500}
.dsh-activity-rule{margin-bottom:10px;border-top:0.5px solid var(--dsw-alias-border-l2)}
.dsh-activity-title-value{font-variant-numeric:tabular-nums}
.dsh-activity-title-label{display:inline-flex;align-items:center;gap:6px;min-width:0}
.dsh-activity-title-label svg{width:14px;height:14px;flex:none}
.dsh-activity-details{display:grid;grid-template-columns:minmax(76px,auto) minmax(0,1fr);gap:6px 16px;margin:0;color:var(--dsw-alias-label-tertiary)}
.dsh-activity-details dt,.dsh-activity-details dd{min-width:0;margin:0}
.dsh-activity-details dd{color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums;text-align:right}
@position-try --dsh-activity-window{position-area:none;top:max(12px,var(--dsh-frame-overlay-top,12px));bottom:max(12px,calc(anchor(top) + 8px));left:12px;right:12px;margin:0;align-self:safe end;justify-self:safe end}
@position-try --dsh-activity-opposite{top:max(12px,calc(anchor(bottom) + 8px));bottom:12px;align-self:start}
@position-try --dsh-activity-wide-opposite{top:max(12px,calc(anchor(bottom) + 8px));bottom:12px;left:12px;right:12px;align-self:start;justify-self:safe end}
@position-try --dsh-activity-tall{position-area:none;top:max(12px,var(--dsh-frame-overlay-top,12px));bottom:12px;left:max(12px,anchor(left));right:12px;margin:0;align-self:safe start;justify-self:start}
@position-try --dsh-activity-viewport{position-area:none;inset:max(12px,var(--dsh-frame-overlay-top,12px)) 12px 12px;margin:0;align-self:safe start;justify-self:safe end}
`
      documentRef.head.appendChild(style)
    }

    /**
     * Register the recent-TPS reading. It replaces the shipped composer
     * `activity` statistics cell (the same id and order, a lower priority): the
     * pill shows the trailing-window speed and the dialog keeps the
     * whole-session rows plus one trailing-window row.
     * @param ctx - Client Cordis context.
     * @returns true when the reading was installed.
     */
    function installRecentTps(ctx) {
      if (!recentTpsEnabled()) return false
      if (typeof ctx?.inject === 'function') {
        let installed = false
        ctx.inject(['slots', 'locale'], (recentCtx) => {
          installed = installRecentTpsWith(recentCtx)
        })
        return installed
      }
      return installRecentTpsWith(ctx)
    }

    /**
     * Register the reading on a context that already carries `slots` and
     * `locale`.
     * @param ctx - Client Cordis context with the slot and locale services.
     * @returns true when the reading was installed.
     */
    function installRecentTpsWith(ctx) {
      if (typeof ctx?.slots?.inject !== 'function' || typeof ctx?.locale?.bind !== 'function') return false
      let react
      try {
        react = require('react')
      } catch {
        return false
      }
      let createPortal
      try {
        const reactDom = require('react-dom')
        if (typeof reactDom?.createPortal === 'function') createPortal = reactDom.createPortal
      } catch {
        createPortal = undefined
      }
      const h = react.createElement
      installRecentTpsStyle()
      if (typeof ctx.effect === 'function') {
        ctx.effect(
          () => ctx.locale.register(RECENT_TPS_NS, { en: RECENT_TPS_EN, zh: RECENT_TPS_ZH }),
          'dsh-dev-plugins: recent TPS dictionary',
        )
      } else {
        ctx.locale.register(RECENT_TPS_NS, { en: RECENT_TPS_EN, zh: RECENT_TPS_ZH })
      }
      const t = ctx.locale.bind(RECENT_TPS_NS)
      const EMPTY_NODES = []

      /** The replaced `activity` dock cell: counts, trailing speed, and its dialog. */
      function ActivityPill({ useChat, useProjection }) {
        const useNodes = typeof useChat === 'function' ? useChat : () => EMPTY_NODES
        const nodes = useNodes((snapshot) => snapshot?.legacy?.nodes ?? EMPTY_NODES)
        const useProjected = typeof useProjection === 'function' ? useProjection : () => undefined
        const projectedStats = useProjected('sessionStats')
        const projectedRecent = useProjected(RECENT_TPS_PROJECTION)
        const [now, setNow] = react.useState(() => Date.now())
        const [open, setOpen] = react.useState(false)
        const rootRef = react.useRef(null)
        const panelRef = react.useRef(null)
        const anchorName = react.useMemo(() => `--dsh-activity-${Math.random().toString(36).slice(2, 8)}`, [])
        react.useEffect(() => {
          const timer = setInterval(() => setNow(Date.now()), RECENT_TPS_TICK_MS)
          return () => clearInterval(timer)
        }, [])
        const stats = react.useMemo(() => sessionStatsOf(projectedStats, nodes), [projectedStats, nodes])
        const recent = Array.isArray(projectedRecent?.samples)
          ? recentTpsFromSamples(projectedRecent.samples, now)
          : recentTpsReading(nodes, now)
        react.useEffect(() => {
          if (!open) return undefined
          const documentRef = globalThis.document
          const close = (event) => {
            if (panelRef.current?.contains(event.target) === true) return
            if (rootRef.current?.contains(event.target) === true) return
            setOpen(false)
          }
          const onKey = (event) => {
            if (event.key === 'Escape') setOpen(false)
          }
          documentRef.addEventListener('pointerdown', close, true)
          documentRef.addEventListener('click', close, true)
          documentRef.addEventListener('keydown', onKey)
          return () => {
            documentRef.removeEventListener('pointerdown', close, true)
            documentRef.removeEventListener('click', close, true)
            documentRef.removeEventListener('keydown', onKey)
          }
        }, [open])
        if (stats.steps === 0) return null
        const whole = wholeSessionSpeed(stats)
        const counts = t('counts', { turns: stats.turns, steps: stats.steps })
        const recentText = recent === null ? null : t('tps', { tps: formatTps(recent) })
        const rows = activityRows(stats, whole, recent, t)
        const icon = h(
          'svg',
          { width: 14, height: 14, 'aria-hidden': 'true' },
          h('use', { href: '#dsw-icon-gauge-outline-regular' }),
        )
        // One TPS under the composer: the trailing-window reading follows the
        // counts. An empty window keeps the counts so the dialog stays reachable.
        const labelText = recentText === null ? counts : `${counts} · ${recentText}`
        const labelNode = recentText === null
          ? counts
          : h(
              react.Fragment,
              null,
              counts,
              h('span', { className: 'dsh-activity-sep', 'aria-hidden': 'true' }, '·'),
              recentText,
            )
        const anchorProps = {
          className: 'dsh-activity-anchor',
          'data-composer-stat': ACTIVITY_STAT_ID,
          style: { anchorName },
        }
        const pillChildren = [icon, h('span', { key: 'label', className: 'dsh-activity-label' }, labelNode)]
        // Without a portal there is no dialog; keep the static reading instead
        // of a button that would expand to nothing.
        if (rows.length === 0 || createPortal === undefined) {
          return h(
            'span',
            anchorProps,
            h('span', { className: 'dsh-activity-pill', title: labelText, 'aria-label': labelText }, pillChildren),
          )
        }
        const panel = open
          ? createPortal(
              h(
                'div',
                {
                  ref: panelRef,
                  className: 'dsh-activity-panel',
                  role: 'dialog',
                  'aria-label': t('title'),
                  style: { positionAnchor: anchorName },
                },
                h(
                  'div',
                  { className: 'dsh-activity-title' },
                  h('span', { className: 'dsh-activity-title-label' }, icon, t('title')),
                  h('span', { className: 'dsh-activity-title-value' }, counts),
                ),
                h('div', { className: 'dsh-activity-rule', 'aria-hidden': 'true' }),
                h(
                  'dl',
                  { className: 'dsh-activity-details' },
                  rows.flatMap((row, index) => [
                    h('dt', { key: `dt-${index}` }, row.label),
                    h('dd', { key: `dd-${index}` }, row.value),
                  ]),
                ),
              ),
              globalThis.document.body,
            )
          : null
        return h(
          'span',
          { ...anchorProps, ref: rootRef },
          h(
            'button',
            {
              type: 'button',
              className: 'dsh-activity-pill',
              'aria-haspopup': 'dialog',
              'aria-expanded': open ? 'true' : 'false',
              'aria-label': labelText,
              title: labelText,
              onClick: () => setOpen((value) => !value),
            },
            pillChildren,
          ),
          panel,
        )
      }

      ctx.slots.inject('conversation.composer.dock', () =>
        ctx.slots.register(
          {
            name: 'conversation.composer.dock',
            id: ACTIVITY_STAT_ID,
            order: 0,
            priority: ACTIVITY_STAT_PRIORITY,
            locale: RECENT_TPS_NS,
          },
          ActivityPill,
        ),
      )
      return true
    }

    /** Settings page copy. */
    const SETTINGS_EN = {
      nav: 'Dev plugins',
      title: 'Dev plugins',
      description: 'Turn the bundle features on or off, and configure the Feishu custom bot. Every switch defaults to on.',
      loading: 'Loading configuration…',
      unavailable: 'This deployment does not expose the plugin configuration.',
      readOnly: 'This deployment stores settings read-only.',
      saveFailed: 'The deployment did not accept the change.',
      reload: 'Reload page',
      reloadHint: 'Some switches change the browser half; reload the page to apply them.',
      restartHint: 'Takes effect after dsh web restarts.',
      loginPage: 'Token sign-in page',
      loginPageHint: 'Serve the launch-token form instead of the stock 401.',
      notifications: 'Browser notifications',
      notificationsHint: 'Notify when a background session finishes or needs input.',
      statsPage: 'Token usage page',
      statsPageHint: 'Add the sidebar token statistics page and its data route.',
      recentTps: 'Recent output speed',
      recentTpsHint: 'Show the past five minutes of output speed under the composer and in session statistics.',
      composerNewline: 'Enter inserts a line break',
      composerNewlineHint: 'Plain Enter starts a new line; Cmd/Ctrl+Enter still sends.',
      draftBox: 'Draft box',
      draftBoxHint: 'Add a plain-text draft box under the composer for long dictation. It bypasses the chat composer.',
      browserControl: 'Browser control',
      browserControlHint: 'Expose the Chrome extension tools through the MCP bridge.',
      feishuGroup: 'Feishu custom bot',
      feishuDescription: 'The Host sends a Feishu message for finished, failed, or waiting sessions, even while the dsh page is closed.',
      feishuWebhook: 'Webhook URL',
      feishuWebhookHint: 'Feishu custom-bot webhook URL. Empty turns Feishu messages off.',
      feishuWebhookPlaceholder: 'https://open.feishu.cn/open-apis/bot/v2/hook/…',
      feishuSecret: 'Signature secret',
      feishuSecretHint: 'Signature verification secret. Leave empty when the bot does not use signatures.',
      feishuSecretPlaceholder: 'Signature secret',
      keyRotationGroup: 'OpenDesign key rotation',
      keyRotationDescription:
        'Keep one key active, move to the next key in order when quota is exhausted, and probe cooling keys so a recovered earlier key can take over again. Rate limits never rotate, so the prompt cache stays warm.',
      keyRotationEnabled: 'Enable rotation',
      keyRotationEnabledHint:
        'Replace the Authorization header of the open-design provider with the active key.',
      keyRotationProvider: 'Provider: {provider}. Only this route is affected.',
      keyRotationCooldown: 'Exhausted-key cooldown (hours)',
      keyRotationCooldownHint:
        'A key that reports an exhausted quota stays out of rotation for this long; successful background probes can bring it back sooner.',
      keyRotationProbe: 'Availability check interval (minutes)',
      keyRotationProbeHint:
        'While keys are cooling, send a minimal completion through the provider to detect quota recovery; 0 disables checks.',
      keyRotationAccounts: 'Keys',
      keyRotationKeyName: 'Key {n}',
      keyRotationAccountsHint:
        'Order is the rotation order. A recovered earlier key can take over after a successful check.',
      keyRotationActive: 'active',
      keyRotationMissing: 'missing key',
      keyRotationCooling: 'Cooling down {time}',
      keyRotationPaste: 'Paste API key',
      keyRotationReplace: 'Paste a new key to replace the saved one',
      keyRotationAdd: 'Add key',
      keyRotationRemove: 'Remove',
      keyRotationRemoveConfirm: 'Remove {ref} from rotation? Only panel-generated keys are deleted; the baseline provider credential is kept.',
      keyRotationEmpty: 'No keys yet. Add the first key to start.',
      keyRotationStatusFailed: 'Could not read rotation status.',
      save: 'Save',
    }
    /** Chinese settings page copy. */
    const SETTINGS_ZH = {
      nav: '开发插件',
      title: '开发插件',
      description: '按需开关 bundle 的每项功能，并配置飞书机器人；所有开关默认打开。',
      loading: '正在加载配置…',
      unavailable: '本部署没有开放插件配置。',
      readOnly: '本部署的设置为只读。',
      saveFailed: '本部署没有接受这次修改。',
      reload: '刷新页面',
      reloadHint: '部分开关作用于浏览器端；刷新页面后生效。',
      restartHint: '重启 dsh web 后生效。',
      loginPage: '令牌登录页',
      loginPageHint: '未认证时展示启动令牌表单，而不是原生 401。',
      notifications: '浏览器通知',
      notificationsHint: '后台会话完成或等待输入时发送通知。',
      statsPage: 'Token 统计页',
      statsPageHint: '在侧边栏增加 Token 统计页及其数据路由。',
      recentTps: '近期输出速度',
      recentTpsHint: '在输入框下方与会话统计中显示近 5 分钟的输出速度。',
      composerNewline: '回车换行',
      composerNewlineHint: '直接回车换行；Cmd/Ctrl+Enter 仍然发送。',
      draftBox: '草稿输入框',
      draftBoxHint: '在输入框下方增加普通文本草稿框，适合长段口述；不经过聊天输入法。',
      browserControl: '浏览器控制',
      browserControlHint: '通过 MCP bridge 暴露 Chrome 扩展工具。',
      feishuGroup: '飞书机器人',
      feishuDescription: '宿主直接把完成、失败或等待输入的会话发到飞书；dsh 页面关闭时也会发送。',
      feishuWebhook: 'Webhook 地址',
      feishuWebhookHint: '飞书自定义机器人 webhook 地址；留空即关闭飞书消息。',
      feishuWebhookPlaceholder: 'https://open.feishu.cn/open-apis/bot/v2/hook/…',
      feishuSecret: '签名校验密钥',
      feishuSecretHint: '机器人「签名校验」密钥；不使用签名时留空。',
      feishuSecretPlaceholder: '签名校验密钥',
      keyRotationGroup: 'OpenDesign 密钥轮换',
      keyRotationDescription:
        '当前 key 用到额度耗尽，再按列表顺序切下一把；冷却中的 key 会定期探测，恢复后前面的 key 可以自动切回。限流不切，避免打断提示缓存。',
      keyRotationEnabled: '启用轮换',
      keyRotationEnabledHint: '把 open-design provider 的 Authorization 头替换成当前 key。',
      keyRotationProvider: 'Provider：{provider}，只影响这一条路由。',
      keyRotationCooldown: '耗尽后冷却（小时）',
      keyRotationCooldownHint: 'key 报额度耗尽后，这段时间内不参与轮换；后台探测成功可以提前恢复。',
      keyRotationProbe: '可用性检查间隔（分钟）',
      keyRotationProbeHint: '有 key 冷却时，定期发一个极小请求探测额度是否恢复；0 关闭探测。',
      keyRotationAccounts: '密钥列表',
      keyRotationKeyName: '密钥 {n}',
      keyRotationAccountsHint: '顺序就是轮换顺序；恢复的前面 key 通过检查后可以自动切回。',
      keyRotationActive: '当前',
      keyRotationMissing: '未保存 key',
      keyRotationCooling: '冷却中，{time}',
      keyRotationPaste: '粘贴 API key',
      keyRotationReplace: '粘贴新 key 以替换已保存的值',
      keyRotationAdd: '添加 key',
      keyRotationRemove: '移除',
      keyRotationRemoveConfirm: '从轮换中移除 {ref}？只删除面板生成的 key；baseline provider 凭据会保留。',
      keyRotationEmpty: '还没有 key，先添加第一把。',
      keyRotationStatusFailed: '读取轮换状态失败。',
      save: '保存',
    }
    /** One switch per feature; field names match the Host config schema. */
    const SETTINGS_FEATURES = [
      { field: 'loginPage', label: 'loginPage', hint: 'loginPageHint' },
      { field: 'notifications', label: 'notifications', hint: 'notificationsHint' },
      { field: 'statsPage', label: 'statsPage', hint: 'statsPageHint' },
      { field: 'recentTps', label: 'recentTps', hint: 'recentTpsHint' },
      { field: 'composerNewline', label: 'composerNewline', hint: 'composerNewlineHint' },
      { field: 'draftBox', label: 'draftBox', hint: 'draftBoxHint' },
      { field: 'browserControl', label: 'browserControl', hint: 'browserControlHint', restart: true },
    ]
    /** Feishu text settings; the Host applies them live, without a reload. */
    const SETTINGS_TEXT_FIELDS = [
      {
        field: 'feishuWebhook',
        label: 'feishuWebhook',
        hint: 'feishuWebhookHint',
        placeholder: 'feishuWebhookPlaceholder',
      },
      {
        field: 'feishuSecret',
        label: 'feishuSecret',
        hint: 'feishuSecretHint',
        placeholder: 'feishuSecretPlaceholder',
        secret: true,
      },
    ]

    /** Human-readable countdown for a cooldown timestamp. */
    function formatRemaining(ms) {
      if (!Number.isFinite(ms) || ms <= 0) return '0m'
      const minutes = Math.ceil(ms / 60000)
      const hours = Math.floor(minutes / 60)
      return hours > 0 ? `${hours}h ${minutes % 60}m` : `${minutes}m`
    }

    /** Next unused credential reference for a new account row. */
    function nextKeyRef(accounts) {
      const refs = new Set(accounts.map((account) => account.ref))
      if (!refs.has(KEY_ROTATION_PRIMARY_REF)) return KEY_ROTATION_PRIMARY_REF
      for (let index = 2; index < 1000; index += 1) {
        const ref = `${KEY_ROTATION_PRIMARY_REF}_${index}`
        if (!refs.has(ref)) return ref
      }
      return `${KEY_ROTATION_PRIMARY_REF}_${Date.now()}`
    }

    /** Inject the settings stylesheet once per page. */
    function installSettingsStyle() {
      const documentRef = globalThis.document
      if (documentRef === undefined || typeof documentRef.createElement !== 'function') return
      const tagId = 'dsh-dev-plugins/settings'
      if (documentRef.querySelector?.(`style[data-plugin-css=${JSON.stringify(tagId)}]`) !== null) return
      const style = documentRef.createElement('style')
      style.dataset.plugin = 'dsh-dev-plugins'
      style.dataset.pluginCss = tagId
      style.textContent = `
.dsh-settings-root{display:flex;flex-direction:column;gap:16px;max-width:640px;color:var(--dsw-alias-label-primary,#e8e8ea)}
.dsh-settings-title{margin:0;font-size:18px;font-weight:600}
.dsh-settings-description{margin:0;color:var(--dsw-alias-label-tertiary,#8b8d98);font-size:13px;line-height:1.5}
.dsh-settings-list{display:flex;flex-direction:column;gap:8px}
.dsh-settings-row{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;padding:12px 14px;border:1px solid var(--dsw-alias-border-l2,#2a2c33);border-radius:12px;background:var(--dsw-alias-bg-layer-1,#14151a)}
.dsh-settings-text{display:flex;flex:1;flex-direction:column;gap:4px;min-width:0}
.dsh-settings-label{font-size:13px;font-weight:500}
.dsh-settings-hint{margin:0;color:var(--dsw-alias-label-tertiary,#8b8d98);font-size:12px;line-height:1.5}
.dsh-settings-restart{color:var(--dsw-alias-state-warn-label,#e6b450);font-size:11px}
.dsh-settings-group{display:flex;flex-direction:column;gap:8px}
.dsh-settings-subtitle{margin:4px 0 0;font-size:14px;font-weight:600}
.dsh-settings-input-row{display:flex;gap:8px;margin-top:8px}
.dsh-settings-input{box-sizing:border-box;flex:1;min-width:0;padding:7px 9px;border:1px solid var(--dsw-alias-border-l3,#3a3c44);border-radius:8px;background:var(--dsw-alias-bg-layer-2,#232324);color:inherit;font:inherit;font-size:12px}
.dsh-settings-input:focus{outline:none;border-color:var(--dsw-alias-state-business-primary,#4d6bfe)}
.dsh-settings-input:disabled{opacity:.6}
.dsh-settings-save{flex:none;border:1px solid var(--dsw-alias-border-l3,#3a3c44);border-radius:8px;padding:0 12px;background:var(--dsw-alias-bg-layer-3,#2a2c33);color:inherit;font:inherit;font-size:12px;cursor:pointer}
.dsh-settings-save:disabled{opacity:.5;cursor:default}
.dsh-settings-switch{position:relative;flex:none;width:36px;height:20px;margin-top:2px;padding:0;border:1px solid var(--dsw-alias-border-l3,#3a3c44);border-radius:999px;background:var(--dsw-alias-bg-layer-3,#2a2c33);cursor:pointer}
.dsh-settings-switch:after{content:"";position:absolute;top:2px;left:2px;width:14px;height:14px;border-radius:50%;background:#fff;transition:transform .12s ease}
.dsh-settings-switch[data-active=true]{border-color:transparent;background:var(--dsw-alias-state-business-primary,#4d6bfe)}
.dsh-settings-switch[data-active=true]:after{transform:translateX(16px)}
.dsh-settings-switch:disabled{opacity:.5;cursor:default}
.dsh-settings-banner{display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px;padding:10px 12px;border:1px solid var(--dsw-alias-border-l2,#2a2c33);border-radius:10px;background:var(--dsw-alias-bg-layer-2,#232324);color:var(--dsw-alias-label-secondary,#a5a7b0);font-size:12px}
.dsh-settings-banner button{border:0;border-radius:7px;padding:5px 10px;background:var(--dsw-alias-state-business-primary,#4d6bfe);color:#fff;font:inherit;font-size:12px;cursor:pointer}
.dsh-settings-state{padding:24px 0;color:var(--dsw-alias-label-tertiary,#8b8d98);font-size:13px}
.dsh-settings-error{color:var(--dsw-alias-state-error-primary,#ff8a8a);font-size:12px}
.dsh-key-rotation-head{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.dsh-key-rotation-badge{border-radius:999px;padding:1px 7px;background:var(--dsw-alias-state-success-primary,#3ba55d);color:#fff;font-size:11px;line-height:16px}
.dsh-key-rotation-missing{color:var(--dsw-alias-state-error-primary,#ff8a8a);font-size:11px;line-height:16px}
.dsh-key-rotation-ref{color:var(--dsw-alias-label-tertiary,#8b8d98);font-family:var(--ds-font-family-code,ui-monospace,monospace);font-size:11px;overflow-wrap:anywhere}
.dsh-key-rotation-actions{display:flex;flex:none;align-items:flex-start;gap:4px}
.dsh-key-rotation-actions .dsh-settings-save{height:28px;padding:0 8px}
.dsh-key-rotation-remove{color:var(--dsw-alias-state-error-primary,#ff8a8a)}
.dsh-key-rotation-hours{flex:none;width:88px}
`
      documentRef.head.appendChild(style)
    }

    /**
     * Register the settings section that toggles every bundle feature. Writes go
     * through the Host configuration form, so they persist in the profile patch.
     * @param ctx - Client Cordis context.
     * @returns true when the section was registered.
     */
    function installSettingsPanel(ctx) {
      if (typeof ctx?.inject === 'function') {
        let installed = false
        ctx.inject(['slots', 'locale', 'configForms'], (settingsCtx) => {
          installed = installSettingsPanelWith(settingsCtx)
        })
        return installed
      }
      return installSettingsPanelWith(ctx)
    }

    /**
     * Register the settings section on a context that already carries `slots`,
     * `locale`, and `configForms`.
     * @param ctx - Client Cordis context with the slot, locale, and form services.
     * @returns true when the section was registered.
     */
    function installSettingsPanelWith(ctx) {
      if (typeof ctx?.slots?.inject !== 'function') return false
      if (typeof ctx?.locale?.register !== 'function' || typeof ctx?.locale?.bind !== 'function') return false
      const form = ctx.configForms?.get?.(SETTINGS_SECTION_ID)
      if (form === undefined || form === null) return false
      let react
      try {
        react = require('react')
      } catch {
        return false
      }
      const h = react.createElement
      installSettingsStyle()
      if (typeof ctx.effect === 'function') {
        ctx.effect(() => ctx.locale.register(SETTINGS_NS, { en: SETTINGS_EN, zh: SETTINGS_ZH }), 'dsh-dev-plugins: settings dictionaries')
      } else {
        ctx.locale.register(SETTINGS_NS, { en: SETTINGS_EN, zh: SETTINGS_ZH })
      }
      const t = ctx.locale.bind(SETTINGS_NS)
      /** Stable form readers so the fallback subscription hook cannot loop. */
      const subscribeForm = (listener) => form.subscribe(listener)
      const readForm = () => form.getSnapshot()
      /** React 18+ has useSyncExternalStore; older hosts fall back to an effect. */
      const useFormSnapshot =
        typeof react.useSyncExternalStore === 'function'
          ? react.useSyncExternalStore
          : (subscribe, getSnapshot) => {
              const [value, setValue] = react.useState(getSnapshot)
              react.useEffect(() => subscribe(() => setValue(getSnapshot())), [subscribe, getSnapshot])
              return value
            }

      /** The feature-switch page registered into the `settings.section` list. */
      function SettingsPage({ t: translate }) {
        const text = typeof translate === 'function' ? translate : t
        const snapshot = useFormSnapshot(subscribeForm, readForm)
        const [busy, setBusy] = react.useState('')
        const [failed, setFailed] = react.useState(false)
        const [reloadNeeded, setReloadNeeded] = react.useState(false)
        /** Unsaved Feishu text-field values, keyed by config field. */
        const [drafts, setDrafts] = react.useState({})
        /** Key-rotation status, draft keys, and in-flight marker. */
        const [rotation, setRotation] = react.useState({ status: 'loading', data: null })
        const [rotationReload, setRotationReload] = react.useState(0)
        const [rotationBusy, setRotationBusy] = react.useState('')
        const [rotationFailed, setRotationFailed] = react.useState(false)
        const [rotationDrafts, setRotationDrafts] = react.useState({})
        const [cooldownDraft, setCooldownDraft] = react.useState('')
        const [probeDraft, setProbeDraft] = react.useState('')
        const value = snapshot.value ?? {}
        const writable = snapshot.status === 'ready' && snapshot.writable === true

        react.useEffect(() => {
          let cancelled = false
          const controller = new AbortController()
          const load = () => {
            if (typeof globalThis.fetch !== 'function') {
              if (!cancelled) setRotation({ status: 'error', data: null })
              return
            }
            const base = globalThis.document?.baseURI ?? globalThis.location?.href ?? '/'
            const url = new URL(KEY_ROTATION_STATUS_PATH, base)
            globalThis
              .fetch(url, { credentials: 'same-origin', cache: 'no-store', signal: controller.signal })
              .then((response) => {
                if (!response.ok) throw new Error(`${response.status} ${response.statusText}`)
                return response.json()
              })
              .then((data) => {
                if (!cancelled) setRotation({ status: 'ready', data })
              })
              .catch((error) => {
                if (!cancelled && error?.name !== 'AbortError') setRotation({ status: 'error', data: null })
              })
          }
          load()
          const timer = globalThis.setInterval?.(load, KEY_ROTATION_POLL_MS)
          return () => {
            cancelled = true
            controller.abort()
            if (timer !== undefined) globalThis.clearInterval?.(timer)
          }
        }, [rotationReload])

        const rotationEnabled = value.keyRotationEnabled === true
        const rotationProvider =
          typeof value.keyRotationProvider === 'string' && value.keyRotationProvider.trim() !== ''
            ? value.keyRotationProvider.trim()
            : 'open-design'
        const rotationCooldown =
          typeof value.keyRotationCooldownHours === 'number' && Number.isFinite(value.keyRotationCooldownHours)
            ? value.keyRotationCooldownHours
            : 5
        const rotationProbe =
          typeof value.keyRotationProbeMinutes === 'number' && Number.isFinite(value.keyRotationProbeMinutes)
            ? value.keyRotationProbeMinutes
            : 5
        const rotationAccounts = Array.isArray(value.keyRotationAccounts)
          ? value.keyRotationAccounts.filter((account) => account !== null && typeof account === 'object' && typeof account.ref === 'string')
          : []
        const rotationStatus = rotation.status === 'ready' && rotation.data !== null ? rotation.data : undefined
        const rotationByRef = new Map((rotationStatus?.accounts ?? []).map((account) => [account.ref, account]))

        /** Write one rotation config field through the settings form. */
        async function writeRotationField(field, next) {
          if (!writable || rotationBusy !== '') return false
          setRotationBusy(field)
          setRotationFailed(false)
          try {
            const accepted = await form.set(field, next)
            if (!accepted) {
              setRotationFailed(true)
              return false
            }
            setRotationReload((count) => count + 1)
            return true
          } catch {
            setRotationFailed(true)
            return false
          } finally {
            setRotationBusy('')
          }
        }

        /** Append one unused credential reference to the rotation. */
        async function addRotationAccount() {
          const ref = nextKeyRef(rotationAccounts)
          if (rotationAccounts.some((account) => account.ref === ref)) return
          await writeRotationField('keyRotationAccounts', [...rotationAccounts, { ref, label: '' }])
        }

        /** Remove one row, deleting its stored key unless it is the provider key. */
        async function removeRotationAccount(ref) {
          if (typeof globalThis.confirm === 'function') {
            const message = text('keyRotationRemoveConfirm').replace('{ref}', ref)
            if (!globalThis.confirm(message)) return
          }
          const next = rotationAccounts.filter((account) => account.ref !== ref)
          const saved = await writeRotationField('keyRotationAccounts', next)
          // Only delete references this panel generates; a hand-configured
          // provider key must survive its row being removed from rotation.
          if (!saved || !generatedKeyRef(ref)) return
          try {
            await ctx.remote?.credentials?.unset?.(ref)
          } catch {
            /* the row is gone from rotation even if the credential removal failed */
          }
          setRotationReload((count) => count + 1)
        }

        /** Move one row up or down; order is the rotation order. */
        async function moveRotationAccount(index, delta) {
          const target = index + delta
          if (target < 0 || target >= rotationAccounts.length) return
          const next = [...rotationAccounts]
          const moved = next[index]
          next[index] = next[target]
          next[target] = moved
          await writeRotationField('keyRotationAccounts', next)
        }

        /** Store one pasted key in the credential service, never in config. */
        async function saveRotationKey(ref) {
          const draft = rotationDrafts[ref]
          if (typeof draft !== 'string' || draft.trim() === '') return
          if (typeof ctx.remote?.credentials?.set !== 'function') {
            setRotationFailed(true)
            return
          }
          setRotationBusy(ref)
          setRotationFailed(false)
          try {
            const response = await ctx.remote.credentials.set(ref, draft.trim())
            if (response?.ok === false) {
              setRotationFailed(true)
              return
            }
            setRotationDrafts((previous) => {
              const next = { ...previous }
              delete next[ref]
              return next
            })
            setRotationReload((count) => count + 1)
          } catch {
            setRotationFailed(true)
          } finally {
            setRotationBusy('')
          }
        }

        /** Persist the cooldown field on blur or Enter. */
        async function saveRotationCooldown() {
          const raw = cooldownDraft.trim()
          if (raw === '') return
          const hours = Number(raw)
          if (!Number.isFinite(hours) || hours < 0 || hours > 720) {
            setCooldownDraft('')
            setRotationFailed(true)
            return
          }
          if (hours === rotationCooldown) {
            setCooldownDraft('')
            return
          }
          if (await writeRotationField('keyRotationCooldownHours', hours)) setCooldownDraft('')
        }

        /** Persist the probe interval field on blur or Enter. */
        async function saveRotationProbe() {
          const raw = probeDraft.trim()
          if (raw === '') return
          const minutes = Number(raw)
          if (!Number.isFinite(minutes) || minutes < 0 || minutes > 720) {
            setProbeDraft('')
            setRotationFailed(true)
            return
          }
          if (minutes === rotationProbe) {
            setProbeDraft('')
            return
          }
          if (await writeRotationField('keyRotationProbeMinutes', minutes)) setProbeDraft('')
        }

        /** Write one switch and remember that the browser half needs a reload. */
        async function toggle(field) {
          if (!writable || busy !== '') return
          const current = value[field] !== false
          setBusy(field)
          setFailed(false)
          try {
            const accepted = await form.set(field, !current)
            if (accepted) setReloadNeeded(true)
            else setFailed(true)
          } catch {
            setFailed(true)
          } finally {
            setBusy('')
          }
        }

        /** Write one Feishu text field. The Host applies it live. */
        async function saveText(field) {
          if (!writable || busy !== '') return
          const saved = typeof value[field] === 'string' ? value[field] : ''
          const next = drafts[field] === undefined ? saved : drafts[field]
          if (next === saved) return
          setBusy(field)
          setFailed(false)
          try {
            const accepted = await form.set(field, next)
            if (accepted) {
              const remaining = { ...drafts }
              delete remaining[field]
              setDrafts(remaining)
            } else {
              setFailed(true)
            }
          } catch {
            setFailed(true)
          } finally {
            setBusy('')
          }
        }

        const rows = SETTINGS_FEATURES.map((feature) => {
          const checked = value[feature.field] !== false
          return h(
            'div',
            { className: 'dsh-settings-row', key: feature.field },
            h(
              'div',
              { className: 'dsh-settings-text' },
              h('span', { className: 'dsh-settings-label' }, text(feature.label)),
              h('p', { className: 'dsh-settings-hint' }, text(feature.hint)),
              feature.restart === true ? h('span', { className: 'dsh-settings-restart' }, text('restartHint')) : null,
            ),
            h('button', {
              type: 'button',
              role: 'switch',
              className: 'dsh-settings-switch',
              'data-active': checked ? 'true' : 'false',
              'aria-checked': checked ? 'true' : 'false',
              'aria-label': text(feature.label),
              disabled: !writable || busy !== '',
              onClick: () => {
                void toggle(feature.field)
              },
            }),
          )
        })

        const textRows = SETTINGS_TEXT_FIELDS.map((feature) => {
          const saved = typeof value[feature.field] === 'string' ? value[feature.field] : ''
          const draft = drafts[feature.field]
          const current = draft === undefined ? saved : draft
          const changed = draft !== undefined && draft !== saved
          return h(
            'div',
            { className: 'dsh-settings-row', key: feature.field },
            h(
              'div',
              { className: 'dsh-settings-text' },
              h('span', { className: 'dsh-settings-label' }, text(feature.label)),
              h('p', { className: 'dsh-settings-hint' }, text(feature.hint)),
              h(
                'div',
                { className: 'dsh-settings-input-row' },
                h('input', {
                  type: feature.secret === true ? 'password' : 'text',
                  className: 'dsh-settings-input',
                  value: current,
                  placeholder: text(feature.placeholder),
                  autoComplete: feature.secret === true ? 'new-password' : 'off',
                  spellCheck: false,
                  disabled: !writable || busy !== '',
                  onChange: (event) => {
                    setDrafts({ ...drafts, [feature.field]: event.target.value })
                  },
                  onKeyDown: (event) => {
                    if (event.key !== 'Enter') return
                    event.preventDefault()
                    void saveText(feature.field)
                  },
                }),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-settings-save',
                    disabled: !writable || busy !== '' || !changed,
                    onClick: () => {
                      void saveText(feature.field)
                    },
                  },
                  text('save'),
                ),
              ),
            ),
          )
        })

        const rotationRows = rotationAccounts.map((account, index) => {
          const status = rotationByRef.get(account.ref)
          const active = status?.active === true || rotationStatus?.activeRef === account.ref
          const configured = status === undefined ? undefined : status.configured === true
          const cooling = typeof status?.coolingUntil === 'number' ? status.coolingUntil - Date.now() : 0
          const draft = rotationDrafts[account.ref]
          const title =
            typeof account.label === 'string' && account.label !== ''
              ? account.label
              : text('keyRotationKeyName').replace('{n}', String(index + 1))
          return h(
            'div',
            { className: 'dsh-settings-row', key: account.ref },
            h(
              'div',
              { className: 'dsh-settings-text' },
              h(
                'div',
                { className: 'dsh-key-rotation-head' },
                h('span', { className: 'dsh-settings-label' }, title),
                active ? h('span', { className: 'dsh-key-rotation-badge' }, text('keyRotationActive')) : null,
                configured === false
                  ? h('span', { className: 'dsh-key-rotation-missing' }, text('keyRotationMissing'))
                  : null,
              ),
              h('code', { className: 'dsh-key-rotation-ref' }, account.ref),
              cooling > 0
                ? h(
                    'p',
                    { className: 'dsh-settings-hint' },
                    text('keyRotationCooling').replace('{time}', formatRemaining(cooling)),
                  )
                : null,
              h(
                'div',
                { className: 'dsh-settings-input-row' },
                h('input', {
                  type: 'password',
                  className: 'dsh-settings-input',
                  value: draft ?? '',
                  placeholder: configured === true ? text('keyRotationReplace') : text('keyRotationPaste'),
                  autoComplete: 'new-password',
                  spellCheck: false,
                  'aria-label': title,
                  disabled: !writable || rotationBusy !== '',
                  onChange: (event) => {
                    setRotationDrafts({ ...rotationDrafts, [account.ref]: event.target.value })
                  },
                  onKeyDown: (event) => {
                    if (event.key !== 'Enter') return
                    event.preventDefault()
                    void saveRotationKey(account.ref)
                  },
                }),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-settings-save',
                    disabled: !writable || rotationBusy !== '' || (draft ?? '').trim() === '',
                    onClick: () => {
                      void saveRotationKey(account.ref)
                    },
                  },
                  text('save'),
                ),
              ),
            ),
            h(
              'div',
              { className: 'dsh-key-rotation-actions' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'dsh-settings-save',
                  'aria-label': 'up',
                  disabled: !writable || rotationBusy !== '' || index === 0,
                  onClick: () => {
                    void moveRotationAccount(index, -1)
                  },
                },
                '↑',
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'dsh-settings-save',
                  'aria-label': 'down',
                  disabled: !writable || rotationBusy !== '' || index === rotationAccounts.length - 1,
                  onClick: () => {
                    void moveRotationAccount(index, 1)
                  },
                },
                '↓',
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'dsh-settings-save dsh-key-rotation-remove',
                  disabled: !writable || rotationBusy !== '',
                  onClick: () => {
                    void removeRotationAccount(account.ref)
                  },
                },
                text('keyRotationRemove'),
              ),
            ),
          )
        })

        const rotationGroup = h(
          'div',
          { className: 'dsh-settings-group' },
          h('h3', { className: 'dsh-settings-subtitle' }, text('keyRotationGroup')),
          h('p', { className: 'dsh-settings-description' }, text('keyRotationDescription')),
          h(
            'div',
            { className: 'dsh-settings-row' },
            h(
              'div',
              { className: 'dsh-settings-text' },
              h('span', { className: 'dsh-settings-label' }, text('keyRotationEnabled')),
              h('p', { className: 'dsh-settings-hint' }, text('keyRotationEnabledHint')),
            ),
            h('button', {
              type: 'button',
              role: 'switch',
              className: 'dsh-settings-switch',
              'data-active': rotationEnabled ? 'true' : 'false',
              'aria-checked': rotationEnabled ? 'true' : 'false',
              'aria-label': text('keyRotationEnabled'),
              disabled: !writable || rotationBusy !== '',
              onClick: () => {
                void writeRotationField('keyRotationEnabled', !rotationEnabled)
              },
            }),
          ),
          h(
            'p',
            { className: 'dsh-settings-hint' },
            text('keyRotationProvider').replace('{provider}', rotationProvider),
          ),
          h(
            'div',
            { className: 'dsh-settings-row' },
            h(
              'div',
              { className: 'dsh-settings-text' },
              h('span', { className: 'dsh-settings-label' }, text('keyRotationCooldown')),
              h('p', { className: 'dsh-settings-hint' }, text('keyRotationCooldownHint')),
            ),
            h('input', {
              type: 'number',
              min: 0,
              max: 720,
              step: 1,
              className: 'dsh-settings-input dsh-key-rotation-hours',
              value: cooldownDraft !== '' ? cooldownDraft : String(rotationCooldown),
              'aria-label': text('keyRotationCooldown'),
              disabled: !writable || rotationBusy !== '',
              onChange: (event) => {
                setCooldownDraft(event.target.value)
              },
              onBlur: () => {
                void saveRotationCooldown()
              },
              onKeyDown: (event) => {
                if (event.key !== 'Enter') return
                event.preventDefault()
                void saveRotationCooldown()
              },
            }),
          ),
          h(
            'div',
            { className: 'dsh-settings-row' },
            h(
              'div',
              { className: 'dsh-settings-text' },
              h('span', { className: 'dsh-settings-label' }, text('keyRotationProbe')),
              h('p', { className: 'dsh-settings-hint' }, text('keyRotationProbeHint')),
            ),
            h('input', {
              type: 'number',
              min: 0,
              max: 720,
              step: 1,
              className: 'dsh-settings-input dsh-key-rotation-hours',
              value: probeDraft !== '' ? probeDraft : String(rotationProbe),
              'aria-label': text('keyRotationProbe'),
              disabled: !writable || rotationBusy !== '',
              onChange: (event) => {
                setProbeDraft(event.target.value)
              },
              onBlur: () => {
                void saveRotationProbe()
              },
              onKeyDown: (event) => {
                if (event.key !== 'Enter') return
                event.preventDefault()
                void saveRotationProbe()
              },
            }),
          ),
          h('p', { className: 'dsh-settings-hint' }, text('keyRotationAccountsHint')),
          rotationRows.length === 0
            ? h('p', { className: 'dsh-settings-hint' }, text('keyRotationEmpty'))
            : h('div', { className: 'dsh-settings-list' }, rotationRows),
          h(
            'div',
            { className: 'dsh-settings-input-row' },
            h(
              'button',
              {
                type: 'button',
                className: 'dsh-settings-save',
                disabled: !writable || rotationBusy !== '',
                onClick: () => {
                  void addRotationAccount()
                },
              },
              text('keyRotationAdd'),
            ),
          ),
          rotation.status === 'error'
            ? h('p', { className: 'dsh-settings-hint' }, text('keyRotationStatusFailed'))
            : null,
          rotationFailed ? h('p', { className: 'dsh-settings-error' }, text('saveFailed')) : null,
        )
        return h(
          'div',
          { className: 'dsh-settings-root' },
          h('h2', { className: 'dsh-settings-title' }, text('title')),
          h('p', { className: 'dsh-settings-description' }, text('description')),
          snapshot.status === 'loading' ? h('div', { className: 'dsh-settings-state' }, text('loading')) : null,
          snapshot.status === 'unavailable' ? h('div', { className: 'dsh-settings-state' }, text('unavailable')) : null,
          snapshot.status === 'ready' ? h('div', { className: 'dsh-settings-list' }, rows) : null,
          snapshot.status === 'ready'
            ? h(
                'div',
                { className: 'dsh-settings-group' },
                h('h3', { className: 'dsh-settings-subtitle' }, text('feishuGroup')),
                h('p', { className: 'dsh-settings-description' }, text('feishuDescription')),
                h('div', { className: 'dsh-settings-list' }, textRows),
              )
            : null,
          snapshot.status === 'ready' ? rotationGroup : null,
          snapshot.status === 'ready' && snapshot.writable !== true
            ? h('p', { className: 'dsh-settings-hint' }, text('readOnly'))
            : null,
          failed ? h('p', { className: 'dsh-settings-error' }, text('saveFailed')) : null,
          reloadNeeded
            ? h(
                'div',
                { className: 'dsh-settings-banner' },
                h('span', null, text('reloadHint')),
                h(
                  'button',
                  {
                    type: 'button',
                    onClick: () => {
                      globalThis.location?.reload?.()
                    },
                  },
                  text('reload'),
                ),
              )
            : null,
        )
      }

      /** Register the page now, or once the Host serves the settings namespace. */
      function registerSection() {
        return ctx.slots.inject('settings.section', () =>
          ctx.slots.register(
            {
              name: 'settings.section',
              id: SETTINGS_SECTION_ID,
              order: 40,
              label: () => t('nav'),
              locale: SETTINGS_NS,
            },
            SettingsPage,
          ),
        )
      }
      const install = () => {
        if (typeof ctx.configForms?.whileServed === 'function') {
          return ctx.configForms.whileServed([SETTINGS_SECTION_ID], registerSection)
        }
        return registerSection()
      }
      if (typeof ctx.effect === 'function') ctx.effect(install, 'dsh-dev-plugins: settings page')
      else install()
      return true
    }

    /** The browser Notification constructor, when the context exposes it. */
    function notificationApi() {
      return typeof globalThis.Notification === 'function' ? globalThis.Notification : undefined
    }

    /**
     * Resolve the Workspace navigation capability used by notification clicks,
     * so a click opens the notified Session instead of only closing the
     * notification.
     * @param ctx - Client Cordis context.
     */
    function installSessionOpener(ctx) {
      openNotifiedSession = undefined
      const capture = (uiWorkspace) => {
        if (uiWorkspace !== null && typeof uiWorkspace === 'object' && typeof uiWorkspace.openSession === 'function') {
          openNotifiedSession = (sessionId) => uiWorkspace.openSession(sessionId)
          // A worker click can arrive before the Workspace capability resolves;
          // replay the newest one now instead of dropping it.
          if (pendingNotifiedSession !== undefined) {
            const sessionId = pendingNotifiedSession
            pendingNotifiedSession = undefined
            try {
              openNotifiedSession(sessionId)
            } catch {
              /* navigation can be refused while a page is tearing down */
            }
          }
        }
      }
      try {
        capture(ctx.get?.('uiWorkspace'))
      } catch {
        /* the service may arrive after this plugin */
      }
      if (openNotifiedSession === undefined && typeof ctx.inject === 'function') {
        ctx.inject(['uiWorkspace'], (workspaceCtx) => {
          try {
            capture(workspaceCtx.uiWorkspace)
          } catch {
            /* leave notification clicks as close-only */
          }
        })
      }
      if (openNotifiedSession !== undefined && typeof ctx.effect === 'function') {
        ctx.effect(
          () => () => {
            openNotifiedSession = undefined
            pendingNotifiedSession = undefined
          },
          'dsh-dev-plugins: notified session opener',
        )
      }
    }

    /** The browser's service-worker container, when the page exposes one. */
    function serviceWorkerContainer() {
      const container = globalThis.navigator === undefined ? undefined : globalThis.navigator.serviceWorker
      return container !== null && typeof container === 'object' ? container : undefined
    }

    /** Open the notified Session reported by a worker click. */
    function openFromWorker(event) {
      const data = event === null || typeof event !== 'object' ? undefined : event.data
      if (data === null || typeof data !== 'object' || data.type !== WORKER_OPEN_MESSAGE) return
      if (typeof data.sessionId !== 'string' || data.sessionId === '') return
      if (openNotifiedSession === undefined) {
        // Keep the newest request until `uiWorkspace` resolves.
        pendingNotifiedSession = data.sessionId
        return
      }
      try {
        openNotifiedSession(data.sessionId)
      } catch {
        /* navigation can be refused while a page is tearing down */
      }
    }

    /**
     * Register the notification service worker.
     *
     * Chrome does not always deliver a page notification's click back to the
     * page: once it drops the source document it opens the page URL in a new
     * tab, so `Notification.onclick` never runs. A worker notification survives
     * that; its `notificationclick` handler focuses an existing tab and posts
     * the Session id here, so a click returns to the open page.
     * @returns disposer that stops listening for worker messages.
     */
    function installNotificationWorker() {
      notificationWorker = undefined
      postedWorkerView = undefined
      postedWorkerViewAt = 0
      const container = serviceWorkerContainer()
      if (container === undefined || typeof container.register !== 'function') return () => {}
      const base = globalThis.document?.baseURI ?? globalThis.location?.href
      if (typeof base !== 'string' || base === '') return () => {}
      let scriptUrl
      let scopeUrl
      try {
        scriptUrl = new URL(NOTIFICATION_WORKER_PATH, base)
        scopeUrl = new URL('./', base)
      } catch {
        return () => {}
      }
      const listening = (event) => {
        openFromWorker(event)
      }
      if (typeof container.addEventListener === 'function') container.addEventListener('message', listening)
      const adopt = (registration) => {
        if (registration !== undefined && registration !== null) notificationWorker = registration
      }
      try {
        const pending = container.register(scriptUrl.href, { scope: scopeUrl.href })
        if (pending !== null && typeof pending.then === 'function') pending.then(adopt).catch(() => {})
      } catch {
        /* keep the page notification path */
      }
      if (typeof container.ready?.then === 'function') container.ready.then(adopt).catch(() => {})
      return () => {
        notificationWorker = undefined
        postedWorkerView = undefined
        postedWorkerViewAt = 0
        if (typeof container.removeEventListener === 'function') container.removeEventListener('message', listening)
      }
    }

    /** Publish this tab's main Session to the notification worker. */
    function postWorkerView(sessionId, focused) {
      const target = serviceWorkerContainer()?.controller ?? notificationWorker?.active
      if (target === undefined || target === null || typeof target.postMessage !== 'function') return
      const state = `${sessionId ?? ''}|${focused === true}`
      const now = Date.now()
      // A worker restarts without warning and loses its tab table, so an
      // unchanged view is re-posted periodically; a change posts immediately.
      if (state === postedWorkerView && now - postedWorkerViewAt < WORKER_VIEW_REFRESH_MS) return
      postedWorkerView = state
      postedWorkerViewAt = now
      try {
        target.postMessage({ type: WORKER_VIEW_MESSAGE, sessionId: sessionId ?? null, focused: focused === true })
      } catch {
        postedWorkerView = undefined
      }
    }

    /** Ask for notification permission on the first user gesture. */
    function armPermissionRequest(api) {
      if (api === undefined || api.permission !== 'default') return
      if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return
      let asked = false
      const ask = () => {
        if (asked) return
        asked = true
        try {
          const result = api.requestPermission()
          if (result !== undefined && typeof result.catch === 'function') result.catch(() => {})
        } catch {
          /* the browser may reject the request outside a user gesture */
        }
      }
      document.addEventListener('pointerdown', ask, { capture: true, once: true })
      document.addEventListener('keydown', ask, { capture: true, once: true })
    }

    /** Only notify while the tab is hidden or the window lost focus. */
    function pageNeedsAttention() {
      if (typeof document === 'undefined') return false
      if (document.visibilityState !== undefined && document.visibilityState !== 'visible') return true
      if (typeof document.hasFocus === 'function') return !document.hasFocus()
      return false
    }

    function localized() {
      const language = globalThis.navigator === undefined ? '' : String(globalThis.navigator.language ?? '')
      return language.toLowerCase().startsWith('zh')
    }

    /** Resolve a notification label, or undefined for subagent/removed sessions. */
    function sessionLabel(sessions, sessionId) {
      let row
      let address
      try {
        address = sessions?.subagentAddress?.(sessionId)
      } catch {
        address = undefined
      }
      if (address !== undefined) return undefined
      try {
        row = sessions?.list?.getSnapshot?.()?.byId?.[sessionId]
      } catch {
        row = undefined
      }
      // Unknown or not-yet-listed Sessions must not be guessed: the old
      // fallback labelled an unlisted subagent as "Session" and notified.
      if (row === undefined || row === null) return undefined
      if (row.removed === true) return undefined
      // The client session list projects the raw `parentSessionId` field onto
      // rows as `parentId`; accept both shapes so a row built from raw metadata
      // is still filtered.
      if (row.parentSessionId !== undefined && row.parentSessionId !== null) return undefined
      if (row.parentId !== undefined && row.parentId !== null) return undefined
      // The client list row for a team subagent can omit the parent link but
      // still carries origin/depth; use both as defensive filters.
      if (row.origin === 'subagent') return undefined
      if (typeof row.depth === 'number' && row.depth > 0) return undefined
      if (typeof row.title === 'string' && row.title.trim() !== '') return row.title.trim()
      if (typeof row.cwd === 'string' && row.cwd.trim() !== '') {
        const base = row.cwd.replace(/[\\/]+$/u, '').split(/[\\/]/u).pop()
        if (base !== undefined && base !== '') return base
      }
      return localized() ? '会话' : 'Session'
    }

    function completionMessage(label) {
      return localized()
        ? { title: `任务完成：${label}`, body: 'Agent 现在空闲，可以查看结果。' }
        : { title: `Task finished: ${label}`, body: 'The agent is idle again.' }
    }

    /** A failure notification, with the Host error's first line as detail. */
    function failureMessage(label, detail) {
      const text = detail === undefined || detail === null ? '' : String(detail).trim().split('\n')[0].slice(0, 180)
      if (localized()) {
        return {
          title: `任务失败：${label}`,
          body: text === '' ? 'Agent 因错误停止。' : text,
        }
      }
      return {
        title: `Task failed: ${label}`,
        body: text === '' ? 'The agent stopped with an error.' : text,
      }
    }

    /** Whether the page currently shows this session as its main view. */
    function isMainSession(sessions, sessionId) {
      try {
        const row = sessions?.list?.getSnapshot?.()?.byId?.[sessionId]
        return (row?.retainedBy?.mainView ?? 0) > 0
      } catch {
        return false
      }
    }

    /** Session-local storage, when the browser allows it. */
    function localStorageOrUndefined() {
      try {
        return globalThis.localStorage
      } catch {
        return undefined
      }
    }

    function readStored(key) {
      try {
        const raw = localStorageOrUndefined()?.getItem(key)
        return raw === null || raw === undefined ? undefined : JSON.parse(raw)
      } catch {
        return undefined
      }
    }

    function writeStored(key, value) {
      try {
        localStorageOrUndefined()?.setItem(key, JSON.stringify(value))
      } catch {
        /* storage can be disabled; coordination then degrades to per-tab */
      }
    }

    /** The Session the current page shows as its main view, if any. */
    function currentMainSessionId(sessions) {
      try {
        const byId = sessions?.list?.getSnapshot?.()?.byId ?? {}
        for (const id of Object.keys(byId)) {
          if ((byId[id]?.retainedBy?.mainView ?? 0) > 0) return id
        }
      } catch {
        /* ignore a temporarily unavailable list */
      }
      return undefined
    }

    /** Publish this tab's focused main Session so other tabs can suppress duplicates. */
    function syncViewing(sessions) {
      const documentRef = globalThis.document
      const visible = documentRef === undefined || documentRef.visibilityState === undefined || documentRef.visibilityState === 'visible'
      const focused = visible && (typeof documentRef?.hasFocus !== 'function' || documentRef.hasFocus())
      const sessionId = currentMainSessionId(sessions) ?? null
      postWorkerView(sessionId, focused)
      const current = readStored(VIEW_KEY)
      if (focused) {
        writeStored(VIEW_KEY, {
          pageId: PAGE_ID,
          sessionId,
          focused: true,
          at: Date.now(),
        })
        return
      }
      if (current?.pageId === PAGE_ID) {
        writeStored(VIEW_KEY, { pageId: PAGE_ID, sessionId: null, focused: false, at: Date.now() })
      }
    }

    /** Whether another focused tab is currently viewing this Session. */
    function anotherPageViewing(sessionId, now = Date.now()) {
      const claim = readStored(VIEW_KEY)
      return (
        claim !== undefined &&
        claim !== null &&
        claim.pageId !== PAGE_ID &&
        claim.focused === true &&
        claim.sessionId === sessionId &&
        typeof claim.at === 'number' &&
        now - claim.at <= PEER_TTL_MS
      )
    }

    /** Elect one tab to raise the notification so hidden tabs do not duplicate it. */
    function claimNotification(sessionId, kind, now = Date.now()) {
      const key = `${CLAIM_PREFIX}${sessionId}:${kind}`
      const claim = readStored(key)
      if (
        claim !== undefined &&
        claim !== null &&
        claim.pageId !== PAGE_ID &&
        typeof claim.at === 'number' &&
        now - claim.at <= CLAIM_TTL_MS
      ) {
        return false
      }
      writeStored(key, { pageId: PAGE_ID, at: now })
      return true
    }

    /** Remember one Host agent error until the matching idle transition arrives. */
    function recordAgentError(errors, sessionId, message, now = Date.now()) {
      errors.set(sessionId, { message: String(message ?? ''), at: now })
    }


    /** Consume a recent agent error; stale records are dropped. */
    function recentAgentError(errors, sessionId, now = Date.now()) {
      const record = errors?.get(sessionId)
      if (record === undefined) return undefined
      if (!(now - record.at <= ERROR_WINDOW_MS)) {
        errors.delete(sessionId)
        return undefined
      }
      return record
    }

    function pendingMessage(label, pending) {
      const kind = pending === null || typeof pending !== 'object' ? undefined : pending.kind
      const toolName =
        pending !== null && typeof pending === 'object' && typeof pending.toolName === 'string'
          ? pending.toolName
          : undefined
      if (localized()) {
        if (kind === 'approval') {
          return {
            title: `需要批准：${label}`,
            body: toolName === undefined ? '有工具调用等待你的批准。' : `工具 ${toolName} 等待你的批准。`,
          }
        }
        if (kind === 'plan-review') {
          return { title: `需要确认计划：${label}`, body: '计划等待你的确认。' }
        }
        return { title: `需要你的输入：${label}`, body: 'Agent 正在等待你的回答。' }
      }
      if (kind === 'approval') {
        return {
          title: `Approval needed: ${label}`,
          body: toolName === undefined ? 'A tool call is waiting for approval.' : `Tool ${toolName} is waiting for approval.`,
        }
      }
      if (kind === 'plan-review') {
        return { title: `Plan review needed: ${label}`, body: 'A plan is waiting for your confirmation.' }
      }
      return { title: `Input needed: ${label}`, body: 'The agent is waiting for your answer.' }
    }

    /** Show one page notification; the fallback without an active worker. */
    function showPageNotification(api, message) {
      try {
        // No requireInteraction: a pinned notification is delivered by Chrome's
        // out-of-process alert helper on macOS, and the click then races the
        // browser's own window activation, which swallows the first page click.
        const notification = new api(message.title, {
          body: message.body,
          tag: message.tag,
        })
        live.add(notification)
        const release = () => {
          live.delete(notification)
        }
        notification.onclose = release
        notification.onerror = release
        notification.onclick = () => {
          // Chrome already activates the notified tab; a second focus() here
          // only widens the activation race that drops the next click.
          try {
            if (message.sessionId !== undefined) openNotifiedSession?.(message.sessionId)
          } catch {
            /* navigation can be refused while a page is tearing down */
          }
          try {
            notification.close()
          } catch {
            release()
          }
        }
        return notification
      } catch {
        return undefined
      }
    }

    /** Show one browser notification. */
    function announce(message) {
      const api = notificationApi()
      if (api === undefined || api.permission !== 'granted') return undefined
      // Background sessions notify even while the page is focused; the session
      // the page is showing only needs a notification once the page is hidden.
      if (!enabled() || (!pageNeedsAttention() && message.mainSession === true)) return undefined
      if (message.sessionId !== undefined && anotherPageViewing(message.sessionId)) return undefined
      if (
        message.sessionId !== undefined &&
        message.notifyKind !== undefined &&
        !claimNotification(message.sessionId, message.notifyKind)
      ) {
        return undefined
      }
      const registration = notificationWorker
      if (
        registration !== undefined &&
        registration.active !== null &&
        typeof registration.showNotification === 'function'
      ) {
        try {
          const shown = registration.showNotification(message.title, {
            body: message.body,
            tag: message.tag,
            ...(message.sessionId === undefined ? {} : { data: { sessionId: message.sessionId } }),
          })
          if (shown !== null && typeof shown.catch === 'function') {
            // A rejected worker notification (revoked permission, for example)
            // still reaches the page path.
            shown.catch(() => {
              showPageNotification(api, message)
            })
          }
          return undefined
        } catch {
          /* fall through to the page notification */
        }
      }
      return showPageNotification(api, message)
    }

    /** Turn one status snapshot change into at most one notification per session. */
    function handleStatusChange(previous, next, ctx, emit = announce, errors, now = Date.now()) {
      if (!enabled() || next === undefined || next === null) return
      next.forEach((status, sessionId) => {
        const before = previous === undefined ? undefined : previous.get(sessionId)
        const label = sessionLabel(ctx?.sessions, sessionId)
        if (label === undefined) return
        const pending = status === undefined ? undefined : status.pendingInteraction
        if (pending !== undefined) {
          const beforeKey = before?.pendingInteraction?.key
          if (beforeKey === pending?.key) return
          emit({
            ...pendingMessage(label, pending),
            tag: `dsh-dev-plugins:${sessionId}:pending`,
            immediate: true,
            mainSession: isMainSession(ctx?.sessions, sessionId),
            sessionId,
            notifyKind: 'pending',
          }, sessionId)
          return
        }
        if (before?.running === true && status?.running === false) {
          const failure = recentAgentError(errors, sessionId, now)
          if (failure !== undefined) {
            errors.delete(sessionId)
            emit({
              ...failureMessage(label, failure.message),
              tag: `dsh-dev-plugins:${sessionId}:error`,
              mainSession: isMainSession(ctx?.sessions, sessionId),
              sessionId,
              notifyKind: 'error',
            }, sessionId)
            return
          }
          emit({
            ...completionMessage(label),
            tag: `dsh-dev-plugins:${sessionId}:complete`,
            mainSession: isMainSession(ctx?.sessions, sessionId),
            sessionId,
            notifyKind: 'complete',
          }, sessionId)
        }
      })
    }

    /** Read the dsh-dev-plugins entry revision from a boot manifest object. */
    function bootEntryRev(boot) {
      if (boot === undefined || boot === null || !Array.isArray(boot.entries)) return undefined
      const entry = boot.entries.find((candidate) => candidate?.id === 'dsh-dev-plugins')
      return typeof entry?.rev === 'string' ? entry.rev : undefined
    }

    /** Parse the boot manifest out of an index page. */
    function parseBootRev(html) {
      const marker = 'globalThis["__DSH_BOOT__"] = '
      const start = html.indexOf(marker)
      if (start === -1) return undefined
      const end = html.indexOf('</script>', start)
      if (end === -1) return undefined
      try {
        const boot = JSON.parse(html.slice(start + marker.length, end).trim().replace(/;$/u, ''))
        return bootEntryRev(boot)
      } catch {
        return undefined
      }
    }

    /** Reload a stale page when the served bundle revision moved on. */
    async function checkForUpdate() {
      const current = bootEntryRev(globalThis.__DSH_BOOT__)
      if (current === undefined || typeof globalThis.fetch !== 'function') return
      let latest
      try {
        const response = await globalThis.fetch('/', { cache: 'no-store', credentials: 'same-origin' })
        if (!response.ok) return
        latest = parseBootRev(await response.text())
      } catch {
        return
      }
      if (latest === undefined || latest === current) {
        try {
          globalThis.sessionStorage?.removeItem(RELOAD_GUARD_KEY)
        } catch {
          /* ignore */
        }
        return
      }
      try {
        if (globalThis.sessionStorage?.getItem(RELOAD_GUARD_KEY) === latest) return
        globalThis.sessionStorage?.setItem(RELOAD_GUARD_KEY, latest)
      } catch {
        /* ignore storage restrictions and reload once anyway */
      }
      try {
        globalThis.location?.reload()
      } catch {
        /* no reload in this context */
      }
    }

    /**
     * Subscribe to the unified Session status table and notify while the page
     * is in the background. The nested service is optional: when dsh does not
     * provide it, only notifications stay off and every other client feature
     * keeps running.
     * @param ctx - Client Cordis context.
     * @param source - `uiSession.sessionStatus`, when available.
     */
    function installSessionNotifications(ctx, source) {
      if (source === undefined || typeof source.getSnapshot !== 'function' || typeof source.subscribe !== 'function') return
      const errors = new Map()
      if (ctx.remote?.$on !== undefined) {
        ctx.effect(
          () =>
            ctx.remote.$on('api-session/error', (sessionId, message) => {
              recordAgentError(errors, sessionId, message)
            }),
          'dsh-dev-plugins: agent errors',
        )
      }
      let previous = source.getSnapshot()
      const timers = new Map()
      const cancel = (sessionId) => {
        const timer = timers.get(sessionId)
        if (timer === undefined) return
        clearTimeout(timer)
        timers.delete(sessionId)
      }
      const publish = (message, sessionId) => {
        if (message.immediate === true) {
          cancel(sessionId)
          announce(message)
          return
        }
        cancel(sessionId)
        timers.set(
          sessionId,
          setTimeout(() => {
            timers.delete(sessionId)
            const current = source.getSnapshot().get(sessionId)
            // A retry, queued continuation, or new pending input resumed the
            // session; only a settled idle session deserves a notification.
            if (current === undefined || current.running !== false || current.pendingInteraction !== undefined) return
            // Re-evaluate the main view at fire time: the user may have switched
            // Sessions during the settle delay.
            announce({ ...message, mainSession: isMainSession(ctx?.sessions, sessionId) })
          }, SETTLE_MS),
        )
      }
      ctx.effect(() => {
        const dispose = source.subscribe(() => {
          const next = source.getSnapshot()
          next.forEach((status, sessionId) => {
            if (status?.running === true || status?.pendingInteraction !== undefined) cancel(sessionId)
          })
          handleStatusChange(previous, next, ctx, publish, errors)
          previous = next
        })
        return () => {
          dispose()
          for (const timer of timers.values()) clearTimeout(timer)
          timers.clear()
        }
      }, 'dsh-dev-plugins: settled browser notifications')

      ctx.effect(() => {
        const sync = () => syncViewing(ctx.sessions)
        sync()
        const interval = setInterval(sync, 2000)
        const documentRef = globalThis.document
        const onVisibility = () => sync()
        const onFocus = () => sync()
        const onBlur = () => sync()
        documentRef?.addEventListener?.('visibilitychange', onVisibility)
        documentRef?.addEventListener?.('focus', onFocus)
        documentRef?.addEventListener?.('blur', onBlur)
        const disposeList = ctx.sessions?.list?.subscribe?.(sync)
        return () => {
          clearInterval(interval)
          documentRef?.removeEventListener?.('visibilitychange', onVisibility)
          documentRef?.removeEventListener?.('focus', onFocus)
          documentRef?.removeEventListener?.('blur', onBlur)
          disposeList?.()
        }
      }, 'dsh-dev-plugins: cross-tab viewing state')
    }

    /**
     * Subscribe to the unified Session status source and notify while the page
     * is in the background. Requires the `sessions` and `uiSession` services.
     * @param ctx - Client Cordis context.
     */
    function apply(ctx) {
      if (composerEnabled()) {
        ctx.effect(
          () => installComposerEnterNewline(globalThis.document),
          'dsh-dev-plugins: composer Enter inserts a line break',
        )
      }
      installDraftComposer(ctx)
      installStatsPanel(ctx)
      installRecentTps(ctx)
      installSettingsPanel(ctx)
      if (!enabled()) return
      installSessionOpener(ctx)
      const api = notificationApi()
      if (api === undefined) return
      ctx.effect(() => installNotificationWorker(), 'dsh-dev-plugins: notification worker')
      armPermissionRequest(api)
      ctx.inject(['uiSession.sessionStatus'], (statusCtx) => {
        installSessionNotifications(statusCtx, statusCtx.uiSession?.sessionStatus)
      })

      if (typeof globalThis.fetch === 'function' && typeof globalThis.location?.reload === 'function') {
        ctx.effect(() => {
          const check = () => {
            void checkForUpdate()
          }
          check()
          const interval = setInterval(check, UPDATE_POLL_MS)
          const documentRef = globalThis.document
          const onVisibility = () => {
            if (documentRef?.visibilityState === 'visible') check()
          }
          documentRef?.addEventListener?.('visibilitychange', onVisibility)
          return () => {
            clearInterval(interval)
            documentRef?.removeEventListener?.('visibilitychange', onVisibility)
          }
        }, 'dsh-dev-plugins: stale bundle check')
      }
    }

    module.exports = {
      apply,
      inject,
      name,
      __test: {
        announce,
        armPermissionRequest,
        completionMessage,
        composerLineBreakTarget,
        composerEditorNear,
        deleteDraft,
        draftEnabled,
        draftEditorState,
        emptyDraft,
        formatDraftTime,
        insertDraftIntoComposer,
        installComposerEnterNewline,
        installDraftComposer,
        installDraftComposerWith,
        installNotificationWorker,
        openDraftDialog,
        readDraft,
        writeDraft,
        DRAFT_STORAGE_KEY,
        enabled,
        statsEnabled,
        composerEnabled,
        installSessionOpener,
        generatedKeyRef,
        installSettingsPanelWith,
        failureMessage,
        formatTokens,
        formatTps,
        recentTpsReading,
        recentTpsFromSamples,
        recentTpsEnabled,
        installRecentTps,
        installRecentTpsWith,
        nodeSessionStats,
        sessionStatsOf,
        wholeSessionSpeed,
        formatActivityDuration,
        activityRows,
        localDateInputValue,
        parseDateInput,
        rangeForPreset,
        statsDataUrl,
        startOfLocalDay,
        endOfLocalDay,
        handleStatusChange,
        bootEntryRev,
        claimNotification,
        currentMainSessionId,
        isMainSession,
        anotherPageViewing,
        parseBootRev,
        recordAgentError,
        syncViewing,
        recentAgentError,
        SETTLE_MS,
        pageNeedsAttention,
        pendingMessage,
        sessionLabel,
        RECENT_TPS_WINDOW_MS,
        RECENT_TPS_TICK_MS,
      },
    }
    return module.exports
  },
})
