import{it,expect}from'vitest';import{ContextAssembler}from'../src/context/assembler.js';
function assembler(content='original'){
 return new ContextAssembler({agentProfile:{getByAgent:async()=>undefined},triggerSelector:{select:async()=>[{id:'u',content},{id:'next',content:'next request'}]} as never,historyBuilder:{build:async()=>[{status:'aborted',generationId:'old',messages:[{messageId:'u',role:'user',isTrigger:true,seqInGeneration:1,sourceContent:'original',content:'original [frozen old recall]',historyAfter:[{role:'assistant',toolCalls:[{toolCallId:'t',toolName:'fixture_read'}]},{role:'tool',toolCallId:'t',content:'actual old result'},{role:'assistant',toolCalls:[],content:'[Historical generation aborted]'}]}]}]}as never});
}
it('retains real interrupted tools and frozen recall when an unchanged unanswered trigger is selected again',async()=>{
 const view=await assembler().assemble({agentId:'a',conversationId:'c',excludeTriggerRounds:true,retainInterruptedTriggerHistory:true});
 expect(view.messages.map(m=>m.messageId)).toEqual(['u','next']);expect(view.messages[0]!.content).toContain('frozen old recall');expect(JSON.stringify(view.messages[0]!.historyAfter)).toContain('actual old result');
});
it('does not reuse interrupted results after editing the trigger or rebuilding a turn',async()=>{
 for(const [instance,retain]of [[assembler('edited'),true],[assembler(),false]]as const){const view=await instance.assemble({agentId:'a',conversationId:'c',excludeTriggerRounds:true,retainInterruptedTriggerHistory:retain});expect(JSON.stringify(view)).not.toContain('actual old result');expect(JSON.stringify(view)).not.toContain('frozen old recall');}
});
