import { chmodSync, mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { readGate7EReceipt, runGate7ETransport, validateGate7EReceiptLines } from '../scripts/gate7-e-transport.mjs';

const nonce = '0123456789abcdef0123456789abcdef';
const a = JSON.stringify({ phase:'A',ok:true,model_invocations:0,services:true,health:true,ready:true,workerIdle:true,version:true,dbIdle:true,testConnected:true,promptContract:{ok:true},fixtureExact:true,refreshExact:true,resolverExact:true,runtimeExact:true,tools:3,echo:1,unknown:0 });
const cleanup = JSON.stringify({ phase:'cleanup',done:true,model_invocations:0 });
const header = JSON.stringify({ receipt_version:1,nonce,mode:'dry-run' });
const footer = JSON.stringify({ receipt_end:true,exit_code:0 });

function fakeRunner(directory: string) {
  const path = join(directory, 'runner.mjs');
  writeFileSync(path, `let s='';for await(const c of process.stdin)s+=c;JSON.parse(s);process.stdout.write(${JSON.stringify(`${a}\n${cleanup}\n`)});`);
  return path;
}

describe('Gate 7 E atomic receipt transport', () => {
  it('recovers summaries from receipt when stdout is discarded and never records prompt', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'gate7-e-'));
    const output = new Writable({ write(_chunk, _encoding, done) { done(); } });
    const result = await runGate7ETransport({ input:Readable.from([`${JSON.stringify({mode:'dry-run'})}\n`]),output,nonce,runnerPath:fakeRunner(directory),receiptDir:directory });
    const metadata=statSync(result.finalPath);
    const receipt = await readGate7EReceipt(result.finalPath,{nonce,mode:'dry-run',exitCode:0},{expectedUid:metadata.uid,expectedMode:metadata.mode&0o777});
    expect(receipt.summaries.map((entry) => entry.phase)).toEqual(['A','cleanup']);
    expect(readFileSync(result.finalPath,'utf8')).not.toContain('private prompt');
  });

  it('keeps an execute prompt only in the runner stdin and out of the receipt', async () => {
    const directory=mkdtempSync(join(tmpdir(),'gate7-e-'));
    const runner=join(directory,'runner.mjs');
    writeFileSync(runner,`let s='';for await(const c of process.stdin)s+=c;JSON.parse(s);process.stdout.write(${JSON.stringify(`${a}\n${JSON.stringify({phase:'B',success:true,model_invocations:1})}\n${JSON.stringify({phase:'cleanup',done:true,model_invocations:1})}\n`)});`);
    const privatePrompt='PRIVATE_PROMPT_SENTINEL';
    const result=await runGate7ETransport({input:Readable.from([`${JSON.stringify({mode:'execute',prompt:privatePrompt})}\n`]),output:new Writable({write(_c,_e,d){d();}}),nonce,runnerPath:runner,receiptDir:directory});
    expect(readFileSync(result.finalPath,'utf8')).not.toContain(privatePrompt);
    const metadata=statSync(result.finalPath);
    const receipt=await readGate7EReceipt(result.finalPath,{nonce,mode:'execute',exitCode:0},{expectedUid:metadata.uid,expectedMode:metadata.mode&0o777});
    expect(receipt.summaries.map((entry)=>entry.phase)).toEqual(['A','B','cleanup']);
  });

  it.each([
    [[header,a,a,cleanup,footer],'invalid_receipt_order'],
    [[header,a,footer],'invalid_receipt_lines'],
    [[JSON.stringify({receipt_version:1,nonce:'f'.repeat(32),mode:'dry-run'}),a,cleanup,footer],'invalid_receipt_header'],
    [[header,a,cleanup,JSON.stringify({receipt_end:true,exit_code:1})],'invalid_receipt_footer'],
  ])('rejects duplicate, missing cleanup, wrong nonce, and wrong exit', (lines,error) => {
    expect(() => validateGate7EReceiptLines(lines,{nonce,mode:'dry-run',exitCode:0})).toThrow(error);
  });

  it('rejects truncated, oversized, unsafe-mode, and stale receipts', async () => {
    const directory=mkdtempSync(join(tmpdir(),'gate7-e-')),path=join(directory,'r.jsonl');
    writeFileSync(path,`${header}\n${a}\n${cleanup}\n${footer}`);chmodSync(path,0o600);
    const platformMode=statSync(path).mode&0o777;
    await expect(readGate7EReceipt(path,{nonce,mode:'dry-run',exitCode:0},{expectedUid:statSync(path).uid,expectedMode:platformMode})).rejects.toThrow('truncated_receipt');
    writeFileSync(path,'x'.repeat(17*1024));await expect(readGate7EReceipt(path,{nonce,mode:'dry-run',exitCode:0},{expectedUid:statSync(path).uid,expectedMode:platformMode})).rejects.toThrow('invalid_receipt_size');
    writeFileSync(path,`${header}\n${a}\n${cleanup}\n${footer}\n`);chmodSync(path,0o644);await expect(readGate7EReceipt(path,{nonce,mode:'dry-run',exitCode:0},{expectedUid:statSync(path).uid})).rejects.toThrow('unsafe_receipt_permissions');
    chmodSync(path,0o600);utimesSync(path,new Date(0),new Date(0));await expect(readGate7EReceipt(path,{nonce,mode:'dry-run',exitCode:0},{expectedUid:statSync(path).uid,expectedMode:statSync(path).mode&0o777,now:Date.now()})).rejects.toThrow('stale_receipt');
  });

  it('does not use a shell or interpolate stdin into argv', () => {
    const source=readFileSync(new URL('../scripts/gate7-e-transport.mjs',import.meta.url),'utf8');
    expect(source).toContain("shell: false");
    expect(source).toContain("child.stdin.end");
    expect(source).not.toMatch(/prompt.*process\.argv/iu);
  });

  it('accepts the bounded crash summary without accepting extra top-level fields', () => {
    const crash = JSON.stringify({ phase:'A',ok:true,model_invocations:0,crash:{scenario:'worker',pidChanged:true,serviceReady:true} });
    expect(validateGate7EReceiptLines([header,crash,cleanup,footer],{nonce,mode:'dry-run',exitCode:0}).summaries[0]).toHaveProperty('crash');
    const unsafe = JSON.stringify({ phase:'A',ok:true,model_invocations:0,crash:{scenario:'worker'},secret:'forbidden' });
    expect(() => validateGate7EReceiptLines([header,unsafe,cleanup,footer],{nonce,mode:'dry-run',exitCode:0})).toThrow('invalid_summary_schema');
  });

  it('keeps the independent reader constrained to the fixed receipt directory', () => {
    const source=readFileSync(new URL('../scripts/gate7-e-receipt-reader.mjs',import.meta.url),'utf8');
    expect(source).toContain('/tmp/gate7-e-receipts/');
    expect(source).not.toContain('const path = process.argv');
  });
});
