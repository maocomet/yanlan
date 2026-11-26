import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {chromium} from 'playwright';
import {makeConnectedServer} from '../../ui/diary/serve.mjs';
const server=makeConnectedServer();
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const browser=await chromium.launch({args:['--no-sandbox']});
try {
 const page=await browser.newPage();
 const origin='http://127.0.0.1:'+server.address().port;
 await page.goto(origin+'/connection-check-v2.js');
 const probability=await page.evaluate(()=>new Promise((resolve,reject)=>{
   const worker=new Worker('/call-vad-worker.js');
   const timeout=setTimeout(()=>reject(Error('Silero timeout')),20000);
   worker.onerror=()=>reject(Error('worker failed'));
   worker.onmessage=({data})=>{
     if(data.ready){worker.postMessage({samples:new Float32Array(2048),rate:48000});return;}
     clearTimeout(timeout);worker.terminate();resolve(data.probability);
   };
 }));
 assert.ok(Number.isFinite(probability) && probability<0.3);
 // Expose the capture boundary only in this isolated page, using the release implementation.
 const code=await readFile(new URL('../../ui/diary/call.js',import.meta.url),'utf8');
 await page.evaluate(source=>{globalThis.eval(source.replace('  global.YanlanCall =','  global.fixture={beginSpeechCapture,finishSpeechCapture}; global.YanlanCall ='));},code);
 const result=await page.evaluate(async()=>{
   const calls=[];
   let rejectCandidate;
   const wait=new Promise(resolve=>{rejectCandidate=resolve;});
   let plays=0;
   const audio={duration:2,currentTime:0.8,volume:1,pause(){},async play(){plays++;}};
   const session={ctx:{api:(url,options)=>{calls.push({url,id:options.body.get('candidate_id')});return wait;}},
     callId:'fixture-call',activeTurnId:'fixture-turn',playingAudio:audio,playedSegmentIndex:-1,playedCharOffset:0,
     preRollChunks:[new Float32Array(2048)],audioCtx:{sampleRate:48000},noiseFloorRms:0.005,submittingCount:0,
     statusEl:{},flushBtn:{},screen:{dataset:{}},hintEl:{}};
   fixture.beginSpeechCapture(session,performance.now(),true);
   await new Promise(resolve=>setTimeout(resolve,90));
   const gain=audio.volume,onsetRequests=calls.length;
   fixture.finishSpeechCapture(session);
   await new Promise(resolve=>setTimeout(resolve,30));
   const during=audio.volume;
   rejectCandidate({ignored:true,reason:'no_speech',turn:null});
   await new Promise(resolve=>setTimeout(resolve,30));
   return {gain,during,onsetRequests,calls,restored:audio.volume,time:audio.currentTime,plays};
 });
 assert.equal(result.gain,0.25);assert.equal(result.during,0.25);
 assert.equal(result.onsetRequests,0);assert.equal(result.calls.length,1);
 assert.equal(result.calls[0].url,'/calls/fixture-call/turns');assert.ok(result.calls[0].id);
 assert.equal(result.restored,1);assert.equal(result.time,0);assert.equal(result.plays,1);
 console.log('Chromium local Silero, 25% duck, one upload, and sentence replay passed');
} finally {await browser.close();await new Promise(resolve=>server.close(resolve));}
