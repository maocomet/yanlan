import assert from 'node:assert/strict';
import {randomBytes}from'node:crypto';
import{mkdir,mkdtemp,rm}from'node:fs/promises';
import{pathToFileURL}from'node:url';
import pg from'pg';
import{drizzle}from'drizzle-orm/node-postgres';
import{migrate}from'drizzle-orm/node-postgres/migrator';
import{chromium}from'@playwright/test';
import{makeConnectedServer}from'../../ui/diary/serve.mjs';
const build=process.env.ROTATION_BUILD_DIR?pathToFileURL(process.env.ROTATION_BUILD_DIR+'/'):new URL('../../dist/',import.meta.url);
const load=path=>import(new URL(path,build));
const{createDb}=await load('db/db.js'),{buildApp}=await load('server/app.js'),{loadConfig}=await load('config/load.js');
const{InMemorySecretStore}=await load('secret/SecretStore.js'),{DeviceSessionService}=await load('auth/device-session.js');
const{UserAccountRepository,DeviceSessionRepository,ActorRepository,AgentProfileRepository,ConversationRepository,RuntimeConfigRepository,ProviderConnectionRepository,GenerationRepository}=await load('repository/index.js');
const{ManagedMemoryService}=await load('managed-memory/service.js'),{SkillService}=await load('skills/service.js'),{packageFiles}=await load('skills/package.js');
const{RotationService}=await load('rotation/service.js'),{MemoryReviewService}=await load('rotation/review.js');
const{RuntimeRegistry}=await load('runtime/registry.js'),{OpenRouterRuntime}=await load('runtime/openrouter/runtime.js');
const seed=new URL(process.env.TEST_DATABASE_URL||'');assert.equal(seed.pathname,'/'+process.env.TEST_DATABASE_NAME);assert.match(seed.pathname,/_test$/);
const admin=new pg.Pool({connectionString:seed.href}),name='yanlan_rotation_browser_'+randomBytes(5).toString('hex')+'_test';
await admin.query('CREATE DATABASE '+pg.escapeIdentifier(name));seed.pathname='/'+name;
const pool=new pg.Pool({connectionString:seed.href}),db=createDb(pool),dir=await mkdtemp('/tmp/yanlan-rotation-browser-');let app,server,browser;
const checks=[];const check=(name,value)=>{assert.ok(value,name);checks.push(name);console.log('PASS '+name);};
try{
 await migrate(drizzle(pool),{migrationsFolder:'drizzle'});
 const user=await new UserAccountRepository(db).create({username:'fictional-rotation-browser',passwordHash:'unused'}),session=await new DeviceSessionService(new DeviceSessionRepository(db)).issue(user.id,{});
 const actor=await new ActorRepository(db).create({name:'虚构湖泊伙伴',slug:'fictional-lake'});await new AgentProfileRepository(db).upsert({agentId:actor.id,systemPrompt:'fictional',userManaged:{configuration_state:'ready'}});
 const secret=new InMemorySecretStore(randomBytes(32).toString('base64'));await secret.set('fictional','fictional-only');
 const provider=await new ProviderConnectionRepository(db).create({provider:'openai-compatible',name:'virtual',baseUrl:'https://fixture.example/v1',apiKeyCiphertext:Buffer.from(await secret.encrypt('fictional-only')),keyRef:'fictional'});
 await new RuntimeConfigRepository(db).create({agentId:actor.id,runtimeType:'openai-compatible',providerConnectionId:provider.id,model:'fictional-model',params:{},capabilities:{tools:true,context_window_mode:'manual',context_window_tokens:200000}});
 const memory=new ManagedMemoryService(db);await memory.saveSettings(actor.id,{memory:'managed',tools:{}});
 const skills=new SkillService(db),skill=(await skills.install(user.id,packageFiles([{path:'SKILL.md',data:Buffer.from('---\nname: fictional-review\ndescription: 虚构整理参考\n---\n只处理虚构资料。')}]),{type:'upload'},'fixture','127.0.0.1')).skill;await skills.grant(user.id,actor.id,skill.id,true,'fixture','127.0.0.1');
 const conv=await new ConversationRepository(db).create({agentId:actor.id,title:'新的一页'}),other=await new ConversationRepository(db).create({agentId:actor.id,title:'另一个虚构聊天'});
 const rotation=new RotationService(db,skills,memory);await rotation.save(actor.id,{conversation_id:conv.id,skill_id:skill.id,message_interval:31});
 const registry=new RuntimeRegistry().register('openai-compatible',()=>new OpenRouterRuntime({apiKey:'fictional',fetchImpl:async()=>new Response('data: '+JSON.stringify({choices:[{delta:{content:'虚构正常完成'},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}})}));
 app=buildApp({db,logger:false,config:loadConfig({NODE_ENV:'test',LOG_LEVEL:'silent',YANLAN_ATTACHMENT_DIR:dir,AVATAR_DATA_DIR:dir+'/avatars'}),secretStore:secret,runtimeRegistry:registry});await app.listen({host:'127.0.0.1',port:0});
 const call=async(method,path,payload)=>{const r=await app.inject({method,url:'/api/v1'+path,headers:{cookie:'yanlan_session='+session.token},payload});assert.ok(r.statusCode<400,r.body);return r.json();};
 const message=(await call('POST','/conversations/'+conv.id+'/messages',{content:'PRIVATE_FICTIONAL_SOURCE 仅供隔离验收'})).message;
 const gen=(await call('POST','/conversations/'+conv.id+'/generations',{message_ids:[message.id]})).generation.generation_id;
 for(let i=0;i<100&&(await new GenerationRepository(db).findById(gen)).status!=='completed';i++)await new Promise(r=>setTimeout(r,20));
 const task=await rotation.enqueue(actor.id,'manual');await pool.query("UPDATE rotation_task_v1 SET status='running' WHERE id=$1",[task.id]);await rotation.freeze(task);
 const review=new MemoryReviewService(db),existing=await memory.mutate(actor.id,'create',{section:'DAILY',title:'虚构原记忆',content:'PRIVATE_FICTIONAL_ORIGINAL',read_policy:'MANUAL'},'user:'+user.id);
 for(const kind of ['create','append','modify','delete'])await review.stage(task.id,{kind,...(kind==='create'?{}:{target_id:existing.id,target_version:existing.version}),source_ids:[message.id],payload:kind==='delete'?{}:{content:'PRIVATE_FICTIONAL_PROPOSAL '+kind,...(kind==='create'?{title:'虚构新增',section:'DAILY',read_policy:'MANUAL'}:{})}});
 for(let i=0;i<10;i++)await review.stage(task.id,{kind:'create',source_ids:[message.id],payload:{title:'虚构额外提案'+i,section:'DAILY',read_policy:'MANUAL',content:'PRIVATE_FICTIONAL_EXTRA '+i}});
 await rotation.complete(await rotation.task(task.id));
 const epochA=(await pool.query('SELECT current_epoch_id FROM conversation WHERE id=$1',[conv.id])).rows[0].current_epoch_id,sourceB=[];
 for(let i=0;i<16;i++){const m=(await call('POST','/conversations/'+other.id+'/messages',{content:'PRIVATE_FICTIONAL_B_SOURCE '+i})).message;sourceB.push(m.id);const g=(await call('POST','/conversations/'+other.id+'/generations',{message_ids:[m.id]})).generation.generation_id;for(let n=0;n<200&&(await new GenerationRepository(db).findById(g)).status!=='completed';n++)await new Promise(r=>setTimeout(r,20));assert.equal((await new GenerationRepository(db).findById(g)).status,'completed');}

 server=makeConnectedServer({backendPort:app.server.address().port});await new Promise(r=>server.listen(0,'127.0.0.1',r));const base='http://127.0.0.1:'+server.address().port;
 browser=await chromium.launch({headless:true});const context=await browser.newContext({viewport:{width:390,height:844}});await context.addCookies([{name:'yanlan_session',value:session.token,url:base,httpOnly:true,sameSite:'Strict'}]);const page=await context.newPage(),errors=[];page.on('pageerror',e=>{errors.push(e.message);console.error('FIXTURE_BROWSER_ERROR',e.message);});
 await page.goto(base);await page.locator('#yl-splash').waitFor({state:'detached'});if(!await page.locator('.home').count())await page.locator('[data-action=home]').first().click();await page.locator('.home').waitFor();
 async function tasks(){if(!await page.locator('.home').count())await page.locator('[data-action=home]').first().click();
 await page.locator('.home-carousel').evaluate(el=>{const b=el.querySelector('[data-shortcut=partners]');el.scrollTo({left:([...el.children].indexOf(b)*el.clientWidth)/3,behavior:'instant'});});
 await page.waitForFunction(()=>document.querySelector('[data-shortcut=partners]')?.getAttribute('aria-current')==='true');await page.waitForTimeout(200);await page.locator('[data-shortcut=partners]').click();
 await page.locator(`[data-action=partner][data-id="${actor.id}"]`).first().click();await page.locator('[data-action=local-tools]').click();await page.getByRole('button',{name:'上下文轮换',exact:true}).waitFor();
 }
 async function shortcut(key){if(!await page.locator('.home').count())await page.locator('[data-action=home]').first().click();await page.locator('.home-carousel').evaluate((el,key)=>{const b=el.querySelector('[data-shortcut='+key+']');el.scrollTo({left:([...el.children].indexOf(b)*el.clientWidth)/3,behavior:'instant'});},key);await page.waitForFunction(key=>document.querySelector('[data-shortcut='+key+']')?.getAttribute('aria-current')==='true',key);await page.waitForTimeout(200);await page.locator('[data-shortcut='+key+']').click();}
 await shortcut('chat');await page.locator('[data-action=conversation-actions][data-id="'+conv.id+'"]').click();await page.locator('[data-action=rename]').click();await page.getByLabel('名称',{exact:true}).fill('蓝莓灯塔');await page.getByRole('button',{name:'保存名称',exact:true}).click();await page.waitForFunction(id=>document.querySelector('[data-action=open-chat][data-id="'+id+'"]')?.textContent.includes('蓝莓灯塔'),conv.id);check('real chat rename persists the custom title',true);
 await page.reload();await page.locator('#yl-splash').waitFor({state:'detached'});await shortcut('chat');check('chat custom title survives reload',(await page.locator('[data-action=open-chat][data-id="'+conv.id+'"]').textContent()).includes('蓝莓灯塔'));await tasks();
 check('local tool rotation matches permission rows without helper copy',await page.locator('.permission-list .permission-row.rotation-task-row').count()===1&&!await page.getByText('记忆工具随记忆开关启用；模型工具总开关在其他设置中管理。',{exact:true}).count()&&!(await page.locator('.rotation-task-row').innerText()).includes('›'));
 await page.getByRole('switch',{name:'自动上下文轮换',exact:true}).waitFor();
 check('local tool auto capability is separate and initially off',await page.getByRole('switch',{name:'自动上下文轮换'}).count()===1&&!await page.getByRole('switch',{name:'自动上下文轮换'}).isChecked());
 await page.getByRole('button',{name:'上下文轮换',exact:true}).click();await page.locator('.paper-choice').filter({has:page.locator('summary',{hasText:/^绑定对话框/})}).waitFor();
 check('manual trigger and midnight prompt controls are retired',await page.getByRole('button',{name:'立即整理并轮换',exact:true}).count()===0&&await page.locator('textarea').count()===0);
 check('rotation selector preserves renamed chat title',(await page.locator('.paper-choice').filter({has:page.locator('summary',{hasText:/^绑定对话框/})}).textContent()).includes('蓝莓灯塔'));
 await page.locator('summary',{hasText:/^绑定对话框/}).click();await page.getByRole('radio',{name:new RegExp('…'+other.id.slice(-6)+'$')}).click();check('unsaved B does not change saved A',(await page.getByRole('status').first().textContent()).includes('尚未保存')&&(await rotation.config(actor.id)).conversation_id===conv.id);
 const configUrl='**/api/v1/agents/'+actor.id+'/rotation';await page.route(configUrl,route=>route.request().method()==='PUT'?route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({error:{code:'provider_error',user_message:'虚构保存失败'}})}):route.continue());
 await page.getByRole('button',{name:'保存设置',exact:true}).click();await page.getByRole('button',{name:'确认保存',exact:true}).click();await page.getByRole('status').filter({hasText:'虚构保存失败'}).waitFor();check('network save failure retains server A binding',(await rotation.config(actor.id)).conversation_id===conv.id);await page.unroute(configUrl);
 await page.getByRole('button',{name:'保存设置',exact:true}).click();await page.getByRole('button',{name:'确认保存',exact:true}).click();await page.getByRole('status').filter({hasText:'已保存'}).waitFor();await page.locator('summary',{hasText:'运行详情',exact:true}).click();check('saved B uses immutable ID suffix',(await page.locator('main').textContent()).includes(other.id.slice(-6))&&(await rotation.config(actor.id)).conversation_id===other.id);
 await page.reload();await page.locator('#yl-splash').waitFor({state:'detached'});await tasks();await page.getByRole('button',{name:'上下文轮换',exact:true}).click();await page.locator('.paper-choice').filter({has:page.locator('summary',{hasText:/^绑定对话框/})}).waitFor();check('B binding survives reload',await page.locator('.paper-choice').filter({has:page.locator('summary',{hasText:/^绑定对话框/})}).evaluate(el=>el.value)===other.id);
 for(const width of [320,390,768]){await page.setViewportSize({width,height:844});check('auto rotation details fit '+width,await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));}await page.setViewportSize({width:390,height:844});const previewDir=process.env.ROTATION_SCREENSHOTS||'/tmp/yanlan-rotation-screenshots';await mkdir(previewDir,{recursive:true});await page.screenshot({path:previewDir+'/auto-rotation-detail.png',fullPage:true});
 await tasks();const floating=await page.locator('.floating-spark').boundingBox();if(floating){await page.mouse.move(floating.x+floating.width/2,floating.y+floating.height/2);await page.mouse.down();await page.mouse.move(32,740,{steps:8});await page.mouse.up();}await page.getByRole('switch',{name:'自动上下文轮换'}).click();await page.waitForFunction(()=>!document.querySelector('.rotation-task-row input').disabled);check('switch stays on local tools without navigating',await page.getByRole('button',{name:'上下文轮换',exact:true}).count()===1&&await page.getByLabel('绑定对话框').count()===0);check('automatic switch persists backend capability',(await rotation.config(actor.id)).auto_enabled===true);
 const {getRotationRunner}=await load('server/app.js');await getRotationRunner(app).tick();const auto=(await pool.query("SELECT * FROM rotation_task_v1 WHERE mode='auto' ORDER BY created_at DESC LIMIT 1")).rows[0];check('auto task processes B and rotates only B',auto?.conversation_id===other.id&&auto.status==='completed'&&(await pool.query('SELECT current_epoch_id FROM conversation WHERE id=$1',[conv.id])).rows[0].current_epoch_id===epochA);
 await page.getByRole('button',{name:'上下文轮换',exact:true}).click();await page.locator('.paper-choice').filter({has:page.locator('summary',{hasText:/^绑定对话框/})}).waitFor();await page.getByRole('button',{name:'查看完整历史',exact:true}).click();await page.getByText('自动上下文轮换 · 整理完成',{exact:true}).waitFor();check('history includes actual auto completion',true);
 await page.locator('details').first().locator('summary').click();await page.getByRole('button',{name:'查看记忆湖泊',exact:true}).first().click();await page.locator('.lake-point').first().waitFor();
 check('four real pending kinds appear with distinct shapes and accessible targets',await page.locator('.lake-point').count()===12);
 await page.getByRole('button',{name:'下一片湖面'}).click();check('overflow proposals have a second stable, accessible lake batch',await page.locator('.lake-point').count()===2);await page.getByRole('button',{name:'上一片湖面'}).click();
 for(const width of [320,390,768,1280]){await page.setViewportSize({width,height:844});check('lake fits '+width,await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));}
 await page.setViewportSize({width:390,height:844});const before=await page.locator('.lake-point').evaluateAll(nodes=>nodes.map(n=>[n.dataset.proposalId,n.style.left,n.style.top]));await page.reload();await page.locator('#yl-splash').waitFor({state:'detached'});
 // Move Spark before opening the modal, which makes the rest of the page inert.
 const pet=await page.locator('.floating-spark').boundingBox();if(pet){await page.mouse.move(pet.x+pet.width/2,pet.y+pet.height/2);await page.mouse.down();await page.mouse.move(32,740,{steps:8});await page.mouse.up();}
 await tasks();await page.getByRole('button',{name:'上下文轮换',exact:true}).click();await page.getByRole('button',{name:/去湖泊审核/}).click();await page.locator('.lake-point').first().waitFor();check('same proposal coordinates remain stable after reload',JSON.stringify(before)===JSON.stringify(await page.locator('.lake-point').evaluateAll(nodes=>nodes.map(n=>[n.dataset.proposalId,n.style.left,n.style.top]))));
 await page.getByLabel('提案类型筛选').locator('summary').click();
 await page.getByLabel('提案类型筛选').locator('[role=radio][data-value=create]').click();
 assert.equal(await page.getByLabel('提案类型筛选').evaluate(control=>control.value),'create');await page.locator('.lake-create').first().waitFor();await page.locator('.lake-create').first().click();await page.getByRole('dialog').waitFor();

 await page.getByRole('button',{name:'编辑提案',exact:true}).click();await page.getByLabel('编辑提案正文').fill('PRIVATE_FICTIONAL_USER_EDIT');await page.getByRole('button',{name:'保存提案',exact:true}).click();await page.getByRole('dialog').getByText('PRIVATE_FICTIONAL_USER_EDIT',{exact:true}).waitFor();
 const shots=process.env.ROTATION_SCREENSHOTS||'/tmp/yanlan-rotation-screenshots';await mkdir(shots,{recursive:true});await page.screenshot({path:shots+'/lake-review.png',fullPage:true});
 await page.emulateMedia({reducedMotion:'reduce'});await page.getByRole('button',{name:'通过',exact:true}).click();await page.getByRole('dialog').waitFor({state:'detached'});check('human approval applies edited content to actual formal memory',(await memory.list(actor.id)).some(m=>m.content==='PRIVATE_FICTIONAL_USER_EDIT'));
 await page.getByLabel('提案类型筛选').locator('summary').click();
 await page.getByLabel('提案类型筛选').locator('[role=radio][data-value=delete]').click();
 assert.equal(await page.getByLabel('提案类型筛选').evaluate(control=>control.value),'delete');await page.locator('.lake-delete').waitFor();await page.locator('.lake-delete').scrollIntoViewIfNeeded();assert.ok(await page.locator('.lake-delete').evaluate(n=>{const r=n.getBoundingClientRect();return document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)===n;}),'proposal hit target remains on the button');await page.locator('.lake-delete').click();await page.getByRole('button',{name:'拒绝',exact:true}).click();await page.getByRole('dialog').waitFor({state:'detached'});check('reject leaves original formal memory intact',(await memory.get(actor.id,existing.id)).content==='PRIVATE_FICTIONAL_ORIGINAL');
 check('private proposal/source bodies never enter diagnostics or web storage',await page.evaluate(()=>!JSON.stringify(window.YanlanDiagnostics.report('day')).includes('PRIVATE_FICTIONAL')&&!JSON.stringify({...localStorage,...sessionStorage}).includes('PRIVATE_FICTIONAL')));
 check('review APIs reject anonymous access',(await fetch(base+'/api/v1/agents/'+actor.id+'/memory-review')).status===401);assert.deepEqual(errors,[]);
 console.log(JSON.stringify({passed:checks.length,mode:'actual isolated PostgreSQL/backend/browser, simulated provider only',checks},null,2));
}finally{await browser?.close();if(server){server.closeAllConnections();await new Promise(r=>server.close(r));}await app?.close();await pool.end();await admin.query('DROP DATABASE '+pg.escapeIdentifier(name));await admin.end();await rm(dir,{recursive:true,force:true});}
