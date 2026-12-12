import { settings, star } from './constants.js';

export const extent=10.8;
export const steps=100;
export const memoryRadius=weight=>.067+.023*(weight??0);
const size=steps+1;
const spacing=extent*2/steps;
const offset=(row,col)=>row*size+col;
const position=i=>(i-steps/2)*spacing;
const gaussian=(distance2,spread)=>Math.exp(-distance2/(2*spread*spread));
export const starWell=(x,z)=>-star.depth*gaussian((x-star.x)**2+(z-star.z)**2,star.spread);

function heightField(points) {
  const wells=points.filter(point=>point.weight>0).map(({x,z,weight})=>({
    x,z,depth:.72*weight,spread:.25+.28*weight,
  }));
  const buckets=new Map(), cell=2.45, key=(a,b)=>a*64+b;
  for (const well of wells) {
    const a=Math.floor(well.x/cell),b=Math.floor(well.z/cell);
    for (let i=a-1;i<=a+1;i++) for (let j=b-1;j<=b+1;j++) {
      const id=key(i,j);
      if (!buckets.has(id)) buckets.set(id,[]);
      buckets.get(id).push(well);
    }
  }
  return (x,z)=>{
    let y=starWell(x,z);
    for (const well of buckets.get(key(Math.floor(x/cell),Math.floor(z/cell)))??[]) {
      const dx=x-well.x,dz=z-well.z;
      if (Math.abs(dx)>2.45||Math.abs(dz)>2.45) continue;
      y-=well.depth*gaussian(dx*dx+dz*dz,well.spread);
    }
    return y;
  };
}

export function geometry(sample) {
  const ground=[...sample.memories,...(sample.core)];
  const height=heightField(ground);
  const positions=new Float32Array(size*size*3);
  const indices=new Uint16Array(steps*steps*6);
  const grid=new Uint16Array(size*steps*4);
  let face=0, line=0;
  for (let row=0;row<size;row++) {
    const z=position(row);
    for (let col=0;col<size;col++) {
      const i=offset(row,col), x=position(col);
      positions.set([x,height(x,z),z],i*3);
      if (row<steps&&col<steps) {
        const next=offset(row+1,col);
        indices.set([i,next,i+1,i+1,next,next+1],face);
        face+=6;
      }
      if (col<steps) {grid.set([i,i+1],line);line+=2;}
      if (row<steps) {grid.set([i,i+size],line);line+=2;}
    }
  }
  // Sample the actual triangle under the query for visibility and contact.
  function floor(x,z) {
    const col=(x+extent)/spacing,row=(z+extent)/spacing;
    if (col<0||row<0||col>=steps||row>=steps) return -Infinity;
    const c=Math.floor(col),r=Math.floor(row),u=col-c,v=row-r;
    const i=offset(r,c)*3+1,j=i+size*3;
    return u+v<=1
      ?positions[i]*(1-u-v)+positions[i+3]*u+positions[j]*v
      :positions[j+3]*(u+v-1)+positions[j]*(1-u)+positions[i+3]*(1-v);
  }
  const above=(x,z,gap)=>[x,floor(x,z)+gap,z];
  const byId=new Map(ground.map(point=>[point.id,point]));
  const edges=[];
  for (const [from,to,reason] of sample.relationships) {
    const a=byId.get(from),b=byId.get(to);
    if (!a||!b) continue;
    const segments=Math.ceil(Math.hypot(b.x-a.x,b.z-a.z)/.10);
    const points=Array.from({length:segments+1},(_,i)=>{
      const t=i/segments;
      return above(a.x+(b.x-a.x)*t,a.z+(b.z-a.z)*t,.038);
    });
    edges.push({from,to,reason,time:(a.time+b.time)/2,points});
  }
  const points=ground.map(entry=>({...entry,coords:above(entry.x,entry.z,entry.kind==='memory'?memoryRadius(entry.weight)+.05:.11)}));
  for (const entry of settings) {
    const {yaw,pitch}=entry;
    const r=star.radius+.028;
    points.push({...entry,coords:[star.x+r*Math.sin(yaw)*Math.cos(pitch),star.y+r*Math.sin(pitch),star.z+r*Math.cos(yaw)*Math.cos(pitch)]});
  }
  for (const entry of sample.people??[]) points.push({...entry,coords:above(entry.x,entry.z,.12)});
  for (const entry of sample.reviews) {
    // A separate altitude band. The todo points never enter the height function.
    points.push({...entry,coords:[entry.x,entry.altitude,entry.z]});
  }
  return {positions,indices,grid,floor,height,points,edges};
}
