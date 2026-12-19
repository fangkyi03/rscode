import {configVersion,toolsPath} from './mcp-config.ts'
import {opendir,stat} from 'node:fs/promises'
import {randomUUID} from 'node:crypto'
import {readBytes,safePath,text} from './files.ts'
import {configuredTools,parseCommand,redact,showCommand,type Command} from './processes.ts'
import {check,isData,type Attachment,type ProjectInfo,type Definition,type Data,type Todo} from './types.ts'
import type {Environment} from './tools.ts'

const presets:Definition[]=[
  {name:'explore',description:'只读检索，梳理相关文件与调用关系'},
  {name:'review',description:'只读审查，按影响程度列出问题和证据'},
  {name:'plan',description:'只读分析，拟定可验证的实施方案'},
  {name:'implement',description:'独立完成开发任务，每次修改与命令均需确认',edits:true}
]
export const emptyProject=():ProjectInfo=>({skills:[],rules:[],commands:[],agents:[],hooks:[]})
export const hookEvents=['UserPromptSubmit','PreToolUse','PostToolUse','PostToolUseFailure','Stop'] as const
export type HookEvent=typeof hookEvents[number]
export type Hook=Command & {event:HookEvent;tool?:string}
export type Catalog={configured?:string[];info:ProjectInfo;hooks:Hook[]}
const simple=/^[\w-]{1,80}$/
const definitions=async(root:string,dir:string,folder:boolean)=>{
 const paths:string[]=[]
 try{
   const d=await opendir(await safePath(root,dir));let count=0
   for await(const e of d){
     if(++count>500||paths.length>=80)break
     if(folder?e.isDirectory()&&simple.test(e.name):e.isFile()&&/^[\w.-]{1,80}\.md$/.test(e.name))paths.push(`${dir}/${e.name}`+(folder?'/SKILL.md':''))
   }
 }catch{}
 return paths.sort()
}
export function frontmatter(raw:string){
 const block=raw.match(/^---\r?\n([\s\S]{0,6000}?)\r?\n---(?:\r?\n|$)/)
 const meta:Record<string,string>=Object.create(null)
 for(const line of block?.[1].split(/\r?\n/)??[]){const m=line.match(/^([\w-]+):\s*(.+)$/);if(m)meta[m[1]]=m[2].trim().replace(/^(['"])(.*)\1$/,'$2')}
 return {meta,body:raw.slice(block?.[0].length||0).trim()}
}
async function document(root:string,file:string,max=64000){return text(await readBytes(await safePath(root,file),max))}
// Discovery never evaluates command substitutions, executes hooks or follows links.
export async function discoverProject(root:string):Promise<Catalog>{
 const info=emptyProject(),hooks:Hook[]=[]
 if(!root)return {info,hooks}
 info.agents=[...presets]
 const rules=['AGENTS.md','CLAUDE.md','.kinoweft/MEMORY.md','.claude/CLAUDE.md']
 for(const base of ['.kinoweft','.agents','.claude']){
   const [skills,commands,agents,extra]=await Promise.all(['skills','commands','agents','rules'].map(kind=>definitions(root,base+'/'+kind,kind==='skills')))
   rules.push(...extra)
   for(const [kind,files] of [['skills',skills],['commands',commands],['agents',agents]] as const){
     const list=info[kind]
     for(const path of files){
       if(list.length>=80)break
       const name=kind==='skills'?path.split('/').at(-2)!:path.split('/').at(-1)!.slice(0,-3)
       if(!simple.test(name)||list.some(m=>m.name===name))continue
       try{
         const {meta,body}=frontmatter(await document(root,path));if(!body)continue
         const userOnly=meta['disable-model-invocation']==='true'
         const description=redact(meta.description?.slice(0,160)||({agents:'自定义只读助手',commands:'工作区命令',skills:'工作区技能'})[kind])
         list.push({name,path,description,userOnly,edits:kind==='agents'&&meta.mode==='agent'})
       }catch{}
     }
   }
 }
 for(const p of rules.slice(0,48))try{const f=await stat(await safePath(root,p));if(f.isFile()&&f.size>0&&f.size<=64000)info.rules.push(p)}catch{}
 let configured:string[]=[]
 let config=''
 try{config=await safePath(root,toolsPath)}catch(e){
   if(e instanceof Error&&e.message==='文件不存在')info.configVersion='missing'
   if(!(e instanceof Error&&e.message==='文件不存在'))info.configError='无法安全读取 .kinoweft/tools.json，请检查文件类型和权限。'
 }
 if(config)try{
   const body=text(await readBytes(config,256*1024)),cfg=JSON.parse(body)
   check(isData(cfg),'工具配置应为 JSON 对象')
   if(cfg.hooks!==undefined){
     check(Array.isArray(cfg.hooks)&&cfg.hooks.length<=32,'hooks 应为最多 32 项的数组')
     for(const raw of cfg.hooks){
       check(isData(raw)&&hookEvents.some(e=>e===raw.event),'Hook 事件无效')
       check(raw.tool===undefined||typeof raw.tool==='string'&&simple.test(raw.tool),'Hook 工具名无效')
       const hook={...parseCommand(raw),event:raw.event as HookEvent,tool:raw.tool as string|undefined};hooks.push(hook)
       info.hooks.push(`${hook.event}${hook.tool?' · '+hook.tool:''} · ${redact(hook.program)}`)
     }
   }
   configured=configuredTools(cfg);info.configVersion=configVersion(body)
 }catch{info.configError='工具或 Hook 配置无效，请检查 .kinoweft/tools.json';info.hooks=[];hooks.length=0}
 return {info,hooks,configured}
}
export async function definitionAttachment(root:string,def:Definition,kind:'skill'|'agent'|'command',args=''):Promise<Attachment>{
 const input=def.path?frontmatter(await document(root,def.path)).body:def.description
 const rendered=input.replaceAll('$ARGUMENTS',()=>args)
 const body=redact(rendered+(args&&!input.includes('$ARGUMENTS')?'\n\n'+args:''))
 return {id:randomUUID(),kind,label:`${kind} · ${def.name}`,path:def.path,body}
}
export async function projectRule(root:string,path:string,info:ProjectInfo):Promise<Attachment>{
 check(info.rules.includes(path),'规则文件未注册，请刷新工作区')
 return {id:randomUUID(),kind:'rule',label:path,path,body:redact(await document(root,path))}
}
export function taskPlan(data:Data):Todo[]{
 check(Array.isArray(data.items)&&data.items.length<=40,'任务列表最多 40 项')
 return data.items.map(value=>{
   check(isData(value)&&typeof value.content==='string'&&value.content.trim()&&value.content.length<=300,'任务说明无效')
   check(value.status==='pending'||value.status==='in_progress'||value.status==='completed','任务状态无效')
   return {content:value.content.trim(),status:value.status}
 })
}
export async function runHooks(env:Environment|undefined,event:HookEvent,tool?:string){
 const liveMode=env?.currentMode?.()??env?.mode
 if(!env||!liveMode||!['agent','edits','bypass'].includes(liveMode))return
 for(const hook of env.hooks??[]){
   if(hook.event!==event||hook.tool&&hook.tool!==tool)continue
   env.guard();env.signal.throwIfAborted()
   // Hooks use the same native command boundary and approval as every other external tool.
   const args=hook.args.map(arg=>arg.replaceAll('$EVENT',event).replaceAll('$TOOL',tool??''))
   check(await env.permission?.('hook',{program:hook.program,args})!=='deny','权限规则已拒绝此 Hook')
   const title=`Hook · ${event}${tool?' · '+tool:''}`
   let exit:number|null|undefined
   await env.jobs.invoke({name:'run_command',root:env.root,mode:liveMode==='bypass'?'edits':liveMode,session:env.session,signal:env.signal,args:{program:hook.program,args},notify:env.notify,exit:code=>{exit=code},confirm:async proposal=>{
     const cmd=showCommand(parseCommand(proposal))
     const d=await env.approve({id:randomUUID(),kind:'command',title,detail:`${cmd}\n工作目录 ${env.root}\n项目声明的 Hook 将以当前用户权限运行，可访问网络和工作区外的文件。拒绝或非零退出会中止当前步骤。`})
     check(d.approved,d.note||'已拒绝执行 Hook');check(await env.permission?.('hook',{program:hook.program,args})!=='deny','权限规则已拒绝此 Hook');env.guard();return {title:`${title} · ${cmd}`}
   }})
   check(exit===0,`${title} 未通过，请在任务列表查看输出`)
 }
}
