import {estimateTokens} from './truncation.js';
/** A fail-closed heuristic, not a provider tokenizer. Never includes binary payloads in the text estimate. */
export function assertWireBudget(messages:Array<Record<string,unknown>>,budget?:number):void {
 if(budget===undefined)return;
 const cost=(v:unknown):number=>{
  if(typeof v==='string')return estimateTokens(v);
  if(Array.isArray(v))return v.reduce((n,x)=>n+cost(x),0);
  if(v&&typeof v==='object'){const o=v as Record<string,unknown>;
   if(o.type==='image_url')return 2048;
   if(o.type==='file'||o.type==='input_audio')return 4096;
   return Object.values(o).reduce<number>((n,x)=>n+cost(x),0);
  }return 0;
 };
 if(cost(messages)>budget)throw new Error('context_budget_exceeded: tool/history input exceeds the frozen model input budget; stored originals remain available');
}
