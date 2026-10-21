import{it,expect}from'vitest';
import{mkdtemp,writeFile,rm}from'node:fs/promises';
import os from'node:os';import path from'node:path';
import{AttachmentStorage}from'../src/attachment/storage.js';
it('reads Unicode pages across stream byte boundaries without replacement characters; invalid UTF8 is rejected',async()=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'yanlan-context-utf8-'));try{
  const storage=new AttachmentStorage(dir);await writeFile(storage.resolvePath('virtual-text'),Buffer.from('a'.repeat(65535)+'猫tail'));
  const page=await storage.readUtf8Page('virtual-text',65534,4);expect(page.text).toBe('a猫ta');expect(page.text).not.toContain('\uFFFD');
  await writeFile(storage.resolvePath('virtual-invalid'),Buffer.from([0xe4,0xbd]));await expect(storage.readUtf8Page('virtual-invalid',0,100)).rejects.toThrow();
  await expect(storage.readUtf8Page('../outside',0,10)).rejects.toThrow();
 }finally{await rm(dir,{recursive:true,force:true});}
});
