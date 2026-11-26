// Silero V5 from vad-web 0.0.31 and ONNX Runtime Web 1.20.1, served locally.
const base = new URL('/call-vad-v1/',self.location.href).href;
importScripts(base+'ort.wasm.min.js');
ort.env.wasm.numThreads = 1;
ort.env.wasm.wasmPaths = base;
let state = new ort.Tensor('float32', new Float32Array(256), [2,1,128]);
const rate = new ort.Tensor('int64', BigInt64Array.of(16000n), [1]);
let context = new Float32Array(64);
let pending = [];
let phase = 0;
async function start() {
  const model = await ort.InferenceSession.create(base+'silero_vad_v5.onnx',{executionProviders:['wasm']});
  self.onmessage = async ({data}) => {
    try {
      let maxProbability = 0;
      for (const sample of data.samples) {
        phase += 16000;
        if (phase >= data.rate) {
          phase -= data.rate;
          pending.push(sample);
        }
        if (pending.length !== 512) continue;
        const frame = new Float32Array(576);
        frame.set(context);
        frame.set(pending,64);
        context = frame.slice(-64);
        pending = [];
        const input = new ort.Tensor('float32',frame,[1,576]);
        const result = await model.run({input,state,sr:rate});
        state.dispose();
        state = result.stateN;
        maxProbability = Math.max(maxProbability,result.output.data[0]);
        input.dispose();
        result.output.dispose();
      }
      self.postMessage({probability:maxProbability});
    } catch { self.postMessage({failed:true}); }
  };
  self.postMessage({ready:true});
}
start().catch(()=>self.postMessage({failed:true}));
