import {
  BufferAttribute, BufferGeometry, Color, DoubleSide, DynamicDrawUsage, LineSegments,
  Mesh, PerspectiveCamera, Points, Scene, ShaderMaterial, Vector3, WebGLRenderer,
} from 'three';
import { star } from './constants.js';
import { extent, geometry, memoryRadius, steps } from './surface.js';
import { curves, sampleCurve } from '../curves.js';
import { clamp01, sees } from './camera.js';
import { createGlassStar, particleCount } from './glass.js';

export const functionEntry=curves.detail.point(.55);
const sketch=sampleCurve(curves.detail);

export const clamp=(v,a,b)=>Math.min(b,Math.max(a,v));
const ink='#080a0e';
const starCenter=new Vector3(star.x,star.y,star.z);
const timeInk=[[.36,.62,1],[.53,.83,1],[1,.85,.53],[1,.54,.32]].map(rgb=>new Color().setRGB(...rgb));
function colorFor({time}) {
  const step=Math.min(2,Math.floor(time*3));
  return timeInk[step].clone().lerp(timeInk[step+1],time*3-step);
}
const groundFade=`
  float fade(vec3 p) {
    float edge = max(abs(p.x),abs(p.z));
    return 1. - smoothstep(${extent-2.1},${extent},edge);
  }
`;
const groundVertex=`
  varying vec3 field;
  uniform float relief;
  void main() {
    field=vec3(position.x,position.y*relief,position.z);
    gl_Position=projectionMatrix*modelViewMatrix*vec4(field,1.);
  }
`;
const markByKind={memory:0,core:1,setting:2,todo:3,person:0};

function lampMaterial() {
  return new ShaderMaterial({
    uniforms:{pixelRatio:{value:1},pixels:{value:1},reveal:{value:1}},
    vertexShader:`
      uniform float pixelRatio;
      uniform float pixels;
      uniform float reveal;
      attribute float intensity;
      attribute float glyph;
      attribute float size;
      attribute vec3 ink;
      varying float tone;
      varying float mark;
      varying vec3 tint;
      void main() {
        float begins=glyph>3.5?.9:glyph>2.5?.77:glyph>1.5?.62:.56;
        tone=intensity*smoothstep(begins,1.,reveal);
        mark=glyph;
        tint=ink;
        vec4 p=modelViewMatrix*vec4(position,1.);
        gl_Position=projectionMatrix*p;
        float sphere=clamp(size*pixels/max(.1,-p.z),5.4,36.);
        gl_PointSize=(glyph<.5?sphere:size)*pixelRatio;
      }
    `,
    fragmentShader:`
      varying float tone;
      varying float mark;
      varying vec3 tint;
      void main() {
        vec2 p=abs(gl_PointCoord-vec2(.5));
        float d=length(p);
        float fog=.18*(1.-smoothstep(.1,.5,d));
        float center=1.-smoothstep(.115,.22,d);
        float rays=(1.-smoothstep(.025,.065,min(p.x,p.y)))*(1.-smoothstep(.16,.43,max(p.x,p.y)));
        float diamond=1.-smoothstep(.025,.081,abs(p.x+p.y-.29));
        float glyph=mark<.5 ? center : mark<1.5 ? max(center,.8*rays) :
          mark<2.5 ? max(center,.83*(1.-smoothstep(.014,.063,abs(d-.30)))) : mark<3.5 ? max(.52*center,diamond) : center;
        if (mark<.5) {
          vec2 xy=(gl_PointCoord-.5)*2.;
          float r=length(xy);
          float disc=1.-smoothstep(.78,.88,r);
          float z=sqrt(max(0.,1.-r*r));
          float light=max(0.,dot(vec3(xy,z),vec3(-.46,-.43,.77)));
          vec3 color=tint*(.49+.54*light)+.25*pow(light,9.);
          float halo=.12*(1.-smoothstep(.69,1.,r));
          if (max(disc,halo)*tone<.025) discard;
          gl_FragColor=vec4(color,max(disc,halo)*tone);
        } else {
          float alpha=max(fog,glyph)*tone;
          if (alpha<.024) discard;
          gl_FragColor=vec4(mix(tint,vec3(1.),.17*center),alpha);
        }
      }
    `,transparent:true,depthWrite:false,
  });
}

export function createScene(canvas,still) {
  const world=new Scene();
  world.background=new Color(ink);
  const camera=new PerspectiveCamera(60,1,.10,84);
  const aim=new Vector3(), scratch=new Vector3();
  const relief={value:1};
  let pose,skinMesh,gridMesh,curveMesh,glass;
  let rise=1;
  const touch=matchMedia('(pointer: coarse)');
  const gl=canvas.getContext('webgl2',{antialias:false,alpha:false,powerPreference:'low-power'});
  let renderer=null, data, lamps, pool, links, width, height, ratio, frameCount=0;
  let edgeByPoint, ambientEdges;
  if (gl) {
    try {renderer=new WebGLRenderer({canvas,context:gl});}
    catch {gl.getExtension('WEBGL_lose_context')?.loseContext();}
  }
  const live=Boolean(renderer);
  let ready=live;

  function clear() {
    for (const object of world.children.slice()) {
      object.geometry.dispose();
      object.material.dispose();
      object.removeFromParent();
    }
  }

  function setModel(sample) {
    clear();
    data=geometry(sample);
    data.points.forEach(point=>{point.base=point.coords.slice();});
    const positions=new BufferAttribute(data.positions,3);
    const surface=new BufferGeometry().setAttribute('position',positions).setIndex(new BufferAttribute(data.indices,1));
    const skin=new ShaderMaterial({
      uniforms:{relief},vertexShader:groundVertex,fragmentShader:`
        varying vec3 field;
        ${groundFade}
        void main() {
          vec3 normal=normalize(cross(dFdx(field),dFdy(field)));
          float slope=1.-abs(normal.y);
          float shade=fade(field)*(.027*slope+.015*smoothstep(0.,3.,-field.y));
          gl_FragColor=vec4(vec3(.031,.039,.055)+shade*vec3(.78,1.03,1.26),1.);
        }`,
      side:DoubleSide,polygonOffset:true,polygonOffsetFactor:1,polygonOffsetUnits:1,
    });
    skinMesh=new Mesh(surface,skin);
    world.add(skinMesh);
    const graph=new BufferGeometry().setAttribute('position',positions).setIndex(new BufferAttribute(data.grid,1));
    const grid=new LineSegments(graph,new ShaderMaterial({
      uniforms:{relief},vertexShader:groundVertex,fragmentShader:`
        varying vec3 field;
        uniform float relief;
        ${groundFade}
        void main() {
          vec2 q=abs(fract(field.xz/${extent*10/steps}+.5)-.5);
          float major=1.-smoothstep(.015,.055,min(q.x,q.y));
          float slope=smoothstep(.15,2.5,-field.y);
          float axis=1.-smoothstep(.015,.077,min(abs(field.x),abs(field.z)));
          float planar=1.-smoothstep(.10,.89,relief);
          gl_FragColor=vec4(mix(vec3(.50,.56,.68),vec3(.69),planar),fade(field)*(.117+.125*major+.14*slope+.29*axis*planar));
        }`,transparent:true,depthWrite:false,
    }));
    grid.renderOrder=1;
    gridMesh=grid;
    glass=createGlassStar();
    world.add(grid,glass.shell,glass.dust);
    const trace=[];
    for (let i=1;i<sketch.length;i++) {
      for (const [x,y] of [sketch[i-1],sketch[i]]) trace.push(x,data.floor(x,-y)+.041,-y);
    }
    curveMesh=new LineSegments(
      new BufferGeometry().setAttribute('position',new BufferAttribute(Float32Array.from(trace),3)),
      new ShaderMaterial({
        uniforms:{relief,alpha:{value:1}},
        vertexShader:groundVertex,
        fragmentShader:`
          uniform float alpha;
          void main() {gl_FragColor=vec4(vec3(.95,.94,.89),alpha);}`,
        transparent:true,depthWrite:false,depthTest:false,
      }),
    );
    curveMesh.renderOrder=4;
    world.add(curveMesh);

    const linePositions=[], lineInks=[], lineAlpha=[];
    edgeByPoint=new Map();
    data.edges.forEach(edge=>{
      const color=colorFor(edge).toArray();
      edge.start=lineAlpha.length;
      for (let i=1;i<edge.points.length;i++) {
        linePositions.push(...edge.points[i-1],...edge.points[i]);
        lineInks.push(...color,...color);
        lineAlpha.push(.30,.30);
      }
      edge.count=lineAlpha.length-edge.start;
      for (const id of [edge.from,edge.to]) {
        if (!edgeByPoint.has(id)) edgeByPoint.set(id,[]);
        edgeByPoint.get(id).push(edge);
      }
    });
    ambientEdges=data.edges.filter((_,i)=>i%11===1).slice(0,4);
    const relations=new BufferGeometry()
      .setAttribute('position',new BufferAttribute(Float32Array.from(linePositions),3))
      .setAttribute('ink',new BufferAttribute(Float32Array.from(lineInks),3))
      .setAttribute('intensity',new BufferAttribute(Float32Array.from(lineAlpha),1).setUsage(DynamicDrawUsage));
    links=new LineSegments(relations,new ShaderMaterial({
      uniforms:{alpha:{value:1}},
      vertexShader:`
        uniform float alpha;
        attribute vec3 ink;
        attribute float intensity;
        varying vec3 tint;
        varying float tone;
        void main() {
          tint=ink; tone=intensity*alpha;
          gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);
        }`,
      fragmentShader:`
        varying vec3 tint;
        varying float tone;
        void main() {gl_FragColor=vec4(tint,tone);}
      `,transparent:true,depthWrite:false,
    }));
    links.renderOrder=2;
    world.add(links);

    const lightPoints=new BufferGeometry();
    lightPoints.setAttribute('position',new BufferAttribute(Float32Array.from(data.points.flatMap(point=>point.coords)),3).setUsage(DynamicDrawUsage));
    lightPoints.setAttribute('glyph',new BufferAttribute(Float32Array.from(data.points.map(point=>markByKind[point.kind])),1));
    lightPoints.setAttribute('size',new BufferAttribute(new Float32Array(data.points.length),1).setUsage(DynamicDrawUsage));
    lightPoints.setAttribute('intensity',new BufferAttribute(new Float32Array(data.points.length),1).setUsage(DynamicDrawUsage));
    lightPoints.setAttribute('ink',new BufferAttribute(Float32Array.from(data.points.flatMap(point=>{
      if (point.kind==='setting') return [.98,.985,1];
      if (point.kind==='todo') return [.62,.80,.52];
      return colorFor(point).toArray();
    })),3));
    lamps=new Points(lightPoints,lampMaterial());
    lamps.frustumCulled=false;
    lamps.renderOrder=6;
    world.add(lamps);

    const sparks=new BufferGeometry();
    sparks.setAttribute('position',new BufferAttribute(new Float32Array(24),3).setUsage(DynamicDrawUsage));
    sparks.setAttribute('glyph',new BufferAttribute(new Float32Array(8).fill(4),1));
    sparks.setAttribute('size',new BufferAttribute(new Float32Array(8).fill(9),1));
    sparks.setAttribute('intensity',new BufferAttribute(new Float32Array(8).fill(.78),1));
    sparks.setAttribute('ink',new BufferAttribute(new Float32Array(24).fill(.89),3));
    pool=new Points(sparks,lampMaterial());
    pool.frustumCulled=false;
    pool.renderOrder=7;
    world.add(pool);
  }

  function resize(w,h) {
    const cap=touch.matches?315000:467000;
    const dpr=Math.min(devicePixelRatio||1,1.45,Math.sqrt(cap/(w*h)));
    if (w===width&&h===height&&ratio===dpr) return;
    width=w;height=h;ratio=dpr;
    renderer?.setPixelRatio(dpr);
    renderer?.setSize(w,h,false);
    still.width=Math.max(1,Math.round(w*dpr));
    still.height=Math.max(1,Math.round(h*dpr));
  }
  function setCamera(view) {
    pose=view;
    const {x,y,z,yaw,pitch,fov,sx,sy}=view;
    const c=Math.cos(pitch);
    camera.position.set(x,y,z);
    camera.fov=fov;
    camera.aspect=width/height;
    camera.lookAt(x-Math.sin(yaw)*c,y+Math.sin(pitch),z-Math.cos(yaw)*c);
    camera.updateProjectionMatrix();
    camera.projectionMatrix.elements[8]=-sx;
    camera.projectionMatrix.elements[9]=-sy;
    camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
    camera.updateMatrixWorld(true);
  }
  function project(coords) {
    scratch.set(...coords).project(camera);
    return [(scratch.x+1)*width/2,(1-scratch.y)*height/2,scratch.z];
  }
  function visible(coords,kind) {
    return sees(pose,coords,kind,data.floor);
  }
  function setActivity(time,done,selected,matches,pulse,added) {
    const position=lamps.geometry.attributes.position;
    const intensity=lamps.geometry.attributes.intensity;
    const size=lamps.geometry.attributes.size;
    data.points.forEach((point,i)=>{
      if (point.kind==='todo'&&point.id!==selected) {
        point.coords[1]=point.base[1]+.11*Math.sin(time*.00068+point.phase);
        point.coords[0]=point.base[0]+.056*Math.sin(time*.00043+point.phase);
      }
      position.setXYZ(i,...point.coords);
      const matched=matches?.has(point.id);
      const blink=pulse?.id===point.id?Math.sin(pulse.time*Math.PI*4)**2*(1-pulse.time):0;
      const loud=point.id===selected||point.id===added||matched;
      const normal=point.kind==='memory'?.80:point.kind==='todo'?.83:.95;
      const quiet=matches&&!matched ? .18 : done.has(point.id) ? .44 : normal;
      const facing=point.kind!=='setting'||visible(point.coords,point.kind);
      intensity.setX(i,!facing?0:loud?1:quiet+blink*.25);
      const base=[memoryRadius(point.weight)*2.26,20,15,15][markByKind[point.kind]];
      size.setX(i,base*(matched||point.id===added?1.85:loud?1.26:1));
    });
    position.needsUpdate=intensity.needsUpdate=size.needsUpdate=true;
    const lines=links.geometry.attributes.intensity;
    for (const edge of data.edges) {
      const strength=matches?((matches.has(edge.from)||matches.has(edge.to))?.39:.046):.25;
      lines.array.fill(strength,edge.start,edge.start+edge.count);
    }
    lines.needsUpdate=true;
    const pixels=height/(2*Math.tan(camera.fov*Math.PI/360));
    for (const object of [lamps,pool,glass.dust]) {
      object.material.uniforms.pixelRatio.value=ratio;
      object.material.uniforms.pixels.value=pixels;
    }
  }

  function drawStill(done,matches) {
    const ctx=still.getContext('2d');
    ctx.setTransform(ratio,0,0,ratio,0,0);
    ctx.fillStyle=ink;
    ctx.fillRect(0,0,width,height);
    const dots=[];
    for (let i=0;i<data.positions.length;i+=3) dots.push(project([data.positions[i],data.positions[i+1]*relief.value,data.positions[i+2]]));
    ctx.strokeStyle='#3e4554';
    ctx.beginPath();
    for (let i=0;i<data.grid.length;i+=4) {
      const [x,y,d]=dots[data.grid[i]], [x2,y2,d2]=dots[data.grid[i+1]];
      if (Math.abs(d)>=1||Math.abs(d2)>=1) continue;
      ctx.moveTo(x,y);ctx.lineTo(x2,y2);
    }
    ctx.stroke();
    if (rise<.95) {
      ctx.strokeStyle='#f0ede5';
      ctx.globalAlpha=clamp01((.95-rise)*2);
      ctx.beginPath();
      sketch.forEach(([x,y],i)=>{
        const [a,b]=project([x,data.floor(x,-y)*relief.value,-y]);
        i?ctx.lineTo(a,b):ctx.moveTo(a,b);
      });
      ctx.stroke();
    }
    if (rise<.55) {ctx.globalAlpha=1;return;}
    for (const edge of data.edges) {
      ctx.strokeStyle=colorFor(edge).getStyle();
      ctx.globalAlpha=.32;
      ctx.beginPath();
      edge.points.forEach((point,i)=>{const [x,y]=project(point);i?ctx.lineTo(x,y):ctx.moveTo(x,y);});
      ctx.stroke();
    }
    const [x,y]=project(starCenter.toArray());
    const r=Math.hypot(project([star.x,star.y+star.radius,star.z])[1]-y)*1.15;
    const shade=ctx.createRadialGradient(x-r*.3,y-r*.42,0,x,y,r);
    shade.addColorStop(0,'#5b5d64');shade.addColorStop(1,'#151820');
    ctx.globalAlpha=1;ctx.fillStyle=shade;
    if (Number.isFinite(r)&&r<Math.max(width,height)*2) {ctx.beginPath();ctx.arc(x,y,r,0,2*Math.PI);ctx.fill();}
    for (const point of data.points) {
      if (!visible(point.coords,point.kind)) continue;
      const [px,py]=project(point.coords);
      const todo=point.kind==='todo';
      ctx.globalAlpha=matches&&!matches.has(point.id)?.20:done.has(point.id)?.46:.95;
      ctx.fillStyle=todo?'#b1cc8a':point.kind==='setting'?'#fff':colorFor(point).getStyle();
      ctx.beginPath();
      if (todo) {ctx.moveTo(px,py-4);ctx.lineTo(px+4,py);ctx.lineTo(px,py+4);ctx.lineTo(px-4,py);}
      else ctx.arc(px,py,point.kind==='memory'?3.3:3.4,0,2*Math.PI);
      ctx.fill();
    }
    ctx.globalAlpha=1;
  }
  function draw({time,ambient,done,selected,matches,pulse,added,unfold=1}) {
    rise=unfold;
    relief.value=clamp01((rise-.14)/.86);
    if (!ready) {drawStill(done,matches);frameCount++;return;}
    const reveal=(start,end)=>clamp01((rise-start)/(end-start));
    if (rise>.46) setActivity(time,done,selected,matches,pulse,added);
    skinMesh.visible=rise>.12;
    gridMesh.visible=true;
    curveMesh.visible=rise<.94;
    curveMesh.material.uniforms.alpha.value=1-reveal(.34,.94);
    links.visible=rise>.53&&data.edges.length>0;
    links.material.uniforms.alpha.value=reveal(.53,.95);
    glass.shell.visible=glass.dust.visible=rise>.46;
    glass.shell.material.uniforms.reveal.value=glass.dust.material.uniforms.reveal.value=reveal(.46,.93);
    glass.dust.material.uniforms.clock.value=time;
    lamps.visible=rise>.56;
    lamps.material.uniforms.reveal.value=rise;
    pool.visible=rise>.90;
    pool.material.uniforms.reveal.value=rise;
    const paths=(pulse?edgeByPoint.get(pulse.id)||[]:ambient&&!matches?ambientEdges:[]).slice(0,8);
    paths.forEach((edge,i)=>{
      const progress=pulse?pulse.time:(time/(5100+i*980)+i*.271)%1;
      const t=clamp(pulse&&edge.to===pulse.id?1-progress:progress,0,1)*(edge.points.length-1);
      const step=Math.min(edge.points.length-2,Math.floor(t));
      scratch.set(...edge.points[step]).lerp(aim.set(...edge.points[step+1]),t-step);
      pool.geometry.attributes.position.setXYZ(i,scratch.x,scratch.y,scratch.z);
    });
    if (paths.length) pool.geometry.attributes.position.needsUpdate=true;
    pool.geometry.setDrawRange(0,paths.length);
    renderer.render(world,camera);
    frameCount++;
  }
  return {setModel,resize,setCamera,project,visible,draw,
    warm() {if (ready) renderer.compile(world,camera);},
    get data() {return data;},
    get live() {return ready;},
    useLive(value) {ready=value&&live;},
    get stats() {
      return {frames:frameCount,calls:ready?renderer.info.render.calls:0,context:live?1:0,dpr:ratio,particles:particleCount,
        vertices:data?.positions.length/3,triangles:data?.indices.length/3,grid:[steps,steps],
        buffer:ready?[canvas.width,canvas.height]:[still.width,still.height]};
    },
    dispose() {clear();renderer?.dispose();renderer?.forceContextLoss();},
  };
}
