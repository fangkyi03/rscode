import { useEffect, useRef, useState } from 'preact/hooks'
import { ExternalLink, FileText, Globe, Hand, Image, RefreshCw, Sparkles, X } from 'lucide-preact'
import type { PublicState } from '../src/types.ts'
import { Markdown } from './markdown.tsx'

type Props = {
  s: PublicState
  close: () => void
  send: (type: string, data?: Record<string, unknown>) => void
}

export function BrowserPanel({ s, close, send }: Props) {
  const b = s.browser
  const [url, setUrl] = useState(b?.url || '')
  const [width, size] = useState(420)
  const [view, setView] = useState<'markdown' | 'screenshot'>('markdown')
  const vpRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (b?.url) setUrl(b.url)
  }, [b?.url])

  const sendRefresh = () => {
    const rect = vpRef.current?.getBoundingClientRect()
    const w = rect ? Math.max(320, Math.round(rect.width * 1.5)) : undefined
    const h = rect ? Math.max(400, Math.round(rect.height * 1.5)) : undefined
    send('browserRefresh', { width: w, height: h })
  }

  const resize = (v: number) => size(Math.max(280, Math.min(v, Math.min(760, innerWidth * 0.62))))
  const go = () => {
    if (!url.trim()) return
    send('browserNavigate', { url: url.trim() })
  }

  return (
    <aside class="side-panel browser-panel" role="complementary" aria-label="内置浏览器" style={{ width }}>
      <div
        class="side-grip"
        role="separator"
        aria-label="调整浏览器侧边栏宽度"
        aria-orientation="vertical"
        tabIndex={0}
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId)
          e.preventDefault()
        }}
        onPointerMove={(e) => {
          if (e.currentTarget.hasPointerCapture(e.pointerId)) {
            resize(e.currentTarget.parentElement!.getBoundingClientRect().right - e.clientX)
          }
        }}
      />
      <div class="side-title">
        <Globe />
        <span>浏览器</span>
        <span class={`browser-badge ${b?.userControl ? 'is-manual' : 'is-auto'}`}>
          {b?.userControl ? '手动接管' : b?.busy ? 'AI 操作中' : 'AI 自动'}
        </span>
        <span class="spacer" />
        <button
          class={`browser-takeover ${b?.userControl ? 'is-manual' : ''}`}
          onClick={() => send('browserControl', { take: !b?.userControl })}
          title={b?.userControl ? '交还控制权给 AI 继续自动操作' : '接管控制权，AI 将暂停自动操作'}
        >
          {b?.userControl ? <Sparkles /> : <Hand />}
          {b?.userControl ? '交还 AI' : '接管控制'}
        </button>
        <button class="icon" aria-label="关闭浏览器侧边栏" onClick={close}>
          <X />
        </button>
      </div>
      <form
        class="browser-bar"
        onSubmit={(e) => {
          e.preventDefault()
          go()
        }}
      >
        <input
          type="text"
          value={url}
          placeholder="输入网址，例如 https://news.baidu.com"
          onInput={(e) => setUrl(e.currentTarget.value)}
        />
        <button
          type="button"
          class="icon"
          aria-label="在真实浏览器中打开"
          title="在系统浏览器中打开（原生中文字体与完整交互）"
          onClick={() => send('browserOpenExternal', { url: url.trim() || b?.url || '' })}
        >
          <ExternalLink />
        </button>
        <button type="button" class="icon" aria-label="刷新截图" onClick={sendRefresh}>
          <RefreshCw class={b?.busy ? 'spin' : undefined} />
        </button>
      </form>
      {b?.userControl && (
        <div class="browser-notice">
          AI 已暂停。无头预览仅作查看，点击右上角 ↗ 可在真实浏览器中完整操作。
        </div>
      )}
      <div class="browser-tabs" role="tablist" aria-label="预览视图">
        <button
          type="button"
          role="tab"
          aria-selected={view === 'markdown'}
          class={view === 'markdown' ? 'is-active' : undefined}
          onClick={() => setView('markdown')}
        >
          <FileText />
          正文
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={view === 'screenshot'}
          class={view === 'screenshot' ? 'is-active' : undefined}
          onClick={() => setView('screenshot')}
        >
          <Image />
          截图
        </button>
        <span class="spacer" />
        <small class="browser-meta">{b?.title ? b.title.slice(0, 24) : ''}</small>
      </div>
      <div
        ref={vpRef}
        class={`browser-viewport ${view === 'markdown' ? 'is-markdown' : ''}`}
      >
        {view === 'markdown' ? (
          b?.markdown ? (
            <div class="browser-markdown">
              <Markdown body={b.markdown} send={send} />
            </div>
          ) : (
            <div class="browser-empty">
              <FileText />
              <p>暂无网页正文</p>
              <small>输入网址或让 AI 访问网页后，这里会清晰展示中文正文（支持选择复制）。</small>
            </div>
          )
        ) : b?.screenshot ? (
          <img
            src={b.screenshot}
            alt={b.title || b.url || '浏览器预览'}
          />
        ) : (
          <div class="browser-empty">
            <Globe />
            <p>暂无页面预览</p>
            <small>默认由 AI 自动操作；你也可以在上方输入网址，或点击「接管控制」暂停 AI。</small>
          </div>
        )}
      </div>
    </aside>
  )
}
