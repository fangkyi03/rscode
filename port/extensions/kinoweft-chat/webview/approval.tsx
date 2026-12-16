import {useLayoutEffect,useRef,useState} from 'preact/hooks'
import {ChevronDown,ChevronRight,CornerDownLeft} from 'lucide-preact'
import type {Approval} from '../src/types.ts'
import {Diff} from './markdown.tsx'

type Send=(type:string,data?:Record<string,unknown>)=>void
type Option={name:string; action:()=>void; disabled?:boolean; key?:string}
export function ApprovalBox({request:r,send,active}:{request:Approval;send:Send;active:boolean}){
 const question=r.kind==='question',revision=r.revision??0
 const [selected,setSelected]=useState(r.selected),[feedback,setFeedback]=useState(question),[note,setNote]=useState(''),[expanded,expand]=useState(true),[index,highlight]=useState(0)
 const input=useRef<HTMLTextAreaElement>(null)
 useLayoutEffect(()=>setSelected(r.selected),[revision])
 useLayoutEffect(()=>{if(feedback&&active)input.current?.focus()},[feedback,active])
 const select=(indices:number[])=>{
  const sorted=indices.sort((a,b)=>a-b);setSelected(sorted)
  send('selectHunks',{id:r.id,revision,selected:sorted})
 }
 const decide=(approved:boolean,extra:Record<string,unknown>={})=>send('decide',{id:r.id,revision,approved,selected:approved?selected:undefined,...extra})
 const decline=()=>decide(false)
 const choices:Option[]=[{name:r.modified?'应用手动调整':selected?'应用所选更改':'允许一次',action:()=>decide(true),disabled:selected?.length===0}]
 if(r.canAcceptEdits)choices.push({name:'本次会话接受后续编辑',action:()=>decide(true,{acceptEdits:true}),disabled:selected?.length===0})
 if(r.canRemember)choices.push({name:'本次会话允许读取',action:()=>decide(true,{remember:true})})
 choices.push({name:'拒绝',action:decline,key:'Esc'},{name:'告诉 KinoWeft 如何调整',action:()=>setFeedback(true)})
 const reply=()=>{if(note.trim())decide(question,{note:note.trim()})}
 useLayoutEffect(()=>{
   if(!active)return
   const key=(e:KeyboardEvent)=>{
     if(e.isComposing||e.keyCode===229||e.ctrlKey||e.altKey||e.metaKey||e.shiftKey||e.repeat)return
     const claim=()=>{e.preventDefault();e.stopImmediatePropagation()}
     if(e.key==='Escape'){claim();if(feedback&&!question)setFeedback(false);else decline();return}
     if(feedback){if(e.key==='Enter'&&e.target===input.current){claim();reply()}return}
     if(e.target instanceof HTMLInputElement||e.target instanceof HTMLTextAreaElement)return
     if(e.key==='ArrowDown'||e.key==='ArrowUp'){claim();highlight((index+choices.length+(e.key==='ArrowUp'?-1:1))%choices.length);return}
     const selectedOption=e.key==='Enter'&&!(e.target instanceof HTMLButtonElement)?choices[index]:/^[1-9]$/.test(e.key)?choices[Number(e.key)-1]:undefined
     if(selectedOption){claim();if(!selectedOption.disabled)selectedOption.action()}
   }
   window.addEventListener('keydown',key,true);return()=>window.removeEventListener('keydown',key,true)
 })
 const label=question?'输入回答':'说明希望如何调整'
 const path=r.path?.split('/')??[],file=path.pop()
 const heading=file&&r.title.endsWith(r.path!)?r.title.slice(0,-r.path!.length)+file+'？':r.title
 return <section class="approval" role="group" aria-label="工具审批">
   <div class="review-head"><strong title={r.title}>{heading}</strong><span class="spacer"/>{r.path&&<button onClick={()=>send('preview',{id:r.id,selected})}>对比</button>}{r.diff&&<button class="icon" aria-label={expanded?'收起差异':'展开差异'} aria-expanded={expanded} onClick={()=>expand(!expanded)}>{expanded?<ChevronDown/>:<ChevronRight/>}</button>}</div>
   {path.length>0&&<small class="review-path">{path.join('/')}</small>}
   {!r.diff||!r.path?<pre>{r.detail}</pre>:null}
   {(r.modified||!!r.decided?.length)&&<div class="review-head"><small>{r.modified?'已在编辑器中调整':`已选 ${selected?.length??r.hunks} / ${r.hunks} 处`}</small><button onClick={()=>send('resetEdit',{id:r.id,revision})}>重置建议</button></div>}
   {expanded&&r.diff&&((r.hunks??0)>1?<div class="review-hunks">{r.diff.split(/(?=^@@ -)/m).slice(1).map((hunk,i)=>{
     const checked=selected??Array.from({length:r.hunks!},(_,n)=>n)
     return <section key={i}><label><input type="checkbox" checked={checked.includes(i)} onChange={e=>select(e.currentTarget.checked?[...checked,i]:checked.filter(n=>n!==i))}/>更改 {i+1} / {r.hunks}</label><Diff body={hunk}/></section>
   })}</div>:<Diff body={r.diff}/>)}
   <div class="review-actions">{feedback?<>{r.choices?.map(c=><button class="line" onClick={()=>{setNote(c);input.current?.focus()}}>{c}</button>)}
     <textarea ref={input} class="query" rows={2} aria-label={label} placeholder={label} maxLength={4096} value={note} onInput={e=>setNote(e.currentTarget.value)}/>
     <div class="inline"><button onClick={()=>question?decline():setFeedback(false)}>{question?'跳过':'返回'}</button><button class="primary" disabled={!note.trim()} onClick={reply}>{question?'回复':'拒绝并发送意见'}<CornerDownLeft/></button></div></>:
    choices.map((item,i)=><button key={item.name} class={'decision'+(i===index?' current':'')} disabled={item.disabled} onMouseEnter={()=>highlight(i)} onFocus={()=>highlight(i)} onClick={item.action}><span aria-hidden="true">{i+1}</span><span>{item.name}</span>{item.key&&<small>{item.key}</small>}</button>)}</div>
 </section>
}
