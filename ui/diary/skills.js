/* Skill documents stay in the authenticated page only: no storage, execution or raw HTML rendering. */
(() => {
 'use strict';
 const el=(tag,text,cls)=>{const n=document.createElement(tag);if(text!==undefined)n.textContent=text;if(cls)n.className=cls;return n;};
 const button=(text,run,cls='quiet')=>{const b=el('button',text,cls);b.type='button';b.onclick=run;return b;};
 const note=root=>{const n=el('p','','inline-status');n.setAttribute('role','status');root.append(n);return n;};
 const enc=encodeURIComponent;
 const checked=(value,label)=>{const input=document.createElement('input');input.type='checkbox';input.checked=value;input.setAttribute('aria-label',label);return input;};
 async function busy(control,status,run){if(control.disabled)return;control.disabled=true;status.textContent='正在保存…';try{await run();status.textContent='已保存';}catch(error){status.textContent=error.message||'操作未完成，请重新读取核对';}finally{if(control.isConnected)control.disabled=false;}}
 async function library(root,host){
  root.replaceChildren(el('p','正在读取 Skill 库…','fineprint'));
  const data=await host.api('/skills');if(!root.isConnected)return;
  root.replaceChildren();root.classList.add('paper-settings');
  const importer=window.YanlanSettings.fold(root,'导入 Skill',!data.skills?.length),method=window.YanlanSettings.choice(importer,'导入方式',[['github','GitHub 链接'],['file','本地文件']],'github');
  const form=el('form',undefined,'form skill-import'),label=el('label','公开 GitHub 链接'),input=el('input');input.type='url';input.placeholder='仓库、Skill 目录或 SKILL.md 链接';input.required=true;input.setAttribute('aria-label','公开 GitHub Skill 链接');label.append(input);form.append(label);
  const submit=el('button','从 GitHub 导入','primary');submit.type='submit';form.append(submit);form.noValidate=true;importer.append(form);
  const upload=el('label','＋ 上传 SKILL.md / ZIP','avatar-upload skill-upload'),file=el('input');file.type='file';file.accept='.md,.zip';file.setAttribute('aria-label','上传 Skill 文件');upload.append(file);importer.append(upload);const paintImport=()=>{form.hidden=method.value!=='github';upload.hidden=method.value!=='file';};method.onchange=paintImport;paintImport();
  const status=note(root);
  form.onsubmit=e=>{e.preventDefault();void busy(submit,status,async()=>{const result=await host.api('/skills/import/github',{method:'POST',body:{url:input.value.trim()}});if(root.isConnected){await library(root,host);host.ui.notice(result.duplicate?'相同内容已在库中，原授权和状态保持不变':'已导入；请为需要的伙伴授权');}});};
  file.onchange=()=>{const selected=file.files[0];if(!selected)return;void busy(file,status,async()=>{if(selected.size>10*1024*1024)throw Error('上传包不能超过 10 MiB');const body=new FormData();body.append('file',selected);const result=await host.api('/skills/import/upload',{method:'POST',body});if(root.isConnected){await library(root,host);host.ui.notice(result.duplicate?'相同内容已存在，未改变授权':'Skill 已导入，尚未授权给伙伴');}});};
  const list=el('section',undefined,'skill-list');list.setAttribute('aria-label','Skill 库');root.append(list);
  if(!data.skills?.length)list.append(el('p','还没有 Skill','fineprint'));
  for(const skill of data.skills||[]){
   const row=el('div',undefined,'row skill-row'),main=button('',()=>host.ui.go('skill-detail',{sid:skill.id}),'row-main');
   const body=el('span',undefined,'row-body');body.append(el('strong',skill.name),el('small',skill.enabled?'已启用':'已停用'));main.append(body);
   const wheel=el('div',undefined,'archive-wheel skill-wheel');wheel.setAttribute('role','group');wheel.setAttribute('aria-label',skill.name+'的 Skill 操作');
   for(const [label,value]of [['启用',true],['禁用',false],['删除','delete']]){
    const b=button(label,()=>{if(value==='delete'&&root.closest('.anchored-body')&&!confirm('删除这项 Skill 及其授权？'))return;void busy(b,status,async()=>{await host.api('/skills/'+enc(skill.id),{method:value==='delete'?'DELETE':'PATCH',...(value==='delete'?{}:{body:{enabled:value}})});if(root.isConnected)await library(root,host);});},value==='delete'?'danger':'quiet');
    b.setAttribute('aria-label',label+' '+skill.name);if(value!=='delete')b.setAttribute('aria-pressed',String(skill.enabled===value));wheel.append(b);
   }
   row.append(main,wheel);list.append(row);
  }
 }
 async function partner(root,agentId,host){
  root.replaceChildren(el('p','正在读取伙伴授权…','fineprint'));
  const data=await host.api('/agents/'+enc(agentId)+'/skills');if(!root.isConnected)return;
  root.replaceChildren();root.classList.add('paper-settings');
  const status=note(root);
  if(!data.skills?.length)root.append(el('p','请先到设置中导入 Skill','fineprint'));
  for(const skill of data.skills||[]){
   const row=el('div',undefined,'row skill-row'),main=button('',()=>host.ui.go('skill-detail',{sid:skill.id}),'row-main'),body=el('span',undefined,'row-body');body.append(el('strong',skill.name),el('small',skill.enabled?skill.description:'全局已停用'));main.append(body);
   const label=el('label',undefined,'switch'),toggle=checked(!!skill.granted,skill.name+'的伙伴授权');toggle.disabled=!skill.enabled;label.append(el('span','允许 '+skill.name,'skill-grant-label'),toggle);
   toggle.onchange=()=>{const next=toggle.checked;toggle.disabled=true;status.textContent='正在保存…';void host.api('/agents/'+enc(agentId)+'/skills/'+enc(skill.id),{method:'PUT',body:{enabled:next}}).then(()=>{if(status.isConnected)status.textContent='已保存';},error=>{toggle.checked=!next;window.YanlanPencilSwitch?.sync(toggle);if(status.isConnected)status.textContent=error.message;}).finally(()=>{if(toggle.isConnected)toggle.disabled=!skill.enabled;});};row.append(main,label);root.append(row);
  }
  window.YanlanPencilSwitch?.enhance(root);
 }
 async function detail(root,id,host){
  root.replaceChildren(el('p','正在读取 Skill…','fineprint'));
  const {skill}=await host.api('/skills/'+enc(id));if(!root.isConnected)return;
  root.replaceChildren(el('h2',skill.name),el('p',skill.description,'fineprint'));root.classList.add('paper-settings');const metadata=window.YanlanSettings.fold(root,'文件信息');metadata.append(el('p','版本 '+skill.version.slice(0,12)+' · '+(skill.enabled?'已启用':'已停用'),'fineprint'));
  if(skill.source?.type==='github'){
   try{const u=new URL(skill.source.url);if(u.protocol==='https:'&&u.hostname==='github.com'){const a=el('a','查看原始公开仓库');a.href=u.href;a.target='_blank';a.rel='noreferrer noopener';metadata.append(a);}}catch{/* Never expose arbitrary stored URLs. */}
  }
  const status=note(root),pre=el('pre','','skill-document');pre.setAttribute('aria-label','Skill 文档内容');root.append(pre);
  const resources=el('div',undefined,'skill-resources');resources.setAttribute('aria-label','Skill 文件');root.insertBefore(resources,pre);
  let readSequence=0;
  async function read(path){const sequence=++readSequence;status.textContent='正在读取…';try{const result=await host.api('/skills/'+enc(id)+'/resource?path='+enc(path));if(root.isConnected&&sequence===readSequence){pre.textContent=result.text;pre.setAttribute('aria-label',path+' 文档内容');status.textContent='';}}catch(error){if(status.isConnected&&sequence===readSequence)status.textContent=error.message;}}
  const readable=(skill.manifest||[]).filter(f=>f.readable),pick=window.YanlanSettings.choice(resources,'阅读文件',readable.map(f=>[f.path,f.path]),'SKILL.md');pick.onchange=()=>void read(pick.value);
  for(const f of (skill.manifest||[]).filter(f=>!f.readable))metadata.append(el('small',f.path+' · 仅保存'));
  await read('SKILL.md');
 }
 window.YanlanSkills={library,partner,detail};
})();
