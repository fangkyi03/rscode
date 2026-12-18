import {Skyline} from './skyline.tsx'
import {ArrowUpRight,CheckCheck,Clock3,Copy,ExternalLink,LoaderCircle,LogOut,UserRound,UserRoundPlus} from 'lucide-preact'
import {useLayoutEffect,useRef,useState} from 'preact/hooks'
import type {PublicState} from '../src/types.ts'

type Props={s:PublicState;send:(type:string,data?:Record<string,unknown>)=>void;page:(name?:string)=>void}
export function SignIn({s,send,page}:Props){
 const [value,change]=useState(''),auth=s.auth??{stage:'signedOut'},attempt=auth.attempt
 const body=useRef<HTMLElement>(null),cancelled=useRef(false)
 useLayoutEffect(()=>{body.current?.querySelector<HTMLButtonElement>('button.primary:enabled')?.focus()},[auth.stage])
 const local=s.localLogin,valid=/^[\w-]{43}$/.test(value.trim())
 const submit=()=>{if(valid){send('completeLogin',{attempt,code:value.trim()});change('')}}
 const busy=auth.stage==='restoring'||auth.stage==='exchanging'||auth.stage==='signingOut'||auth.stage==='opening'
 const title=auth.stage==='restoring'?'正在恢复登录…':auth.stage==='signingOut'?'正在退出登录…':auth.stage==='opening'?'正在打开浏览器…':'正在验证账号…'
 return <main class="login-screen" ref={body}><section><Skyline/>
  {busy?<div class="auth-progress" role="status"><LoaderCircle class="spin"/>{title}</div>:auth.stage==='waiting'?<>
    <h2>{auth.opened===false?'未能打开浏览器':'在浏览器中完成登录'}</h2>
    <p>{auth.canCopy===false?'请在浏览器中完成授权，授权后会自动返回。':auth.opened===false?'复制登录链接，在浏览器中打开并完成授权。':'授权后会自动返回。没有跳转时，可以复制登录链接，在浏览器中获取授权码。'}</p>
    <button class="primary" onClick={()=>send('reopenLogin',{attempt})}>重新打开浏览器<ExternalLink/></button>
    {auth.canCopy!==false&&<><button class="subtle" onClick={()=>send('copyLogin',{attempt})}><Copy/>复制登录链接</button>
    <label class="auth-code">一次性授权码<input aria-label="一次性授权码" type="password" autoComplete="off" spellcheck={false} maxLength={128} placeholder="粘贴浏览器显示的授权码" value={value} onInput={e=>change(e.currentTarget.value)} onKeyDown={e=>{if(!e.isComposing&&e.key==='Enter'){e.preventDefault();submit()}}}/></label>
    <button class="primary" disabled={!valid} onClick={submit}>继续</button></>}
    <button class="subtle cancel-login" onClick={()=>{
      if(cancelled.current)return
      cancelled.current=true
      change('')
      send('cancelLogin',{attempt})
    }}>取消登录</button>
  </>:<>
    <p class="login-intro">{s.profile?`${s.profile.user.email?'当前账号为 '+s.profile.user.email+'。':''}切换后，IDE 和终端将共用新账号。`:'使用 KinoWeft 账号登录，即可在编辑器和终端中继续对话。'}</p>
    {s.profile?<h2>切换账号</h2>:auth.stage==='expired'&&<h2>重新登录</h2>}
    {auth.error&&<div class="warning" role="alert">{auth.error}</div>}
    {auth.stage==='offline'&&s.cliReady!==false&&<button class="primary" onClick={()=>send('retryLogin')}>重新连接</button>}
    <button class={auth.stage==='offline'?'subtle':'primary'} disabled={s.cliReady===false} onClick={()=>send('login')}>{local?'登录 KinoWeft':'使用 Google 登录'}</button>
    <small>在浏览器中授权，完成后自动返回编辑器。</small>
    {s.cliReady===false&&<div class="warning" role="alert">{s.cloudError?`CLI 初始化失败：${s.cloudError}`:'此平台缺少 KinoWeft CLI，请重新安装对应的扩展包。'}</div>}
    {s.profile&&<button class="subtle" onClick={()=>page()}>取消切换</button>}
  </>}
 </section></main>
}
export function Account({s,send,page}:Props){
 const profile=s.profile
 if(!profile)return null
 return <section class="settings account"><h3>{profile.user.email}</h3><div class="line"><UserRound/><span><small>与本机 KinoWeft CLI 共享登录</small></span></div>
 <div class="balances"><span>免费积分<strong>{profile.wallet.free}</strong></span><span>充值余额（元）<strong>{profile.wallet.paid}</strong></span></div>
 <button class="line" disabled={profile.wallet.checked_in||s.claiming} onClick={()=>send('checkin')}><CheckCheck/>{profile.wallet.checked_in?'今日已签到':s.claiming?'领取中':'签到领积分'} · 连续 {profile.wallet.streak} 天</button>
 <button class="line" onClick={()=>send('usage')}><Clock3/>用量明细</button><button class="line" onClick={()=>send('dashboard',{page:'pricing'})}><ArrowUpRight/>查看价格与充值</button><button class="line" onClick={()=>send('dashboard')}><UserRound/>账户中心与设备管理</button><button class="line" onClick={()=>page('login')}><UserRoundPlus/>切换账号</button><button class="line" onClick={()=>page('logout')}><LogOut/>退出登录</button></section>
}
export function SignOut({s,send,page}:Props){return <main class="login-screen"><section><Skyline/><h2>退出登录？</h2><p>{s.profile?.user.email||'当前账号'} 将在本机编辑器和 CLI 中退出。此账号的本地会话将保留。</p><button class="primary" onClick={()=>send('logout')}>确认退出</button><button class="subtle" onClick={()=>page()}>取消</button></section></main>}
