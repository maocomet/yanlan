import { beforeAll, afterAll, beforeEach, afterEach, it, expect } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';import path from 'node:path';
import { buildApp } from '../src/server/app.js';
import { createTestDb, resolveTestDatabaseUrl, type TestDb } from './helpers/test-db.js';
import { MIN_PNG } from './helpers/image-fixtures.js';
let t:TestDb, app:ReturnType<typeof buildApp>, dir:string, headers:Record<string,string>;
beforeAll(async()=>{t=await createTestDb(resolveTestDatabaseUrl()!);});
afterAll(async()=>t.pool.end());
beforeEach(async()=>{await t.truncateAll();dir=await mkdtemp(path.join(os.tmpdir(),'yanlan-upload-boundary-'));app=buildApp({db:t.db,logger:false,config:{host:'127.0.0.1',port:0,nodeEnv:'test',logLevel:'silent',logRedact:true,maxRequestBodyBytes:1048576,authToken:'fixture-bootstrap',attachmentDir:path.join(dir,'files'),avatarDataDir:path.join(dir,'avatars')}});
 await app.inject({method:'POST',url:'/api/v1/auth/setup',headers:{authorization:'Bearer fixture-bootstrap'},payload:{username:'fictional',password:'fictional-password'}});
 const login=await app.inject({method:'POST',url:'/api/v1/auth/login',payload:{username:'fictional',password:'fictional-password'}});expect(login.statusCode).toBe(200);headers={cookie:String(login.headers['set-cookie']).split(';')[0]};});
afterEach(async()=>{await app.close();await rm(dir,{recursive:true,force:true});});
function upload(bytes:Buffer,mime='application/octet-stream') {const boundary='yanlan-fixture-only';return app.inject({method:'POST',url:'/api/v1/attachments',headers:{...headers,'content-type':`multipart/form-data; boundary=${boundary}`,'idempotency-key':crypto.randomUUID()},payload:Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="fictional.bin"\r\nContent-Type: ${mime}\r\n\r\n`),bytes,Buffer.from(`\r\n--${boundary}--\r\n`)])});}
it('publishes authenticated effective limits; a 25MiB file is streamed and accepted',async()=>{expect((await app.inject({url:'/api/v1/attachments/limits'})).statusCode).toBe(401);const limits=await app.inject({url:'/api/v1/attachments/limits',headers});expect(limits.json().limits).toMatchObject({max_file_bytes:64*1024*1024,max_image_pixels:120000000});const r=await upload(Buffer.alloc(25*1024*1024,7));expect(r.statusCode).toBe(201);expect(r.json().attachment.size_bytes).toBe(25*1024*1024);});
it('accepts a 48MP phone image and reports a specific pixel-boundary error above 120MP',async()=>{const image=Buffer.from(MIN_PNG);image.writeUInt32BE(8000,16);image.writeUInt32BE(6000,20);expect((await upload(image,'image/png')).statusCode).toBe(201);image.writeUInt32BE(16000,16);image.writeUInt32BE(12000,20);const r=await upload(image,'image/png');expect(r.statusCode).toBe(413);expect(r.json().error.user_message).toMatch(/像素.*120/);});
it('avatar JSON allows base64 overhead above the ordinary 1MiB body ceiling',async()=>{const image=Buffer.concat([MIN_PNG,Buffer.alloc(1100*1024)]);const r=await app.inject({method:'POST',url:'/api/v1/avatar-assets',headers,payload:{data_base64:image.toString('base64'),mime_type:'image/png',original_name:'fictional.png'}});expect(r.statusCode).toBe(201);});
it('adds numeric quota totals across sequential 74KiB, 300KiB and large uploads',async()=>{
 const sizes=[22413,74*1024,300*1024,10*1024*1024,25*1024*1024];
 for(const size of sizes){const r=await upload(Buffer.alloc(size,7));expect(r.statusCode,JSON.stringify(r.json())).toBe(201);}
 const {AttachmentAssetRepository}=await import('../src/repository/attachment-asset.js');
 const repo=new AttachmentAssetRepository(t.db);const total=await repo.sumActiveSizeBytes();
 expect(typeof total).toBe('number');expect(total).toBe(sizes.reduce((a,b)=>a+b,0));
});

it('storage view is authenticated and deletion releases numeric quota',async()=>{
 expect((await app.inject({url:'/api/v1/attachments/storage'})).statusCode).toBe(401);
 const uploaded=await upload(Buffer.alloc(74*1024,7));expect(uploaded.statusCode).toBe(201);const id=uploaded.json().attachment.id;
 let view=await app.inject({url:'/api/v1/attachments/storage',headers});expect(view.statusCode).toBe(200);expect(view.json().storage.used_bytes).toBe(74*1024);expect(view.json().files[0]).toMatchObject({id,can_delete:true,referenced:false});expect(JSON.stringify(view.json())).not.toMatch(/storage_key|owner_user_id/);
 expect((await app.inject({method:'DELETE',url:'/api/v1/attachments/'+id,headers})).statusCode).toBe(204);
 view=await app.inject({url:'/api/v1/attachments/storage',headers});expect(view.json().storage.used_bytes).toBe(0);expect(view.json().files).toEqual([]);
});
