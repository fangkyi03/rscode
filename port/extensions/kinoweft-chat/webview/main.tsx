import { PermissionEditor } from './permissions.tsx'
import { WalletBar } from './wallet.tsx'
import { ExternalTools } from './external.tsx'
import { CommandMenu, ChatHelp } from './command-menu.tsx'
import { commandWithArgs } from './local-command.ts'
import { Recall } from './recall.ts'
import { referenceName, mentionAt, insertReference, hasReference, dropReference } from '../src/references.ts'
import { render, type ComponentChildren } from 'preact'
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'
import {
  PencilLine,
  Gauge,
  Plus,
  History,
  PanelTopOpen,
  Ellipsis,
  ArrowUp,
  AtSign,
  Check,
  FileText,
  FolderOpen,
  Paperclip,
  SquareSlash,
  Square,
  Settings,
  Settings2,
  ArrowUpRight,
  BookOpen,
  Sparkles,
  Terminal,
  FileSearch,
  ChevronRight,
  ShieldCheck,
  ShieldOff,
  X,
  Bookmark,
  GitBranch,
  Clock3,
  Globe,
  Hand,
  TextSelect,
  MessageSquare,
  LoaderCircle,
  ArrowDown,
  ArrowLeft,
  Search,
  Layers,
  CornerDownLeft,
  Lightbulb,
  PanelRight,
  RefreshCw,
  UserRound,
} from 'lucide-preact'
import {
  effortLabels,
  supportedEfforts,
  type Effort,
  modes,
  modelKey,
  type PublicState,
  type Mode,
  type Action,
  type Summary,
  type Row,
} from '../src/types.ts'
import { SignIn, SignOut, Account } from './login.tsx'
import { Rewind } from './rewind.tsx'
import { PlanReview, Queue } from './review.tsx'
import { Project, Tasks, OutputStyles, CommandPolicy, Agents, ContextUsage } from './project.tsx'
import { TitleInput, Start, HistoryMenu, Turns, Activity } from './conversation.tsx'
import { EffortControl } from './effort.tsx'
import { ModelMenu } from './model-menu.tsx'
import { Find } from './find.tsx'
import { ApprovalBox } from './approval.tsx'
import { ReplySelection, SidePanel } from './side.tsx'
import { BrowserPanel } from './browser.tsx'
import './style.css'
declare function acquireVsCodeApi(): {
  postMessage: (m: Action) => void
  getState: () => { drafts?: Record<string, string>; id?: string; scope?: string } | undefined
  setState: (data: unknown) => void
}
const vscode = acquireVsCodeApi(),
  saved = vscode.getState() ?? {},
  drafts = saved.drafts ?? {}
const Icon = ({
  label,
  children,
  onClick,
  active = false,
}: {
  label: string
  children: ComponentChildren
  onClick: () => void
  active?: boolean
}) => (
  <button class={'icon' + (active ? ' active' : '')} aria-label={label} title={label} onClick={onClick}>
    {children}
  </button>
)
const short = (v: string) => v.split('/').pop() || v
function selectionLabel(chip: NonNullable<PublicState['automatic']>) {
  const lines = chip.kind === 'selection' && /#(\d+)(?:-(\d+))?$/.exec(chip.label)
  return lines
    ? `已选 ${Math.max(1, Number(lines[2] ?? lines[1]) - Number(lines[1]) + 1)} 行`
    : short(chip.label)
}
const commands = [
  ['new', '新建会话'],
  ['history', '搜索历史会话'],
  ['model', '选择模型'],
  ['effort', '调整思考强度'],
  ['plan', '进入计划模式'],
  ['agent', '手动确认修改'],
  ['edits', '接受编辑'],
  ['bypass', '跳过全部确认（危险）'],
  ['permissions', '工具与权限'],
  ['sandbox', '命令与外部工具限制'],
  ['output-style', '输出风格'],
  ['plugins', '管理插件'],
  ['compact', '压缩上下文'],
  ['fork', '创建会话分支'],
  ['btw', '临时提问，不写入会话'],
  ['copy', '复制最后一条回复'],
  ['export', '导出 Markdown'],
  ['bookmarks', '查看书签'],
  ['find', '搜索此会话'],
  ['changes', '查看更改'],
  ['undo', '撤销上次编辑'],
  ['rewind', '回退到指定提问'],
  ['help', '查看使用帮助'],
  ['feedback', '生成问题报告'],
  ['instructions', '打开项目指令'],
  ['terminal', '在终端中打开 KinoWeft'],
  ['tasks', '任务列表与后台进程'],
  ['memory', '项目记忆与规则'],
  ['agents', '助手与子任务'],
  ['hooks', '项目 Hooks'],
  ['skills', '技能与命令'],
  ['mcp', 'MCP、插件与技能'],
  ['focus', '切换精简视图'],
  ['status', '当前账号与积分'],
  ['usage', '查看用量明细'],
  ['login', '切换账号'],
  ['logout', '退出登录'],
  ['account', '账户与积分'],
  ['settings', '聊天设置'],
  ['resume', '恢复会话'],
  ['clear', '开始新会话'],
  ['rename', '重命名本会话'],
  ['context', '查看上下文用量'],
]
const effortHints: Record<Effort, string> = {
  default: '使用模型的默认设置',
  none: '不启用额外推理',
  minimal: '适合简单补全与格式调整',
  low: '优先响应速度，适合简单问题',
  medium: '平衡速度与推理，适合日常开发',
  high: '适合复杂调试和多文件修改',
  xhigh: '适合深度分析，可能消耗更多积分',
  max: '模型支持的最高强度，耗时可能更长',
}
const modeOrder: Mode[] = ['agent', 'edits', 'bypass', 'plan']
const nextMode = (mode: Mode, allowBypass = true) => {
  const order = allowBypass ? modeOrder : modeOrder.filter((m) => m !== 'bypass')
  return order[(order.indexOf(mode) + 1) % order.length]
}
const descriptions = {
  ask: '当前工作区或模型无法使用工具',
  plan: '读取和分析代码，先审阅方案',
  agent: '逐项确认修改和命令',
  edits: '自动应用普通文件编辑，命令仍需确认',
  bypass: '自动允许读取、编辑、命令与外部工具（仅可信工作区）',
}
function App() {
  const [side, showSide] = useState(false)
  const [browserOpen, showBrowser] = useState(false),
    [sideDraft, writeSide] = useState('')
  const [recall] = useState(() => new Recall())
  const [searchingFiles, setSearchingFiles] = useState(false)
  const [mention, setMention] = useState<ReturnType<typeof mentionAt>>()
  const insertedCaret = useRef<number>(),
    fileRequest = useRef(0),
    attaching = useRef(new Set<string>())
  const [renaming, rename] = useState(false)
  const [rewind, showRewind] = useState<Row | 'picker'>()
  const [s, set] = useState<PublicState>(),
    [draft, update] = useState(''),
    [menu, popup] = useState(''),
    [screen, open] = useState(''),
    [q, search] = useState(''),
    [items, results] = useState<Summary[]>([]),
    [files, matches] = useState<string[]>([]),
    [archived, archive] = useState(false),
    [idx, highlight] = useState(0),
    [toast, say] = useState(''),
    [away, scrollAway] = useState(false),
    [historyVersion, refreshHistory] = useState(0),
    [hasMore, moreHistory] = useState(false)
  const current = useRef(''),
    draftScope = useRef(saved.scope),
    state = useRef<PublicState>(),
    input = useRef<HTMLTextAreaElement>(null),
    body = useRef<HTMLDivElement>(null),
    stick = useRef(true),
    composing = useRef(false),
    timer = useRef<number>(),
    submitted = useRef(''),
    historyRequest = useRef(0)
  const send = (type: string, data: Record<string, unknown> = {}) =>
    vscode.postMessage({ type, session: current.current, ...data })
  const notify = (text: string) => {
    say(text)
    clearTimeout(timer.current)
    timer.current = window.setTimeout(() => say(''), 3200)
  }
  const change = (text: string) => {
    if (!draftScope.current || !current.current) return
    recall.cancel()
    update(text)
    drafts[current.current] = text
    vscode.setState({ id: current.current, scope: draftScope.current, drafts })
  }
  const recalled = (text: string | undefined, older: boolean) => {
    if (text === undefined) return
    fileRequest.current++
    setMention(undefined)
    matches([])
    popup('')
    change(text)
    const caret = older ? 0 : text.length
    if (input.current?.value === text) input.current.setSelectionRange(caret, caret)
    else insertedCaret.current = caret
  }
  const insert = (reference: string, at?: { start: number; end: number }) => {
    const t = input.current,
      text = drafts[current.current] ?? ''
    const value = insertReference(
      text,
      reference,
      at?.start ?? t?.selectionStart ?? text.length,
      at?.end ?? t?.selectionEnd ?? text.length,
    )
    change(value.text)
    popup('')
    setMention(undefined)
    fileRequest.current++
    insertedCaret.current = value.caret
  }
  useLayoutEffect(() => {
    const t = input.current,
      caret = insertedCaret.current
    if (t && caret != null) {
      insertedCaret.current = undefined
      t.focus()
      t.setSelectionRange(caret, caret)
    }
  }, [draft, menu, screen])
  const focus = () => requestAnimationFrame(() => input.current?.focus())
  const resetHistory = () => {
    historyRequest.current++
    results([])
    moreHistory(false)
  }
  const page = (name = '') => {
    if (name === 'settings') {
      popup('')
      send('openSettings')
      return
    }
    historyRequest.current++
    if (name === 'history') {
      results(state.current?.recent ?? [])
      moreHistory(false)
    }
    popup('')
    open(name)
    search('')
    archive(false)
    if (current.current) send('screen', { name })
    if (!name) focus()
  }
  const anchor = useRef('')
  const locate = (id: string) => {
    anchor.current = id
    if (!id) {
      bottom()
      return
    }
    stick.current = false
    requestAnimationFrame(() => {
      const el = document.getElementById('entry-' + id)
      if (!el) return
      const group = el.closest<HTMLDetailsElement>('.focus-fold')
      if (group) group.open = true
      const tool = el.querySelector<HTMLDetailsElement>('details.trace')
      if (tool) tool.open = true
      el.scrollIntoView({ block: 'center' })
      el.focus({ preventScroll: true })
    })
  }
  const shortcut = (action: string) => {
    if (action === 'previousPrompt' || action === 'nextPrompt') {
      const from = document.activeElement?.closest('[id^="entry-"]')?.id.slice(6) ?? anchor.current
      send('prompt', { direction: action === 'previousPrompt' ? -1 : 1, id: from })
      return
    }
    if (action === 'lastMessage') {
      if (state.current?.pending || state.current?.plan) {
        document
          .querySelector<HTMLElement>('.approval .decision,.approval textarea,.plan-review button')
          ?.focus()
        return
      }
      if (state.current?.later) {
        send('latest')
        return
      }
      const rows = state.current?.rows,
        entry = rows?.findLast((r) => r.text || r.role !== 'assistant')
      if (entry) locate(entry.id)
      else focus()
      return
    }
    if (action === 'focusView') send('focus')
  }
  const bottom = () => {
    anchor.current = ''
    stick.current = true
    scrollAway(false)
    requestAnimationFrame(() => {
      if (stick.current && body.current) body.current.scrollTop = body.current.scrollHeight
    })
  }
  useEffect(() => {
    const receive = (e: MessageEvent) => {
      const m = e.data
      if (m.type === 'state') {
        const v = m.state as PublicState
        // The host reports a temporary guest session while it checks the CLI login.
        // Don't bind saved text to that session or discard it before the check finishes.
        const restoring = v.auth?.stage === 'restoring'
        const scopeChanged = !restoring && draftScope.current !== v.scope
        const changed =
          current.current !== v.session.id || scopeChanged || state.current?.auth?.stage === 'restoring'
        if (changed || !v.profile) {
          showSide(false)
          writeSide('')
        }
        if (changed) {
          recall.reset()
          rename(false)
          if (scopeChanged) {
            for (const k of Object.keys(drafts)) delete drafts[k]
            draftScope.current = v.scope
            resetHistory()
            say('')
          }
          insertedCaret.current = undefined
          setSearchingFiles(false)
          attaching.current.clear()
          fileRequest.current++
          setMention(undefined)
          matches([])
          current.current = restoring ? '' : v.session.id
          if (restoring) update('')
          else change(drafts[v.session.id] ?? '')
          page('')
          showRewind(undefined)
          bottom()
          submitted.current = ''
        }
        if (state.current?.pending?.id !== v.pending?.id || state.current?.plan?.id !== v.plan?.id) {
          if (v.pending || v.plan) {
            showSide(false)
            showRewind(undefined)
            popup('')
            open('')
            send('screen', { name: '' })
            bottom()
          } else focus()
        }
        if (
          v.profile &&
          v.auth?.stage === 'signedIn' &&
          ['waiting', 'opening', 'exchanging'].includes(state.current?.auth?.stage || '')
        )
          page('')
        state.current = v
        set(v)
      } else if (m.type === 'accepted' && m.session === current.current) {
        recall.reset()
        if (submitted.current === drafts[current.current]) change('')
        submitted.current = ''
        popup('')
        focus()
        if (state.current?.scrollToBottomOnSend !== false) bottom()
      } else if (m.type === 'recall' && m.session === current.current)
        recalled(recall.receive(m.request, m.item), true)
      else if (m.type === 'notify' || m.type === 'walletNotice') {
        submitted.current = ''
        notify(m.text)
      } else if (m.type === 'locate' && m.session === current.current) locate(m.id)
      else if (m.type === 'shortcut') shortcut(m.action)
      else if (m.type === 'refreshHistory') refreshHistory((n) => n + 1)
      else if (
        m.type === 'history' &&
        m.session === current.current &&
        m.request === historyRequest.current
      ) {
        results((prev) => (m.offset ? [...prev, ...m.items] : m.items))
        moreHistory(m.more)
      } else if (m.type === 'files' && m.session === current.current && m.request === fileRequest.current) {
        matches(m.items)
        setSearchingFiles(false)
        highlight(0)
      } else if (m.type === 'reference' && m.session === current.current) {
        insert(m.reference)
      } else if (m.type === 'attached' && m.session === current.current) {
        attaching.current.delete(m.reference)
        if (!hasReference(drafts[current.current] ?? '', m.reference) && m.id) send('remove', { id: m.id })
      } else if (m.type === 'attachFailed' && m.session === current.current) {
        attaching.current.delete(m.reference)
        change(dropReference(drafts[current.current] ?? '', m.reference))
      } else if (m.type === 'draft' && (!m.session || m.session === current.current)) {
        change(m.text)
        focus()
      } else if (m.type === 'screen') page(m.name)
      else if (m.type === 'focus') {
        page('')
        focus()
      } else if (m.type === 'snippet' && m.session === current.current) {
        change((drafts[current.current] || '') + m.text)
        focus()
      } else if (m.type === 'browserNavigate' && typeof m.url === 'string' && m.url.trim()) {
        page('')
        showSide(false)
        showBrowser(true)
        send('browserNavigate', { url: m.url.trim() })
      }
    }
    const focused = () => send('focused', { value: document.hasFocus() })
    window.addEventListener('focus', focused)
    window.addEventListener('blur', focused)
    window.addEventListener('message', receive)
    send('ready', { id: saved.id })
    focused()
    return () => {
      window.removeEventListener('message', receive)
      window.removeEventListener('focus', focused)
      window.removeEventListener('blur', focused)
    }
  }, [])
  useLayoutEffect(() => {
    if ((!screen || screen === 'history') && stick.current && body.current)
      body.current.scrollTop = body.current.scrollHeight
  }, [s?.stream, s?.rows.length, s?.phase, screen])
  useEffect(() => {
    const t = input.current
    if (t) {
      t.style.height = 'auto'
      t.style.height = Math.min(180, Math.max(36, t.scrollHeight)) + 'px'
    }
  }, [draft, screen, s?.pending?.id, s?.plan?.id])
  useEffect(() => {
    if (screen === 'history') {
      const timer = setTimeout(
        () => send('history', { query: q, archived, request: ++historyRequest.current }),
        100,
      )
      return () => clearTimeout(timer)
    }
  }, [screen, q, archived, historyVersion])
  useLayoutEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || composing.current) return
      const v = state.current,
        cmd = e.metaKey || e.ctrlKey
      if (rewind) return
      if (side && e.key === 'Escape') {
        e.preventDefault()
        showSide(false)
        focus()
        return
      }
      if (cmd && e.key === 'Escape' && v?.profile) {
        e.preventDefault()
        send(e.shiftKey ? 'newTab' : 'editorFocus')
        return
      }
      if (v?.profile && e.shiftKey && e.key === 'Tab' && (!menu || menu === 'mode')) {
        e.preventDefault()
        if (!e.repeat) send('mode', { mode: nextMode(v.session.mode, v.allowDangerouslySkipPermissions !== false) })
        return
      }
      if (
        menu &&
        ['mode', 'attach', 'effort', 'more', 'context'].includes(menu) &&
        ['ArrowDown', 'ArrowUp', 'Enter'].includes(e.key)
      ) {
        const buttons = [...document.querySelectorAll<HTMLButtonElement>('.popup button:not(:disabled)')]
        if (buttons.length) {
          e.preventDefault()
          const index = buttons.indexOf(document.activeElement as HTMLButtonElement)
          const start = Math.max(
            0,
            buttons.findIndex((b) => b.classList.contains('selected')),
          )
          if (e.key === 'Enter') buttons[index < 0 ? start : index].click()
          else
            buttons[
              index < 0
                ? e.key === 'ArrowDown'
                  ? 0
                  : buttons.length - 1
                : (index + (e.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length
            ].focus()
          return
        }
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        if (v?.auth?.stage === 'waiting') {
          document.querySelector<HTMLButtonElement>('.cancel-login')?.click()
          return
        }
        if (menu) {
          popup('')
          focus()
        } else if (screen) page('')
        else if (v?.pending) return
        else if (v && v.phase !== 'idle' && v.escapeStopsGeneration !== false) send('stop')
        else focus()
        return
      }
      if (!v?.profile || !cmd) return
      if (e.altKey && ['ArrowUp', 'ArrowDown'].includes(e.key)) {
        e.preventDefault()
        shortcut(e.key === 'ArrowUp' ? 'previousPrompt' : 'nextPrompt')
      } else if (e.ctrlKey && e.altKey && e.key.toLowerCase() === 'f') {
        e.preventDefault()
        shortcut('focusView')
      } else if (e.key.toLowerCase() === 'f' && !e.altKey) {
        e.preventDefault()
        page('find')
      } else if (e.key.toLowerCase() === 'n' && !e.shiftKey && v.enableNewConversationShortcut) {
        e.preventDefault()
        send('new')
      }
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [menu, screen, rewind, side])
  useEffect(() => {
    if (mention && menu === 'files') {
      const request = fileRequest.current
      const timer = setTimeout(() => send('files', { query: mention.query, request }), 85)
      return () => clearTimeout(timer)
    }
  }, [mention, menu])
  useEffect(() => {
    if (!menu) return
    const dismiss = (event: Event) => {
      const target = event.target
      if (
        target instanceof Element &&
        !target.closest('.popup,.controls,.composer textarea,header button,.review-tools')
      )
        popup('')
    }
    document.addEventListener('pointerdown', dismiss)
    document.addEventListener('focusin', dismiss)
    return () => {
      document.removeEventListener('pointerdown', dismiss)
      document.removeEventListener('focusin', dismiss)
    }
  }, [menu])
  if (!s)
    return (
      <div class="boot">
        <LoaderCircle class="spin" />
        正在连接编辑器…
      </div>
    )
  const feedback = toast && (
    <div role="status" class="toast">
      {toast}
    </div>
  )
  const signing =
    !!s.auth && ['waiting', 'opening', 'exchanging', 'signingOut', 'restoring'].includes(s.auth.stage)
  if (!s.profile || signing || screen === 'login' || screen === 'logout')
    return (
      <div class="app auth-backdrop">
        <div class="kw-panel" role="dialog" aria-label="KinoWeft">
          <strong>KinoWeft</strong>
          {s.profile && !signing && screen === 'logout' ? (
            <SignOut s={s} page={page} send={send} />
          ) : (
            <SignIn key={s.auth?.attempt ?? s.auth?.stage} s={s} page={page} send={send} />
          )}
        </div>
        {feedback}
      </div>
    )
  const model = s.models.find((m) => modelKey(m) === s.session.model),
    busy = s.phase !== 'idle',
    isEmpty = !s.rows.length && !s.stream && !busy
  const toggle = (key: string) => {
    if (screen === 'history') {
      open('')
      send('screen', { name: '' })
    }
    popup(menu === key ? '' : key)
    highlight(0)
    if (!['model', 'palette'].includes(key) || menu === key) focus()
  }
  const pick = (id: string) => {
    send('load', { id })
    page('')
  }
  const openSide = () => {
    popup('')
    showSide(true)
  }
  const useSelection = (text: string, ask: boolean) => {
    const quote =
      text
        .split('\n')
        .map((line) => '> ' + line)
        .join('\n') + '\n\n'
    if (ask) {
      if (quote.length + sideDraft.length > 20000) {
        notify('引用过长，请缩小选区')
        return
      }
      writeSide(quote + sideDraft)
      openSide()
    } else {
      change(quote + draft)
      popup('')
      insertedCaret.current = quote.length + draft.length
      focus()
    }
  }
  const cmd = (name: string) => {
    popup('')
    if (['model', 'commands', 'attach', 'mode', 'effort'].includes(name)) {
      toggle(name)
      return
    }
    if (name === 'rewind') {
      showRewind('picker')
      return
    }
    if (name === 'file') {
      send('attach', { kind: 'file' })
      return
    }
    if (name === 'mention') {
      startMention()
      return
    }
    if (name === 'instructions') {
      send('projectFile', { path: 'AGENTS.md' })
      return
    }
    if (name === 'terminal' || name === 'terminalChat') {
      send('terminalChat')
      return
    }
    if (name === 'feedback' || name === 'problemReport') {
      send('problemReport')
      return
    }
    if (name === 'help') {
      page('help')
      return
    }
    if (name === 'commands') {
      popup('palette')
      return
    }
    if (name === 'clear') {
      send('new')
      return
    }
    if (name === 'resume') {
      page('history')
      return
    }
    if (name === 'rename') {
      if (s.total && !busy) rename(true)
      else notify('请在会话回复完成后重命名')
      return
    }
    if (name === 'plugins') {
      page('mcp')
      return
    }
    if (['sandbox', 'output-style', 'agents'].includes(name)) {
      page(name)
      return
    }
    if (name === 'context') {
      toggle('context')
      return
    }
    if (name === 'status') {
      page('account')
      return
    }
    if (name === 'login' || name === 'logout') {
      page(name)
      return
    }
    if (['memory', 'skills', 'hooks'].includes(name)) {
      page('project')
      return
    }
    if (['plan', 'agent', 'edits', 'bypass'].includes(name)) send('mode', { mode: name })
    else if (
      [
        'history',
        'find',
        'bookmarks',
        'changes',
        'tasks',
        'account',
        'mcp',
        'permissions',
        'settings',
      ].includes(name)
    )
      page(name)
    else if (name === 'btw') openSide()
    else send(name)
  }
  const findMention = (v: string, caret: number) => {
    fileRequest.current++
    matches([])
    highlight(0)
    const token = mentionAt(v, caret)
    setMention(token)
    setSearchingFiles(!!token)
    popup(/^\/[^\s/]*$/u.test(v) ? 'commands' : token ? 'files' : '')
  }
  const startMention = () => {
    const t = input.current
    if (!t) return
    const before = draft.slice(0, t.selectionStart),
      after = draft.slice(t.selectionEnd)
    const head = before + (before && !/\s$/u.test(before) ? ' ' : '') + '@'
    const value = head + (after && !/^\s/u.test(after) ? ' ' : '') + after
    insertedCaret.current = head.length
    change(value)
    findMention(value, head.length)
    for (const a of s.attachments)
      if (a.reference && hasReference(draft, a.reference) && !hasReference(value, a.reference))
        send('remove', { id: a.id })
  }
  const typed = (t: HTMLTextAreaElement) => {
    const v = t.value
    change(v)
    findMention(v, t.selectionStart)
    for (const a of s.attachments)
      if (a.reference && hasReference(draft, a.reference) && !hasReference(v, a.reference))
        send('remove', { id: a.id })
  }
  const choices =
    menu === 'commands'
      ? [
          ...commands,
          ...(s.project?.commands ?? []).map((d) => [d.name, d.description]),
          ...s.skillNames.map((n) => [
            n,
            s.project?.skills.find((d) => d.name === n)?.description || '使用工作区技能',
          ]),
        ]
          .filter(([n], i, rows) => i === rows.findIndex((x) => x[0] === n))
          .filter(
            ([n, t]) =>
              !draft.startsWith('/') ||
              n.toLowerCase().includes(draft.slice(1).toLowerCase()) ||
              t.includes(draft.slice(1)),
          )
      : menu === 'files'
        ? files.map((f) => [f, ''])
        : []
  const choose = (n: string) => {
    if (menu === 'files') {
      if (!mention) return
      const reference = referenceName(n)
      insert(reference, mention)
      attaching.current.add(reference)
      send('attach', { kind: 'mention', path: n })
    } else {
      if (draft.startsWith('/')) change('')
      if (s.project?.commands.some((d) => d.name === n) && !commands.some((x) => x[0] === n)) {
        change('/' + n + ' ')
        popup('')
      } else if (s.skillNames.includes(n) && !commands.some((x) => x[0] === n)) {
        send('attach', { kind: 'skill', path: n })
        popup('')
      } else cmd(n)
    }
    if (n !== 'btw' && n !== 'rename' && n !== 'model' && n !== 'history' && n !== 'resume') focus()
  }
  const submit = () => {
    if (composing.current) return
    if (['files', 'commands'].includes(menu) && choices[idx]) {
      choose(choices[idx][0])
      return
    }
    if (menu === 'files') return
    const btw = draft.trim().match(/^\/btw(?:\s+([\s\S]+))?$/)
    if (btw) {
      if (btw[1] && !model) {
        toggle('model')
        return
      }
      if (btw[1]?.length > 20000) {
        notify('临时追问过长，请拆分问题')
        return
      }
      if (btw[1]) send('side', { text: btw[1] })
      change('')
      openSide()
      return
    }
    if (attaching.current.size) {
      notify('正在添加引用，请稍后发送')
      return
    }
    if (!draft.trim() && !s.attachments.length) return
    const local = draft.trim().match(/^\/([\w-]+)$/)?.[1]
    if (local && commands.some(([name]) => name === local)) {
      change('')
      cmd(local)
      return
    }
    if (
      commandWithArgs(
        draft,
        s,
        (type, data) => {
          send(type, data)
          change('')
          recall.reset()
        },
        notify,
      )
    )
      return
    if (!model) {
      toggle('model')
      return
    }
    if (!s.profile) {
      page('account')
      return
    }
    if (submitted.current && submitted.current === draft) return
    if (s.later && s.scrollToBottomOnSend !== false) send('latest')
    recall.cancel()
    submitted.current = draft
    send('send', { text: draft, auto: s.automatic?.id })
    popup('')
    if (s.scrollToBottomOnSend !== false) bottom()
  }
  const image = (file: File) => {
    if (!/^image\/(png|jpeg|gif|webp)$/.test(file.type) || file.size > 5900000) {
      notify('请选择 6 MB 以内的 PNG、JPEG、GIF 或 WebP')
      return
    }
    const reader = new FileReader()
    reader.onload = () => send('image', { label: file.name, body: reader.result })
    reader.readAsDataURL(file)
  }
  const subpage = screen && screen !== 'history'
  const header = (
    <header>
      <div class="session-heading">
        {subpage ? (
          <>
            <Icon label="返回聊天" onClick={() => page()}>
              <ArrowLeft />
            </Icon>
            <strong>
              {
                (
                  {
                    help: '使用帮助',
                    'output-style': '输出风格',
                    sandbox: '命令与外部工具限制',
                    agents: '助手',
                    quickSettings: '快捷偏好',
                    account: '账户与用量',
                    find: '搜索此会话',
                    bookmarks: '书签',
                    changes: '文件更改',
                    tasks: '任务与进程',
                    project: '项目记忆与助手',
                    permissions: '工具与权限',
                    mcp: 'MCP、插件与技能',
                  } as Record<string, string>
                )[screen]
              }
            </strong>
          </>
        ) : renaming ? (
          <TitleInput
            key={s.session.id}
            item={s.session}
            send={send}
            close={() => {
              rename(false)
              focus()
            }}
          />
        ) : (
          <button
            class="session-title"
            disabled={!s.total || busy}
            aria-label="重命名当前会话"
            title={s.session.title || '未命名'}
            onClick={() => {
              if (screen) {
                open('')
                send('screen', { name: '' })
              }
              popup('')
              rename(true)
            }}
          >
            <span>{s.session.title || '未命名'}</span>
            <PencilLine />
          </button>
        )}
        <span class="spacer" />
        {!subpage && (
          <>
            <Icon
              label={browserOpen ? '关闭浏览器侧边栏' : '打开浏览器侧边栏'}
              active={browserOpen || !!s.browser?.busy}
              onClick={() => {
                const next = !browserOpen
                showBrowser(next)
                if (next) showSide(false)
              }}
            >
              <Globe />
            </Icon>
            <Icon label="更多操作" active={menu === 'more'} onClick={() => toggle('more')}>
              <Ellipsis />
            </Icon>
            <Icon label="查看书签" onClick={() => page('bookmarks')}>
              <Bookmark />
            </Icon>
            <Icon label="聊天设置" onClick={() => page('settings')}>
              <Settings />
            </Icon>
          </>
        )}
        <Icon
          label="历史会话"
          active={screen === 'history'}
          onClick={() => page(screen === 'history' ? '' : 'history')}
        >
          <History />
        </Icon>
        <Icon
          label="新建会话"
          onClick={() => {
            page()
            send('new')
          }}
        >
          <Plus />
        </Icon>
      </div>
    </header>
  )
  const welcome = <Start s={s} send={send} onSuggest={(text) => { change(text); focus() }} />
  const content = (
    <div
      ref={body}
      class={'transcript' + (s.isTab ? ' editor' : '')}
      tabIndex={0}
      aria-label="会话内容"
      onScroll={(e) => {
        const el = e.currentTarget
        stick.current = el.scrollTop + el.clientHeight > el.scrollHeight - 60
        scrollAway(!stick.current)
      }}
      onClick={() => popup('')}
    >
      <div class={isEmpty ? 'column centered' : 'thread'}>
        {isEmpty ? (
          welcome
        ) : (
          <>
            {(s.earlier ?? s.total > s.rows.length) && (
              <button class="link" onClick={() => send('earlier')}>
                查看更早的消息
              </button>
            )}
            <Turns
              s={s}
              send={send}
              models={() => toggle('model')}
              open={rewind === 'picker' ? undefined : rewind?.id}
              rewind={showRewind}
            />
            {s.later && (
              <button class="link" onClick={() => send('later')}>
                查看后续消息
              </button>
            )}
          </>
        )}
        {busy && s.phase !== 'approval' && <Activity s={s} />}
      </div>
    </div>
  )
  const history = screen === 'history' && (
    <HistoryMenu
      s={s}
      page={page}
      send={send}
      query={q}
      onQuery={(v) => {
        resetHistory()
        search(v)
      }}
      items={items}
      archived={archived}
      onArchive={(v) => {
        resetHistory()
        archive(v)
      }}
      hasMore={hasMore}
      more={() =>
        send('history', { query: q, archived, offset: items.length, request: ++historyRequest.current })
      }
    />
  )
  const settings = (
    <section class="settings">
      <h3>当前会话</h3>
      <button class="line" onClick={() => page('output-style')}>
        <Sparkles />
        输出风格
      </button>
      <button class="line" onClick={() => page('sandbox')}>
        <ShieldCheck />
        命令与外部工具限制
      </button>
      <h3>模型</h3>
      <button class="line" onClick={() => send('refresh')}>
        <RefreshCw />
        刷新模型列表
      </button>
      <div class="line">
        <Terminal />
        <span>
          本地 KinoWeft CLI
          <small>
            {s.cliReady === false
              ? '未安装，请检查当前平台的扩展包'
              : s.cliReady
                ? s.trusted
                  ? '已就绪，工具调用时启动'
                  : '已安装，等待信任工作区'
                : '网页预览不执行本地工具'}
          </small>
        </span>
      </div>
      <h3>消息显示</h3>
      {(['showMessageTimestamps', 'pinPrompt', 'scrollToBottomOnSend'] as const).map((key) => (
        <label class="line" key={key}>
          {
            {
              pinPrompt: '滚动时固定提问',
              showMessageTimestamps: '显示消息时间',
              scrollToBottomOnSend: '发送后滚动到底部',
            }[key]
          }
          <span class="spacer" />
          <input
            type="checkbox"
            checked={s[key] !== false}
            onChange={(e) => send('setting', { key, value: e.currentTarget.checked })}
          />
        </label>
      ))}
      <label class="line">
        上下文用量显示阈值
        <span class="spacer" />
        <input
          class="threshold"
          type="number"
          min="0"
          max="100"
          step="any"
          defaultValue={s.contextUsageThreshold ?? 50}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.currentTarget.blur()
          }}
          onBlur={(e) => {
            const value = e.currentTarget.valueAsNumber
            if (value >= 0 && value <= 100) {
              if (value !== (s.contextUsageThreshold ?? 50))
                send('setting', { key: 'contextUsageThreshold', value })
            } else e.currentTarget.value = String(s.contextUsageThreshold ?? 50)
          }}
        />{' '}
        %
      </label>
      <h3>编辑器上下文</h3>
      <button class="line" onClick={() => page('project')}>
        <BookOpen />
        项目记忆、助手与 Hooks
      </button>
      {(['attachSelection', 'attachOpenFile'] as const).map((k) => (
        <label class="line">
          {k === 'attachSelection' ? '自动附加选区' : '附带当前文件路径'}
          <span class="spacer" />
          <input type="checkbox" checked={s[k]} onChange={() => send('setting', { key: k, value: !s[k] })} />
        </label>
      ))}
      <h3>键盘快捷键</h3>
      {(
        [
          'useCtrlEnterToSend',
          'escapeStopsGeneration',
          'enableNewConversationShortcut',
          'enableReopenClosedSessionShortcut',
        ] as const
      ).map((k) => (
        <label class="line">
          {
            {
              useCtrlEnterToSend: '按 Ctrl / ⌘ + Enter 发送',
              escapeStopsGeneration: '按 Esc 停止生成',
              enableNewConversationShortcut: '按 Ctrl / ⌘ + N 新建会话',
              enableReopenClosedSessionShortcut: '按 Ctrl / ⌘ + Shift + T 恢复会话',
            }[k]
          }
          <span class="spacer" />
          <input
            type="checkbox"
            checked={s[k] ?? (k === 'escapeStopsGeneration' || k === 'enableReopenClosedSessionShortcut')}
            onChange={(e) => send('setting', { key: k, value: e.currentTarget.checked })}
          />
        </label>
      ))}
      <h3>高级与权限</h3>
      {(
        [
          'allowDangerouslySkipPermissions',
          'promptSuggestions',
          'continueAfterReload',
          'useTerminal',
        ] as const
      ).map((k) => (
        <label class="line">
          {
            {
              allowDangerouslySkipPermissions: '允许跳过全部确认（Bypass 模式）',
              promptSuggestions: '显示快捷提问建议',
              continueAfterReload: '重载窗口后恢复上次会话',
              useTerminal: '优先在集成终端启动 CLI',
            }[k]
          }
          <span class="spacer" />
          <input
            type="checkbox"
            checked={s[k] ?? (k !== 'useTerminal')}
            onChange={(e) => send('setting', { key: k, value: e.currentTarget.checked })}
          />
        </label>
      ))}
      <button class="line" onClick={() => page('permissions')}>
        <ShieldCheck />
        工具与权限
      </button>
      <button class="line" onClick={() => page('mcp')}>
        <Layers />
        MCP、插件与技能
      </button>
      <button class="line" onClick={() => page('account')}>
        <UserRound />
        账户与积分
      </button>
    </section>
  )
  const secondary = (
    <main class="secondary">
      <div class="column">
        {screen === 'help' ? (
          <ChatHelp
            s={s}
            run={(name) => {
              if (name === 'commands') page()
              cmd(name)
            }}
          />
        ) : screen === 'output-style' ? (
          <OutputStyles s={s} send={send} page={page} />
        ) : screen === 'sandbox' ? (
          <CommandPolicy s={s} send={send} page={page} />
        ) : screen === 'agents' ? (
          <Agents s={s} send={send} page={page} />
        ) : screen === 'quickSettings' ? (
          settings
        ) : screen === 'find' || screen === 'bookmarks' ? (
          <Find
            key={screen}
            session={s.session.id}
            bookmarks={screen === 'bookmarks'}
            send={send}
            back={() => page()}
          />
        ) : screen === 'changes' ? (
          <>
            {!s.changes.length && <p>还没有文件更改。</p>}
            {s.changes.map((c) => (
              <section class="card">
                <div class="line">
                  <FileText />
                  <strong>{c.path}</strong>
                  <small class="plus">+{c.added}</small>
                  <small class="minus">−{c.removed}</small>
                </div>
                <div class="inline">
                  <button onClick={() => send('diff', { id: c.id })}>查看差异</button>
                  <button onClick={() => send('openFile', { id: c.id })}>打开文件</button>
                  {c.state !== 'reverted' ? (
                    <button
                      onClick={() => {
                        page()
                        send('undo', { id: c.id })
                      }}
                    >
                      撤销
                    </button>
                  ) : (
                    <small>已撤销</small>
                  )}
                </div>
              </section>
            ))}
          </>
        ) : screen === 'account' ? (
          <Account s={s} send={send} page={page} />
        ) : screen === 'tasks' ? (
          <Tasks s={s} send={send} page={page} />
        ) : screen === 'project' ? (
          <Project key={s.scope} s={s} send={send} page={page} />
        ) : screen === 'permissions' ? (
          <section class="settings">
            <p>{s.trusted ? '当前工作区已受信任。' : '请在编辑器中信任本机工作区，再使用工具。'}</p>
            {(s.allowDangerouslySkipPermissions !== false ? (['agent', 'edits', 'bypass', 'plan'] as Mode[]) : (['agent', 'edits', 'plan'] as Mode[])).map((mode) => (
              <button
                class="line"
                onClick={() => {
                  send('mode', { mode })
                  page()
                }}
              >
                <span>
                  {modes[mode]}
                  <small>{descriptions[mode]}</small>
                </span>
                {s.session.mode === mode && <Check />}
              </button>
            ))}
            {s.cliReady === false && <p class="warning">当前平台的 CLI 未安装。</p>}
            <PermissionEditor key={s.scope+s.session.id} s={s} send={send} />
            <button class="line" onClick={() => page('sandbox')}>
              <ShieldCheck />
              {s.session.blockCommands ? '命令与外部工具已禁用' : '命令与外部工具限制'}
            </button>
            {s.readApproved && (
              <button class="line" onClick={() => send('revoke')}>
                撤销本会话的读取权限
              </button>
            )}
          </section>
        ) : (
          <section class="settings">
            <h3>外部工具</h3>
            <ExternalTools s={s} send={send} />
            <button class="line" onClick={() => send('toolsConfig')}>
              <Settings2 />
              编辑工具配置
            </button>
            <h3>工作区技能</h3>
            {s.skillNames.map((n) => (
              <button
                class="line"
                onClick={() => {
                  send('attach', { kind: 'skill', path: n })
                  page()
                }}
              >
                <Sparkles />
                {n}
              </button>
            ))}
            {!s.skillNames.length && <p>可在 .agents/skills 下添加技能。</p>}
            <button class="line" onClick={() => send('refresh')}>
              重新扫描
            </button>
          </section>
        )}
      </div>
    </main>
  )
  const menuItem = (label: string, icon: ComponentChildren, fn: () => void, sub?: string, active = false) => (
    <button
      class={'line' + (active ? ' selected' : '')}
      onClick={() => {
        popup('')
        fn()
      }}
    >
      {icon}
      <span>
        {label}
        {sub && <small>{sub}</small>}
      </span>
      {active && <Check />}
    </button>
  )
  const levels = supportedEfforts(model)
  const percent = model ? Math.min(100, Math.round((s.estimated / model.context) * 100)) : 0
  const pop = menu && (
    <div
      key="popup"
      class={'popup ' + (menu === 'more' ? 'top' : menu)}
      role={menu === 'model' || menu === 'palette' ? 'dialog' : 'menu'}
      aria-label={
        menu === 'palette'
          ? '命令面板'
          : menu === 'mode'
            ? '权限模式'
            : menu === 'attach'
              ? '添加上下文'
              : menu === 'commands'
                ? '命令与技能'
                : menu === 'effort'
                  ? '思考强度'
                  : menu === 'model'
                    ? '选择模型'
                    : undefined
      }
    >
      {menu === 'palette' ? (
        <CommandMenu s={s} send={send} run={cmd} />
      ) : menu === 'more' ? (
        <>
          {s.isTab
            ? menuItem('在侧栏中打开', <PanelRight />, () => send('sidebar'))
            : menuItem('在编辑器中打开', <PanelTopOpen />, () => send('tab'))}
          {menuItem('临时追问', <Sparkles />, openSide, '/btw')}
          {menuItem('搜索此会话', <Search />, () => page('find'))}
          {menuItem('书签', <Bookmark />, () => page('bookmarks'))}
          {menuItem(
            s.focusMode ? '退出精简视图' : '精简视图',
            <Layers />,
            () => send('focus'),
            'Ctrl+Alt+F',
            s.focusMode,
          )}
          {menuItem('文件更改', <FileText />, () => page('changes'))}
          {menuItem('任务与进程', <Terminal />, () => page('tasks'))}
          {menuItem('项目记忆与助手', <BookOpen />, () => page('project'))}
          {menuItem('会话操作', <Ellipsis />, () => send('manage', { id: s.session.id }))}
          {menuItem('导出 Markdown', <ArrowUpRight />, () => send('export'))}
          {menuItem('账户与积分', <UserRound />, () => page('account'))}
          {menuItem('设置', <Settings2 />, () => page('settings'))}
          {menuItem('快捷偏好', <Settings2 />, () => page('quickSettings'))}
        </>
      ) : menu === 'context' ? (
        <>
          <div class="menu-title">
            上下文用量
            <span class="spacer" />
            {percent}%
          </div>
          <ContextUsage s={s} send={send} page={page} />
        </>
      ) : menu === 'model' ? (
        <ModelMenu
          s={s}
          send={send}
          close={() => {
            popup('')
            focus()
          }}
          effort={() => toggle('effort')}
        />
      ) : menu === 'effort' ? (
        <>
          <div class="menu-title">
            思考强度
            <span class="spacer" />
            {model?.name}
          </div>
          {levels.map((level) =>
            menuItem(
              effortLabels[level],
              <Gauge />,
              () => send('effort', { effort: level }),
              effortHints[level],
              s.effort === level,
            ),
          )}
          {levels.length === 1 && <p>后台尚未为此模型开启可选的思考强度。</p>}
        </>
      ) : menu === 'mode' ? (
        <>
          <div class="mode-heading">
            <span>权限模式</span>
            <small>
              <kbd>Shift</kbd> + <kbd>Tab</kbd> 切换
            </small>
          </div>
          {(s.allowDangerouslySkipPermissions !== false ? modeOrder : modeOrder.filter((m) => m !== 'bypass')).map((m) =>
            menuItem(
              modes[m],
              m === 'plan' ? <Lightbulb /> : m === 'agent' ? <Hand /> : m === 'bypass' ? <ShieldOff /> : <ShieldCheck />,
              () => {
                send('mode', { mode: m })
                focus()
              },
              descriptions[m],
              m === s.session.mode,
            ),
          )}
          <EffortControl
            key={s.session.model}
            levels={levels}
            value={s.effort}
            select={(effort) => send('effort', { effort, model: s.session.model })}
          />
          {menuItem('工具与权限', <Settings2 />, () => page('permissions'))}
        </>
      ) : menu === 'attach' ? (
        <>
          {menuItem('选择文件或图片', <Paperclip />, () => send('attach', { kind: 'file' }))}
          {menuItem('引用文件或文件夹', <AtSign />, startMention)}
          <div class="menu-rule" />
          {(
            [
              ['current', '当前文件或选区', <FileText />],
              ['folder', '文件夹目录', <FolderOpen />],
              ['tabs', '打开的标签页', <PanelRight />],
              ['diagnostics', '问题与诊断', <FileSearch />],
              ['terminal', '终端输出', <Terminal />],
            ] as const
          ).map(([kind, label, icon]) => menuItem(label, icon, () => send('attach', { kind })))}
        </>
      ) : (
        <>
          <div class="menu-title">
            {menu === 'files' ? '添加工作区文件' : '命令与技能'}
            <span class="spacer" />
            <small>↑ ↓ 选择 · ↵ 确认</small>
          </div>
          {choices.map(([n, title], i) => (
            <button
              key={n}
              class={'choice' + (idx === i ? ' selected' : '')}
              role="menuitem"
              id={'choice-' + i}
              title={menu === 'files' ? n : `/${n}  ${title}`}
              onMouseMove={() => {
                if (idx !== i) highlight(i)
              }}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => choose(n)}
            >
              {menu === 'files' ? (
                <>
                  {n.endsWith('/') ? <FolderOpen /> : <FileText />}
                  <span>{n}</span>
                </>
              ) : (
                <>
                  <code>{'/' + n}</code>
                  <small>{title}</small>
                </>
              )}
              {idx === i && <CornerDownLeft />}
            </button>
          ))}
          {!choices.length && (
            <p role="status">
              {menu === 'files'
                ? !s.trusted
                  ? '请先信任工作区，再引用文件。'
                  : searchingFiles
                    ? '正在查找文件…'
                    : '没有匹配项，按 Esc 返回输入框。'
                : '没有匹配项'}
            </p>
          )}
        </>
      )}
    </div>
  )
  const approval = s.pending && (
    <ApprovalBox key={s.pending.id} request={s.pending} send={send} active={!menu && !screen && !rewind} />
  )
  const permission = s.session.mode === 'edits' ? 'acceptEdits' : s.session.mode
  const footer = (
    <footer>
      <div class="column bottom">
        {menu !== 'more' && pop}
        {(away || s.later) && (
          <button
            class="jump"
            aria-label="跳到最新消息"
            onClick={() => (s.later ? send('latest') : bottom())}
          >
            <ArrowDown />
          </button>
        )}
        <div key="strips" class="context-strips">
          {!s.trusted && (
            <button class="strip" onClick={() => send('openWorkspace')}>
              <FolderOpen />
              <span>{s.workspace ? '信任此工作区以使用工具' : '打开文件夹以使用工具'}</span>
              <ChevronRight />
            </button>
          )}
          {s.trusted && model && !model.tools && (
            <button class="strip" onClick={() => toggle('model')}>
              <span>此模型不支持工具，切换模型</span>
              <ChevronRight />
            </button>
          )}
          {s.session.parent && (
            <button class="strip" onClick={() => pick(s.session.parent!)}>
              <GitBranch />
              返回上级会话
              <ChevronRight />
            </button>
          )}
          {(s.jobs.some((j) => j.state === 'running') ||
            !!s.todos?.some((t) => t.status !== 'completed')) && (
            <button class="strip" onClick={() => page('tasks')}>
              <Terminal />
              <span>
                {s.jobs.some((j) => j.pending)
                  ? '子任务等待审批'
                  : s.todos?.find((t) => t.status === 'in_progress')?.content ||
                    `${s.jobs.filter((j) => j.state === 'running').length} 个运行中的任务`}
              </span>
              {s.todos?.length ? (
                <small>
                  {s.todos.filter((t) => t.status === 'completed').length}/{s.todos.length}
                </small>
              ) : null}
              <ChevronRight />
            </button>
          )}
          {!!(s.rules?.length || s.usingMemory || s.hookEnabled) && (
            <button class="strip" onClick={() => page('project')}>
              <BookOpen />
              {[
                s.usingMemory ? '项目记忆' : '',
                s.rules?.length ? `${s.rules.length} 条规则` : '',
                s.hookEnabled ? 'Hooks' : '',
              ]
                .filter(Boolean)
                .join(' · ')}
              <ChevronRight />
            </button>
          )}
          {s.changes.some((c) => c.state !== 'reverted') && (
            <button class="strip" onClick={() => page('changes')}>
              <FileText />
              {s.changes.filter((c) => c.state !== 'reverted').length} 处文件更改
              <ChevronRight />
            </button>
          )}
          {!!s.queue.length && <Queue s={s} send={send} key={s.session.id} />}
        </div>
        {approval}
        {s.plan && !s.pending && <PlanReview key={s.plan.id} s={s} send={send} toggle={toggle} />}
        {(s.error || s.notice) && (
          <div class={'strip ' + (s.error ? 'warning' : '')}>
            <span>{s.error || s.notice}</span>
            <Icon label="关闭提示" onClick={() => send('dismiss')}>
              <X />
            </Icon>
          </div>
        )}
        {!s.pending && !s.plan && (
          <div
            key="composer"
            data-permission-mode={permission}
            class={'composer' + (s.automatic ? ' has-context' : '')}
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault()
              for (const file of e.dataTransfer?.files ?? []) image(file)
            }}
          >
            {s.attachments.length > 0 && (
              <div class="chips">
                {s.attachments.map((a) => (
                  <span class="attachment" key={a.id}>
                    <button
                      title={a.label}
                      aria-label={'预览 ' + a.label}
                      onClick={() => send('openAttachment', { id: a.id })}
                    >
                      {a.preview ? <img src={a.preview} /> : <FileText />}
                      <span>{short(a.label)}</span>
                    </button>
                    <button
                      aria-label={'移除附件 ' + a.label}
                      onClick={() => {
                        if (a.reference) change(dropReference(draft, a.reference))
                        send('remove', { id: a.id })
                        focus()
                      }}
                    >
                      <X />
                    </button>
                  </span>
                ))}
              </div>
            )}
            <textarea
              autoFocus
              aria-activedescendant={choices[idx] ? 'choice-' + idx : undefined}
              onFocus={() => {
                if (screen === 'history') page()
              }}
              ref={input}
              placeholder={
                busy
                  ? '继续输入，发送后排队…'
                  : s.session.mode === 'plan'
                    ? '描述你想实现的功能…'
                    : '问问 KinoWeft…'
              }
              rows={1}
              value={draft}
              aria-label="聊天输入框"
              onCompositionStart={() => {
                composing.current = true
              }}
              onCompositionEnd={() => {
                composing.current = false
              }}
              onInput={(e) => typed(e.currentTarget)}
              onClick={(e) => {
                if (menu === 'files' || draft.includes('@'))
                  findMention(draft, e.currentTarget.selectionStart)
                else if (menu) popup('')
              }}
              onKeyUp={(e) => {
                if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key) && !e.isComposing)
                  findMention(draft, e.currentTarget.selectionStart)
              }}
              onPaste={(e) => {
                const images = [...(e.clipboardData?.files ?? [])].filter((f) => f.type.startsWith('image/'))
                if (images.length) {
                  e.preventDefault()
                  images.forEach(image)
                }
              }}
              onKeyDown={(e) => {
                if (e.isComposing || composing.current || e.keyCode === 229) return
                const t = e.currentTarget
                if (e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey && e.key.toLowerCase() === 'j') {
                  e.preventDefault()
                  t.setRangeText('\n', t.selectionStart, t.selectionEnd, 'end')
                  typed(t)
                  return
                }
                if (e.key === 'Enter' && e.repeat && !e.shiftKey) {
                  e.preventDefault()
                  return
                }
                if (
                  !menu &&
                  !e.shiftKey &&
                  !e.altKey &&
                  !e.metaKey &&
                  !e.ctrlKey &&
                  t.selectionStart === t.selectionEnd &&
                  ((e.key === 'ArrowUp' && t.selectionStart === 0) ||
                    (e.key === 'ArrowDown' && t.selectionEnd === t.value.length))
                ) {
                  const older = e.key === 'ArrowUp'
                  const text = recall.step(s, t.value, older, e.repeat, (id, request) =>
                    send('recall', { id, request }),
                  )
                  if (text !== undefined) {
                    e.preventDefault()
                    recalled(text, older)
                    return
                  }
                } else recall.cancel()
                if (
                  menu &&
                  !['files', 'commands'].includes(menu) &&
                  ['ArrowDown', 'ArrowUp', 'Enter'].includes(e.key)
                )
                  return
                if (menu === 'files' && !choices.length && e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault()
                  return
                }
                if (choices.length && ['ArrowUp', 'ArrowDown', 'Tab'].includes(e.key) && !e.shiftKey) {
                  e.preventDefault()
                  if (e.key === 'Tab') choose(choices[idx][0])
                  else {
                    highlight((idx + (e.key === 'ArrowUp' ? -1 : 1) + choices.length) % choices.length)
                    requestAnimationFrame(() =>
                      document.querySelector('.popup .selected')?.scrollIntoView({ block: 'nearest' }),
                    )
                  }
                } else if (
                  e.key === 'Enter' &&
                  !e.shiftKey &&
                  (choices.length || !s.useCtrlEnterToSend || e.ctrlKey || e.metaKey)
                ) {
                  e.preventDefault()
                  submit()
                } else if (e.shiftKey && e.key === 'Tab') {
                  e.preventDefault()
                  if (!e.repeat) send('mode', { mode: nextMode(s.session.mode) })
                }
              }}
            />
            <div class="controls">
              <div class="compose-left">
                <Icon label="添加上下文" onClick={() => toggle('attach')}>
                  <Plus />
                </Icon>
                <Icon label="命令菜单" active={menu === 'palette'} onClick={() => toggle('palette')}>
                  <SquareSlash />
                </Icon>
                <div class="model-wallet">
                  <div class="model-pill">
                    <button
                      class="model-picker"
                      aria-expanded={menu === 'model'}
                      aria-haspopup="dialog"
                      onClick={() => toggle('model')}
                      title={model?.name || '选择模型'}
                    >
                      <span>{model?.name || (s.loading ? '连接中…' : '选择模型')}</span>
                    </button>
                    {model && levels.length > 1 && (
                      <button
                        class="effort-picker"
                        aria-label={`思考强度 · ${effortLabels[s.effort]}`}
                        title={'思考强度 · ' + effortHints[s.effort]}
                        onClick={() => toggle('effort')}
                      >
                        {effortLabels[s.effort]}
                      </button>
                    )}
                  </div>
                  <WalletBar s={s} page={page} send={send} />
                </div>
              </div>
              {s.automatic && (
                <button
                  class="auto-file"
                  aria-label={'移除 ' + s.automatic.label}
                  title={s.automatic.label + ' · 移除'}
                  onClick={() => send('remove', { id: s.automatic?.id })}
                >
                  {s.automatic.kind === 'selection' ? <TextSelect /> : <FileText />}
                  <span>{selectionLabel(s.automatic)}</span>
                  <X />
                </button>
              )}
              <div class="compose-right">
                {model &&
                  model.context > 0 &&
                  s.estimated * 100 > model.context * (s.contextUsageThreshold ?? 50) && (
                    <button
                      class="usage"
                      aria-label="上下文用量"
                      title={`上下文约 ${s.estimated} / ${model.context} tokens`}
                      onClick={() => toggle('context')}
                    >
                      <i style={{ '--used': percent + '%' }} />
                    </button>
                  )}
                <button
                  class={`mode-picker mode-${s.session.mode}`}
                  aria-expanded={menu === 'mode'}
                  aria-haspopup="menu"
                  onClick={() => toggle('mode')}
                  title={descriptions[s.session.mode] + ' · Shift+Tab 切换'}
                >
                  {s.session.mode === 'ask' ? (
                    <MessageSquare />
                  ) : s.session.mode === 'plan' ? (
                    <BookOpen />
                  ) : s.session.mode === 'edits' ? (
                    <ShieldCheck />
                  ) : s.session.mode === 'bypass' ? (
                    <ShieldOff />
                  ) : (
                    <Hand />
                  )}
                  {modes[s.session.mode]}
                </button>
                {busy && !draft.trim() && !s.attachments.length && (
                  <button class="send stop" aria-label="停止生成" onClick={() => send('stop')}>
                    <Square />
                  </button>
                )}
                {(!busy || draft.trim() || s.attachments.length > 0) && (
                  <button
                    class="send"
                    data-permission-mode={permission}
                    aria-label={busy ? '加入队列' : '发送消息'}
                    disabled={!draft.trim() && !s.attachments.length}
                    onClick={submit}
                  >
                    {busy ? <Clock3 /> : <ArrowUp />}
                  </button>
                )}
              </div>
            </div>
          </div>
        )}
      </div>
    </footer>
  )
  return (
    <div
      class="app"
      style={{'--kw-transcript-width': `${s.transcriptWidth ?? 1280}px`}}
      onClick={(e) => {
        const el = e.target as Element
        if (!el.closest('button,.popup,textarea')) popup('')
        if (screen === 'history' && !el.closest('header,.history-pane,button')) page()
      }}
    >
      {header}
      {history}
      {menu === 'more' && pop}
      {subpage ? (
        secondary
      ) : (
        <div class="chat-layout">
          <div class="chat-main">
            {content}
            {footer}
            {!screen && !rewind && !s.pending && !s.plan && !side && (
              <ReplySelection key={s.session.id} session={s.session.id} use={useSelection} />
            )}
          </div>
          {!screen && !rewind && browserOpen && (
            <BrowserPanel
              s={s}
              send={send}
              close={() => {
                showBrowser(false)
                focus()
              }}
            />
          )}
          {!screen && !rewind && side && !browserOpen && (
            <SidePanel
              key={s.session.id}
              s={s}
              text={sideDraft}
              change={writeSide}
              send={send}
              close={() => {
                showSide(false)
                focus()
              }}
            />
          )}
        </div>
      )}
      {rewind && (
        <Rewind
          s={s}
          message={rewind === 'picker' ? undefined : rewind}
          send={send}
          close={() => {
            showRewind(undefined)
            focus()
          }}
        />
      )}
      {feedback}
    </div>
  )
}
render(<App />, document.getElementById('app')!)
