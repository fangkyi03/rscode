import {useEffect,useLayoutEffect,useRef,useState} from 'preact/hooks'
import {ArrowUp,Sparkles,Square,Trash2,X} from 'lucide-preact'
import type {PublicState} from '../src/types.ts'
import {Markdown} from './markdown.tsx'

type Choice={text:string;rect:DOMRect;x:number}
function selected(x?:number):Choice|undefined{
 const selection=window.getSelection()
 if(!selection?.rangeCount||selection.isCollapsed)return
 const range=selection.getRangeAt(0),node=range.commonAncestorContainer
 const reply=(node instanceof Element?node:node.parentElement)?.closest('.transcript [data-assistant-message] .markdown')
 if(!reply)return
 const text=selection.toString().trim(),rect=range.getBoundingClientRect()
 if(text&&rect.height)return {text,rect,x:x??rect.left+rect.width/2}
}
export function ReplySelection({session,use}:{session:string;use:(text:string,ask:boolean)=>void}){
 const [choice,show]=useState<Choice>(),bar=useRef<HTMLDivElement>(null),latest=useRef(use)
 latest.current=use
 function apply(text:string,ask:boolean){
  show(undefined);window.getSelection()?.removeAllRanges();latest.current(text,ask)
 }
 useEffect(()=>{
  let context:{token:string;text:string}|undefined
  const ctrl=new AbortController(),options={capture:true,signal:ctrl.signal}
  const reset=()=>{context=undefined;delete document.body.dataset.vscodeContext;show(undefined)}
  window.addEventListener('pointerdown',e=>{if(!bar.current?.contains(e.target as Node))reset()},options)
  window.addEventListener('mouseup',e=>{if(!e.button&&!e.ctrlKey&&!bar.current?.contains(e.target as Node))show(selected(e.clientX))},options)
  window.addEventListener('keydown',e=>{
   if(e.key==='Escape'&&bar.current){e.preventDefault();e.stopPropagation()}
   reset()
  },options)
  window.addEventListener('keyup',e=>{if(e.key==='Shift'||e.shiftKey&&/^(Arrow|Home|End|Page)/.test(e.key))show(selected())},options)
  window.addEventListener('scroll',()=>show(undefined),options)
  window.addEventListener('resize',reset,options)
  window.addEventListener('contextmenu',()=>{
   reset();const value=selected();if(!value)return
   // Native menus may clear WebKit selection. Keep the text inside its originating webview.
   context={token:crypto.getRandomValues(new Uint32Array(4)).join('-'),text:value.text}
   document.body.dataset.vscodeContext=JSON.stringify({kinoweftSelection:context.token,kinoweftSession:session})
  },options)
  window.addEventListener('message',e=>{
   const m=e.data
   if(!context||m?.type!=='selection'||m.session!==session||m.token!==context.token)return
   apply(context.text,m.action==='askAboutSelection');reset()
  },options)
  return ()=>{ctrl.abort();delete document.body.dataset.vscodeContext}
 },[session])
 useLayoutEffect(()=>{
  const el=bar.current,area=document.querySelector('.transcript')?.getBoundingClientRect()
  if(!el||!choice||!area)return
  const {rect,x}=choice,w=el.offsetWidth,h=el.offsetHeight
  if(rect.bottom<=area.top||rect.top>=area.bottom){show(undefined);return}
  el.style.left=Math.max(5,Math.min(x-w/2,area.right-w-5))+'px'
  const top=rect.top-h-6
  el.style.top=Math.max(area.top,Math.min(area.bottom-h,top>=area.top?top:rect.bottom+6))+'px'
 },[choice])
 if(!choice)return null
 return <div class="reply-selection" ref={bar} role="group" aria-label="所选文字" onMouseDown={e=>e.preventDefault()}>
  <button onClick={()=>apply(choice.text,false)}>引用</button><button onClick={()=>apply(choice.text,true)}>临时追问</button>
 </div>
}

type SideProps={s:PublicState;text:string;change:(v:string)=>void;close:()=>void;send:(type:string,data?:Record<string,unknown>)=>void}
export function SidePanel({s,text,change,close,send}:SideProps){
 const input=useRef<HTMLTextAreaElement>(null),thread=useRef<HTMLDivElement>(null)
 const items=s.sideThread??[],last=items.at(-1)
 const [height,size]=useState(300)
 useLayoutEffect(()=>{
  const el=input.current
  if(!el)return
  el.style.height='auto'
  el.style.height=Math.min(Math.max(46,height*.36),el.scrollHeight+2)+'px'
 },[text,height])
 useLayoutEffect(()=>{input.current?.focus();input.current?.setSelectionRange(text.length,text.length)},[])
 useLayoutEffect(()=>{const box=thread.current;if(box)box.scrollTop=box.scrollHeight},[last?.id,last?.answer,last?.pending])
 function submit(){
  if(!text.trim())return
  send('side',{text:text.trim()});change('');input.current?.focus()
 }
 const resize=(v:number)=>size(Math.max(170,Math.min(v,innerHeight*.7)))
 return <section class="side-panel" role="region" aria-label="临时追问" style={{height}}>
  <div class="side-grip" role="separator" aria-label="调整追问面板高度" aria-orientation="horizontal" tabIndex={0}
   onPointerDown={e=>{e.currentTarget.setPointerCapture(e.pointerId);e.preventDefault()}}
   onPointerMove={e=>{if(e.currentTarget.hasPointerCapture(e.pointerId))resize(e.currentTarget.parentElement!.getBoundingClientRect().bottom-e.clientY)}}
   onKeyDown={e=>{if(e.key==='ArrowUp'||e.key==='ArrowDown'){e.preventDefault();resize(height+(e.key==='ArrowUp'?20:-20))}}}/>
  <div class="side-title"><Sparkles/>临时追问<span class="spacer"/>
   <button class="icon" aria-label="清空临时追问" disabled={!items.length} onClick={()=>{send('clearSide');input.current?.focus()}}><Trash2/></button>
   <button class="icon" aria-label="关闭临时追问" onClick={close}><X/></button>
  </div>
  <div ref={thread} class="side-thread" role="log">
   {!items.length&&<small>这里的提问不会打断主任务，也不会写入会话历史。</small>}
   {items.map(item=><div key={item.id} class="side-exchange">
    <div class="side-question">{item.question}</div>
    {item.answer&&<Markdown body={item.answer} send={send}/>}
    {item.pending&&!item.answer&&<small role="status">正在等待回答…</small>}
    {item.error&&<small role="alert">{item.error}</small>}
   </div>)}
  </div>
  <div class="side-input">
   <textarea ref={input} rows={2} maxLength={20000} value={text} placeholder="临时追问…" aria-label="临时追问输入框" onInput={e=>change(e.currentTarget.value)} onKeyDown={e=>{
    if(e.isComposing||e.keyCode===229)return
    if(e.key==='Enter'&&!e.shiftKey&&(!s.useCtrlEnterToSend||e.ctrlKey||e.metaKey)){e.preventDefault();if(!e.repeat)submit()}
   }}/>
   <div class="side-actions">{last?.pending&&!text.trim()?<button aria-label="停止临时追问" onClick={()=>send('stopSide')}><Square/></button>:
    <button aria-label="发送临时追问" disabled={!text.trim()||!s.models.some(m=>m.source+':'+m.id===s.session.model)} onClick={submit}><ArrowUp/></button>}</div>
  </div>
 </section>
}
