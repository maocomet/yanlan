import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
await build({
  absWorkingDir: fileURLToPath(new URL('.', import.meta.url)),
  entryPoints: ['physics.js','physics.css','memory/field.css'],
  outdir: '../diary/physics-assets',
  entryNames:'[name]', chunkNames:'[name]-[hash]',
  splitting:true, bundle:true, minify:true, format:'esm', target:'es2022'
});
