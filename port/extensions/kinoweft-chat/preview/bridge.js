// Local integration with the installed Webview. The panel only exchanges messages with the extension host.
;(() => {
  const native = window.acquireVsCodeApi(),
    entry = document.currentScript.dataset.entry,
    nonce = document.currentScript.nonce
  let state,
    loaded = false,
    channel = '',
    queued = [],
    sending = false,
    seen = new Set(),
    pending,
    started = false,
    history = [],
    lastError = '',
    scope,
    launchCount = 0,
    switching
  const uid = () => crypto.randomUUID?.() || Math.random().toString(36).slice(2)
  const emit = (message) =>
    window.dispatchEvent(
      new MessageEvent('message', { origin: window.origin, data: { type: 'from-extension', message } }),
    )
  const action = (type, extra = {}) => native.postMessage({ type, session: state?.session.id, ...extra })
  const call = (type, extra = {}, requestId = uid()) =>
    emit({ type: 'request', channelId: channel, requestId, request: { type, ...extra } })
  const model = () => state.session.model.replace(/^cloud:/, '')
  const mode = () => ({ edits: 'acceptEdits', plan: 'plan' })[state.session.mode] || 'default'
  const config = () => ({
    model: model(),
    cwd: state.workspace,
    authStatus: { method: 'thirdParty' },
    experimentGates: {},
    claudeSettings: { effective: {}, sources: [] },
    platform: 'darwin',
    preferredLocation: state.isTab ? 'panel' : 'sidebar',
    initialPermissionMode: mode(),
    useCtrlEnterToSend: state.useCtrlEnterToSend,
    attachOpenFile: state.attachOpenFile,
    attachSelection: state.attachSelection,
    escapeStopsClaude: state.escapeStopsGeneration,
    showMessageTimestamps: state.showMessageTimestamps,
    scrollToBottomOnSend: state.scrollToBottomOnSend,
    pinPrompt: state.pinPrompt,
  })
  const catalog = () => ({
    models: state.models.map((m) => ({
      value: m.id,
      displayName: m.name,
      description: m.provider,
      resolvedModel: m.id,
      supportsEffort: !!m.efforts?.length,
      supportedEffortLevels: m.efforts,
    })),
    commands: state.skillNames.map((name) => ({ name, description: name })),
    agents: [],
  })
  const io = (message) =>
    emit({
      type: 'io_message',
      channelId: channel,
      message: { session_id: state.session.id, uuid: uid(), ...message },
    })
  const usage = (row) => ({
    input_tokens: row?.usage?.input_tokens || 0,
    output_tokens: row?.usage?.output_tokens || 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
  })
  const reply = (row) => ({
    type: 'assistant',
    parent_tool_use_id: null,
    uuid: row.id || uid(),
    message: {
      id: row.id || uid(),
      type: 'message',
      role: 'assistant',
      model: row.model?.replace(/^cloud:/, '') || model(),
      content: [{ type: 'text', text: row.text }],
      stop_reason: 'end_turn',
      usage: usage(row),
    },
  })
  const result = (error = '', turns = 1) => {
    sending = false
    started = false
    io({
      type: 'result',
      subtype: error ? 'error_during_execution' : 'success',
      is_error: !!error,
      errors: error ? [error] : [],
      result: error,
      num_turns: turns,
      usage: usage(turns ? state.rows.at(-1) : undefined),
      duration_ms: 0,
      total_cost_usd: 0,
    })
  }
  function init() {
    const deferred = switching?.messages ?? []
    switching = undefined
    started = sending = false
    pending = undefined
    lastError = ''
    seen.clear()
    call('engine_surface_state', { available: false })
    io({
      type: 'system',
      subtype: 'init',
      cwd: state.workspace,
      model: model(),
      permissionMode: mode(),
      capabilities: [],
      tools: state.toolNames || [],
      mcp_servers: [],
      slash_commands: state.skillNames || [],
      skills: state.skillNames || [],
      agents: [],
      plugins: [],
    })
    sync()
    // The Webview enters busy state on init, including when only replaying saved messages.
    if (
      state.phase === 'idle' &&
      !state.error &&
      !state.pending &&
      !deferred.some((m) => m.type === 'io_message')
    )
      result('', 0)
    for (const message of deferred) web(message)
  }
  function sync() {
    if (!channel || switching) return
    if (state.phase !== 'idle') started = true
    for (const row of state.rows) {
      if (seen.has(row.id)) continue
      seen.add(row.id)
      if (row.role === 'assistant' && row.text) io(reply(row))
      else if (row.role === 'tool')
        io(reply({ ...row, text: `**${row.tool || 'Tool'}**\n\n${row.text.slice(0, 4000)}` }))
      else if (row.role === 'user' && !sending)
        io({
          type: 'user',
          uuid: row.id,
          parent_tool_use_id: null,
          message: { role: 'user', content: row.text },
        })
    }
    if (state.pending && pending?.id !== state.pending.id) {
      pending = state.pending
      call(
        'tool_permission_request',
        {
          toolName: pending.title,
          inputs: { detail: pending.detail, ...(pending.diff ? { diff: pending.diff } : {}) },
          toolUseId: pending.id,
          suggestions: [],
          suppressAlwaysAllowRule: true,
        },
        pending.id,
      )
    }
    if (pending && !state.pending) {
      emit({ type: 'cancel_request', targetRequestId: pending.id })
      pending = null
    }
    if (state.error && lastError !== state.error) {
      io(reply({ text: state.error }))
      result(state.error)
    } else if (started && state.phase === 'idle') result()
    lastError = state.error || ''
  }
  function web(m) {
    if (m.type === 'close_channel') {
      if (channel === m.channelId) {
        channel = ''
        switching = undefined
      }
      return
    }
    if (m.type === 'launch_claude') {
      channel = m.channelId
      const subsequent = launchCount++ > 0
      if (m.resume && m.resume !== state.session.id) {
        switching = { target: m.resume, messages: [] }
        action('load', { id: m.resume })
        return
      }
      if (subsequent && !m.resume && state.rows.length) {
        switching = { messages: [] }
        action('new')
        return
      }
      queueMicrotask(() => {
        if (channel === m.channelId) init()
      })
      return
    }
    if (m.type === 'interrupt_claude') {
      if (channel === m.channelId) {
        if (switching) switching.messages.length = 0
        else action('stop')
      }
      return
    }
    // Never forward a prompt or model change to the session we are leaving.
    if (
      switching &&
      m.channelId === channel &&
      (m.type === 'io_message' ||
        ['set_model', 'set_permission_mode', 'apply_settings', 'set_thinking_level'].includes(m.request?.type))
    ) {
      switching.messages.push(m)
      return
    }
    if (
      m.type === 'response' &&
      pending &&
      m.requestId === pending.id &&
      m.response?.type === 'tool_permission_response'
    ) {
      const decision = m.response.result
      action('decide', {
        id: pending.id,
        revision: pending.revision,
        approved: decision.behavior === 'allow',
        note: decision.message,
      })
      return
    }
    if (m.type === 'io_message' && m.message?.type === 'user') {
      const content = m.message.message.content,
        blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content
      const text = blocks
        .filter((v) => v.type === 'text')
        .map((v) => v.text)
        .join('\n')
      if (m.channelId !== channel) return
      for (const block of blocks)
        if (block.type === 'image' && block.source?.type === 'base64')
          action('image', {
            label: 'image.png',
            body: `data:${block.source.media_type};base64,${block.source.data}`,
          })
      sending = true
      action('send', { text, auto: state.automatic?.id })
      return
    }
    if (m.type !== 'request') return
    const r = m.request,
      type = r.type
    const send = (extra) =>
      queueMicrotask(() =>
        emit({ type: 'response', requestId: m.requestId, response: { type: type + '_response', ...extra } }),
      )
    switch (type) {
      case 'init':
        return send({ state: config(), storedConfig: catalog() })
      case 'get_claude_state':
        return send({ config: catalog() })
      case 'get_asset_uris':
        return send({ uris: window.assets })
      case 'get_mcp_servers':
        return send({ mcpServers: [] })
      case 'engine_ui_state':
        return send({ available: false })
      case 'list_sessions_request':
        queued.push(send)
        action('history', { query: '', request: 'panel' })
        return
      case 'get_session_groups':
        return send({ groups: [] })
      case 'get_collapsed_panel_sections':
        return send({ sections: [] })
      case 'get_session_list_filter':
        return send({})
      case 'unarchive_sessions':
      case 'archive_sessions':
        if (!r.ifArchived)
          action('sessions', { ids: r.sessionIds, op: type === 'archive_sessions' ? 'archive' : 'restore' })
        return send({ sessionIds: r.ifArchived ? [] : r.sessionIds })
      case 'set_model': {
        const id = typeof r.model === 'string' ? r.model : r.model?.value
        if (!state.models.some((v) => v.id === id)) return send({ type: 'error', error: '模型不可用' })
        action('model', { model: 'cloud:' + id })
        return send({ applied: { model: id } })
      }
      case 'get_applied_settings':
        return send({ applied: { model: model(), effort: state.effort } })
      case 'set_permission_mode':
        if (!['default', 'acceptEdits', 'plan'].includes(r.mode)) return send({ isDeclined: true })
        action('mode', { mode: { default: 'agent', acceptEdits: 'edits', plan: 'plan' }[r.mode] })
        break
      case 'apply_settings':
        if (r.settings?.effortLevel)
          action('effort', { model: state.session.model, effort: r.settings.effortLevel })
        break
      case 'set_thinking_level':
        action('effort', { model: state.session.model, effort: r.thinkingLevel })
        break
      case 'webview_focused':
        action('focused', { value: true })
        break
      case 'logout':
        action('logout')
        break
      case 'open_session_changes':
        action('changes')
        break
      case 'export_conversation':
        action('export')
        break
      case 'get_session_request': {
        const item = history.find((x) => x.id === r.sessionId)
        if (!item) return send({ type: 'error', error: '未找到会话' })
        // Opening a transcript is followed by a channel launch. Only the launch switches the host.
        return send({ session: { ...item, messages: [] }, messages: [] })
      }
      case 'get_lost_prompts':
        return send({ lost: [] })
      case 'engine_ui_detach':
        return send({})
      case 'generate_session_title':
        return send({ title: state.session.title })
      case 'is_process_idle':
        return send({ isIdle: state.phase === 'idle' })
      case 'get_current_selection':
        return send({})
      case 'get_usage':
        return send({ usage: state.usage })
      case 'get_context_usage':
        return send({ totalTokens: state.estimated })
      case 'rename_session':
        action('renameSession', {
          id: r.sessionId,
          previous: history.find((h) => h.id === r.sessionId)?.title || state.session.title,
          title: r.title,
        })
        break
      case 'get_status':
        return send({ status: state.phase })
      case 'log_event':
      case 'first_week':
      case 'note_waiting_prompts':
      case 'update_session_state':
      case 'follow_session_changes':
        break
      default:
        return send({ type: 'error', error: '此操作尚未连接 KinoWeft 服务' })
    }
    send({})
  }
  function load() {
    loaded = true
    scope = state.scope
    window.IS_SIDEBAR = !state.isTab
    window.IS_FULL_EDITOR = false
    window.IS_SESSION_LIST_ONLY = false
    window.acquireVsCodeApi = () => ({
      postMessage: web,
      getState: () => (native.getState()?.scope === scope ? native.getState()?.panel : undefined),
      setState: (panel) => native.setState({ scope, panel, id: state.session.id }),
    })
    const root = document.querySelector('#root')
    root.replaceChildren()
    root.dataset.initialState = JSON.stringify({ ...config(), storedConfig: catalog() })
    const script = document.createElement('script')
    script.nonce = nonce
    script.src = entry
    script.type = 'module'
    script.onerror = () => (root.textContent = '无法加载本地 Webview 资源')
    document.body.append(script)
  }
  window.addEventListener('message', (e) => {
    const m = e.data
    if (!m || m.type === 'from-extension') return
    if (m.type === 'state') {
      const old = state
      state = m.state
      if (loaded && state.scope !== scope) {
        location.reload()
        return
      }
      if (switching?.target && state.session.id !== switching.target) return
      if (!loaded) {
        if (state.auth?.stage === 'restoring' || state.loading) return
        if (!state.profile) {
          const btn = document.createElement('button')
          btn.textContent = state.authBusy ? '等待 Google 授权…' : '使用 Google 登录 KinoWeft'
          btn.onclick = () => action(state.authBusy ? 'reopenLogin' : 'login')
          document.querySelector('#root').replaceChildren(btn)
          return
        }
        load()
        return
      }
      if (old?.session.model !== state.session.model || old?.catalogVersion !== state.catalogVersion)
        call('update_state', { state: config(), config: catalog() })
      if (old?.session.id !== state.session.id && channel) init()
      else sync()
    } else if (m.type === 'history' && m.request === 'panel') {
      if (m.session && state.session.id !== m.session) return
      history = m.items
      const sessions = history.map((h) => ({
        id: h.id,
        isCurrentWorkspace: true,
        lastActivity: h.updated,
        archived: !!h.archived,
        sessionId: h.id,
        summary: h.title,
        title: h.title,
        lastModified: h.updated,
        lastModifiedTime: h.updated,
        createdAt: h.updated,
        cwd: state.workspace,
        messageCount: h.count,
      }))
      for (const send of queued.splice(0)) send({ sessions, sessionIds: sessions.map((v) => v.id) })
    } else if (m.type === 'snippet' || m.type === 'draft') call('insert_at_mention', { text: m.text })
    else if (m.type === 'notify' && channel) {
      io(reply({ text: m.text }))
      if (sending) result(m.text)
    }
  })
  action('ready')
})()
