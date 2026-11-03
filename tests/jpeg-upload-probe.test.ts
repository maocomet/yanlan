import { describe,it,expect } from 'vitest';
import { mkdtemp,writeFile,rm } from 'node:fs/promises';
import os from 'node:os';import path from 'node:path';
import { probeUploadedImageDimensions } from '../src/attachment/probe.js';
import { parseImageDimensions } from '../src/avatar/mime.js';
const options={timeoutMs:3000,scanLimitBytes:16*1024*1024};
const sof=Buffer.from([0xff,0xc0,0,11,8,0,100,0,200,1,1,0x11,0]);
function image(metadata=2048,marker=0xc0){const app=Buffer.alloc(metadata+4);app[0]=0xff;app[1]=0xe1;app.writeUInt16BE(metadata+2,2);const s=Buffer.from(sof);s[1]=marker;return Buffer.concat([Buffer.from([0xff,0xd8]),app,s,Buffer.from([0xff,0xd9])]);}
async function probe(bytes:Buffer,opts=options){const dir=await mkdtemp(path.join(os.tmpdir(),'yanlan-jpeg-probe-'));try{const file=path.join(dir,'synthetic.jpg');await writeFile(file,bytes);return await probeUploadedImageDimensions(file,bytes.subarray(0,512),'image/jpeg',opts);}finally{await rm(dir,{recursive:true,force:true});}}
describe('JPEG upload dimensions beyond MIME sniff window',()=>{
 it('reproduces old 512-byte rejection but accepts valid later SOF',async()=>{const b=image();expect(()=>parseImageDimensions(b.subarray(0,512),'image/jpeg')).toThrow();expect(await probe(b)).toEqual({width:200,height:100});});
 it('accepts progressive SOF after a large APP segment',async()=>{expect(await probe(image(60000,0xc2))).toEqual({width:200,height:100});});
 it('rejects truncated metadata without accepting fake embedded SOF',async()=>{await expect(probe(image().subarray(0,100))).rejects.toMatchObject({code:'validation_error'});});
 it('enforces bounded scan distance',async()=>{await expect(probe(image(),{...options,scanLimitBytes:512})).rejects.toMatchObject({code:'validation_error'});});
 it('enforces deadline',async()=>{await expect(probe(image(),{...options,timeoutMs:-1})).rejects.toMatchObject({code:'validation_error'});});
 it('does not scan compressed data after SOS looking for fake dimensions',async()=>{await expect(probe(Buffer.concat([Buffer.from([0xff,0xd8,0xff,0xda,0,2]),sof]))).rejects.toMatchObject({code:'validation_error'});});
 it('retains zero dimension rejection',async()=>{const b=image();b.writeUInt16BE(0,2+2052+7);await expect(probe(b)).rejects.toMatchObject({code:'validation_error'});});
});
