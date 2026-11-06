import assert from 'node:assert/strict';
import {mkdir} from 'node:fs/promises';
import {randomBytes} from 'node:crypto';
import pg from 'pg';
import {drizzle} from 'drizzle-orm/node-postgres';
import {migrate} from 'drizzle-orm/node-postgres/migrator';
import {chromium} from '@playwright/test';
import {createDb} from '../../dist/db/db.js';
import {buildApp} from '../../dist/server/app.js';
import {loadConfig} from '../../dist/config/load.js';
import {InMemorySecretStore} from '../../dist/secret/SecretStore.js';
import {UserAccountRepository,DeviceSessionRepository,ActorRepository,AgentProfileRepository,ConversationRepository,RuntimeConfigRepository} from '../../dist/repository/index.js';
import {DeviceSessionService} from '../../dist/auth/device-session.js';
import {ReadingService} from '../../dist/reading/service.js';
import {ReadingTools} from '../../dist/reading/tools.js';
import {makeConnectedServer} from '../../ui/diary/serve.mjs';
const seed=new URL(process.env.TEST_DATABASE_URL||'');assert.match(seed.pathname,/_test$/);assert.equal(seed.hostname,'127.0.0.1');
const admin=new pg.Pool({connectionString:seed.href}),name='yanlan_avatar_browser_'+randomBytes(5).toString('hex')+'_test';await admin.query('CREATE DATABASE '+pg.escapeIdentifier(name));seed.pathname='/'+name;
const pool=new pg.Pool({connectionString:seed.href}),db=createDb(pool);let app,server,browser,browserPage;const checks=[];
const pass=(name,value)=>{assert.ok(value,name);checks.push(name);console.log('PASS '+name);};
try{
 await migrate(drizzle(pool),{migrationsFolder:'drizzle'});const user=await new UserAccountRepository(db).create({username:'fictional-reading-browser',passwordHash:'unused'}),session=await new DeviceSessionService(new DeviceSessionRepository(db)).issue(user.id,{});
 const actor=await new ActorRepository(db).create({name:'虚构同行小喵',slug:'fictional-reading-browser'});await new AgentProfileRepository(db).upsert({agentId:actor.id,systemPrompt:'fictional',userManaged:{configuration_state:'ready'}});await new RuntimeConfigRepository(db).create({agentId:actor.id,runtimeType:'openrouter',model:'fictional-browser-model',capabilities:{tools:true}});const conversation=await new ConversationRepository(db).create({agentId:actor.id,title:'虚构书窗'});
 const otherActor=await new ActorRepository(db).create({name:'虚构另一位伙伴',slug:'fictional-reading-other'});const otherConversation=await new ConversationRepository(db).create({agentId:otherActor.id,title:'不属于当前伙伴的聊天'});await new AgentProfileRepository(db).upsert({agentId:otherActor.id,systemPrompt:'fictional',userManaged:{configuration_state:'ready'}});await new RuntimeConfigRepository(db).create({agentId:otherActor.id,runtimeType:'openrouter',model:'fictional-browser-model',capabilities:{tools:true}});
 const service=new ReadingService(db,true);await service.import(user.id,Buffer.from('虚构的第二本书，仅用于书架排列检查。'),'虚构小岛.txt');await service.import(user.id,Buffer.from('虚构的第三本书，仅用于书架排列检查。'),'虚构长标题的一本纸页小书.txt');const book=await service.import(user.id,Buffer.from(Array.from({length:90},(_,i)=>`第${i+1}段：仅供界面测试的虚构书页，猫猫和小喵坐在窗边。`+(i===0?'星光与纸页🌙'.repeat(240):'')).join('\n\n')),'虚构书窗.txt');
 app=buildApp({db,logger:false,config:loadConfig({NODE_ENV:'test',LOG_LEVEL:'silent',YANLAN_READING_ENABLED:'true',YANLAN_ATTACHMENT_DIR:'/tmp/yanlan-reading-browser-files',AVATAR_DATA_DIR:'/tmp/yanlan-reading-browser-avatars'}),secretStore:new InMemorySecretStore(randomBytes(32).toString('base64'))});await app.listen({host:'127.0.0.1',port:0});server=makeConnectedServer({backendPort:app.server.address().port});await new Promise(r=>server.listen(0,'127.0.0.1',r));const base='http://127.0.0.1:'+server.address().port;
 const avatarUpload=await app.inject({method:'POST',url:'/api/v1/avatar-assets',headers:{cookie:'yanlan_session='+session.token},payload:{original_name:'fictional.png',mime_type:'image/png',data_base64:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j8l8AAAAASUVORK5CYII='}});assert.equal(avatarUpload.statusCode,201);const avatarId=avatarUpload.json().avatar_asset.id;
 for(const a of [actor,otherActor]){const assigned=await app.inject({method:'PUT',url:'/api/v1/agents/'+a.id+'/avatar',headers:{cookie:'yanlan_session='+session.token},payload:{avatar_asset_id:avatarId}});assert.equal(assigned.statusCode,200);}
 browser=await chromium.launch({headless:true,args:['--no-sandbox']});const context=await browser.newContext({viewport:{width:390,height:844},reducedMotion:'reduce',hasTouch:true,isMobile:true});await context.addCookies([{name:'yanlan_session',value:session.token,url:base,httpOnly:true,sameSite:'Strict'}]);const page=await context.newPage(),errors=[];browserPage=page;page.on('pageerror',e=>errors.push(e.message));await page.goto(base);await page.locator('#app .page,#app .conversation').first().waitFor();if(!await page.locator('.home').count())await page.locator('[data-action=home]').first().click();await page.locator('.home').waitFor();await page.locator('#yl-splash').waitFor({state:'detached'});

 await service.bind(user.id,actor.id,{conversation_id:conversation.id,revision:0});
 await service.bind(user.id,otherActor.id,{conversation_id:otherConversation.id,revision:0});
 const invitation=await new ReadingTools(service).invoke('reading_start',{book_id:book.id},{user:user.id,agent:actor.id,conversation:conversation.id,operation:'fictional-avatar-invitation'});

 const paragraph=(await service.book(user.id,book.id)).chapters.flatMap(c=>c.paragraphs)[0];
 await service.annotate(user.id,book.id,{room_id:invitation.id,paragraph_id:paragraph.id,fingerprint:paragraph.fingerprint,start:0,end:5,kind:'comment',content:'虚构批注，点击选中的文字才能看到',operation_key:'fictional-click-note'});
 const task=(await pool.query('SELECT id FROM reading_task_v1 WHERE room_id=$1',[invitation.id])).rows[0].id;
 await db.transaction(tx=>service.event(tx,invitation.id,actor.id,'assistant_message','虚构共读气泡，用于双击回到阅读',{},'fictional-double-tap',task,['human'],0));

 await page.locator('.home-carousel').evaluate(el=>{const b=el.querySelector('[data-shortcut=chat]');el.scrollTo({left:([...el.children].indexOf(b)*el.clientWidth)/3,behavior:'instant'});});await page.waitForFunction(()=>document.querySelector('[data-shortcut=chat]')?.getAttribute('aria-current')==='true');await page.locator('[data-shortcut=chat]').click();await page.locator(`[data-action=open-chat][data-id="${conversation.id}"]`).click();
 await page.getByRole('button',{name:'一起读《虚构书窗》',exact:true}).click();await page.locator('.reading-reader[aria-busy=false]').waitFor();
 const root=page.locator('.reading-reader'),bubble=page.locator('.reading-chat-event.assistant .reading-bubble');
 await bubble.click();pass('single bubble tap leaves conversation visible',await root.evaluate(el=>el.classList.contains('chrome-open')));
 await page.waitForTimeout(400);await bubble.dblclick();await page.waitForFunction(()=>!document.querySelector('.reading-reader').classList.contains('chrome-open'));pass('double-tapping actual bubble returns to reading',!await bubble.isVisible());
 const mark=page.locator('.reading-mark[data-notes]').first();await mark.click();const overlay=page.getByRole('dialog',{name:'批注',exact:true});await overlay.waitFor();
 pass('only selected text opens quote and author comment',await overlay.locator('blockquote').innerText()===Array.from(paragraph.text).slice(0,5).join('')&&await overlay.locator('.reading-note-card p').innerText()==='虚构批注，点击选中的文字才能看到'&&await overlay.locator('.reading-note-author .avatar').count()===1);
 const folder='/tmp/yanlan-reading-notes-screenshots';await mkdir(folder,{recursive:true});
 // A viewport acknowledgement precedes ResizeObserver's next-frame pagination.
 // Wait for the real column geometry before tapping the resized page; otherwise
 // a center tap can still be classified with the previous desktop stride.
 const resize = async width => {await page.setViewportSize({width,height:844});await page.waitForFunction(()=>{const stage=document.querySelector('.reading-pages'),text=document.querySelector('.reading-text');return stage&&text&&Math.abs(parseFloat(text.style.columnWidth)-Math.max(1,stage.clientWidth-48))<1;});};
 for(const width of [360,390,430,1024]){await resize(width);pass('annotation bubbles fit '+width,await overlay.evaluate(el=>[...el.querySelectorAll('blockquote,article')].every(n=>{const r=n.getBoundingClientRect();return r.left>=0&&r.right<=innerWidth&&r.width>=200;})&&el.scrollWidth<=innerWidth));await page.screenshot({path:folder+'/note-'+width+'.png'});}
 await resize(390);await page.mouse.click(5,600);await overlay.waitFor({state:'detached'});pass('tap outside bubbles returns to reading without opening chat',!await root.evaluate(el=>el.classList.contains('chrome-open')));
 // A center tap on ordinary text opens discussion, not annotation detail.
 await page.mouse.click(195,600);await page.waitForFunction(()=>document.querySelector('.reading-reader').classList.contains('chrome-open'));pass('ordinary center tap still opens discussion',await page.locator('.reading-note-overlay').count()===0);
 await page.mouse.dblclick(195,600);await page.waitForFunction(()=>!document.querySelector('.reading-reader').classList.contains('chrome-open'));
 await mark.focus();await page.keyboard.press('Enter');await overlay.waitFor();await page.keyboard.press('Escape');await overlay.waitFor({state:'detached'});pass('annotation keyboard open and Escape return work',!await root.evaluate(el=>el.classList.contains('chrome-open')));
 await page.mouse.click(195,600);await page.getByRole('button',{name:'共读设置',exact:true}).click();await page.locator('.reading-popover summary',{hasText:'阅读',exact:true}).click();
 pass('new co-reading annotations default to shared visibility',await page.locator('.reading-popover').innerText().then(t=>t.includes('共读伙伴')));
 assert.deepEqual(errors,[]);pass('no paid model generations',(await pool.query('SELECT count(*)::int n FROM generation')).rows[0].n===0);console.log(JSON.stringify({checks,screenshots:folder},null,2));
}catch(e){await mkdir('/tmp/yanlan-reading-immersive-screenshots',{recursive:true});await browserPage?.screenshot({path:'/tmp/yanlan-reading-immersive-screenshots/failure.png'}).catch(()=>{});throw e;}finally{await browser?.close();if(server){server.closeAllConnections();await new Promise(r=>server.close(r));}await app?.close();await pool.end();await admin.query('DROP DATABASE '+pg.escapeIdentifier(name));await admin.end();}
