import { angle, clamp, travel } from '../room/locomotion.js';
import { star } from './constants.js';

export const flightStart={x:1.9,y:4.25,z:9.35,yaw:.143,pitch:-.43,fov:60,sx:0,sy:0};
export const orbitStart={yaw:.40,pitch:.65,zoom:1};
export const cameraClearance=.43;
const boundary=10.25;
const radius=star.radius+.29;
const maxHeight=8.6;
const radians=Math.PI/180;
const mix=(a,b,t)=>a+(b-a)*t;
const smooth=t=>t*t*(3-2*t);
export const clamp01=t=>clamp(t,0,1);

export function orbitCamera({yaw,pitch,zoom},w,h) {
  const span=Math.max(5.6,5.8*h/w)/zoom;
  const distance=29;
  return {x:.09+distance*Math.cos(pitch)*Math.sin(yaw),
    y:-.27+distance*Math.sin(pitch),z:.18+distance*Math.cos(pitch)*Math.cos(yaw),
    yaw,pitch:-pitch,fov:2*Math.atan(span/distance)/radians,sx:0,sy:0};
}
export function functionCamera(w,h,focused=0) {
  const camera=orbitCamera({yaw:0,pitch:Math.PI/2-.001,zoom:1.09+.29*focused},w,h);
  return {...camera,x:.55*focused,y:29,z:.025-1.22*focused};
}
export function interpolate(from,to,t) {
  if (t<=0) return from;
  if (t>=1) return to;
  return {x:mix(from.x,to.x,t),y:mix(from.y,to.y,t),z:mix(from.z,to.z,t),
    yaw:angle(from.yaw+angle(to.yaw-from.yaw)*t),pitch:mix(from.pitch,to.pitch,t),
    fov:mix(from.fov,to.fov,t),sx:mix(from.sx,to.sx,t),sy:mix(from.sy,to.sy,t)};
}
export function eyeClear({x,y,z},floor) {
  return y>=floor(x,z)+cameraClearance-1e-7&&
    (x-star.x)**2+(y-star.y)**2+(z-star.z)**2>=radius**2;
}
export function advance(view,side,forward,lift,elapsed,floor) {
  const dt=clamp(elapsed,0,travel.maxDelta)/1000;
  const speed=2.5*dt/Math.max(1,Math.hypot(side,forward));
  const c=Math.cos(view.yaw),s=Math.sin(view.yaw);
  const dx=speed*(side*c-forward*s),dz=speed*(-side*s-forward*c),dy=lift*1.85*dt;
  const count=Math.max(1,Math.ceil(Math.hypot(dx,dz,dy)/travel.step));
  let next=view;
  for (let i=0;i<count;i++) {
    const x=clamp(next.x+dx/count,-boundary,boundary);
    const z=clamp(next.z+dz/count,-boundary,boundary);
    for (const axes of [{x,z},{x},{z}]) {
      const candidate={...next,...axes};
      candidate.y=Math.max(candidate.y,floor(candidate.x,candidate.z)+cameraClearance);
      if (eyeClear(candidate,floor)) {next=candidate;break;}
    }
    const raised={...next,y:clamp(next.y+dy/count,floor(next.x,next.z)+cameraClearance,maxHeight)};
    if (eyeClear(raised,floor)) next=raised;
  }
  return next;
}
export function look(view,dx,dy) {
  return {...view,yaw:angle(view.yaw-dx*travel.look),pitch:clamp(view.pitch+dy*travel.look,-1.40,1.15)};
}

export function sees(pose,coords,kind,floor) {
  const [x,y,z]=coords;
  let vx=pose.x-x,vy=pose.y-y,vz=pose.z-z;
  const length=Math.hypot(vx,vy,vz);
  if (length<=.10) return false;
  vx/=length;vy/=length;vz/=length;
  const dx=star.x-x,dy=star.y-y,dz=star.z-z;
  const depth=dx*vx+dy*vy+dz*vz;
  if (kind==='setting'&&depth>-.05) return false;
  const d2=dx*dx+dy*dy+dz*dz-depth*depth;
  if (depth>0&&d2<star.radius**2&&depth-Math.sqrt(star.radius**2-d2)<length) return false;
  const step=.15/Math.max(.1,Math.hypot(vx,vz));
  for (let t=.028;t<length;t+=step) {
    const px=x+vx*t,py=y+vy*t,pz=z+vz*t;
    if (py>.05&&vy>=0) break;
    if (py<floor(px,pz)-.012) return false;
  }
  return true;
}
function aimed(coords,pose) {
  const dx=pose.x-coords[0],dz=pose.z-coords[2];
  return {...pose,yaw:Math.atan2(dx,dz),pitch:Math.atan2(coords[1]-pose.y,Math.hypot(dx,dz)),sx:0,sy:0};
}
export function lookout(entry,origin,floor,wide=false) {
  const [x,y,z]=entry.coords;
  const bearing=Math.atan2(origin.x-x,origin.z-z);
  const bearings=entry.kind==='setting'?[bearing,entry.yaw,entry.yaw-.50,entry.yaw+.50]
    :[bearing,bearing+.85,bearing-.85,bearing+Math.PI];
  const distance=wide?6.9:entry.kind==='setting'?3.25:3.6;
  for (const dy of (entry.kind==='setting'?[.85,2.25,3.65]:[2.4,3.5,4.7])) {
    for (const angle of bearings) {
      const xx=clamp(x+Math.sin(angle)*distance,-boundary,boundary);
      const zz=clamp(z+Math.cos(angle)*distance,-boundary,boundary);
      const pose={x:xx,y:Math.min(maxHeight,Math.max(y+dy,floor(xx,zz)+.48)),z:zz,fov:wide?51:57};
      if (eyeClear(pose,floor)&&sees(pose,entry.coords,entry.kind,floor)) return aimed(entry.coords,pose);
    }
  }
  const pose={x:clamp(x,-boundary,boundary),y:Math.min(8.6,y+5.8),z:clamp(z+.23,-boundary,boundary),fov:57};
  return aimed(entry.coords,pose);
}

function distance(a,b) {
  return Math.hypot(b.x-a.x,b.y-a.y,b.z-a.z);
}
function clearSegment(from,to,floor) {
  const samples=Math.ceil(distance(from,to)/.075);
  for (let i=1;i<samples;i++) {
    if (!eyeClear(interpolate(from,to,i/samples),floor)) return false;
  }
  return true;
}
function leaveUnderside(pose,floor) {
  const r=Math.hypot(pose.x-star.x,pose.z-star.z);
  if (pose.y>=star.y||r>=radius) return [pose];
  const bearing=Math.atan2(pose.x-star.x,pose.z-star.z);
  for (const turn of [0,.52,-.52,1.05,-1.05,Math.PI]) {
    const out={...pose,x:star.x+(radius+.26)*Math.sin(bearing+turn),z:star.z+(radius+.26)*Math.cos(bearing+turn)};
    const trail=[pose];
    const count=Math.ceil(distance(pose,out)/.05);
    for (let i=1;i<=count;i++) {
      const point=interpolate(pose,out,i/count);
      point.y=Math.max(point.y,floor(point.x,point.z)+cameraClearance+.03);
      if (!eyeClear(point,floor)||!clearSegment(trail.at(-1),point,floor)) break;
      trail.push(point);
    }
    if (trail.length===count+1) return trail;
  }
  return [pose];
}
export function route(from,to,floor) {
  if (clearSegment(from,to,floor)) return t=>interpolate(from,to,t);
  // A camera exploring the underside leaves sideways before it can climb.
  const departure=leaveUnderside(from,floor), arrival=leaveUnderside(to,floor);
  const a=departure.at(-1),b=arrival.at(-1);
  const ceiling=Math.max(a.y,b.y,star.y+radius+.30,1.3);
  const waypoints=[...departure,{...a,y:ceiling},{...b,y:ceiling},...arrival.reverse()];
  const legs=[];
  let total=0;
  for (let i=1;i<waypoints.length;i++) {
    const start=waypoints[i-1],end=waypoints[i],length=distance(start,end);
    if (length<.001) continue;
    total+=length;
    legs.push({start,end,length,until:total});
  }
  return t=>{
    if (t<=0||t>=1) return interpolate(from,to,t);
    const length=t*total;
    const leg=legs.find(item=>length<=item.until);
    const k=1-(leg.until-length)/leg.length;
    const progress=leg.length>.4?smooth(k):k;
    const p=interpolate(leg.start,leg.end,progress);
    return {...interpolate(from,to,t),x:p.x,y:p.y,z:p.z};
  };
}
