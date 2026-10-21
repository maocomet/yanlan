import { ChatRuntimeError } from './errors.js';
/** Same Generation/tool loop for either HTTP response shape. Never retry an ambiguous network failure. */
export function chatTransport(upstream:typeof fetch,params:Record<string,unknown>={}):typeof fetch {
 return async(input,init)=>{
  const original=JSON.parse(String(init?.body??'{}')) as Record<string,unknown>;
  if(!Array.isArray(original.messages))return upstream(input,init);
  const body={...original};
  if(params.stream===false){body.stream=false;delete body.stream_options;}
  let response=await upstream(input,{...init,body:JSON.stringify(body)});
  if(body.stream===true&&params.allow_non_stream_fallback!==false&&[400,422].includes(response.status)){
   // A concrete parameter rejection has not produced a completion or executed a tool.
   const rejection=(await response.clone().text()).slice(0,16000);
   if(/stream(?:ing)?/i.test(rejection)&&/(?:not supported|unsupported|does not support|not available|不支持)/i.test(rejection)){
    init?.signal?.throwIfAborted();body.stream=false;delete body.stream_options;
    response=await upstream(input,{...init,body:JSON.stringify(body)});
   }
  }
  if(original.stream!==true||!response.ok||!response.headers.get('content-type')?.includes('application/json'))return response;
  const converted=new ReadableStream<Uint8Array>({async start(controller){try{
   const data=await response.json() as {id?:string;error?:unknown;choices?:Array<{index?:number;message?:Record<string,unknown>;finish_reason?:string}>;usage?:unknown};
   init?.signal?.throwIfAborted();
   if(data.error||!data.choices?.length)throw new ChatRuntimeError('invalid_runtime_response','Provider JSON response has no valid completion');
   const chunks=data.choices.map((choice,index)=>({id:data.id,choices:[{index:choice.index??index,delta:{...choice.message,tool_calls:Array.isArray(choice.message?.tool_calls)?choice.message.tool_calls.map((call,i)=>({...call,index:i})):undefined},finish_reason:choice.finish_reason??'stop'}]}));
   if(data.usage)chunks.push({id:data.id,choices:[],usage:data.usage} as unknown as typeof chunks[number]);
   controller.enqueue(new TextEncoder().encode(chunks.map(c=>'data: '+JSON.stringify(c)+'\n\n').join('')+'data: [DONE]\n\n'));controller.close();
  }catch(error){controller.error(error);}},cancel(){return response.body?.cancel();}});
  return new Response(converted,{headers:{'content-type':'text/event-stream'}});
 };
}
