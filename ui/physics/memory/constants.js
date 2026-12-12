export const star = Object.freeze({x:.56,y:-1.05,z:-.64,radius:1.36,depth:3.82,spread:2.13});
export const settings=[
  ['recall','记忆召回',.10,.57],
  ['diagnostics','召回诊断',-.65,.37],
  ['review','自动整理',.83,.26],
  ['schedule','限额与时区',-.08,-.30],
  ['runs','整理记录',2.42,.32],
].map(([id,label,yaw,pitch])=>({id,label,yaw,pitch,kind:'setting'}));
