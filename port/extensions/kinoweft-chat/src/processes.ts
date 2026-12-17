import {spawn} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {createInterface} from 'node:readline'
import {isAbsolute,join} from 'node:path'
import {accessSync,constants,lstatSync} from 'node:fs'
import {check,required,isData,err,type Mode,type Job,type Data} from './types.ts'
export type Command={program:string;args:string[]}
export function parseCommand(o:Data):Command {
  const program=required(o.program??o.command,1024);const args=o.args??[]
  check(!/[\0\r\n]/.test(program)&&Array.isArray(args)&&args.length<=128&&args.every(x=>typeof x==='string'&&!x.includes('\0')&&x.length<65536),'命令参数无效')
  return {program,args:[...args]}
}
export function showCommand(c:Command){return [c.program,...c.args].map(v=>/^[a-zA-Z0-9_.@/+=:-]+$/.test(v)?v:JSON.stringify(v)).join(' ')}
export function redact(text:string){return text.replace(/\u001b\[[\d;?]*[a-zA-Z]/g,'').replace(/\b(sk-[\w-]{12,}|gh[pousr]_[\w-]{20,}|AIza[\w-]{25,})/g,'[已隐藏]').replace(/((?:authorization|password|passwd|secret|token|api[_-]?key)\s*[:=]\s*(?:bearer\s+)?)[^\s,;]+/gi,'$1[已隐藏]')}
export function configuredTools(data:Data){
  const configured:string[]=[]
  for(const kind of ['mcp','plugin'] as const){
    const map=data[kind]===undefined&&kind==='mcp'?data.mcpServers:data[kind]
    if(map===undefined)continue
    check(isData(map),'外部工具配置应为对象')
    for(const [name,value] of Object.entries(map)){
      check(isData(value)&&/^[\w.-]{1,80}$/.test(name),'工具配置名称或格式无效')
      parseCommand(value)
      configured.push(kind+':'+name)
    }
  }
  return configured
}
export const cliFile=process.platform==='win32'?'kinoweft-cli.exe':'kinoweft-cli'
export const bundledCli=(dir:string)=>join(dir,'bin',`${process.platform}-${process.arch}`,cliFile)
type Invocation={toolUseId?:string;exit?:(code:number|null)=>void;root:string;session:string;mode:Mode;signal:AbortSignal;name:string;args:Data;notify:()=>void;confirm:(proposal:Data)=>Promise<{partial?:string; title?:string}>;restore?:boolean}
export function cliEnv(){const env:NodeJS.ProcessEnv={};for(const key of ['PATH','HOME','USER','SHELL','TMPDIR','TEMP','TMP','LANG','LC_ALL','SystemRoot','WINDIR','USERPROFILE','PATHEXT','APPDATA','LOCALAPPDATA'])if(process.env[key])env[key]=process.env[key];return env}
// The executable is resolved exclusively from the installed extension. A workspace must never be able to replace it via PATH or settings.
export class Jobs {
  cli:string
  private tasks=new Map<string,{job:Job;session:string;cancel:()=>void;detach:()=>void}>()
  private active=new Map<string,{session:string;cancel:()=>void}>()
  constructor(cli=''){this.cli=cli}
  setCli(cli:string){this.cli=cli}
  available(){try{if(!isAbsolute(this.cli)||!lstatSync(this.cli).isFile())return false;accessSync(this.cli,constants.X_OK);return true}catch{return false}}
  list(session:string){return [...this.tasks.values()].filter(t=>t.session===session).map(t=>({...t.job,truncated:t.job.truncated||t.job.output.length>16000,output:t.job.output.slice(-16000)})).reverse()}
  detach(id:string,session:string){const t=this.tasks.get(id);if(!t?.job.canDetach||t.session!==session)return false;t.detach();return true}
  stop(id?:string,session?:string){for(const [key,op] of this.active)if((!session||op.session===session)&&(!id||key===id))op.cancel()}
  invoke(input:Invocation):Promise<string>{
    const {root,mode,signal,session,name,args,notify,confirm}=input
    signal.throwIfAborted();check(this.available(),'缺少此平台的 KinoWeft CLI，请重新安装对应平台的扩展')
    check(root&&isAbsolute(root)&&mode!=='ask','当前工作区或模式不允许运行命令行工具')
    check(this.active.size<8,'同时运行的本地工具已达上限')
    const id=randomUUID(),background=name==='run_command'&&args.background===true
    const request=JSON.stringify({v:1,id,type:input.restore?'restore':'invoke',name,arguments:args})+'\n'
    check(Buffer.byteLength(request)<12000000,'本地工具参数过长')
    const child=spawn(this.cli,['serve','--stdio','--workspace',root,'--mode',mode],{cwd:root,env:cliEnv(),shell:false,windowsHide:true,stdio:['pipe','pipe','ignore']})
    const lines=createInterface({input:child.stdout,crlfDelay:Infinity})
    return new Promise((resolve,reject)=>{
      let closed=false,stopping=false,requested=false,authorized=false,title='',job:Job|undefined,force:NodeJS.Timeout|undefined
      const stop=()=>{if(stopping||closed)return;stopping=true;if(job){job.state='stopped';notify()};child.stdin.end(JSON.stringify({v:1,type:'cancel',id})+'\n');force=setTimeout(()=>child.kill('SIGKILL'),2500)}
      const done=(error?:string,result?:string)=>{
        if(closed)return;closed=true;this.active.delete(id);signal.removeEventListener('abort',stop);lines.close();if(!child.stdin.writableEnded)child.stdin.end()
        if(job){job.canDetach=false;if(job.state==='running')job.state=error?'failed':'done';if(error)job.output+='\n'+redact(error);notify()}
        if(error)reject(new Error(error));else resolve(result||'已完成')
      }
      const fail=(reason:unknown)=>{stop();done(err(reason))}
      this.active.set(id,{session,cancel:stop});signal.addEventListener('abort',stop,{once:true});child.once('error',()=>done('无法启动 KinoWeft CLI，请检查安装和权限'))
      child.stdin.on('error',()=>{if(!stopping)fail(new Error('本地 CLI 输入已断开'))})
      child.once('close',()=>{clearTimeout(force);if(!closed)done(stopping?'本地操作已停止':'本地 CLI 提前退出，未收到执行结果')})
      const line=async(text:string)=>{
        if(closed)return
        check(text.length<=12_000_000,'本地工具响应过大')
        const m=JSON.parse(text);check(isData(m)&&m.v===1&&m.id===id,'本地 CLI 响应与请求不匹配')
        if(m.type==='error'){done(stopping?'本地操作已停止':required(m.message,16000));return}
        if(stopping)return
        if(m.type==='approval'){
          check(!requested&&isData(m.proposal),'重复或无效的审批');requested=true
          const ticket=required(m.ticket,128)
          const r=await confirm(m.proposal);if(stopping||closed)return
          signal.throwIfAborted();authorized=true;title=r.title??name
          child.stdin.write(JSON.stringify({v:1,type:'decision',ticket,id,approved:true,partial:r.partial})+'\n');return
        }
        check(authorized,'本地工具在审批之前返回数据')
        if(m.type==='started'){
          check(!job&&['run_command','plugin'].includes(name),'命令状态不正确')
          job={id,toolUseId:input.toolUseId,title:redact(title),state:'running',started:Date.now(),output:''}
          if(this.tasks.size>=32)for(const [key,t] of this.tasks)if(t.job.state!=='running'){this.tasks.delete(key);break}
          job.canDetach=name==='run_command'&&!input.exit&&!background
          const detach=()=>{
            if(!job||job.state!=='running')return
            job.canDetach=false;signal.removeEventListener('abort',stop)
            if(!background)child.stdin.write(JSON.stringify({v:1,type:'background',id})+'\n')
            resolve(`后台任务已启动，可使用 task_output 查看。任务 ID ${id}`);notify()
          }
          this.tasks.set(id,{job,session,cancel:stop,detach});notify()
          if(background)detach()
        }else if(m.type==='output'){
          check(job&&typeof m.tail==='string','命令输出无效');job.totalBytes=typeof m.totalBytes==='number'?m.totalBytes:Buffer.byteLength(m.tail);job.truncated=m.truncated===true||m.tail.length>16000;job.output=redact(m.tail.slice(-16000));notify()
        }else{
          check(m.type==='result'&&isData(m.data)&&typeof m.data.result==='string','未知的本地 CLI 消息')
          const result=redact(m.data.result)
          if(job){input.exit?.(typeof m.data.exit==='number'?m.data.exit:null);job.state=m.data.success?'done':'failed';job.totalBytes=typeof m.data.totalBytes==='number'?m.data.totalBytes:Buffer.byteLength(result);job.truncated=m.data.truncated===true||result.length>24000;job.output=result.slice(-24000);done(undefined,`任务 ${id} · ${job.state} · 退出码 ${m.data.exit??'—'}\n${job.output}`)}else done(undefined,result)
        }
      }
      lines.on('line',value=>{void line(value).catch(fail)});child.stdin.write(request)
    })
  }
}
