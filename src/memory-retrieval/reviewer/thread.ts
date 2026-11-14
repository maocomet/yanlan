import { parentPort } from 'node:worker_threads';
import { runRecallScoringExperiment } from '../scoring-experiment/experiment.js';
import type { ExperimentInput } from '../scoring-experiment/types.js';
parentPort?.once('message',(input:ExperimentInput)=>{try{parentPort!.postMessage(runRecallScoringExperiment(input));}catch{parentPort!.postMessage({status:'failed',errorCode:'shadow_unavailable'});}});
