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
