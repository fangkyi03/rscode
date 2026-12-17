import {test,expect,type Page} from '@playwright/test'
import {resolve} from 'node:path'
import type {PublicState,Action,Model} from '../src/types.ts'
const dist=process.env.CHAT_TEST_DIST||resolve(import.meta.dirname,'..','dist')
const models:Model[]=Array.from({length:8},(_,i)=>({id:'catalog-'+i,name:'模型 '+i+' Long display name',efforts:i===1?[]:['low','high'],context:65536,source:'cloud',tools:true,vision:true,provider:'fixture',free:i===3,max_output:4096,input_price:0,output_price:0,cache_price:0}))
const base:PublicState={scope:'scope',workspace:'sample',trusted:true,models,session:{id:'s',model:'cloud:catalog-0',title:'',mode:'agent',updated:12345,archived:false},profile:{user:{id:'member',email:'user@example.org'},wallet:{paid:5,free:1,checked_in:false,streak:3}},effort:'low',phase:'idle',total:0,rows:[],queue:[],changes:[],attachments:[],estimated:100,recent:[],jobs:[],toolNames:[],skillNames:[],isTab:false,focusMode:false,attachOpenFile:true,attachSelection:true,readApproved:false,cliReady:true,project:{skills:[],rules:['AGENTS.md'],agents:[{name:'review',description:'检查代码'}],commands:[{name:'notes',description:'生成发布说明'}],hooks:['Stop · test']}}
async function state(page:Page,patch:Partial<PublicState>={}){
 await page.evaluate(s=>window.dispatchEvent(new MessageEvent('message',{data:{type:'state',state:s}})),{...base,...patch})
}
async function quickSettings(page:Page){
 await page.getByLabel('更多操作',{exact:true}).click()
 await page.getByText('快捷偏好',{exact:true}).click()
}
async function actions(page:Page,type:string){return page.evaluate(type=>((window as any).out as Action[]).filter(m=>m.type===type),type)}
async function setup(page:Page,saved?:{id:string;scope?:string;drafts:Record<string,string>}){
 await page.route('http://127.0.0.1:9898/mermaid.js',route=>route.fulfill({path:resolve(dist,'mermaid.js'),contentType:'text/javascript'}))
 await page.setContent('<!doctype html><html lang="zh-CN"><meta name="viewport" content="width=device-width, initial-scale=1"><body data-mermaid-src="http://127.0.0.1:9898/mermaid.js"><div id="app"></div></body></html>')
 await page.evaluate(saved=>{const w=window as any;w.saved=saved;w.out=[];w.acquireVsCodeApi=()=>({getState:()=>w.saved,setState:(d:any)=>{w.saved=d},postMessage:(m:Action)=>w.out.push(m)})},saved)
 await page.addStyleTag({path:resolve(dist,'chat.css')});await page.addScriptTag({path:resolve(dist,'chat.js')})
 await expect.poll(async()=>(await actions(page,'ready')).length).toBe(1)
 if(saved)await state(page,{profile:undefined,scope:'guest',auth:{stage:'restoring'}})
 await state(page);await expect(page.getByLabel('聊天输入框')).toBeVisible()
}
test('drafts survive automatic login only in the same account and workspace',async({page})=>{
 await setup(page,{id:'s',scope:base.scope,drafts:{s:'草稿',other:'另一条草稿'}})
 const input=page.getByLabel('聊天输入框')
 await expect(input).toHaveValue('草稿')
 await expect(page.getByRole('img',{name:'KinoWeft'})).toBeVisible()
 await expect(page.locator('.mascot path')).toHaveCount(4)
 await state(page,{scope:'other-workspace'})
 await expect(input).toHaveValue('')
 expect(await page.evaluate(()=>(window as any).saved)).toEqual({id:'s',scope:'other-workspace',drafts:{s:''}})
})
for(const scope of ['other-account',undefined])test(`ignore saved drafts for ${scope??'unscoped legacy state'}`,async({page})=>{
 await setup(page,{id:'s',scope,drafts:{s:'之前的账号'}})
 await expect(page.getByLabel('聊天输入框')).toHaveValue('')
 expect(await page.evaluate(()=>JSON.stringify((window as any).saved))).not.toContain('之前的账号')
})
for(const width of [270,320,390,680])test(`two-line command picker, keyboard navigation and icons at ${width}px`,async({page})=>{
 await page.setViewportSize({width,height:700});await setup(page);const input=page.getByLabel('聊天输入框');await input.fill('/')
 const first=page.getByRole('menuitem').first();await expect(first.locator('code')).toHaveText('/new');await expect(first.locator('small')).toHaveText('新建会话')
 const name=(await first.locator('code').boundingBox())!,description=(await first.locator('small').boundingBox())!;expect(description.y).toBeGreaterThanOrEqual(name.y+name.height-1);expect(Math.abs(description.x-name.x)).toBeLessThan(1)
 expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
 expect(await page.locator('header button svg').count()).toBeGreaterThanOrEqual(4)
 for(const el of [page.locator('.model-picker'),page.locator('.effort-picker'),page.locator('button.send')]){const box=(await el.boundingBox())!;expect(box.x).toBeGreaterThanOrEqual(0);expect(box.x+box.width).toBeLessThanOrEqual(width);expect(box.width).toBeGreaterThan(20)}
 await input.press('ArrowDown');await expect(page.locator('.commands .selected code')).toHaveText('/history');await input.fill('/思考');await input.press('Enter');await expect(page.getByRole('menu',{name:'思考强度'})).toBeVisible();await input.press('Escape');await input.fill('/notes');await input.press('Enter');await expect(input).toHaveValue('/notes ')
})
test('select effort, filter backend catalog, attach image and queue an immutable draft',async({page})=>{
 await setup(page);await page.getByLabel('思考强度 · 低').click();const picker=page.getByRole('menu',{name:'思考强度'});await expect(picker.locator('button')).toHaveCount(3);await picker.getByRole('button',{name:/^高/}).click();expect((await actions(page,'effort')).at(-1)).toMatchObject({effort:'high'})
 await page.locator('.model-picker').click();await page.getByLabel('搜索模型').fill('catalog-5');await page.getByRole('option',{name:/^模型 5/}).click();expect((await actions(page,'model')).at(-1)).toMatchObject({model:'cloud:catalog-5'})
 const t=page.getByLabel('聊天输入框');await t.evaluate(el=>{const data=new DataTransfer();data.items.add(new File([new Uint8Array([137,80,78,71,13,10,26,10,1])],'image.png',{type:'image/png'}));el.dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true}))});await expect.poll(async()=>(await actions(page,'image')).at(-1)?.label).toBe('image.png')
 await state(page,{phase:'thinking',automatic:{id:'sel',label:'hello.ts#1',kind:'selection'}});await t.fill('next');await t.press('Enter');expect((await actions(page,'send')).at(-1)).toMatchObject({text:'next',auto:'sel',session:'s'});await t.press('Escape');expect((await actions(page,'stop')).length).toBe(1)
})
test('partial approval, decline and native diff actions stay bound to the displayed edit',async({page})=>{
 await setup(page);await state(page,{phase:'approval',pending:{id:'p',kind:'edit',title:'修改 main.ts',detail:'确认修改',path:'main.ts',diff:'--- a/main.ts\n+++ b/main.ts\n@@ -1 +1 @@\n-a\n+b\n@@ -15 +15 @@\n-c\n+d\n',hunks:2}})
 await page.getByText('对比',{exact:true}).click();expect((await actions(page,'preview')).length).toBe(1);await page.getByRole('checkbox').first().uncheck();await page.getByText('应用所选更改').click();expect((await actions(page,'decide')).at(-1)).toMatchObject({id:'p',approved:true,selected:[1]});await page.getByText('拒绝',{exact:true}).click();expect((await actions(page,'decide')).at(-1)).toMatchObject({id:'p',approved:false})
})
test('memory and rules only become active by explicit selection, child approvals are reachable',async({page})=>{
 await setup(page);const t=page.getByLabel('聊天输入框');await t.fill('/memory');await t.press('Enter');await page.getByLabel('项目记忆',{exact:true}).fill('test only');await page.getByText('保存记忆',{exact:true}).click();expect((await actions(page,'memorySave')).at(-1)?.value).toBe('test only');expect(await actions(page,'memoryUse')).toHaveLength(0)
 await page.getByLabel('启用规则 AGENTS.md').click();expect((await actions(page,'rule')).at(-1)?.path).toBe('AGENTS.md');await page.getByLabel('返回聊天').click();await state(page,{jobs:[{id:'j',title:'测试任务',target:'child',started:0,output:'处理中',pending:true,state:'running'}]});await page.getByText('子任务等待审批').click();await page.getByText('查看审批').click();expect((await actions(page,'load')).at(-1)?.id).toBe('child')
})
test('untrusted project UI and Markdown isolate executable content',async({page})=>{
 await setup(page);const text='<img src=x onerror="alert(1)">\n\n[bad](javascript:alert(2))\n\n```ts\nconst x=1\n```';await state(page,{trusted:false,total:1,rows:[{id:'r',role:'assistant',model:'cloud:catalog-0',mode:'ask',text,time:0,modelName:'model',turn:'a'}]});await expect(page.locator('.markdown img,.markdown a')).toHaveCount(0);await page.locator('[data-code=copy]').click();expect((await actions(page,'code')).at(-1)).toMatchObject({op:'copy',text:'const x=1\n'});const t=page.getByLabel('聊天输入框');await t.fill('/memory');await t.press('Enter');await expect(page.locator('.secondary')).toContainText('信任本机工作区');await expect(page.getByLabel('项目记忆',{exact:true})).toHaveCount(0)
})
test('Mermaid diagrams render as inert images and keep the source available',async({page})=>{
 await setup(page)
 expect(await page.evaluate(()=>typeof (window as any).KinoWeftMermaid)).toBe('undefined')
 const text='```mermaid\ngraph TD\n  A[开始] --> B[完成]\n```\n\n```mermaid\ngantt\n  title Unsupported\n```'
 await state(page,{total:1,rows:[{id:'diagram',role:'assistant',model:'cloud:catalog-0',mode:'ask',text,time:0,modelName:'model',turn:'a'}]})
 const first=page.locator('.code[data-mermaid]').first(),second=page.locator('.code[data-mermaid]').last()
 await expect(first.locator('img.diagram')).toBeVisible()
 expect(await page.evaluate(()=>typeof (window as any).KinoWeftMermaid)).toBe('function')
 await expect(first.locator('img.diagram')).toHaveAttribute('src',/^data:image\/svg\+xml/)
 await expect(second.locator('pre')).toBeVisible()
 await first.getByRole('button',{name:'源码'}).click()
 await expect(first.locator('pre')).toBeVisible()
 await first.getByRole('button',{name:'图示'}).click()
 await expect(first.locator('img.diagram')).toBeVisible()
 const dark=await first.locator('img.diagram').getAttribute('src')
 await page.evaluate(()=>document.body.classList.add('vscode-light'))
 await expect.poll(()=>first.locator('img.diagram').getAttribute('src')).not.toBe(dark)
})

test('recent work opens in place and history search leaves the draft and composer visible',async({page})=>{
 await setup(page); const previous={...base.session,id:'prev',title:'修复同步失败时的重试',updated:Date.now()-60000}
 await state(page,{recent:[previous]}); const input=page.getByLabel('聊天输入框'); await input.fill('待补充')
 await expect(page.getByRole('button',{name:/修复同步失败/})).toBeVisible({timeout:1000})
 await page.getByLabel('历史会话',{exact:true}).click()
 const find=page.getByRole('searchbox',{name:'搜索会话'});await expect(find).toBeFocused();await expect(input).toBeVisible();await find.fill('同步')
 await expect.poll(async()=>(await actions(page,'history')).at(-1)?.query).toBe('同步')
 await find.press('Escape');await expect(input).toHaveValue('待补充');await expect(input).toBeFocused()
 await page.getByRole('button',{name:/修复同步失败/}).click();expect((await actions(page,'load')).at(-1)?.id).toBe('prev')
})
test('reopen closed session shortcut is enabled in settings by default and can be changed',async({page})=>{
 await setup(page)
 await quickSettings(page)
 const choice=page.getByLabel('按 Ctrl / ⌘ + Shift + T 恢复会话')
 await expect(choice).toBeChecked()
 await choice.uncheck()
 expect((await actions(page,'setting')).at(-1)).toMatchObject({key:'enableReopenClosedSessionShortcut',value:false})
})
test('model, effort, selection and mode stay in the prompt box, including in a narrow panel',async({page})=>{
 await setup(page);await state(page,{automatic:{id:'sel',label:'src/components/editor/Toolbar.tsx#10-16',kind:'selection'}})
 const box=page.locator('.composer');await expect(box.locator('.model-picker')).toBeVisible({timeout:1000});await expect(box.locator('.effort-picker')).toBeVisible();
 for(const width of [260,295,320,375,480,720]){
   await page.setViewportSize({width,height:620});const c=(await box.boundingBox())!;const widgets=await box.locator('button:visible').evaluateAll(els=>els.map(el=>el.getBoundingClientRect().toJSON()))
   for(const [i,r] of widgets.entries()){
     expect(r.left).toBeGreaterThanOrEqual(c.x);expect(r.right).toBeLessThanOrEqual(c.x+c.width+1);expect(r.width).toBeGreaterThanOrEqual(20)
     for(const other of widgets.slice(i+1)) expect(Math.min(other.right,r.right)-Math.max(other.left,r.left)<1||Math.min(other.bottom,r.bottom)-Math.max(other.top,r.top)<1).toBeTruthy()
   }
 }
 await box.getByRole('button',{name:/移除.*Toolbar/}).click();expect((await actions(page,'remove')).at(-1)?.id).toBe('sel')
 await box.locator('.model-picker').click();const search=page.getByLabel('搜索模型');await expect(search).toBeFocused();await search.fill('catalog-5');await search.press('Enter');expect((await actions(page,'model')).at(-1)?.model).toBe('cloud:catalog-5')
})
test('tool timeline distinguishes a file read from an edit and review replaces the prompt until resolved',async({page})=>{
 await setup(page);const row={mode:'agent' as const,turn:'t',modelName:'Test',model:'cloud:catalog-0',time:1}
 await state(page,{total:3,rows:[{...row,id:'1',role:'user',text:'检查文件'},{...row,id:'2',role:'assistant',text:'',calls:['read_file']},{...row,id:'3',role:'tool',tool:'read_file',text:'read result',call:'{"path":"src/app.ts"}'}]})
 const summary=page.locator('details.tool summary');await expect(summary).toContainText('app.ts',{timeout:1000});await expect(summary).toContainText('读取');await expect(page.getByText('read result')).toBeHidden();await summary.click();await expect(page.getByText('read result')).toBeVisible()
 await state(page,{phase:'approval',pending:{id:'one',kind:'edit',title:'修改 app.ts',path:'app.ts',diff:'@@ -1 +1 @@\n-x\n+y',detail:'说明'}})
 await expect(page.getByLabel('聊天输入框')).toBeHidden();await expect(page.getByRole('button',{name:/允许一次/})).toBeVisible();await page.keyboard.press('Escape');expect((await actions(page,'decide')).at(-1)).toMatchObject({id:'one',approved:false});expect(await actions(page,'stop')).toHaveLength(0)
})

test('light theme swaps the panel background and preserves legible shortcut chips',async({page})=>{
 await setup(page);await page.evaluate(()=>document.body.className='vscode-light')
 const colors=await page.evaluate(()=>{
  const box=document.createElement('div');box.style.cssText='position:absolute;top:0';document.body.appendChild(box)
  const rgb=(color:string)=>{const ctx=document.createElement('canvas').getContext('2d')!;ctx.fillStyle=color;ctx.fillRect(0,0,1,1);return Array.from(ctx.getImageData(0,0,1,1).data)}
  const panel=getComputedStyle(document.body);const key=getComputedStyle(document.querySelector('kbd')!)
  const foreground=rgb(panel.color),background=rgb(panel.backgroundColor),chip=rgb(key.backgroundColor);box.remove();return {foreground,background,chip}
 });expect(colors.background[3]).toBe(255);expect(colors.background[0]-colors.foreground[0]).toBeGreaterThan(120);expect(colors.chip[0]).toBeGreaterThan(170)
})
test('chat remains usable while a list of queued prompts and large attachments are present',async({page})=>{
 await page.setViewportSize({width:295,height:445});await setup(page)
 const queue=Array.from({length:8},(_,i)=>({id:String(i),text:'当前任务完成后继续修改更多文件。'.repeat(6),labels:[]}))
 await state(page,{queue,phase:'thinking',total:1,rows:[{id:'one',role:'user',text:'继续修改',mode:'agent',turn:'t',modelName:'Test',model:'cloud:catalog-0',time:1}]})
 expect((await page.locator('.transcript').boundingBox())!.height).toBeGreaterThan(90);await expect(page.getByLabel('停止生成')).toBeInViewport();await page.locator('.model-picker').click();await expect(page.getByLabel('搜索模型')).toBeInViewport()
})
test('history can be closed without changing a draft or opening a previous result while searching',async({page})=>{
 await setup(page);await state(page,{recent:[{...base.session,title:'Older',id:'older'}]});await page.getByLabel('历史会话',{exact:true}).click()
 const search=page.getByLabel('搜索会话',{exact:true});await search.fill('unrelated');await search.press('Enter');expect(await actions(page,'load')).toHaveLength(0)
})

const meta={mode:'agent' as const,turn:'t',modelName:'Test',model:'cloud:catalog-0',time:1}
test('plan review opens in place, keeps the original draft and routes comments to the displayed version',async({page})=>{
 await setup(page);const input=page.getByLabel('聊天输入框');await input.fill('draft')
 const rows=[{...meta,id:'plan-1',mode:'plan' as const,role:'assistant' as const,text:'# 迁移\n只处理网络层'}]
 await state(page,{session:{...base.session,mode:'plan'},plan:{id:'plan-1',comments:[]},total:1,rows})
 const review=page.getByRole('region',{name:'审阅计划'});await expect(review).toBeVisible({timeout:700});await expect(input).toHaveCount(0)
 await review.getByText('查看计划').click();expect((await actions(page,'planDocument')).at(-1)?.id).toBe('plan-1')
 await review.getByRole('button',{name:'按计划执行'}).click();expect((await actions(page,'planReview')).at(-1)).toMatchObject({id:'plan-1',action:'execute',acceptEdits:false})
 await review.getByRole('button',{name:'执行计划并自动接受普通文件编辑'}).click();expect((await actions(page,'planReview')).at(-1)).toMatchObject({id:'plan-1',action:'execute',acceptEdits:true})
 await state(page,{session:{...base.session,mode:'plan'},plan:{id:'plan-1',comments:[{id:'c',start:2,end:2,text:'先验证接口'}]},total:1,rows})
 await expect(review).toContainText('先验证接口');await expect(review.getByRole('button',{name:'按计划执行'})).toHaveCount(0)
 await review.getByLabel('计划反馈').fill('请修改');await review.getByText('发送反馈').click();expect((await actions(page,'planReview')).at(-1)).toMatchObject({id:'plan-1',action:'feedback',note:'请修改'})
 await state(page,{total:1,rows,phase:'thinking'});await expect(input).toHaveValue('draft')
})
test('queue controls edit in place and Escape cancels editing without stopping the current generation',async({page})=>{
 await page.setViewportSize({width:310,height:510});await setup(page);const input=page.getByLabel('聊天输入框');await input.fill('current draft')
 await state(page,{phase:'thinking',queue:[{id:'m',text:'later',labels:['app.ts#5-6']},{id:'n',text:'last',labels:[]}]})
 const button=page.getByRole('button',{name:'2 条排队消息'});await expect(button).toBeVisible({timeout:700});await button.click()
 await page.getByLabel('编辑排队消息').first().click();expect(await actions(page,'pauseQueue')).toHaveLength(1)
 const editor=page.getByLabel('排队消息内容');await editor.fill('new');await editor.press('Escape');await expect(editor).toHaveCount(0);expect(await actions(page,'stop')).toHaveLength(0)
 await page.getByLabel('编辑排队消息').first().click();await editor.fill('edited');await editor.press('Enter');expect((await actions(page,'editQueued')).at(-1)).toMatchObject({id:'m',text:'edited'});await expect(input).toHaveValue('current draft')
 await page.getByLabel('上移消息').last().click();expect((await actions(page,'moveQueued')).at(-1)).toMatchObject({id:'n',direction:-1})
 await expect(page.getByLabel('加入队列')).toBeVisible();await input.fill('');await page.getByLabel('停止生成').click();expect(await actions(page,'stop')).toHaveLength(1)
})
test('rewind menu provides four options on a prompt, even if the edit arrived in a later turn',async({page})=>{
 await setup(page);await state(page,{rows:[{...meta,id:'msg',role:'user',text:'earlier'},{...meta,turn:'later',id:'next',role:'user',text:'change'}],total:2,changes:[{id:'x',turn:'later',path:'a',time:3,state:'applied',added:1,removed:2}]})
 const user=page.locator('article.user').first();await user.hover();const btn=user.getByLabel('回退到这里');await expect(btn).toBeVisible({timeout:700});await btn.click()
 const menu=page.getByRole('dialog',{name:'回退到这里'});for(const name of ['仅回退代码','从这里分支','分支并回退代码','回退会话'])await expect(menu.getByText(name,{exact:true})).toBeVisible()
 await page.keyboard.press('Escape');await expect(menu).toHaveCount(0);expect(await actions(page,'rewind')).toHaveLength(0)
 await user.hover();await btn.click()
 const previews=await actions(page,'rewindPreview');expect(previews).toHaveLength(2)
 await dispatch(page,{...previews[0],preview:{canRewind:true,checkpoint:'stale',filesChanged:['wrong.txt']}})
 await expect(menu.getByText('wrong.txt')).toHaveCount(0)
 await dispatch(page,{...previews[1],preview:{canRewind:true,checkpoint:'v1',filesChanged:['a'],insertions:2,deletions:1}})
 await expect(menu.getByText(/移除 1 行，恢复 2 行/)).toBeVisible()
 await menu.getByText('分支并回退代码',{exact:true}).click();expect(await actions(page,'rewind')).toHaveLength(0)
 await menu.getByRole('button',{name:/1.*回退/}).click();expect((await actions(page,'rewind')).at(-1)).toMatchObject({id:'msg',action:'both',checkpoint:'v1'})
})

async function dispatch(page:Page,m:Action){await page.evaluate(m=>window.dispatchEvent(new MessageEvent('message',{data:m})),m)}
test('Option+K inserts an editable selection reference at the active caret and removes the frozen snapshot with it',async({page})=>{
 await setup(page);const t=page.getByLabel('聊天输入框');await t.fill('请读 的实现');await t.evaluate((node:HTMLTextAreaElement)=>node.setSelectionRange(3,3))
 const selection={id:'sel:sample',kind:'selection' as const,label:'src/app.ts#5-10',reference:'@src/app.ts#5-10'}
 await state(page,{attachments:[selection]});await dispatch(page,{type:'reference',session:'s',id:selection.id,reference:selection.reference})
 await expect(t).toHaveValue('请读 @src/app.ts#5-10 的实现',{timeout:800});await expect(t).toBeFocused()
 await t.fill('请读 的实现');expect((await actions(page,'remove')).at(-1)).toMatchObject({id:selection.id})
 await dispatch(page,{type:'reference',session:'stale',id:selection.id,reference:selection.reference});await expect(t).toHaveValue('请读 的实现')
})
test('file search at the caret ignores stale results and only replaces the current fragment',async({page})=>{
 await setup(page);const t=page.getByLabel('聊天输入框');await t.fill('阅读  并总结');await t.evaluate((node:HTMLTextAreaElement)=>node.setSelectionRange(3,3));await page.keyboard.insertText('@src')
 await expect.poll(async()=>(await actions(page,'files')).at(-1)?.query,{timeout:1000}).toBe('src');const first=(await actions(page,'files')).at(-1)!
 await page.keyboard.insertText('/a');await expect.poll(async()=>(await actions(page,'files')).at(-1)?.query).toBe('src/a');const second=(await actions(page,'files')).at(-1)!
 await dispatch(page,{type:'files',session:'s',request:first.request,items:['stale']});await expect(page.getByText('stale')).toHaveCount(0)
 await dispatch(page,{type:'files',session:'s',request:second.request,items:['src/a.ts']});await t.press('Tab');expect((await actions(page,'attach')).at(-1)).toMatchObject({kind:'mention',path:'src/a.ts'})
 await expect(t).toHaveValue('阅读 @src/a.ts 并总结');await t.press('Enter');expect(await actions(page,'send')).toHaveLength(0)
 await dispatch(page,{type:'attached',session:'s',reference:'@src/a.ts'});await t.press('Enter');expect((await actions(page,'send')).at(-1)?.text).toBe('阅读 @src/a.ts 并总结')
})
test('failed attachment or changed draft cannot silently attach an old file',async({page})=>{
 await setup(page);const t=page.getByLabel('聊天输入框');await t.fill('@a');await expect.poll(async()=>(await actions(page,'files')).length,{timeout:1200}).toBe(1)
 const req=(await actions(page,'files')).at(-1)!;await dispatch(page,{type:'files',session:'s',request:req.request,items:['a.ts']});await t.press('Tab');await t.fill('other')
 await dispatch(page,{type:'attached',session:'s',reference:'@a.ts',id:'old-file'});expect((await actions(page,'remove')).at(-1)?.id).toBe('old-file');await expect(t).toHaveValue('other')
})
test('editor-side hunk decisions and manual edits refresh approval controls, even on the same proposal id',async({page})=>{
 await setup(page);const request={id:'p',kind:'edit' as const,title:'修改 main.ts',detail:'确认修改',path:'main.ts',diff:'--- a/main.ts\n+++ b/main.ts\n@@ -1 +1 @@\n-a\n+b\n@@ -15 +15 @@\n-c\n+d\n',hunks:2}
 await state(page,{pending:request,phase:'approval'});await page.getByRole('checkbox').first().uncheck();expect((await actions(page,'selectHunks')).at(-1)).toMatchObject({id:'p',selected:[1],revision:0})
 await state(page,{pending:{...request,selected:[0],decided:[1],revision:2},phase:'approval'});await expect(page.getByRole('checkbox').last()).not.toBeChecked()
 await state(page,{pending:{...request,selected:[0],hunks:1,modified:true,revision:3},phase:'approval'});await page.getByText('应用手动调整').click();expect((await actions(page,'decide')).at(-1)).toMatchObject({id:'p',approved:true,revision:3,selected:[0]})
})

test('welcome is a dedicated login screen with automatic and manual authorization',async({page})=>{
 await page.setViewportSize({width:270,height:600});await setup(page);const guest={profile:undefined,models:[]}
 await state(page,{...guest,auth:{stage:'restoring'}});await expect(page.getByText('正在恢复登录…')).toBeVisible();await expect(page.getByLabel('聊天输入框')).toHaveCount(0)
 await state(page,{...guest,auth:{stage:'signedOut'}})
 await expect(page.locator('.login-screen button')).toHaveCount(1)
 await expect(page.locator('.login-screen')).not.toContainText(/恢复已有登录|选择登录方式|本机 CLI/)
 await page.getByRole('button',{name:'使用 Google 登录'}).click();expect(await actions(page,'login')).toHaveLength(1)
 const waiting={stage:'waiting' as const,attempt:'a',opened:false,canCopy:true}
 await state(page,{...guest,auth:waiting});await expect(page.getByText('未能打开浏览器')).toBeVisible();await page.getByRole('button',{name:'复制登录链接'}).click();expect((await actions(page,'copyLogin')).at(-1)).toMatchObject({attempt:'a'});await page.getByRole('button',{name:'重新打开浏览器'}).click();expect((await actions(page,'reopenLogin')).length).toBe(1)
 const field=page.getByLabel('一次性授权码');await field.fill('error');await expect(page.getByRole('button',{name:'继续'})).toBeDisabled();const code='u'.repeat(43);await field.fill(code);await field.press('Enter');expect((await actions(page,'completeLogin')).at(-1)).toMatchObject({attempt:'a',code});expect(await page.evaluate(()=>JSON.stringify((window as any).saved))).not.toContain(code)
 await state(page,{...guest,auth:{...waiting,attempt:'b',opened:true}});await expect(field).toHaveValue('');await field.press('Escape');expect((await actions(page,'cancelLogin')).at(-1)).toMatchObject({attempt:'b'});expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(270)
 await state(page,{...guest,auth:{stage:'expired',error:'登录已过期，请重新登录'}});await expect(page.getByRole('alert')).toContainText('登录已过期');await expect(page.getByRole('button',{name:'使用 Google 登录'})).toBeVisible()
})
test('slash status, switch login, cancellation and sign out protect the original draft',async({page})=>{
 await setup(page);const input=page.getByLabel('聊天输入框');await input.fill('/status');await input.press('Enter');await expect(page.getByText('user@example.org',{exact:true})).toBeVisible();await page.getByLabel('返回聊天').click();await input.fill('保留草稿');await page.getByLabel('命令菜单').click();await page.getByRole('menuitem',{name:/切换账号/}).click();await expect(page.getByRole('button',{name:'使用 Google 登录'})).toBeVisible();expect(await actions(page,'login')).toHaveLength(0);await page.getByRole('button',{name:'取消切换'}).click();await expect(input).toHaveValue('保留草稿')
 await input.fill('/login');await input.press('Enter');await page.getByRole('button',{name:'使用 Google 登录'}).click();expect(await actions(page,'login')).toHaveLength(1);await state(page,{auth:{stage:'waiting',attempt:'a',opened:true,canCopy:true}});await page.getByRole('button',{name:'取消登录'}).click();expect(await actions(page,'cancelLogin')).toHaveLength(1);await state(page,{auth:{stage:'signedIn'}});await expect(input).toBeVisible();await input.fill('/logout');await input.press('Enter');await page.getByRole('button',{name:'确认退出'}).click();expect(await actions(page,'logout')).toHaveLength(1)
})
test('service addresses cannot be seen or edited on login, status, picker and settings',async({page})=>{
 await setup(page);const check=async()=>{expect(await page.locator('#app').innerHTML()).not.toMatch(/127\.0\.0\.1|localhost|:18994|auth\/google|服务地址|后台服务|连接设置|example\.test:8080/)}
 const payload={gateway:'http://127.0.0.1:18994'} as any
 await state(page,{...payload,profile:undefined});await check();await state(page,{...payload,profile:undefined,auth:{stage:'waiting',attempt:'a',manualUrl:'https://example.test:8080/auth/google/start'}});await check();await state(page,{...payload,auth:{stage:'signedIn'}})
 const t=page.getByLabel('聊天输入框');for(const command of ['/status','/settings','/model']){await t.fill(command);await t.press('Enter');await check();await page.keyboard.press('Escape')}
})

test('selected line count, permission modes and session header follow the extension controls',async({page})=>{
 await setup(page);await page.setViewportSize({width:480,height:680});await state(page,{session:{...base.session,title:'测试标题'},automatic:{kind:'selection',label:'very/deep/path/Widget.ts#4-12',id:'sel'}})
 await expect(page.getByText('已选 9 行')).toBeVisible();await expect(page.getByLabel('查看书签')).toBeVisible();await page.locator('.mode-picker').click();const menu=page.locator('.popup.mode');await expect(menu).toContainText('手动');await expect(menu).toContainText('接受编辑');await expect(menu).not.toContainText('问答');await page.keyboard.press('Escape');await page.getByLabel('聊天输入框').press('Shift+Tab');expect((await actions(page,'mode')).at(-1)?.mode).toBe('edits')
 await state(page,{phase:'streaming',stream:'测试'});await expect(page.getByLabel('停止生成')).toBeVisible();await page.getByLabel('聊天输入框').fill('next');await expect(page.getByLabel('加入队列')).toBeVisible();await expect(page.getByLabel('停止生成')).toHaveCount(0)
})
test('numbered edit approval handles session edits, decline feedback, and keyboard without double submission',async({page})=>{
 await setup(page);const pending={kind:'edit' as const,title:'修改 main.ts',path:'src/main.ts',id:'p1',detail:'说明',canAcceptEdits:true,diff:'@@ -1 +1 @@\n-a\n+b'}
 await state(page,{phase:'approval',pending});const list=page.getByRole('group',{name:'工具审批'});await expect(list.getByRole('button',{name:/本次会话/})).toBeVisible();await page.keyboard.press('2');expect((await actions(page,'decide')).at(-1)).toMatchObject({id:'p1',approved:true,acceptEdits:true})
 await state(page,{phase:'approval',pending:{...pending,id:'p2'}});await page.keyboard.press('4');const feedback=page.getByLabel('说明希望如何调整');await feedback.fill('保留原有 API');await feedback.press('Enter');expect((await actions(page,'decide')).at(-1)).toMatchObject({id:'p2',approved:false,note:'保留原有 API'});expect(await actions(page,'decide')).toHaveLength(2)
})
test('find and bookmark results jump to unloaded text and preserve draft',async({page})=>{
 await setup(page);await state(page,{total:250,rows:[{...meta,id:'new',role:'user',text:'最后一个问题'}]});const input=page.getByLabel('聊天输入框');await input.fill('draft');await input.press('Meta+f');const find=page.getByRole('searchbox',{name:'搜索此会话'});await find.fill('早期');await expect.poll(async()=>(await actions(page,'findMessages')).at(-1)?.query).toBe('早期')
 const first=(await actions(page,'findMessages')).at(-1)!;const hit={id:'e1',role:'assistant',text:'早期结果',time:1,modelName:'Test'};await dispatch(page,{...first,type:'matches',items:[hit]});await page.getByRole('button',{name:/早期结果/}).click();expect((await actions(page,'jump')).at(-1)?.id).toBe('e1');await expect(input).toHaveValue('draft')
 await state(page,{total:250,rows:[{...meta,id:'e1',role:'assistant',text:'早期结果'}],later:true});await dispatch(page,{type:'locate',session:'s',id:'e1'});await expect(page.locator('#entry-e1')).toBeFocused();await page.getByLabel('查看书签').click();await expect.poll(async()=>(await actions(page,'findMessages')).at(-1)?.bookmarks).toBe(true);
 await dispatch(page,{...first,type:'matches',items:[hit]});await expect(page.getByText('早期结果')).toHaveCount(0)
})
test('configured send and escape behavior, navigation and keyboard focus work with a draft',async({page})=>{
 await setup(page);await state(page,{useCtrlEnterToSend:true,escapeStopsGeneration:false,phase:'thinking'});const input=page.getByLabel('聊天输入框');await input.fill('first');await input.press('Enter');await expect(input).toHaveValue('first\n');expect(await actions(page,'send')).toHaveLength(0);await input.press('Control+Enter');expect(await actions(page,'send')).toHaveLength(1);await input.press('Escape');expect(await actions(page,'stop')).toHaveLength(0)
 await input.press('Meta+Alt+ArrowUp');expect((await actions(page,'prompt')).at(-1)?.direction).toBe(-1);await input.press('Control+Alt+f');expect(await actions(page,'focus')).toHaveLength(1);await expect(input).toBeVisible();await input.press('Meta+Escape');expect(await actions(page,'editorFocus')).toHaveLength(1)
})

test('classic sidebar lets the user rename inline, cancel and keep their draft',async({page})=>{
 await setup(page);await state(page,{total:1,session:{...base.session,title:'修复登录'},rows:[{...meta,id:'1',role:'user',text:'hello'}]})
 const draft=page.getByLabel('聊天输入框');await draft.fill('未发送')
 const title=page.getByLabel('重命名当前会话');await title.click();const field=page.getByLabel('会话名称');await field.fill('取消');await field.press('Escape')
 await expect(title).toHaveText('修复登录');expect(await actions(page,'renameSession')).toHaveLength(0)
 await title.click();await field.fill('登录测试');await field.press('Enter');expect(await actions(page,'renameSession')).toEqual([{session:'s',type:'renameSession',id:'s',title:'登录测试',previous:'修复登录'}]);await expect(draft).toHaveValue('未发送');expect(await actions(page,'send')).toHaveLength(0)
})
test('history exposes direct rename and archive on hover, with no session switch',async({page})=>{
 await setup(page);await state(page,{recent:[{...base.session,id:'prior',title:'历史条目'}]});await page.getByLabel('历史会话').click()
 const row=page.locator('.history-row');await row.hover();await row.getByLabel('重命名会话').click();await row.getByLabel('会话名称').fill('新的标题');await row.getByLabel('会话名称').press('Enter')
 expect((await actions(page,'renameSession')).at(-1)).toMatchObject({id:'prior',title:'新的标题'});await row.hover();await row.getByLabel('归档会话').click();expect((await actions(page,'archiveSession')).at(-1)).toMatchObject({id:'prior',archived:true});expect(await actions(page,'load')).toHaveLength(0)
})
test('prompt menus keep typed text on keyboard navigation and let users find daily models',async({page})=>{
 await setup(page);const field=page.getByLabel('聊天输入框');await field.fill('保留');await page.locator('.mode-picker').click();await page.keyboard.press('ArrowDown');await page.keyboard.press('ArrowDown');await page.keyboard.press('Enter');expect((await actions(page,'mode')).at(-1)?.mode).toBe('edits');expect(await actions(page,'send')).toHaveLength(0)
 await page.locator('.model-picker').click();await page.getByLabel('仅显示可用签到积分的模型').check();await expect(page.locator('.catalog-row')).toHaveCount(1);await page.getByLabel('搜索模型').press('Enter');expect((await actions(page,'model')).at(-1)?.model).toBe('cloud:catalog-3');await expect(field).toHaveValue('保留')
})

test('the entire prompt is sticky and an answer only shows copy and bookmark on hover',async({page})=>{
 await page.setViewportSize({width:598,height:520});await setup(page)
 const prompt={...meta,id:'question',role:'user' as const,text:'你是谁',labels:['sum.ts']}
 const answer={...meta,id:'answer',role:'assistant' as const,effort:'xhigh' as const,text:'我是 **KinoWeft**，当前打开的是 `sum.ts`。'}
 await state(page,{total:2,rows:[prompt,answer]})
 const user=page.locator('#entry-question'),reply=page.locator('#entry-answer'),tools=reply.locator('[data-message-actions] button')
 await expect(user).toHaveCSS('position','sticky');expect((await user.boundingBox())!.width).toBe(558)
 await expect(reply).toHaveCSS('padding-left','30px');expect(await reply.evaluate(el=>getComputedStyle(el,'::before').width)).toBe('7px')
 await expect(tools).toHaveCount(2);await expect(tools.first()).toHaveCSS('opacity','0');await expect(reply).not.toContainText('超高')
 await user.getByText('sum.ts').click();expect((await actions(page,'openSentFile')).at(-1)).toMatchObject({id:'question',index:0})
 await reply.hover();await expect(tools.first()).toHaveCSS('opacity','1');await reply.getByLabel('复制消息').click()
 await expect.poll(async()=>(await actions(page,'copy')).at(-1)?.id).toBe('answer')
 await reply.getByLabel('添加书签').click();expect((await actions(page,'bookmark')).at(-1)?.id).toBe('answer')
 await reply.locator('p').click();await expect(reply).toHaveCSS('outline-style','none')
})
test('long prompts expand and collapse and tool results and streaming text share the timeline',async({page})=>{
 await page.setViewportSize({width:320,height:650});await setup(page)
 await state(page,{total:2,phase:'streaming',stream:'正在检查文件',rows:[{...meta,id:'long',role:'user',text:'第 1 行\n第 2 行\n第 3 行\n第 4 行\n第 5 行\n第 6 行'},{...meta,id:'read',role:'tool',text:'return a + b',tool:'read_file',call:'{"path":"sum.ts"}'}]})
 const user=page.locator('#entry-long');const text=(await user.locator('[dir=auto]').boundingBox())!
 await page.mouse.move(text.x+text.width/2,text.y+12)
 const before=(await user.boundingBox())!.height
 await user.getByRole('button',{name:'展开更多'}).click();await expect.poll(async()=>(await user.boundingBox())!.height).toBeGreaterThan(before)
 await user.getByRole('button',{name:'收起'}).click();await expect.poll(async()=>(await user.boundingBox())!.height).toBe(before)
 await expect(page.locator('.step')).toHaveCount(2);await expect(page.locator('.step.assistant')).toHaveText('正在检查文件')
 expect(await page.locator('#entry-read').evaluate(el=>getComputedStyle(el,'::after').width)).toBe('1px')
 expect((await page.locator('.model-pill').boundingBox())!.y).toBeGreaterThan((await page.locator('.mode-picker').boundingBox())!.y)
})

test('permission menu cycles and drags only the active model’s effort levels without closing',async({page})=>{
 await page.setViewportSize({width:270,height:600});await setup(page)
 const input=page.getByLabel('聊天输入框');await input.fill('保留我的草稿');await page.locator('.mode-picker').click()
 const menu=page.getByRole('menu',{name:'权限模式'}),slider=menu.getByRole('slider',{name:'思考强度'})
 await expect(menu).toBeVisible();await expect(slider).toBeInViewport();await expect(slider).toHaveAttribute('aria-valuetext','低')
 await menu.getByTitle('单击切换思考强度').click();await expect(slider).toHaveAttribute('aria-valuetext','高')
 await slider.press('Home');await expect(slider).toHaveAttribute('aria-valuetext','自动');await slider.press('ArrowRight')
 await expect(slider).toHaveAttribute('aria-valuetext','低');const box=(await slider.boundingBox())!
 await page.mouse.move(box.x+box.width/2,box.y+box.height/2);await page.mouse.down();await page.mouse.move(box.x+box.width-2,box.y+box.height/2,{steps:5});await page.mouse.up()
 await expect(slider).toHaveAttribute('aria-valuetext','高');expect((await actions(page,'effort')).at(-1)).toMatchObject({effort:'high',model:'cloud:catalog-0'})
 await slider.press('Shift+Tab');expect((await actions(page,'mode')).at(-1)?.mode).toBe('edits');await expect(menu).toBeVisible()
 await state(page,{session:{...base.session,mode:'edits',model:'cloud:catalog-1'},effort:'default'});await expect(slider).toHaveCount(0)
 await page.keyboard.press('Escape');await expect(input).toBeFocused();await expect(input).toHaveValue('保留我的草稿');expect(await actions(page,'send')).toHaveLength(0)
})
test('add menu starts a workspace mention at the selection without sending while results load',async({page})=>{
 await setup(page);const input=page.getByLabel('聊天输入框');await input.fill('检查这里的实现');await input.evaluate((n:HTMLTextAreaElement)=>n.setSelectionRange(2,4))
 await page.getByLabel('添加上下文',{exact:true}).click();await page.getByRole('button',{name:'引用文件或文件夹'}).click()
 await expect(input).toBeFocused();await expect(input).toHaveValue('检查 @ 的实现');await input.press('Enter');expect(await actions(page,'send')).toHaveLength(0)
 await expect.poll(async()=>(await actions(page,'files')).at(-1)?.query).toBe('');const request=(await actions(page,'files')).at(-1)?.request
 await dispatch(page,{type:'files',session:'s',request,items:['src/my file.ts','src/']});await input.press('Tab')
 await expect(input).toHaveValue('检查 @"src/my file.ts" 的实现');expect((await actions(page,'attach')).at(-1)).toMatchObject({path:'src/my file.ts',kind:'mention'})
})

test('model navigation tracks IDs through refresh and never selects a replacement by mistake',async({page})=>{
 await setup(page);const field=page.getByLabel('聊天输入框');await field.fill('草稿');await page.locator('.model-picker').click()
 const query=page.getByRole('combobox',{name:'搜索模型'});await query.press('ArrowDown');await expect(query).toHaveAttribute('aria-activedescendant','model-1')
 await state(page,{models:[...models].reverse()});await expect(query).toHaveAttribute('aria-activedescendant','model-6')
 await state(page,{models:models.filter(m=>m.id!=='catalog-1')});await expect(page.getByText('该模型已下线，请重新选择。')).toBeVisible()
 await query.press('Enter');expect(await actions(page,'model')).toHaveLength(0);await query.press('End');await query.press('Enter')
 expect((await actions(page,'model')).at(-1)?.model).toBe('cloud:catalog-7');await expect(field).toHaveValue('草稿');await expect(field).toBeFocused()
})
test('slash model focuses the search and selecting the same model keeps per-turn effort',async({page})=>{
 await setup(page);const field=page.getByLabel('聊天输入框');await field.fill('/model');await field.press('Enter')
 const input=page.getByLabel('搜索模型');await expect(input).toBeFocused();await input.press('Enter');await expect(field).toBeFocused()
 expect(await actions(page,'model')).toHaveLength(0);expect(await actions(page,'send')).toHaveLength(0)
})

test('message times follow local days, ignore partial replies and can be hidden independently of pinning',async({page})=>{
 await page.setViewportSize({width:290,height:670});await setup(page)
 const time=await page.evaluate(()=>new Date(2026,8,30,23,59).getTime())
 const rows:PublicState['rows']=[{...meta,role:'user',id:'p',time,text:'请分析这个问题'},{...meta,role:'assistant',id:'r',time:time+60000,text:'第一行很长'.repeat(20)},{...meta,role:'assistant',id:'incomplete',partial:true,time:time+70000,text:'中断的回答'}]
 await state(page,{total:3,rows,showMessageTimestamps:true})
 await expect(page.locator('[data-message-stamp] time')).toHaveCount(2)
 await expect(page.locator('[data-date-divider]')).toHaveCount(2)
 await expect(page.locator('#entry-p time')).toHaveAttribute('datetime',new Date(time).toISOString())
 await expect(page.locator('#entry-r time')).toHaveText('00:00')
 await page.locator('#entry-r time').hover();await expect(page.getByRole('tooltip')).toContainText('2026')
 await state(page,{total:3,rows,showMessageTimestamps:false,pinPrompt:false})
 await expect(page.locator('[data-message-stamp],[data-date-divider]')).toHaveCount(0)
 await expect(page.locator('#entry-p')).toHaveCSS('position','relative')
 await quickSettings(page)
 await page.getByLabel('显示消息时间').check();expect((await actions(page,'setting')).at(-1)).toMatchObject({key:'showMessageTimestamps',value:true})
 await page.getByLabel('滚动时固定提问').check();expect((await actions(page,'setting')).at(-1)).toMatchObject({key:'pinPrompt',value:true})
})

test('composer recalls earlier questions at the caret boundaries and keeps edits and the unsent draft',async({page})=>{
 await setup(page);const field=page.getByLabel('聊天输入框')
 const rows:PublicState['rows']=[{...meta,id:'u1',role:'user',text:'第一次'},{...meta,id:'a',role:'assistant',text:'回复'},
  {...meta,id:'u2',role:'user',text:'第二次\n提问',labels:['file.ts']},{...meta,id:'auto',role:'user',compact:true,text:'自动摘要'}]
 await state(page,{rows,total:4});await field.fill('暂存草稿');await field.press('Home');await field.press('ArrowUp')
 await expect(field).toHaveValue('第二次\n提问');expect(await actions(page,'attach')).toHaveLength(0)
 await field.fill('修改第二次');await field.press('Home');await field.press('ArrowUp');await expect(field).toHaveValue('第一次')
 await field.press('End');await field.press('ArrowDown');await expect(field).toHaveValue('修改第二次')
 await field.press('ArrowDown');await expect(field).toHaveValue('暂存草稿');expect(await actions(page,'send')).toHaveLength(0)
 await field.fill('首行\n第二行');await field.press('ArrowUp');await expect(field).toHaveValue('首行\n第二行')
 await field.fill('');await field.press('ArrowUp');await expect(field).toHaveValue('修改第二次')
 await state(page,{session:{...base.session,id:'next'}});await expect(field).toHaveValue('');await field.press('ArrowUp');await expect(field).toHaveValue('')
})
test('prompt recall crosses transcript pages without navigating and ignores late host results',async({page})=>{
 await setup(page);await state(page,{earlier:true,total:85,rows:[{...meta,id:'u',role:'user',text:'最近'}]})
 const field=page.getByLabel('聊天输入框');await field.press('ArrowUp');await field.press('ArrowUp')
 const request=(await actions(page,'recall')).at(-1);expect(request?.id).toBe('u')
 await dispatch(page,{type:'recall',session:'s',request:request?.request,item:{id:'old',text:'旧提问'}})
 await expect(field).toHaveValue('旧提问');await field.press('ArrowUp');const pending=(await actions(page,'recall')).at(-1)
 await field.fill('手动输入');await dispatch(page,{type:'recall',session:'s',request:pending?.request,item:{id:'older',text:'更旧的提问'}})
 await expect(field).toHaveValue('手动输入');expect(await actions(page,'earlier')).toHaveLength(0)
})
test('Ctrl+J inserts a newline, IME and key repeat cannot submit and the context threshold is strict',async({page})=>{
 await setup(page);const field=page.getByLabel('聊天输入框');await field.fill('上下')
 await field.press('ArrowLeft');await field.press('Control+j');await expect(field).toHaveValue('上\n下')
 for(const init of [{isComposing:true},{repeat:true}])await field.dispatchEvent('keydown',{key:'Enter',...init})
 expect(await actions(page,'send')).toHaveLength(0)
 const gauge=page.getByRole('button',{name:'上下文用量'})
 await state(page,{estimated:32768});await expect(gauge).toHaveCount(0)
 await state(page,{estimated:32769});await expect(gauge).toBeVisible()
 await state(page,{estimated:32769,contextUsageThreshold:80});await expect(gauge).toHaveCount(0)
 await state(page,{estimated:1,contextUsageThreshold:0});await expect(gauge).toBeVisible()
 await state(page,{estimated:0,contextUsageThreshold:0});await expect(gauge).toHaveCount(0)
})

test('disabling scroll on send preserves the page being read through acceptance and new output',async({page})=>{
 await setup(page);const field=page.getByLabel('聊天输入框')
 const rows:PublicState['rows']=Array.from({length:30},(_,i)=>({...meta,role:'user',id:'p'+i,text:'问题 '+i}))
 const view=page.locator('.transcript');await state(page,{rows,total:30,scrollToBottomOnSend:false})
 await expect.poll(()=>view.evaluate(e=>e.scrollTop)).toBeGreaterThan(0)
 await view.evaluate(e=>{e.scrollTop=10});await expect(page.getByLabel('跳到最新消息')).toBeVisible()
 await field.fill('不滚动');await field.press('Enter');await dispatch(page,{type:'accepted',session:'s'})
 await state(page,{rows,total:30,scrollToBottomOnSend:false,phase:'streaming',stream:'新的回复'})
 await expect(view).toContainText('新的回复');await expect.poll(()=>view.evaluate(e=>e.scrollTop)).toBe(10)
 await state(page,{rows,total:120,scrollToBottomOnSend:false,later:true});await field.fill('继续');await field.press('Enter');expect(await actions(page,'latest')).toHaveLength(0)
 await dispatch(page,{type:'accepted',session:'s'});await state(page,{rows,total:120,later:true});await field.fill('跳到结尾');await field.press('Enter')
 expect(await actions(page,'latest')).toHaveLength(1)
})
test('the settings screen persists threshold edits, rejects out-of-range values and toggles scrolling',async({page})=>{
 await setup(page);await quickSettings(page)
 const threshold=page.getByRole('spinbutton');await expect(threshold).toHaveValue('50');await threshold.fill('101');await threshold.press('Enter');await expect(threshold).toHaveValue('50')
 expect(await actions(page,'setting')).toHaveLength(0);await threshold.fill('0');await threshold.press('Enter')
 expect((await actions(page,'setting')).at(-1)).toMatchObject({key:'contextUsageThreshold',value:0})
 await page.getByLabel('发送后滚动到底部').uncheck();expect((await actions(page,'setting')).at(-1)).toMatchObject({key:'scrollToBottomOnSend',value:false})
})

test('focus view folds related tool steps, preserves answer and reveals a result on search',async({page})=>{
 await setup(page);const rows:PublicState['rows']=[{...meta,id:'question',role:'user',text:'检查测试'},
  {...meta,id:'call',role:'assistant',text:'先读取文件',calls:['read_file']},
  {...meta,id:'read',role:'tool',text:'file body',tool:'read_file',call:'{"path":"sum.ts"}'},
  {...meta,id:'test',role:'tool',text:'test failed',tool:'run_command',error:'退出码 1'},
  {...meta,id:'answer',role:'assistant',text:'测试没有通过'}]
 await state(page,{rows,total:5,focusMode:true});const group=page.locator('.focus-fold');await expect(group).toHaveCount(1)
 const trigger=group.locator('summary').first();await expect(trigger).toContainText('2 次工具调用');await expect(trigger).toContainText('1 次失败')
 await expect(page.locator('#entry-answer')).toBeVisible();await expect(page.locator('#entry-read')).toBeHidden()
 await trigger.click();await expect(page.locator('#entry-read')).toBeVisible();await trigger.click()
 await dispatch(page,{type:'locate',session:'s',id:'read'});await expect(page.locator('#entry-read')).toBeFocused();await expect(page.getByText('file body')).toBeVisible()
 await state(page,{rows,total:5,focusMode:false});await expect(group).toHaveCount(0);await expect(page.locator('#entry-call')).toBeVisible()
})
test('explicit focus commands stay local and preserve all unrelated input',async({page})=>{
 await setup(page);const field=page.getByLabel('聊天输入框')
 for(const value of ['on','off']){await field.fill('/focus '+value);await field.press('Enter');expect((await actions(page,'focus')).at(-1)?.value).toBe(value==='on');await expect(field).toHaveValue('')}
 await field.fill('/focus typo');await field.press('Enter');await expect(field).toHaveValue('/focus typo');expect(await actions(page,'send')).toHaveLength(0)
})
test('unsupported model leads to a picker, then an explicit retry with the replacement model',async({page})=>{
 await setup(page);const rows:PublicState['rows']=[{...meta,id:'p',role:'user',text:'检查'},{...meta,id:'bad',role:'assistant',text:'',error:'上游暂不支持此模型',modelUnavailable:true,partial:true}]
 await state(page,{rows,total:2});const field=page.getByLabel('聊天输入框');await field.fill('保留草稿')
 await page.getByRole('button',{name:'更换模型'}).click();await page.getByRole('option',{name:/模型 2/}).click();expect(await actions(page,'retry')).toHaveLength(0)
 await state(page,{rows,total:2,session:{...base.session,model:'cloud:catalog-2'}});await expect(field).toHaveValue('保留草稿')
 await page.getByRole('button',{name:'使用当前模型重试'}).click();expect((await actions(page,'retry')).at(-1)).toMatchObject({id:'bad',model:'cloud:catalog-2'})
})

const reply:Partial<PublicState>={phase:'thinking',total:1,rows:[{id:'select',role:'assistant',model:'cloud:catalog-0',mode:'agent',text:'first line',time:0,modelName:'model',turn:'a'}]}
async function selectReply(page:Page,key=false){
 await page.locator('.assistant .markdown p').evaluate((el,key)=>{
  const range=document.createRange();range.selectNodeContents(el);const selection=window.getSelection()!;selection.removeAllRanges();selection.addRange(range)
  window.dispatchEvent(key?new KeyboardEvent('keyup',{key:'Shift'}):new MouseEvent('mouseup',{clientX:5}))
 },key)
 await expect(page.getByRole('group',{name:'所选文字'})).toBeVisible()
}
test('mouse quote and keyboard side question preserve the main draft and running task',async({page})=>{
 await page.setViewportSize({width:290,height:600});await setup(page);await state(page,reply)
 const input=page.getByLabel('聊天输入框');await input.fill('main draft');await selectReply(page)
 await page.getByRole('button',{name:'引用',exact:true}).click();await expect(input).toHaveValue('> first line\n\nmain draft')
 await selectReply(page,true);await page.getByRole('button',{name:'临时追问',exact:true}).click()
 const side=page.getByLabel('临时追问输入框');await expect(side).toBeFocused();await expect(side).toHaveValue('> first line\n\n')
 await page.keyboard.insertText('explain');await side.press('Enter');expect(await actions(page,'side')).toEqual([{type:'side',session:'s',text:'> first line\n\nexplain'}])
 await state(page,{...reply,sideThread:[{id:'a',question:'explain',pending:true,answer:''}]});await page.getByLabel('停止临时追问').click();expect(await actions(page,'stopSide')).toHaveLength(1)
 await side.press('Escape');await expect(side).toHaveCount(0);await expect(input).toHaveValue('> first line\n\nmain draft');expect(await actions(page,'stop')).toHaveLength(0)
})
test('context menu uses the originating selection once and resets across sessions',async({page})=>{
 await setup(page);await state(page,reply);await selectReply(page)
 const message=await page.evaluate(()=>{
  window.dispatchEvent(new MouseEvent('contextmenu'));const context=JSON.parse(document.body.dataset.vscodeContext!);window.getSelection()?.removeAllRanges()
  return {type:'selection',token:context.kinoweftSelection,session:context.kinoweftSession,action:'askAboutSelection'}
 })
 await page.evaluate(data=>window.dispatchEvent(new MessageEvent('message',{data})),message)
 await expect(page.getByLabel('临时追问输入框')).toHaveValue('> first line\n\n')
 await state(page,{session:{...base.session,id:'other'}});await expect(page.getByLabel('临时追问输入框')).toHaveCount(0)
 await page.evaluate(data=>window.dispatchEvent(new MessageEvent('message',{data})),message)
 await expect(page.getByLabel('临时追问输入框')).toHaveCount(0)
})
test('/btw sends only the question and opens temporary history without sending attachments',async({page})=>{
 await setup(page);await state(page,{...reply,attachments:[{id:'draft',label:'draft.ts',kind:'text'}],automatic:{id:'auto',kind:'selection',label:'other.ts'}})
 const input=page.getByLabel('聊天输入框');await input.fill('/btw why');await input.press('Enter');await expect(page.getByLabel('临时追问输入框')).toBeVisible()
 expect(await actions(page,'side')).toEqual([{type:'side',session:'s',text:'why'}]);expect(await actions(page,'send')).toHaveLength(0)
 await state(page,{...reply,sideThread:[{id:'a',question:'why',answer:'temporary result'}]});await expect(page.getByRole('log')).toContainText('temporary result')
 await page.getByLabel('清空临时追问').click();expect(await actions(page,'clearSide')).toHaveLength(1)
})
test('the location menu offers the other host for the current session',async({page})=>{
 await setup(page);await page.getByLabel('更多操作').click();await page.getByText('在编辑器中打开').click();expect(await actions(page,'tab')).toEqual([{type:'tab',session:'s'}])
 await state(page,{isTab:true});await page.getByLabel('更多操作').click();await page.getByText('在侧栏中打开').click();expect(await actions(page,'sidebar')).toEqual([{type:'sidebar',session:'s'}])
})

test('multi-select history via Cmd and Shift, open context menu and archive only selected rows',async({page})=>{
 await page.setViewportSize({width:280,height:480});await setup(page)
 const recent=['one','two','three'].map(id=>({...base.session,id,title:id,unread:id==='two'}))
 await state(page,{recent});const draft=page.getByLabel('聊天输入框');await draft.fill('keep it');await page.getByLabel('历史会话').click()
 const rows=page.locator('.history-row .recent-item');await rows.nth(0).click({modifiers:['Meta']});await rows.nth(2).click({modifiers:['Shift']})
 await expect(page.getByText('已选 3 个会话')).toBeVisible();await rows.nth(1).click({modifiers:['Meta']});await rows.nth(2).click({button:'right'})
 const menu=page.getByRole('menu',{name:'所选会话操作'});await expect(menu).toBeVisible();const box=(await menu.boundingBox())!
 expect(box.x+box.width).toBeLessThanOrEqual(280);expect(box.y+box.height).toBeLessThanOrEqual(480)
 await menu.getByText('归档 2 个会话').click();expect(await actions(page,'sessions')).toEqual([{type:'sessions',session:'s',ids:['one','three'],op:'archive'}])
 await expect(draft).toHaveValue('keep it');expect(await actions(page,'load')).toHaveLength(0)
})
test('history menu targets the clicked session and keeps Escape local',async({page})=>{
 await setup(page);await state(page,{recent:[{...base.session,id:'old',title:'older',unread:true,open:true}]});await page.getByLabel('历史会话').click()
 const row=page.locator('.history-row');await expect(row.getByLabel('未读')).toBeVisible();await row.click({button:'right'})
 await expect(page.getByRole('menuitem',{name:'切换到会话'})).toBeFocused();await page.keyboard.press('Escape');await expect(page.locator('.session-context')).toHaveCount(0);await expect(row).toBeVisible()
 await row.click({button:'right'});await page.getByRole('menuitem',{name:'标为已读'}).click();expect((await actions(page,'sessions')).at(-1)).toMatchObject({ids:['old'],op:'read'})
 await row.click({button:'right'});await page.getByRole('menuitem',{name:'复制会话 ID'}).click();expect((await actions(page,'sessions')).at(-1)).toMatchObject({ids:['old'],op:'copyId'})
})

test('question cards keep choices local until confirmed and handle custom answers, skip and keyboard',async({page})=>{
 await page.setViewportSize({width:300,height:590});await setup(page)
 const ask=(id:string,choices:string[],multiSelect=false)=>state(page,{phase:'approval',pending:{kind:'question',id,title:'支持的语言？',detail:'回复将发送给当前模型。',choices,multiSelect}})
 const submit=page.getByRole('button',{name:'提交回答'})
 await ask('one',['中文','英文']);await expect(submit).toBeDisabled()
 await page.getByRole('radio',{name:'中文'}).check();await page.getByRole('radio',{name:'英文'}).check()
 await expect(page.getByRole('radio',{name:'中文'})).not.toBeChecked();expect(await actions(page,'decide')).toHaveLength(0)
 await submit.click();expect((await actions(page,'decide')).at(-1)).toMatchObject({id:'one',approved:true,note:'英文'})
 await ask('two',['中文','英文'],true)
 for(const name of ['中文','英文','其他'])await page.getByRole('checkbox',{name}).check()
 const input=page.getByLabel('输入回答');await input.fill(' 日语 ');await input.press('Enter');await input.press('Enter')
 expect((await actions(page,'decide')).at(-1)).toMatchObject({id:'two',approved:true,note:'中文, 英文, 日语'});expect(await actions(page,'decide')).toHaveLength(2)
 await ask('three',[]);await expect(input).toBeFocused();await input.fill('保密');await input.press('Escape')
 const skip=(await actions(page,'decide')).at(-1);expect(skip).toMatchObject({id:'three',approved:false});expect(skip?.note).toBeUndefined()
 expect(await actions(page,'stop')).toHaveLength(0);expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(300)
})

test('long model IDs wrap beside the credit, context and selection indicators',async({page})=>{
 await page.setViewportSize({width:290,height:700});await setup(page)
 const name='GPT-6.3 Astro '+'LongName'.repeat(12)
 await state(page,{models:[{...models[0],free:true,name},models[1]]})
 await page.locator('.model-picker').click()
 const option=page.getByRole('option').filter({hasText:name})
 await expect(option).toBeVisible()
 expect(await option.evaluate(el=>{
  const label=el.querySelector('span')!
  return label.scrollWidth<=label.clientWidth+1&&label.scrollHeight<=label.clientHeight+1&&el.scrollWidth<=el.clientWidth+1&&el.querySelector('svg')!.getBoundingClientRect().right<=el.getBoundingClientRect().right
 })).toBe(true)
 await page.getByRole('option').filter({hasText:models[1].name}).click()
 expect((await actions(page,'model')).at(-1)).toMatchObject({model:'cloud:catalog-1'})
})

test('local session controls work in the release Webview without sending commands to a model',async({page})=>{
 await setup(page);const input=page.getByLabel('聊天输入框')
 const command=async(text:string)=>{await input.fill(text);await input.press('Enter')}
 await command('/output-style');await page.getByRole('button',{name:/简洁/}).click()
 expect(await actions(page,'outputStyle')).toEqual([{type:'outputStyle',session:'s',value:'concise'}])
 await command('/sandbox');const toggle=page.getByRole('button',{name:/禁止本会话/});await toggle.click()
 expect(await actions(page,'blockCommands')).toEqual([{type:'blockCommands',session:'s',value:true}])
 const session={...base.session,blockCommands:true,outputStyle:'concise' as const}
 await state(page,{session,phase:'thinking'});await expect(page.getByRole('button',{name:/允许逐次确认/})).toBeDisabled()
 await state(page,{session});await page.keyboard.press('Escape');await command('/hooks');await expect(page.getByRole('button',{name:/启用本会话 Hooks/})).toBeDisabled()
 await page.keyboard.press('Escape');await command('/context');await expect(page.getByRole('progressbar')).toHaveAttribute('max','65536')
 await page.keyboard.press('Escape');await command('/agents');await page.getByRole('button',{name:/review/}).click()
 expect((await actions(page,'attach')).at(-1)).toMatchObject({kind:'agent',path:'review'})
 expect(await actions(page,'send')).toHaveLength(0)
})

test('a newer memory snapshot cannot be overwritten by an older draft',async({page})=>{
 await setup(page);await state(page,{memory:'old'})
 const input=page.getByLabel('聊天输入框');await input.fill('/memory');await input.press('Enter')
 const editor=page.getByLabel('项目记忆',{exact:true});await editor.fill('draft')
 await state(page,{memory:'new'});await expect(editor).toHaveValue('draft');await expect(page.getByRole('button',{name:'保存记忆'})).toBeDisabled()
 await page.getByText('加载最新记忆').click();await expect(editor).toHaveValue('new');await editor.fill('updated');await page.getByRole('button',{name:'保存记忆'}).click()
 expect((await actions(page,'memorySave')).at(-1)).toMatchObject({value:'updated',previous:'new'})
})

test('management command arguments never become model prompts',async({page})=>{
 await setup(page);const input=page.getByLabel('聊天输入框')
 for(const text of ['/login sample','/compact instructions','/output-style concise','/effort high','/model catalog-1']){await input.fill(text);await input.press('Enter')}
 expect(await actions(page,'send')).toHaveLength(0)
 expect((await actions(page,'outputStyle'))[0].value).toBe('concise')
 expect((await actions(page,'effort'))[0].effort).toBe('high')
 expect((await actions(page,'model'))[0].model).toBe('cloud:catalog-1')
 await input.fill('/notes release');await input.press('Enter');expect((await actions(page,'send'))[0].text).toBe('/notes release')
})

test('palette filters separately from a draft, switches models and opens the terminal',async({page})=>{
 await page.setViewportSize({width:280,height:680});await setup(page)
 const field=page.getByLabel('聊天输入框'),palette=page.getByLabel('命令菜单'),search=page.getByLabel('筛选命令')
 await field.fill('先保留这段文字');await palette.click();await expect(search).toBeFocused()
 await expect(page.getByRole('group',{name:'上下文'})).toBeVisible();await expect(page.getByRole('group',{name:'自定义'})).toBeVisible()
 await search.fill('model');await search.press('Enter');await expect(page.getByLabel('搜索模型')).toBeFocused();await page.keyboard.press('Escape');await expect(field).toHaveValue('先保留这段文字')
 await palette.click();await search.fill('terminal');await search.press('Enter');expect(await actions(page,'terminalChat')).toHaveLength(1)
 await palette.click();await search.fill('不存在的命令');await search.press('Enter');await expect(page.getByText('没有匹配的命令')).toBeVisible();await search.press('Escape')
 await expect(field).toBeFocused();await expect(field).toHaveValue('先保留这段文字');expect(await actions(page,'send')).toHaveLength(0)
})

test('palette keeps focus mode, thinking and effort in place and wraps long backend IDs',async({page})=>{
 await page.setViewportSize({width:290,height:740});await setup(page)
 await state(page,{models:[{...models[0],name:'GPT-'+'x'.repeat(140),efforts:['none','low','high']}]})
 await page.getByLabel('命令菜单').click();const menu=page.getByRole('dialog',{name:'命令面板'})
 expect(await menu.evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true)
 await menu.getByRole('menuitemcheckbox',{name:'思考',exact:true}).click();expect((await actions(page,'effort')).at(-1)).toMatchObject({model:base.session.model,effort:'none'})
 await menu.getByRole('button',{name:/思考强度/}).click();expect((await actions(page,'effort')).at(-1)).toMatchObject({effort:'low'})
 await menu.getByRole('menuitemcheckbox',{name:'精简视图'}).click();expect((await actions(page,'focus')).at(-1)).toMatchObject({value:true});await expect(menu).toBeVisible()
 await menu.getByRole('button',{name:'报告问题'}).click();expect(await actions(page,'problemReport')).toHaveLength(1);await expect(menu).toHaveCount(0)
})

test('slash rewind pages through all user prompts, handles stale previews and keeps file conflicts read-only',async({page})=>{
 await setup(page);const input=page.getByLabel('聊天输入框');await input.fill('/rewind');await input.press('Enter')
 const dialog=page.getByRole('dialog',{name:'回退到这里'});await expect(dialog).toBeVisible()
 const list=(await actions(page,'rewindPoints'))[0];await dispatch(page,{...list,points:[{id:'recent',text:'recent question',time:5}],more:true})
 await dialog.getByText('更早的提问').click();const older=(await actions(page,'rewindPoints'))[1];expect(older.id).toBe('recent')
 await dispatch(page,{...older,points:[{id:'old',text:'earlier question',time:1}],more:false})
 await expect(dialog.getByRole('button',{name:/earlier question/})).toBeFocused();await page.keyboard.press('Enter')
 const preview=(await actions(page,'rewindPreview'))[0];expect(preview.id).toBe('old');await dispatch(page,{...preview,error:'文件已被修改'})
 await expect(dialog.getByRole('alert')).toContainText('文件已被修改');await expect(dialog.getByRole('button',{name:/仅回退代码/})).toBeDisabled()
 await page.keyboard.press('Escape');await expect(dialog.getByRole('button',{name:/earlier question/})).toBeFocused();await dialog.getByText('recent question').click()
 const fresh=(await actions(page,'rewindPreview'))[1];await dispatch(page,{...fresh,preview:{canRewind:false,filesChanged:[]}})
 await expect(dialog.getByText('没有可恢复的文件。')).toBeVisible();await page.keyboard.press('Enter');expect((await actions(page,'rewind'))[0]).toMatchObject({id:'recent',action:'fork'})
 await expect(dialog).toHaveCount(0);expect(await actions(page,'send')).toHaveLength(0)
})

test('MCP inspection, per-session toggles and configuration errors fit a narrow sidebar',async({page})=>{
 await page.setViewportSize({width:280,height:720});await setup(page)
 const server='long'.repeat(20),key='mcp:'+server,toolNames=[key,'plugin:demo']
 await state(page,{toolNames})
 const input=page.getByLabel('聊天输入框');await input.fill('/mcp');await input.press('Enter')
 const toggle=page.getByRole('switch',{name:'MCP '+server})
 await expect(toggle).toBeChecked();await toggle.click()
 expect(await actions(page,'toolEnabled')).toEqual([{type:'toolEnabled',id:key,session:'s',value:false}])
 await state(page,{toolNames,session:{...base.session,disabledTools:[key]}})
 await expect(toggle).not.toBeChecked();await expect(page.getByText('检查工具')).toHaveCount(0)
 await state(page,{toolNames});await page.getByText('检查工具').click()
 expect(await actions(page,'inspectTool')).toEqual([{type:'inspectTool',session:'s',id:key}])
 await state(page,{toolNames,toolCheck:{key,status:'checking'}});await expect(toggle).toBeDisabled()
 await page.getByText('取消检查').click();expect(await actions(page,'stopInspection')).toHaveLength(1)
 await state(page,{toolNames,toolCheck:{key,status:'ready',tools:[{name:'list_files',description:'<img src=bad>'+server}]}})
 await expect(page.getByText('发现 1 个工具')).toBeVisible();await expect(page.locator('.kw-tools img')).toHaveCount(0)
 expect(await page.locator('.kw-tools').evaluate(el=>el.scrollWidth<=el.clientWidth)).toBeTruthy()
 await state(page,{project:{...base.project!,configError:'工具配置无效'}});await expect(page.getByText('工具配置无效')).toBeVisible()
 expect(await actions(page,'send')).toHaveLength(0)
})

test('send, links and login keep their colors across live theme changes',async({page})=>{
 await setup(page);await page.getByLabel('聊天输入框').fill('draft')
 const send=page.locator('button.send')
 await expect(send).toHaveCSS('background-color','rgb(91, 92, 226)')
 await page.evaluate(()=>document.body.className='vscode-light')
 await expect(send).toHaveCSS('background-color','rgb(75, 80, 204)')
 await send.hover();await expect(send).toHaveCSS('background-color','rgb(59, 63, 168)')
 await page.mouse.move(0,0);await state(page,{profile:undefined,auth:{stage:'signedOut'}})
 const login=page.getByRole('button',{name:'使用 Google 登录'})
 await expect(login).toHaveCSS('background-color','rgb(75, 80, 204)')
 await expect(page.locator('.skyline')).toHaveCSS('color','rgb(64, 85, 212)')
 await page.evaluate(()=>{document.body.className='vscode-high-contrast';document.body.style.setProperty('--vscode-button-background','#000000');document.body.style.setProperty('--vscode-button-foreground','#ffff00')})
 await expect(login).toHaveCSS('background-color','rgb(0, 0, 0)');await expect(login).toHaveCSS('color','rgb(255, 255, 0)')
})

test('gear and /settings request native preferences, wallet opens account and claims once',async({page})=>{
 await setup(page)
 await page.getByRole('button',{name:'聊天设置',exact:true}).click()
 const input=page.getByLabel('聊天输入框');await input.fill('/settings');await input.press('Enter')
 expect(await actions(page,'openSettings')).toHaveLength(2)
 await page.getByLabel('剩余 1 积分',{exact:false}).click();await expect(page.getByText('user@example.org',{exact:true})).toBeVisible()
 await page.getByLabel('返回聊天').click();await page.getByRole('button',{name:'签到领积分',exact:true}).click()
 await state(page,{claiming:true});await expect(page.getByLabel('领取中')).toBeDisabled()
 await state(page,{profile:{...base.profile!,wallet:{...base.profile!.wallet,checked_in:true,free:103}}})
 await expect(page.getByLabel('剩余 103 积分',{exact:false})).toBeVisible();await expect(page.getByLabel('今日已签到')).toBeDisabled()
 expect(await actions(page,'checkin')).toHaveLength(1);expect(await actions(page,'send')).toHaveLength(0)
})

test('width and working labels follow live native preferences without losing the draft',async({page})=>{
 await page.setViewportSize({width:1500,height:800});await setup(page)
 const input=page.getByLabel('聊天输入框');await input.fill('保留草稿')
 for(const width of [768,960,1280]){
  await state(page,{transcriptWidth:width,phase:'thinking',spinnerVerbs:{mode:'replace',verbs:['整理线索']},rows:[{role:'user',text:'测试',time:1,id:'test'}],total:1})
  await expect(page.locator('.working')).toHaveText('整理线索')
  for(const selector of ['.thread','footer .column.bottom'])await expect(page.locator(selector)).toHaveCSS('width',`${width}px`)
  await expect(input).toHaveValue('保留草稿')
 }
 await state(page,{phase:'stopping',spinnerVerbs:{mode:'replace',verbs:['整理线索']}})
 await expect(page.locator('.working')).toHaveText('正在停止')
})

test('retrying an offline login preserves the device and never starts OAuth',async({page})=>{
 await setup(page)
 await state(page,{scope:'guest',profile:undefined,auth:{stage:'offline',error:'暂时无法连接后台'}})
 await page.getByRole('button',{name:'重新连接'}).click()
 expect(await actions(page,'retryLogin')).toHaveLength(1);expect(await actions(page,'login')).toHaveLength(0)
 await state(page,{auth:{stage:'signedIn'}});await expect(page.getByLabel('聊天输入框')).toBeVisible()
})

test('send now passes the queued id and stays disabled during approval',async({page})=>{
 await setup(page)
 const queue=[{id:'later',text:'question',mode:'agent' as const,model:'cloud:catalog-0',effort:'low' as const,labels:[]}]
 await state(page,{phase:'thinking',queue})
 await page.getByLabel('1 条排队消息').click()
 await page.getByLabel('立即发送',{exact:true}).click()
 expect((await actions(page,'sendQueuedNow')).at(-1)?.id).toBe('later')
 await state(page,{phase:'stopping',queue});await expect(page.getByLabel('立即发送',{exact:true})).toBeDisabled()
})

test('permissions load, validate, save, and delete in a narrow panel',async({page})=>{
 await page.setViewportSize({width:312,height:760});await setup(page)
 const input=page.getByLabel('聊天输入框');await input.fill('/permissions');await input.press('Enter')
 const respond=async(type:string,result:unknown,error?:string)=>{
   const m=(await actions(page,type)).at(-1)!
   await dispatch(page,{type:'panelResult',request:m.panelRequest,result,error});return m
 }
 await expect.poll(async()=>(await actions(page,'permissionList')).length).toBe(1)
 await respond('permissionList',{version:'1',rules:[]})
 await page.getByLabel('添加拒绝规则').click()
 const field=page.getByRole('textbox',{name:'权限规则',exact:true})
 await field.fill('BadRule');await field.press('Enter');await respond('permissionChange',null,'不支持此工具')
 await expect(page.getByRole('alert')).toContainText('不支持此工具');await expect(field).toHaveValue('BadRule')
 const item={rule:'Read(private/**)',behavior:'deny',source:'userSettings'}
 await field.fill(item.rule);await page.getByLabel('保存范围').selectOption(item.source);await field.press('Enter')
 const req=await respond('permissionChange',{rules:[item],version:'2'})
 expect(req).toMatchObject({...item,remove:false,version:'1'})
 const del=page.getByLabel('删除拒绝规则 Read(private/**)');await del.click();await page.getByRole('button',{name:'删除规则',exact:true}).click()
 expect(await respond('permissionChange',{rules:[],version:'3'})).toMatchObject({...item,remove:true,version:'2'})
 await expect(del).toHaveCount(0);expect(await actions(page,'send')).toHaveLength(0)
})

test('MCP project editor keeps a rejected draft, supports removal and fits at 280px',async({page})=>{
 await page.setViewportSize({width:280,height:720});await setup(page)
 const project={...base.project!,configVersion:'missing'}
 await state(page,{project});const input=page.getByLabel('聊天输入框');await input.fill('/mcp');await input.press('Enter')
 await page.getByText('＋ 添加 MCP 服务').click()
 await page.getByLabel('服务名称').fill('demo');await page.getByLabel('启动程序').fill('node');await page.getByLabel('命令参数').fill('my file.js\n--verbose')
 expect(await page.locator('.kw-mcp-edit').evaluate(el=>el.scrollWidth<=el.clientWidth)).toBeTruthy()
 const reply=async(error?:string)=>page.evaluate(error=>{const last=(window as any).out.filter((m:Action)=>m.type==='changeMcp').at(-1);dispatchEvent(new MessageEvent('message',{data:{type:'panelResult',request:last.panelRequest,error}}))},error)
 await page.getByText('保存服务').click();await expect(page.getByText('等待确认…')).toBeDisabled()
 expect((await actions(page,'changeMcp'))[0]).toMatchObject({name:'demo',args:['my file.js','--verbose'],version:'missing',remove:false})
 await reply('拒绝保存');await expect(page.getByText('拒绝保存')).toBeVisible();await expect(page.getByLabel('服务名称')).toHaveValue('demo')
 await page.getByText('保存服务').click();await state(page,{project:{...project,configVersion:'v2'},toolNames:['mcp:demo']});await reply()
 await page.getByLabel('移除 MCP 服务 demo').click();await page.getByText('确认移除').click()
 expect((await actions(page,'changeMcp'))[2]).toMatchObject({name:'demo',version:'v2',remove:true})
 await reply();expect(await actions(page,'send')).toHaveLength(0);expect(await actions(page,'inspectTool')).toHaveLength(0)
})
