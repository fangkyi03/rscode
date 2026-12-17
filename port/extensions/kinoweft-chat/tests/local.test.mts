import {test, type TestContext} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,rmSync,symlinkSync,linkSync,existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
import {spawn} from 'node:child_process'
import {createInterface} from 'node:readline'
import {Jobs,bundledCli} from '../src/processes.ts'
import {History,newSession,branch} from '../src/history.ts'
import {invoke,tools,type Environment} from '../src/tools.ts'
import {Conversation} from '../src/session.ts'
import {runTurn,transcript} from '../src/turn.ts'
import {Network,cloudBody,decode} from '../src/protocol.ts'
import {effortFor,modelKey,type Model} from '../src/types.ts'
import {endpoint} from '../src/auth.ts'
const cli=bundledCli(resolve(import.meta.dirname,'../.cache/test'))
const model:Model={id:'mock',name:'Mock',context:32768,max_output:8192,source:'cloud',provider:'stub',tools:true,vision:false,free:false,input_price:1,output_price:1,cache_price:1,efforts:['low','high']}
function fixture(t:TestContext){
 const dir=mkdtempSync(join(tmpdir(),'kw-')),root=join(dir,'root');mkdirSync(root);const session=newSession(modelKey(model),'agent'),db=new History(dir,'account'),jobs=new Jobs(cli),ctrl=new AbortController();assert.ok(jobs.available(),'Run npm run cli first');db.save(session)
 const env:Environment={history:db,session:session.id,turn:crypto.randomUUID(),mode:'agent',jobs,root,signal:ctrl.signal,approve:async ()=>({approved:true}),guard:()=>{},notify:()=>{},readApproved:()=>false,editor:()=>'',skills:[],configured:[]}
 const call=(name:string,args:Record<string,unknown>)=>invoke({name,id:crypto.randomUUID(),arguments:args},env)
 t.after(()=>{ctrl.abort();jobs.stop();db.close();rmSync(dir,{force:true,recursive:true})})
 return {dir,env,call,root,db,jobs,ctrl,session}
}
test('native worker refuses forbidden files, symlinks, hardlinks, traversal and plan writes',async t=>{
 const {root,dir,call,env}=fixture(t);writeFileSync(join(dir,'outside'),'private');if(process.platform!=='win32')symlinkSync(join(dir,'outside'),join(root,'link'));linkSync(join(dir,'outside'),join(root,'hard'));writeFileSync(join(root,'.env.local'),'private');writeFileSync(join(root,'file.ts'),'ok')
 for(const path of ['.env.local','.dev.vars','../outside','file/../file.ts','link','hard','/etc/passwd','./.ssh/key','node_modules/test','secret.pem'])await assert.rejects(call('read_file',{path}))
 assert.equal((await call('list_files',{path:'.'})).result,'file.ts');env.mode='plan';assert.equal(tools('ask',[],[]).length,0);await assert.rejects(call('write_file',{path:'x',content:'test'}));await assert.rejects(env.jobs.invoke({...env,name:'run_command',args:{program:'whoami',args:[]},confirm:async()=>({})}),/模式/);assert.equal(existsSync(join(root,'x')),false)
})
test('rejecting a native edit or changing the file during approval never overwrites user changes',async t=>{
 const {call,root,env}=fixture(t);const file=join(root,'x');writeFileSync(file,'old');env.approve=async()=>({approved:false});await assert.rejects(call('write_file',{path:'x',content:'new'}),/拒绝/);assert.equal(readFileSync(file,'utf8'),'old');assert.equal(env.history.edits(env.session).length,0)
 env.approve=async()=>{writeFileSync(file,'other');return {approved:true}}
 await assert.rejects(call('edit_file',{path:'x',old_text:'old',new_text:'new'}),/变化/);assert.equal(readFileSync(file,'utf8'),'other')
})
test('partial hunk approval and checkpoint recovery preserve the rest of the file',async t=>{
 const {call,root,env,db,jobs,session}=fixture(t);const file=join(root,'x');const before=Array.from({length:24},(_,i)=>'line'+i+'\n').join('');writeFileSync(file,before)
 env.approve=async a=>{assert.equal(a.hunks,2);return {approved:true,selected:[1]}};await call('write_file',{path:'x',content:before.replace('line0','first').replace('line23','last')});assert.equal(readFileSync(file,'utf8'),before.replace('line23','last'))
 const svc:any={jobs,history:db,root,guard:()=>{},finished(){},updated(c:Conversation){if(c.pending)setImmediate(()=>c.choose(c.pending!.id,{approved:true}))}}
 const c=new Conversation(session,svc);await c.undo();assert.equal(c.error,'');assert.equal(readFileSync(file,'utf8'),before);assert.equal(db.edits(session.id)[0].state,'reverted')
})
test('stdio requires a fresh approval ticket and rejects forged decisions',async t=>{
 const {root}=fixture(t);const child=spawn(cli,['serve','--stdio','--mode','agent','--workspace',root]);const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]();const id=crypto.randomUUID();const send=(v:object)=>child.stdin.write(JSON.stringify({v:1,id,...v})+'\n');send({type:'invoke',name:'write_file',arguments:{path:'x',content:'unapproved',approved:true}});const challenge=JSON.parse((await lines.next()).value!);assert.equal(challenge.type,'approval');send({type:'decision',ticket:'wrong',approved:true});assert.equal(JSON.parse((await lines.next()).value!).type,'error');child.stdin.end();assert.ok(!existsSync(join(root,'x')))
})
test('foreground and background jobs cancel promptly, isolate sessions and do not inherit secrets',async t=>{
 const {env,call,ctrl,jobs}=fixture(t);process.env.KINOWEFT_TEST_SECRET='must-not-leak';t.after(()=>{delete process.env.KINOWEFT_TEST_SECRET});const run=(s:string,background=false)=>call('run_command',{program:process.execPath,args:['-e',s],background})
 const out=await run('console.log(process.env.KINOWEFT_TEST_SECRET||"clean")');assert.match(out.result,/clean/);assert.doesNotMatch(out.result,/must-not-leak/)
 await run('setTimeout(()=>{},60000)',true);assert.equal(jobs.list('other').length,0);const started=jobs.list(env.session)[0];assert.equal(started.state,'running');jobs.stop(started.id,env.session);assert.equal(jobs.list(env.session)[0].state,'stopped');const p=run('setTimeout(()=>{},60000)');await wait(180);ctrl.abort();await assert.rejects(p,/停止/)
})
test('real CLI runs a configured stdio MCP server and plugin, with explicit approval',async t=>{
 const {env,root,call}=fixture(t);mkdirSync(join(root,'.kinoweft'));const mcp=`const rl=require('node:readline').createInterface({input:process.stdin});rl.on('line',s=>{const v=JSON.parse(s);if(v.id)console.log(JSON.stringify({id:v.id,jsonrpc:'2.0',result:v.id===1?{}:{ok:v.params.arguments.value}}))})`
 writeFileSync(join(root,'.kinoweft','tools.json'),JSON.stringify({mcpServers:{local:{command:process.execPath,args:['-e',mcp]}},plugin:{echo:{program:process.execPath,args:['-e','console.log(process.argv[1])']}}}));env.configured=['mcp:local','plugin:echo'];let count=0;env.approve=async a=>{assert.equal(a.kind,'external');count++;return {approved:true}}
 assert.match((await call('mcp',{server:'local',tool:'ping',input:{value:42}})).result,/42/);assert.match((await call('plugin',{server:'echo',input:{ok:123}})).result,/123/);assert.equal(count,2)
})
function stream(events:unknown[]){const bytes=new TextEncoder().encode(events.map(v=>'data: '+JSON.stringify(v)+'\r\n\r\n').join(''));return new Response(new ReadableStream({start(ctrl){for(let i=0;i<bytes.length;i+=3)ctrl.enqueue(bytes.slice(i,i+3));ctrl.close()}}),{headers:{'content-type':'text/event-stream'}})}
test('KW1 fragmented SSE → Rust CLI read → tool continuation → model switch without leaking a provider signature',async t=>{
 const {db,env,root,session}=fixture(t);writeFileSync(join(root,'a.ts'),'const 结果=42\n');let step=0;let approvals=0;env.approve=async a=>{assert.equal(a.kind,'read');approvals++;return {approved:true}}
 const transport=new Network({async request(path:string,body:any){assert.equal(path,'/api/v1/chat');assert.equal(body.effort,'high');assert.equal(body.model,'mock');const start={type:'start',request_id:body.request_id,model:body.model};if(!step++)return stream([start,{type:'tool_call',name:'read_file',arguments:{path:'a.ts'},signature:'localSig',id:'call-1'},{type:'done',reason:'tools'}]);assert.equal(body.messages.at(-1).tool_call_id,'call-1');assert.match(body.messages.at(-1).content,/结果=42/);assert.equal(body.messages.at(-2).tool_calls[0].signature,'localSig');return stream([start,{type:'delta',text:'答案是42'},{type:'usage',input_tokens:9,output_tokens:8,reasoning_tokens:2,points:.1,wallet:'paid'},{type:'done',reason:'stop'}])}} as any)
 let output='';await runTurn({session,model,history:db,env,signal:env.signal,steps:3,transport,prompt:{text:'read',model:modelKey(model),mode:'agent',effort:'high',attachments:[]},hooks:{phase(){},save(){},omitted(){},delta(v){output+=v}}});assert.equal(approvals,1);assert.equal(output,'答案是42');assert.equal(step,2);const entries=db.load(session.id).entries;assert.equal(entries.at(-1)?.usage?.reasoning_tokens,2);assert.equal(entries.at(-1)?.effort,'high');assert.doesNotMatch(JSON.stringify(transcript(entries,{...model,id:'other'},true)),/localSig/);assert.match(JSON.stringify(transcript(entries,{...model,id:'other',tools:false},false)),/结果=42/);assert.equal(entries[1].message.tool_calls![0].signature,'localSig')
})
test('invalid or partial streams never run tools and effort defaults remain provider-controlled',async()=>{
 const req={model,messages:[],tools:[],limit:200,effort:'default' as const},s=new AbortController().signal;const start={type:'start',request_id:'id',model:model.id};for(const events of [[{...start,model:'other'}],[start,{type:'delta',text:'x'}],[start,{type:'tool_call',name:'run_command',arguments:{},id:'x'}]])await assert.rejects(decode(stream(events),req,'id',s,()=>{}));assert.equal(cloudBody(req,'id').effort,undefined);assert.equal(effortFor(model,'max'),'default');assert.equal(effortFor(model,'high'),'high');for(const url of ['http://external.test','https://u@external.test','https://example.test/v1','file:///tmp/x'])assert.throws(()=>endpoint(url))
})
test('workspace/account separation, archived search, immutable branch, conflicting writers',t=>{
 const {dir,db,session}=fixture(t);const other=new History(dir,'another-user');t.after(()=>other.close());assert.throws(()=>other.load(session.id));const stale=db.load(session.id);session.title='abc';db.save(session);assert.throws(()=>db.save(stale));const copy=branch(session);db.save(copy);assert.equal(db.search('abc').length,2);copy.archived=true;db.save(copy);assert.equal(db.search('',true)[0].parent,session.id);assert.equal(other.search('abc').length,0)
})

import {discoverProject,definitionAttachment,projectRule,runHooks} from '../src/project.ts'
import {Delegation} from '../src/delegation.ts'
test('rules, skills, commands and private workspace memory load only from the selected scope',async t=>{
 const {dir,root,db,call,env}=fixture(t)
 for(const p of ['.claude/commands','.claude/agents','.claude/skills/release','.kinoweft/skills/manual','.kinoweft/rules'])mkdirSync(join(root,p),{recursive:true})
 writeFileSync(join(root,'AGENTS.md'),'Run tests first.')
 writeFileSync(join(root,'.kinoweft/rules/tests.md'),'API_KEY=private-value')
 writeFileSync(join(root,'.claude/agents/reviewer.md'),'---\ndescription: Checks diffs\n---\nReview changes.')
 writeFileSync(join(root,'.claude/commands/release.md'),'---\ndescription: Deploy preview\n---\nReview $ARGUMENTS')
 writeFileSync(join(root,'.claude/skills/release/SKILL.md'),'Prepare notes.')
 writeFileSync(join(root,'.kinoweft/skills/manual/SKILL.md'),'---\ndisable-model-invocation: true\n---\nManual only.')
 if(process.platform!=='win32')symlinkSync(join(root,'AGENTS.md'),join(root,'CLAUDE.md'))
 const {info}=await discoverProject(root);assert.deepEqual(info.rules,['AGENTS.md','.kinoweft/rules/tests.md']);assert.equal(info.agents.at(-1)?.description,'Checks diffs')
 assert.doesNotMatch((await projectRule(root,info.rules[1],info)).body,/private-value/);await assert.rejects(projectRule(root,'private.md',info))
 assert.equal((await definitionAttachment(root,info.commands[0],'command','$&123')).body,'Review $&123');assert.equal(info.skills[0].userOnly,true)
 env.skills=info.skills.filter(v=>!v.userOnly).map(v=>v.name);assert.match((await call('skill',{name:'release'})).result,/Prepare notes/);await assert.rejects(call('skill',{name:'manual'}))
 db.remember('Personal memory');const other=new History(dir,'second');assert.equal(other.memory(),'');other.close();assert.equal(db.memory(),'Personal memory');db.remember('');assert.equal(db.memory(),'')
})
test('regex search, glob, notebook insertion and rollback run inside the bundled CLI',async t=>{
 const {root,call,env}=fixture(t);mkdirSync(join(root,'src'));writeFileSync(join(root,'src/sub.rs'),'fn my_code() {}');writeFileSync(join(root,'.env'),'private');writeFileSync(join(root,'skip.js'),'fn my_code() {}')
 assert.equal((await call('glob',{path:'.',pattern:'**/*.rs'})).result,'src/sub.rs');assert.equal((await call('search',{path:'.',query:'^FN .+code',ignore_case:true,regex:true,pattern:'**/*.rs'})).result,'src/sub.rs:1  fn my_code() {}')
 const file=join(root,'example.ipynb');const original=JSON.stringify({cells:[],metadata:{},nbformat:4,nbformat_minor:5});writeFileSync(file,original)
 let count=0;env.mode='edits';env.approve=async a=>{count++;assert.equal(a.hunks,undefined);return {approved:true}}
 await call('edit_notebook',{path:'example.ipynb',index:1,action:'insert',cell_type:'code',source:'print(1)'})
 assert.equal(count,1);assert.match((await call('read_notebook',{path:'example.ipynb'})).result,/print\(1\)/);assert.equal(JSON.parse(readFileSync(file,'utf8')).cells.length,1)
 const e=env.history.edits(env.session)[0];await env.jobs.invoke({...env,name:'restore',restore:true,args:{path:e.path,expected:e.after,value:e.before,mode:e.mode},confirm:async()=>({})});assert.equal(readFileSync(file,'utf8'),original)
})
test('hooks need their own confirmation, honor mode, receive only metadata and block on nonzero exit',async t=>{
 const {root,env}=fixture(t);mkdirSync(join(root,'.kinoweft'));const dest=join(root,'stamp')
 writeFileSync(join(root,'.kinoweft/tools.json'),JSON.stringify({hooks:[{event:'PreToolUse',tool:'edit_file',program:process.execPath,args:['-e',`require('fs').writeFileSync('stamp',process.argv.slice(1).join('/'))`,'$EVENT','$TOOL']},{event:'Stop',program:process.execPath,args:['-e','process.exit(2)']}]}))
 const project=await discoverProject(root);env.hooks=project.hooks;assert.equal(project.hooks.length,2)
 env.mode='plan';await runHooks(env,'PreToolUse','edit_file');assert.ok(!existsSync(dest))
 env.mode='agent';env.approve=async()=>({approved:false});await assert.rejects(runHooks(env,'PreToolUse','edit_file'),/拒绝/);assert.ok(!existsSync(dest))
 env.approve=async()=>({approved:true});await runHooks(env,'PreToolUse','edit_file');assert.equal(readFileSync(dest,'utf8'),'PreToolUse/edit_file');await assert.rejects(runHooks(env,'Stop'),/未通过/)
})
test('running command can detach, survive parent cancellation, then stop only in its original session',async t=>{
 const {jobs,env,ctrl,call}=fixture(t);const promise=call('run_command',{program:process.execPath,args:['-e','setTimeout(()=>{},30000)']})
 for(let i=0;!jobs.list(env.session)[0]&&i<100;i++)await wait(15)
 const job=jobs.list(env.session)[0];assert.equal(job.canDetach,true);assert.equal(jobs.detach(job.id,'wrong'),false);assert.equal(jobs.detach(job.id,env.session),true);assert.match((await promise).result,/后台任务/)
 ctrl.abort();await wait(60);assert.equal(jobs.list(env.session)[0].state,'running');jobs.stop(job.id,env.session);assert.equal(jobs.list(env.session)[0].state,'stopped')
})
test('delegation isolates the child transcript, applies plan restrictions and refuses recursive delegation',async t=>{
 const {session,db,env,jobs,root}=fixture(t);const registry=new Delegation();let child!:Conversation,observed=false
 session.disabledTools=['mcp:hidden']
 const prompt='review the code';const svc:any={history:db,jobs,root,trusted:true,skills:[],configured:[],guard:()=>{},models:[model],maxSteps:2,finished(){},updated(c:Conversation){registry.update(c)},transport:{chat:async(r:any)=>{observed=true;assert.ok(r.messages.at(-1).content.includes(prompt));assert.equal(r.tools.find((t:any)=>t.name==='write_file'||t.name==='delegate'),undefined);return {calls:[],text:'Reviewed',truncated:false}}}}
 const parent=new Conversation(session,svc);const agents=(await discoverProject(root)).info.agents;env.mode='plan';env.modelKey=session.model
 const start=(name:string)=>registry.start(parent,env,{agent:name,prompt},[model],agents,s=>child=new Conversation(s,svc))
 await assert.rejects(start('implement'),/不能委派/);env.approve=async()=>({approved:false});await assert.rejects(start('review'),/拒绝/);assert.equal(observed,false)
 env.approve=async()=>({approved:true});const result=await start('review');assert.match(result,/Reviewed/);assert.equal(child.session.parent,session.id);assert.equal(0,parent.session.entries.length);assert.equal(registry.list(session.id)[0].state,'done');assert.equal(db.load(child.session.id).entries.length,2)
 const job=registry.list(session.id)[0]
 assert.throws(()=>registry.transcript('other',job.id),/子任务/)
 assert.deepEqual(registry.transcript(session.id,job.id).rows.map(r=>r.text),[prompt,'Reviewed'])
 assert.deepEqual(child.session.disabledTools,['mcp:hidden']);assert.notEqual(child.session.disabledTools,session.disabledTools)
 await assert.rejects(registry.start(child,env,{agent:'review',prompt},[model],agents,s=>new Conversation(s,svc)),/再创建/);registry.clear()
})
test('multiple tabs serialize all requests because any model may debit the paid wallet',async()=>{
 let count=0,peak=0
 const network=new Network({async request(_path:string,body:Record<string,unknown>){count++;peak=Math.max(peak,count);await wait(30);count--;return new Response([{type:'start',model:body.model,request_id:body.request_id},{type:'delta',text:'ok'},{type:'done',reason:'stop'}].map(e=>'data: '+JSON.stringify(e)+'\n\n').join(''),{headers:{'content-type':'text/event-stream'}})}} as any)
 const send=(free=false)=>network.chat({model:{...model,free},messages:[],tools:[],effort:'default',limit:10},new AbortController().signal,()=>{})
 await Promise.all([send(),send(),send()]);assert.equal(peak,1);await Promise.all([send(),send(true)]);assert.equal(peak,1)
})

test('parallel parent and child requests share one fixed-point spending cap',async()=>{
  const {withBudget}=await import('../src/protocol.ts')
  const seen:number[]=[]
  const transport=withBudget({async chat(request){seen.push(request.maxPoints!);await Promise.resolve();return {text:'ok',calls:[],truncated:false,usage:{input_tokens:1,output_tokens:1,points:seen.length===1?0.1:0.2,wallet:'paid'}}}},0.3)
  const ask=()=>transport.chat({} as any,new AbortController().signal,()=>{})
  await Promise.all([ask(),ask()]);await assert.rejects(ask(),/积分上限/);assert.deepEqual(seen,[0.3,0.2]);
  const uncertain=withBudget({async chat(){throw new Error('interrupted')}},1)
  const send=()=>uncertain.chat({} as any,new AbortController().signal,()=>{})
  await assert.rejects(send(),/interrupted/);await assert.rejects(send(),/未确认/)
})
test('model rejection is saved with the failed response but never exposes provider details',async t=>{
 const {db,env,session}=fixture(t)
 const transport=new Network({async request(_path:string,body:any){return stream([{type:'start',request_id:body.request_id,model:body.model},{type:'error',code:'model_unsupported',detail:'private upstream'}])}} as any)
 await assert.rejects(runTurn({session,model,history:db,env,signal:env.signal,steps:1,transport,prompt:{text:'检查',model:modelKey(model),mode:'agent',effort:'default',attachments:[]},hooks:{phase(){},save(){},omitted(){},delta(){}}}),/更换模型/)
 const saved=db.load(session.id).entries.at(-1)!;assert.equal(saved.modelUnavailable,true);assert.doesNotMatch(JSON.stringify(saved),/private upstream/)
})

test('side questions use conversation context with no tools, isolated drafts, cancellation and history',async t=>{
 const {session,db,jobs}=fixture(t)
 const meta={mode:'agent' as const,model:session.model,modelName:model.name,time:1,turn:'t'}
 session.entries=[{...meta,id:'one',message:{role:'user',content:'original'}},{...meta,id:'two',message:{role:'assistant',content:'first reply'}}]
 db.save(session)
 const requests:any[]=[],signals:AbortSignal[]=[]
 const svc:any={history:db,models:[model],jobs,updated(){},finished(){},transport:{async chat(r:any,signal:AbortSignal,delta:(v:string)=>void){
  requests.push(r);signals.push(signal);delta('part')
  if(requests.length===1)await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}))
  return {text:signal.aborted?'late response':'side response',calls:[]}
 }}}
 const c=new Conversation(session,svc);c.phase='streaming';c.stream='main';c.attach({kind:'text',label:'draft',body:'private draft',id:'file'})
 const first=c.askSide('explain');assert.equal(c.asking,true);assert.equal(c.sideThread[0].answer,'part')
 await c.askSide('another');await first
 assert.equal(signals[0].aborted,true);assert.equal(signals[1].aborted,false);assert.equal(c.asking,false)
 assert.deepEqual(requests[1].tools,[]);assert.deepEqual(requests[1].messages.slice(1).map((m:any)=>m.content),['original','first reply','another'])
 assert.equal(c.sideThread[0].error,'已取消');assert.equal(c.sideThread[1].answer,'side response');assert.equal(c.stream,'main');assert.equal(c.phase,'streaming')
 assert.equal(c.attachments.length,1);assert.equal(c.queue.length,0);assert.equal(session.entries.length,2);assert.equal(db.load(session.id).entries.length,2)
 c.stopSide(true);assert.equal(c.sideThread.length,0);c.dispose()
})

import {failureDetails,problemDetails,relevantProblems} from '../src/fixes.ts'
test('fix action selects matching diagnostics and reports codes, related files and dirty state',()=>{
 const range:any={start:{line:3,character:5},intersection:()=>true,isEqual:(v:any)=>v===range}
 const issue={severity:0,source:'ts',code:{value:100},message:'missing value',range,relatedInformation:[{location:{uri:'ref',range},message:'declared here'},{location:{uri:'excluded',range},message:'private note'}]}
 const matches=relevantProblems([{...issue,range:{...range,isEqual:()=>false}},{...issue,severity:2},issue] as any,range)
 assert.deepEqual(matches,[issue]);const detail=problemDetails('demo.ts',matches,true,u=>String(u)==='ref'?'types.ts':undefined)
 assert.match(detail,/未保存/);assert.match(detail,/demo.ts:4:6 \(ts 100\)/);assert.match(detail,/types.ts:4:6 declared here/);assert.doesNotMatch(detail,/private note/)
})
test('failed test attachments include diff output and redact sensitive test values',()=>{
 const detail=failureDetails({test:{label:'$(bug) parser'},message:{message:{value:'bad result'},expectedOutput:'expected',actualOutput:'password=private-text'}},'demo.test.ts:4')!
 assert.match(detail,/测试用例 parser/);assert.match(detail,/demo.test.ts:4/);assert.match(detail,/预期输出\nexpected/);assert.match(detail,/实际输出\npassword=\[已隐藏\]/);assert.doesNotMatch(detail,/private-text/);assert.equal(failureDetails({message:null}),undefined)
})

test('selected references resolve current file contents with workspace safeguards and no implicit reads', async t=>{
 const {root,ctrl}=fixture(t)
 const {fileAttachment,pickedFiles}=await import('../src/files.ts')
 const {inputMessage}=await import('../src/turn.ts')
 const reads:string[]=[]
 const read=(name:string)=>{reads.push(name);return fileAttachment(root,name,ctrl.signal,rel=>rel==='sum file.ts'?'unsaved version':undefined)}
 writeFileSync(join(root,'sum file.ts'),'on disk')
 writeFileSync(join(root,'.env'),'private')
 const text='explain @"sum file.ts" and @.env'
 assert.deepEqual(await pickedFiles(text,[],[],read),[])
 assert.deepEqual(await pickedFiles('removed',['sum file.ts'],[],read),[])
 assert.deepEqual(reads,[])
 const attachments=await pickedFiles(text,['sum file.ts','sum file.ts'],[],read)
 const message=inputMessage({text,attachments,mode:'ask',model:modelKey(model),effort:'default'},model)
 assert.match(message.content,/unsaved version/);assert.doesNotMatch(message.content,/on disk|private/)
 assert.deepEqual(reads,['sum file.ts'])
 await assert.rejects(pickedFiles(text,['.env'],[],read),/敏感/)
 await assert.rejects(pickedFiles('@../outside',['../outside'],[],read),/无效/)
})

test('only approved reads save the target, before the native CLI reads its bytes',async t=>{
 const {call,env,root}=fixture(t),file=join(root,'draft.ts');writeFileSync(file,'old')
 let saved=0
 env.saveTarget=async (name,signal)=>{assert.equal(name,'draft.ts');signal.throwIfAborted();saved++;writeFileSync(file,'unsaved buffer')}
 env.approve=async()=>({approved:false})
 await assert.rejects(call('read_file',{path:'draft.ts'}),/拒绝/)
 assert.equal(saved,0)
 env.approve=async()=>({approved:true})
 assert.match((await call('read_file',{path:'draft.ts'})).result,/unsaved buffer/)
 assert.equal(saved,1)
 env.saveTarget=async()=>{throw Error('save failed')}
 await assert.rejects(call('read_file',{path:'draft.ts'}),/save failed/)
 await assert.rejects(call('write_file',{path:'draft.ts',content:'overwrite'}),/save failed/)
 assert.equal(readFileSync(file,'utf8'),'unsaved buffer')
})
test('edits snapshot the saved buffer and delete never triggers autosave',async t=>{
 const {call,root,env}=fixture(t),file=join(root,'draft.txt');writeFileSync(file,'old')
 let saved=0
 env.saveTarget=async()=>{saved++;writeFileSync(file,'live text')}
 await call('edit_file',{path:'draft.txt',old_text:'live',new_text:'edited'})
 assert.equal(readFileSync(file,'utf8'),'edited text')
 assert.equal(env.history.edits(env.session)[0].before,'live text')
 env.approve=async()=>({approved:false})
 await assert.rejects(call('delete_file',{path:'draft.txt'}))
 assert.equal(saved,1)
})

test('command jobs retain the model call ID and total UTF-8 size after trimming output',async t=>{
 const {env,jobs}=fixture(t)
 await invoke({id:'model-call',name:'run_command',arguments:{program:process.execPath,args:['-e',"process.stdout.write('字'.repeat(25000))"]}},env)
 const [job]=jobs.list(env.session)
 assert.notEqual(job.id,'model-call');assert.equal(job.toolUseId,'model-call')
 assert.equal(job.totalBytes,75000);assert.equal(job.truncated,true);assert.ok(job.output.endsWith('字'))
})
