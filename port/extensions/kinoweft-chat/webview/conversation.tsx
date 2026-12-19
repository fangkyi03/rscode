import {selectedSessions,type SessionOperation} from '../src/sessions.ts'
import {frames,palette} from './mascot.ts'
import {useState, useRef, useEffect} from 'preact/hooks'
import {ArchiveRestore, Archive, ChevronRight, CircleDot, Ellipsis, Folder, GitBranch, History, LoaderCircle, MessageSquare, PencilLine, Pin, Search} from 'lucide-preact'
import {Prompt,ResponseActions} from './message-parts.tsx'
import {type PublicState, type Row, type Summary} from '../src/types.ts'
import {Diff, Markdown} from './markdown.tsx'

type Send=(type:string,data?:Record<string,unknown>)=>void
type Props={s:PublicState;send:Send;page:(name?:string)=>void}
const short=(v:string)=>v.split('/').pop()||v
const relative=(t:number)=>{
 const m=Math.max(0,Math.floor((Date.now()-t)/60000))
 return m<1?'刚刚':m<60?`${m} 分钟前`:m<1440?`${Math.floor(m/60)} 小时前`:m<10080?`${Math.floor(m/1440)} 天前`:new Date(t).toLocaleDateString('zh-CN',{month:'numeric',day:'numeric'})
}
const stamp=(t:number)=>new Date(t).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'})
const toolNames:Record<string,string>={read_file:'读取',list_files:'浏览目录',search:'搜索',glob:'查找文件',read_notebook:'读取笔记本',open_tabs:'查看标签页',terminal_output:'读取终端输出',diagnostics:'检查诊断',skill:'加载技能',ask_user:'提问',update_tasks:'更新任务',delegate:'委派任务',task_output:'查看任务',task_stop:'停止任务',write_file:'写入',edit_file:'编辑',edit_notebook:'编辑笔记本',delete_file:'删除',run_command:'运行',plugin:'调用插件',mcp:'调用 MCP'}
function target(row:Row){
 try{
   const a=JSON.parse(row.call||'{}')
   if(a.path&&typeof a.path==='string')return a.path
   if(a.program&&typeof a.program==='string')return [a.program,...(Array.isArray(a.args)?a.args:[])].join(' ').slice(0,250)
   return String(a.query??a.pattern??a.server??a.name??a.prompt??'').slice(0,250)
 }catch{return ''}
}
function SessionIcon({item}:{item:Summary}){return item.pending?<CircleDot class="attention"/>:item.running?<LoaderCircle class="spin"/>:item.pinned?<Pin/>:item.parent?<GitBranch/>:<MessageSquare/>}
export function TitleInput({item,send,close}:{item:Summary;send:Send;close:()=>void}){
 const input=useRef<HTMLInputElement>(null),done=useRef(false)
 useEffect(()=>{input.current?.focus();input.current?.select()},[])
 const finish=(save:boolean)=>{
   if(done.current)return
   done.current=true
   const title=input.current?.value.trim()
   if(save&&title&&title!==item.title)send('renameSession',{id:item.id,title,previous:item.title})
   close()
 }
 return <input class="title-edit" aria-label="会话名称" maxLength={120} ref={input} defaultValue={item.title} onBlur={()=>finish(true)} onKeyDown={e=>{
   e.stopPropagation();if(e.isComposing||e.keyCode===229)return
   if(e.key==='Enter'||e.key==='Escape'){e.preventDefault();finish(e.key==='Enter')}
 }}/>
}
function Mascot(){
 const [frame,show]=useState(0)
 useEffect(()=>{
  const motion=matchMedia('(prefers-reduced-motion: no-preference)')
  let timer:number|undefined
  const sync=()=>{
   clearInterval(timer)
   if(motion.matches&&!document.hidden)timer=window.setInterval(()=>show(i=>(i+1)%frames.length),160)
   else show(0)
  }
  sync()
  motion.addEventListener('change',sync)
  document.addEventListener('visibilitychange',sync)
  return ()=>{
   clearInterval(timer)
   motion.removeEventListener('change',sync)
   document.removeEventListener('visibilitychange',sync)
  }
 },[])
 return <svg class="mascot" aria-hidden="true" viewBox="0 0 24 16" shape-rendering="crispEdges">
  {frames[frame].map((d,i)=><path key={i} d={d} fill={palette[i]}/>)}
 </svg>
}
const starterPrompts = [
 '梳理当前项目结构与核心入口',
 '检查最近的改动并指出潜在问题',
 '运行测试并协助修复失败项',
]
export function Start({s,send,onSuggest}:Pick<Props,'s'|'send'>&{onSuggest?:(text:string)=>void}){
 const recent=s.recent.filter(r=>!r.archived&&r.id!==s.session.id).slice(0,3)
 return <>
 <div class="wordmark" role="img" aria-label="KinoWeft">
  {document.body.dataset.icon&&<img src={document.body.dataset.icon} width="16" height="16" alt=""/>}KinoWeft
 </div>
 <section class="welcome">
  <Mascot/>
  {!s.workspace?<button class="link" onClick={()=>send('openWorkspace')}><Folder/>打开文件夹</button>:recent.length?<div class="recent-list" role="group" aria-label="最近会话">
   <small>最近会话</small>
   {recent.map(item=><button class="recent-item" key={item.id} onClick={()=>send('load',{id:item.id})} title={item.title}>
    <span>{item.title||'未命名'}</span><small>{item.pending?'等待确认':item.running?'进行中':relative(item.updated)}</small>
   </button>)}
  </div>:<div class="welcome-hint">按 <kbd>Shift</kbd> <kbd>Tab</kbd> 切换权限模式</div>}
  {s.workspace&&s.promptSuggestions!==false&&onSuggest&&<div class="recent-list" role="group" aria-label="快捷提问建议">
   <small>试试这样问</small>
   {starterPrompts.map(text=><button class="recent-item" key={text} onClick={()=>onSuggest(text)}>
    <span>{text}</span>
   </button>)}
  </div>}
 </section>
 </>
}
export function HistoryMenu({s,send,page,query,onQuery,archived,onArchive,items,hasMore,more}:{query:string;onQuery:(v:string)=>void;archived:boolean;onArchive:(v:boolean)=>void;items:Summary[];hasMore:boolean;more:()=>void}&Props){
 const [editing,edit]=useState('')
 const [selection,select]=useState<string[]>([]),anchor=useRef('')
 const [context,show]=useState<{x:number;y:number;ids:string[]}>()
 const menu=useRef<HTMLDivElement>(null)
 const selected=items.filter(item=>selection.includes(item.id))
 const choices=items.filter(item=>context?.ids.includes(item.id))
 const allRead=choices.every(item=>!item.unread),single=choices.length===1?choices[0]:undefined
 const blocked=choices.some(item=>item.running||item.pending)
 const batch=(op:SessionOperation)=>{
   send('sessions',{op,ids:choices.map(s=>s.id)});show(undefined);select([]);search.current?.focus()
 }
 const showMenu=(id:string,x:number,y:number)=>{
   const ids=selection.includes(id)?selection:[id];select(ids);show({ids,x,y})
 }
 useEffect(()=>{show(undefined);select([]);anchor.current=''},[query,archived])
 useEffect(()=>{
   if(!context)return
   const box=menu.current
   if(!box||choices.length!==context.ids.length){show(undefined);return}
   box.style.left=Math.max(5,Math.min(innerWidth-box.offsetWidth-5,context.x))+'px'
   box.style.top=Math.max(5,Math.min(innerHeight-box.offsetHeight-5,context.y))+'px'
   box.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({preventScroll:true})
   const dismiss=(e:Event)=>{if(!box.contains(e.target as Node))show(undefined)}
   document.addEventListener('pointerdown',dismiss,true);window.addEventListener('resize',dismiss)
   return()=>{document.removeEventListener('pointerdown',dismiss,true);window.removeEventListener('resize',dismiss)}
 },[context,items])
 const [index,setIndex]=useState(0),search=useRef<HTMLInputElement>(null)
 useEffect(()=>{search.current?.focus()},[])
 const open=(id:string)=>{page();send('load',{id})}
 const move=(next:number)=>{setIndex(next);requestAnimationFrame(()=>document.getElementById('session-'+next)?.scrollIntoView({block:'nearest'}))}
 return <div class="history-pane" role="dialog" aria-label="会话列表" onKeyDown={e=>{
  if(e.isComposing)return
  if(e.key==='Escape'&&(context||selection.length)){
    e.preventDefault();e.stopPropagation();if(context)show(undefined);else select([]);search.current?.focus();return
  }
  if(context&&['ArrowDown','ArrowUp','Home','End'].includes(e.key)){
   e.preventDefault();const buttons=[...menu.current!.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]
   const start=buttons.indexOf(document.activeElement as HTMLButtonElement)
   buttons[e.key==='Home'?0:e.key==='End'?buttons.length-1:(start+buttons.length+(e.key==='ArrowUp'?-1:1))%buttons.length]?.focus();return
  }
  if(!context&&e.target!==search.current&&!editing&&(e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==='a'){
   e.preventDefault();select(items.map(i=>i.id));anchor.current=items[0]?.id??''
  }
 }}>
 <div class="session-search"><Search/><input type="search" ref={search} aria-label="搜索会话" placeholder={archived?'搜索已归档会话':'搜索会话…'} value={query} onInput={e=>{onQuery(e.currentTarget.value);setIndex(0)}} onKeyDown={e=>{
  if(e.isComposing||!items.length)return
  if(e.key==='ArrowDown'||e.key==='ArrowUp'){e.preventDefault();move((index+items.length+(e.key==='ArrowUp'?-1:1))%items.length)}
  else if(e.key==='Enter'&&items[index]){e.preventDefault();open(items[index].id)}
 }}/><button class="icon" aria-label={archived?'返回最近会话':'查看归档'} title={archived?'返回最近会话':'查看归档'} onClick={()=>{onArchive(!archived);setIndex(0);search.current?.focus()}}>{archived?<History/>:<Archive/>}</button></div>
 {selected.length>1&&<div class="multi-bar"><small>已选 {selected.length} 个会话</small><span class="spacer"/><button onClick={()=>select([])}>取消选择</button><button aria-label="批量操作" onClick={e=>showMenu(selected[0].id,e.clientX,e.clientY)}><Ellipsis/></button></div>}
 <div class="history-scroll">{items.map((item,i)=><div id={'session-'+i} key={item.id} class={'history-row'+(i===index?' selected':'')+(selection.includes(item.id)?' marked':'')} onMouseMove={()=>setIndex(i)} onContextMenu={e=>{if(!editing){e.preventDefault();showMenu(item.id,e.clientX,e.clientY)}}}>
   {editing===item.id?<TitleInput item={item} send={send} close={()=>{edit('');search.current?.focus()}}/>:<><button class="recent-item" aria-pressed={selection.includes(item.id)} onClick={e=>{
     if(e.ctrlKey||e.metaKey||e.shiftKey){
      select(selectedSessions(items,selection,item.id,anchor.current,e.shiftKey));if(!e.shiftKey||!anchor.current)anchor.current=item.id;return
     }
     open(item.id)
    }} aria-current={item.id===s.session.id?'true':undefined} title={`${item.title} · ${item.model.replace(/^cloud:/,'')} · ${stamp(item.updated)}`}>
     {item.unread&&<i class="unread-dot" role="img" aria-label="未读"/>}
     {(item.pending||item.running||item.pinned||item.parent)&&<SessionIcon item={item}/>}
     <span>{item.group&&<small>{item.group} / </small>}{item.title||'新会话'}{item.excerpt&&<small class="history-excerpt">{item.excerpt}</small>}</span><small>{item.pending?'等待确认':item.running?'进行中':relative(item.updated)}</small>
   </button>
   <div class="session-actions">
     <button class="icon" aria-label="重命名会话" title="重命名" disabled={item.running} onClick={()=>edit(item.id)}><PencilLine/></button>
     <button class="icon" aria-label={archived?'恢复会话':'归档会话'} title={archived?'恢复会话':'归档会话'} disabled={item.running} onClick={()=>send('archiveSession',{id:item.id,archived:!archived})}>{archived?<ArchiveRestore/>:<Archive/>}</button>
     <button class="icon" aria-label="会话操作" title="会话操作" onClick={e=>{const rect=e.currentTarget.getBoundingClientRect();showMenu(item.id,rect.left,rect.bottom)}}><Ellipsis/></button>
   </div></>}
 </div>)}
 {!items.length&&<p>{query?'没有找到匹配的会话':archived?'暂无归档会话':'暂无会话'}</p>}{hasMore&&<button class="line" onClick={more}>加载更多会话</button>}</div>
 {context&&choices.length>0&&<div ref={menu} class="session-context" role="menu" aria-label="所选会话操作">
  {single&&<button role="menuitem" onClick={()=>open(single.id)}>{single.open?'切换到会话':'继续会话'}</button>}
  {single&&!archived&&<button role="menuitem" disabled={blocked} onClick={()=>{show(undefined);edit(single.id)}}>重命名</button>}
  {single&&<button role="menuitem" onClick={()=>batch('copyId')}>复制会话 ID</button>}
  {!archived&&<>
   <div class="menu-rule"/>
   <button role="menuitem" disabled={blocked} onClick={()=>batch('group')}>新建或添加到分组…</button>
   {choices.some(s=>s.group)&&<button role="menuitem" disabled={blocked} onClick={()=>batch('ungroup')}>从分组移除</button>}
   <button role="menuitem" onClick={()=>batch(allRead?'unread':'read')}>{allRead?'标为未读':'标为已读'}</button>
   {single&&<button role="menuitem" onClick={()=>{show(undefined);send('manage',{id:single.id})}}>更多操作…</button>}
  </>}
  <div class="menu-rule"/>
  <button role="menuitem" disabled={blocked&&!archived} onClick={()=>batch(archived?'restore':'archive')}>{archived?'恢复':'归档'}{single?'会话':` ${choices.length} 个会话`}</button>
 </div>}
 </div>
}
export function ToolRow({row,focus}:{row:Row;focus:boolean}){
 const to=target(row),file=!!row.tool&&/file|notebook/.test(row.tool),label=file?short(to):to
 const where=file?to.slice(0,-label.length).replace(/\/$/,''):''
 return <div id={'entry-'+row.id} tabIndex={-1} class={'message step '+(row.error?'failed':'success')}>
  <details class="tool trace" open={!focus&&!!row.error}>
   <summary title={to}><span>{toolNames[row.tool||'']||row.tool}</span>{label&&<b>{label}</b>}{where&&<small>{where}</small>}<span class="spacer"/>{row.duration!=null&&<small class="duration">{row.duration<1000?`${row.duration} ms`:`${(row.duration/1000).toFixed(1)} s`}</small>}<ChevronRight/></summary>
   <div class="trace-output">{row.call&&<pre>{row.call}</pre>}{row.patch&&<Diff body={row.patch}/>}<pre>{row.text}</pre></div>
  </details>
 </div>
}
const clock=new Intl.DateTimeFormat('zh-CN',{hour:'2-digit',minute:'2-digit',hourCycle:'h23'})
const fullTime=new Intl.DateTimeFormat('zh-CN',{dateStyle:'full',timeStyle:'medium'})
const dayLabel=new Intl.DateTimeFormat('zh-CN',{month:'short',day:'numeric',weekday:'short'})
const datedLabel=new Intl.DateTimeFormat('zh-CN',{year:'numeric',month:'short',day:'numeric',weekday:'short'})
function MessageTime({time}:{time:number}){
 const [hover,setHover]=useState(false)
 return <div data-message-stamp=""><time dateTime={new Date(time).toISOString()} onMouseEnter={()=>setHover(true)} onMouseLeave={()=>setHover(false)}>{clock.format(time)}</time>
  {hover&&<span role="tooltip">{fullTime.format(time)}</span>}
 </div>
}
function Message({r,send,s,open,rewind,timed,models}:{models:()=>void;timed:boolean;rewind:()=>void;open:boolean;r:Row;send:Send;s:PublicState}){
 if(r.role==='tool')return <ToolRow row={r} focus={s.focusMode}/>
 if(r.role==='user')return <article id={'entry-'+r.id} tabIndex={-1} class="message user" data-pin={s.pinPrompt!==false?"on":"off"} data-transcript-message="">
  <h3 class="sr-only">{r.text.slice(0,180)}</h3>
  {timed&&<MessageTime time={r.time}/> }
  <Prompt r={r} send={send} open={open} rewind={rewind}/>
  {r.error&&<div class="warning">{r.error}</div>}
 </article>
 if(r.role==='system')return <aside class="meta" id={'entry-'+r.id} tabIndex={-1}>{r.text}</aside>
 if(r.calls?.length&&!r.text&&!r.error)return null
 return <article id={'entry-'+r.id} tabIndex={-1} class={'message step assistant'+(r.error?' failed':'')} data-assistant-message="" data-transcript-message="">
  {timed&&<MessageTime time={r.time}/> }
  {r.text&&<Markdown body={r.text} send={send}/>}
  {r.error&&<div class="warning">{r.error} {r.modelUnavailable&&r.model===s.session.model?
   <button class="link" disabled={!!s.pending||!!s.plan} onClick={e=>{e.stopPropagation();models()}}>更换模型</button>:
   <button class="link" disabled={s.phase!=='idle'||!!s.queue.length} onClick={()=>send('retry',{id:r.id,model:s.session.model})}>{r.model!==s.session.model?'使用当前模型重试':'重试此回复'}</button>}</div>}
  {r.mode==='plan'&&!r.partial&&!r.calls?.length&&s.plan?.id!==r.id&&<button class="link" onClick={()=>send('planDocument',{id:r.id})}>查看计划</button>}
  {r.text&&<ResponseActions r={r} send={send}/>}
 </article>
}
const renderRows=(rows:Row[],renderRow:(r:Row)=>import('preact').ComponentChildren)=>rows.map(renderRow)
// Keep intermediate work together, but never fold a final answer, approval or retry button.
function foldActivity(rows:Row[],renderRow:(r:Row)=>import('preact').ComponentChildren){
 const contents:import('preact').ComponentChildren[]=[]
 let work:Row[]=[]
 const flush=()=>{
   if(!work.length)return
   const calls=work.filter(r=>r.role==='tool'),errors=calls.filter(r=>r.error).length
   if(!calls.length)contents.push(...work.map(renderRow))
   else contents.push(<details class="focus-fold" key={'fold-'+work[0].id}>
    <summary><ChevronRight/><span>{calls.length} 次工具调用</span>{errors>0&&<span class="minus">{errors} 次失败</span>}</summary>
    {work.map(renderRow)}
   </details>)
   work=[]
 }
 for(const r of rows){
   if(r.role==='tool'||(r.role==='assistant'&&r.calls?.length&&!r.error&&!r.bookmark))work.push(r)
   else{flush();contents.push(renderRow(r))}
 }
 flush();return contents
}
export function Turns({s,send,rewind,open,models}:{models:()=>void;s:PublicState;send:Send;rewind:(r:Row)=>void;open?:string}){
 // A sticky prompt must stop at the next turn, including on paged history.
 const groups:Row[][]=[]
 const thisYear=new Date().getFullYear()
 let lastDay=''
 for(const row of s.rows){
   if(row.role==='user'||!groups.length)groups.push([])
   groups[groups.length-1].push(row)
 }
 const stream=!s.later&&s.stream
 if(stream&&!groups.length)groups.push([])
 return <>{groups.map((rows,i)=><div class="turn" key={rows[0]?.id??'stream'}>
   {(s.focusMode?foldActivity:renderRows)(rows,r=>{
    const timed=s.showMessageTimestamps!==false&&!r.partial&&r.time>0&&r.time<=8.64e15&&(r.role==='user'||(r.role==='assistant'&&!!r.text))
    const date=timed?new Date(r.time):null
    const day=date?.toDateString(),divider=date&&lastDay!==''&&day!==lastDay
    if(day)lastDay=day
    return [divider&&<div key={'day-'+r.id} data-date-divider="">{(date.getFullYear()===thisYear?dayLabel:datedLabel).format(date)}</div>,
      <Message key={r.id} models={models} timed={timed} r={r} s={s} send={send} open={r.id===open} rewind={()=>rewind(r)}/>]
   })}
   {i===groups.length-1&&stream&&<article class="message step assistant" data-assistant-message=""><Markdown body={stream} send={send}/></article>}
 </div>)}</>
}
export function Activity({s}:{s:PublicState}){
 const [seed]=useState(()=>Math.random())
 const custom=s.spinnerVerbs
 const verbs=custom?.mode==='replace'?custom.verbs:['正在思考',...(custom?.verbs??[])]
 const waiting=s.phase==='thinking'&&custom&&verbs.length?verbs[Math.floor(seed*verbs.length)]:undefined
 const current=s.activity?.split(' · ')??[],action=toolNames[current[0]]
 const text=s.phase==='stopping'?'正在停止':s.phase==='streaming'?'正在生成':action?[action,current.slice(1).join(' · ')].join(' '):waiting||s.activity||'正在处理'
 return <div class="working" role="status"><LoaderCircle class="spin"/><span>{text}</span></div>
}
