import{it,expect}from'vitest';
import{resolveContextBudget,resolveMaintenanceBudget}from'../src/context/budget.js';
import{assertMaintenanceOutput,safeMaintenanceDiagnostics}from'../src/rotation/diagnostics.js';
const base={model:'glm-5.3-flashx',baseUrl:'https://open.bigmodel.cn/api/paas/v4',params:{},capabilities:{},tools:[]};
it('uses verified official GLM maintenance capacity without altering normal chat or user configuration',()=>{
 const normal=resolveContextBudget(base),before=structuredClone(base),policy=resolveMaintenanceBudget(base);
 expect(normal.outputReserve).toBe(2048);expect(policy.budget.outputReserve).toBe(16384);expect(policy.params).toEqual({max_tokens:16384,reasoning_effort:'low'});expect(base).toEqual(before);
 expect(normal.windowTokens).toBe(32768);expect(policy.budget.windowTokens).toBe(1000000);expect(policy.budget.source).toBe('official-model-reference');
 expect(policy.budget.inputTokens+policy.budget.outputReserve+policy.budget.toolReserve+policy.budget.safetyReserve+policy.budget.noticeReserve).toBe(policy.budget.windowTokens);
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

it('reserves bounded tool growth within the input allowance, never inventing extra model capacity',async()=>{
 const {maintenanceToolGrowthReserve}=await import('../src/context/budget.js');
 expect(maintenanceToolGrowthReserve(11288)).toBe(3763);
 expect(maintenanceToolGrowthReserve(1000000)).toBe(8192);
 expect(maintenanceToolGrowthReserve(4096)).toBe(2048);
});
it('sizes pages from serialized Unicode content and metadata rather than halving the available token estimate',async()=>{
 const {fitSkillPage}=await import('../src/skills/service.js');
 const {estimateTokens}=await import('../src/context/truncation.js');
 const chars=Array.from('猫🌙'.repeat(1100)),cost=(n:number)=>estimateTokens(JSON.stringify({text:chars.slice(0,n).join(''),resources:['references/fictional.md'],next_offset:n<chars.length?n:null}));
 expect(fitSkillPage(chars.length,4000,cost)).toBe(chars.length);
 const n=fitSkillPage(chars.length,500,cost);expect(cost(n)).toBeLessThanOrEqual(500);expect(cost(n+1)).toBeGreaterThan(500);
 expect(fitSkillPage(200,0,cost)).toBe(0);
});

it('official reference never overrides smaller metadata or explicit manual windows',()=>{
 const manual=resolveMaintenanceBudget({...base,capabilities:{context_window_mode:'manual',context_window_tokens:32768}});expect(manual.budget.windowTokens).toBe(32768);expect(manual.budget.source).toBe('explicit-configuration');
 const metadata=resolveMaintenanceBudget({...base,contextLength:65536});expect(metadata.budget.windowTokens).toBe(65536);expect(metadata.budget.source).toBe('model-metadata');
 const proxy=resolveMaintenanceBudget({...base,baseUrl:'https://reseller.example/v1'});expect(proxy.budget.windowTokens).toBe(32768);expect(proxy.budget.source).toBe('conservative-fallback');
});

it('uses verified GLM-5.2 capacity without sending unsupported low reasoning or changing explicit output',()=>{
 const v={...base,model:'glm-5.2'};const normal=resolveContextBudget(v),policy=resolveMaintenanceBudget(v);
 expect(normal.windowTokens).toBe(1000000);expect(policy.budget.windowTokens).toBe(1000000);expect(policy.budget.outputReserve).toBe(16384);expect(policy.params).not.toHaveProperty('reasoning_effort');
 expect(resolveMaintenanceBudget({...v,params:{max_tokens:4096,reasoning_effort:'high'}}).params).toEqual({max_tokens:4096,reasoning_effort:'high'});
 expect(resolveMaintenanceBudget({...v,baseUrl:'https://reseller.example/v1'}).budget.source).toBe('conservative-fallback');
});
