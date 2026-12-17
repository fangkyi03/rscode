import {useEffect,useLayoutEffect,useRef,useState} from 'preact/hooks'
import {ArrowDown,ArrowUp,BookOpen,Check,ChevronDown,ChevronRight,Clock3,MessageSquarePlus,Pause,PencilLine,Play,X} from 'lucide-preact'
import {effortLabels,modelKey,modes,type PublicState,type RewindAction,type Row} from '../src/types.ts'

type Props={s:PublicState;send:(type:string,data?:Record<string,unknown>)=>void}
export function PlanReview({s,send,toggle}:Props&{toggle:(name:string)=>void}){
 const [feedback,edit]=useState('')
 const {id,comments}=s.plan!,model=s.models.find(m=>modelKey(m)===s.session.model)
 const revise=!!feedback.trim()||!!comments.length
 const apply=(action:string,acceptEdits=false)=>send('planReview',{id,action,note:feedback,acceptEdits})
 const canExecute=s.trusted&&model?.tools&&s.cliReady!==false
 return <section aria-label="审阅计划" class="approval plan-review">
  <div class="inline"><strong><BookOpen/>审阅计划</strong><span class="spacer"/><button onClick={()=>send('planDocument',{id})}>查看计划</button></div>
  <p>选中计划中的文字，右键添加批注。确认后才会开始修改。</p>
  {comments.map(c=><div key={c.id} class="comment"><button onClick={()=>send('planDocument',{id,line:c.start,end:c.end})}><small>第 {c.start}{c.start!==c.end?'–'+c.end:''} 行</small>{c.text}</button><button aria-label="删除批注" class="icon" onClick={()=>send('removeComment',{id,comment:c.id})}><X/></button></div>)}
  <textarea aria-label="计划反馈" placeholder="告诉我需要调整的地方…" class="query" rows={2} value={feedback} maxLength={12000} onInput={e=>edit(e.currentTarget.value)} onKeyDown={e=>{if(e.key==='Enter'&&!e.isComposing&&!e.shiftKey&&revise){e.preventDefault();apply('feedback')}}}/>
  <div class="review-tools"><button onClick={()=>toggle('model')}>{model?.name??'选择模型'}<ChevronDown/></button><button onClick={()=>toggle('effort')}>{effortLabels[s.effort]}<ChevronDown/></button></div>
  {!revise&&!canExecute&&<small>{!s.trusted?'执行前需信任工作区':!model?.tools?'请选择支持工具的模型':'执行前需安装本地 CLI'}</small>}
  {!revise&&canExecute&&<button onClick={()=>apply('execute',true)}>执行计划并自动接受普通文件编辑</button>}
  <div class="inline"><button onClick={()=>apply('discuss')}>继续讨论</button>{revise?<button class="primary" onClick={()=>apply('feedback')}><MessageSquarePlus/>发送反馈</button>:<button class="primary" disabled={!canExecute} onClick={()=>apply('execute')}><Check/>按计划执行</button>}</div>
 </section>
}

export function Queue({s,send}:Props){
 const [open,expand]=useState(false),[editing,start]=useState(''),[text,change]=useState('')
 const box=useRef<HTMLTextAreaElement>(null),resume=useRef(false)
 const stopEditing=()=>{start('');if(resume.current)send('resume');resume.current=false}
 const save=()=>{if(!text.trim()&&!s.queue.find(q=>q.id===editing)?.labels.length)return;send('editQueued',{id:editing,text});stopEditing()}
 useEffect(()=>{if(editing){box.current?.focus();box.current?.scrollIntoView({block:'nearest'})}},[editing])
 const paused=s.queuePaused||s.phase==='idle'
 return <div class="queue">
  <div class="queue-heading"><button class="strip" onClick={()=>expand(!open)} aria-expanded={open} aria-label={`${s.queue.length} 条排队消息`}>{open?<ChevronDown/>:<ChevronRight/>}<Clock3/><span>{s.queue.length} 条{paused?'已暂停':'排队中'} · {s.queue[0].text||s.queue[0].labels.join('、')}</span></button>
  {!editing&&!s.pending&&!s.plan&&<button class="queue-flag" aria-label={paused?'继续队列':'暂停队列'} onClick={()=>send(paused?'resume':'pauseQueue')}>{paused?<Play/>:<Pause/>}{paused?'继续':'暂停'}</button>}</div>
  {open&&s.queue.map((q,i)=><div key={q.id} class="queue-row">
   {editing===q.id?<><textarea ref={box} class="query" aria-label="排队消息内容" value={text} maxLength={200000} onInput={e=>change(e.currentTarget.value)} onKeyDown={e=>{
      if(e.isComposing)return
      if(e.key==='Escape'){e.stopPropagation();e.preventDefault();stopEditing()}
      if(e.key==='Enter'&&!e.shiftKey){e.preventDefault();save()}
    }}/><div class="inline"><button onClick={stopEditing}>取消</button><button class="primary" onClick={save}>保存</button></div></>:<div class="queue-line"><span title={q.text}>{q.text||q.labels.join('、')}</span>
     <button aria-label="上移消息" class="icon" disabled={!i||!!editing} onClick={()=>send('moveQueued',{id:q.id,direction:-1})}><ArrowUp/></button>
     <button aria-label="下移消息" class="icon" disabled={i===s.queue.length-1||!!editing} onClick={()=>send('moveQueued',{id:q.id,direction:1})}><ArrowDown/></button>
     <button aria-label="编辑排队消息" class="icon" disabled={!!editing} onClick={()=>{resume.current=!paused;send('pauseQueue');start(q.id);change(q.text)}}><PencilLine/></button>
     <button aria-label="移出队列" class="icon" disabled={!!editing} onClick={()=>send('dequeue',{id:q.id})}><X/></button></div>}
    <small>{[s.models.find(m=>modelKey(m)===q.model)?.name,q.effort?effortLabels[q.effort]:null,q.mode?modes[q.mode]:null,...q.labels].filter(Boolean).join(' · ')}</small>
  </div>)}
 </div>
}

export function Rewind({s,send,message,close}:Props&{message:Row;close:()=>void}){
 const index=s.rows.findIndex(row=>row.id===message.id),turns=new Set(s.rows.slice(index).map(row=>row.turn))
 const files=new Set(s.changes.filter(c=>turns.has(c.turn)&&c.state!=='reverted').map(c=>c.path))
 const label=files.size?`恢复 ${files.size} 个文件，保留完整对话`:'没有可恢复的文件'
 const choices:[RewindAction,string,string][]=[['fork','从这里分支','保留文件和原对话，在新会话继续'],['code','仅回退代码',label],['both','分支并回退代码',files.size?'同时恢复之前的文件和对话':'没有可恢复的文件'],['session','回退会话','保留文件，将原会话移入归档']]
 const ref=useRef<HTMLDivElement>(null)
 useLayoutEffect(()=>{
  const box=ref.current!,anchor=document.getElementById('entry-'+message.id)?.querySelector('button')
  const place=()=>{
   const rect=anchor?.getBoundingClientRect();if(!rect)return
   const y=rect.bottom+4+box.offsetHeight<innerHeight?rect.bottom+4:rect.top-box.offsetHeight-4
   box.style.top=Math.max(8,Math.min(y,innerHeight-box.offsetHeight-8))+'px'
   box.style.right=Math.max(8,innerWidth-rect.right)+'px'
  }
  place();window.addEventListener('resize',place)
  ;(box.querySelector<HTMLButtonElement>('button:enabled')??box).focus({preventScroll:true})
  return()=>{window.removeEventListener('resize',place);anchor?.focus({preventScroll:true})}
 },[message.id])
 return <div class="backdrop" onClick={e=>{if(e.target===e.currentTarget)close()}}><div class="rewind" tabIndex={-1} ref={ref} role="dialog" aria-modal="true" aria-label="回退到这里" onKeyDown={e=>{
   if(!['Tab','ArrowUp','ArrowDown'].includes(e.key))return
   const buttons=[...ref.current!.querySelectorAll('button:not(:disabled)')] as HTMLButtonElement[]
   const n=buttons.indexOf(document.activeElement as HTMLButtonElement);e.preventDefault();buttons[(n+(e.key==='ArrowUp'||e.shiftKey?-1:1)+buttons.length)%buttons.length]?.focus()
 }}>
  {choices.map(([action,name,explain])=><button title={explain} disabled={(!files.size&&(action==='code'||action==='both'))||s.phase!=='idle'||!!s.queue.length} key={action} onClick={()=>{close();send('rewind',{id:message.id,action})}}>{name}</button>)}
  {(s.queue.length>0||s.phase!=='idle')&&<small>请先结束任务并清空队列。</small>}
 </div></div>
}
