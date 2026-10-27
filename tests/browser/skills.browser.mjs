import assert from 'node:assert/strict';
import {randomBytes}from'node:crypto';
import{mkdir}from'node:fs/promises';
import pg from'pg';
import{drizzle}from'drizzle-orm/node-postgres';
import{migrate}from'drizzle-orm/node-postgres/migrator';
import{chromium}from'@playwright/test';
import{createDb}from'../../dist/db/db.js';
import{buildApp}from'../../dist/server/app.js';
import{loadConfig}from'../../dist/config/load.js';
import{InMemorySecretStore}from'../../dist/secret/SecretStore.js';
import{UserAccountRepository,DeviceSessionRepository,ActorRepository,AgentProfileRepository}from'../../dist/repository/index.js';
import{DeviceSessionService}from'../../dist/auth/device-session.js';
import{makeConnectedServer}from'../../ui/diary/serve.mjs';
const seed=new URL(process.env.TEST_DATABASE_URL||'');assert.equal(seed.pathname,'/'+process.env.TEST_DATABASE_NAME);assert.match(seed.pathname,/_test$/);
const admin=new pg.Pool({connectionString:seed.href}),name='yanlan_skills_browser_'+randomBytes(5).toString('hex')+'_test';
await admin.query('CREATE DATABASE '+pg.escapeIdentifier(name));seed.pathname='/'+name;
const pool=new pg.Pool({connectionString:seed.href}),db=createDb(pool);let app,server,browser;
const checks=[];const check=(name,value)=>{assert.ok(value,name);checks.push(name);console.log('PASS '+name);};
const doc=(name,body)=>`---\nname: ${name}\ndescription: 用于虚构写作的参考文档\n---\n${body}\n`;
try{
 await migrate(drizzle(pool),{migrationsFolder:'drizzle'});
 const user=await new UserAccountRepository(db).create({username:'fictional-browser-owner',passwordHash:'unused'}),session=await new DeviceSessionService(new DeviceSessionRepository(db)).issue(user.id,{});
 const actors=[];for(const i of [1,2]){const a=await new ActorRepository(db).create({name:'虚构伙伴'+i,slug:'fictional-skill-browser-'+i});actors.push(a);await new AgentProfileRepository(db).upsert({agentId:a.id,systemPrompt:'fictional',userManaged:{configuration_state:'ready'}});}
 const sha='a'.repeat(40),tree='b'.repeat(40),githubDoc=doc('fictional-github','MOCK_GITHUB_REFERENCE_ONLY');
 const fakeFetch=async(input,init)=>{
  assert.equal(init.redirect,'error');const u=new URL(input);
  if(u.hostname==='raw.githubusercontent.com')return new Response(githubDoc);
  if(u.pathname.endsWith('/commits/main'))return Response.json({sha,commit:{tree:{sha:tree}}});
  if(u.pathname.endsWith('/git/trees/'+tree))return Response.json({tree:[{path:'SKILL.md',type:'blob',mode:'100644',sha:'c'.repeat(40),size:Buffer.byteLength(githubDoc)}]});
  return Response.json({private:false,default_branch:'main'});
 };
 app=buildApp({db,logger:false,config:loadConfig({NODE_ENV:'test',LOG_LEVEL:'silent',HOST:'127.0.0.1',PORT:'3000',YANLAN_ATTACHMENT_DIR:'/tmp/yanlan-skill-browser-fixture-files',AVATAR_DATA_DIR:'/tmp/yanlan-skill-browser-fixture-avatars'}),secretStore:new InMemorySecretStore(randomBytes(32).toString('base64')),skillFetch:fakeFetch});
 await app.listen({host:'127.0.0.1',port:0});const backendPort=app.server.address().port;
 server=makeConnectedServer({backendPort});await new Promise(r=>server.listen(0,'127.0.0.1',r));const base='http://127.0.0.1:'+server.address().port;
 browser=await chromium.launch({headless:true});const context=await browser.newContext({viewport:{width:390,height:844}});await context.addCookies([{name:'yanlan_session',value:session.token,url:base,httpOnly:true,sameSite:'Strict'}]);const page=await context.newPage(),errors=[];page.on('pageerror',e=>errors.push(e.name));
 await page.goto(base);await page.locator('.home').waitFor();await page.locator('#yl-splash').waitFor({state:'detached'});
 async function homeShortcut(id){
  if(!await page.locator('.home-carousel').count())await page.locator('[data-action=home]').click();await page.locator('.home-carousel').waitFor();
  await page.locator('.home-carousel').evaluate((el,id)=>{const b=el.querySelector(`[data-shortcut=${id}]`);el.scrollTo({left:([...el.children].indexOf(b)*el.clientWidth)/3,behavior:'instant'});},id);
  await page.waitForFunction(id=>document.querySelector(`[data-shortcut=${id}]`)?.getAttribute('aria-current')==='true',id);await page.waitForTimeout(200);await page.locator(`[data-shortcut=${id}]`).click();
 }
 async function library(){await homeShortcut('settings');await page.locator('[data-action=skills]').click();await page.locator('.skill-list').waitFor();}
 async function partner(i){await homeShortcut('partners');await page.locator(`[data-action=partner][data-id="${actors[i].id}"]`).first().click();await page.locator('[data-action=partner-skills]').click();await page.locator('[data-skills-root] .skill-row').first().waitFor();}
 await library();check('new setting owns the real authenticated Skill library',await page.locator('[aria-label="Skill 库"]').count()===1);
 await page.locator('summary',{hasText:/^导入方式/}).click();await page.getByRole('radio',{name:'本地文件',exact:true}).click();
 await page.locator('[aria-label="上传 Skill 文件"]').setInputFiles({name:'SKILL.md',mimeType:'text/markdown',buffer:Buffer.from(doc('fictional-local','PRIVATE_FICTIONAL_SKILL_ONLY <img src=x onerror="alert(1)">'))});
 await page.locator('.skill-row',{hasText:'fictional-local'}).waitFor();check('native multipart upload creates a persistent real backend package',(await pool.query('SELECT count(*)::int n FROM skill_package_v1')).rows[0].n===1);
 await page.locator('.skill-row .row-main').first().click();await page.locator('.skill-document').waitFor();await page.waitForFunction(()=>document.querySelector('.skill-document')?.textContent.includes('PRIVATE_FICTIONAL_SKILL_ONLY'));
 check('Skill content is inert text, not HTML or executable UI',await page.locator('.skill-document img').count()===0);
 await library();await page.locator('summary',{hasText:'导入 Skill',exact:true}).click();await page.locator('[aria-label="公开 GitHub Skill 链接"]').fill('https://github.com/fixture/novel');await page.getByRole('button',{name:'从 GitHub 导入'}).click();await page.locator('.skill-row',{hasText:'fictional-github'}).waitFor();check('GitHub UI integrates importer using an explicit simulated official upstream',(await pool.query('SELECT count(*)::int n FROM skill_package_v1')).rows[0].n===2);
 await partner(0);const first=page.locator('.skill-row',{hasText:'fictional-local'}).getByRole('switch');await first.check();await page.waitForFunction(()=>document.querySelector('[role=status].inline-status')?.textContent.includes('已保存'));
 check('partner grant changes actual backend permission',(await pool.query('SELECT enabled FROM agent_skill_v1 WHERE agent_id=$1',[actors[0].id])).rows[0].enabled===true);
 await partner(1);check('another partner remains unauthorized',!await page.locator('.skill-row',{hasText:'fictional-local'}).getByRole('switch').isChecked());
 await partner(0);check('re-entering the partner page restores its saved grant',await page.locator('.skill-row',{hasText:'fictional-local'}).getByRole('switch').isChecked());
 await library();const row=page.locator('.skill-row',{hasText:'fictional-local'});await row.getByRole('button',{name:'禁用 fictional-local'}).scrollIntoViewIfNeeded();await row.getByRole('button',{name:'禁用 fictional-local'}).click();await page.waitForFunction(()=>[...document.querySelectorAll('.skill-row')].some(r=>r.textContent.includes('fictional-local')&&r.textContent.includes('已停用')));
 await partner(0);const disabled=page.locator('.skill-row',{hasText:'fictional-local'}).getByRole('switch');check('global disable is effective without discarding partner choice',await disabled.isDisabled()&&await disabled.isChecked());
 await library();await page.getByRole('button',{name:'启用 fictional-local'}).click();await page.waitForFunction(()=>[...document.querySelectorAll('.skill-row')].some(r=>r.textContent.includes('fictional-local')&&r.textContent.includes('已启用')));
 for(const width of [320,390,768,1280]){await page.setViewportSize({width,height:844});check('Skill library fits '+width,await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));}
 await page.setViewportSize({width:390,height:844});const screenshots=process.env.SKILL_SCREENSHOTS||'/tmp/yanlan-skills-screenshots';await mkdir(screenshots,{recursive:true});await page.screenshot({path:screenshots+'/library.png',fullPage:true});
 const del=page.getByRole('button',{name:'删除 fictional-local'});await del.scrollIntoViewIfNeeded();await del.click();await page.waitForFunction(()=>![...document.querySelectorAll('.skill-row')].some(r=>r.textContent.includes('fictional-local')));check('wheel deletion removes only selected library item while retaining immutable bytes',(await pool.query('SELECT count(*)::int n FROM skill_package_v1 WHERE deleted_at IS NULL')).rows[0].n===1&&(await pool.query('SELECT count(*)::int n FROM skill_file_v1')).rows[0].n===2);
 check('Skill body never enters diagnostics, localStorage or sessionStorage',await page.evaluate(()=>!JSON.stringify(window.YanlanDiagnostics.report('day')).includes('PRIVATE_FICTIONAL_SKILL_ONLY')&&!JSON.stringify({...localStorage,...sessionStorage}).includes('PRIVATE_FICTIONAL_SKILL_ONLY')));
 const unauth=await fetch(base+'/api/v1/skills');check('preview cannot expose library without authentication',unauth.status===401);assert.deepEqual(errors,[]);
 console.log(JSON.stringify({passed:checks.length,mode:'real backend and isolated PostgreSQL; mock GitHub, no model requests',checks},null,2));
}finally{
 await browser?.close();if(server){server.closeAllConnections();await new Promise(r=>server.close(r));}await app?.close();await pool.end();await admin.query('DROP DATABASE '+pg.escapeIdentifier(name));await admin.end();
}
