import {afterEach,describe,expect,it} from 'vitest';
import {createRequire} from 'node:module';
import {mkdtemp,mkdir,writeFile,readFile,rm,symlink,readdir} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
const require=createRequire(import.meta.url);
// Follow the real optional SDK dependency chain; do not accidentally test a dev-only glob copy.
const apiRequire=createRequire(require.resolve('@google-cloud/firestore-api'));
const gaxRequire=createRequire(apiRequire.resolve('google-gax'));
const rimrafRequire=createRequire(gaxRequire.resolve('rimraf'));
const globRequire=createRequire(rimrafRequire.resolve('glob'));
const rimraf=gaxRequire('rimraf') as {rimraf:(p:string,options?:Record<string,unknown>)=>Promise<boolean>;rimrafSync:(p:string,options?:Record<string,unknown>)=>boolean};
const glob=rimrafRequire('glob') as {glob:(p:string,options?:Record<string,unknown>)=>Promise<string[]>;globSync:(p:string,options?:Record<string,unknown>)=>string[]};
const minimatch=globRequire('minimatch') as {minimatch:(file:string,pattern:string,options?:Record<string,unknown>)=>boolean};
const roots:string[]=[];
afterEach(async()=>{for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});});
async function fixture(){const root=await mkdtemp(path.join(os.tmpdir(),'yanlan-dep-compat-'));roots.push(root);await mkdir(path.join(root,'nested'));await writeFile(path.join(root,'nested','猫.txt'),'fictional');await writeFile(path.join(root,'keep.json'),'{}');return root;}
describe('scoped SDK filesystem dependency compatibility, no credentials/network',()=>{
 it('keeps the SDK API and both CJS/ESM notification entrypoints loadable',async()=>{
  const [app,messaging]=await Promise.all([import('firebase-admin/app'),import('firebase-admin/messaging')]);
  expect(typeof app.initializeApp).toBe('function');expect(typeof messaging.getMessaging).toBe('function');
  expect(typeof require('firebase-admin/app').initializeApp).toBe('function');
  expect(typeof require('firebase-admin/messaging').getMessaging).toBe('function');
  // No initializeApp/applicationDefault/send: never discover production credentials.
 });
 it('preserves async/sync glob results and the exact option shape used by rimraf 5',async()=>{
  const root=await fixture(),options={cwd:root,absolute:true,withFileTypes:false,nodir:true};
  expect(await glob.glob('**/*.txt',options)).toEqual([path.join(root,'nested','猫.txt')]);
  expect(glob.globSync('**/*.txt',options)).toEqual([path.join(root,'nested','猫.txt')]);
  expect(await glob.glob('**/*.absent',options)).toEqual([]);
 });
 it('preserves literal removal plus explicit glob opt-in and never expands a literal bracket filename',async()=>{
  const root=await fixture();await writeFile(path.join(root,'literal[1].txt'),'fictional');await writeFile(path.join(root,'literal1.txt'),'keep');
  expect(await rimraf.rimraf(path.join(root,'literal[1].txt'))).toBe(true);
  expect(await readFile(path.join(root,'literal1.txt'),'utf8')).toBe('keep');
  expect(await rimraf.rimraf(path.join(root,'**/*.txt'),{glob:{absolute:true,withFileTypes:false}})).toBe(true);
  expect(await readFile(path.join(root,'keep.json'),'utf8')).toBe('{}');
  expect(rimraf.rimrafSync(path.join(root,'keep.*'),{glob:true})).toBe(true);
 });
 it('removes a symlink itself without traversing/deleting its target',async()=>{
  const root=await fixture(),target=await fixture();await symlink(target,path.join(root,'link'),'dir');
  expect(await rimraf.rimraf(path.join(root,'link'))).toBe(true);
  expect(await readFile(path.join(target,'nested','猫.txt'),'utf8')).toBe('fictional');
 });
 it('honors pre-aborted glob traversal and keeps files intact',async()=>{
  const root=await fixture(),controller=new AbortController();controller.abort();
  await expect(glob.glob('**/*',{cwd:root,signal:controller.signal})).rejects.toBeDefined();
  expect((await readdir(root)).sort()).toEqual(['keep.json','nested']);
 });
 it('retains Unicode, globstar and negative-match behavior under optimization level 2',()=>{
  expect(minimatch.minimatch('书房/章节/猫.txt','**/*.txt',{optimizationLevel:2})).toBe(true);
  expect(minimatch.minimatch('书房/章节/猫.json','**/*.txt',{optimizationLevel:2})).toBe(false);
  expect(minimatch.minimatch('safe/file.txt','**/../**/../**/*.json',{optimizationLevel:2})).toBe(false);
 });
});
