// An original pixel landscape that scales down with the secondary sidebar.
export function Skyline({compact=false}:{compact?:boolean}){
 return <svg class={compact?'mascot':'skyline'} aria-hidden="true" viewBox={compact?'60 33 37 35':'0 0 200 67'} fill="currentColor" shape-rendering="crispEdges">
   <path opacity=".24" d="M0 64h200v.6H0zM4 61h14v-2h5v-3h6v3h8v2h5v3H4zM128 62h10v-4h10v-3h8v-3h8v4h7v3h9v3h12v2h-64z"/>
   <path opacity=".19" d="M14 24h7v-4h9v-3h15v4h8v3h6v3H14zM114 32h6v-4h9v-3h10v5h9v4h-34z"/>
   <path opacity=".82" d="M168 6h8v2h-6v3h-3v5h-2v6h3v4h4v2h7v-2h3v2h-2v2h-13v-2h-4v-3h-3V13h3V9h5z"/>
   <g class="starlight"><path d="M65 9h1v2h2v1h-2v2h-1v-2h-2v-1h2zM188 40h1v2h2v1h-2v2h-1v-2h-2v-1h2zM26 42h1v1h-1zM145 8h1v1h-1zM92 21h1v1h-1zM115 47h1v1h-1zM50 53h1v1h-1z"/></g>
   <g fill="var(--accent)"><path d="M78 41h3v5h-3zM73 45h14v2h3v10h-4v3h-3v4h-4v-4h-5v4h-4v-7h-3V47h3v-2zM62 51h3v6h-3zM92 51h3v6h-3z"/>
     <path opacity=".7" d="M77 38h5v4h-5z"/><path fill="var(--bg)" d="M70 48h17v7H70z"/><path class="visor" d="M73 50h2v3h-2zM82 50h2v3h-2z"/>
   </g>
 </svg>
}
