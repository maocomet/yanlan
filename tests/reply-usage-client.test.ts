import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {describe,it,expect} from 'vitest';
const context={window:{} as {YanlanReplyUsage?:{format:(u:unknown)=>string}}};
runInNewContext(readFileSync(new URL('../ui/reply-usage.js',import.meta.url),'utf8'),context);
const format=context.window.YanlanReplyUsage!.format;
describe('reply usage labels',()=>{
 it('renders exactly three reported fields',()=>expect(format({input_tokens:60000,output_tokens:101,cache_read_tokens:59900,cache_creation_tokens:628})).toBe('↑60k tokens ↓101 tokens 59.9k cache read'));
 it('does not turn unknown or invalid metrics into zero',()=>expect(format({input_tokens:null,output_tokens:-1,cache_read_tokens:'10'})).toBe('↑— tokens ↓— tokens — cache read'));
 it('keeps reported zero as zero',()=>expect(format({input_tokens:0,output_tokens:0,cache_read_tokens:0})).toBe('↑0 tokens ↓0 tokens 0 cache read'));
});
