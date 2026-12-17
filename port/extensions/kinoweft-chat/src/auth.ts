import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {createHash, createPrivateKey, generateKeyPairSync, randomBytes, sign} from 'node:crypto'
import {createServer} from 'node:http'
import {once} from 'node:events'
import {LoginError,type DeviceBridge,type Device} from './credentials.ts'
import {check, isData, required, type Profile,type Receipt,type Model} from './types.ts'
declare const KINOWEFT_CALLBACK_HTML:string
// Production builds embed the same offline page as the standalone CLI.
function callbackPage(status:'success'|'cancelled'|'invalid',nonce:string){
  const template=typeof KINOWEFT_CALLBACK_HTML==='string'?KINOWEFT_CALLBACK_HTML:
    readFileSync(join(import.meta.dirname,'../../../../native/crates/kinoweft_ai/src/callback.html'),'utf8')
  const [title,message,symbol]={
    success:['已收到授权','请返回 KinoWeft 查看登录结果。','M133 26l4 4 8-8'],
    cancelled:['已取消登录','如需继续，请在 KinoWeft 中重新登录。','M135 22l9 9m0-9-9 9'],
    invalid:['授权链接无效','请返回 KinoWeft，重新发起登录。','M139 21v6m0 4v.2'],
  }[status]
  return template.replaceAll('{{nonce}}',nonce).replaceAll('{{title}}',title).replace('{{message}}',message).replace('{{symbol}}',symbol).replace('{{status}}',status)
}
export interface Vault {get(key:string):PromiseLike<string|undefined>;store(key:string,value:string):PromiseLike<void>;delete(key:string):PromiseLike<void>}
export const hash=(str:string)=>createHash('sha256').update(str).digest('base64url')
const random=()=>randomBytes(32).toString('base64url')
export function endpoint(raw:string){
  const u=new URL(raw)
  const loopback=['127.0.0.1','localhost','[::1]'].includes(u.hostname)
  check(!u.username&&!u.password&&!u.search&&!u.hash&&(u.protocol==='https:'||u.protocol==='http:'&&loopback),'仅允许 HTTPS 或本机回环地址')
  check(u.pathname==='/','请填写后台根地址，无需添加 /v1');return u.origin
}
export const userMessage=(code:unknown)=>({invalid_code:'授权码无效或已过期，请重新登录',unauthenticated:'登录已过期，请重新登录',point_budget:'本次预算不足，请减少上下文或提高积分上限',pricing_missing:'模型尚未配置完整费率',effort_unsupported:'当前模型不支持所选思考强度，请刷新模型并重新选择',budget_too_small:'可用思考预算不足，请缩短上下文或选择自动',rate_limit:'请求频率过高，请稍后重试',wallet_busy:'已有请求在处理，请等待上一条回复完成',provider_overloaded:'上游服务繁忙，请稍后重试或更换模型',model_unsupported:'上游暂不支持此模型，请更换模型',unauthorized:'登录已过期，请重新登录',invalid_signature:'设备签名失效，请检查系统时间',invalid_refresh:'登录已过期，请重新登录',disabled:'账户已停用',unknown_model:'模型不可用，请刷新模型列表',insufficient_points:'积分不足，请先签到或更换可用模型',rate_limited:'请求过于频繁，请稍后再试',cancelled:'已停止',timeout:'模型响应超时',upstream_error:'上游模型暂时不可用',pending_review:'用量等待核对，请查看用量明细',upstream_unavailable:'网关尚未配置此模型',duplicate_request:'请求已处理，请查看用量明细',already_checked_in:'今天已经签到',login_unavailable:'网关尚未启用 Google 登录'} as Record<string,string>)[String(code)]
export async function checked(r:Response){
  if(!r.ok){const e=await r.json().catch(()=>null);throw new LoginError(e?.error?.code||'http_error',userMessage(e?.error?.code)||`服务请求失败（HTTP ${r.status}）`)}return r
}
type Stored={key:string;refresh:string;origin:string}
export function signedHeaders(key:string,token:string,method:string,path:string,body:string){
  const ts=String(Math.floor(Date.now()/1000)),nonce=random()
  const bytes=['KW1',method,path,ts,nonce,hash(body),hash(token)].join('\n')
  return {'Authorization':`Bearer ${token}`,'X-KW-Time':ts,'X-KW-Nonce':nonce,'X-KW-Signature':sign('sha256',Buffer.from(bytes),{key,dsaEncoding:'ieee-p1363'}).toString('base64url')}
}
export type LoginHandle={manualUrl:string;automaticUrl:string;opened?:boolean;complete:(code:string)=>void}
export type LoginStep=(handle?:LoginHandle)=>void
const codePattern=/^[\w-]{43}$/
// Only a short-lived exchange code reaches the random IPv4 loopback port. Invalid requests do not consume the pending login.
export async function authorize(origin:string,open:(url:string)=>PromiseLike<boolean>,signal:AbortSignal,step?:LoginStep){
  signal.throwIfAborted()
  const pair=generateKeyPairSync('ec',{namedCurve:'prime256v1'}),pub=pair.publicKey.export({format:'jwk'})
  const device=Buffer.concat([Buffer.from([4]),Buffer.from(pub.x!,'base64url'),Buffer.from(pub.y!,'base64url')]).toString('base64url')
  const state=random(),verifier=random(),url=new URL('/auth/google/start',endpoint(origin))
  const stop=AbortSignal.any([signal,AbortSignal.timeout(300000)])
  let finish!:(s:string)=>void,accepted=false,closed=false
  const code=new Promise<string>(r=>{finish=r})
  const complete=(raw:string)=>{
    check(!accepted&&!closed&&!stop.aborted,'本次登录已结束')
    const value=raw.trim();check(codePattern.test(value),'请输入浏览器显示的完整授权码')
    accepted=true;finish(value)
  }
  const srv=createServer({maxHeaderSize:8192,headersTimeout:3000,requestTimeout:5000},(req,res)=>{
    const address=srv.address(),host=address&&typeof address!=='string'?`127.0.0.1:${address.port}`:''
    let valid=false,cancelled=false
    try {
      const q=new URL(req.url??'',`http://${host}`),values=q.searchParams.getAll('code'),errors=q.searchParams.getAll('error')
      if(!accepted&&!closed&&!stop.aborted&&host&&req.method==='GET'&&req.headers.host===host&&req.url?.startsWith('/callback?')&&q.host===host&&q.pathname==='/callback'&&q.searchParams.size===2&&q.searchParams.get('state')===state){
        if(values.length===1&&codePattern.test(values[0])){complete(values[0]);valid=true}
        else if(errors.length===1&&errors[0]==='access_denied'){valid=accepted=cancelled=true;finish('')}
      }
    }catch{}
    const nonce=random()
    res.writeHead(valid?200:400,{
      'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store',
      'Content-Security-Policy':`default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
      'Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff','Connection':'close',
    })
    res.end(callbackPage(cancelled?'cancelled':valid?'success':'invalid',nonce))
  })
  const cancel=()=>finish('')
  try {
    srv.listen(0,'127.0.0.1');await once(srv,'listening',{signal:stop})
    const addr=srv.address();check(addr&&typeof addr!=='string','无法打开回调端口')
    url.search=new URLSearchParams({port:String(addr.port),state,challenge:hash(verifier),device}).toString()
    const manual=new URL(url);manual.searchParams.delete('port');manual.searchParams.set('flow','manual')
    const handle={manualUrl:manual.href,automaticUrl:url.href,complete}
    stop.addEventListener('abort',cancel,{once:true});stop.throwIfAborted();step?.(handle)
    // An external browser launch may never settle. Cancellation and manual entry stay active while it opens.
    const launch=Promise.resolve().then(()=>open(url.href)).catch(()=>false).then(opened=>{
      if(!accepted&&!closed&&!stop.aborted){if(!step&&!opened)finish('blocked');else step?.({...handle,opened})}
    })
    const value=await Promise.race([code,launch.then(()=>code)])
    if(!value)throw new LoginError('cancelled',stop.aborted&&!signal.aborted?'授权超时，请重试':'已取消登录')
    check(value!=='blocked','无法打开浏览器');signal.throwIfAborted()
    return {code:value,verifier,key:pair.privateKey.export({format:'pem',type:'pkcs8'}).toString()}
  } finally {closed=true;stop.removeEventListener('abort',cancel);srv.close();srv.closeIdleConnections?.()}
}
const der=(key:string)=>createPrivateKey(key).export({format:'der',type:'pkcs8'}).toString('base64url')
async function account(r:Response):Promise<Profile>{
  const data=await r.json();check(typeof data?.user?.id==='string'&&data.user.id&&typeof data.user.email==='string'&&data?.wallet,'账户数据异常')
  return {user:{id:data.user.id,email:data.user.email,name:data.user.name},wallet:{free:data.wallet.free,paid:data.wallet.paid,checked_in:data.wallet.checked_in,streak:data.wallet.streak}}
}
export class Gateway {
  readonly origin:string;private vault:Vault;private slot:string;private stored?:Stored;private access='';private expires=0;private refreshing?:Promise<void>
  localLogin?:boolean;private bridge?:DeviceBridge;private device:Device=null
  onInvalid?:(e:LoginError)=>void
  constructor(origin:string,vault:Vault,bridge?:DeviceBridge){this.origin=endpoint(origin);this.vault=vault;this.slot='kinoweft.device.'+hash(this.origin);this.bridge=bridge}
  async changed(){return !!this.bridge&&await this.bridge.status(this.origin)!==this.device}
  async restore(){
    const raw=await this.vault.get(this.slot)
    if(this.bridge){
      this.device=await this.bridge.status(this.origin)
      if(this.device){
        // A pre-existing terminal login wins. Preserve an independent legacy login without ever reactivating it at sign-out.
        if(raw){await this.vault.store(this.slot+'.legacy',raw);await this.vault.delete(this.slot)}
        return true
      }
    }
    if(!raw)return false
    const obj=JSON.parse(raw);check(obj.origin===this.origin&&obj.refresh&&obj.key,'凭据已损坏，请重新登录')
    if(this.bridge){
      this.device=await this.bridge.adopt({origin:this.origin,key:der(obj.key),refresh_token:obj.refresh},null)
      await this.vault.delete(this.slot)
    }else this.stored=obj
    return true
  }
  async login(open:(url:string)=>PromiseLike<boolean>,signal:AbortSignal,step?:LoginStep){
    const expected=this.device
    const {code,verifier,key}=await authorize(this.origin,open,signal,step);step?.()
    const data=await this.send('/auth/device/exchange',{code,verifier},undefined,signal).then(r=>r.json())
    const {token,stored,expires}=this.validate(data,key)
    try{
      // A failed profile check or cancellation must not overwrite the currently signed-in account.
      const profile=await account(await this.send('/api/v1/me',undefined,signedHeaders(key,token,'GET','/api/v1/me',''),signal));signal.throwIfAborted()
      if(this.bridge){
        this.device=await this.bridge.adopt({origin:this.origin,key:der(key),refresh_token:stored.refresh,access_token:token,expires_at:Math.floor(expires/1000)},expected)
      }else await this.tokens(data,key)
      return profile
    }catch(e){void this.send('/auth/logout',{},signedHeaders(key,token,'POST','/auth/logout','{}')).catch(()=>{});throw e}
  }
  private validate(data:unknown,key:string){
    check(isData(data)&&typeof data.expires_in==='number'&&data.expires_in>0,'登录信息不完整')
    return {stored:{key,origin:this.origin,refresh:required(data.refresh_token)},token:required(data.access_token),expires:Date.now()+data.expires_in*1000}
  }
  private async tokens(data:unknown,key:string){
    const {stored,token,expires}=this.validate(data,key)
    await this.vault.store(this.slot,JSON.stringify(stored));this.stored=stored;this.access=token;this.expires=expires
  }
  private async send(path:string,payload?:unknown,proof?:Record<string,string>,signal?:AbortSignal){
    const method=payload===undefined?'GET':'POST',body=payload===undefined?'':JSON.stringify(payload)
    const headers={'Content-Type':'application/json','Accept':path==='/api/v1/chat'?'text/event-stream':'application/json',...proof}
    const timeout=AbortSignal.timeout(path==='/api/v1/chat'?310000:25000)
    const r=await fetch(this.origin+path,{method,headers,body:body||undefined,redirect:'error',signal:signal?AbortSignal.any([signal,timeout]):timeout})
    return checked(r)
  }
  private async refresh(){
    const stored=this.stored;check(stored,'请先登录')
    const path='/auth/device/refresh',payload={refresh_token:stored.refresh}
    const data=await this.send(path,payload,signedHeaders(stored.key,stored.refresh,'POST',path,JSON.stringify(payload))).then(r=>r.json())
    check(stored===this.stored,'登录状态已更改');await this.tokens(data,stored.key)
  }
  async request(path:string,body?:unknown,signal?:AbortSignal){
    signal?.throwIfAborted()
    const method=body===undefined?'GET':'POST',text=body===undefined?'':JSON.stringify(body),expected=this.device
    try{
      let proof:Record<string,string>
      if(this.bridge){
        check(expected,'请先登录');proof=await this.bridge.sign(this.origin,expected,method,path,hash(text));check(this.device===expected,'登录账户已变化')
      }else{
        if(!this.access||Date.now()+20000>=this.expires){this.refreshing??=this.refresh().finally(()=>{this.refreshing=undefined});await this.refreshing}
        check(this.access&&this.stored,'请先登录');proof=signedHeaders(this.stored.key,this.access,method,path,text)
      }
      signal?.throwIfAborted();return await this.send(path,body,proof,signal)
    }catch(e){
      if(path!=='/auth/logout'&&this.device===expected&&e instanceof LoginError&&['account_changed','invalid_refresh','unauthorized','unauthenticated','disabled'].includes(e.code))this.onInvalid?.(e)
      throw e
    }
  }
  async profile(){return account(await this.request('/api/v1/me'))}
  async models(publicOnly=false):Promise<Model[]>{const list=await (publicOnly?this.send('/api/v1/public'):this.request('/api/v1/models')).then(r=>r.json());if(publicOnly)this.localLogin=list.local_login===true&&!list.google_enabled;check(Array.isArray(list.models),'模型列表无效');return list.models.filter((m:Model)=>m.id&&m.name&&m.context>0&&m.max_output>0).map((m:Model)=>({...m,source:'cloud'}))}
  async checkin():Promise<{wallet:Profile['wallet'];awarded:number}>{return (await this.request('/api/v1/checkin',{})).json()}
  async usage():Promise<Receipt[]>{return (await (await this.request('/api/v1/usage')).json()).items}
  async logout(){
    const expected=this.device
    try{if(this.stored||expected)await this.request('/auth/logout',{})}
    finally{
      if(this.bridge&&expected)await this.bridge.remove(this.origin,expected)
      this.device=null;this.stored=undefined;this.access='';this.expires=0;await this.vault.delete(this.slot)
    }
  }
}
