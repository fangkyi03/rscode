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
import {useMemo} from 'preact/hooks'
for(const [name,fn] of Object.entries({typescript:ts,javascript:js,rust,python,json,css,xml,bash,go,sql}))hljs.registerLanguage(name,fn)
const md=new MarkdownIt({html:false,breaks:true,linkify:false,typographer:false})
md.disable('image')
md.validateLink=url=>/^https:\/\//.test(url)
md.renderer.rules.fence=(tokens,i)=>{
  const token=tokens[i],lang=token.info.trim().split(/\s/)[0].slice(0,40),source=token.content
  const code=hljs.getLanguage(lang)&&source.length<48000?hljs.highlight(source,{language:lang,ignoreIllegals:true}).value:md.utils.escapeHtml(source)
  return `<div class="code"><div class="code-bar"><span>${md.utils.escapeHtml(lang||'text')}</span><button data-code="copy">复制</button><button data-code="insert">插入</button><button data-code="new">新建文件</button></div><pre><code>${code}</code></pre></div>`
}
export function Markdown({body,send}:{body:string;send:(type:string,data?:Record<string,unknown>)=>void}){
  const html=useMemo(()=>md.render(body),[body]);return <div class="markdown" onClick={e=>{const el=e.target as HTMLElement;const b=el.closest<HTMLButtonElement>('[data-code]');const a=el.closest('a');if(a){e.preventDefault();send('link',{url:a.href})}if(b){const text=b.closest('.code')?.querySelector('code')?.textContent;if(text)send('code',{op:b.dataset.code,text})}}} dangerouslySetInnerHTML={{__html:html}}/>
}
export function Diff({body}:{body:string}){return <pre class="diff">{body.split('\n').map((l,i)=><div key={i} class={l.startsWith('@@')?'location':l.startsWith('+++')||l.startsWith('---')?'file':l.startsWith('+')?'addition':l.startsWith('-')?'removal':''}>{l||' '}</div>)}</pre>}
