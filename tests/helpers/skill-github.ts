import {expect} from 'vitest';
import type {SkillFetch} from '../../src/skills/github.js';
import {skillDocument} from './skill-zip.js';
const commit='a'.repeat(40),tree='b'.repeat(40),child='c'.repeat(40);
export function githubFixture(options:{symlink?:boolean;rate?:boolean;redirect?:boolean}={}):{fetcher:SkillFetch;calls:string[]} {
 const calls:string[]=[];
 const fetcher:SkillFetch=async(input,init)=>{
  const url=String(input);calls.push(url);expect(init?.redirect).toBe('error');expect(new Headers(init?.headers).has('authorization')).toBe(false);
  const u=new URL(url),json=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status});
  if(options.rate)return json({},403);if(options.redirect)return new Response('',{status:302,headers:{location:'http://127.0.0.1/private'}});
  if(u.pathname==='/repos/fixture/repo')return json({private:false,default_branch:'feature/story'});
  if(u.pathname.includes('/commits/')){
   const ref=decodeURIComponent(u.pathname.split('/commits/')[1]!);return ref==='feature/story'?json({sha:commit,commit:{tree:{sha:tree}}}):json({},422);
  }
  if(u.pathname.endsWith('/git/trees/'+tree))return json({tree:[{path:'novel',type:'tree',mode:'040000',sha:child}]});
  if(u.pathname.endsWith('/git/trees/'+child))return json({tree:[{path:'SKILL.md',type:'blob',mode:options.symlink?'120000':'100644',sha:'d'.repeat(40),size:128},{path:'references',type:'tree',mode:'040000',sha:'e'.repeat(40)}]});
  if(u.pathname.endsWith('/git/trees/'+'e'.repeat(40)))return json({tree:[{path:'outline.md',type:'blob',mode:'100644',sha:'f'.repeat(40),size:12}]});
  if(u.hostname==='raw.githubusercontent.com')return new Response(u.pathname.endsWith('/SKILL.md')?skillDocument():'虚构参考资料');
  return json({},404);
 };return{fetcher,calls};
}
