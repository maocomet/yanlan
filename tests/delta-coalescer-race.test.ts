import{it,expect}from'vitest';import{DeltaCoalescer}from'../src/sse/stream-writer.js';
it('does not duplicate or lose tokens appended while the previous durable write is pending',async()=>{
 let release!:()=>void;const waiting=new Promise<void>(resolve=>{release=resolve});const saved:string[]=[];
 const coalescer=new DeltaCoalescer({windowMs:10000,write:async p=>{if(!saved.length)await waiting;saved.push(p.delta);}});
 coalescer.append('m','A');const first=coalescer.flush();coalescer.append('m','B');const second=coalescer.flush();release();await Promise.all([first,second]);await coalescer.flush();expect(saved).toEqual(['A','B']);
});
