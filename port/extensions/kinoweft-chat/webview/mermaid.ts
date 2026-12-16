import {renderMermaidSVGAsync,THEMES} from 'beautiful-mermaid'

type MermaidWindow=Window & {KinoWeftMermaid?:typeof render}
function render(source:string,light:boolean){
  return renderMermaidSVGAsync(source,{...(light?THEMES['github-light']:THEMES['one-dark']),transparent:true})
}
;(window as MermaidWindow).KinoWeftMermaid=render
