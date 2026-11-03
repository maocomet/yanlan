import{it,expect}from'vitest';import{readFileSync}from'node:fs';import{runInNewContext}from'node:vm';
const window:{YanlanMemoryLayout?:{scatter:(seed:string,ids:string[],width:number,height:number)=>Map<string,{x:number;y:number}>}}={};runInNewContext(readFileSync('ui/memory-layout.js','utf8'),{window});
it('uses stable id-seeded scatter with finite pixel-space collision tests at mobile widths',()=>{
 for(const width of[324,354,394,800])for(let seed=0;seed<30;seed++){
  const ids=Array.from({length:12},(_,n)=>'fixture-'+seed+'-'+n),scatter=window.YanlanMemoryLayout!.scatter,a=scatter('agent:sky:v1',ids,width,420),b=scatter('agent:sky:v1',[...ids].reverse(),width,420);
  expect(JSON.stringify([...a])).toBe(JSON.stringify([...b]));const points=[...a.values()];
  for(const p of points){expect(p.x).toBeGreaterThan(0);expect(p.x).toBeLessThan(100);expect(p.y).toBeGreaterThan(0);expect(p.y).toBeLessThan(100);}
  for(let i=0;i<points.length;i++)for(let j=i+1;j<points.length;j++)expect(Math.hypot((points[i]!.x-points[j]!.x)/100*width,(points[i]!.y-points[j]!.y)/100*420)).toBeGreaterThanOrEqual(48);
 }
});
