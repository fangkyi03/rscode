import {test,type TestContext} from 'node:test'
import assert from 'node:assert/strict'
import {generateKeyPairSync,randomBytes,verify} from 'node:crypto'
import {createServer} from 'node:http'
import {once} from 'node:events'
import {mkdtempSync,rmSync,statSync,readdirSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {execFile} from 'node:child_process'
import {setTimeout as wait} from 'node:timers/promises'
import {Gateway,hash,authorize} from '../src/auth.ts'
import {bundledCli} from '../src/processes.ts'
const cli=bundledCli(resolve(import.meta.dirname,'../.cache/test'))
const random=()=>randomBytes(32).toString('base64url')
function temporary(t:TestContext){const home=mkdtempSync(join(tmpdir(),'kw-auth-'));t.after(()=>rmSync(home,{recursive:true,force:true}));return home}
function bridge(home:string,input:object){
 return new Promise<any>((yes,no)=>{const p=execFile(cli,['auth-bridge','--stdio'],{env:{HOME:home,USERPROFILE:home,PATH:process.env.PATH},timeout:4000},(e,out)=>{if(e)no(Error('credential command failed'));else try{yes(JSON.parse(out))}catch{no(Error('invalid credential reply'))}});p.stdin!.on('error',()=>{});p.stdin!.end(JSON.stringify(input))})
}
const credential=(origin:string)=>{const pair=generateKeyPairSync('ec',{namedCurve:'prime256v1'});return {pub:pair.publicKey,data:{origin,key:pair.privateKey.export({format:'der',type:'pkcs8'}).toString('base64url'),access_token:random(),expires_at:Math.floor(Date.now()/1000)+600,refresh_token:random()}}}
test('the shared login signs typed requests in the CLI, isolates origins and rejects obsolete account handles',async t=>{
 const home=temporary(t),origin='http://127.0.0.1:48101',a=credential(origin),b=credential(origin)
 const call=(op:string,extra={})=>bridge(home,{op,origin,...extra})
 assert.deepEqual(await call('status'),{device:null});const {device}=await call('adopt',{expected:null,credential:a.data});assert.match(device,/^[\w-]{43}$/)
 assert.deepEqual(await call('status'),{device})
 assert.deepEqual(await call('status',{origin:'http://127.0.0.1:48102'}),{device:null})
 const sign={method:'POST',path:'/api/v1/chat',digest:hash('sample'),expected:device}
 const {headers}=await call('sign',sign);assert.ok(headers.Authorization===`Bearer ${a.data.access_token}`);assert.doesNotMatch(JSON.stringify(headers),/refresh_token|private_key/)
 const canonical=['KW1','POST',sign.path,headers['X-KW-Time'],headers['X-KW-Nonce'],sign.digest,hash(a.data.access_token)].join('\n');assert.ok(verify('sha256',Buffer.from(canonical),{key:a.pub,dsaEncoding:'ieee-p1363'},Buffer.from(headers['X-KW-Signature'],'base64url')))
 assert.equal((await call('sign',{...sign,path:'/api/v1/admin/users'})).error,'invalid_request')
 assert.equal((await call('adopt',{expected:null,credential:b.data})).error,'account_changed')
 const swapped=await call('adopt',{expected:device,credential:b.data});assert.ok(swapped.device&&swapped.device!==device)
 assert.equal((await call('sign',sign)).error,'account_changed');assert.equal((await call('remove',{expected:device})).error,'account_changed');assert.deepEqual(await call('status'),swapped)
 if(process.platform!=='win32'){const dir=join(home,'.kinoweft-cli');const file=readdirSync(dir).find(f=>f.endsWith('.json'))!;assert.equal(statSync(join(dir,file)).mode&0o077,0)}
 assert.deepEqual(await call('remove',{expected:swapped.device}),{device:null});assert.deepEqual(await call('status'),{device:null})
})
test('desktop and terminal requests participate in the same refresh lock',async t=>{
 const home=temporary(t);let refreshes=0
 const srv=createServer(async(req,res)=>{if(req.url==='/auth/device/refresh'){refreshes++;await wait(40);res.setHeader('content-type','application/json');res.end(JSON.stringify({access_token:random(),refresh_token:random(),expires_in:900}))}else if(req.url==='/api/v1/me'){res.end(JSON.stringify({user:{id:'one',email:'example@example.test',role:'user'},wallet:{paid:1,free:2,checked_in:false,streak:0}}))}else res.writeHead(404).end()})
 srv.listen(0,'127.0.0.1');await once(srv,'listening');t.after(()=>{srv.closeAllConnections();srv.close()});const origin=`http://127.0.0.1:${(srv.address() as any).port}`,account=credential(origin);account.data.expires_at=1
 const {device}=await bridge(home,{origin,op:'adopt',expected:null,credential:account.data});const sign={op:'sign',method:'GET',path:'/api/v1/me',digest:hash(''),origin,expected:device}
 const terminal=bridge(home,sign)
 const [a,b]=await Promise.all([bridge(home,sign),bridge(home,sign),terminal]);assert.ok(a.headers&&a.headers.Authorization===b.headers.Authorization);assert.equal(refreshes,1)
})

function vault(){const items=new Map<string,string>();return {items,async get(k:string){return items.get(k)},async store(k:string,v:string){items.set(k,v)},async delete(k:string){items.delete(k)}}}
const callback=(link:string,code:string)=>{const q=new URL(link).searchParams;return `http://127.0.0.1:${q.get('port')}/callback?state=${q.get('state')}&code=${code}`}
test('loopback rejects malformed or duplicate payloads and reports Google cancellation immediately',async()=>{
 let checked!:Promise<void>
 const ctrl=new AbortController(),timer=setTimeout(()=>ctrl.abort(),2000)
 try{await assert.rejects(authorize('https://example.org',async link=>{
  const url=callback(link,random())
  for(const bad of [url+'&code='+random(),url+'&error=access_denied',url+'&state=bad',url.replace('state=','state=bad'),url.replace('/callback','/other'),url.replace(/code=.*/,'code=short')])assert.equal((await fetch(bad)).status,400)
  checked=fetch(url.replace(/code=.*/,'error=access_denied')).then(async result=>{assert.equal(result.status,200);assert.match(await result.text(),/取消/)});return true
 },ctrl.signal),/已取消/);assert.ok(checked);await checked}finally{clearTimeout(timer)}
})
test('a blocked browser can be reopened or completed manually, without leaking the verifier or consuming invalid input',async()=>{
 const code=random(),ctrl=new AbortController(),timer=setTimeout(()=>ctrl.abort(),2000);let link='',handle:any
 try{const result=await authorize('https://example.org',async url=>{link=url;return false},ctrl.signal,h=>{handle=h;if(h.opened!==false)return;assert.throws(()=>h.complete('xx'));h.complete(' '+code+' ')})
 assert.equal(result.code,code);assert.equal(new URL(handle.manualUrl).searchParams.get('flow'),'manual');assert.equal(new URL(handle.manualUrl).searchParams.has('port'),false);assert.equal(new URL(link).searchParams.has('flow'),false);assert.equal(new URL(link).searchParams.get('challenge'),hash(result.verifier));assert.ok(!JSON.stringify(handle).includes(result.verifier));assert.throws(()=>handle.complete(code));await assert.rejects(fetch(callback(link,code)))
 }finally{clearTimeout(timer)}
})
test('the plugin resumes a CLI account, keeps it on a cancelled or failed switch, switches atomically, and signs out everywhere',async t=>{
 const {DeviceBridge}=await import('../src/credentials.ts');const home=temporary(t),store=vault(),device=new DeviceBridge(cli,{HOME:home,USERPROFILE:home,PATH:process.env.PATH});let rejectProfile=false,exchanged='',saved='';const codes=new Map<string,string>()
 const srv=createServer(async(req,res)=>{res.setHeader('content-type','application/json');const token=req.headers.authorization?.replace(/^Bearer /,'');if(req.url==='/auth/device/exchange'){
  let raw='';for await(const part of req)raw+=part;const {code,verifier}=JSON.parse(raw)
  if(!codes.has(code)||hash(verifier)!==codes.get(code)){res.writeHead(401).end(JSON.stringify({error:{code:'invalid_code'}}));return}codes.delete(code);exchanged=random();res.end(JSON.stringify({access_token:exchanged,refresh_token:random(),expires_in:600}));return
 }if(req.url==='/api/v1/me'&&token&&(token===saved||token===exchanged)){
  if(rejectProfile&&token!==saved){res.writeHead(503).end('{}');return}
  res.end(JSON.stringify({user:{id:token===saved?'original':'new',email:'test@example.org'},wallet:{free:1,paid:0,checked_in:false,streak:1}}));return
 }if(req.url==='/auth/logout'){res.end('{}');return}res.writeHead(403).end('{}')})
 srv.listen(0,'127.0.0.1');await once(srv,'listening');t.after(()=>{srv.closeAllConnections();srv.close()});const origin=`http://127.0.0.1:${(srv.address() as any).port}`,account=credential(origin);saved=account.data.access_token
 const {device:first}=await bridge(home,{origin,op:'adopt',expected:null,credential:account.data});const g=new Gateway(origin,store,device),other=new Gateway(origin,store,device)
 assert.equal(await g.restore(),true);assert.equal((await g.profile()).user.id,'original');assert.ok(await other.restore())
 const ctrl=new AbortController();await assert.rejects(g.login(async()=>{ctrl.abort();return true},ctrl.signal));assert.equal((await g.profile()).user.id,'original')
 const open=async(link:string)=>{const code=random();codes.set(code,new URL(link).searchParams.get('challenge')!);const result=await fetch(callback(link,code));assert.equal(result.status,200);return true}
 rejectProfile=true;await assert.rejects(g.login(open,new AbortController().signal),/503/);assert.equal((await g.profile()).user.id,'original');assert.equal((await bridge(home,{origin,op:'status'})).device,first)
 rejectProfile=false;const profile=await g.login(open,new AbortController().signal);assert.equal(profile.user.id,'new');assert.equal((await g.profile()).user.id,'new');assert.equal(await other.changed(),true);await assert.rejects(other.profile(),/已变化/);await assert.rejects(other.logout(),/已变化/);assert.equal((await g.profile()).user.id,'new');assert.equal(store.items.size,0)
 await g.logout();assert.equal(await other.restore(),false);assert.equal((await bridge(home,{origin,op:'status'})).device,null)
})
test('legacy extension login migrates once, and cannot silently resurrect after terminal logout',async t=>{
 const {DeviceBridge}=await import('../src/credentials.ts');const home=temporary(t),origin='https://example.org',device=new DeviceBridge(cli,{HOME:home,USERPROFILE:home,PATH:process.env.PATH}),store=vault();const {privateKey}=generateKeyPairSync('ec',{namedCurve:'prime256v1'});await store.store('kinoweft.device.'+hash(origin),JSON.stringify({origin,key:privateKey.export({type:'pkcs8',format:'pem'}),refresh:random()}));const g=new Gateway(origin,store,device)
 assert.ok(await g.restore());const {device:id}=await bridge(home,{origin,op:'status'});assert.ok(id);assert.equal(store.items.size,0);await bridge(home,{origin,op:'remove',expected:id});assert.equal(await g.restore(),false)
})
test('the CLI rejects the obsolete address command and never changes the configured service',async t=>{
 const home=temporary(t);const run=(args:string[])=>new Promise<{ok:boolean;text:string}>(resolve=>execFile(cli,args,{env:{HOME:home,USERPROFILE:home,PATH:process.env.PATH},timeout:3000},(e,out,err)=>resolve({ok:!e,text:out+err})))
 const help=await run(['--help']);assert.doesNotMatch(help.text,/gateway|localhost|127\.0\.0\.1|后台地址/)
 const change=await run(['gateway','http://127.0.0.1:49923']);assert.ok(!change.ok);assert.doesNotMatch(change.text,/127\.0\.0\.1/)
})
test('the local callback renders an offline branded page without echoing authorization data',async()=>{
 const code=random(),ctrl=new AbortController(),timer=setTimeout(()=>ctrl.abort(),3000)
 let response!:Promise<Response>,state=''
 try{
  await authorize('https://example.org',async link=>{
    state=new URL(link).searchParams.get('state')!
    response=fetch(callback(link,code));return true
  },ctrl.signal)
  const result=await response,body=await result.text()
  assert.equal(result.status,200);assert.match(result.headers.get('content-type')!,/^text\/html/)
  assert.equal(result.headers.get('cache-control'),'no-store');assert.equal(result.headers.get('referrer-policy'),'no-referrer')
  assert.match(result.headers.get('content-security-policy')!,/default-src 'none'/)
  assert.match(body,/<h1>已收到授权<\/h1>/);assert.ok(!body.includes(code)&&!body.includes(state))
  assert.doesNotMatch(body,/\{\{\w+\}\}|https?:\/\//)
 }finally{clearTimeout(timer)}
})

test('offline refresh reports a network failure and preserves the existing device',async t=>{
 const home=temporary(t),server=createServer()
 server.listen(0,'127.0.0.1');await once(server,'listening')
 const origin=`http://127.0.0.1:${(server.address() as any).port}`,account=credential(origin)
 server.close();await once(server,'close');account.data.expires_at=1
 const {device}=await bridge(home,{op:'adopt',origin,credential:account.data,expected:null})
 assert.ok(device)
 assert.deepEqual(await bridge(home,{op:'sign',origin,expected:device,method:'GET',path:'/api/v1/me',digest:hash('')}),{error:'gateway_unavailable'})
 assert.deepEqual(await bridge(home,{op:'status',origin}),{device})
})
