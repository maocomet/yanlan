import{it,expect}from'vitest';
import{resolveContextBudget,resolveMaintenanceBudget}from'../src/context/budget.js';
import{assertMaintenanceOutput,safeMaintenanceDiagnostics}from'../src/rotation/diagnostics.js';
const base={model:'glm-5.3-flashx',baseUrl:'https://open.bigmodel.cn/api/paas/v4',params:{},capabilities:{},tools:[]};
it('raises maintenance-only official GLM output without increasing the input window or altering user configuration',()=>{
 const normal=resolveContextBudget(base),before=structuredClone(base),policy=resolveMaintenanceBudget(base);
 expect(normal.outputReserve).toBe(2048);expect(policy.budget.outputReserve).toBe(16384);expect(policy.params).toEqual({max_tokens:16384,reasoning_effort:'low'});expect(base).toEqual(before);
 expect(policy.budget.windowTokens).toBe(normal.windowTokens);expect(policy.budget.inputTokens).toBeLessThan(normal.inputTokens);
 expect(policy.budget.inputTokens+policy.budget.outputReserve+policy.budget.toolReserve+policy.budget.safetyReserve+policy.budget.noticeReserve).toBe(normal.windowTokens);
});
it('respects metadata ceilings, explicit output and small model windows; rejects known unsupported output',()=>{
 const small=resolveMaintenanceBudget({...base,contextLength:4096,rawMetadata:{max_output_tokens:1024}});expect(small.budget.outputReserve).toBe(1024);expect(small.budget.inputTokens).toBeGreaterThan(0);
 const explicit=resolveMaintenanceBudget({...base,params:{max_tokens:4096,reasoning_effort:'high'}});expect(explicit.params).toEqual({max_tokens:4096,reasoning_effort:'high'});
 expect(()=>resolveMaintenanceBudget({...base,contextLength:262144,params:{max_tokens:131073}})).toThrow();
 expect(()=>resolveMaintenanceBudget({...base,contextLength:1024,params:{max_tokens:2048}})).toThrow();
 const compatible=resolveMaintenanceBudget({...base,baseUrl:'https://reseller.example/v1',rawMetadata:{top_provider:{max_completion_tokens:4096}}});expect(compatible.params).toEqual({max_tokens:4096});
});
it('never assumes official limits/reasoning controls for a reseller or unknown model',()=>{
 for(const v of [{...base,baseUrl:'https://reseller.example/v1'},{...base,baseUrl:'https://open.bigmodel.cn:444/api/paas/v4'},{...base,baseUrl:'https://open.bigmodel.cn/api/coding/paas/v4'},{...base,model:'unknown-model'}]){const policy=resolveMaintenanceBudget(v);expect(policy.budget.outputReserve).toBe(2048);expect(policy.params).not.toHaveProperty('reasoning_effort');expect(policy.budget.maintenance?.verifiedOutputLimit).toBeNull();}
});
it('distinguishes length and usage-at-limit from stop without completion; no successful finish can excuse truncation',()=>{
 const diag=safeMaintenanceDiagnostics({output_limit:2048,rounds:[{finish_reason:'length',output_tokens:2048,reasoning_tokens:2039,body_characters:0,tool_call_count:0}]});
 expect(()=>assertMaintenanceOutput(diag,false)).toThrowError(expect.objectContaining({code:'maintenance_output_exhausted'}));
 expect(()=>assertMaintenanceOutput(diag,true)).toThrowError(expect.objectContaining({code:'maintenance_output_exhausted'}));
 diag.rounds[0]!.finish_reason=null;expect(()=>assertMaintenanceOutput(diag,false)).toThrowError(expect.objectContaining({code:'maintenance_output_exhausted'}));
 diag.rounds[0]!.finish_reason='stop';diag.rounds[0]!.output_tokens=20;
 expect(()=>assertMaintenanceOutput(diag,false)).toThrowError(expect.objectContaining({code:'maintenance_finish_missing'}));expect(()=>assertMaintenanceOutput(diag,true)).not.toThrow();
});
it('diagnostics are a bounded allowlist with no private text or untrusted finish-reason strings',()=>{
 const d=safeMaintenanceDiagnostics({secret:'private',output_limit:-1,rounds:Array.from({length:100},()=>({finish_reason:'private model text',output_tokens:-2,reasoning_tokens:'private',body_characters:4,tool_call_count:0,prompt:'private'}))});
 expect(d.rounds).toHaveLength(24);expect(d.output_limit).toBeNull();expect(d.rounds[0]).toEqual({finish_reason:'unknown',output_tokens:null,reasoning_tokens:null,body_characters:4,tool_call_count:0});expect(JSON.stringify(d)).not.toContain('private');
});

it('does not add API output parameters or reasoning controls to Claude maintenance sessions',()=>{
 const p=resolveMaintenanceBudget({runtimeType:'external',model:'claude-sonnet-4-6',params:{adapter:'claude-code'},capabilities:{},tools:[]});expect(p.params).toEqual({adapter:'claude-code'});expect(p.budget.outputReserve).toBe(2048);
});
