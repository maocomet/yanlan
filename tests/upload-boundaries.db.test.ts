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
