import { commandWithArgs } from '../webview/local-command.ts'
import { panels } from './panels.tsx'
// Local integration with the installed Webview. The panel only exchanges messages with the extension host.
;(() => {
  const native = window.acquireVsCodeApi(),
    entry = document.currentScript.dataset.entry,
    nonce = document.currentScript.nonce
  let state,
    loaded = false,
    channel = '',
    indexRequest,
    groups = [],
    sending = false,
    seen = new Set(),
    pending,
    started = false,
    history = [],
    lastError = '',
    scope,
    launchCount = 0,
    switching
  let lookup, stream, rewindPreview
  const choices = new Set()
  let candidates = new Set()
  const finishLookup = (items = []) => {
    if (!lookup) return
    const { send, timeout } = lookup
    lookup = undefined
    clearTimeout(timeout)
    candidates = new Set(items)
    send({
      files: items.map((path) => ({
        path,
        name: path.split('/').filter(Boolean).at(-1),
        type: path.endsWith('/') ? 'directory' : 'file',
      })),
    })
  }
  window.addEventListener('kinoweft-file-choice', ({ detail }) => {
    if (!switching && candidates.has(detail)) choices.add(detail)
  })
  document.addEventListener('input', (event) => {
    if (!choices.size || event.target.getAttribute?.('aria-label') !== 'Message input') return
    const text = event.target.textContent
    for (const name of choices) {
      if (!text.includes('@' + name) && !text.includes('@' + JSON.stringify(name))) choices.delete(name)
    }
  })
  window.addEventListener('kinoweft-revoke-read', ({ detail }) => {
    if (!switching && state?.session.id === detail && state.readApproved) action('revoke')
  })
  const resetChoices = () => {
    finishLookup()
    candidates.clear()
    choices.clear()
  }
  const uid = () => crypto.randomUUID?.() || Math.random().toString(36).slice(2)
  const emit = (message) =>
    window.dispatchEvent(
      new MessageEvent('message', { origin: window.origin, data: { type: 'from-extension', message } }),
    )
  const action = (type, extra = {}) => native.postMessage({ type, session: state?.session.id, ...extra })
  const call = (type, extra = {}, requestId = uid()) =>
    emit({ type: 'request', channelId: channel, requestId, request: { type, ...extra } })
  const ui = panels(action, (text) => call('insert_at_mention', { text }))
  window.addEventListener('kinoweft-panel', ({ detail }) => {
    if (state?.profile && !switching) ui.page(detail)
  })
  // Consume only recognized local commands. Let prompts and project commands follow the normal path.
  window.addEventListener('kinoweft-command', (event) => {
    if (
      commandWithArgs(
        event.detail,
        state,
        (type, data) => {
          if (!switching && state.profile) action(type, data)
        },
        (message) => {
          ui.page('commandError')
          ui.notify(message)
        },
      )
    ) {
      event.preventDefault()
      return
    }
    const match =
      /^\/(context|compact|agents|agent|edits|output-style|sandbox|plugins|login|logout|account|help|tasks|hooks|mcp|usage|settings)$/.exec(
        event.detail,
      )
    if (!match) return
    event.preventDefault()
    if (!state?.profile || switching) return
    const command = match[1]
    if (command === 'settings') return action('openSettings')
    if (command === 'compact') return action('compact')
    if (command === 'agent' || command === 'edits') return action('mode', { mode: command })
    ui.page({ 'output-style': 'style', usage: 'account' }[command] || command)
  })
  const memoryPath = 'kinoweft-project-memory'
  let snapshot, ruleVersion
  function memoryDialog() {
    const rules = state.trusted ? state.project?.rules || [] : []
    const files = rules.map((path) => ({
      kind: 'other',
      path,
      label: path,
      description: state.rules?.includes(path) ? '本会话已启用' : '工作区指令',
      exists: true,
    }))
    if (state.trusted && !rules.includes('AGENTS.md'))
      files.push({
        kind: 'other',
        path: 'AGENTS.md',
        label: 'AGENTS.md',
        description: '创建项目指令',
        exists: false,
      })
    return {
      files,
      folders: [],
      auto_memory: {
        enabled: !!state.usingMemory,
        toggleable: !!state.trusted && !!state.memory,
        status: state.trusted ? '先编辑并保存项目记忆' : '请先打开并信任工作区',
      },
      auto_dream: { shown: false },
      memories: state.trusted
        ? [
            {
              path: memoryPath,
              name: '项目记忆',
              description: state.memory
                ? '仅保存在此账号的本地工作区。开启后随本会话的后续消息发送。'
                : '点击 Edit 添加，仅保存在此账号的本地工作区。',
              type: '本机',
              modified_ms: null,
            },
          ]
        : [],
    }
  }
  function memorySnapshot() {
    snapshot = { session: state.session.id, content: state.memory || '', version: uid() }
    return { content: snapshot.content, version: snapshot.version, editable: true }
  }
  const operations = new Map()
  function perform(type, data, complete) {
    const panelRequest = uid()
    operations.set(panelRequest, complete)
    action(type, { ...data, panelRequest })
  }
  function listIndex(ready) {
    if (indexRequest) {
      indexRequest.waiters.push(ready)
      return
    }
    const token = uid()
    indexRequest = { token, waiters: [ready] }
    action('history', { query: '', request: 'panel', token })
  }
  function listed(h) {
    return {
      id: h.id,
      isCurrentWorkspace: true,
      lastActivity: h.updated,
      archived: !!h.archived,
      sessionId: h.id,
      summary: h.title,
      title: h.title,
      customTitle: h.title,
      lastModified: h.updated,
      lastModifiedTime: h.updated,
      createdAt: h.updated,
      cwd: state.workspace,
      messageCount: h.count,
      permissionMode: { edits: 'acceptEdits', plan: 'plan' }[h.mode] || 'default',
    }
  }
  function historyAction(send, type, data, success) {
    perform(type, data, (error) => {
      if (error) {
        send(type === 'renameSession' ? { skipped: true, error } : { type: 'error', error })
        return
      }
      if (type === 'sessions') {
        const ids = new Set(data.ids)
        for (const row of history)
          if (ids.has(row.id)) {
            if (data.op === 'archive' || data.op === 'restore') row.archived = data.op === 'archive'
            else row.unread = data.op === 'unread'
          }
      } else if (type === 'renameSession') {
        const row = history.find((h) => h.id === data.id)
        if (row) row.title = data.title
      }
      send(success)
    })
  }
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
    bookmarksSupported: true,
    focusViewEnabled: !!state.focusMode,
    contextUsageThreshold: state.contextUsageThreshold,
    spinnerVerbsConfig: state.spinnerVerbs,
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
  const streamEvent = (event) => io({ type: 'stream_event', parent_tool_use_id: null, event })
  function finishStream() {
    if (!stream) return
    streamEvent({ type: 'content_block_stop', index: 0 })
    streamEvent({ type: 'message_stop' })
    stream = undefined
  }
  function updateStream() {
    const text = state.stream || ''
    if (stream && (!text || !text.startsWith(stream.text))) finishStream()
    if (!text || stream?.text === text) return
    if (!stream) {
      stream = { text: '', id: uid() }
      const message = reply({ id: stream.id }).message
      streamEvent({ type: 'message_start', message: { ...message, content: [], stop_reason: null } })
      streamEvent({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
    }
    const delta = text.slice(stream.text.length)
    stream.text = text
    streamEvent({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: delta } })
  }
  const enabled = key => !state.session.blockCommands && !state.session.disabledTools?.includes(key)
  const servers = () => (state.toolNames || []).filter(key => key.startsWith('mcp:')).map(key => ({
    name: key.slice(4),
    status: !enabled(key) ? 'disabled' : state.toolCheck?.key === key && state.toolCheck.status === 'failed' ? 'failed' : 'pending',
  }))
  let queued = new Set()
  const lifecycle = (id, state) => io({ type: 'command_lifecycle', command_uuid: id, state })
  function selection() {
    const a = state.trusted && state.automatic
    if (!a?.path) return undefined
    const coords = a.kind === 'selection' && /:(\d+):(\d+):(\d+):(\d+)$/.exec(a.id)
    return {
      filePath: a.path, kwId: a.id,
      startLine: coords ? Number(coords[1])+1 : 1, startColumn: coords ? Number(coords[2])+1 : 1,
      endLine: coords ? Number(coords[3])+1 : 1, endColumn: coords ? Number(coords[4])+1 : 1,
      // Only the host can turn this chip into the current, validated selection.
      selectedText: coords ? '…' : '',
    }
  }
  function init() {
    ruleVersion = undefined
    queued.clear()
    window.kwOlder = state.earlier ? state.rows[0]?.id : undefined
    rewindPreview = undefined
    stream = undefined
    resetChoices()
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
      capabilities: ['lifecycle_idle_v1'],
      tools: (state.toolNames || []).filter(enabled),
      mcp_servers: servers(),
      slash_commands: state.skillNames || [],
      skills: state.skillNames || [],
      agents: [],
      plugins: [],
    })
    sync()
    // The Webview enters busy state on init, including when only replaying saved messages.
    if (state.phase === 'idle' && !state.error && !pending && !deferred.some((m) => m.type === 'io_message'))
      result('', 0)
    for (const message of deferred) web(message)
  }
  // The host persists completed tool calls together with their results. Replay
  // them as tool blocks so their output remains separate from assistant prose.
  function toolMessages(row) {
    let input
    try {
      input = JSON.parse(row.call || '{}')
    } catch {
      input = { arguments: row.call }
    }
    let name = row.tool || 'Tool'
    if (name === 'read_file' && input.path) {
      name = 'Read'
      input = {
        file_path: input.path,
        offset: input.start,
        limit: input.end ? input.end - (input.start || 1) + 1 : undefined,
      }
    } else if (name === 'run_command' && input.program && Array.isArray(input.args)) {
      name = 'Bash'
      input = {
        command: [input.program, ...input.args]
          .map((arg) => (/[^a-zA-Z0-9._/-]/.test(arg) ? JSON.stringify(arg) : arg))
          .join(' '),
      }
    } else if (name === 'search') {
      name = 'Grep'
      input = { path: input.path, pattern: input.query, glob: input.pattern }
    } else if (name === 'glob') name = 'Glob'
    else if (name === 'edit_file' && input.path) {
      name = 'Edit'
      input = {
        file_path: input.path,
        old_string: input.old_text,
        new_string: input.new_text,
        replace_all: input.replace_all,
      }
    } else if (name === 'write_file' && input.path) {
      name = 'Write'
      input = { file_path: input.path, content: input.content }
    }
    const request = reply(row)
    request.message.content = [{ type: 'tool_use', id: row.id, name, input }]
    request.message.stop_reason = 'tool_use'
    const content = [{ type: 'tool_result', tool_use_id: row.id, content: row.text || '', is_error: !!row.error }]
    return [request, { type: 'user', uuid: row.id + '-result', parent_tool_use_id: null, message: { role: 'user', content } }]
  }
  function transcriptMessages(rows = [], session = state.session.id) {
    return rows.flatMap(row => {
      const messages = row.role === 'tool' ? toolMessages(row) : row.role === 'assistant' && row.text ? [reply(row)] : row.role === 'user' ? [{
        type: 'user', uuid: row.id, parent_tool_use_id: null, message: { role: 'user', content: row.text || '' },
      }] : []
      const timestamp = Number.isFinite(row.time) ? new Date(row.time).toISOString() : undefined
      return messages.map(message => ({ ...message, session_id: session, timestamp }))
    })
  }
  function sync() {
    if (!channel || switching) return
    if (state.phase !== 'idle') started = true
    if (!state.stream) finishStream()
    const next = new Set((state.queue || []).map(item => item.id))
    for (const id of next) if (!queued.has(id)) lifecycle(id, 'queued')
    for (const id of queued) if (!next.has(id))
      lifecycle(id, state.rows.some(row => row.id === id) ? 'started' : 'cancelled')
    queued = next
    for (const row of state.rows) {
      if (seen.has(row.id)) continue
      seen.add(row.id)
      if (row.role === 'user' && sending) continue
      for (const message of transcriptMessages([row])) io(message)
    }
    updateStream()
    syncApproval()
    if (state.error && lastError !== state.error) {
      io(reply({ text: state.error }))
      result(state.error)
    } else if (started && state.phase === 'idle' && !pending) result()
    lastError = state.error || ''
  }
  // Only send the already visible patch to the card. The host retains the actual
  // file and the editable draft, so a Webview response can never supply file bytes.
  function editCard(request) {
    const patch = request.diff || ''
    const creating = /^--- \/dev\/null(?:\t|$)/m.test(patch)
    const before = [],
      after = []
    let index = -1
    const selected = request.selected && new Set(request.selected)
    for (const line of patch.split('\n')) {
      if (line.startsWith('@@ -')) {
        index++
        if (before.length && (!selected || selected.has(index))) {
          before.push('…')
          after.push('…')
        }
        continue
      }
      if (index < 0 || (selected && !selected.has(index))) continue
      if (line.startsWith(' ') || line.startsWith('-')) before.push(line.slice(1))
      if (line.startsWith(' ') || line.startsWith('+')) after.push(line.slice(1))
    }
    const file_path = request.path
    return creating
      ? ['Write', { file_path, content: after.join('\n') }]
      : ['Edit', { file_path, old_string: before.join('\n'), new_string: after.join('\n') }]
  }
  function syncApproval() {
    const plan = state.phase === 'idle' && state.plan && state.rows.find((row) => row.id === state.plan.id)
    const next = state.pending || (plan && { kind: 'plan', id: plan.id, detail: plan.text })
    if (pending && (next?.id !== pending.id || next?.revision !== pending.revision)) {
      const old = pending
      pending = undefined
      emit({ type: 'cancel_request', targetRequestId: old.requestId })
    }
    if (!next || pending) return
    pending = { ...next, requestId: uid() }
    const suggestions = []
    let toolName = next.title
    let inputs = { detail: next.detail, ...(next.diff ? { diff: next.diff } : {}) }
    if (next.kind === 'question') {
      toolName = 'AskUserQuestion'
      const options = (next.choices || []).map((label) => ({ label, description: '' }))
      const multiSelect = next.multiSelect === true
      inputs = {
        questions: [
          {
            header: multiSelect ? '多选' : options.length ? '选择' : '回答',
            question: next.title,
            options,
            multiSelect,
          },
        ],
      }
    } else if (next.kind === 'edit' && next.path && next.diff) {
      ;[toolName, inputs] = editCard(next)
      if (next.canAcceptEdits)
        suggestions.push({ type: 'setMode', mode: 'acceptEdits', destination: 'session' })
    } else if (next.kind === 'plan') {
      toolName = 'ExitPlanMode'
      inputs = { plan: next.detail }
      started = true
    } else if (next.kind === 'command' || next.kind === 'external') {
      toolName = 'Bash'
      const [command, ...description] = next.detail.split('\n')
      inputs = { command, description: description.join('\n').trim() || next.title }
    }
    call(
      'tool_permission_request',
      {
        toolName,
        inputs,
        toolUseId: next.id,
        suggestions,
        suppressAlwaysAllowRule: !suggestions.length,
      },
      pending.requestId,
    )
  }
  function web(m) {
    if (m.type === 'close_channel') {
      if (channel === m.channelId) {
        resetChoices()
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
        const attempt = switching
        perform('load', { id: m.resume }, (error) => {
          if (!error || switching !== attempt || channel !== m.channelId) return
          // A cancelled restore or a conversation revealed in a different tab
          // cannot take ownership of prompts meant for this channel.
          switching.messages.length = 0
          switching.failed = error
          io(reply({ text: error }))
          result(error)
        })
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
        ['set_model', 'set_permission_mode', 'apply_settings', 'set_thinking_level'].includes(
          m.request?.type,
        ))
    ) {
      if (switching.failed) {
        if (m.type === 'io_message') result(switching.failed)
        else
          emit({
            type: 'response',
            requestId: m.requestId,
            response: { type: m.request.type + '_response', error: switching.failed },
          })
        return
      }
      switching.messages.push(m)
      return
    }
    if (
      m.type === 'response' &&
      pending &&
      !switching &&
      !pending.answered &&
      m.requestId === pending.requestId &&
      m.response?.type === 'tool_permission_response'
    ) {
      const decision = m.response.result
      const allowed = decision?.behavior === 'allow'
      pending.answered = true
      if (pending.kind === 'plan') {
        const note = decision?.typedFeedback || ''
        const editMode = allowed && pending.acceptEdits === true
        action('planReview', {
          id: pending.id,
          action: allowed ? 'execute' : note ? 'feedback' : 'discuss',
          note,
          acceptEdits: editMode,
        })
        return
      }
      const question = pending.kind === 'question'
      const answer = decision?.updatedInput?.answers?.[pending.title]
      const acceptEdits =
        allowed &&
        pending.kind === 'edit' &&
        pending.canAcceptEdits &&
        decision?.updatedPermissions?.some(
          (p) => p.type === 'setMode' && p.mode === 'acceptEdits' && p.destination === 'session',
        )
      action('decide', {
        id: pending.id,
        revision: pending.revision,
        ...(acceptEdits ? { acceptEdits: true } : {}),
        ...(allowed && pending.kind === 'edit' && pending.selected ? { selected: pending.selected } : {}),
        approved: allowed && (!question || (typeof answer === 'string' && !!answer.trim())),
        note: question ? answer : decision?.typedFeedback || decision?.message,
      })
      return
    }
    if (m.type === 'io_message' && m.message?.type === 'user') {
      const content = m.message.message.content,
        blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content
      const text = blocks
        .filter((v) => v.type === 'text' && !v.kwAuto)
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
      action('send', { text, messageId: m.message.uuid, auto: blocks.find(v => v.kwAuto)?.kwAuto, mentions: [...choices] })
      resetChoices()
      return
    }
    if (m.type !== 'request') return
    const r = m.request,
      type = r.type
    const send = (extra) =>
      queueMicrotask(() =>
        emit({
          type: 'response',
          requestId: m.requestId,
          response: { type: type + '_response', ...extra },
        }),
      )
    switch (type) {
      case 'init':
        return send({ state: config(), storedConfig: catalog() })
      case 'get_claude_state':
        return send({ config: catalog() })
      case 'get_asset_uris':
        return send({ assetUris: window.assets || {} })
      case 'side_question': {
        const session = state.session.id
        return perform('side', { text: r.question }, (error, response) =>
          send(session === state.session.id ? { error, response } : { error: '会话已切换' }),
        )
      }
      case 'get_memory_dialog':
        return send({ dialog: memoryDialog() })
      case 'read_memory_file':
      case 'write_memory_file':
      case 'delete_memory_file': {
        if (switching || !state.trusted || r.row?.path !== memoryPath)
          return send({ type: 'error', error: '请先打开并信任当前工作区' })
        if (type === 'read_memory_file') return send(memorySnapshot())
        if (
          !snapshot ||
          r.version !== snapshot.version ||
          snapshot.session !== state.session.id ||
          snapshot.content !== (state.memory || '')
        )
          return send({ type: 'error', error: '记忆已更改，请重新加载' })
        const session = state.session.id
        return perform(
          'memorySave',
          { value: type === 'delete_memory_file' ? '' : r.content, previous: snapshot.content },
          (error) => {
            if (error || session !== state.session.id)
              return send({ type: 'error', error: error || '会话已切换' })
            send(type === 'delete_memory_file' ? {} : memorySnapshot())
          },
        )
      }
      case 'set_memory_setting':
        if (
          r.setting !== 'autoMemoryEnabled' ||
          !state.trusted ||
          !state.memory ||
          typeof r.enabled !== 'boolean'
        )
          return send({ error: '请先在受信任的工作区保存记忆' })
        return perform('memoryUse', { value: r.enabled }, (error) =>
          send(error ? { error } : { dialog: memoryDialog() }),
        )
      case 'open_memory_file':
        if (!state.trusted || switching) return send({ type: 'error', error: '请先打开并信任工作区' })
        if (r.row?.path === memoryPath) action('memoryPreview')
        else if (r.row?.path === 'AGENTS.md' || state.project?.rules.includes(r.row?.path))
          action('projectFile', { path: r.row.path })
        else return send({ type: 'error', error: '未找到项目指令' })
        return send({})
      case 'save_opened_memory_files':
        return send({})
      case 'open_help':
        ui.page('help')
        break
      case 'open_config':
        action('openSettings')
        break
      case 'open_in_editor':
      case 'new_conversation_tab':
        if (switching || r.task || r.files?.length) return send({ type: 'error', error: '请在会话中添加附件或启动任务' })
        return perform('newTab', { id: r.sessionId || (type === 'open_in_editor' ? state.session.id : undefined), text: r.initialPrompt },
          error => send(error ? { type: 'error', error } : {}))
      case 'open_claude_in_terminal':
        action('terminalChat')
        break
      case 'set_focus_view':
        action('focus', { value: r.enabled })
        break
      case 'open_account_usage':
        ui.page('account')
        break
      case 'get_output_style':
        return send({
          outputStyle: state.session.outputStyle || 'default',
          availableStyles: ['default', 'concise', 'explanatory'],
        })
      case 'get_output_style_locations':
        return send({ project: [], user: [] })
      case 'get_code_colors':
        return send({ enabled: false })
      case 'get_spend_tags':
      case 'set_spend_tags':
      case 'set_level':
        return send({ type: 'error', error: '此账号不支持该计费选项' })
      case 'get_skills_dialog':
        return send({
          dialog: {
            skills: [...(state.project?.commands || []), ...(state.project?.skills || [])].map((d) => ({
              ...d,
              source: 'project',
              enabled: true,
            })),
          },
        })
      case 'get_mcp_servers':
        return send({ mcpServers: servers() })
      case 'get_hooks_listing':
        ui.page('hooks')
        return send({ listing: null })
      case 'get_terminal_contents':
        // Terminal snapshots require a confirmed picker choice and native consent at send time.
        return send({ content: null })
      case 'get_current_selection':
        return send({ selection: selection() })
      case 'engine_ui_state':
        return send({ available: false })
      case 'list_files_request': {
        if (switching || (m.channelId && m.channelId !== channel)) return send({ files: [] })
        finishLookup()
        const request = uid()
        lookup = { request, send, timeout: setTimeout(() => finishLookup(), 5000) }
        action('files', { query: r.pattern || '', request })
        return
      }
      case 'find_sessions_with_text': {
        const query=String(r.text || '').trim().slice(0,512)
        if (!query || switching) return send({ sessions: [] })
        const session=state.session.id
        return perform('searchSessions', { query }, (error, items) => {
          send({ sessions: !error && session===state.session.id && !switching ? items : [] })
        })
      }
      case 'list_sessions_request':
        return listIndex(() => send({ sessions: history.map(listed), sessionIds: history.map((h) => h.id) }))
      case 'resolve_session_request':
        return listIndex(() => {
          const row = history.find((h) => h.id === r.sessionId)
          send({ session: row && listed(row) })
        })
      case 'get_session_bookmarks':
      case 'update_session_bookmark':
      case 'get_bookmarked_responses': {
        const session = state.session.id
        if (switching || r.sessionId !== session) return send({ type: 'error', error: '会话已切换' })
        const texts = type === 'get_bookmarked_responses'
        const write = type === 'update_session_bookmark'
        return perform(texts ? 'bookmarkedResponses' : write ? 'bookmark' : 'bookmarks',
          texts ? { ids: r.uuids } : write ? { id: r.uuid, value: r.bookmark !== undefined } : {},
          (error, result) => {
            if (error || switching || session !== state.session.id)
              return send({ type: 'error', error: error || '会话已切换' })
            send(texts ? { texts: result } : { bookmarks: result })
          })
      }
      case 'open_url':
        if (r.signIn) ui.page('login')
        else action('link', { url: r.url })
        break
      case 'open_user_settings_file':
        action('openSettingsJson')
        break
      case 'get_session_groups':
        return listIndex(() => send({ groups }))
      case 'set_session_unread':
        return historyAction(send, 'sessions', { ids: [r.sessionKey], op: r.unread ? 'unread' : 'read' }, {})
      case 'get_collapsed_panel_sections':
        return send({ sections: [] })
      case 'get_session_list_filter':
        return send({})
      case 'archive_session':
      case 'unarchive_session':
      case 'unarchive_sessions':
      case 'archive_sessions': {
        const ids = type.endsWith('_sessions') ? r.sessionIds : [r.sessionId]
        if (!Array.isArray(ids)) return send({ error: '无效的会话选择' })
        const selected = r.ifArchived
          ? ids.filter((id) => history.some((h) => h.id === id && h.archived))
          : ids
        if (!selected.length) return send({ sessionIds: [] })
        const op = type.startsWith('archive_') ? 'archive' : 'restore'
        return historyAction(send, 'sessions', { ids: selected, op }, { saved: true, sessionIds: selected })
      }
      case 'set_model': {
        const id = typeof r.model === 'string' ? r.model : r.model?.value
        if (!state.models.some((v) => v.id === id)) return send({ type: 'error', error: '模型不可用' })
        action('model', { model: 'cloud:' + id })
        return send({ applied: { model: id } })
      }
      case 'get_applied_settings':
        return send({ applied: { model: model(), effort: state.effort } })
      case 'list_permission_rules':
      case 'add_permission_rules':
      case 'remove_permission_rule': {
        const session = state.session.id, list = type === 'list_permission_rules', remove = type === 'remove_permission_rule'
        if (switching || !channel || m.channelId !== channel) return send({ error: '请在当前会话打开权限规则' })
        const readonly = !state.trusted || state.session.archived
        const finish = (error, saved) => {
          if (error || switching || session !== state.session.id || channel !== m.channelId)
            return send({ error: error || '会话已切换' })
          ruleVersion = saved?.version
          const defaults = (state.permissionRules || []).map(rule => ({ ...rule, source: 'session' }))
          const custom = (saved?.rules || []).map(rule => ({ ...rule, editability: 'persistent',
            ...(rule.needsConsent && {description: {prefix: '未在本机确认，执行前仍会询问。添加同一条共享规则可确认。'}}) }))
          send({ state: {
            rules: [...custom, ...defaults], originalCwd: state.workspaceRoot || state.workspace || '未打开工作区',
            workspaceDirectories: [], readOnly: readonly,
            revokeSession: state.trusted && state.readApproved ? session : undefined,
          } })
        }
        if (list) return readonly ? finish() : perform('permissionList', {}, finish)
        if (readonly || !ruleVersion || !remove && (!Array.isArray(r.rules) || r.rules.length !== 1))
          return send({ error: '权限规则已失效，请重新加载' })
        return perform('permissionChange', {
          source: remove ? r.source : r.destination, behavior: r.behavior, remove,
          rule: remove ? r.rule : r.rules[0], version: ruleVersion,
        }, finish)
      }
      case 'set_permission_mode':
        if (!['default', 'acceptEdits', 'plan'].includes(r.mode)) return send({ isDeclined: true })
        if (pending?.kind === 'plan' && r.userInitiated === false) {
          pending.acceptEdits = r.mode === 'acceptEdits'
          return send({ success: true })
        }
        action('mode', { mode: { default: 'agent', acceptEdits: 'edits', plan: 'plan' }[r.mode] })
        return send({ success: true })
      case 'apply_settings':
        if (r.settings?.effortLevel)
          action('effort', { model: state.session.model, effort: r.settings.effortLevel })
        break
      case 'set_thinking_level':
        {
          const levels = state.models.find((v) => v.id === model())?.efforts || []
          const effort =
            r.thinkingLevel === 'default_on'
              ? levels.find((v) => v === 'medium') || levels.find((v) => v !== 'none')
              : 'none'
          if (!levels.includes(effort)) return send({ error: '当前模型不支持该思考设置' })
          action('effort', { model: state.session.model, effort })
        }
        break
      case 'webview_focused':
        action('focused', { value: true })
        break
      case 'sign_out':
      case 'logout':
        ui.page('logout')
        break
      case 'open_file':
        if (r.filePath) action('openWorkspaceFile', { path: r.filePath })
        break
      case 'open_diff':
        if (
          switching ||
          r.channelId !== channel ||
          pending?.kind !== 'edit' ||
          r.newFilePath !== pending.path ||
          r.originalFilePath !== pending.path
        )
          return send({ newEdits: [] })
        // This request resolves *on approval* in the installed UI. Returning any
        // edits here would approve the proposal as soon as it becomes visible.
        // The card cancels the request when its permission dialog is resolved.
        if (!pending.answered && !pending.revision && !pending.diffOpened) {
          pending.diffOpened = true
          action('preview', { id: pending.id })
        }
        return
      case 'accept_diff':
        // There is no Webview-owned editor. Fall back to a permission response
        // bound to the current request ID, never a path-only approval.
        return send({ found: false })
      case 'open_session_changes':
        action('changes')
        break
      case 'open_plan': {
        const plan = state.rows.findLast(
          (row) => row.role === 'assistant' && row.mode === 'plan' && !row.partial && !row.calls?.length,
        )
        if (!plan || switching) return send({ opened: false })
        return perform('planDocument', { id: plan.id }, (error) => send({ opened: !error, error }))
      }
      case 'rewind_code': {
        const session = state.session.id,
          id = r.userMessageId,
          dryRun = r.dryRun === true
        const previous = rewindPreview
        if (
          switching ||
          m.channelId !== channel ||
          !id ||
          (!dryRun && (previous?.session !== session || previous.id !== id || !previous.checkpoint))
        )
          return send({ type: 'error', error: '请在当前会话重新预览回退范围' })
        const preview = { session, id }
        rewindPreview = dryRun ? preview : undefined
        return perform(
          'rewindFiles',
          { id, dryRun, checkpoint: dryRun ? undefined : previous.checkpoint },
          (error, result) => {
            if (error || switching || state.session.id !== session || (dryRun && rewindPreview !== preview))
              return send({ type: 'error', error: error || '回退预览已失效' })
            const { checkpoint, ...summary } = result
            if (dryRun && summary.canRewind) preview.checkpoint = checkpoint
            send(summary)
          },
        )
      }
      case 'fork_conversation': {
        const source = state.session.id
        if (switching || source !== r.forkedFromSession || state.phase !== 'idle')
          return send({ type: 'error', error: '请等待当前会话完成后再创建分支' })
        return perform(
          'forkSession',
          { id: r.resumeSessionAt, manual: r.startsInManual === true },
          (error, item) => {
            if (error || !item?.id || state.session.id !== source || switching)
              return send({ type: 'error', error: error || '会话已切换' })
            history.unshift(item)
            send({ sessionId: item.id })
          },
        )
      }
      case 'export_conversation':
        return perform('exportText', {}, (error, result) =>
          send(error ? { error } : { text: result, defaultFilename: 'KinoWeft.md', saveAvailable: true }),
        )
      case 'open_export_document':
        return perform('export', {}, (error) => send({ error }))
      case 'get_session_request': {
        // Opening a transcript is followed by a channel launch. Only the launch switches the host.
        if (r.before) {
          const session = state.session.id
          if (switching || r.sessionId !== session) return send({ type: 'error', error: '会话已切换' })
          return perform('olderMessages', { id: r.sessionId, before: r.before }, (error, page) => {
            if (error || switching || session !== state.session.id)
              return send({ type: 'error', error: error || '会话已切换' })
            send({ messages: transcriptMessages(page.rows), older: page.older, mentionedFiles: [] })
          })
        }
        const item = history.find((x) => x.id === r.sessionId)
        if (!item) return send({ type: 'error', error: '未找到会话' })
        return send({ session: { ...item, messages: [] }, messages: [] })
      }
      case 'get_lost_prompts':
        return send({ lost: [] })
      case 'change_queued_message': {
        if (switching || !channel || m.channelId !== channel || !queued.has(r.uuid) || !['cancel','send_now'].includes(r.change))
          return send({ done: false })
        const session = state.session.id
        return perform(r.change === 'cancel' ? 'dequeue' : 'sendQueuedNow', { id: r.uuid }, error => {
          if (error) return send({ type: 'error', error })
          send({ done: !switching && session === state.session.id && channel === m.channelId })
        })
      }
      case 'run_in_background':
      case 'stop_subagent':
      case 'get_task_output': {
        const detach = type === 'run_in_background'
        const job = state.jobs?.find(item => detach ? item.toolUseId && item.toolUseId === r.command?.tool_use_id && item.canDetach : item.id === r.command?.task_id)
        if (!job || switching || !channel || channel !== m.channelId)
          return send({ type: 'error', error: '当前会话中没有该任务' })
        if (type === 'get_task_output') {
          const output = job.output, bytes = new TextEncoder().encode(output).length
          return send({ output, totalBytes: job.totalBytes ?? bytes, truncated: !!job.truncated })
        }
        const session = state.session.id
        return perform(detach ? 'detachJob' : 'stopJob', { id: job.id }, error => {
          if (error || switching || session !== state.session.id || channel !== m.channelId)
            return send({ type: 'error', error: error || '会话已切换' })
          send(detach ? { backgrounded: true } : {})
        })
      }
      case 'get_subagent_transcript': {
        const session = state.session.id
        const job = state.jobs?.find(item => item.target && (item.id === r.agentId || item.target === r.agentId))
        if (!job || switching || session !== r.sessionId) return send({ type: 'error', error: '未找到子任务' })
        return perform('subagentTranscript', { id: job.id }, (error, data) => {
          if (error || switching || session !== state.session.id) return send({ type: 'error', error: error || '会话已切换' })
          const messages = transcriptMessages(data.rows, data.sessionId), n = r.after?.count
          const from = Number.isSafeInteger(n) && n > 0 && messages[n-1]?.uuid === r.after.uuid ? n : 0
          send({ messages: messages.slice(from), from })
        })
      }
      case 'get_sandbox_dialog':
      case 'get_plugin_options':
      case 'list_plugins':
      case 'list_marketplaces':
        ui.page(type === 'get_sandbox_dialog' ? 'sandbox' : 'plugins')
        return send({ type: 'error', error: '请在工作区工具面板管理此设置' })
      case 'get_design_login_dialog':
      case 'get_chrome_dialog':
      case 'get_chrome_browsers':
        return send({ type: 'error', error: '当前版本不支持此浏览器集成' })
      case 'engine_ui_detach':
        return send({})
      case 'generate_session_title':
        return send({ title: state.session.title })
      case 'is_process_idle':
        return send({ isIdle: state.phase === 'idle' })
      case 'get_usage':
        return send({ usage: state.usage })
      case 'get_context_usage':
        return send({ totalTokens: state.estimated })
      case 'rename_session':
        return historyAction(
          send,
          'renameSession',
          {
            id: r.sessionId,
            previous: history.find((h) => h.id === r.sessionId)?.title || state.session.title,
            title: r.title,
          },
          { skipped: false },
        )
      case 'get_status':
        return send({
          sections: [
            {
              title: 'KinoWeft',
              rows: [
                { label: '账号', value: state.profile.user.email || '已登录' },
                { label: '模型', value: state.models.find((v) => v.id === model())?.name || model() },
                { label: '会话', value: state.session.title || '新会话' },
                { label: '状态', value: state.phase },
              ],
            },
            {
              title: '工作区',
              rows: [
                { label: '目录', value: state.workspaceRoot || state.workspace || '未打开' },
                { label: '信任', value: state.trusted ? '已信任' : '未信任' },
                { label: 'CLI', value: state.cliReady ? '已就绪' : '不可用' },
                { label: '外部工具', value: state.toolNames.filter(enabled).join('、') || (state.toolNames.length ? '已停用' : '未配置') },
              ],
            },
          ],
        })
      case 'open_markdown_preview':
        if (pending?.kind === 'plan' && r.content === pending.detail)
          action('planDocument', { id: pending.id })
        break
      case 'show_notification':
        if (pending && document.hidden) action('reviewNotification', { id: pending.id })
        break
      case 'close_plan_preview':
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
      if(old?.transcriptWidth!==state.transcriptWidth)
        document.documentElement.style.setProperty('--kw-transcript-width',`${state.transcriptWidth??1280}px`)
      if (loaded && state.scope !== scope) {
        // The host replaces the old document. Never navigate a Webview to about:blank.
        document.getElementById('root').style.display = 'none'
        if (!state.profile) ui.update(state)
        return
      }
      if (!state.profile && !loaded) document.getElementById('root').replaceChildren()
      ui.update(state)
      if (!state.profile || state.auth?.stage === 'restoring') return
      if (switching?.target && state.session.id !== switching.target) return
      if (!loaded) {
        if (state.loading) return
        load()
        return
      }
      if (old?.automatic?.id !== state.automatic?.id || old?.trusted !== state.trusted) call('selection_changed', { selection: selection() })
      if (old?.session.model !== state.session.model || old?.catalogVersion !== state.catalogVersion ||
          JSON.stringify(old?.spinnerVerbs)!==JSON.stringify(state.spinnerVerbs) ||
          ['focusMode','contextUsageThreshold','useCtrlEnterToSend','attachOpenFile','attachSelection','escapeStopsGeneration','showMessageTimestamps','scrollToBottomOnSend','pinPrompt'].some(k=>old?.[k]!==state[k]))
        call('update_state', { state: config(), config: catalog() })
      if (old?.session.id !== state.session.id && channel) init()
      else sync()
    } else if (m.type === 'files') {
      if (lookup && m.request === lookup.request && m.session === state.session.id) finishLookup(m.items)
    } else if (m.type === 'panelResult') {
      const complete = operations.get(m.request)
      if (!complete) return
      operations.delete(m.request)
      complete(m.error, m.result)
    } else if (m.type === 'refreshHistory' && loaded) {
      call('session_store_changed')
      call('session_groups_changed')
    } else if (m.type === 'history' && m.request === 'panel') {
      if (!indexRequest || m.token !== indexRequest.token) return
      const { waiters } = indexRequest
      indexRequest = undefined
      if (m.session !== state.session.id) {
        for (const ready of waiters) listIndex(ready)
        return
      }
      history = m.items
      groups = m.groups || []
      for (const ready of waiters) ready()
    } else if (
      (m.type === 'snippet' || m.type === 'draft') &&
      (!m.session || m.session === state.session.id) &&
      !switching
    )
      call('insert_at_mention', { text: m.text })
    else if (m.type === 'screen' && ['login', 'logout', 'account'].includes(m.name))
      ui.page(state.profile ? m.name : 'login')
    else if (m.type === 'shortcut' && m.action === 'lastMessage') call('focus_last_message')
    else if (m.type === 'reference' && m.session === state.session.id && !switching)
      call('insert_at_mention', { text: m.reference + ' ' })
    else if (m.type === 'screen' && m.name === 'settings') action('openSettings')
    else if (m.type === 'walletNotice') ui.walletNotice(m.text)
    else if (m.type === 'notify' && ui.active()) ui.notify(m.text)
    else if (m.type === 'notify' && channel) {
      io(reply({ text: m.text }))
      if (pending?.answered) {
        pending = undefined
        syncApproval()
      } else if (sending) result(m.text)
    }
  })
  action('ready')
})()
