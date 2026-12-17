import {execFile} from 'node:child_process'
import {isAbsolute,join} from 'node:path'
import {homedir} from 'node:os'
import {lstatSync,watch} from 'node:fs'
import {cliEnv} from './processes.ts'
import {check,isData,type Data} from './types.ts'

const messages:Record<string,string>={account_changed:'登录账户已变化，请重新连接',invalid_refresh:'登录已过期，请重新登录',invalid_request:'不允许签署此请求',gateway_unavailable:'暂时无法连接后台，服务恢复后可重试。',credential_unavailable:'无法读取设备登录信息，请检查 CLI 和用户目录权限。'}
export class LoginError extends Error {
  code:string
  constructor(code:string,message?:string){super(message||messages[code]||messages.credential_unavailable);this.code=code}
}
export type Credential={origin:string;key:string;refresh_token:string;access_token?:string;expires_at?:number}
export type Device=string|null
const valid=(v:unknown):v is string=>typeof v==='string'&&/^[\w-]{43}$/.test(v)

// Only the bundled binary gets the private stdin pipe. Arguments and error text never contain credentials.
export class DeviceBridge {
  private cli:string
  private env:NodeJS.ProcessEnv
  constructor(cli:string,env=cliEnv()){this.cli=cli;this.env=env}
  private async call(payload:Data):Promise<Data>{
    const input=JSON.stringify(payload)
    check(Buffer.byteLength(input)<=32768,'设备信息过长')
    const res=await new Promise<unknown>((resolve,reject)=>{
      const fail=()=>reject(new LoginError('credential_unavailable'))
      try{
        if(!isAbsolute(this.cli)||!lstatSync(this.cli).isFile())return fail()
        const p=execFile(this.cli,['auth-bridge','--stdio'],{env:this.env,windowsHide:true,timeout:35000,maxBuffer:16384,encoding:'utf8'},(error,out)=>{
          if(error)return fail()
          try{resolve(JSON.parse(out))}catch{fail()}
        })
        p.stdin!.on('error',fail);p.stdin!.end(input)
      }catch{fail()}
    })
    if(!isData(res)||res.error)throw new LoginError(isData(res)&&typeof res.error==='string'?res.error:'credential_unavailable')
    return res
  }
  async status(origin:string){const {device}=await this.call({op:'status',origin});check(device===null||valid(device),'设备登录状态无效');return device}
  async adopt(credential:Credential,expected:Device){const {device}=await this.call({op:'adopt',origin:credential.origin,credential,expected});check(valid(device),'无法保存登录');return device}
  async remove(origin:string,expected:string){const {device}=await this.call({op:'remove',origin,expected});check(device===null,'无法退出登录')}
  async sign(origin:string,expected:string,method:string,path:string,digest:string){
    const {headers}=await this.call({op:'sign',origin,expected,method,path,digest})
    check(isData(headers),'设备签名无效')
    const out:Record<string,string>={}
    for(const key of ['Authorization','X-KW-Time','X-KW-Nonce','X-KW-Signature']){
      const v=headers[key];check(typeof v==='string'&&!!v&&v.length<2048&&!/[\r\n]/.test(v),'设备签名无效');out[key]=v
    }
    return out
  }
}

// Watch names only. The CLI remains the sole reader of the device file, even after a terminal sign-in.
export function watchLogin(changed:()=>void){
  let timer:NodeJS.Timeout|undefined
  try{
    const watcher=watch(join(homedir(),'.kinoweft-cli'),{persistent:false},(_,name)=>{
      if(!name||/^device-[\w-]+\.json$/.test(name)){clearTimeout(timer);timer=setTimeout(changed,180)}
    })
    watcher.on('error',()=>watcher.close())
    return {dispose(){clearTimeout(timer);watcher.close()}}
  }catch{return undefined}
}
