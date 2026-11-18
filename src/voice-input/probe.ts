import {spawn} from 'node:child_process';
/** Local, fixed executable/args only; no URL, shell, demuxer network or user-supplied pathname. */
export async function probeRecordedAudio(file:string):Promise<{mime:string;seconds:number}|undefined>{
 return new Promise(resolve=>{
  const child=spawn(process.env.YANLAN_FFPROBE_PATH??'ffprobe',['-v','error','-protocol_whitelist','file,pipe','-format_whitelist','matroska,webm,mov,wav,mp3,ogg','-max_alloc','16777216','-show_entries','format=format_name,duration:stream=codec_type:packet=pts_time,duration_time','-of','json',file],{stdio:['ignore','pipe','ignore']});
  let size=0,done=false;const chunks:Buffer[]=[];
  const finish=(v?:{mime:string;seconds:number})=>{if(done)return;done=true;clearTimeout(timer);child.kill('SIGKILL');resolve(v);};
  const timer=setTimeout(()=>finish(),5000);
  child.on('error',()=>finish());child.stdout.on('data',(b:Buffer)=>{size+=b.length;if(size>4*1024*1024)finish();else chunks.push(b);});
  child.on('close',code=>{if(code!==0)return finish();try{
   const d=JSON.parse(Buffer.concat(chunks).toString()) as {format?:{format_name?:string;duration?:string};streams?:{codec_type:string}[];packets?:{pts_time?:string;duration_time?:string}[]};
   if(!d.streams?.length||d.streams.some(s=>s.codec_type!=='audio'))return finish();
   let seconds=Number(d.format?.duration)||0;for(const p of d.packets??[])seconds=Math.max(seconds,(Number(p.pts_time)||0)+(Number(p.duration_time)||0));
   const format=d.format?.format_name??'',mime=format.includes('webm')?'audio/webm':format.includes('mp4')?'audio/mp4':format==='ogg'?'audio/ogg':format==='wav'?'audio/wav':format==='mp3'?'audio/mpeg':undefined;
   if(!mime||!Number.isFinite(seconds)||seconds<0.35||seconds>60)return finish();finish({mime,seconds});
  }catch{finish();}});
 });
}
