import { createAnchoredCard } from '../anchored-card.js';
import { button, element } from '../controls.js';
import { createMotion } from '../motion.js';
import { createBreadcrumb, createLabels } from '../navigation.js';
import { clamp, createScene, functionEntry } from './scene.js';
import { advance, cameraClearance, eyeClear, flightStart, functionCamera, interpolate, look, lookout, orbitCamera, orbitStart, route } from './camera.js';
import { attachFan, fanRadius } from './fan.js';
import { memoryMarkup } from './shell.js';
export { createMemoryBusiness } from './business.js';
import { attachGestures } from '../room/interaction.js';
import { assistantTiming } from '../levels.js';

const marker='yanlanMemoryField';
const title='记忆引力场';
const shots={front:{yaw:0,pitch:.37},side:{yaw:Math.PI/2,pitch:.42},top:{yaw:0,pitch:1.50}};
const wrap=angle=>Math.atan2(Math.sin(angle),Math.cos(angle));
const lerp=(a,b,t)=>a+(b-a)*t;
const smooth=t=>t*t*(3-2*t);
const normalize=value=>value.normalize('NFKC').trim().toLocaleLowerCase();
const distance=(x,y,anchor)=>Math.hypot(x-anchor[0],y-anchor[1]);

function start(stage, owner) {
  const business=owner?.business;
  const find=selector=>stage.querySelector(selector);
  const orbit=find('#memory-view');
  const canvas=find('#memory-gl');
  const still=find('#memory-still');
  const group=find('.physics-nodes');
  const footer=find('footer'),menu=find('#memory-options');
  const directory=find('#memory-directory');
  stage.style.setProperty('--memory-fan-size',`${fanRadius}px`);
  const fanSvg=find('#memory-fan'),enter=find('#memory-enter'),returnButton=find('#memory-return');
  const keys=new Set();
  const stick=find('#memory-stick');
  const search=find('#memory-search-panel'),input=find('#memory-query'),results=find('#memory-results');
  const notice=find('#memory-notice');
  const searchHome=document.createComment('search');
  search.before(searchHome);
  const breadcrumb=createBreadcrumb(find('.physics-heading'));
  const labels=createLabels();
  const reduced=matchMedia('(prefers-reduced-motion: reduce)');
  const events=new AbortController(),{signal}=events;
  const done=new Set();
  const model=createScene(canvas,still);
  const pointers=new Map(), controls=new Map();
  const pose=owner?null:new URLSearchParams(location.search).get('view');
  const knownShot=Object.hasOwn(shots,pose);
  const addEntry={id:'create',label:'新增记忆',kind:'form'};
  const queryEntry={id:'query',label:'搜索记忆',kind:'query'};
  const isFlat=entry=>entry?.kind==='form'||entry?.kind==='query';
  const dimensions=()=>[stage.clientWidth,stage.clientHeight];
  const state=()=>history.state?.[marker];
  const record=(value,replace=false)=>history[replace?'replaceState':'pushState']({...history.state,[marker]:value},'');
  let mode=owner?'flight':pose==='function'?'function':knownShot||state()==='overview'?'overview':'flight';
  if (owner) record('flight',true);
  else if (!state()) {
    record('function',true);
    if (mode!=='function') record('flight');
    if (mode==='overview') record('overview');
  } else if (['card','search'].includes(state())) {
    record(mode,true);
  }
  let wide={...orbitStart,...shots[pose]};
  const frame=()=>orbitCamera(wide,...dimensions());
  let savedFlight=flightStart;
  let view=mode==='function'?functionCamera(...dimensions()):mode==='overview'?frame():flightStart;
  let unfold=mode==='function'?0:1;
  let selected,pulse,gesture,resumeFocus,afterClose,outsideContact;
  let visible=[],shown=[],matches,recent,feedback,visual,transition=false;
  let searchActive=false,pendingBack=false,enabled=true,relocate=true,time=0;
  let sideways=0,forward=0,lift=0,lastFlight=0;
  const motion=createMotion(draw,()=>reduced.matches||!model.live);
  const fan=attachFan(fanSvg,{action:fanAction,available:fanAvailable,cancel:stopInput,lift:value=>{lift=value;motion.invalidate();}},signal);
  const searchButton=find('#memory-search'),addButton=find('#memory-add'),indexButton=find('#memory-index');
  let lastQuery,searchRequest;


  function status() {
    notice.textContent=feedback || (!model.live?'静态线稿 · 可用光点目录':
      '');
    notice.toggleAttribute('data-feedback',Boolean(feedback));
    (owner?stage:document.documentElement).dataset.render=model.live?'live':'fallback';
    canvas.hidden=!model.live;
    still.hidden=model.live;
    chrome();
  }
  function showPath() {
    const parents=selected?[[title,()=>exit()]]:mode==='function'||mode==='overview'?[]:[[owner?.name??'函数',leaveField]];
    breadcrumb({label:selected?.label??(mode==='function'?'记忆函数':title),parents});
  }
  function chrome() {
    stage.dataset.mode=mode;
    stage.toggleAttribute('data-transition',Boolean(transition));
    stage.toggleAttribute('data-search',searchActive);
    const field=mode!=='function'&&!transition;
    enter.hidden=Boolean(owner)||mode!=='function'||Boolean(transition);
    find('#memory-function-formula').hidden=enter.hidden;
    fanSvg.toggleAttribute('hidden',mode!=='flight'||Boolean(transition)||menu.open||
      Boolean(selected&&!isFlat(selected)));
    footer.hidden=!field;
    returnButton.hidden=mode!=='overview';
    for (const sector of fanSvg.querySelectorAll('[data-sector]')) {
      const available=fanAvailable(sector.dataset.sector);
      sector.setAttribute('aria-disabled',String(!available&&!(selected?.kind==='form'&&sector.dataset.sector==='add')));
      sector.setAttribute('tabindex',available?'0':'-1');
    }
  }
  function rebuild() {
    const snapshot=business.sample();
    model.setModel(snapshot);
    if (business) {
      done.clear();
      for (const todo of snapshot.reviews) if (todo.done) done.add(todo.id);
    }
    const floor=model.data.floor;
    const safe=pose=>{
      const adjusted={...pose,y:Math.max(pose.y,floor(pose.x,pose.z)+cameraClearance)};
      return eyeClear(adjusted,floor)?adjusted:flightStart;
    };
    savedFlight=safe(savedFlight);
    if (mode==='flight'&&!transition&&!selected) view=safe(view);
    controls.clear();
    const fragment=document.createDocumentFragment();
    for (const entry of model.data.points) {
      const control=button('physics-node','');
      control.append(element('span','physics-node-label',entry.label));
      control.dataset.node=entry.id;
      control.dataset.kind=entry.kind;
      control.hidden=true;
      control.setAttribute('aria-label',entry.label);
      control.setAttribute('aria-expanded','false');
      control.setAttribute('aria-controls',card.panel.id);
      control.addEventListener('click',event=>{if (event.detail===0) open(entry,true,control);},{signal});
      controls.set(entry.id,control);
      fragment.append(control);
    }
    group.replaceChildren(fragment);
    const counts=Object.fromEntries(['memory','core','setting','todo','person'].map((kind)=>[kind,model.data.points.filter(entry=>entry.kind===kind).length]));
    stage.dataset.geometry=JSON.stringify({counts,edges:model.data.edges.length});
    if (!directory.hidden) populateDirectory();
    if (searchActive) updateSearch();
    status();
    relocate=true;
    motion.invalidate();
  }

  function position(control,[x,y]) {
    if (!control) return;
    const transform=`translate(${x.toFixed(2)}px,${y.toFixed(2)}px)`;
    if (control.style.transform!==transform) control.style.transform=transform;
  }
  function assignProjection(w,h) {
    const moving=Boolean(transition||gesture?.moved||flightInput());
    group.inert=Boolean(moving||selected||searchActive);
    const hitMargin=24;
    const bounds=[
      [0,0,w,57],[0,h-68,145,h],
    ];
    if (mode==='flight') bounds.push([w-fanRadius-15,h-fanRadius-15,w,h]);
    const canFit=(x,y)=>x>hitMargin&&x<w-hitMargin&&y>hitMargin&&y<h-hitMargin&&
      bounds.every(([a,b,c,d])=>x<a-hitMargin||x>c+hitMargin||y<b-hitMargin||y>d+hitMargin);
    visible=[];
    const labelChoices=[];
    shown=[];
    if ((!selected||selected.kind==='query')&&!moving&&mode!=='function') {
      for (const entry of model.data.points) {
        if (matches&&entry.kind!=='setting'&&!matches.has(entry.id)) continue;
        const anchor=model.project(entry.coords);
        if (Math.abs(anchor[2])>=1||!canFit(...anchor)||!model.visible(entry.coords,entry.kind)) continue;
        visible.push({entry,anchor});
      }
      const priority=entry=>entry.id===recent||matches?.has(entry.id)?8:({setting:6,core:5,todo:2,memory:1,person:2})[entry.kind];
      visible.sort((a,b)=>priority(b.entry)-priority(a.entry)||b.entry.weight-a.entry.weight||a.anchor[2]-b.anchor[2]);
      for (const item of visible) {
        const {entry,anchor:[x,y]}=item;
        if (shown.some(({anchor:[a,b]})=>Math.abs(a-x)<43&&Math.abs(b-y)<43)) continue;
        shown.push(item);
        if (entry.kind==='setting'||entry.kind==='core'||entry.id===recent||matches?.has(entry.id)) labelChoices.push(item);
      }
    }
    const shownIds=new Set(shown.map(({entry})=>entry.id));
    for (const [id,control] of controls) {
      control.hidden=id!==selected?.id&&!shownIds.has(id);
      control.firstElementChild.style.removeProperty('width');
      control.toggleAttribute('data-done',done.has(id));
      const entry=control.dataset.kind;
      control.setAttribute('aria-label',control.firstElementChild.textContent+(entry==='todo'?(done.has(id)?' · 已处理':' · 待复查'):''));
    }
    const display=selected&&!isFlat(selected)? [{entry:selected,anchor:model.project(selected.coords)}] : shown;
    for (const {entry,anchor} of display) position(controls.get(entry.id),anchor);
    if (labelChoices.length) {
      const labelPoints=labelChoices.map(({anchor})=>anchor);
      const busy=visible.filter(point=>!labelChoices.includes(point)).map(({anchor:[x,y]})=>[x-6,y-6,x+6,y+6]);
      labels.place(labelChoices.map(({entry})=>controls.get(entry.id)),labelPoints,w,h,[...bounds,...busy]);
    }
    stage.dataset.activePoint=selected?.id||'';
    stage.dataset.camera=JSON.stringify([view.yaw,view.pitch,mode==='overview'?wide.zoom:1,view.x,view.y,view.z,view.fov,view.sx,view.sy].map(v=>+v.toFixed(5)));
    stage.dataset.unfold=unfold.toFixed(4);
    if (!enter.hidden) position(enter,model.project([functionEntry[0],.012,-functionEntry[1]]));
    stage.dataset.visible=String(visible.length);
    visual={view,selected,moving,searchActive,w,h};
  }

  function draw() {
    if (!enabled||document.hidden||!model.data) return;
    const {clientWidth:w,clientHeight:h}=stage;
    if (!w||!h) return;
    const flying=flightInput();
    if (flying) {
      const now=performance.now();
      const key=(a,b)=>Number(keys.has(a))-Number(keys.has(b));
      view=advance(view,sideways+key('d','a'),forward+key('w','s'),lift+key('e','q'),lastFlight?now-lastFlight:16,model.data.floor);
      lastFlight=now;
      motion.invalidate();
    } else lastFlight=0;
    if (visual&&(visual.w!==w||visual.h!==h)&&!selected&&!transition) {
      if (mode==='overview') view=frame();
      if (mode==='function') view=functionCamera(w,h);
    }
    model.resize(w,h);
    model.setCamera(view);
    model.draw({time,unfold,ambient:!reduced.matches&&!selected,done,selected:selected?.id,matches,pulse,added:recent});
    if (relocate||!visual||visual.view!==view||visual.selected!==selected||visual.moving!==Boolean(transition||gesture?.moved||flying)||
        visual.searchActive!==searchActive||visual.w!==w||visual.h!==h) {
      assignProjection(w,h);
      relocate=false;
    } else if (!selected&&!gesture) {
      for (const item of visible) {
        if (item.entry.kind==='todo') item.anchor=model.project(item.entry.coords);
      }
      for (const {entry,anchor} of shown) {
        if (entry.kind==='todo') position(controls.get(entry.id),anchor);
      }
    }
    card.draw();
    stage.dataset.frames=model.stats.frames;
    stage.dataset.renderStats=JSON.stringify(model.stats);
    if (business) stage.dataset.memoryStats=JSON.stringify(business.stats);
  }

  function closeDirectory(restore=false) {
    directory.hidden=true;
    indexButton.setAttribute('aria-expanded','false');
    if (restore) indexButton.focus({preventScroll:true});
    chrome();
  }
  function populateDirectory() {
    directory.replaceChildren();
    if (business) {
      business.directory(directory,model.data.points,{
        open:entry=>{ensurePoint(entry);open(pointFor(entry),true,indexButton);},
        form:action=>open({...addEntry,action,id:action,label:business.labels[action]},true,indexButton),
      });
      return;
    }
  }
  function pointFor(entry) {return model.data.points.find(item=>item.id===entry.id)??entry;}
  function ensurePoint(entry) {
    if (!entry.coords&&!model.data.points.some(item=>item.id===entry.id)) {
      business?.reveal(entry);
      rebuild();
    }
  }
  function updateSearch() {
    const term=normalize(input.value);
    const count=find('#memory-search-status');
    searchRequest?.abort();
    lastQuery=term;
    function paint(found) {
      matches=term?new Set(found.map(entry=>entry.id)):undefined;
      count.textContent=term?(found.length?found.length+' 条记忆':'没有匹配的记忆'):'';
      results.replaceChildren();
      let shown=0;
      const more=button('','显示更多结果');
      function appendRows() {
        more.remove();
        const rows=found.slice(shown,shown+36).map(entry=>{
          const pick=button('',entry.label);
          pick.dataset.result=entry.id;
          pick.append(element('small','',entry.category));
          pick.onclick=()=>{
            ensurePoint(entry);
            open(pointFor(entry),true,searchButton,true);
          };
          return pick;
        });
        results.append(...rows);
        shown+=rows.length;
        if (shown<found.length) results.append(more);
      }
      more.onclick=()=>{
        const before=shown;
        appendRows();
        results.children[before]?.focus({preventScroll:true});
      };
      appendRows();
      relocate=true;
      motion.invalidate();
    }
    if (business&&term) {
      const controller=searchRequest=new AbortController();
      matches=undefined;
      results.replaceChildren();
      count.textContent='查找中…';
      const timer=setTimeout(async ()=>{
        try {
          const found=await business.search(term,controller.signal);
          if (!controller.signal.aborted&&lastQuery===term) paint(found);
        } catch (error) {if (!controller.signal.aborted) {count.textContent=error.message;results.replaceChildren();}}
      },220);
      controller.signal.addEventListener('abort',()=>clearTimeout(timer),{once:true});
      return;
    }
    const words=term.split(/\s+/);
    paint(term?model.data.points.filter(entry=>{
      if (!['memory','core'].includes(entry.kind)) return false;
      const record=normalize([entry.label,entry.text,entry.keywords,entry.category].join(' '));
      return words.every(word=>record.includes(word));
    }):[]);
  }
  function showSearch(open,restore=false) {
    searchActive=open;
    stopInput();
    search.hidden=!open;
    searchButton.setAttribute('aria-expanded',String(open));
    if (open) {
      closeDirectory();

    } else {
      input.value='';
      updateSearch();
      if (restore) searchButton.focus({preventScroll:true});
    }
    chrome();
    relocate=true;
    motion.invalidate();
  }

  function buttonPoint(entry) {
    const [x,y]=fan.anchor(entry.action?'index':entry.kind==='query'?'search':'add');
    const base=stage.getBoundingClientRect();
    return [x-base.left,y-base.top];
  }
  let nextFocus;
  const card=createAnchoredCard({stage,motion,adapter:{
    width(entry,standard) {
      return isFlat(entry)?Math.max(180,Math.min(262,(buttonPoint(entry)[0]-29)*.85)):standard;
    },
    layout(entry,width,viewport,natural) {
      if (!isFlat(entry)) return;
      const [x,y]=buttonPoint(entry);
      const edge=x-8;
      const height=Math.max(1,Math.min(natural,viewport-72));
      const top=Math.max(54,Math.min(y-height+4,viewport-height-13));
      return {left:edge-width,top,width,height,x,y,edge,side:'right',short:natural<=viewport/2};
    },
    point(entry) {return isFlat(entry)?buttonPoint(entry):model.project(entry.coords);},
    view:()=>view,
    focusDuration(entry) {return entry.kind==='query'?0:selected?.located?1050:undefined;},
    opened(entry) {if (entry.kind==='query') input.focus({preventScroll:true});},
    returnView(entry,phase) {
      return selected?.located&&phase!=='focusing'?selected.lookout:undefined;
    },
    target(entry,box) {
      if (isFlat(entry)) return selected.start;
      const w=stage.clientWidth,h=stage.clientHeight;
      return {...selected.lookout,sx:2*box.x/w-1,sy:1-2*box.y/h};
    },
    apply(from,to,t) {
      if (!nextFocus||nextFocus.from!==from||nextFocus.to!==to) nextFocus={from,to,path:route(from,to,model.data.floor)};
      view=nextFocus.path(t);
    },
    selected(entry) {
      selected={...entry,start:view,located:entry.located};
      if (!isFlat(entry)) selected.lookout=lookout(entry,view,model.data.floor,mode==='overview');
      stopInput();
      stage.classList.add('has-selection');
      stage.dataset.selectedKind=entry.kind;
      footer.inert=true;
      search.hidden=entry.kind!=='query';
      chrome();
      (controls.get(entry.id)??(entry.kind==='query'?searchButton:addButton)).setAttribute('aria-expanded','true');
      showPath();
    },
    released(entry,restore) {
      stage.classList.remove('has-selection');
      delete stage.dataset.selectedKind;
      footer.inert=false;
      nextFocus=undefined;
      (controls.get(entry.id)??(entry.kind==='query'?searchButton:addButton)).setAttribute('aria-expanded','false');
      selected=undefined;
      if (entry.kind==='query') {
        searchHome.after(search);
        showSearch(false);
      }
      chrome();
      showPath();
      const next=afterClose;
      afterClose=undefined;
      next?.();
      if (restore) requestAnimationFrame(()=>{
        if (!enabled||selected) return;
        (resumeFocus?.isConnected&&!resumeFocus.hidden ? resumeFocus : searchActive?input:orbit).focus({preventScroll:true});
      });
    },
  }});
  function open(entry,keyboard,trigger,located=false) {
    if ((selected&&!(located&&selected.kind==='query'))||transition||pendingBack||mode==='function'||gesture?.moved) return;
    if (located) card.reset();
    closeDirectory();
    resumeFocus=trigger;
    if (entry.kind==='query') {
      record('search');
      showSearch(true);
    } else record('card',located);
    const factory=entry.kind==='query'?()=>search
      :abort=>business.card(entry,abort,{close:exit,refresh:rebuild});
    card.open({...entry,located},factory,{
      keyboard,compact:entry.kind==='core',canClose:()=>business?.canClose()??true,
    });
  }
  function back() {
    if (pendingBack||stage.dataset.handoff==='out') return;
    pendingBack=true;
    history.back();
  }
  function exit(then) {
    if (!selected||pendingBack||['closing','returning'].includes(card.phase)) return;
    afterClose=then;
    if (state()==='card'||state()==='search') back();
    else if (!card.close(true)) afterClose=undefined;
  }
  function switchSpace(target, after) {
    const from=mode;
    const source=view;
    const oldRelief=unfold;
    const functionBridge=from==='function'||target==='function'||unfold<1;
    mode=target;
    stopInput();
    closeDirectory();
    transition=functionBridge?'function':target==='overview'?'overview':'flight';
    chrome();
    showPath();
    const focused=functionCamera(...dimensions(),1);
    const normalFunction=functionCamera(...dimensions());
    const end=target==='function'?normalFunction:target==='overview'?frame():savedFlight;
    const path=route(source,end,model.data.floor);
    const tilt=route(target==='function'?source:focused,target==='function'?focused:end,model.data.floor);
    const focus=assistantTiming.focus;
    const duration=functionBridge?focus+assistantTiming.tilt:930;
    motion.start('space',duration,t=>{
      if (!functionBridge) {view=path(smooth(t));unfold=1;return;}
      const split=focus/duration;
      if (target==='function') {
        const part=1-split;
        if (t<part) {view=tilt(smooth(t/part));unfold=lerp(oldRelief,0,smooth(t/part));}
        else {view=interpolate(focused,normalFunction,smooth((t-part)/split));unfold=0;}
      } else if (t<split&&oldRelief===0) {
        view=interpolate(source,focused,smooth(t/split));unfold=0;
      } else {
        const progress=smooth(oldRelief===0?(t-split)/(1-split):t);
        view=(oldRelief===0?tilt:path)(progress);
        unfold=lerp(oldRelief,1,progress);
      }
    },()=>{
      view=end;
      unfold=target==='function'?0:1;
      transition=false;
      chrome();
      showPath();
      relocate=true;
      const focusTarget=target==='function'?enter:target==='overview'?returnButton:orbit;
      focusTarget.focus({preventScroll:true});
      after?.();
    },t=>t);
  }
  // The embedded path crossfades two three-dimensional scenes. The
  // standalone function comparison still uses switchSpace().
  function handoff(entering) {
    const from=entering?{...savedFlight,fov:savedFlight.fov*.79}:view;
    const to=entering?savedFlight:{...view,fov:view.fov*.84};
    const opacity=Number(stage.style.opacity);
    stage.dataset.handoff=entering?'in':'out';
    transition='handoff';
    motion.stop('space');
    stopInput();
    closeDirectory();
    chrome();
    motion.start('handoff',entering?830:870,t=>{
      view=interpolate(from,to,t);
      const blend=lerp(opacity,entering?1:0,t);
      stage.style.opacity=String(blend);
      if (!entering) owner.restore(t);
    },()=>{
      if (!entering) {owner.onExit();return;}
      view=to;
      transition=false;
      delete stage.dataset.handoff;
      chrome();
      showPath();
      relocate=true;
      orbit.focus({preventScroll:true});
      owner.onEntered();
    });
  }
  function enterField() {
    if (mode!=='function'||transition||pendingBack) return;
    savedFlight=flightStart;
    record('flight');
    switchSpace('flight');
  }
  function leaveField() {
    if (transition&&mode==='function') return;
    if (mode==='overview') {back();return;}
    if (mode==='flight'&&state()==='flight') back();
  }
  function overview() {
    savedFlight=view;
    wide={...orbitStart};
    record('overview');
    switchSpace('overview');
  }
  function resetFlight() {
    if (mode!=='flight'||transition||selected) return;
    feedback=undefined;
    recent=undefined;
    status();
    const path=route(view,flightStart,model.data.floor);
    stopInput();
    transition='reset';
    chrome();
    motion.start('space',520,t=>{view=path(t);},()=>{
      transition=false;chrome();relocate=true;
    });
  }
  const navigationAllowed=()=>model.live&&!selected&&!pendingBack&&!menu.open&&directory.hidden&&!searchActive&&!transition;
  const flightAllowed=()=>mode==='flight'&&navigationAllowed();
  const orbitAllowed=()=>mode==='overview'&&navigationAllowed();
  const flightInput=()=>flightAllowed()&&(sideways||forward||lift||keys.size);
  function stopInput() {
    clearGestures();
    fan.clear();
    keys.clear();
    lastFlight=0;
    const captures=[...pointers.keys()];
    pointers.clear();
    gesture=outsideContact=undefined;
    for (const id of captures) if (orbit.hasPointerCapture(id)) orbit.releasePointerCapture(id);
    relocate=true;
  }
  function fanAvailable(key) {
    if (menu.open||transition||pendingBack||mode!=='flight') return false;
    if (!directory.hidden) return key==='index';
    if (searchActive) return key==='search';
    if (selected) return false;
    if (key==='up'||key==='down') return model.live;
    return true;
  }
  function fanAction(key) {
    if (key==='search') {
      if (searchActive) exit();
      else open(queryEntry,true,searchButton);
    }
    if (key==='add') open(addEntry,true,addButton);
    if (key==='overview') overview();
    if (key==='reset') resetFlight();
    if (key==='index') toggleDirectory();
  }
  function rotate(x,y) {
    wide={...wide,yaw:wrap(wide.yaw-x*.008),pitch:clamp(wide.pitch+y*.006,-.25,1.53)};
    view=frame();
  }
  function zoomBy(amount) {wide={...wide,zoom:clamp(wide.zoom*amount,.69,2.85)};view=frame();}
  function separation() {
    const [a,b]=pointers.values();
    return a&&b?Math.max(8,Math.hypot(a.x-b.x,a.y-b.y)):null;
  }
  function tap(x,y) {
    const bounds=stage.getBoundingClientRect();
    const label=document.elementFromPoint(x,y)?.closest('.physics-node-label')?.parentElement.dataset.node;
    let nearest=label&&visible.find(({entry})=>entry.id===label)?.entry;
    let limit=24;
    if (!nearest) for (const entry of model.data.points) {
      const anchor=model.project(entry.coords);
      const gap=distance(x-bounds.left,y-bounds.top,anchor);
      if (gap<limit&&Math.abs(anchor[2])<1&&model.visible(entry.coords,entry.kind)) {
        nearest=entry;limit=gap;
      }
    }
    if (nearest) open(nearest,false,controls.get(nearest.id));
  }
  const clearGestures=attachGestures(orbit,stick,{
    mode:()=>flightAllowed()?'walk':null,
    look(dx,dy) {view=look(view,dx,dy);motion.invalidate();},
    input(x,y) {sideways=x;forward=y;motion.invalidate();},
    tap,swipe(){},cancel:stopInput,
  },signal);
  orbit.addEventListener('pointerdown',event=>{
    if (selected&&event.button===0) {outsideContact=event;return;}
    if (!orbitAllowed()||event.button!==0) return;
    if (!gesture) gesture={x:event.clientX,y:event.clientY,moved:false};
    pointers.set(event.pointerId,{x:event.clientX,y:event.clientY});
    orbit.setPointerCapture(event.pointerId);
    if (pointers.size>1) {gesture.moved=true;motion.invalidate();}
  },{signal});
  orbit.addEventListener('pointermove',event=>{
    const before=pointers.get(event.pointerId);
    if (!before||!gesture||!orbitAllowed()) return;
    const span=separation();
    const {clientX:x,clientY:y}=event;
    pointers.set(event.pointerId,{x,y});
    if (!gesture.moved&&Math.hypot(x-gesture.x,y-gesture.y)<7) return;
    gesture.moved=true;
    if (span) zoomBy(separation()/span);
    else rotate(x-before.x,y-before.y);
    motion.invalidate();
  },{signal});
  function finishPointer(event) {
    if (event.pointerId===outsideContact?.pointerId) {
      const start=outsideContact;
      outsideContact=undefined;
      if (event.type==='pointerup'&&Math.hypot(event.clientX-start.clientX,event.clientY-start.clientY)<9) exit();
    }
    if (!pointers.delete(event.pointerId)) return;
    if (event.type==='lostpointercapture') {stopInput();motion.invalidate();return;}
    if (!gesture||pointers.size) return;
    const previous=gesture;
    gesture=undefined;
    if (event.type==='pointerup'&&!previous.moved&&!selected) tap(event.clientX,event.clientY);
    motion.invalidate();
  }
  for (const name of ['pointerup','pointercancel','lostpointercapture']) orbit.addEventListener(name,finishPointer,{signal});
  orbit.addEventListener('wheel',event=>{
    if (!orbitAllowed()) return;
    event.preventDefault();
    zoomBy(Math.exp(-clamp(event.deltaY,-180,180)*.0019));
    motion.invalidate();
  },{passive:false,signal});
  document.addEventListener('keydown',event=>{
    if (!navigationAllowed()||event.target.closest?.('input,textarea,select,[contenteditable]')||event.metaKey||event.ctrlKey||event.altKey) return;
    const direction={ArrowLeft:[-24,0],ArrowRight:[24,0],ArrowUp:[0,20],ArrowDown:[0,-20]}[event.key];
    if (direction) {
      event.preventDefault();
      if (mode==='flight') view=look(view,...direction);
      else if (mode==='overview') rotate(...direction);
      motion.invalidate();
    }
    const key=event.key.toLowerCase();
    if (mode==='flight'&&'wasdqe'.includes(key)&&key.length===1) {
      event.preventDefault();
      keys.add(key);motion.invalidate();
    }
    if (mode==='overview'&&['+','=','-'].includes(key)) {
      event.preventDefault();zoomBy(key==='-'?1/1.12:1.12);motion.invalidate();
    }
  },{signal});
  document.addEventListener('keyup',event=>{
    if (keys.delete(event.key.toLowerCase())) motion.invalidate();
  },{signal});
  orbit.addEventListener('click',()=>{
    if (!directory.hidden) closeDirectory(true);
  },{signal});
  function activate(control,action) {
    let touch, lastTouch=-Infinity;
    control.addEventListener('pointerdown',event=>{
      if (event.pointerType==='touch'&&event.isPrimary) touch=event;
    },{signal});
    control.addEventListener('pointerup',event=>{
      if (event.pointerId!==touch?.pointerId) return;
      const start=touch;
      touch=undefined;
      lastTouch=performance.now();
      if (Math.hypot(event.clientX-start.clientX,event.clientY-start.clientY)<9&&!control.disabled) action();
    },{signal});
    control.addEventListener('pointercancel',()=>{touch=undefined;},{signal});
    control.addEventListener('click',event=>{
      // Chromium can omit the compatibility click immediately after a captured orbit.
      if (event.detail>0&&(event.pointerType==='touch'||(!event.pointerType&&performance.now()-lastTouch<450))) return;
      action();
    },{signal});
  }
  activate(enter,enterField);
  activate(returnButton,back);
  input.addEventListener('input',updateSearch,{signal});
  activate(find('#memory-clear'),()=>{input.value='';updateSearch();input.focus({preventScroll:true});});
  function toggleDirectory() {
    if (!directory.hidden) {closeDirectory();return;}
    if (searchActive) {back();return;}
    stopInput();
    directory.hidden=false;
    chrome();
    indexButton.setAttribute('aria-expanded','true');
    populateDirectory();
    directory.querySelector('button')?.focus({preventScroll:true});
  }
  menu.addEventListener('toggle',()=>{if (menu.open) stopInput();chrome();},{signal});
  document.addEventListener('keydown',event=>{
    if (event.key!=='Escape'||event.isComposing||event.defaultPrevented) return;
    if (menu.open) menu.open=false;
    else if (selected) exit();
    else if (!directory.hidden) closeDirectory(true);
    else if (searchActive||mode!=='function') back();
    event.preventDefault();
  },{signal});
  addEventListener('popstate',()=>{
    pendingBack=false;
    if (selected) {
      if (!card.close(true)) {
        afterClose=undefined;
        record(selected.kind==='query'?'search':'card');
      }
      return;
    }
    if (!directory.hidden) closeDirectory(true);
    if (searchActive) {showSearch(false,true);return;}
    const target=state();
    if (owner&&!target) {if (stage.dataset.handoff!=='out') handoff(false);return;}
    if (['flight','function','overview'].includes(target)&&target!==mode) switchSpace(target);
    else if (target==='card'||target==='search') record(mode,true);
  },{signal});
  addEventListener('blur',stopInput,{signal});
  stage.addEventListener('pointercancel',stopInput,{signal});
  window.visualViewport?.addEventListener('resize',()=>{
    stage.style.setProperty('--memory-keyboard',`${Math.max(0,stage.clientHeight-window.visualViewport.height+8)}px`);
    relocate=true;
    motion.invalidate();
  },{signal});
  canvas.addEventListener('webglcontextlost',event=>{
    event.preventDefault();
    stopInput();model.useLive(false);motion.finish();status();syncAmbient();relocate=true;motion.invalidate();
  },{signal});
  canvas.addEventListener('webglcontextrestored',()=>{
    model.useLive(true);status();syncAmbient();relocate=true;motion.invalidate();
  },{signal});
  const size=new ResizeObserver(()=>{relocate=true;motion.invalidate();});
  size.observe(stage);
  document.fonts?.addEventListener('loadingdone',()=>{labels.clear();relocate=true;motion.invalidate();},{signal});
  reduced.addEventListener('change',()=>{
    if (reduced.matches) motion.finish();
    syncAmbient();
    motion.invalidate();
  },{signal});

  let ambientTimer;
  function syncAmbient() {
    clearInterval(ambientTimer);
    if (reduced.matches||document.hidden||!model.live) return;
    ambientTimer=setInterval(()=>{
      if (selected||gesture||transition||menu.open||searchActive||!directory.hidden||mode==='function') return;
      time+=92;
      motion.invalidate();
    },92);
  }
  document.addEventListener('visibilitychange',()=>{
    if (document.hidden) {
      stopInput();motion.finish();
    } else motion.invalidate();
    syncAmbient();
  },{signal});
  async function refreshBusiness() {
    try {
      await business.load();
      if (!enabled) return;
      feedback=undefined;
      find('[data-memory-retry]')?.remove();
      rebuild();
    } catch (error) {
      if (!enabled||signal.aborted||error.name==='AbortError') return;
      feedback=error.message||'记忆读取失败';
      status();
      if (!find('[data-memory-retry]')) {
        const retry=button('','重试记忆读取');
        retry.dataset.memoryRetry='';
        retry.onclick=refreshBusiness;
        stage.append(retry);
      }
    }
  }
  function dispose() {
    if (!enabled) return;
    enabled=false;
    searchRequest?.abort();events.abort();size.disconnect();motion.cancel();clearInterval(ambientTimer);
    stopInput();card.dispose();group.replaceChildren();fan.dispose();model.dispose();business?.dispose();
  }
  addEventListener('pagehide',event=>{
    dispose();
    if (event.persisted&&!owner) canvas.replaceWith(canvas.cloneNode(false));
  },{signal});
  rebuild();
  showPath();
  chrome();
  syncAmbient();
  if (mode==='function'&&model.live) {
    model.resize(...dimensions());
    model.setCamera(view);
    model.warm();
  }
  if (owner) {
    business.change=()=>{if (enabled) rebuild();};
    business.refreshError=error=>{if (enabled&&!signal.aborted) {feedback=error.message;status();}};
    void refreshBusiness();
    return {
      enter() {handoff(true);},
      back,dispose,
      active:()=>enabled,
    };
  }
}
export function mountMemory(parent,options) {
  const template=document.createElement('template');
  template.innerHTML=memoryMarkup;
  const stage=template.content.firstElementChild;
  stage.dataset.embedded='';
  stage.dataset.handoff='in';
  stage.style.opacity='0';
  const menu=stage.querySelector('#memory-options');
  const fallback=button('physics-action','打开原版记忆');
  fallback.onclick=options.legacy;
  menu.querySelector('section').append(fallback);
  parent.append(stage);
  let runtime;
  try { runtime=start(stage,options); } catch (error) { stage.remove(); throw error; }
  return {...runtime,stage,dispose(){runtime.dispose();stage.remove();}};
}
