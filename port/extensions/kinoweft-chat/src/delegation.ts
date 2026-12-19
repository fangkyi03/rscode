import {randomUUID} from 'node:crypto'
import {newSession,row} from './history.ts'
import {definitionAttachment} from './project.ts'
import {check,err,modelKey,required,effortFor,type Data,type Definition,type Job,type Mode,type Model,type Session} from './types.ts'
import type {Conversation} from './session.ts'
import type {Environment} from './tools.ts'

type Task={job:Job;child:Conversation;parent:Conversation;detach?:()=>void}
export class Delegation {
 private tasks=new Map<string,Task>()
 private owner=new Map<string,Task>()
 list(parent:string){return [...this.tasks.values()].filter(t=>t.parent.session.id===parent).map(t=>({...t.job})).reverse()}
 transcript(parent:string,id:string){
   const task=this.tasks.get(id)
   check(task&&task.parent.session.id===parent,'当前会话中没有该子任务')
   return {sessionId:task.child.session.id,rows:task.child.session.entries.map(row)}
 }
 isChild(id:string){return this.owner.has(id)}
 hasRunning(id:string){return this.list(id).some(j=>j.state==='running')}
 stop(id:string,parent:string){const t=this.tasks.get(id);if(!t||t.parent.session.id!==parent)return false;if(t.job.state==='running'){t.job.state='stopped';t.child.stop();t.parent.notify()}return true}
 detach(id:string,parent:string){const t=this.tasks.get(id);if(!t||t.parent.session.id!==parent||!t.job.canDetach)return false;t.detach?.();return true}
 remove(s:string){for(const [id,t] of this.tasks)if(t.parent.session.id===s||t.child.session.id===s){this.stop(id,t.parent.session.id);this.tasks.delete(id);this.owner.delete(t.child.session.id)}}
 clear(){for(const t of this.tasks.values())t.child.stop();this.tasks.clear();this.owner.clear()}
 update(child:Conversation){
   const t=this.owner.get(child.session.id);if(!t||t.job.state!=='running')return
   t.job.pending=!!child.pending;t.job.output=(child.pending?'等待审批 · '+child.pending.title:child.stream||child.activity||child.error||'正在处理').slice(-8000);t.parent.notify()
 }
 async start(parent:Conversation,env:Environment,args:Data,models:Model[],agents:Definition[],create:(s:Session)=>Conversation,toolUseId?:string){
   env.signal.throwIfAborted();env.guard()
   check(!this.isChild(parent.session.id),'子任务不能再创建子任务')
   check(this.list(parent.session.id).filter(j=>j.state==='running').length<4,'每个会话最多同时运行 4 个子任务')
   const agent=agents.find(v=>!v.userOnly&&v.name===args.agent);check(agent,'未找到指定助手')
   const liveMode=env.currentMode?.()??env.mode
   const mode:Mode=liveMode==='bypass'?(agent.edits?'bypass':'plan'):agent.edits?'agent':'plan';check(mode==='plan'||liveMode!=='plan','计划模式不能委派写入操作')
   const prompt=required(args.prompt,24000),model=args.model?models.find(m=>m.id===args.model):models.find(m=>modelKey(m)===env.modelKey)
   check(model?.tools,'请为子任务指定一个已启用、支持工具的模型')
   const role=await definitionAttachment(env.root,agent,'agent')
   const policy=await env.permission?.('delegate',args)
   check(policy!=='deny','权限规则已拒绝此子任务')
   if(policy!=='allow'&&!(liveMode==='bypass'&&policy!=='ask')){
     const approved=await env.approve({id:randomUUID(),kind:'external',title:'启动子任务 · '+agent.name,detail:`${model.name} · ${agent.edits?(liveMode==='bypass'?'跳过确认':'逐次确认修改与命令'):'只读'} · ${args.background===true?'后台':'前台'}\n用量单独记录，与本次提问共用积分上限。子任务使用独立会话和审批权限。\n\n${prompt}\n\n${role.body}`})
     check(approved.approved,approved.note||'用户拒绝启动子任务')
   }
   env.signal.throwIfAborted();env.guard()
   const s=newSession(modelKey(model),mode);s.disabledTools=parent.session.disabledTools?.slice();s.blockCommands=parent.session.blockCommands;s.parent=parent.session.id;s.title=agent.name+' · '+prompt.slice(0,56);s.effort=effortFor(model,parent.session.effort)
   const child=create(s),job:Job={id:randomUUID(),toolUseId,target:s.id,title:s.title,started:Date.now(),state:'running',output:'',canDetach:args.background!==true}
   const task:Task={parent,child,job};this.tasks.set(job.id,task);this.owner.set(s.id,task)
   const cancel=()=>{this.stop(job.id,parent.session.id)}
   const background=`子任务已转入后台。ID ${job.id}，可以使用 task_output 查询结果。`
   let detach!:(text:string)=>void
   const detached=new Promise<string>(resolve=>{detach=resolve})
   task.detach=()=>{job.canDetach=false;env.signal.removeEventListener('abort',cancel);detach(background);parent.notify()}
   if(args.background===true)task.detach();else env.signal.addEventListener('abort',cancel,{once:true})
   const complete=(async()=>{
     try{
       await child.submit({text:prompt,mode,model:s.model,effort:s.effort,attachments:[role]},env.transport)
       check(!child.error,child.error||'子任务未完成')
       if(job.state==='running')job.state='done'
       const text=s.entries.findLast(e=>e.message.role==='assistant'&&!e.partial)?.message.content||'没有文本结果'
       job.totalBytes=Buffer.byteLength(text);job.truncated=text.length>24000;job.output=text.slice(0,24000)
     }catch(e){if(job.state==='running')job.state='failed';job.output=err(e)}
     finally{job.pending=false;job.canDetach=false;task.detach=undefined;env.signal.removeEventListener('abort',cancel);parent.notify(true)}
     return `子任务 ${job.id} · ${job.state}\n${job.output}`
   })()
   return Promise.race([detached,complete])
 }
}
