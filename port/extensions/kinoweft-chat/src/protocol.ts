import { randomUUID } from 'node:crypto'
import { Gateway,userMessage } from './auth.ts'
import { check,isData,MAX_BYTES,type Call,type Model,type Tool,type Message,type Usage,type Effort } from './types.ts'
export type Request={maxPoints?:number;model:Model;messages:Message[];tools:Tool[];limit:number;effort:Effort}
export type ResponseTurn={text:string;calls:Call[];usage?:Usage;truncated:boolean}
export interface Transport { chat(request:Request,signal:AbortSignal,delta:(s:string)=>void):Promise<ResponseTurn> }
export async function* sse(response:Response,signal:AbortSignal){
  check(response.body&&response.headers.get('content-type')?.toLowerCase().includes('text/event-stream'),'服务未返回 SSE 流')
  const stream=response.body.getReader(),decoder=new TextDecoder('utf-8',{fatal:true});let rest='',total=0
  const stop=()=>void stream.cancel().catch(()=>{});signal.addEventListener('abort',stop,{once:true})
  try{
    for(;;){
      signal.throwIfAborted();const {value,done}=await stream.read();signal.throwIfAborted()
      total+=value?.byteLength??0;check(total<=32*1024*1024,'模型回复过长')
      rest+=decoder.decode(value,{stream:!done});const blocks=rest.split(/\r?\n\r?\n/);rest=done?'':blocks.pop()!
      check(rest.length<=2_000_000,'流式数据块过长')
      for(const block of blocks){
        const payload=block.split(/\r?\n/).filter(s=>s.startsWith('data:')).map(s=>s.slice(5).trimStart()).join('\n')
        if(!payload)continue
        if(payload.trim()==='[DONE]')return
        const event=JSON.parse(payload);check(isData(event),'模型回复无效');yield event
      }
      if(done)break
    }
  }finally{signal.removeEventListener('abort',stop);stop()}
}
export function cloudBody(r:Request,id:string){return {version:1,request_id:id,max_points:r.maxPoints,model:r.model.id,messages:r.messages,tools:r.tools.length?r.tools:undefined,max_output_tokens:r.limit,effort:r.effort==='default'?undefined:r.effort}}
function amount(v:unknown){return typeof v==='number'&&Number.isFinite(v)&&v>=0?v:0}
export async function decode(response:Response,r:Request,id:string,signal:AbortSignal,delta:(s:string)=>void):Promise<ResponseTurn>{
  const calls:Call[]=[]
  let text='',started=false,finish='',usage:Usage|undefined
  const add=(v:unknown)=>{if(typeof v==='string'&&v){text+=v;delta(v)}}
  const append=(c:Call)=>{
    check(calls.length<16&&typeof c.id==='string'&&c.id.length>0&&c.id.length<=512&&!calls.some(x=>x.id===c.id)&&r.tools.some(t=>t.name===c.name)&&isData(c.arguments)&&(!c.signature||typeof c.signature==='string'&&c.signature.length<=1000000),'模型请求了无效或未授权的工具')
    calls.push({name:c.name,id:c.id,arguments:c.arguments,...(c.signature?{signature:c.signature}:{})})
  }
  for await(const e of sse(response,signal)){
    if(e.type==='error'||e.error)throw new Error(userMessage(e.code)??'模型响应失败，请重试')
      if(e.type==='start'){check(!started&&e.request_id===id&&e.model===r.model.id,'回复与请求不匹配');started=true;continue}
      check(started,'缺少模型确认事件')
      if(e.type==='delta')add(e.text)
      if(e.type==='tool_call')append(e as Call)
      if(e.type==='usage')usage={input_tokens:amount(e.input_tokens),output_tokens:amount(e.output_tokens),reasoning_tokens:amount(e.reasoning_tokens),points:amount(e.points),wallet:String(e.wallet??'')}
      if(e.type==='done'){finish=String(e.reason);break}
  }
  signal.throwIfAborted()
  if(finish==='length')return {text,calls:[],usage,truncated:true}
  check(started&&(finish==='stop'&&text.length>0&&!calls.length||finish==='tools'&&calls.length>0),'回复提前中断，请重试')
  return {text,calls,usage,truncated:false}
}
export class Network implements Transport {
  gateway:Gateway
  private pending=new Map<boolean,Promise<void>>()
  constructor(gateway:Gateway){this.gateway=gateway}
  async chat(r:Request,signal:AbortSignal,delta:(s:string)=>void){
    signal.throwIfAborted()
    // D1 enforces one reservation per wallet. Concurrent tabs and child sessions share the same queue.
    const key=r.model.free,prev=this.pending.get(key)??Promise.resolve()
    let release!:()=>void
    const next=new Promise<void>(resolve=>{release=resolve});this.pending.set(key,next)
    try{await prev;signal.throwIfAborted();return await this.stream(r,signal,delta)}
    finally{release();if(this.pending.get(key)===next)this.pending.delete(key)}
  }
  private async stream(r:Request,signal:AbortSignal,delta:(s:string)=>void){
    signal.throwIfAborted();const id=randomUUID(),body=cloudBody(r,id)
    const raw=JSON.stringify(body);check(Buffer.byteLength(raw)<=MAX_BYTES,'本次请求超过 12 MB，请移除附件或压缩会话')
    const cancel=()=>{void this.gateway.request('/api/v1/chat/cancel',{request_id:id}).catch(()=>{})}
    signal.addEventListener('abort',cancel,{once:true})
    try{
      const response=await this.gateway.request('/api/v1/chat',body,signal)
      return await decode(response,r,id,signal,delta)
    }finally{signal.removeEventListener('abort',cancel)}
  }
}


// A parent and all of its delegated turns (even detached ones) share this queue.
// Only send the next request after the exact previous charge is known.
export function withBudget(transport:Transport,points?:number):Transport{
  if(points===undefined||points===0)return transport
  let remaining=Math.round(points*1e6)
  check(Number.isSafeInteger(remaining)&&remaining>0&&remaining<=1e12&&remaining/1e6===points,'积分预算最多支持六位小数')
  let pending=Promise.resolve()
  return {async chat(request,signal,delta){
    const prev=pending
    let release!:()=>void
    pending=new Promise(resolve=>{release=resolve})
    try{
      await prev;signal.throwIfAborted()
      check(remaining>0,'已达到本次提问的积分上限，或上次用量未确认')
      const limit=remaining;remaining=0
      const result=await transport.chat({...request,maxPoints:limit/1e6},signal,delta)
      const cost=Math.round((result.usage?.points??NaN)*1e6)
      check(Number.isSafeInteger(cost)&&cost>=0&&cost<=limit,'无法核对实际用量，已停止后续请求')
      remaining=limit-cost
      return result
    }finally{release()}
  }}
}
