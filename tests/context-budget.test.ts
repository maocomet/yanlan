import{it,expect}from'vitest';
import{resolveContextBudget}from'../src/context/budget.js';
import{truncateContext}from'../src/context/truncation.js';
import{fitAttachmentMessages}from'../src/context/attachment-reference.js';
it('uses discovered model window and output/tool/safety reserves; unknown models remain explicit fallbacks',()=>{
 const b=resolveContextBudget({contextLength:32768,params:{max_tokens:4096},capabilities:{context_window_mode:'auto',context_window_tokens:900000},tools:[]});expect(b.source).toBe('model-metadata');expect(b.windowTokens).toBe(32768);expect(b.outputReserve).toBe(4096);expect(b.inputTokens+b.outputReserve+b.safetyReserve+b.toolReserve+b.noticeReserve).toBe(b.windowTokens);
 expect(resolveContextBudget({params:{},capabilities:{},tools:[]}).source).toBe('conservative-fallback');expect(()=>resolveContextBudget({contextLength:1024,params:{max_tokens:2048},capabilities:{},tools:[]})).toThrow();
});
it('drops an entire oversized causal unit rather than keeping an orphaned assistant reply',()=>{
 const result=truncateContext({systemPrompt:'',historyRounds:[[{messageId:'u',role:'user',content:'x'.repeat(1000)},{messageId:'a',role:'assistant',content:'short answer'}]],triggers:[{messageId:'next',role:'user',content:'next'}],tokenBudget:20});expect(result.messages.map(m=>m.messageId)).toEqual(['next']);expect(result.droppedHistoryCount).toBe(2);
});
it('keeps full attachment text when it fits; otherwise freezes a truthful reference and original extracted text',()=>{
 const p={type:'derived_text' as const,attachmentId:'fictional-file',source:'text_file' as const,text:'fictional '.repeat(1000),filename:'fictional.html',processing_mode:'derived_text' as const};const message={messageId:'u',role:'user' as const,content:'edit',parts:[p]};
 expect(fitAttachmentMessages([message],'source-gen',10000)[0]!.parts![0]).toMatchObject({text:p.text});
 const part=fitAttachmentMessages([message],'source-gen',100)[0]!.parts![0];expect(part?.type).toBe('derived_text');if(part?.type!=='derived_text')throw Error('expected text');expect(part.text).toContain('content is omitted');expect(part.sourceText).toBe(p.text);expect(part.text).not.toContain(p.text);expect(part.metadata?.source_generation_id).toBe('source-gen');
});

it('manual override wins, unknown fallback is marked, and Claude Code uses its independently sourced base window',()=>{
 const manual=resolveContextBudget({contextLength:8192,params:{},capabilities:{context_window_mode:'manual',context_window_tokens:131072},tools:[]});expect(manual.windowTokens).toBe(131072);expect(manual.source).toBe('explicit-configuration');
 const cli=resolveContextBudget({runtimeType:'external',model:'claude-sonnet-4-5-20250929',params:{adapter:'claude-code'},capabilities:{},tools:Array.from({length:30},(_,i)=>({name:'fictional_'+i,description:'x'.repeat(1000)}))});expect(cli.windowTokens).toBe(200000);expect(cli.source).toBe('claude-model-reference');expect(cli.toolCount).toBe(30);
 const unknown=resolveContextBudget({runtimeType:'external',model:'unverified-alias',params:{adapter:'claude-code'},capabilities:{},tools:[]});expect(unknown.source).toBe('conservative-fallback');expect(unknown.warning).toContain('并非已验证');
 expect(()=>resolveContextBudget({params:{},capabilities:{context_window_mode:'manual',context_window_tokens:-1},tools:[]})).toThrow();
 expect(()=>resolveContextBudget({params:{},capabilities:{max_tools:1},tools:[{name:'one'},{name:'two'}]})).toThrow();
});

it('recognizes GLM-5.2 only at its verified official standard endpoint, preserving manual and discovered overrides',()=>{
 const base={model:'glm-5.2',baseUrl:'https://open.bigmodel.cn/api/paas/v4',params:{},capabilities:{},tools:[]};
 expect(resolveContextBudget(base)).toMatchObject({windowTokens:1000000,source:'official-model-reference',outputReserve:2048});
 expect(resolveContextBudget({...base,contextLength:65536})).toMatchObject({windowTokens:65536,source:'model-metadata'});
 expect(resolveContextBudget({...base,capabilities:{context_window_mode:'manual',context_window_tokens:32768}})).toMatchObject({windowTokens:32768,source:'explicit-configuration'});
 for(const url of ['https://reseller.example/v1','https://open.bigmodel.cn/api/coding/paas/v4','http://open.bigmodel.cn/api/paas/v4','https://open.bigmodel.cn:444/api/paas/v4','https://open.bigmodel.cn/api/paas/v4?key=fictional'])expect(resolveContextBudget({...base,baseUrl:url}).source).toBe('conservative-fallback');
});

it('uses the native Opus 5.5 1M window only for its exact Claude Code model id',()=>{
 const input={runtimeType:'external',model:'claude-opus-5-5',params:{adapter:'claude-code'},capabilities:{},tools:[]};
 expect(resolveContextBudget(input)).toMatchObject({windowTokens:1000000,source:'claude-model-reference'});
 expect(resolveContextBudget({...input,capabilities:{context_window_mode:'manual',context_window_tokens:65536}})).toMatchObject({windowTokens:65536,source:'explicit-configuration'});
 expect(resolveContextBudget({...input,model:'opus'}).source).toBe('conservative-fallback');
 expect(resolveContextBudget({...input,runtimeType:'openai-compatible'}).source).toBe('conservative-fallback');
 expect(resolveContextBudget({...input,contextLength:131072})).toMatchObject({windowTokens:131072,source:'model-metadata'});
 expect(()=>resolveContextBudget({...input,capabilities:{context_window_mode:'manual',context_window_tokens:2000000}})).toThrow();
});
