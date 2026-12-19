import {taskPlan,type Hook} from './project.ts'
import {randomUUID} from 'node:crypto'
import {check,required,type Data,type Call,type Mode,type Edit,type Tool,type Job,type Todo} from './types.ts'
import {reviewEdit, diffText,type Approve} from './files.ts'
import {Jobs,parseCommand,showCommand} from './processes.ts'
import type {History} from './history.ts'
export type Environment={obscura?:(action:string,input:Data,signal:AbortSignal)=>Promise<string>;permission?:(name:string,args:Data)=>Promise<'allow'|'ask'|'deny'|undefined>;saveTarget?:(file:string,signal:AbortSignal)=>Promise<void>;blockCommands?:boolean;acceptEdits?:()=>boolean;currentMode?:()=>Mode;allowBypass?:()=>boolean;transport?:import('./protocol.ts').Transport;modelKey?:string;hooks?:Hook[];agents?:string[];delegate?:(a:Data,toolUseId:string)=>Promise<string>;children?:()=>Job[];stopTask?:(id:string)=>boolean;tasks?:(items:Todo[])=>void;currentTasks?:()=>Todo[];root:string;history:History;jobs:Jobs;session:string;turn:string;mode:Mode;signal:AbortSignal;approve:Approve;guard:(file?:string)=>void;notify:()=>void;readApproved:()=>boolean;editor:(kind:string,path?:string)=>string;skills:string[];configured:string[]}
const schemas:Record<string,[string,string[]]>={
  read_file:['Read text from a workspace file. Optional 1-based start and end lines.',['path','start?','end?']],
  list_files:['List workspace files and folders. Use . for the workspace root.',['path']],
  search:['Search files for literal text or a Rust regex. Optional relative glob pattern. Returns paths and line numbers.',['path','query','pattern?','regex?','ignore_case?']],
  glob:['List files by path glob. Supports *, ? and **.',['path','pattern']],
  read_notebook:['Read Jupyter cell sources by 1-based cell index without outputs.',['path','start?','end?']],
  edit_notebook:['Insert before index, replace or delete a 1-based Jupyter cell. Supply source for insert/replace. cell_type is code, markdown or raw.',['path','action','index','source?','cell_id?','cell_type?']],
  diagnostics:['Get errors and warnings from the IDE for a file or all open documents.',['path?']],
  open_tabs:['List workspace editor tabs with unsaved changes and visible line ranges.',[]],
  terminal_output:['Read the tail of recently completed integrated-terminal commands.',[]],
  update_tasks:['Replace the visible task checklist with an ordered list of content and status (pending, in_progress, completed).',['items']],
  delegate:['Assign a self-contained prompt to a named subagent with fresh context and its own approvals. Optional model ID. Use background to return immediately.',['agent','prompt','model?','background?']],
  task_stop:['Stop a running command or delegated task in this session.',['id']],
  ask_user:['Ask the user a concise clarifying question when you cannot proceed safely. Provide up to 8 choices and use multi_select for multiple answers.',['question','choices?','multi_select?']],
  skill:['Read an available workspace skill by name.',['name']],
  edit_file:['Replace one unique occurrence or use replace_all for all occurrences of old_text with new_text. Read the file before editing.',['path','old_text','new_text','replace_all?']],
  write_file:['Create or replace a UTF-8 file with complete content. Prefer edit_file for existing files.',['path','content']],
  delete_file:['Delete a file with explicit approval.',['path']],
  run_command:['Run one executable with an argv array at the workspace root. No shell expansion. Use background for a long-running process.',['program','args','background?']],
  task_output:['Inspect an existing background task in this session.',['id']],
  browser:['Built-in headless browser (Obscura) to fetch live web pages, news, docs, or inspect UI. action is a tool name such as browser_navigate, browser_markdown, browser_snapshot, browser_links, browser_search, browser_click, browser_fill, browser_type, browser_press_key, browser_evaluate, browser_screenshot, or tools/list. Pass arguments in input.',['action','input']],
  mcp:['Call a configured stdio MCP tool. Set tool to tools/list and input to {} to discover tools.',['server','tool','input']],
  plugin:['Invoke a configured local plugin with a JSON input object.',['server','input']]
}
const reads=new Set(['read_file','list_files','search','glob','read_notebook','open_tabs','terminal_output','diagnostics','skill','ask_user','update_tasks','delegate','task_output','task_stop','browser'])
export function tools(mode:Mode,skills:string[],configured:string[],env?:Environment):Tool[]{
  if(mode==='ask')return []
  return Object.entries(schemas).filter(([name])=>(!env?.blockCommands||!['mcp','plugin','run_command','delegate'].includes(name))&&(mode!=='plan'||reads.has(name))&&(name!=='browser'||!!env?.obscura)&&(name!=='delegate'||!!env?.agents?.length&&!!env.delegate)&&(name!=='update_tasks'||!!env?.tasks)&&(name!=='skill'||skills.length)&&(!['mcp','plugin'].includes(name)||configured.some(s=>s.startsWith(name+':')))).map(([name,[description,keys]])=>{
    const properties:Data={};for(const k of keys){const key=k.replace('?','');properties[key]=key==='items'?{type:'array',items:{type:'object',properties:{content:{type:'string'},status:{type:'string',enum:['pending','in_progress','completed']}},required:['content','status'],additionalProperties:false}}:['args','choices'].includes(key)?{type:'array',items:{type:'string'}}:key==='input'?{type:'object'}:['background','regex','ignore_case','replace_all','multi_select'].includes(key)?{type:'boolean'}:['start','end','index'].includes(key)?{type:'integer',minimum:1}:{type:'string'}}
    return {name,description,parameters:{type:'object',properties,required:keys.filter(k=>!k.endsWith('?')),additionalProperties:false}}
  })
}
export async function invoke(c:Call,env:Environment):Promise<{result:string;diff?:string}>{
  const {guard,root,signal,approve,mode}=env;guard();signal.throwIfAborted()
  const liveMode=()=>env.currentMode?.()??mode
  check(tools(liveMode(),env.skills,env.configured,env).some(t=>t.name===c.name),'此模式下不允许使用该工具')
  const a=c.arguments,name=c.name,id=randomUUID()
  const policy=await env.permission?.(name,a)
  signal.throwIfAborted();guard()
  check(policy!=='deny','权限规则已拒绝此工具调用')
  const validate=async()=>{
    if(env.permission)check(await env.permission(name,a)===policy,'审批期间权限规则已变化，请重新请求')
    signal.throwIfAborted();guard()
  }
  const arg=(key:string)=>required(a[key],4096)
  if(name==='browser'){
    const action=arg('action'),input=a.input&&typeof a.input==='object'&&!Array.isArray(a.input)?a.input as Data:{}
    if(liveMode()!=='bypass'&&policy!=='allow'&&action!=='tools/list'&&!env.readApproved()){
      const d=await approve({id,kind:'read',title:`访问浏览器 · ${action}`,detail:JSON.stringify(input,null,2)+'\n\n结果将发送给当前模型。',canRemember:policy!=='ask'})
      check(d.approved,d.note||'用户拒绝浏览器操作')
    }
    const result=await env.obscura!(action,input,signal)
    return {result}
  }
  if(name==='update_tasks'){
    const items=taskPlan(a);env.tasks!(items);return {result:`已更新 ${items.length} 项任务`}
  }
  if(name==='delegate')return {result:await env.delegate!(a,c.id)}
  if(name==='task_stop'){
    const taskId=arg('id');check([...env.jobs.list(env.session),...env.children?.()??[]].some(j=>j.id===taskId&&j.state==='running'),'当前任务未运行')
    if(liveMode()!=='bypass'||env.blockCommands){
      const d=await approve({id,kind:'command',title:'停止任务',detail:taskId});check(d.approved,'已取消停止任务')
    }
    if(!env.stopTask?.(taskId))env.jobs.stop(taskId,env.session);return {result:'已请求停止任务'}
  }
  if(name==='ask_user'){
    const choices=Array.isArray(a.choices)?[...new Set(a.choices.filter((x):x is string=>typeof x==='string'&&!!x.trim()&&x.length<=256).map(x=>x.trim()))].slice(0,8):[]
    const multiSelect=a.multi_select===true&&choices.length>0
    const d=await approve({id,kind:'question',title:arg('question'),detail:'回复将发送给当前模型。',choices,multiSelect})
    check(d.approved&&d.note&&d.note.trim(),'用户跳过了问题');return {result:d.note.trim()}
  }
  if(['terminal_output','open_tabs','diagnostics'].includes(name)){
    const preview=env.editor(name,typeof a.path==='string'?a.path:undefined)
    if(liveMode()!=='bypass'){
      const d=await approve({id,kind:'read',title:({open_tabs:'读取打开的标签页',diagnostics:'读取诊断信息',terminal_output:'读取终端输出'} as Record<string,string>)[name],detail:preview+'\n\n结果将发送给当前模型。'})
      check(d.approved,d.note||'用户拒绝读取')
    }
    await validate();return {result:preview}
  }
  if(name==='task_output'){const task=[...env.jobs.list(env.session),...env.children?.()??[]].find(v=>v.id===a.id);check(task,'找不到该任务');return {result:`${task.state}\n${task.output}`}}
  if(name==='skill')check(env.skills.includes(arg('name')),'未找到当前工作区技能')
  if(['mcp','plugin'].includes(name))check(env.configured.includes(name+':'+arg('server')),'未配置此外部工具')
  const edit=['write_file','edit_file','edit_notebook','delete_file'].includes(name)
  if(edit){
    const file=arg('path')
    // Capture the user's buffer before the CLI snapshots the original for review.
    if(name!=='delete_file')await env.saveTarget?.(file,signal)
    signal.throwIfAborted();guard(file)
  }
  let staged:Edit|undefined,partial=false
  const bridgeMode=liveMode()==='bypass'?'edits':liveMode()
  const result=await env.jobs.invoke({root,mode:bridgeMode,signal,session:env.session,toolUseId:c.id,name,args:a,notify:env.notify,confirm:async proposal=>{
    guard();signal.throwIfAborted()
    if(reads.has(name)){
      check(proposal.kind==='read','工具请求不匹配')
      if(liveMode()!=='bypass'&&(policy==='ask'||(policy!=='allow'&&!env.readApproved()))){
        const d=await approve({id,kind:'read',title:({read_file:'读取文件',list_files:'列出目录',search:'搜索工作区',glob:'匹配文件',read_notebook:'读取 Notebook 单元格',skill:'加载工作区技能'} as Record<string,string>)[name],detail:JSON.stringify(a,null,2)+'\n\n结果将发送给当前模型。',canRemember:policy!=='ask'})
        check(d.approved,d.note||'用户拒绝读取')
      }
      // A declined read must never save a dirty document.
      if(name==='read_file'||name==='read_notebook')await env.saveTarget?.(arg('path'),signal)
      await validate();return {}
    }
    if(edit){
      const file=arg('path'),{before,after}=proposal
      check(proposal.kind==='edit'&&file===proposal.path&&(before===null||typeof before==='string')&&(after===null||typeof after==='string'),'文件更改提案不完整')
      const e:Edit={id,session:env.session,turn:env.turn,path:file,before,after,mode:typeof proposal.mode==='number'?proposal.mode:undefined,state:'pending',time:Date.now()}
      const approved=await reviewEdit(e,approve,()=>{signal.throwIfAborted();guard(file)},liveMode()==='bypass'||policy==='allow'||policy!=='ask'&&(env.acceptEdits?.()??liveMode()==='edits'))
      await validate();guard(file)
      env.history.stage(approved);staged=approved;partial=after!==approved.after
      return partial?{partial:approved.after!}:{}
    }
    check(proposal.kind==='command'&&['run_command','plugin','mcp'].includes(name),'此工具不允许运行命令')
    const command=parseCommand(proposal),external=name!=='run_command',title=showCommand(command)
    if(!external&&policy==='allow'){
      const requested=parseCommand(a)
      check(command.program===requested.program&&JSON.stringify(command.args)===JSON.stringify(requested.args),'命令提案与授权范围不匹配')
      await validate();return {title}
    }
    if(liveMode()==='bypass'&&!env.blockCommands){
      await validate();return {title}
    }
    const d=await approve({id,kind:external?'external':'command',canBypass:!env.blockCommands&&env.allowBypass?.()!==false,title:external?`${name} · ${arg('server')}`:proposal.background?'运行后台命令':'运行终端命令',detail:`${title}\n${name==='mcp'?JSON.stringify({tool:a.tool,input:a.input},null,2)+'\n':''}\n工作目录 ${root}\n此进程以当前用户权限运行，可访问网络和工作区外文件。输出会发送给模型。命令操作无法自动撤销。`})
    check(d.approved,d.note||'用户拒绝执行');await validate();return {title}
  }})
  if(staged){env.history.mark(staged.session,id,'applied');return {result:result+(partial?'，只应用了部分修改，请重新读取文件。':'，可在会话中撤销。'),diff:diffText(staged)}}
  return {result}
}
