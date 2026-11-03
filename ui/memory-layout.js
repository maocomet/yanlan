/* Shared, deterministic paper-sky geometry. No private text, storage, network or timers. */
(()=>{
 'use strict';
 const hash=s=>{let n=2166136261;for(const c of s)n=Math.imul(n^c.codePointAt(0),16777619)>>>0;n^=n>>>16;n=Math.imul(n,0x7feb352d);n^=n>>>15;n=Math.imul(n,0x846ca68b);return(n^(n>>>16))>>>0;};
 function scatter(seed,ids,width=320,height=420){
  const positions=new Map(),centers=[],padding=28,w=Math.max(100,width-2*padding),h=Math.max(100,height-2*padding);
  const ordered=[...new Set(ids)].sort((a,b)=>hash(seed+a)-hash(seed+b)||a.localeCompare(b));
  for(const id of ordered){let best,bestDistance=-1;
   for(let i=0;i<24;i++){
    const x=padding+hash(seed+id+':x:'+i)/4294967295*w,y=padding+hash(seed+id+':y:'+i)/4294967295*h;
    const distance=Math.min(Infinity,...centers.map(p=>Math.hypot(x-p.x,y-p.y)));
    if(distance>bestDistance){best={x,y};bestDistance=distance;}if(distance>=52)break;
   }
   centers.push(best);
   positions.set(id,{x:best.x/width*100,y:best.y/height*100});
  }return positions;
 }
 window.YanlanMemoryLayout={scatter,hash};
})();
