import {decodePrediction, encodeScanLog, MAX_LEN} from './reconstruct-core.js?v=19';

const vendor = new URL('./vendor/onnxruntime/', import.meta.url);
const defaultModel = new URL('./pallet_reconstructor.onnx', import.meta.url);
let runtimePromise, cachedSession, cachedKey;

function phase(message) {
  self.postMessage({kind:'phase', message});
}

async function getRuntime() {
  if (!runtimePromise) {
    runtimePromise = import(new URL('ort.wasm.min.js', vendor).href).then(ort => {
      ort.env.wasm.numThreads = 1;
      // .js also serves as a module on local Python HTTP servers that map .mjs to text/plain.
      ort.env.wasm.wasmPaths = {
        mjs:new URL('ort-wasm-simd-threaded.js', vendor).href,
        wasm:new URL('ort-wasm-simd-threaded.wasm', vendor).href,
      };
      return ort;
    }).catch(error => {
      runtimePromise = undefined;
      throw new Error('ONNX Runtime Web could not load. ' + error.message);
    });
  }
  return runtimePromise;
}

async function modelBytes(file) {
  if (file) return new Uint8Array(await file.arrayBuffer());
  const response = await fetch(defaultModel, {cache:'no-cache'});
  if (!response.ok) {
    throw new Error('pallet_reconstructor.onnx is unavailable. Select your trained ONNX model or place it beside index.html.');
  }
  return new Uint8Array(await response.arrayBuffer());
}

async function getSession(file, key) {
  if (cachedSession && cachedKey === key) return {ort:await getRuntime(), session:cachedSession};
  phase('Loading ONNX model…');
  const bytes = await modelBytes(file);
  const ort = await getRuntime();
  const next = await ort.InferenceSession.create(bytes, {executionProviders:['wasm']});
  if (next.inputNames.length !== 2 || !next.inputNames.includes('scan_features') || !next.inputNames.includes('mask')
      || next.outputNames.length !== 1 || next.outputNames[0] !== 'boxes_pred') {
    await next.release();
    throw new Error('Model contract mismatch. Expected inputs scan_features and mask and output boxes_pred.');
  }
  const previous = cachedSession;
  cachedSession = next;
  cachedKey = key;
  if (previous) await previous.release();
  return {ort, session:next};
}

self.onmessage = async ({data:{log, model, key}}) => {
  try {
    phase('Preparing scan features…');
    const scans = encodeScanLog(JSON.parse((await log.text()).replace(/^\uFEFF/, '')));
    self.postMessage({kind:'scans', truncated:scans.truncated});
    const {ort, session} = await getSession(model, key);
    phase('Running inference…');
    const features = new ort.Tensor('float32', scans.features, [1, MAX_LEN, 8]);
    const mask = new ort.Tensor('float32', scans.mask, [1, MAX_LEN]);
    let tensor;
    try {
      const result = await session.run({scan_features:features, mask});
      tensor = result.boxes_pred;
      phase('Building pallet…');
      const pallet = decodePrediction(tensor, scans.types);
      self.postMessage({kind:'result', pallet});
    } finally {
      features.dispose();
      mask.dispose();
      tensor?.dispose();
    }
  } catch (error) {
    self.postMessage({kind:'error', message:error.message || String(error)});
  }
};
