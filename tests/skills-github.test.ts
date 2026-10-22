import {it,expect} from 'vitest';
import {githubLocation,githubPackage} from '../src/skills/github.js';
import {githubFixture} from './helpers/skill-github.js';
const commit='a'.repeat(40);
it.each(['http://github.com/o/r','https://github.com.evil.test/o/r','https://x:secret@github.com/o/r','https://127.0.0.1/o/r','https://github.com/o/r?token=secret','https://github.com/o/r/blob/main/other.md'])('rejects unofficial or credential-bearing source %s',url=>expect(()=>githubLocation(url)).toThrow());
it.each(['https://github.com/fixture/repo/tree/feature/story/novel','https://github.com/fixture/repo/blob/feature/story/novel/SKILL.md'])('resolves slashed refs and reads an immutable complete directory: %s',async url=>{
 const {fetcher,calls}=githubFixture(),p=await githubPackage(url,fetcher);expect(p.pkg.files).toHaveLength(2);expect(p.source.commit).toBe(commit);expect(p.source.directory).toBe('novel');expect(calls.some(u=>u.includes('/commits/feature%2Fstory'))).toBe(true);expect(calls.every(u=>['api.github.com','raw.githubusercontent.com'].includes(new URL(u).hostname))).toBe(true);
});
it('rejects true symlink modes, redirects, anonymous rate errors and unsupported root directories',async()=>{
 const url='https://github.com/fixture/repo/tree/feature/story/novel';
 for(const options of [{symlink:true},{redirect:true},{rate:true}])await expect(githubPackage(url,githubFixture(options).fetcher)).rejects.toThrow();
 await expect(githubPackage('https://github.com/fixture/repo',githubFixture().fetcher)).rejects.toThrow('SKILL.md');
});
