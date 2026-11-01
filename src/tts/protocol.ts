/** Only assistant visible text is passed here. Code and quoted examples stay literal. */
export type VoiceSegment = {index:number;kind:'text'|'voice';text:string;status?:'pending'|'processing'|'ready'|'failed';id?:string;duration_ms?:number;content_url?:string};
export function parseVoice(raw:string,final=true,enabled=true,maxChars=300,maxSegments=8):{content:string;segments:VoiceSegment[]}{
 const out:VoiceSegment[]=[],open='[voice]',close='[/voice]';let text='',body='',voice=false,invalid=false,fence='',fenceSize=0,inline=0,voices=0,i=0,lineStart=true,quoted=false;const html:string[]=[];
 const push=(value:string,kind:'text'|'voice'='text')=>{if(!value)return;const last=out.at(-1);if(kind==='text'&&last?.kind==='text')last.text+=value;else out.push({index:out.length,kind,text:value,...(kind==='voice'?{status:'pending' as const}:{})});};
 const literal=(value:string)=>{if(voice)body+=value;else text+=value;};
 while(i<raw.length){
  if(lineStart){const line=raw.slice(i).split('\n',1)[0]??'';const f=/^ {0,3}(`{3,}|~{3,})/.exec(line);quoted=/^(?:\s*>| {4}|\t)/.test(line);if(f&&!voice){if(!fence){fence=f[1]![0]!;fenceSize=f[1]!.length;}else if(fence===f[1]![0]&&f[1]!.length>=fenceSize&&/^ {0,3}(?:`+|~+)\s*$/.test(line))fence='';literal(line);i+=line.length;if(raw[i]==='\n'){literal('\n');i++;}lineStart=true;continue;}lineStart=false;}
  if(raw[i]==='\n'){literal('\n');i++;lineStart=true;quoted=false;continue;}
  if(!voice&&raw.startsWith('<!--',i)){const end=raw.indexOf('-->',i+4),last=end<0?raw.length:end+3;literal(raw.slice(i,last));i=last;continue;}
  if(!voice&&raw[i]==='<'){const tag=/^<(\/?)(pre|code|blockquote)\b[^>]*>/i.exec(raw.slice(i));if(tag){if(tag[1]){if(html.at(-1)===tag[2]!.toLowerCase())html.pop();}else html.push(tag[2]!.toLowerCase());literal(tag[0]);i+=tag[0].length;continue;}}
  if(!voice&&raw[i]==='`'&&!fence&&!quoted){let n=1;while(raw[i+n]==='`')n++;if(!inline)inline=n;else if(inline===n)inline=0;literal('`'.repeat(n));i+=n;continue;}
  if(!voice&&raw[i]==='\\'&&raw[i+1]==='['){literal('\\[');i+=2;continue;}
  if(!fence&&!quoted&&!inline&&!html.length){
   if(raw.startsWith(open,i)){if(voice){invalid=true;}else{push(text);text='';voice=true;body='';invalid=false;}i+=open.length;continue;}
   if(raw.startsWith(close,i)){if(voice){const usable=enabled&&!invalid&&body.trim().length>0&&Array.from(body).length<=maxChars&&voices<maxSegments;push(body,usable?'voice':'text');if(usable)voices++;body='';voice=false;}i+=close.length;continue;}
   if(!final&&raw[i]==='['&&(open.startsWith(raw.slice(i))||close.startsWith(raw.slice(i))))break;
  }
  literal(raw[i]!);i++;
 }
 if(voice)push(body);push(text);
 return{content:out.map(s=>s.text).join(''),segments:out};
}
