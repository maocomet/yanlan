'use strict';
importScripts('./memory-sky-layout.js');
onmessage=({data})=>{try{const start=performance.now();const map=YanlanSkyLayout.layout(data.seed,data.ids,data.links,{pinned:new Map(data.pinned),iterations:data.ids.length>500?0:180});postMessage({positions:[...map],elapsed:performance.now()-start});}catch{postMessage({error:'layout_unavailable'});}};
