import { Worker } from 'node:worker_threads';
import type { ExperimentInput } from '../scoring-experiment/types.js';
import type { ShadowOutcome } from '../scoring-experiment/experiment.js';
/** Offline reference harness only. Production uses scorePagedCorpus, not a corpus-sized
 * Worker payload. No business deadline/64MB cap; explicit cancellation still terminates it. */
export function scoreInWorker(input:ExperimentInput,signal:AbortSignal):Promise<ShadowOutcome>{return new Promise(resolve=>{
 const worker=new Worker(new URL('./thread.js',import.meta.url));
 let done=false;const finish=(result:ShadowOutcome)=>{if(done)return;done=true;signal.removeEventListener('abort',abort);void worker.terminate();resolve(result);};
 const abort=()=>finish({status:'failed',errorCode:'shadow_unavailable'});
 worker.once('message',finish);worker.once('error',()=>finish({status:'failed',errorCode:'shadow_unavailable'}));worker.once('exit',()=>finish({status:'failed',errorCode:'shadow_unavailable'}));signal.addEventListener('abort',abort,{once:true});if(signal.aborted)abort();else worker.postMessage(input);
});}
