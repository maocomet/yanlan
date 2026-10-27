import{SseParser}from'../sse.js';
import{ChatRuntimeError}from'../errors.js';
type Obj=Record<string,unknown>;
const object=(v:unknown):Obj=>v&&typeof v==='object'&&!Array.isArray(v)?v as Obj:{};
/** Protocol conversion, not a text transcript. Tool boundaries retain native call_id references. */
export function responsesBody(chat:Obj):Obj{
 const input:Obj[]=[];
 for(const raw of chat.messages as Obj[]){
  const m=object(raw);
  if(m.role==='tool'){input.push({type:'function_call_output',call_id:m.tool_call_id,output:m.content??''});continue;}
  if(m.content){
   const content=typeof m.content==='string'?m.content:(m.content as Obj[]).map(p=>{
    if(p.type==='text')return{type:m.role==='assistant'?'output_text':'input_text',text:p.text};
    if(p.type==='image_url')return{type:'input_image',image_url:object(p.image_url).url};
    if(p.type==='file'){const f=object(p.file);return{type:'input_file',filename:f.filename,file_data:f.file_data};}
    throw new ChatRuntimeError('provider_error','Responses input type is not supported by this adapter');
   });input.push({role:m.role,content});
  }
  for(const rawCall of Array.isArray(m.tool_calls)?m.tool_calls:[]){const c=object(rawCall),f=object(c.function);input.push({type:'function_call',call_id:c.id,name:f.name,arguments:f.arguments??'{}'});}
 }
 const out:Obj={model:chat.model,input,stream:chat.stream,store:false};
 const max=chat.max_output_tokens??chat.max_completion_tokens??chat.max_tokens;if(max!==undefined)out.max_output_tokens=max;
 for(const key of ['temperature','top_p','parallel_tool_calls','reasoning','text'])if(chat[key]!==undefined)out[key]=chat[key];
 if(Array.isArray(chat.tools))out.tools=chat.tools.map(t=>({type:'function',...object(object(t).function)}));
 if(chat.tool_choice!==undefined){const c=object(chat.tool_choice);out.tool_choice=c.type==='function'?{type:'function',name:object(c.function).name}:chat.tool_choice;}
 return out;
}
function usage(v:unknown):Obj{const u=object(v);return{prompt_tokens:u.input_tokens,completion_tokens:u.output_tokens,total_tokens:u.total_tokens,prompt_tokens_details:{cached_tokens:object(u.input_tokens_details).cached_tokens},completion_tokens_details:{reasoning_tokens:object(u.output_tokens_details).reasoning_tokens}};}
function completion(v:unknown):Obj{
 const response=object(v);const limited=response.status==='incomplete'&&object(response.incomplete_details).reason==='max_output_tokens';if(response.status!=='completed'&&!limited)throw new ChatRuntimeError('provider_error','Responses generation did not complete');
 const calls:Obj[]=[],texts:string[]=[],summaries:string[]=[];
 for(const raw of Array.isArray(response.output)?response.output:[]){const item=object(raw);
  if(item.type==='function_call')calls.push({id:item.call_id,type:'function',function:{name:item.name,arguments:item.arguments}});
  if(item.type==='message')for(const p of Array.isArray(item.content)?item.content:[]){const part=object(p);if(part.type==='output_text'&&typeof part.text==='string')texts.push(part.text);}
  if(item.type==='reasoning')for(const p of Array.isArray(item.summary)?item.summary:[]){const part=object(p);if(part.type==='summary_text'&&typeof part.text==='string')summaries.push(part.text);}
 }
 return{id:response.id,choices:[{index:0,message:{role:'assistant',content:texts.join(''),...(summaries.length?{reasoning_content:summaries.join('')}:{}),...(calls.length?{tool_calls:calls}:{})},finish_reason:limited?'length':calls.length?'tool_calls':'stop'}],usage:usage(response.usage)};
}
export function responsesFetch(upstream:typeof fetch):typeof fetch{
 return async(input,init)=>{
  const body=responsesBody(JSON.parse(String(init?.body??'{}')));const url=String(input).replace(/\/chat\/completions(?:\?.*)?$/,'/responses');
  if(url===String(input))throw new ChatRuntimeError('provider_error','Responses endpoint could not be derived');
  const response=await upstream(url,{...init,body:JSON.stringify(body)});if(!response.ok)return response;
  if(response.headers.get('content-type')?.includes('application/json'))return Response.json(completion(await response.json()));
  if(!response.body)throw new ChatRuntimeError('invalid_runtime_response','Responses stream is empty');
  const reader=response.body.getReader(),parser=new SseParser(),decoder=new TextDecoder(),encoder=new TextEncoder();
  let closed=false,toolCount=0;const calls=new Map<string,{index:number;id:string;name:string;args:string}>();
  const stream=new ReadableStream<Uint8Array>({
   async start(controller){
    const emit=(delta:Obj={},finish?:string,extra:Obj={})=>controller.enqueue(encoder.encode('data: '+JSON.stringify({choices:[{index:0,delta,finish_reason:finish??null}],...extra})+'\n\n'));
    const event=(value:string)=>{
     const e=object(JSON.parse(value)),type=e.type;
     if(type==='response.output_text.delta')emit({content:e.delta});
     else if(type==='response.reasoning_summary_text.delta')emit({reasoning_content:e.delta});
     else if(type==='response.output_item.added'&&object(e.item).type==='function_call'){
      const item=object(e.item),id=String(item.id??e.output_index),call={index:toolCount++,id:String(item.call_id),name:String(item.name),args:String(item.arguments??'')};calls.set(id,call);
      emit({tool_calls:[{index:call.index,id:call.id,type:'function',function:{name:call.name,arguments:call.args}}]});
     }else if(type==='response.function_call_arguments.delta'){
      const call=calls.get(String(e.item_id??e.output_index));if(!call)throw new ChatRuntimeError('invalid_runtime_response','Responses tool arguments missing call');
      call.args+=String(e.delta??'');emit({tool_calls:[{index:call.index,function:{arguments:e.delta}}]});
     }else if(type==='response.output_item.done'&&object(e.item).type==='function_call'){
      const item=object(e.item),call=calls.get(String(item.id??e.output_index));
      if(!call)throw new ChatRuntimeError('invalid_runtime_response','Responses tool call missing start');
      const args=String(item.arguments??'');if(!args.startsWith(call.args))throw new ChatRuntimeError('invalid_runtime_response','Responses tool arguments mismatch');
      if(args.length>call.args.length)emit({tool_calls:[{index:call.index,function:{arguments:args.slice(call.args.length)}}]});
     }else if(type==='response.completed'){
      emit({},toolCount?'tool_calls':'stop',{usage:usage(object(e.response).usage)});controller.enqueue(encoder.encode('data: [DONE]\n\n'));closed=true;
     }else if(type==='response.incomplete'&&object(object(e.response).incomplete_details).reason==='max_output_tokens'){
      emit({},'length',{usage:usage(object(e.response).usage)});controller.enqueue(encoder.encode('data: [DONE]\n\n'));closed=true;
     }else if(type==='response.failed'||type==='response.incomplete'||type==='error')throw new ChatRuntimeError('provider_error','Responses generation failed or incomplete');
    };
    try{for(;;){const r=await reader.read();if(r.done){for(const f of parser.finish())event(f.data);break;}for(const f of parser.push(decoder.decode(r.value,{stream:true})))event(f.data);if(closed)break;}if(!closed)throw new ChatRuntimeError('stream_interrupted','Responses stream ended without terminal event');controller.close();}
    catch(e){controller.error(e);}finally{await reader.cancel().catch(()=>{});}
   },cancel(){return reader.cancel();}
  });return new Response(stream,{headers:{'content-type':'text/event-stream'}});
 };
}
