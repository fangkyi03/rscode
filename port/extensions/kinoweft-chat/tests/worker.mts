// Opt-in integration with a running local dev Worker. Never attach to a deployed gateway or a user's device store.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {Gateway} from '../src/auth.ts'
import {DeviceBridge} from '../src/credentials.ts'
import {bundledCli} from '../src/processes.ts'
const origin='http://127.0.0.1:18994',run=promisify(execFile)
const root=resolve(import.meta.dirname,'..'),cli=bundledCli(join(root,'.cache/local'))
const server=resolve(process.env.KINOWEFT_SERVER||join(root,'../../../../ide-rscode-server'))
const vault={async get(){return undefined},async store(){throw Error('unexpected fallback')},async delete(){}}
test('real dev Worker, D1, plugin and terminal share automatic/manual device authorization and revocation',{timeout:45000},async t=>{
 const res=await fetch(origin+'/api/v1/public',{redirect:'error'});const config=await res.json();assert.ok(config.local_login&&!config.google_enabled,'Start the local Worker without Google credentials')
 const home=await mkdtemp(join(tmpdir(),'kinoweft-worker-'));t.after(()=>rm(home,{force:true,recursive:true}))
 const env={HOME:home,USERPROFILE:home,PATH:process.env.PATH},device=new DeviceBridge(cli,env),gateway=new Gateway(origin,vault,device)
 const terminal=async(command:string)=>{const {stdout}=await run(cli,[command],{env,timeout:8000});return stdout}
 const submit=async(link:string)=>{
   const url=new URL(link);assert.equal(url.origin,origin);assert.equal(url.pathname,'/auth/google/start')
   const {stdout}=await run(process.execPath,['tools/local-code.mjs','device'],{cwd:server,timeout:15000})
   const result=await fetch(link,{method:'POST',redirect:'manual',headers:{Origin:origin},body:new URLSearchParams({code:stdout.trim()})})
   if(url.searchParams.get('flow')==='manual'){
     assert.equal(result.status,200);assert.equal(result.headers.get('cache-control'),'no-store');const body=await result.text();const code=body.match(/value="([\w-]{43})"/)?.[1];assert.ok(code);return code
   }
   const callback=new URL(result.headers.get('location')!);assert.equal(callback.origin,'http://127.0.0.1:'+url.searchParams.get('port'));const reply=await fetch(callback,{redirect:'error'});assert.equal(reply.status,200)
 }
 assert.equal(await gateway.restore(),false)
 for(const manual of [false,true]){
   const ctrl=new AbortController();let opening:Promise<void>|undefined
   const start=(link:string,complete?:(code:string)=>void)=>{opening=submit(link).then(c=>{if(c&&complete)complete(c)});opening.catch(()=>ctrl.abort());return Promise.resolve(!manual)}
   const profile=await gateway.login(url=>manual?Promise.resolve(false):start(url),AbortSignal.any([ctrl.signal,AbortSignal.timeout(20000)]),h=>{if(manual&&h?.opened===false)void start(h.manualUrl,h.complete)}).catch(async e=>{await opening;throw e});await opening
   assert.ok(profile.user.id);assert.ok((await terminal('account')).includes(profile.user.email));const models=await gateway.models();assert.ok(models.every(m=>m.source==='cloud'));assert.ok((await gateway.request('/v1/models')).ok)
   if(manual){await terminal('logout');assert.ok(await gateway.changed());await assert.rejects(gateway.profile(),/已变化/)}else{await gateway.logout();await assert.rejects(terminal('account'))}
   assert.equal(await gateway.restore(),false)
 }
})
