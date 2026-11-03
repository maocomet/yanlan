import { publicProviderFetch } from '../network/public-fetch.js';
import { estimateTokens } from '../context/truncation.js';
export class EmbeddingError extends Error {
  constructor(readonly code:string){super(code);}
}
export interface EmbeddingSelection {connection_id:string;model:string;dimensions?:number}
export interface EmbeddingResult {vector:number[];tokens:number|null}
export function validateVector(value:unknown,dimensions?:number):number[]{
  if(!Array.isArray(value)||!value.length||value.length>16000||value.some(n=>typeof n!=='number'||!Number.isFinite(n)||Math.abs(n)>3.4e38)||value.every(n=>n===0)||(dimensions!==undefined&&value.length!==dimensions))throw new EmbeddingError('embedding_invalid_vector');
  return value as number[];
}
/** No retries, redirects, hidden model fallback, provider error text or credentials in thrown errors. */
export async function embed(input:{baseUrl:string;key:string;selection:EmbeddingSelection;text:string;signal?:AbortSignal},fetcher:typeof fetch=publicProviderFetch):Promise<EmbeddingResult>{
  if(!input.text.trim()||estimateTokens(input.text)>8192)throw new EmbeddingError('embedding_input_limit');
  const signal=AbortSignal.any([AbortSignal.timeout(4000),...(input.signal?[input.signal]:[])]);
  try{
    const response=await fetcher(input.baseUrl.replace(/\/+$/,'')+'/embeddings',{method:'POST',redirect:'error',signal,headers:{authorization:'Bearer '+input.key,'content-type':'application/json'},body:JSON.stringify({model:input.selection.model,input:input.text,encoding_format:'float',...(input.selection.dimensions?{dimensions:input.selection.dimensions}:{})})});
    if(!response.ok){await response.body?.cancel();throw new EmbeddingError('embedding_http_'+response.status);}
    if(!response.body)throw new EmbeddingError('embedding_invalid_response');
    const reader=response.body.getReader();const chunks:Uint8Array[]=[];let size=0;
    for(;;){const{done,value}=await reader.read();if(done)break;size+=value.length;if(size>512000){await reader.cancel();throw new EmbeddingError('embedding_response_limit');}chunks.push(value);}
    const raw=JSON.parse(Buffer.concat(chunks).toString('utf8')) as {data?:{embedding?:unknown;index?:number}[];usage?:{total_tokens?:unknown}};
    if(raw.data?.length!==1||raw.data[0]?.index!==0)throw new EmbeddingError('embedding_invalid_response');
    const tokens=raw.usage?.total_tokens;
    return{vector:validateVector(raw.data[0]?.embedding,input.selection.dimensions),tokens:typeof tokens==='number'&&Number.isSafeInteger(tokens)&&tokens>=0?tokens:null};
  }catch(e){if(e instanceof EmbeddingError)throw e;throw new EmbeddingError(signal.aborted?'embedding_timeout_or_cancelled':'embedding_transport_error');}
}
