import {applyPatch,formatPatch} from 'diff'
import {createDiff} from './files.ts'
import {check,type Approval,type Decision} from './types.ts'

// The proposed text, the editable draft and the user's selected hunks have different lifetimes.
// Only the extension host can provide replacement bytes to the CLI. Never accept them from a Webview action.
export class EditReview {
  private readonly request:Approval
  private readonly base:string
  private readonly candidate:string
  private draft:string
  private patch:ReturnType<typeof createDiff>
  constructor(request:Approval){
    const proposal=request.proposal
    check(proposal&&typeof proposal.before==='string'&&typeof proposal.after==='string'&&request.hunks,'该更改需整体确认')
    this.request=request;this.base=proposal.before;this.draft=this.candidate=proposal.after
    this.patch=createDiff(proposal.path,this.base,this.candidate)
  }
  get selected(){return this.request.selected??this.patch.hunks.map((_,index)=>index)}
  get preview(){
    const selected=this.selected
    let after=this.draft
    if(!selected.length)after=this.base
    else if(selected.length!==this.patch.hunks.length){
      const hunks=this.patch.hunks.filter((_,i)=>selected.includes(i))
      const result=applyPatch(this.base,{...this.patch,hunks})
      check(result!==false,'无法预览所选更改，请重置后重试');after=result
    }
    return {path:this.request.proposal!.path,before:this.base,after}
  }
  get locations(){
    let offset=0
    const selected=new Set(this.selected)
    return this.patch.hunks.map((h,i)=>{
      const lines=selected.has(i)?h.newLines:h.oldLines
      const start=Math.max(0,h.oldStart-1+offset),end=start+Math.max(1,lines)-1
      offset+=lines-h.oldLines
      const prefix=h.lines.findIndex(l=>l.startsWith('-')||l.startsWith('+'))
      return {start,end,line:Math.min(end,start+Math.max(0,prefix)),index:i}
    })
  }
  select(indices:number[],decided?:number[]){
    check(indices.every(i=>Number.isSafeInteger(i)&&i>=0&&i<this.patch.hunks.length),'差异块不存在')
    const set=new Set(indices),prev=new Set(this.selected)
    const changed=this.patch.hunks.flatMap((_,i)=>prev.has(i)!==set.has(i)?[i]:[])
    this.request.selected=[...set].sort((a,b)=>a-b)
    this.request.decided=[...new Set([...(this.request.decided??[]),...(decided??changed)])]
    this.request.revision=(this.request.revision??0)+1
    return this.preview
  }
  changeAt(line:number,keep:boolean){
    const location=this.locations.find(h=>line>=h.start&&line<=h.end);check(location,'光标不在可审阅的更改中')
    const set=new Set(this.selected)
    if(keep)set.add(location.index);else set.delete(location.index)
    return this.select([...set],[location.index])
  }
  rewrite(text:string){
    check(!text.includes('\0')&&Buffer.byteLength(text)<=2*1024*1024,'修改后需为 2 MB 以内的文本')
    this.draft=text;this.patch=createDiff(this.request.proposal!.path,this.base,text)
    this.request.revision=(this.request.revision??0)+1;this.request.modified=text!==this.candidate
    this.request.diff=formatPatch(this.patch);this.request.hunks=this.patch.hunks.length
    this.request.decided=[];this.request.selected=this.patch.hunks.map((_,i)=>i)
    return this.preview
  }
  reset(){return this.rewrite(this.candidate)}
  confirm(d:Decision){
    check((d.revision??0)===(this.request.revision??0),'预览已变化，请核对最新差异后再次确认')
    if(d.selected){
      const current=this.selected
      check(d.selected.length===current.length&&d.selected.every((n,i)=>n===current[i]),'预览已变化，请核对最新差异后再次确认')
    }
    const {after}=this.preview;check(after!==this.base,'未选择任何更改')
    return {...d,selected:undefined,replacement:after}
  }
}
