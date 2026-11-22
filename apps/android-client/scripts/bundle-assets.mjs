import { makeConnectedServer } from '../../../ui/diary/serve.mjs';
import { cp, mkdir, readFile, writeFile, rm, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { build } from 'esbuild';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..'), repo=path.resolve(root,'../..'), out=path.join(root,'www');
await rm(out,{recursive:true,force:true}); await mkdir(out,{recursive:true});
// Reuse the actual connected HTML composition, never the mock-only index.
const server=makeConnectedServer(); await new Promise(r=>server.listen(0,'127.0.0.1',r));
let html;
try {html=await (await fetch(`http://127.0.0.1:${server.address().port}/`)).text();}
finally {await new Promise(r=>server.close(r));}
html=html.replace(/<link rel="manifest"[^>]*>|<link rel="apple-touch-icon"[^>]*>|<script src="\/pwa\/install.js(?:\?[^"]*)?"[^>]*><\/script>/g,'')
 .replace(/\?rev=\d+/g,'').replace('<script src="/live.js"','<script src="/native.js" defer></script><script src="/live.js"');
html=html.replace('</head>',`<meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; media-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'"><link rel="stylesheet" href="/native.css"></head>`);
await writeFile(path.join(out,'index.html'),html);
const copies=[['prototypes/diary-v1/style.css','style.css'],['prototypes/diary-v1/app.js','app.js'],['prototypes/diary-v1/pencil-switch.js','pencil-switch.js'],['prototypes/diary-v1/vendor','vendor'],['prototypes/diary-v1/room.svg','room.svg'],['ui/diary/pwa/icon.svg','pwa/icon.svg'],['ui/diary/pwa/icon-192.png','pwa/icon-192.png'],['ui/diary/pwa/icon-512.png','pwa/icon-512.png'],['ui/vendor','shared/vendor'],['ui/vendor/fonts/lxgw-wenkai','fonts'],['ui/spark-demo/dist-pet/spark-pet.js','spark-pet.js'],['ui/memory-scene.js','memory.js']];
for(const f of ['richtext.js','paper-stream.js','reply-usage.js','relationship-stars.js','star-save.js','memory-layout.js','memory-sky-layout.js','memory-sky-graph.js','memory-sky-layout-worker.js'])copies.push(['ui/'+f,'shared/'+f]);
for(const f of ['voice-input.js','voice-input.css','stickers.js','stickers.css','call.js','call.css','html-artifact.js','html-artifact.css','memory-checks.js','voice.js','voice.css','reading.js','reading.css','status.js','new-messages.js','settings.js','settings.css','wakeup.js','wakeup.css','rotation.js','rotation.css','skills.js','skills.css','splash.js','splash.css','recall-panels.js','diagnostics.js','diagnostics.css','live.js','resources.js','usage.js','last-turn.js','memory.css','live.css'])copies.push(['ui/diary/'+f,f]);
for(const [src,dst]of copies){await mkdir(path.dirname(path.join(out,dst)),{recursive:true}); await cp(path.join(repo,src),path.join(out,dst),{recursive:true});}
await cp(path.join(root,'src/native.css'),path.join(out,'native.css'));
await build({entryPoints:[path.join(root,'src/native.js')],bundle:true,format:'iife',outfile:path.join(out,'native.js'),target:'chrome100',minify:false});
const files=[]; async function walk(dir){for(const e of await readdir(dir,{withFileTypes:true})){const p=path.join(dir,e.name);if(e.isDirectory())await walk(p);else files.push({path:path.relative(out,p),sha256:createHash('sha256').update(await readFile(p)).digest('hex')});}} await walk(out);
await writeFile(path.join(out,'asset-manifest.json'),JSON.stringify({commit:execFileSync('git',['rev-parse','HEAD'],{cwd:repo,encoding:'utf8'}).trim(),files},null,2));
console.log(`Bundled ${files.length} local assets. No runtime remote frontend URL.`);
