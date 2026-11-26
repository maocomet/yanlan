import {expect,it} from 'vitest';
import {SseParser} from '../src/runtime/sse.js';
import {validateIssues} from '../src/memory-checkup/inspector.js';
it('preserves individual SSE events even when every CRLF is split across chunks',()=>{
 const parser=new SseParser();
 const wire=': keepalive\r\n\r\ndata: first\r\n\r\ndata: second\r\n\r\ndata: [DONE]\r\n\r\n';
 expect([...wire].flatMap(c=>parser.push(c)).concat(parser.finish()).map(f=>f.data)).toEqual(['first','second','[DONE]']);
});
it('accepts a single JSON code block, while rejecting prose and unselected IDs',()=>{
 expect(validateIssues('```json\n{"todo_memory_ids":[]}\n```',[],[])).toEqual([]);
 expect(()=>validateIssues('prefix {"todo_memory_ids":[]}',[],[])).toThrow('inspector_invalid_json');
 expect(()=>validateIssues('{"todo_memory_ids":["unknown"]}',[],[])).toThrow('inspector_unknown_candidate');
 expect(()=>validateIssues('{"todo_memory_ids":[1]}',[],[])).toThrow('inspector_invalid_id_type');
});
