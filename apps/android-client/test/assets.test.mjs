import {test} from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import path from 'node:path';import crypto from 'node:crypto';
const www=new URL('../www/',import.meta.url);
test('APK uses connected local UI, no remote URL or PWA registration',()=>{const cfg=JSON.parse(fs.readFileSync(new URL('../capacitor.config.json',import.meta.url)));assert.equal(cfg.server.url,undefined);const html=fs.readFileSync(new URL('index.html',www),'utf8');for(const f of ['native.js','live.js','resources.js','memory.js','app.js','spark-pet.js'])assert.ok(html.includes(f));assert.ok(!html.includes('pwa/install.js'));assert.ok(!html.includes('独立交互原型'));assert.ok(html.indexOf('native.js')<html.indexOf('/live.js'));});
test('all HTML/CSS references and manifest hashes exist locally',()=>{const manifest=JSON.parse(fs.readFileSync(new URL('asset-manifest.json',www)));for(const f of manifest.files){const b=fs.readFileSync(new URL(f.path,www));assert.equal(crypto.createHash('sha256').update(b).digest('hex'),f.sha256);if(/\.(html|css)$/.test(f.path)){for(const m of b.toString().replace(/url\("data:[^"]*"\)/g,'').matchAll(f.path.endsWith(".html") ? /(?:src|href)="([^"#]+)"/g : /url\(['"]?([^)'"\s]+)['"]?\)/g)){const u=(m[1]||m[2]).split('?')[0];if(/^(data:|blob:|#)/.test(u))continue;assert.ok(!/^https?:/.test(u),u);const p=u.startsWith('/')?new URL(u.slice(1),www):new URL(path.posix.join(path.posix.dirname(f.path),u),www);assert.ok(fs.existsSync(p),`${f.path}: ${u}`);}}}});

test('offline bundle includes each selectable pet action, worker and isolated preview',()=>{
 const catalog=fs.readFileSync(new URL('../../../ui/diary/composer-pet.js',import.meta.url),'utf8');
 const assets=Array.from(catalog.matchAll(/"(\/pets\/[^"]+)"/g),match=>match[1].slice(1));
 assert.ok(assets.length>=16);
 for(const name of [...assets,'viewport.js','composer-pet.css','html-artifact-sandbox.html','shared/memory-sky-layout-worker.js']){
  assert.ok(fs.statSync(new URL(name,www)).size>0,name);
 }
});
