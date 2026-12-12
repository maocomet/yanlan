import { BufferAttribute, BufferGeometry, Mesh, Points, ShaderMaterial, SphereGeometry } from 'three';
import { star } from './constants.js';

export const particleCount=630;
export function glassParticles() {
  let seed=1823;
  const random=()=>((seed=Math.imul(seed,1664525)+1013904223>>>0)/4294967296);
  const positions=[], grains=[];
  for (let i=0;i<particleCount;i++) {
    const y=random()*2-1,phi=random()*Math.PI*2;
    const r=(i<574?Math.cbrt(random())*.92:.98+.015*random())*star.radius;
    const xz=Math.sqrt(1-y*y);
    positions.push(r*xz*Math.cos(phi),r*y,r*xz*Math.sin(phi));
    grains.push(random(),random());
  }
  return {positions,grains};
}

export function createGlassStar() {
  const geometry=new SphereGeometry(star.radius,40,28);
  const shell=new Mesh(geometry,new ShaderMaterial({
    uniforms:{reveal:{value:1}},
    vertexShader:`
      varying vec3 n;
      varying vec3 sight;
      void main() {
        vec4 p=modelViewMatrix*vec4(position,1.);
        n=normalMatrix*normal;
        sight=-p.xyz;
        gl_Position=projectionMatrix*p;
      }`,
    fragmentShader:`
      uniform float reveal;
      varying vec3 n;
      varying vec3 sight;
      void main() {
        vec3 N=normalize(n),V=normalize(sight);
        float cosTheta=max(0.,dot(N,V));
        vec2 facing=N.xy-V.xy*cosTheta;
        float radial=sqrt(max(0.,1.-cosTheta*cosTheta));
        float rim=pow(smoothstep(.66,1.,radial),3.15);
        float key=exp(-5.4*dot(facing-vec2(-.33,.39),facing-vec2(-.33,.39)));
        float q=clamp(length(facing-vec2(-.32,.38))/1.7,0.,1.);
        vec3 base=mix(vec3(.145,.176,.226),vec3(.067,.090,.133),smoothstep(0.,.37,q));
        base=mix(base,vec3(.020,.033,.058),smoothstep(.37,.77,q));
        float topArc=pow(max(0.,dot(normalize(facing+vec2(.001)),normalize(vec2(-.6,.8)))),7.);
        float lowArc=pow(max(0.,dot(normalize(facing+vec2(.001)),normalize(vec2(.72,-.68)))),12.);
        float arc=pow(rim,.72)*(.28*topArc+.12*lowArc);
        vec3 reflection=vec3(.54,.61,.69);
        vec3 color=mix(base,reflection,min(1.,rim*.53+arc*1.66+key*.10));
        float alpha=.62+rim*.22+key*.075+arc*.23;
        gl_FragColor=vec4(color,alpha*reveal);
      }`,transparent:true,depthWrite:false,
  }));
  shell.position.set(star.x,star.y,star.z);
  shell.renderOrder=4;

  const {positions,grains}=glassParticles();
  // The last point draws the weak, broad halo in the same particle draw.
  positions.push(0,0,0);
  grains.push(2,0);
  const dustGeometry=new BufferGeometry()
    .setAttribute('position',new BufferAttribute(Float32Array.from(positions),3))
    .setAttribute('grain',new BufferAttribute(Float32Array.from(grains),2));
  const dust=new Points(dustGeometry,new ShaderMaterial({
    uniforms:{reveal:{value:1},pixelRatio:{value:1},pixels:{value:1},clock:{value:0}},
    vertexShader:`
      uniform float clock;
      uniform float pixelRatio;
      uniform float pixels;
      attribute vec2 grain;
      varying float tone;
      varying float isHalo;
      void main() {
        isHalo=step(1.5,grain.x);
        float phase=grain.y*6.28319;
        vec3 p=position;
        p+=(1.-isHalo)*.012*vec3(sin(clock*.00024+phase),cos(clock*.00022+phase),sin(clock*.00017-phase));
        vec4 v=modelViewMatrix*vec4(p,1.);
        vec4 center=modelViewMatrix*vec4(0.,0.,0.,1.);
        gl_Position=projectionMatrix*v;
        float diameter=(.88+2.55*grain.x)*clamp(10./-v.z,.6,1.6);
        float depth=clamp(.5+(v.z-center.z)/(${star.radius*2}),0.,1.);
        tone=(.20+depth*.64)*(.64+.36*grain.y)*(.90+.10*sin(clock*.0011+phase));
        if (isHalo>.5) diameter=min(250.,pixels*${star.radius*2.56}/-v.z);
        gl_PointSize=diameter*pixelRatio;
      }`,
    fragmentShader:`
      uniform float reveal;
      varying float tone;
      varying float isHalo;
      void main() {
        float d=length(gl_PointCoord-vec2(.5));
        float spark=(1.-smoothstep(.10,.39,d))*.86 + (1.-smoothstep(.30,.50,d))*.14;
        float halo=.065*(1.-smoothstep(.34,.5,d));
        float alpha=mix(.72*tone*spark,halo,isHalo)*reveal;
        if (alpha<.012) discard;
        gl_FragColor=vec4(vec3(.78,.87,1.),alpha);
      }`,transparent:true,depthWrite:false,
  }));
  dust.position.copy(shell.position);
  dust.renderOrder=5;
  return {shell,dust};
}
