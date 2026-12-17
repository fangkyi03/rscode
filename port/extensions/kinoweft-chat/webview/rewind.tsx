import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { ArrowLeft, Check, X } from 'lucide-preact'
import type { PublicState, RewindPoint, RewindAction, RewindPreview } from '../src/types.ts'

type Props = {
  s: PublicState
  message?: RewindPoint
  send: (type: string, data?: Record<string, unknown>) => void
  close: () => void
}
const actions: [RewindAction, string, string][] = [
  ['both', '分支并回退代码', '恢复文件，在新会话中继续'],
  ['fork', '从这里分支', '只恢复对话，保留原会话和文件'],
  ['code', '仅回退代码', '恢复文件，保留当前对话'],
  ['session', '回退会话', '保留文件，将原会话移入归档'],
]
let sequence = 0
export function Rewind({ s, send, message, close }: Props) {
  const [point, select] = useState<RewindPoint | undefined>(message),
    [items, show] = useState<RewindPoint[]>([])
  const [more, next] = useState(false),
    [loading, wait] = useState(true),
    [error, warn] = useState('')
  const [preview, display] = useState<RewindPreview>(),
    [choice, choose] = useState<RewindAction>('fork')
  const current = useRef(0),
    box = useRef<HTMLDialogElement>(null),
    last = useRef('')
  const busy = s.phase !== 'idle' || !!s.queue.length || !!s.plan || s.jobs.some((j) => j.state === 'running')
  const request = (type: string, id = '') => {
    wait(true)
    warn('')
    current.current = ++sequence
    send(type, { id, request: current.current })
  }
  useLayoutEffect(() => {
    const dialog = box.current!
    const receive = (event: MessageEvent) => {
      const m = event.data
      if (
        m.session !== s.session.id ||
        m.request !== current.current ||
        !current.current ||
        !['rewindPoints', 'rewindPreview'].includes(m.type)
      )
        return
      current.current = 0
      wait(false)
      if (m.error) {
        warn(m.error)
        return
      }
      if (m.type === 'rewindPoints') {
        show((old) => (m.id ? [...old, ...m.points] : m.points))
        next(m.more)
        last.current = m.points[0]?.id
      } else {
        display(m.preview)
        choose(m.preview.canRewind ? 'both' : 'fork')
      }
    }
    window.addEventListener('message', receive)
    dialog.showModal()
    return () => {
      window.removeEventListener('message', receive)
      dialog.close()
    }
  }, [s.session.id])
  useLayoutEffect(() => {
    display(undefined)
    warn('')
    current.current = 0
    if (point) request('rewindPreview', point.id)
    else if (!items.length) request('rewindPoints')
    else wait(false)
  }, [point])
  useLayoutEffect(() => {
    if (loading) return
    const buttons = box.current!.querySelectorAll<HTMLButtonElement>('[data-choice]:enabled')
    const target = point
      ? Array.from(buttons).find((b) => b.getAttribute('aria-pressed') === 'true')
      : Array.from(buttons).find((b) => b.dataset.choice === last.current)
    ;(target || buttons[0] || box.current!.querySelector('button'))?.focus()
  }, [loading, point, items])
  const back = () => {
    if (point && !message) {
      last.current = point.id
      select(undefined)
    } else close()
  }
  const code = choice === 'code' || choice === 'both'
  const disabled = busy || loading || !point || (code && !preview?.canRewind)
  const confirm = () => {
    if (disabled) return
    send('rewind', { id: point.id, action: choice, ...(code ? { checkpoint: preview?.checkpoint } : {}) })
    close()
  }
  return (
    <dialog
      class="rewind"
      ref={box}
      aria-label="回退到这里"
      onCancel={(e) => {
        e.preventDefault()
        back()
      }}
      onKeyDown={(e) => {
        if (e.isComposing || e.keyCode === 229) return
        if (e.key === 'Escape') {
          e.preventDefault()
          back()
          return
        }
        if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
          e.preventDefault()
          const buttons = [...box.current!.querySelectorAll<HTMLButtonElement>('[data-choice]:enabled')]
          const index = buttons.indexOf(document.activeElement as HTMLButtonElement)
          const button = buttons[(index + buttons.length + (e.key === 'ArrowUp' ? -1 : 1)) % buttons.length]
          button?.focus()
          if (point) button?.click()
        }
        if (point && e.key === 'Enter' && (e.target as HTMLElement).hasAttribute('data-choice')) {
          e.preventDefault()
          if (!e.repeat) confirm()
        }
        if (point && !e.ctrlKey && !e.metaKey && !e.altKey && !e.repeat) {
          if (e.key === '1') confirm()
          if (e.key === '2') close()
        }
      }}
    >
      <div class="inline">
        {point && !message && (
          <button aria-label="返回提问列表" class="icon" onClick={back}>
            <ArrowLeft />
          </button>
        )}
        <strong>{point ? '回退到这里' : '回退到…'}</strong>
        <span class="spacer" />
        <button class="icon" aria-label="关闭回退" onClick={close}>
          <X />
        </button>
      </div>
      {!point ? (
        <>
          <p>选择一条提问，回到发送它之前。</p>
          <div class="rewind-list">
            {items.map((item) => (
              <button key={item.id} data-choice={item.id} onClick={() => select(item)}>
                <span>{item.text}</span>
                <small>{new Date(item.time).toLocaleString()}</small>
              </button>
            ))}
            {more && (
              <button
                data-choice="more"
                disabled={loading}
                onClick={() => request('rewindPoints', items.at(-1)?.id)}
              >
                更早的提问
              </button>
            )}
          </div>
          {!items.length && !loading && !error && <p>本会话还没有可回退的提问。</p>}
        </>
      ) : (
        <>
          <p class="rewind-point">{point.text}</p>
          <section aria-label="回退范围">
            {actions.map(([action, label, hint]) => (
              <button
                key={action}
                data-choice={action}
                disabled={
                  !!error || (!!preview && (action === 'both' || action === 'code') && !preview.canRewind)
                }
                aria-pressed={choice === action}
                onClick={() => choose(action)}
              >
                <span>
                  <strong>{label}</strong>
                  <small>{hint}</small>
                </span>
                {choice === action && <Check />}
              </button>
            ))}
          </section>
          {preview && code && (
            <div class="rewind-files">
              <p>
                涉及 {preview.filesChanged.length} 个文件，移除 {preview.deletions} 行，恢复{' '}
                {preview.insertions} 行。
              </p>
              <ul>
                {preview.filesChanged.map((path) => (
                  <li key={path}>{path}</li>
                ))}
              </ul>
              <small>下一步会显示文件差异，审批后才写入。终端和外部工具造成的修改无法恢复。</small>
            </div>
          )}
          {preview && !preview.canRewind && <p>没有可恢复的文件。</p>}
        </>
      )}
      {loading && <p role="status">{point ? '正在检查文件更改…' : '正在读取提问…'}</p>}
      {error && (
        <div role="alert" class="warning">
          {error}
        </div>
      )}
      {busy && <p>请先结束任务并清空队列。</p>}
      {point ? (
        <div class="inline rewind-actions">
          <button class="primary" disabled={disabled} onClick={confirm}>
            <kbd>1</kbd>回退
          </button>
          <button onClick={close}>
            <kbd>2</kbd>取消
          </button>
        </div>
      ) : (
        <small>↑ ↓ 选择 · Enter 确认 · Esc 关闭</small>
      )}
    </dialog>
  )
}
