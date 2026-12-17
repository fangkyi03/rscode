import type {Diagnostic,Range,Uri} from 'vscode'
import {redact} from './processes.ts'
import {isData} from './types.ts'

export function relevantProblems(items:readonly Diagnostic[],selection:Range){
 const matches=items.filter(d=>d.severity<=1&&d.range.intersection(selection))
 const exact=matches.filter(d=>d.range.isEqual(selection))
 return exact.length?exact:matches
}
const location=(file:string,r:Range)=>`${file}:${r.start.line+1}:${r.start.character+1}`
export function problemDetails(file:string,items:Diagnostic[],dirty:boolean,relative:(uri:Uri)=>string|undefined){
 const detail=items.slice(0,30).map(d=>{
  const code=typeof d.code==='object'?d.code.value:d.code
  const origin=[d.source,code].filter(v=>v!==undefined&&v!=='').join(' ')
  const notes=d.relatedInformation?.slice(0,8).flatMap(info=>{
   const name=relative(info.location.uri)
   return name?[`相关位置 ${location(name,info.location.range)} ${info.message}`]:[]
  })??[]
  return [`${d.severity===0?'错误':'警告'} ${location(file,d.range)}${origin?' ('+origin+')':''}`,d.message,...notes].join('\n')
 })
 if(dirty)detail.unshift('此文件有未保存的更改，磁盘上的行号和内容可能不同。')
 return redact(detail.join('\n\n')).slice(0,32000)
}
export function failureDetails(value:unknown,at?:string){
 if(!isData(value)||!isData(value.message))return
 const {test,message}=value
 const label=isData(test)&&typeof test.label==='string'?test.label.replace(/^\$\([\w~-]+\)\s*/,''):''
 const detail=isData(message.message)?message.message.value:message.message
 if(typeof detail!=='string')return
 const lines=[label&&'测试用例 '+label,at&&'失败位置 '+at,detail]
 if(typeof message.expectedOutput==='string')lines.push('预期输出\n'+message.expectedOutput)
 if(typeof message.actualOutput==='string')lines.push('实际输出\n'+message.actualOutput)
 return redact(lines.filter(Boolean).join('\n\n')).slice(0,32000)
}

// Only include source and bounded text outputs, never rendered HTML or binary data.
export function cellDetails(file:string,index:number,source:string,outputs:readonly {items:readonly {mime:string;data:Uint8Array}[]}[],dirty:boolean){
 const errorMime='application/vnd.code.notebook.error'
 let error=false,remaining=32000
 const parts=[`${file} · 单元格 ${index+1}${dirty?'（未保存）':''}`,source]
 for(const output of outputs){
   const item=output.items.find(v=>v.mime===errorMime)??output.items.find(v=>['text/plain','application/vnd.code.notebook.stdout','application/vnd.code.notebook.stderr','application/json'].includes(v.mime))
   if(!item)continue
   if(item.mime===errorMime)error=true
   if(remaining<=0)continue
   const chunk=new TextDecoder().decode(item.data.subarray(0,remaining))
   parts.push('输出\n'+chunk+(item.data.length>remaining?'\n（已截断）':''))
   remaining-=Math.max(64,item.data.length)
 }
 return {error,body:redact(parts.join('\n\n'))}
}
