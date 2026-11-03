import{it,expect}from'vitest';
import{resolve}from'node:path';
import{captureDiagnostic,describeDiagnostic,safeDiagnostic,DIAGNOSTIC_REASONS}from'../src/errors/diagnostic.js';
import{AppError}from'../src/errors/AppError.js';
it('recognizes controlled business reasons, not arbitrary messages, payloads or causes',()=>{
 const e=new AppError('invalid_state',{message:'需要先为伙伴开启新记忆系统',cause:{code:'ECONNRESET',message:'PRIVATE bearer SECRET'}});
 const d=captureDiagnostic(e,'a'.repeat(40));expect(d).toMatchObject({reason:'rotation_memory_disabled',release:'a'.repeat(40),errorType:'AppError',originCodes:['invalid_state','ECONNRESET']});expect(describeDiagnostic(d)?.summary).toContain('尚未开启记忆');expect(JSON.stringify(d)).not.toMatch(/PRIVATE|SECRET|bearer/);
 expect(captureDiagnostic(new AppError('invalid_state',{message:'PRIVATE user text'})).reason).toBeUndefined();
 for(const [key,value]of Object.entries(DIAGNOSTIC_REASONS))expect(captureDiagnostic(new AppError('invalid_state',{message:value[0]})).reason).toBe(key);
});
it('keeps only actual repository frame locations, never raw stacks or absolute private paths',()=>{
 const e=new Error('PRIVATE_CHAT');e.stack=`Error: PRIVATE_CHAT\n at file (/tmp/PRIVATE_FILE.js:8:1)\n at validate (${resolve('src/rotation/service.ts')}:36:1)`;
 const d=captureDiagnostic(e);expect(d.frames).toEqual(['src/rotation/service.ts:36:1']);expect(JSON.stringify(d)).not.toMatch(/PRIVATE|workspaces|\/tmp/);
 expect(safeDiagnostic({version:1,reason:'PRIVATE',release:'SECRET',frames:['../../SECRET:1:1','src/../SECRET.ts:1:1'],originCodes:['SECRET', '42501'],message:'PRIVATE',stack:'SECRET'})).toEqual({version:1,frames:[],originCodes:['42501']});
});
it('maps compiled repository frames back to TypeScript source when a map is available',()=>{
 const e=new Error('PRIVATE');e.stack=`Error: PRIVATE\n at check (${resolve('dist/rotation/service.js')}:1:1)`;
 expect(captureDiagnostic(e).frames?.[0]).toMatch(/^src\/rotation\/service\.ts:\d+:\d+$/);
});

it('diagnostic capture failure never replaces the original application failure',()=>{
 const error=new Error('PRIVATE');Object.defineProperty(error,'stack',{get(){throw new Error('PRIVATE');}});expect(captureDiagnostic(error)).toEqual({version:1});
});
