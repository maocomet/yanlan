import {createHash} from 'node:crypto';
import {crc32} from 'node:zlib';
import {parseDocument} from 'yaml';
import {fromBuffer,type Entry,type ZipFile} from 'yauzl';
import {AppError} from '../errors/AppError.js';
export const SKILL_LIMITS={upload:10*1024*1024,file:1024*1024,total:16*1024*1024,files:256,entries:512,markdown:128*1024,frontmatter:8192,library:128,storage:256*1024*1024};
export interface SkillFile {path:string;data:Buffer;sha256:string;readable:boolean}
export interface SkillPackage {name:string;description:string;version:string;files:SkillFile[];bytes:number}
export const sha256=(value:Buffer|string)=>createHash('sha256').update(value).digest('hex');
export function invalid(message:string):never{throw new AppError('validation_error',{message,userMessage:message});}
export function resourcePath(input:string):string {
 if(typeof input!=='string'||!input||input.length>512||input!==input.normalize('NFC')||/[\\%:\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(input)||input.startsWith('/')||input.endsWith('/'))invalid('Skill 文件路径不合法');
 for(const segment of input.split('/')){
  const n=segment.normalize('NFKC');
  if(!segment||n==='.'||n==='..'||['.git','.ssh','.gnupg','.aws','.config'].includes(n)||n.startsWith('.env')||/[\\/]/u.test(n)||segment.trim()!==segment)invalid('Skill 文件路径不合法');
 }
 return input;
}
export function utf8(data:Buffer):string {
 try {const s=new TextDecoder('utf-8',{fatal:true}).decode(data);if(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(s))invalid('Skill 文本包含非法控制字符');return s;}
 catch{invalid('Skill 文本不是有效的 UTF-8');}
}
export function mayRead(path:string,data:Buffer):boolean {
 if(path.split('/').some(s=>s.toLowerCase()==='scripts'||s.startsWith('.'))||!(/\.(?:md|mdx|txt|json|ya?ml|csv|tsv|xml|html?|css)$/iu.test(path)))return false;
 try{utf8(data);return true;}catch{return false;}
}
export function packageFiles(input:{path:string;data:Buffer}[]):SkillPackage {
 if(!input.length||input.length>SKILL_LIMITS.files)invalid('Skill 文件数量超过限制');
 const seen=new Set<string>();let bytes=0;
 const files=input.map(file=>{
  const path=resourcePath(file.path),key=path.normalize('NFKC').toLowerCase();
  if(seen.has(key)||[...seen].some(p=>p.startsWith(key+'/')||key.startsWith(p+'/')))invalid('Skill 存在重名或冲突路径');
  seen.add(key);bytes+=file.data.length;
  if(file.data.length>SKILL_LIMITS.file||bytes>SKILL_LIMITS.total)invalid('Skill 解压后的文件过大');
  return {...file,path,sha256:sha256(file.data),readable:mayRead(path,file.data)};
 }).sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0);
 const main=files.find(f=>f.path==='SKILL.md');if(!main)invalid('请选择包含 SKILL.md 的单个 Skill 目录');
 if(main.data.length>SKILL_LIMITS.markdown)invalid('SKILL.md 超过 128 KiB');
 const text=utf8(main.data),m=/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(text);
 if(!m||Buffer.byteLength(m[1]!)>SKILL_LIMITS.frontmatter)invalid('SKILL.md 缺少有效 YAML frontmatter，或元数据过大');
 let meta:Record<string,unknown>;
 try{
  const doc=parseDocument(m[1]!,{uniqueKeys:true,schema:'core',strict:true});
  if(doc.errors.length||doc.warnings.length)invalid('Skill YAML 存在错误、重复字段或不支持的标签');
  const parsed:unknown=doc.toJS({maxAliasCount:0});
  if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))invalid('Skill 元数据必须为键值对象');
  meta=parsed as Record<string,unknown>;
 }catch{invalid('Skill YAML 不合法，不能包含别名或自定义标签');}
 const name=meta.name,description=meta.description;
 if(typeof name!=='string'||name.length>64||name!==name.toLowerCase()||name!==name.normalize('NFC')||!/^([\p{L}\p{N}]+)(?:-[\p{L}\p{N}]+)*$/u.test(name))invalid('Skill name 须为 1–64 个小写字母、数字或单个连字符');
 if(typeof description!=='string'||!description.trim()||description.length>1024||Buffer.from(description,'utf8').toString('utf8')!==description||/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(description))invalid('Skill description 必须为 1–1024 个字符');
 if(!text.slice(m[0].length).trim())invalid('SKILL.md 需要非空正文');
 // Optional fields are documentation only, including allowed-tools. They never grant execution.
 if(meta.compatibility!==undefined&&(typeof meta.compatibility!=='string'||meta.compatibility.length>500))invalid('Skill compatibility 不合法');
 if(meta.metadata!==undefined&&(!meta.metadata||typeof meta.metadata!=='object'||Array.isArray(meta.metadata)||Object.values(meta.metadata).some(v=>typeof v!=='string')))invalid('Skill metadata 必须是字符串键值表');
 const version=sha256(JSON.stringify(files.map(f=>[f.path,f.sha256])));
 return {name,description:description.trim(),version,files,bytes};
}
export async function unpackSkill(buffer:Buffer,filename:string):Promise<SkillPackage>{
 if(buffer.length>SKILL_LIMITS.upload)invalid('上传包超过 10 MiB');
 if(filename==='SKILL.md')return packageFiles([{path:'SKILL.md',data:buffer}]);
 if(!/\.zip$/iu.test(filename))invalid('仅支持 SKILL.md 或 ZIP Skill 包');
 const files=await new Promise<{path:string;data:Buffer}[]>((resolve,reject)=>{
  fromBuffer(buffer,{lazyEntries:true,autoClose:false,validateEntrySizes:true,strictFileNames:true},(error,zip)=>{
   if(error||!zip){reject(new AppError('validation_error',{message:'Invalid ZIP',userMessage:'ZIP 损坏或不受支持'}));return;}
   let count=0,total=0,done=false;const out:{path:string;data:Buffer}[]=[],names=new Set<string>();
   const fail=()=>{if(done)return;done=true;zip.close();reject(new AppError('validation_error',{message:'Unsafe ZIP',userMessage:'ZIP 包含不安全路径、链接、损坏条目，或超过大小/数量限制'}));};
   zip.on('error',fail);zip.on('end',()=>{if(!done){done=true;zip.close();resolve(out);}});
   zip.on('entry',(entry:Entry)=>{void (async()=>{
    if(++count>SKILL_LIMITS.entries)throw Error('entries');
    const dir=entry.fileName.endsWith('/'),path=resourcePath(dir?entry.fileName.slice(0,-1):entry.fileName),key=path.normalize('NFKC').toLowerCase();
    const type=(entry.externalFileAttributes>>>16)&0xf000;
    if((type!==0&&type!==(dir?0x4000:0x8000))||(entry.generalPurposeBitFlag&1)||names.has(key))throw Error('unsafe');
    names.add(key);if(dir){if(entry.uncompressedSize!==0)throw Error('directory');return;}
    total+=entry.uncompressedSize;
    if(out.length>=SKILL_LIMITS.files||entry.uncompressedSize>SKILL_LIMITS.file||total>SKILL_LIMITS.total||entry.uncompressedSize/Math.max(1,entry.compressedSize)>100)throw Error('bounds');
    const data=await readEntry(zip,entry);if(data.length!==entry.uncompressedSize||crc32(data)!==entry.crc32)throw Error('corruption');out.push({path,data});
   })().then(()=>{if(!done)zip.readEntry();},fail);});zip.readEntry();
  });
 });
 let selected=files;
 if(!files.some(f=>f.path==='SKILL.md')){
  const roots=new Set(files.map(f=>f.path.split('/')[0]));
  if(roots.size!==1)invalid('ZIP 必须只包含一个 Skill 目录');
  const prefix=[...roots][0]!+'/';selected=files.map(f=>({path:f.path.slice(prefix.length),data:f.data}));
 }
 return packageFiles(selected);
}
function readEntry(zip:ZipFile,entry:Entry):Promise<Buffer>{return new Promise((resolve,reject)=>{
 zip.openReadStream(entry,(err,stream)=>{if(err||!stream){reject(Error('stream'));return;}
  const chunks:Buffer[]=[];let size=0;stream.on('data',(chunk:Buffer)=>{size+=chunk.length;if(size>SKILL_LIMITS.file){stream.destroy(Error('bounds'));return;}chunks.push(chunk);});stream.on('error',reject);stream.on('end',()=>resolve(Buffer.concat(chunks)));
 });
});}
