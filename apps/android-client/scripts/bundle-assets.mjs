import { makeConnectedServer, petAssets, vendor } from '../../../ui/diary/serve.mjs';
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
const base = new URL(`http://127.0.0.1:${server.address().port}/`);
const revision = execFileSync('git', ['rev-parse','HEAD'], {cwd:repo,encoding:'utf8'}).trim();
const pending = new Set([...petAssets, ...Array.from(vendor, name => '/shared/' + name),
  '/room.svg','/html-artifact-sandbox.html','/pwa/icon-192.png','/pwa/icon-512.png']);
function collect(reference, parent) {
  const url = new URL(reference, parent);
  if (url.protocol === 'data:' || reference.startsWith('#')) return;
  if (url.origin !== base.origin) throw new Error('Unexpected external asset ' + url.origin);
  pending.add(url.pathname);
}
try {
  let html = await (await fetch(base)).text();
  html = html.replace(/<link rel="manifest"[^>]*>|<link rel="apple-touch-icon"[^>]*>|<script src="\/pwa\/install.js(?:\?[^"]*)?"[^>]*><\/script>/g, '')
    .replace(/\?rev=[a-zA-Z0-9]+/g, '?rev=' + revision);
  for (const match of html.matchAll(/(?:src|href)="([^"#]+)"/g)) collect(match[1], base);
  const liveTag = /<script src="\/live\.js(?:\?[^"]*)?"/;
  if (!liveTag.test(html)) throw new Error('Missing connected live.js entry');
  html = html.replace(liveTag, '<script src="/native.js" defer></script>$&')
    .replace('</head>', `<meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; media-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'"><link rel="stylesheet" href="/native.css"></head>`);
  await writeFile(path.join(out,'index.html'),html);
  for (const name of pending) {
    const url = new URL(name,base);
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Missing connected asset ${name}: ${response.status}`);
    let bytes = Buffer.from(await response.arrayBuffer());
    if (name.endsWith('.css')) {
      const css = bytes.toString().replace(/\?rev=[a-zA-Z0-9]+/g,'?rev=' + revision);
      for (const match of css.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]+))\s*\)/g)) collect((match[1] ?? match[2] ?? match[3]).trim(),url);
      bytes = Buffer.from(css);
    }
    const target = path.join(out,name);
    await mkdir(path.dirname(target),{recursive:true});
    await writeFile(target,bytes);
  }
} finally { await new Promise(resolve => server.close(resolve)); }
await cp(path.join(root,'src/native.css'),path.join(out,'native.css'));
await build({entryPoints:[path.join(root,'src/native.js')],bundle:true,format:'iife',outfile:path.join(out,'native.js'),target:'chrome100',minify:false});
const files=[]; async function walk(dir){for(const e of await readdir(dir,{withFileTypes:true})){const p=path.join(dir,e.name);if(e.isDirectory())await walk(p);else files.push({path:path.relative(out,p),sha256:createHash('sha256').update(await readFile(p)).digest('hex')});}} await walk(out);
await writeFile(path.join(out,'asset-manifest.json'),JSON.stringify({commit:execFileSync('git',['rev-parse','HEAD'],{cwd:repo,encoding:'utf8'}).trim(),files},null,2));
console.log(`Bundled ${files.length} local assets. No runtime remote frontend URL.`);
