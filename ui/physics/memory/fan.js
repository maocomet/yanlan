const ns='http://www.w3.org/2000/svg';
export const fanRadius=166;
const radius=fanRadius;
const at=(r,t)=>[radius-r*Math.cos(t),radius-r*Math.sin(t)];
const shape=(inside,outside,from,to)=>
  `M${at(outside,from)}A${outside} ${outside} 0 0 1 ${at(outside,to)}L${at(inside,to)}A${inside} ${inside} 0 0 0 ${at(inside,from)}Z`;
const sectors=[
  ['down','下降',6,78,0,45,'M0 -7V7m-5 -5 5 5 5 -5'],
  ['up','上升',6,78,45,90,'M0 7V-7m-5 5 5 -5 5 5'],
  ['reset','复位',82,radius,0,18,'M6 -3a7 7 0 1 0 1 5M6 -8v5H1'],
  ['index','光点目录',82,radius,18,36,'M-3 -5h10m-10 5h10m-10 5h10m-14 -10h1m-1 5h1m-1 5h1'],
  ['overview','全貌',82,radius,36,54,'M-3 -7h-4v4m10 -4h4v4m-14 6v4h4m6 0h4v-4M-3 0h6m-3 -3v6'],
  ['add','新增记忆',82,radius,54,72,'M0 -7V7m-7 -7H7'],
  ['search','搜索记忆',82,radius,72,90,'M3 3l5 5M5 -1a6 6 0 1 1-12 0 6 6 0 0 1 12 0'],
];
const create=(tag,attrs={})=>{
  const node=document.createElementNS(ns,tag);
  for (const [key,value] of Object.entries(attrs)) node.setAttribute(key,value);
  return node;
};
export function attachFan(svg,{action,lift,available,cancel},signal) {
  svg.setAttribute('viewBox',`0 0 ${radius} ${radius}`);
  svg.setAttribute('width',radius);
  svg.setAttribute('height',radius);
  const points=new Map(),holds=new Map(),taps=new Map();
  function sync() {
    let total=0;
    for (const key of ['up','down']) {
      const active=Array.from(holds.values()).includes(key);
      points.get(key).group.setAttribute('aria-pressed',String(active));
      if (active) total+=key==='up'?1:-1;
    }
    lift(total);
  }
  for (const [key,label,min,max,lo,hi,icon] of sectors) {
    const a=lo*Math.PI/180,b=hi*Math.PI/180;
    const center=at(key==='up'||key==='down'?54:radius/(1+Math.sin(Math.PI/20)),(a+b)/2);
    const attrs={id:'memory-'+key,role:'button',tabindex:0,'aria-label':label,'data-sector':key};
    if (key==='down'||key==='up') attrs['aria-pressed']='false';
    if (['search','add','index'].includes(key)) {
      attrs['aria-expanded']='false';
      attrs['aria-controls']=key==='search'?'memory-search-panel':key==='index'?'memory-directory':'memory-stage-card';
    }
    const group=create('g',attrs);
    const outline=create('path',{d:shape(min,max,a,b),class:'memory-sector'});
    const title=create('title');
    title.textContent=label;
    const mark=create('path',{d:icon,class:'memory-sector-icon',transform:`translate(${center.join(' ')})`});
    group.append(title,outline,mark);
    svg.append(group);
    points.set(key,{group,center});
    const hold=key==='down'||key==='up';
    group.addEventListener('pointerdown',event=>{
      if (event.button!==0||!available(key)) return;
      event.preventDefault();
      group.setPointerCapture(event.pointerId);
      if (hold) {holds.set(event.pointerId,key);sync();}
      else {taps.set(event.pointerId,[event.clientX,event.clientY]);group.dataset.pressed='true';}
    },{signal});
    for (const type of ['pointerup','pointercancel','lostpointercapture']) group.addEventListener(type,event=>{
      const released=holds.delete(event.pointerId);
      if (released) sync();
      const from=taps.get(event.pointerId);
      if (type==='lostpointercapture'&&(released||from)) {cancel();return;}
      if (!from) return;
      taps.delete(event.pointerId);
      delete group.dataset.pressed;
      if (type==='pointerup'&&Math.hypot(event.clientX-from[0],event.clientY-from[1])<12&&available(key)) action(key);
    },{signal});
    group.addEventListener('keydown',event=>{
      if (!['Enter',' '].includes(event.key)||!available(key)) return;
      event.preventDefault();
      if (event.repeat) return;
      if (hold) {holds.set(key,key);sync();}
      else action(key);
    },{signal});
    group.addEventListener('keyup',event=>{
      if (['Enter',' '].includes(event.key)&&holds.delete(key)) sync();
    },{signal});
    group.addEventListener('blur',()=>{if (holds.delete(key)) sync();},{signal});
    group.addEventListener('click',event=>{
      if (event.detail===0&&!hold&&available(key)) action(key);
    },{signal});
  }
  return {
    anchor(key) {
      const rect=svg.getBoundingClientRect();
      const [x,y]=key==='add'?at(radius-2,Math.PI*.31):key==='search'?at(radius-2,Math.PI*.41):points.get(key).center;
      return [rect.left+x*rect.width/radius,rect.top+y*rect.height/radius];
    },
    clear() {
      const captures=new Set([...holds.keys(),...taps.keys()]);
      holds.clear();taps.clear();
      for (const {group} of points.values()) {
        delete group.dataset.pressed;
        for (const id of captures) if (typeof id==='number'&&group.hasPointerCapture(id)) group.releasePointerCapture(id);
      }
      sync();
    },
    dispose() {svg.replaceChildren();},
  };
}
