import MarkdownIt from 'markdown-it'
import hljs from 'highlight.js/lib/core'
import ts from 'highlight.js/lib/languages/typescript'
import js from 'highlight.js/lib/languages/javascript'
import rust from 'highlight.js/lib/languages/rust'
import python from 'highlight.js/lib/languages/python'
import json from 'highlight.js/lib/languages/json'
import css from 'highlight.js/lib/languages/css'
import xml from 'highlight.js/lib/languages/xml'
import bash from 'highlight.js/lib/languages/bash'
import go from 'highlight.js/lib/languages/go'
import sql from 'highlight.js/lib/languages/sql'
import {useEffect,useMemo,useRef} from 'preact/hooks'
for(const [name,fn] of Object.entries({typescript:ts,javascript:js,rust,python,json,css,xml,bash,go,sql}))hljs.registerLanguage(name,fn)
const md=new MarkdownIt({html:false,breaks:true,linkify:false,typographer:false})
md.disable('image')
md.validateLink=url=>/^https:\/\//.test(url)
type MermaidWindow=Window & {KinoWeftMermaid?:(source:string,light:boolean)=>Promise<string>}
let mermaidLoading:Promise<NonNullable<MermaidWindow['KinoWeftMermaid']>>|undefined
function mermaid():Promise<NonNullable<MermaidWindow['KinoWeftMermaid']>>{
  const host=window as MermaidWindow
  if(host.KinoWeftMermaid)return Promise.resolve(host.KinoWeftMermaid)
  if(mermaidLoading)return mermaidLoading
  mermaidLoading=new Promise<NonNullable<MermaidWindow['KinoWeftMermaid']>>((resolve,reject)=>{
    const source=document.body.dataset.mermaidSrc
    if(!source){reject(new Error('Mermaid 资源不可用'));return}
    const script=document.createElement('script')
    script.src=source
    script.nonce=document.querySelector<HTMLScriptElement>('script[nonce]')?.nonce??''
    script.onload=()=>host.KinoWeftMermaid?resolve(host.KinoWeftMermaid):reject(new Error('Mermaid 未加载'))
    script.onerror=()=>reject(new Error('Mermaid 加载失败'))
    document.head.append(script)
  }).catch(error=>{mermaidLoading=undefined;throw error})
  return mermaidLoading
}
const themeListeners=new Set<()=>void>()
let themeObserver:MutationObserver|undefined
function watchTheme(listener:()=>void){
  themeListeners.add(listener)
  if(!themeObserver){
    themeObserver=new MutationObserver(()=>{for(const update of themeListeners)update()})
    themeObserver.observe(document.body,{attributes:true,attributeFilter:['class']})
  }
  return ()=>{
    themeListeners.delete(listener)
    if(!themeListeners.size){themeObserver?.disconnect();themeObserver=undefined}
  }
}
md.renderer.rules.fence=(tokens,i)=>{
  const token=tokens[i],lang=token.info.trim().split(/\s/)[0].slice(0,40),source=token.content
  const code=hljs.getLanguage(lang)&&source.length<48000?hljs.highlight(source,{language:lang,ignoreIllegals:true}).value:md.utils.escapeHtml(source)
  return `<div class="code"${lang==='mermaid'?' data-mermaid="pending"':''}><div class="code-bar"><span>${md.utils.escapeHtml(lang||'text')}</span>${lang==='mermaid'?'<button data-diagram="toggle" hidden>源码</button>':''}<button data-code="copy">复制</button><button data-code="insert">插入</button><button data-code="new">新建文件</button></div><pre><code>${code}</code></pre></div>`
}
export function Markdown({body,send}:{body:string;send:(type:string,data?:Record<string,unknown>)=>void}){
  const html=useMemo(()=>md.render(body),[body]),root=useRef<HTMLDivElement>(null)
  useEffect(()=>{
    let cancelled=false,revision=0,timer=0
    const render=()=>{
      const current=++revision
      const diagrams=[...(root.current?.querySelectorAll<HTMLElement>('.code[data-mermaid]')??[])]
      for(const element of diagrams){
        const source=element.querySelector('code')?.textContent??''
        if(!source.trim()||source.length>6000)continue
        const light=document.body.classList.contains('vscode-light')||document.body.classList.contains('vscode-high-contrast-light')
        void mermaid().then(render=>render(source,light)).then(svg=>{
          if(cancelled||current!==revision||!element.isConnected)return
          const picture=element.querySelector<HTMLImageElement>('img.diagram')??document.createElement('img')
          picture.className='diagram';picture.alt='Mermaid 图示'
          picture.src='data:image/svg+xml;charset=utf-8,'+encodeURIComponent(svg)
          const pre=element.querySelector('pre'),toggle=element.querySelector<HTMLButtonElement>('[data-diagram]')
          if(!pre||!toggle)return
          if(!picture.isConnected){element.insertBefore(picture,pre);pre.hidden=true}
          toggle.hidden=false
          element.dataset.mermaid='diagram'
        }).catch(()=>{if(current===revision)element.dataset.mermaid='source'})
      }
    }
    const schedule=()=>{clearTimeout(timer);timer=window.setTimeout(render,180)}
    const unwatch=watchTheme(schedule)
    schedule()
    return ()=>{cancelled=true;revision++;unwatch();clearTimeout(timer)}
  },[html])
  return <div ref={root} class="markdown" onClick={e=>{const el=e.target as HTMLElement;const b=el.closest<HTMLButtonElement>('[data-code]'),toggle=el.closest<HTMLButtonElement>('[data-diagram]');const a=el.closest('a');if(a){e.preventDefault();send('link',{url:a.href})}if(toggle){const box=toggle.closest('.code')!,pre=box.querySelector('pre')!,picture=box.querySelector<HTMLElement>('.diagram')!;const show=pre.hidden;pre.hidden=!show;picture.hidden=show;toggle.textContent=show?'图示':'源码'}if(b){const text=b.closest('.code')?.querySelector('code')?.textContent;if(text)send('code',{op:b.dataset.code,text})}}} dangerouslySetInnerHTML={{__html:html}}/>
}
export function Diff({body}:{body:string}){return <pre class="diff">{body.split('\n').map((l,i)=><div key={i} class={l.startsWith('@@')?'location':l.startsWith('+++')||l.startsWith('---')?'file':l.startsWith('+')?'addition':l.startsWith('-')?'removal':''}>{l||' '}</div>)}</pre>}
