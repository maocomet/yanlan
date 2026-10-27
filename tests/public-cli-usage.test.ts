import {describe,it,expect} from 'vitest';
import {publicResultUsage} from '../src/cc-worker/public-usage.js';
import {normalizeDeepSeekUsage} from '../src/runtime/deepseek/usage.js';
describe('public usage only',()=>{
 it('keeps reported input output cache-hit and no private/creation fields',()=>{expect(publicResultUsage({input_tokens:60,output_tokens:101,cache_read_input_tokens:59900,cache_creation_input_tokens:628,secret:'fictional'})).toEqual({input_tokens:60588,output_tokens:101,cache_read_tokens:59900,derived_fields:["input_tokens"],accuracy:'official'});});
 it('does not invent counts from absent or invalid usage',()=>{for(const x of [null,{},'opaque',{input_tokens:-1,output_tokens:Infinity}])expect(publicResultUsage(x)).toBeUndefined();expect(publicResultUsage({input_tokens:0})?.input_tokens).toBe(0);});
 it('supports DeepSeek official cache-hit field and legacy nested field',()=>{expect(normalizeDeepSeekUsage({prompt_cache_hit_tokens:0,prompt_tokens_details:{cached_tokens:5}}).cacheReadTokens).toBe(0);expect(normalizeDeepSeekUsage({prompt_cache_hit_tokens:50}).cacheReadTokens).toBe(50);expect(normalizeDeepSeekUsage({prompt_tokens_details:{cached_tokens:5}}).cacheReadTokens).toBe(5);});
});

it('derives full Claude input only from complete official counters, never fabricates missing cache writes',()=>{
 expect(publicResultUsage({input_tokens:10,cache_read_input_tokens:39743,cache_creation_input_tokens:1210})?.input_tokens).toBe(40963);
 expect(publicResultUsage({input_tokens:10,cache_read_input_tokens:39743})?.input_tokens).toBe(10);
 expect(publicResultUsage({input_tokens:10,cache_read_input_tokens:0,cache_creation_input_tokens:210})?.input_tokens).toBe(220);
 expect(publicResultUsage({input_tokens:Number.MAX_SAFE_INTEGER,cache_read_input_tokens:1,cache_creation_input_tokens:0})?.derived_fields).toBeUndefined();
});
