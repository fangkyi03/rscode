import {test,type TestContext} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
import {Conversation,type Services} from '../src/session.ts'
import {History,newSession} from '../src/history.ts'
import {Jobs,bundledCli} from '../src/processes.ts'
import type {Request,ResponseTurn,Transport} from '../src/protocol.ts'
import {modelKey,type Model,type Mode,type Prompt} from '../src/types.ts'
const model:Model={id:'model-a',name:'First',source:'cloud',context:64000,max_output:8192,efforts:['low','high'],provider:'fixture',tools:true,vision:true,free:false,input_price:1,output_price:1,cache_price:1}
const other={...model,id:'model-b',name:'Next'}
const prompt=(text:string,mode:Mode='agent'):Prompt=>({text,mode,model:modelKey(model),effort:'low',attachments:[]})
const result=(text='done'):ResponseTurn=>({text,calls:[],truncated:false})
function setup(t:TestContext,respond?:Transport['chat']){
 const root=mkdtempSync(join(tmpdir(),'kw-flow-')),history=new History(root,'local'),session=newSession(modelKey(model),'agent'),jobs=new Jobs(bundledCli(resolve(import.meta.dirname,'../.cache/test')))
 const requests:Request[]=[],previews:string[]=[]
 const services:Services={history,jobs,root,trusted:true,skills:[],configured:[],models:[model,other],maxSteps:6,guard(){},editor(){return ''},updated(){},finished(){},
   review(_r,review){previews.push(review.id)},
   transport:{async chat(...args){requests.push(args[0]);return respond?respond(...args):result()}}}
 const run=new Conversation(session,services)
 t.after(()=>{run.dispose();history.close();rmSync(root,{force:true,recursive:true})})
 return {root,history,session,run,services,requests,previews}
}
async function until(check:()=>boolean){for(let i=0;i<160;i++){if(check())return;await wait(10)}assert.fail('The expected interaction did not occur')}

test('a completed plan opens automatically, survives reload, accepts anchored feedback and gates the queue until approval',async t=>{
 let counter=0
 const {run,session,history,previews,requests}=setup(t,async()=>result(['# 修复\n改 A\n改 B','# 修复\n只改 A','执行完成','队列完成'][counter++]))
 const initial=run.submit(prompt('修复','plan'));run.submit(prompt('再测试'))
 await initial;const first=session.entries.at(-1)!
 assert.equal(requests.length,1);assert.equal(first.message.content,'# 修复\n改 A\n改 B');assert.deepEqual(previews,[first.id]);assert.equal(history.load(session.id).plan?.id,first.id)
 assert.equal(run.queue.length,1);run.resume();assert.equal(requests.length,1)
 assert.throws(()=>run.planComment('stale',3,3,'不要改'),/计划/)
 assert.throws(()=>run.planComment(first.id,3,5,'不要改'),/行/)
 run.planComment(first.id,3,3,'不要改 B');assert.equal(history.load(session.id).plan?.comments[0].start,3)
 await run.reviewPlan(first.id,'feedback','只做最小修改')
 assert.match(requests[1].messages.at(-1)!.content,/不要改 B/);assert.match(requests[1].messages.at(-1)!.content,/只做最小修改/)
 assert.ok(!requests[1].tools.some(t=>t.name==='write_file'));assert.equal(requests.length,2)
 const revised=session.entries.at(-1)!;assert.deepEqual(previews,[first.id,revised.id]);assert.equal(session.plan?.comments.length,0)
 assert.throws(()=>run.reviewPlan(first.id,'execute'),/计划/)
 session.model=modelKey(other);session.effort='high'
 await run.reviewPlan(revised.id,'execute');await until(()=>!run.running)
 assert.equal(requests[2].model.id,other.id);assert.equal(requests[2].effort,'high');assert.ok(requests[2].tools.some(t=>t.name==='write_file'))
 assert.ok(requests[2].messages.some(m=>m.content.includes('只改 A')));assert.equal(session.mode,'agent');assert.equal(history.load(session.id).plan,undefined)
 assert.equal(requests.length,4);assert.equal(requests.at(-1)!.messages.at(-1)!.content,'再测试')
})

test('interaction failures leave the current plan available and never send a queued task accidentally',async t=>{
 const {run,session,services,requests}=setup(t)
 const generation=run.submit(prompt('inspect','plan'));run.submit(prompt('not yet'))
 await generation;const id=session.entries.at(-1)!.id
 services.trusted=false;assert.throws(()=>run.reviewPlan(id,'execute'),/受信任/);assert.equal(session.plan?.id,id)
 services.trusted=true;services.models=[{...model,tools:false}];assert.throws(()=>run.reviewPlan(id,'execute'),/工具/)
 run.reviewPlan(id,'discuss');assert.equal(session.mode,'plan');assert.equal(requests.length,1);assert.ok(run.queuePaused)
})

test('edit, reorder and pause queued prompts without losing the original model or selection',async t=>{
 const {run,requests}=setup(t)
 const answer=run.submit(prompt('running'))
 const next=prompt('next');next.attachments.push({kind:'selection',id:'sel',label:'index.ts#1',body:'first'})
 run.submit(next);run.submit({...prompt('other'),model:modelKey(other),effort:'high'})
 next.attachments[0].body='changed after sending'
 const [a,b]=run.queue;run.pauseQueue();await answer;assert.equal(requests.length,1)
 run.editQueued(a.id,'corrected');run.moveQueued(b.id,-1);assert.throws(()=>run.moveQueued('gone',1),/队列/)
 run.resume();await until(()=>!run.running);assert.equal(requests.length,3)
 assert.equal(requests[1].model.id,other.id);assert.equal(requests[1].effort,'high');assert.equal(requests[1].messages.at(-1)?.content,'other')
 assert.match(requests[2].messages.at(-1)!.content,/corrected/);assert.match(requests[2].messages.at(-1)!.content,/first/);assert.doesNotMatch(requests[2].messages.at(-1)!.content,/changed after sending/)
})

const edit=(path:string,content:string):ResponseTurn=>({text:'',calls:[{name:'write_file',id:crypto.randomUUID(),arguments:{path,content}}],truncated:false})
test('an edit opens the native proposal before disk writes, rejection includes feedback and pauses later work',async t=>{
 let first=true;const {run,previews,requests,root}=setup(t,async()=>first?(first=false,edit('mod.txt','new')):result())
 writeFileSync(join(root,'mod.txt'),'old');const task=run.submit(prompt('update'));run.submit(prompt('queued'))
 await until(()=>!!run.pending);const p=run.pending!
 assert.throws(()=>run.sendQueuedNow(run.queue[0].id),/审批/)
 assert.equal(readFileSync(join(root,'mod.txt'),'utf8'),'old');assert.equal(p.kind,'edit');assert.deepEqual(previews,[p.id]);assert.equal(p.proposal?.after,'new')
 assert.throws(()=>run.choose('stale',{approved:true}),/已结束/);run.choose(p.id,{approved:false,note:'保留原内容'});await task
 assert.equal(readFileSync(join(root,'mod.txt'),'utf8'),'old');assert.match(requests[1].messages.at(-1)!.content,/保留原内容/);assert.equal(requests.length,2);assert.ok(run.queuePaused)
})

for(const action of ['code','fork','both','session'] as const)test('rewind '+action+' preserves the expected code and history',async t=>{
 let index=0;const {run,session,root,history,services}=setup(t,async()=>++index===2?edit('file.txt','new'):result())
 const file=join(root,'file.txt');writeFileSync(file,'old');services.updated=r=>{const id=r.pending?.id;if(id)setImmediate(()=>{if(r.pending?.id===id)r.choose(id,{approved:true})})}
 await run.submit(prompt('before'));await run.submit(prompt('change'));const user=session.entries[2];const count=session.entries.length
 const next=await run.rewind(user.id,action)
 assert.equal(readFileSync(file,'utf8'),['code','both'].includes(action)?'old':'new')
 const original=history.load(session.id);assert.equal(original.entries.length,count);assert.equal(original.archived,action==='session')
 if(action==='code'){assert.equal(next,undefined);return}
 assert.ok(next);assert.equal(next.entries.length,2);assert.equal(next.entries[0].prompt,'before');assert.equal(history.load(next.id).entries.length,2)
 if(action==='session')assert.equal(next.title,session.title);else assert.equal(next.parent,session.id)
})

test('cancelling a rewind with code never creates a new session or archives the original',async t=>{
 let index=0;const {run,session,root,history}=setup(t,async()=>++index===1?edit('file.txt','new'):result())
 writeFileSync(join(root,'file.txt'),'old');const task=run.submit(prompt('change'));await until(()=>!!run.pending);run.choose(run.pending!.id,{approved:true});await task
 const rewind=run.rewind(session.entries[0].id,'both');await until(()=>!!run.pending);run.choose(run.pending!.id,{approved:false});assert.equal(await rewind,undefined)
 assert.equal(history.search().length,1);assert.equal(history.search('',true).length,0);assert.equal(readFileSync(join(root,'file.txt'),'utf8'),'new')
})

test('native diff syncs subset selection and manual changes, refusing stale approval versions',async t=>{
 const before=Array.from({length:28},(_,i)=>'line '+i+'\n').join(''),after=before.replace('line 2\n','first\nadded\n').replace('line 25\n','second\n')
 let first=true;const {run,root,history,session}=setup(t,async()=>first?(first=false,edit('two.txt',after)):result())
 const file=join(root,'two.txt');writeFileSync(file,before);const task=run.submit(prompt('change 2 things'))
 await until(()=>!!run.pending);const id=run.pending!.id
 assert.equal(run.changeAt(id,2,false).after,before.replace('line 25\n','second\n'))
 assert.deepEqual(run.pending?.selected,[1]);assert.deepEqual(run.pending?.decided,[0]);assert.equal(readFileSync(file,'utf8'),before)
 assert.throws(()=>run.choose(id,{approved:true,revision:0}),/预览已变化/)
 const manual=before.replace('line 25\n','my version\n');run.rewriteEdit(id,manual)
 assert.match(run.pending!.diff!,/my version/);assert.doesNotMatch(run.pending!.diff!,/first/);assert.ok(run.pending?.modified)
 assert.equal(run.pending?.proposal?.after,after,'model proposal stays immutable');assert.throws(()=>run.rewriteEdit('other',manual),/审批/)
 run.choose(id,{approved:true,revision:run.pending!.revision});await task
 assert.equal(readFileSync(file,'utf8'),manual);assert.equal(history.edits(session.id)[0].after,manual)
 await run.submit(prompt('follow up'));assert.throws(()=>run.rewriteEdit(id,after),/审批/)
})
test('rejecting every native hunk blocks acceptance until a reset, and cancelling a modified preview discards all changes',async t=>{
 let first=true;const {run,root,history,session}=setup(t,async()=>first?(first=false,edit('index.txt','new')):result());const file=join(root,'index.txt');writeFileSync(file,'old')
 const task=run.submit(prompt('rename'));await until(()=>!!run.pending);const id=run.pending!.id
 assert.equal(run.selectEdit(id,[]).after,'old');assert.throws(()=>run.choose(id,{approved:true,revision:run.pending!.revision}),/未选择/)
 assert.equal(run.resetEdit(id).after,'new');run.rewriteEdit(id,'customized');run.choose(id,{approved:false});await task
 assert.equal(readFileSync(file,'utf8'),'old');assert.deepEqual(history.edits(session.id),[])
})

test('a trusted project reads an ordinary file in a fresh conversation and after restoring a legacy ask session',async t=>{
 const {session,root,requests,services}=setup(t)
 const first=newSession(modelKey(model));assert.equal(first.mode,'agent')
 for(const current of [first,{...session,mode:'ask' as const,revision:0,id:crypto.randomUUID()}]){
  const id=crypto.randomUUID();writeFileSync(join(root,'src.ts'),'export const answer = "'+id+'"')
  const run=new Conversation(current,services);assert.equal(run.session.mode,'agent');let step=0
  services.transport={async chat(req){requests.push(req);if(!step++)return {...result(''),calls:[{id:'read',name:'read_file',arguments:{path:'src.ts'}}]};return result(req.messages.at(-1)!.content)}}
  const task=run.submit(prompt('请读取 src.ts 并告诉我 answer 的值',run.session.mode));await until(()=>!!run.pending||!run.running)
  assert.equal(run.pending,undefined);await task;assert.ok(requests.at(-2)?.tools.some(t=>t.name==='read_file'));assert.doesNotMatch(requests.at(-2)!.messages[0].content,/cannot run tools/);assert.ok(run.session.entries.at(-1)?.message.content.includes(id));run.dispose()
 }
})
test('workspace read access does not preapprove a write, a terminal command, or a request for terminal text',async t=>{
 const {run,root,services}=setup(t);writeFileSync(join(root,'file.txt'),'original')
 for(const [name,args,kind] of [['write_file',{path:'file.txt',content:'changed'},'edit'],['run_command',{program:'echo',args:['test']},'command'],['terminal_output',{},'read']] as const){
  let step=0;services.transport={async chat(){return step++?result():{...result(''),calls:[{id:crypto.randomUUID(),name,arguments:args}]}}}
  const task=run.submit(prompt('check'));await until(()=>!!run.pending||!run.running);assert.equal(run.pending?.kind,kind);run.choose(run.pending!.id,{approved:false});await task;assert.equal(readFileSync(join(root,'file.txt'),'utf8'),'original')
 }
})
test('allow edits applies to this session, including later calls in the same turn, while protected files always prompt',async t=>{
 let step=0;const {run,root}=setup(t,async()=>{const path=['one.ts','two.ts','package.json'][step++];return path?{...result(''),calls:[{id:crypto.randomUUID(),name:'write_file',arguments:{path,content:'new'}}]}:result()})
 for(const name of ['one.ts','two.ts','package.json'])writeFileSync(join(root,name),'old')
 const task=run.submit(prompt('修改文件'));await until(()=>!!run.pending);assert.equal(run.pending?.path,'one.ts');assert.ok(run.pending?.canAcceptEdits);run.choose(run.pending!.id,{approved:true,acceptEdits:true,revision:0});await until(()=>!!run.pending);assert.equal(run.pending?.path,'package.json');assert.equal(run.pending?.canAcceptEdits,false);run.choose(run.pending!.id,{approved:false});await task
 assert.equal(run.session.mode,'edits');assert.equal(readFileSync(join(root,'two.ts'),'utf8'),'new');assert.equal(readFileSync(join(root,'package.json'),'utf8'),'old')
})
test('transcript search finds early bookmarks across pages, hides attachment bodies and navigates only user turns',async()=>{
 const {findMessages,adjacentPrompt,messagePage}=await import('../src/history.ts')
 const s=newSession();for(let i=0;i<225;i++)s.entries.push({id:`msg${i}`,time:i,model:'a',modelName:'A',mode:'agent',message:{role:i%2?'assistant':'user',content:`Item ${i} secret`},prompt:i%2?undefined:`Q ${i}`,turn:`turn${i}`,bookmark:i===1})
 const bookmarks=findMessages(s.entries,'',true);assert.equal(bookmarks.items[0].id,'msg1');assert.equal(bookmarks.items.length,1)
 const found=findMessages(s.entries,'q 2',false);assert.equal(found.items.at(-1)?.id,'msg2');assert.ok(!found.items.at(-1)?.text.includes('secret'))
 assert.equal(findMessages(s.entries,'secret',false).items.length,50);assert.equal(findMessages(s.entries,'secret',false,100).items.length,12)
 assert.equal(adjacentPrompt(s.entries,'msg2',-1)?.id,'msg0');assert.equal(adjacentPrompt(s.entries,'msg2',1)?.id,'msg4');assert.equal(adjacentPrompt(s.entries,'msg0',-1),undefined)
 const page=messagePage(s.entries,1);assert.ok(page.rows.some(r=>r.id==='msg1'));assert.ok(page.rows.length<=60);assert.ok(page.later);assert.equal(messagePage(s.entries).rows.at(-1)?.id,'msg224')
})
test('maximum effort stays in the selected conversation and does not become a new model preference',async()=>{
 const {preferredEffort}=await import('../src/types.ts');const maxModel={...model,efforts:[...model.efforts!,'max' as const]};assert.equal(preferredEffort(maxModel,'max','low'),'low');assert.equal(preferredEffort(maxModel,'high','low'),'high');assert.equal(preferredEffort(maxModel,'max','max'),'default');assert.equal(preferredEffort(maxModel,undefined,'high'),'high')
})

test('session totals keep CNY and daily credits separate when a model changes wallet',async()=>{
  const {sessionUsage}=await import('../src/turn.ts')
  const {usageAmount}=await import('../src/types.ts')
  const entries=[['free',23],['paid',0.1],['paid',0.2]].map(([wallet,points])=>({usage:{wallet,points,input_tokens:1,output_tokens:2}})) as import('../src/types.ts').Entry[]
  assert.equal(usageAmount(entries[0].usage!),'23 积分')
  assert.equal(usageAmount(entries[1].usage!),'¥0.1')
  assert.deepEqual(sessionUsage(entries),{free:23,paid:0.3,input_tokens:3,output_tokens:6,reasoning_tokens:0})
})

test('accepting a plan with edits enabled only changes permissions at execution',async t=>{
 const {run,session,requests}=setup(t)
 await run.submit(prompt('plan only','plan'))
 const id=session.plan!.id
 assert.equal(session.mode,'plan')
 assert.throws(()=>run.reviewPlan('stale','execute','',true),/计划/)
 assert.equal(session.mode,'plan')
 await run.reviewPlan(id,'execute','',true)
 assert.equal(session.mode,'edits');assert.equal(requests.length,2)
 assert.ok(requests[1].tools.some(tool=>tool.name==='edit_file'))
})

test('clarification waits for explicit answers, normalizes choices and resumes the same model with one tool result',async t=>{
 let step=0
 const {run,requests}=setup(t,async()=>step++?result():{...result(''),calls:[{id:'ask',name:'ask_user',arguments:{question:'支持的语言？',choices:[' 中文 ','英文','中文',false,'  '],multi_select:true}}]})
 const task=run.submit(prompt('实现多语言'))
 await until(()=>!!run.pending)
 const schema=requests[0].tools.find(item=>item.name==='ask_user')!.parameters
 assert.deepEqual((schema.properties as Record<string,unknown>).multi_select,{type:'boolean'})
 assert.equal(run.pending?.multiSelect,true);assert.deepEqual(run.pending?.choices,['中文','英文'])
 assert.equal(requests.length,1);const id=run.pending!.id
 run.choose(id,{approved:true,note:'中文, 英文, 日语'});assert.throws(()=>run.choose(id,{approved:true,note:'重复'}),/已结束/)
 await task;assert.equal(requests.length,2);assert.equal(requests[1].messages.at(-1)?.role,'tool');assert.equal(requests[1].messages.at(-1)?.content,'中文, 英文, 日语')
})

test('session restrictions remove external calls, hooks and delegates even when an upstream requests them',async t=>{
 const {run,session,services,requests,history}=setup(t,async()=>({text:'',calls:[{id:'blocked',name:'run_command',arguments:{program:'echo',args:['blocked']}}],truncated:false}))
 services.configured=['mcp:test','plugin:test']
 services.enhance=(_,env)=>{
   env.agents=['review'];env.delegate=async()=>assert.fail('unexpected delegation')
   env.hooks=[{event:'UserPromptSubmit',program:'echo',args:['blocked']}]
 }
 session.blockCommands=true;session.outputStyle='concise'
 const task=run.submit(prompt('check restrictions'))
 await until(()=>!!run.pending||requests.length>0)
 assert.equal(run.pending,undefined);await task
 assert.match(run.error,/不在当前模式/)
 assert.equal(requests.length,1)
 const names=requests[0].tools.map(tool=>tool.name)
 assert.ok(names.includes('read_file'))
 for(const name of ['mcp','plugin','delegate','run_command'])assert.ok(!names.includes(name))
 assert.match(requests[0].messages[0].content,/Keep answers concise/)
 assert.doesNotMatch(requests[0].messages[0].content,/mcp:test|plugin:test|Available subagents/)
 const saved=history.load(session.id)
 assert.equal(saved.blockCommands,true);assert.equal(saved.outputStyle,'concise')
})

test('fork checkpoints keep tool batches intact and inherit restrictions without mutating the source',async t=>{
 const {forkAt}=await import('../src/history.ts')
 const {run,session,history}=setup(t)
 session.blockCommands=true;session.outputStyle='explanatory'
 await run.submit(prompt('fork me','edits'))
 const last=session.entries.at(-1)!
 session.entries.push({...last,id:'tool',message:{role:'tool',name:'read_file',content:'ok'}},{...last,id:'later'})
 const child=forkAt(session,last.id,true)
 assert.equal(child.mode,'agent');assert.equal(session.mode,'edits');assert.equal(child.parent,session.id)
 assert.equal(child.entries.at(-1)?.id,'tool');assert.equal(child.entries.length,3)
 history.save(child);const copy=history.load(child.id)
 assert.equal(copy.outputStyle,'explanatory');assert.equal(copy.blockCommands,true)
 assert.throws(()=>forkAt(session,'stale',false),/找不到/)
})

test('memory updates use a matching snapshot and recover after conflicts',t=>{
 const {root,history}=setup(t);const second=new History(root,'local');t.after(()=>second.close())
 history.remember('old','');second.remember('new','old')
 assert.throws(()=>history.remember('overwrite','old'),/其他|另一个窗口/)
 assert.equal(history.memory(),'new');history.remember('','new');assert.equal(second.memory(),'')
})

test('a live message keeps its UUID and a rewind preview is read-only, scoped and conflict checked',async t=>{
 let n=0
 const {run,services,history,session,root}=setup(t,async()=>++n===1?edit('file.txt','one\ntwo\n'):result())
 const file=join(root,'file.txt'),id=crypto.randomUUID()
 writeFileSync(file,'old\n')
 const task=run.submit({...prompt('change'),messageId:id})
 await until(()=>!!run.pending);run.choose(run.pending!.id,{approved:true});await task
 assert.equal(session.entries[0].id,id)
 assert.throws(()=>run.submit({...prompt('repeat'),messageId:id}),/已发送/)
 assert.throws(()=>run.submit({...prompt('invalid'),messageId:'bad'}),/无效/)
 const journal=history.edits(session.id),preview=await run.rewindFiles(id)
 assert.equal(preview.canRewind,true);assert.ok(preview.checkpoint)
 assert.deepEqual(preview.filesChanged,['file.txt']);assert.equal(preview.deletions,2);assert.equal(preview.insertions,1)
 assert.deepEqual(history.edits(session.id),journal);assert.equal(readFileSync(file,'utf8'),'one\ntwo\n');assert.equal(run.pending,undefined)
 await assert.rejects(run.rewindFiles(session.entries[1].id),/提问/)
 await assert.rejects(run.rewindFiles(id,'stale'),/检查点/)
 const foreign=new Conversation(newSession(modelKey(model)),services)
 await assert.rejects(foreign.rewindFiles(id,preview.checkpoint),/提问/);foreign.dispose()
 writeFileSync(file,'external');await assert.rejects(run.rewindFiles(id),/已被修改/)
 await assert.rejects(run.rewindFiles(id,preview.checkpoint),/已被修改/);assert.equal(readFileSync(file,'utf8'),'external')
 writeFileSync(file,'one\ntwo\n')
 const cancel=run.rewindFiles(id,preview.checkpoint);await until(()=>!!run.pending);run.choose(run.pending!.id,{approved:false});await assert.rejects(cancel,/取消/)
 assert.deepEqual(history.edits(session.id),journal)
 const restore=run.rewindFiles(id,preview.checkpoint);await until(()=>!!run.pending);run.choose(run.pending!.id,{approved:true});await restore
 assert.equal(readFileSync(file,'utf8'),'old\n');assert.equal((await run.rewindFiles(id)).canRewind,false)
 await assert.rejects(run.rewindFiles(id,preview.checkpoint),/检查点/)
})

test('rewind list pages by immutable user ID without leaking attachments or synthetic summary turns',async()=>{
 const {rewindPoints}=await import('../src/history.ts')
 const entries=Array.from({length:105},(_,i)=>({time:i,id:String(i),turn:String(i),mode:'agent' as const,model:'fixture',modelName:'fixture',message:{role:i%2?'assistant' as const:'user' as const,content:'attached data'},prompt:i===0?'':'question'+i,labels:['code.ts'],compact:i===4}))
 const first=rewindPoints(entries);assert.equal(first.more,true);assert.equal(first.points.length,40)
 entries.push({...entries[0],id:'new'})
 const second=rewindPoints(entries,first.points.at(-1)!.id);assert.equal(second.more,false)
 const points=[...first.points,...second.points];assert.equal(new Set(points.map(p=>p.id)).size,52)
 assert.equal(points.at(-1)?.text,'code.ts');assert.ok(!points.some(p=>p.id==='4'||p.id==='new'||p.text.includes('attached data')))
 assert.throws(()=>rewindPoints(entries,'missing'),/失效/)
})

test('session tool controls exclude hidden names and reject guessed calls, forks inherit independent settings',async t=>{
 const {setToolEnabled}=await import('../src/external.ts')
 const {branch,compact}=await import('../src/history.ts')
 let first=true
 const {run,session,history,services,requests}=setup(t,async()=>{
   if(!first)return result()
   first=false
   return {...result(''),calls:[{name:'mcp',id:'guess',arguments:{server:'hidden',tool:'query',input:{}}}]}
 })
 const names=services.configured=['mcp:hidden','mcp:public','plugin:extra']
 assert.throws(()=>setToolEnabled(session,names,'mcp:fake',true))
 setToolEnabled(session,names,'mcp:hidden',false);setToolEnabled(session,names,'plugin:extra',false)
 await run.submit(prompt('list tools'))
 assert.match(requests[0].messages[0].content,/mcp:public/)
 assert.doesNotMatch(requests[0].messages[0].content,/mcp:hidden|plugin:extra/)
 assert.match(requests[1].messages.at(-1)!.content,/未配置此外部工具/)
 assert.ok(!requests[0].tools.some(t=>t.name==='plugin'))
 const saved=history.load(session.id)
 for(const copy of [branch(saved),compact(saved)]){
   assert.deepEqual(copy.disabledTools,['mcp:hidden','plugin:extra'])
   setToolEnabled(copy,names,'mcp:hidden',true);assert.equal(saved.disabledTools?.length,2)
 }
 setToolEnabled(session,names,'mcp:public',false);await run.submit(prompt('again'))
 assert.ok(!requests.at(-1)!.tools.some(t=>t.name==='mcp'))
})

test('manual MCP inspection uses one approved CLI process for every page, rejecting loops and late approval',async t=>{
 const {mkdirSync,existsSync}=await import('node:fs')
 const {discoverProject}=await import('../src/project.ts')
 const {run,root,services,session,requests}=setup(t)
 mkdirSync(join(root,'.kinoweft'))
 const config=join(root,'.kinoweft','tools.json'),marker=join(root,'started')
 const script=`require('node:fs').writeFileSync('started','1');
 require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
   const msg=JSON.parse(line);if(!msg.id)return
   const respond=result=>console.log(JSON.stringify({id:msg.id,jsonrpc:'2.0',result}))
   if(msg.id===1)return respond({})
   if(msg.method!=='tools/list')process.exit(2)
   if(process.argv[1]==='hang')return
   if(!msg.params.cursor||process.argv[1]==='loop')return respond({tools:[{name:'first',inputSchema:{extra:'x'.repeat(72000)}}],nextCursor:'next-page'})
   if(msg.params.cursor==='next-page')respond({tools:[{name:'second',description:'safe',private:'hidden'}]})
 })`
 const entry=(mode:string)=>({command:process.execPath,args:['-e',script,mode]})
 writeFileSync(config,JSON.stringify({mcpServers:{example:entry('pages'),loop:entry('loop'),hang:entry('hang')}}))
 const project=await discoverProject(root);services.configured=project.configured!
 assert.deepEqual(services.configured,['mcp:example','mcp:loop','mcp:hang'])
 assert.doesNotMatch(JSON.stringify(project.info),/next-page/)
 const inspect=(key:string,approve:(cmd:string)=>Promise<boolean>)=>run.inspection.inspect(session,key,services,()=>{},approve)
 await inspect('mcp:example',async()=>false);assert.equal(existsSync(marker),false)
 let approvals=0
 await inspect('mcp:example',async cmd=>{approvals++;assert.match(cmd,/node/);return true})
 assert.equal(approvals,1);assert.deepEqual(run.inspection.state?.tools,[{name:'first',description:''},{name:'second',description:'safe'}])
 await inspect('mcp:loop',async()=>true);assert.match(run.inspection.state?.reason||'',/分页标记重复/)
 let started=false
 const slow=inspect('mcp:hang',async()=>{started=true;return true});await until(()=>started);run.inspection.reset();await slow
 assert.equal(run.inspection.state,undefined)
 rmSync(marker);let accept!:(value:boolean)=>void
 const late=inspect('mcp:example',async()=>new Promise(resolve=>{accept=resolve}));await until(()=>!!accept)
 run.inspection.reset();accept(true);await late;assert.equal(existsSync(marker),false)
 session.disabledTools=['mcp:example'];await assert.rejects(inspect('mcp:example',async()=>true),/未启用/)
 session.mode='plan';await assert.rejects(inspect('mcp:loop',async()=>true),/当前模式/)
 assert.equal(requests.length,0);assert.equal(session.entries.length,0)
 writeFileSync(config,JSON.stringify({mcp:{broken:{args:['private argument']}}}))
 const bad=await discoverProject(root);assert.match(bad.info.configError||'',/配置无效/);assert.deepEqual(bad.configured,[])
 assert.doesNotMatch(JSON.stringify(bad),/private argument/)
})

test('send now waits for the interrupted turn and drains the original queue exactly once',async t=>{
 let calls=0
 const {run,requests}=setup(t,async(_request,signal)=>{
   if(calls++)return result()
   await new Promise<void>(resolve=>signal.addEventListener('abort',()=>resolve(),{once:true}))
   signal.throwIfAborted();return result()
 })
 const current=run.submit(prompt('running'));await until(()=>requests.length===1)
 const first={...prompt('first'),messageId:crypto.randomUUID()}
 run.submit(first);assert.throws(()=>run.submit(first),/已排队/)
 run.submit(prompt('second'));assert.throws(()=>run.sendQueuedNow('missing'),/已发送或移除/)
 run.sendQueuedNow(first.messageId);assert.throws(()=>run.sendQueuedNow(first.messageId),/等待停止/)
 await current;await until(()=>!run.running)
 assert.equal(run.error,'');assert.equal(run.queue.length,0)
 assert.deepEqual(requests.map(r=>r.messages.at(-1)?.content),['running','first','second'])
})
