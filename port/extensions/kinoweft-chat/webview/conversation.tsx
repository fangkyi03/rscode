import {useState, useRef, useEffect} from 'preact/hooks'
import {Archive, Bookmark, Check, ChevronRight, CircleDot, Copy, Ellipsis, FileText, Folder, GitBranch, History, LoaderCircle, MessageSquare, PencilLine, Pin, RotateCcw, Search} from 'lucide-preact'
import {usageAmount,effortLabels, type PublicState, type Row, type Summary} from '../src/types.ts'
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
export function Start({s,send,page,toggle}:{toggle:(key:string)=>void}&Props){
 const recent=s.recent.filter(item=>item.id!==s.session.id&&!item.archived).slice(0,5)
 return <section class={'welcome'+(recent.length?' returning':'')}>
  <div class="welcome-heading">
   <h1><svg aria-hidden="true" viewBox="0 0 30 30" fill="currentColor"><path d="M3 3h7v10l10-10h8L10 21v6H3z"/><path opacity=".62" d="m12.5 19 5-5 11 13h-9z"/></svg>KinoWeft</h1>
   {s.workspace&&<div class="workspace-name" title={s.workspace}><Folder/><span>{s.workspace}</span></div>}
   {!recent.length&&<div class="shortcuts"><button onClick={()=>toggle('attach')}><kbd>@</kbd>添加上下文</button><button onClick={()=>toggle('commands')}><kbd>/</kbd>命令</button></div>}
  </div>
  {!!recent.length&&<div class="recent-list"><div class="recent-label">最近会话<button onClick={()=>page('history')}>查看全部<ChevronRight/></button></div>{recent.map(item=><button class="recent-item" key={item.id} onClick={()=>send('load',{id:item.id})} title={item.title}><SessionIcon item={item}/><span>{item.title||'新会话'}</span><small>{item.pending?'等待确认':item.running?'进行中':relative(item.updated)}</small></button>)}</div>}
 </section>
}
export function HistoryMenu({s,send,page,query,onQuery,archived,onArchive,items,hasMore,more}:{query:string;onQuery:(v:string)=>void;archived:boolean;onArchive:(v:boolean)=>void;items:Summary[];hasMore:boolean;more:()=>void}&Props){
 const [index,setIndex]=useState(0),search=useRef<HTMLInputElement>(null)
 useEffect(()=>{search.current?.focus()},[])
 const open=(id:string)=>{page();send('load',{id})}
 const move=(next:number)=>{setIndex(next);requestAnimationFrame(()=>document.getElementById('session-'+next)?.scrollIntoView({block:'nearest'}))}
 return <div class="history-pane" role="dialog" aria-label="会话列表">
 <div class="session-search"><Search/><input type="search" ref={search} aria-label="搜索会话" placeholder={archived?'搜索已归档会话':'搜索会话…'} value={query} onInput={e=>{onQuery(e.currentTarget.value);setIndex(0)}} onKeyDown={e=>{
  if(e.isComposing||!items.length)return
  if(e.key==='ArrowDown'||e.key==='ArrowUp'){e.preventDefault();move((index+items.length+(e.key==='ArrowUp'?-1:1))%items.length)}
  else if(e.key==='Enter'&&items[index]){e.preventDefault();open(items[index].id)}
 }}/><button class="icon" aria-label={archived?'返回最近会话':'查看归档'} title={archived?'返回最近会话':'查看归档'} onClick={()=>{onArchive(!archived);setIndex(0);search.current?.focus()}}>{archived?<History/>:<Archive/>}</button></div>
 <div class="history-scroll">{items.map((item,i)=><div id={'session-'+i} key={item.id} class={'history-row'+(i===index?' selected':'')} onMouseMove={()=>setIndex(i)}><button class="recent-item" onClick={()=>open(item.id)} title={`${item.title} · ${item.model.replace(/^cloud:/,'')} · ${stamp(item.updated)}`}><SessionIcon item={item}/><span>{item.group&&<small>{item.group} / </small>}{item.title||'新会话'}</span>{item.id===s.session.id?<Check/>:<small>{item.pending?'等待确认':item.running?'进行中':relative(item.updated)}</small>}</button><button class="icon" aria-label="会话操作" onClick={()=>send('manage',{id:item.id})}><Ellipsis/></button></div>)}
 {!items.length&&<p>{query?'没有找到匹配的会话':archived?'暂无归档会话':'暂无会话'}</p>}{hasMore&&<button class="line" onClick={more}>加载更多会话</button>}</div></div>
}
export function ToolRow({row,focus}:{row:Row;focus:boolean}){
 const to=target(row),file=!!row.tool&&/file|notebook/.test(row.tool),label=file?short(to):to
 const where=file?to.slice(0,-label.length).replace(/\/$/,''):''
 return <details id={'entry-'+row.id} tabIndex={-1} class={'tool trace'+(row.error?' failed':'')} open={!focus&&!!row.error}>
   <summary title={to}><i class="bullet"/><span>{toolNames[row.tool||'']||row.tool}</span>{label&&<b>{label}</b>}{where&&<small>{where}</small>}<span class="spacer"/>{row.duration!=null&&<small class="duration">{row.duration<1000?`${row.duration} ms`:`${(row.duration/1000).toFixed(1)} s`}</small>}<ChevronRight/></summary>
   <div class="trace-output">{row.call&&<pre>{row.call}</pre>}{row.patch&&<Diff body={row.patch}/>}<pre>{row.text}</pre></div>
 </details>
}
export function Message({r,send,s,last,rewind}:{rewind:()=>void;r:Row;send:Send;s:PublicState;last:boolean}){
 const [copied,copy]=useState(false)
 useEffect(()=>{if(copied){const timer=setTimeout(()=>copy(false),1400);return()=>clearTimeout(timer)}},[copied])
 if(r.role==='tool')return <ToolRow row={r} focus={s.focusMode}/>
 const assistant=r.role==='assistant'
 if(assistant&&r.calls?.length&&!r.text&&!r.error)return null
 const stats=[r.modelName,r.effort&&r.effort!=='default'?effortLabels[r.effort]+'思考':'',r.usage?`输入 ${r.usage.input_tokens} · 输出 ${r.usage.output_tokens} · 推理 ${r.usage.reasoning_tokens??0} tokens · ${usageAmount(r.usage)}`:'',stamp(r.time)].filter(Boolean).join(' · ')
 const button=(name:string,icon:preact.ComponentChildren,fn:()=>void,active=false)=><button aria-label={name} title={name} class={'icon'+(active?' active':'')} onClick={fn}>{icon}</button>
 return <article id={'entry-'+r.id} tabIndex={-1} class={'message '+r.role+(last?' last':'')}>
  {r.role==='user'&&<h2 class="sr-only">{r.text.slice(0,180)}</h2>}<div class="message-body">
   {!!r.labels?.length&&<div class="chips">{r.labels.map(l=><span title={l}><FileText/><span>{short(l)}</span></span>)}</div>}
   {assistant?<Markdown body={r.text} send={send}/>:<div class="user-text">{r.text}</div>}
   {r.error&&<div class="warning">{r.error}</div>}
  </div>
  <div class="actions">
   {button('复制消息',copied?<Check/>:<Copy/>,()=>{send('copy',{id:r.id});copy(true)})}
   {button(r.bookmark?'移除书签':'添加书签',<Bookmark/>,()=>send('bookmark',{id:r.id}),r.bookmark)}
   {!assistant&&button('编辑并重新发送',<PencilLine/>,()=>send('edit',{id:r.id}))}
   {button('从此处分支',<GitBranch/>,()=>send('fork',{id:r.id}))}
   {assistant&&!r.calls?.length&&button('重试此回复',<RotateCcw/>,()=>send('retry',{id:r.id}))}
   {!assistant&&button('回退到这里',<RotateCcw/>,rewind)}
   {assistant&&<button class="message-info" title={stats} onClick={()=>send('usage')}>{r.modelName}{r.effort&&r.effort!=='default'?' · '+effortLabels[r.effort]:''}</button>}
  </div>
  {r.mode==='plan'&&assistant&&!r.partial&&!r.calls?.length&&s.plan?.id!==r.id&&<button class="link" onClick={()=>send('planDocument',{id:r.id})}>查看计划</button>}
 </article>
}
export function Activity({s}:{s:PublicState}){
 const current=s.activity?.split(' · ')??[],action=toolNames[current[0]]
 const text=s.phase==='stopping'?'正在停止':s.phase==='streaming'?'正在生成':action?[action,current.slice(1).join(' · ')].join(' '):s.activity||'正在处理'
 return <div class="working" role="status"><LoaderCircle class="spin"/><span>{text}</span></div>
}
