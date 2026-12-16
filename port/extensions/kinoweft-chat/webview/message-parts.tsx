import {useLayoutEffect,useRef,useState,useEffect} from 'preact/hooks'
import {Bookmark,Check,Copy,FileText,Undo2} from 'lucide-preact'
import type {Row} from '../src/types.ts'

type Props={r:Row;send:(type:string,data?:Record<string,unknown>)=>void}
export function Prompt({r,send,rewind,open}:{rewind:()=>void;open:boolean}&Props){
 const text=useRef<HTMLDivElement>(null)
 const [expanded,expand]=useState(false),[long,measure]=useState(false)
 useLayoutEffect(()=>{
  const el=text.current!
  const resize=()=>measure(el.scrollHeight>60)
  const observer=new ResizeObserver(resize);resize();observer.observe(el)
  return()=>observer.disconnect()
 },[])
 return <div class="prompt-wrap">
  <button class="prompt-action" title="消息操作" aria-label="回退到这里" aria-expanded={open} onClick={rewind}><Undo2/></button>
  <div class="prompt-body" onClick={e=>{
    if(!(e.target as Element).closest('button')&&!window.getSelection()?.toString())e.currentTarget.closest('article')?.scrollIntoView({block:'start'})
  }}>
   {!!r.labels?.length&&<div class="prompt-files">{r.labels.map((label,index)=><button class="prompt-file" title={label} onClick={()=>send('openSentFile',{id:r.id,index})}><FileText/><span>{label.split('/').pop()||label}</span></button>)}</div>}
   <div class={'prompt-content'+(long&&!expanded?' folded':'')}>
    <div ref={text} dir="auto">{r.text}</div>
    {long&&<button class="expand" aria-expanded={expanded} onClick={()=>expand(!expanded)}>{expanded?'收起':'展开更多'}</button>}
   </div>
  </div>
 </div>
}
export function ResponseActions({r,send}:Props){
 const [copied,copy]=useState(false)
 useEffect(()=>{if(copied){const timer=setTimeout(()=>copy(false),2000);return()=>clearTimeout(timer)}},[copied])
 const label=r.bookmark?'移除书签':'添加书签'
 return <div data-message-actions="" class="answer-actions">
  <button aria-label="复制消息" title="复制消息" onClick={()=>{send('copy',{id:r.id});copy(true)}}>{copied?<Check/>:<Copy/>}</button>
  <button aria-label={label} title={label} aria-pressed={!!r.bookmark} onClick={()=>send('bookmark',{id:r.id})}><Bookmark/></button>
 </div>
}
