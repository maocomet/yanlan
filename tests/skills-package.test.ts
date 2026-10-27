import {it,expect} from 'vitest';
import {packageFiles,unpackSkill,resourcePath,SKILL_LIMITS} from '../src/skills/package.js';
import {skillDocument,skillZip} from './helpers/skill-zip.js';
const main={path:'SKILL.md',data:Buffer.from(skillDocument())};
it('single-file standard frontmatter, Unicode names, stable sorted content hashes and optional fields',async()=>{
 const a=await unpackSkill(main.data,'SKILL.md');expect(a.name).toBe('fictional-novel');expect(a.files[0]!.readable).toBe(true);
 const b=packageFiles([{path:'refs/a.md',data:Buffer.from('虚构参考')},main]);expect(packageFiles([main,{path:'refs/a.md',data:Buffer.from('虚构参考')}]).version).toBe(b.version);expect(a.version).not.toBe(b.version);
 expect(packageFiles([{path:'SKILL.md',data:Buffer.from(skillDocument('小说-1'))}]).name).toBe('小说-1');
});
it('ZIP preserves a complete wrapped tree but never makes code or binary assets readable',async()=>{
 const p=await unpackSkill(skillZip([{path:'fictional-novel/SKILL.md',text:skillDocument()},{path:'fictional-novel/references/outline.md',text:'虚构大纲'},{path:'fictional-novel/scripts/example.py',text:'raise Exception("must never execute")'},{path:'fictional-novel/assets/photo.png',text:'\x00binary'}]),'skill.zip');
 expect(p.files.map(f=>f.path)).toEqual(['SKILL.md','assets/photo.png','references/outline.md','scripts/example.py']);expect(p.files.filter(f=>f.readable).map(f=>f.path)).toEqual(['SKILL.md','references/outline.md']);
});
it.each(['../secret','/etc/passwd','C:/secret','a\\secret','a/../../secret','a/%2e%2e/secret','a//b','a/./b','.ssh/key','a/\uff0e\uff0e/b','a/\uff0fb','a\u202eb'])('rejects unsafe relative path %s',p=>expect(()=>resourcePath(p)).toThrow());
it.each([
 [{path:'SKILL.md',text:skillDocument()},{path:'../outside.md',text:'bad'}],
 [{path:'SKILL.md',text:skillDocument()},{path:'link.md',text:'../../etc/passwd',mode:0xa1ff}],
 [{path:'SKILL.md',text:skillDocument()},{path:'bad',text:'special',mode:0x11a4}],
 [{path:'SKILL.md',text:skillDocument()},{path:'a.md',text:'a'},{path:'A.md',text:'b'}],
 [{path:'SKILL.md',text:skillDocument()},{path:'bomb.md',text:'x'.repeat(150000),deflate:true}],
 [{path:'SKILL.md',text:skillDocument(),crc:1}],
 [{path:'SKILL.md',text:skillDocument()},{path:'a',text:'a'},{path:'a/b.md',text:'b'}],
 [{path:'SKILL.md',text:skillDocument()},{path:'size.md',text:'small',size:SKILL_LIMITS.file+1}],
].map(files=>[files]))('rejects ZIP escape/link/special/collision/bomb/corruption without extracting',async files=>{await expect(unpackSkill(skillZip(files),'s.zip')).rejects.toThrow();});
it('rejects malformed YAML, duplicate fields, aliases, tags, overlarge or binary bodies',async()=>{
 for(const text of ['no metadata','---\nname: a\nname: b\ndescription: x\n---\nx','---\nname: Foo\ndescription: x\n---\nx','---\nname: a\ndescription: &a x\nmetadata: {m: *a}\n---\nx','---\nname: a\ndescription: !bad x\n---\nx','---\nname: a\ndescription: x\n---\n',skillDocument('x','a'.repeat(SKILL_LIMITS.markdown))])expect(()=>packageFiles([{path:'SKILL.md',data:Buffer.from(text)}])).toThrow();
 await expect(unpackSkill(Buffer.from([0xff,0xfe,0]),'SKILL.md')).rejects.toThrow();
 await expect(unpackSkill(Buffer.alloc(SKILL_LIMITS.upload+1),'s.zip')).rejects.toThrow();
 await expect(unpackSkill(skillZip(Array.from({length:257},(_,i)=>({path:i?'a'+i+'.md':'SKILL.md',text:i?'x':skillDocument()}))),'s.zip')).rejects.toThrow();
});
