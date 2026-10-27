/** Own fictional upload only. Never creates a Generation or invokes a model. */
import assert from 'node:assert/strict';
import {randomBytes,createHash,randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
const release=process.env.YANLAN_RELEASE_DIR;
assert.ok(release?.startsWith('/opt/yanlan-v03/releases/'));
const pg=createRequire(release+'/package.json')('pg');
const {createDb}=await import(release+'/dist/db/db.js');
const repo=await import(release+'/dist/repository/index.js');
const {ulid}=await import(release+'/dist/types/ulid.js');
const {AttachmentStorage}=await import(release+'/dist/attachment/storage.js');
const {createPlainTextLoader}=await import(release+'/dist/attachment/plain-text.js');
const pool=new pg.Pool({connectionString:process.env.DATABASE_URL}),db=createDb(pool);
const sessionId=ulid(),cookie=randomBytes(32).toString('base64url'),headers={cookie:'yanlan_session='+cookie};
const origin='https://dish-fall-mixed-proc.trycloudflare.com';
let attachmentId,success=false;
try{
 assert.equal((await pool.query('SELECT current_database() AS name')).rows[0].name,'yanlan_v03_preview_test');
 const user=(await pool.query('SELECT id FROM user_account ORDER BY created_at LIMIT 1')).rows[0];assert.ok(user);
 await pool.query("INSERT INTO device_session(id,user_id,token_hash,label,created_at,last_seen_at,expires_at) VALUES($1,$2,$3,'temporary fictional attachment probe',now(),now(),now()+interval '5 minutes')",[sessionId,user.id,createHash('sha256').update(cookie).digest('hex')]);
 const text='Fictional UTF8 upload verification. 这是虚构文件，不是真实资料。';
 const form=new FormData();form.append('file',new Blob([text],{type:'text/plain'}),'yanlan-fictional-utf8.txt');
 const upload=await fetch(origin+'/api/v1/attachments',{method:'POST',headers:{...headers,'idempotency-key':randomUUID()},body:form,signal:AbortSignal.timeout(20000)});
 assert.equal(upload.status,201);attachmentId=(await upload.json()).attachment.id;assert.ok(attachmentId);
 const asset=await new repo.AttachmentAssetRepository(db).findById(attachmentId);assert.ok(asset);assert.equal(asset.status,'ready');
 const extracted=await createPlainTextLoader(new AttachmentStorage('/var/lib/yanlan-v03/attachments'))(asset);assert.equal(extracted,text);
 const download=await fetch(origin+`/api/v1/attachments/${attachmentId}/content`,{headers,signal:AbortSignal.timeout(15000)});assert.equal(download.status,200);assert.equal(await download.text(),text);
 const denied=await fetch(origin+`/api/v1/attachments/${attachmentId}/content`,{signal:AbortSignal.timeout(15000)});assert.equal(denied.status,401);
 success=true;
}catch(error){console.error(error instanceof assert.AssertionError?error.message:'Fictional attachment probe failed; response/private content not displayed');process.exitCode=1;
}finally{
 if(attachmentId){const deleted=await fetch(origin+`/api/v1/attachments/${attachmentId}`,{method:'DELETE',headers,signal:AbortSignal.timeout(15000)});if(![200,204].includes(deleted.status)){console.error('Own fictional attachment cleanup requires attention');process.exitCode=1;}}
 await pool.query('DELETE FROM device_session WHERE id=$1',[sessionId]);await pool.end();
}
if(success&&!process.exitCode)console.log(JSON.stringify({public_upload:true,server_bounded_utf8_extraction:true,authenticated_download:true,unauthenticated_download_rejected:true,own_fixture_deleted:true,model_requests:0,private_user_files_read:false}));
