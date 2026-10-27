import {Agent} from 'undici';
import {createPublicLookup} from '../network/public-fetch.js';
import {AppError} from '../errors/AppError.js';
import {invalid,packageFiles,resourcePath,SKILL_LIMITS,type SkillPackage} from './package.js';
const dispatcher=new Agent({connect:{lookup:createPublicLookup()}});
export type SkillFetch=typeof fetch;
const safeFetch:SkillFetch=(input,init)=>fetch(input,{...init,dispatcher} as unknown as RequestInit);
const ident=/^[A-Za-z0-9_.-]{1,100}$/;
export interface GithubLocation {owner:string;repo:string;parts:string[];kind:'root'|'tree'|'blob'}
export function githubLocation(value:string):GithubLocation {
 let u:URL;try{u=new URL(value);}catch{invalid('请输入公开 GitHub 仓库、Skill 目录或 SKILL.md 链接');}
 if(u.protocol!=='https:'||u.hostname!=='github.com'||u.port||u.username||u.password||u.search||u.hash||value.length>2000)invalid('仅支持无查询参数的 github.com HTTPS 链接');
 let p:string[];try{p=u.pathname.split('/').filter(Boolean).map(s=>decodeURIComponent(s));}catch{invalid('GitHub 链接编码错误');}
 const owner=p[0]??'',repo=(p[1]??'').replace(/\.git$/u,'');
 if(!ident.test(owner)||!ident.test(repo)||[owner,repo].some(v=>v==='.'||v==='..'))invalid('GitHub 仓库格式不正确');
 if(p.length===2)return{owner,repo,parts:[],kind:'root'};
 if(!['tree','blob'].includes(p[2]??'')||p.length<4||p.length>24)invalid('请选择仓库、tree 目录或 blob/SKILL.md 链接');
 const parts=p.slice(3);resourcePath(parts.join('/'));
 if(p[2]==='blob'&&parts.at(-1)!=='SKILL.md')invalid('文件链接必须指向 SKILL.md');
 return{owner,repo,parts,kind:p[2] as 'tree'|'blob'};
}
export async function githubPackage(value:string,fetcher:SkillFetch=safeFetch):Promise<{pkg:SkillPackage;source:{url:string;commit:string;directory:string}}>{
 const location=githubLocation(value),{owner,repo}=location,prefix=`https://api.github.com/repos/${owner}/${repo}`;
 const signal=AbortSignal.timeout(25000);let requests=0;
 async function get(url:string,limit:number,optional=false):Promise<Buffer|undefined>{
  const u=new URL(url);if(!['api.github.com','raw.githubusercontent.com'].includes(u.hostname)||u.protocol!=='https:'||u.port||u.username||u.password)invalid('GitHub 下载来源不受支持');
  if(++requests>300)invalid('Skill GitHub 请求数超过限制');
  try{
   const r=await fetcher(url,{redirect:'error',signal:AbortSignal.any([signal,AbortSignal.timeout(10000)]),headers:{Accept:u.hostname==='api.github.com'?'application/vnd.github+json':'application/octet-stream','User-Agent':'Yanlan-Skill-Importer/1'}});
   if(optional&&[404,422,409].includes(r.status)){await r.body?.cancel();return undefined;}
   if(r.redirected)invalid('GitHub 下载不能经过未验证重定向');
   if(!r.ok){await r.body?.cancel();throw new AppError(r.status===429||r.status===403?'rate_limit':'validation_error',{message:'GitHub import request rejected',userMessage:`GitHub 读取失败（HTTP ${r.status}）；仅支持公开仓库，也可能已达到匿名访问限额`});}
   if(Number(r.headers.get('content-length'))>limit){await r.body?.cancel();invalid('GitHub 文件或目录列表过大');}
   const reader=r.body?.getReader();if(!reader)invalid('GitHub 返回了空响应');const chunks:Uint8Array[]=[];let size=0;
   try{for(;;){const next=await reader.read();if(next.done)break;size+=next.value.length;if(size>limit)invalid('GitHub 下载超过大小限制');chunks.push(next.value);}}finally{await reader.cancel().catch(()=>{});}
   return Buffer.concat(chunks);
  }catch(error){if(error instanceof AppError)throw error;throw new AppError('timeout',{message:'GitHub download failed or timed out',userMessage:'GitHub 下载失败或超时，未安装任何内容，请稍后重试'});}
 }
 async function json(url:string,optional=false):Promise<unknown>{const b=await get(url,512*1024,optional);if(!b)return undefined;try{return JSON.parse(b.toString('utf8'));}catch{invalid('GitHub 返回了无法识别的数据');}}
 const metadata=await json(prefix) as {private?:boolean;default_branch?:string};
 if(metadata.private!==false||typeof metadata.default_branch!=='string')invalid('仅支持公开 GitHub 仓库');
 let commit='',directory='',rootTree='';
 if(location.kind==='root'){
  const resolved=await json(prefix+'/commits/'+encodeURIComponent(metadata.default_branch)) as {sha?:string;commit?:{tree?:{sha?:string}}};commit=resolved.sha??'';rootTree=resolved.commit?.tree?.sha??'';
 }else{
  // Resolve the longest existing ref; branch names may themselves contain multiple slashes.
  for(let cut=location.parts.length;cut>=1;cut--){
   const ref=location.parts.slice(0,cut).join('/');
   const resolved=await json(prefix+'/commits/'+encodeURIComponent(ref),true) as {sha?:string;commit?:{tree?:{sha?:string}}}|undefined;
   if(resolved?.sha){commit=resolved.sha;rootTree=resolved.commit?.tree?.sha??'';directory=location.parts.slice(cut).join('/');break;}
  }
  if(location.kind==='blob')directory=directory.endsWith('SKILL.md')?directory.slice(0,-8).replace(/\/$/u,''):invalid('SKILL.md 的分支或路径无法确认');
 }
 if(!/^[a-f0-9]{40}$/u.test(commit))invalid('无法确认 GitHub 分支或提交');
 if(directory)resourcePath(directory);
 if(!/^[a-f0-9]{40}$/u.test(rootTree))invalid('无法确认 GitHub 目录树');
 const files:{path:string;data:Buffer}[]=[];let total=0,dirs=0;
 interface TreeItem{path:string;mode:string;type:string;sha:string;size?:number}
 async function tree(sha:string):Promise<TreeItem[]>{
  if(++dirs>32||!/^[a-f0-9]{40}$/u.test(sha))invalid('Skill 子目录过多或目录树无效');
  const value=await json(prefix+'/git/trees/'+sha) as {tree?:TreeItem[];truncated?:boolean};
  if(value.truncated||!Array.isArray(value.tree)||value.tree.length>SKILL_LIMITS.entries)invalid('GitHub 目录过大或不完整');
  return value.tree;
 }
 let selected=rootTree;
 for(const segment of directory.split('/').filter(Boolean)){
  const item=(await tree(selected)).find(i=>i.path===segment);
  if(!item||item.type!=='tree'||item.mode!=='040000')invalid('Skill 目录不存在，或包含链接/子模块');selected=item.sha;
 }
 async function visit(sha:string,path:string):Promise<void>{
  for(const item of await tree(sha)){
   if(!item||typeof item.path!=='string'||item.path.includes('/'))invalid('GitHub 目录数据不合法');
   const full=(path?path+'/':'')+item.path;resourcePath(full);
   if(item.type==='tree'&&item.mode==='040000'){await visit(item.sha,full);continue;}
   // Git Trees modes distinguish symlinks even when the Contents API reports their targets as files.
   if(item.type!=='blob'||!['100644','100755'].includes(item.mode))invalid('Skill 不允许符号链接、子模块或特殊文件');
   if(files.length>=SKILL_LIMITS.files||typeof item.size!=='number'||item.size>SKILL_LIMITS.file||item.size<0)invalid('Skill 文件数量或大小超过限制');
   const data=(await get(`https://raw.githubusercontent.com/${owner}/${repo}/${commit}/`+full.split('/').map(encodeURIComponent).join('/'),SKILL_LIMITS.file))!;
   total+=data.length;if(total>SKILL_LIMITS.total)invalid('Skill 总大小超过 16 MiB');
   files.push({path:directory?full.slice(directory.length+1):full,data});
  }
 }
 await visit(selected,directory);
 return{pkg:packageFiles(files),source:{url:`https://github.com/${owner}/${repo}/tree/${commit}`+(directory?'/'+directory:''),commit,directory}};
}
