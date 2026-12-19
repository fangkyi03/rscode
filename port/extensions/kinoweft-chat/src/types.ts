export const modes = {agent:'手动',edits:'接受编辑',bypass:'跳过确认',plan:'计划',ask:'只读'} as const
export type Mode=keyof typeof modes
export const effortLabels = {default:'自动',none:'关闭',minimal:'极低',low:'低',medium:'中',high:'高',xhigh:'超高',max:'最大'} as const
export type Effort=keyof typeof effortLabels
export function supportedEfforts(model?:Model):Effort[]{return (Object.keys(effortLabels) as Effort[]).filter(level=>level==='default'||model?.efforts?.includes(level))}
export function effortFor(model:Model|undefined,preferred:unknown):Effort{return supportedEfforts(model).find(level=>level===preferred)??'default'}
export type Data=Record<string,unknown>
export type Model={id:string; name:string; provider:string; source:'cloud'; tools:boolean; vision:boolean; free:boolean; context:number; max_output:number; input_price:number; output_price:number; cache_price:number; efforts?:Effort[]}
export type Profile={user:{id:string; name?:string; email:string}; wallet:{paid:number;free:number;streak:number;checked_in:boolean}}
export type Call={id:string; name:string; arguments:Data; signature?:string}
export type Tool={name:string; description:string; parameters:Data}
export type Message={role:'system'|'assistant'|'user'|'tool'; content:string; images?:string[]; tool_calls?:Call[]; name?:string; tool_call_id?:string}
export type Usage={input_tokens:number;output_tokens:number;reasoning_tokens?:number;points:number;wallet:string}
export function usageAmount(usage:Usage){
  return usage.wallet==='paid'?`¥${usage.points}`:`${usage.points} 积分`
}
export type SessionUsage=Omit<Usage,'points'|'wallet'>&{paid:number;free:number}
export type Receipt=Usage & {id:string;model:string;status:string;created_at:number}
export type Attachment={id:string;reference?:string;label:string;kind:'image'|'text'|'path'|'selection'|'folder'|'terminal'|'tabs'|'diagnostics'|'skill'|'agent'|'command'|'rule'|'memory';body:string;path?:string}
export type Chip=Omit<Attachment,'body'> & {preview?:string}
export type Entry={id:string; model:string; modelName:string; effort?:Effort; time:number; message:Message; prompt?:string; labels?:string[]; usage?:Usage; partial?:boolean; error?:string; modelUnavailable?:boolean; bookmark?:boolean; mode:Mode; todos?:Todo[];call?:string; patch?:string; duration?:number; turn:string; compact?:boolean}
export type PlanComment={id:string;start:number;end:number;text:string}
export type PlanReview={id:string;comments:PlanComment[]}
export type RewindPoint={id:string;text:string;time:number}
export type RewindPreview={checkpoint:string;canRewind:boolean;filesChanged:string[];insertions:number;deletions:number}
export type RewindAction='fork'|'both'|'session'|'code'
export type ToolCheck={key:string;status:'checking'|'ready'|'failed';tools?:{name:string;description:string}[];reason?:string}
export type Session={disabledTools?:string[];outputStyle?:'default'|'concise'|'explanatory';blockCommands?:boolean;plan?:PlanReview;id:string; title:string; parent?:string; updated:number; model:string; mode:Mode; effort:Effort; archived:boolean; revision:number; entries:Entry[]; group?:string; pinned?:boolean}
export type Summary=Omit<Session,'entries'|'revision'|'effort'|'plan'> & {excerpt?:string;open?:boolean;unread?:boolean;running?:boolean;pending?:boolean;count?:number}
export type Row=Omit<Entry,'message'> & {role:Message['role'];text:string;tool?:string;calls?:string[]}
export type Edit={id:string;session:string;turn:string;path:string;before:string|null;after:string|null;mode?:number;state:'pending'|'applied'|'reverted';time:number}
export type Change=Pick<Edit,'id'|'turn'|'path'|'state'|'time'> & {added:number;removed:number}
export type Approval={canBypass?:boolean;canAcceptEdits?:boolean;selected?:number[];decided?:number[];modified?:boolean;revision?:number;id:string;kind:'read'|'edit'|'delete'|'command'|'external'|'undo'|'question';title:string;detail:string;diff?:string;path?:string;choices?:string[];multiSelect?:boolean;canRemember?:boolean;hunks?:number;proposal?:Pick<Edit,'before'|'after'|'path'>}
export type Decision={bypass?:boolean;acceptEdits?:boolean;revision?:number;replacement?:string;approved:boolean;remember?:boolean;note?:string;selected?:number[]}
export type Definition={name:string;description:string;path?:string;userOnly?:boolean;edits?:boolean}
export type ProjectInfo={rules:string[];agents:Definition[];skills:Definition[];commands:Definition[];hooks:string[];configVersion?:string;configError?:string}
export type Todo={content:string;status:'pending'|'in_progress'|'completed'}
export type Job={totalBytes?:number;truncated?:boolean;toolUseId?:string;target?:string;pending?:boolean;canDetach?:boolean;id:string;title:string;state:'running'|'done'|'failed'|'stopped';output:string;started:number}
export type Prompt={messageId?:string;text:string;attachments:Attachment[];mode:Mode;model:string;effort:Effort;retry?:Entry}
export type SideExchange={id:string;question:string;answer:string;pending?:boolean;error?:string}
export type Phase='idle'|'thinking'|'streaming'|'approval'|'tool'|'stopping'
export type AuthState={stage:'restoring'|'signedOut'|'opening'|'waiting'|'exchanging'|'expired'|'offline'|'signedIn'|'signingOut';error?:string;attempt?:string;opened?:boolean;canCopy?:boolean}
export type BrowserState={url:string;title:string;screenshot?:string;markdown?:string;userControl:boolean;busy:boolean;updatedAt:number}
export type PublicState={
  browser?:BrowserState;
  transcriptWidth?:number;spinnerVerbs?:import('./preferences.ts').SpinnerVerbs;
  permissionRules?:import('./permissions.ts').PermissionRule[];workspaceRoot?:string;
  scrollToBottomOnSend?:boolean;contextUsageThreshold?:number;showMessageTimestamps?:boolean;pinPrompt?:boolean;earlier?:boolean;later?:boolean;useCtrlEnterToSend?:boolean;escapeStopsGeneration?:boolean;enableNewConversationShortcut?:boolean;enableReopenClosedSessionShortcut?:boolean;allowDangerouslySkipPermissions?:boolean;promptSuggestions?:boolean;continueAfterReload?:boolean;useTerminal?:boolean;
  claiming?:boolean;auth?:AuthState;localLogin?:boolean;
  scope:string;workspace:string;trusted:boolean;profile?:Profile;models:Model[];catalogVersion?:number;loading?:boolean;authBusy?:boolean;
  session:Summary;effort:Effort;rows:Row[];total:number;phase:Phase;activity?:string;plan?:PlanReview;queuePaused?:boolean;queue:{id:string;text:string;labels:string[];model?:string;mode?:Mode;effort?:Effort}[];changes:Change[];pending?:Approval;
  attachments:Chip[];automatic?:Chip;usage?:SessionUsage;estimated:number;error?:string;notice?:string;recent:Summary[];jobs:Job[];toolNames:string[];toolCheck?:ToolCheck;skillNames:string[];
  project?:ProjectInfo;memory?:string;usingMemory?:boolean;rules?:string[];todos?:Todo[];hookEnabled?:boolean;cliReady?:boolean;sideThread?:SideExchange[];stream?:string;streamModel?:string;isTab:boolean;focusMode:boolean;attachOpenFile:boolean;attachSelection:boolean;readApproved:boolean;cloudError?:string;
}
export type Action={type:string;session?:string;[key:string]:unknown}
export const isData=(v:unknown):v is Data=>!!v&&typeof v==='object'&&!Array.isArray(v)
export function check(ok:unknown,message:string):asserts ok { if(!ok)throw new Error(message) }
export function required(v:unknown,limit=1000){ check(typeof v==='string'&&v.trim()&&v.length<=limit,'参数无效');return v }
export function err(e:unknown) {return e instanceof Error?e.message:String(e)}
export const modelKey=(m:Model)=>`${m.source}:${m.id}`
const modelFamilyRank=(model:Model)=>{
 const text=`${model.provider} ${model.id} ${model.name}`.toLowerCase()
 if(/\b(gpt|openai|o[134]-|chatgpt)\b/.test(text))return 0
 if(/\b(claude|anthropic)\b/.test(text))return 1
 if(/\b(gemini|google)\b/.test(text))return 2
 if(/\b(deepseek)\b/.test(text))return 3
 if(/\b(minimax|abab)\b/.test(text))return 4
 return 5
}
/** The gateway response order is not a UI contract, so keep provider families stable. */
export function orderedModels(models:Model[]){
 return models.map((model,index)=>({model,index})).sort((a,b)=>{
   const family=modelFamilyRank(a.model)-modelFamilyRank(b.model)
   return family||a.index-b.index
 }).map(item=>item.model)
}
export const MAX_BYTES=12_000_000
export type Match=Pick<Row,'id'|'role'|'modelName'|'time'|'text'>
export function preferredEffort(model:Model|undefined,saved:unknown,fallback:unknown){
 const preferred=saved==null||saved==='max'?fallback:saved
 return effortFor(model,preferred==='max'?'default':preferred)
}
