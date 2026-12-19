import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mentionFilter } from '../src/mention-filter.ts'
import { saveToolTarget } from '../src/files.ts'
import { spinnerVerbs, transcriptPixels } from '../src/preferences.ts'
import { orderedModels, type Model } from '../src/types.ts'

test('mention filtering honors nested rules, keeps excluded directories closed and always applies .ignore',async t=>{
 const root=mkdtempSync(join(tmpdir(),'mentions-')),signal=new AbortController().signal
 t.after(()=>rmSync(root,{recursive:true,force:true}))
 mkdirSync(join(root,'src'))
 writeFileSync(join(root,'.gitignore'),'private/\n*.tmp\n/src/root-only.txt\n')
 writeFileSync(join(root,'src','.gitignore'),'!public.tmp\nmore/\n')
 writeFileSync(join(root,'.ignore'),'*.log\n')
 const on=mentionFilter(root,true,signal),off=mentionFilter(root,false,signal)
 for(const path of ['private/','private/file','src/more/file','other.tmp','src/root-only.txt']){
   assert.equal(await on(path),false,path);assert.equal(await off(path),true,path)
 }
 for(const path of ['src/public.tmp','public.ts','src/root-only.txt.md'])assert.equal(await on(path),true,path)
 for(const path of ['.env','../bad','src/a.log','node_modules/pkg']){assert.equal(await on(path),false);assert.equal(await off(path),false)}
 writeFileSync(join(root,'.gitignore'),'public.ts')
 assert.equal(await mentionFilter(root,true,signal)('public.ts'),false)
})
test('saving only targets dirty worktree documents and checks cancellation and failure',async t=>{
 const root=mkdtempSync(join(tmpdir(),'save-')),ctrl=new AbortController()
 t.after(()=>rmSync(root,{recursive:true,force:true}))
 let count=0
 const doc={isDirty:true,isClosed:false,uri:{scheme:'file',fsPath:join(root,'a')},save:async()=>{count++;doc.isDirty=false;return true}}
 const save=(path:string)=>saveToolTarget(root,path,[doc],ctrl.signal,()=>{})
 writeFileSync(doc.uri.fsPath,'text')
 await save('b');assert.equal(count,0)
 await assert.rejects(save(doc.uri.fsPath));await assert.rejects(save('src/../a'))
 await save('a');await save('a');assert.equal(count,1)
 doc.isDirty=true;doc.save=async()=>false
 await assert.rejects(save('a'),/自动保存/)
 doc.uri.fsPath=join(root,'.dev.vars');await assert.rejects(save('.dev.vars'),/敏感/)
 ctrl.abort();await assert.rejects(save('a'),/abort/i)
})
test('display preferences tolerate invalid JSON settings',()=>{
 assert.deepEqual(['narrow','medium','wide',null].map(transcriptPixels),[768,960,1280,1280])
 assert.deepEqual(spinnerVerbs({verbs:[false,'  等待  ','等待','a\nb','x'.repeat(51)]}),{mode:'append',verbs:['等待']})
 assert.equal(spinnerVerbs({mode:'replace',verbs:[]}),undefined)
})
test('model catalog keeps provider families in product order and preserves gateway order within a family',()=>{
 const base=(id:string,provider:string):Model=>({id,name:id,provider,source:'cloud',tools:true,vision:false,free:false,context:1,max_output:1,input_price:0,output_price:0,cache_price:0})
 const models=[
   base('gemini-2.5','google'),
   base('custom-gpt','custom'),
   base('claude-3-7','anthropic'),
   base('gpt-4.1','openai'),
   base('deepseek-chat','deepseek'),
   base('gemini-2.0','google'),
 ]
 assert.deepEqual(orderedModels(models).map(model=>model.id),[
   'custom-gpt','gpt-4.1','claude-3-7','gemini-2.5','gemini-2.0','deepseek-chat',
 ])
})
