import {decodeHypotheses, encodeScanLog, MAX_LEN} from './reconstruct-core.js?v=23';

const vendor = new URL('./vendor/onnxruntime/', import.meta.url);
const defaultModel = new URL('./pallet_reconstructor_v4_rank.onnx', import.meta.url);
let runtimePromise, cachedSession, cachedKey, cachedContract;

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
    throw new Error('pallet_reconstructor_v4_rank.onnx is unavailable. Select your trained ONNX model or place it beside index.html.');
  }
  return new Uint8Array(await response.arrayBuffer());
}

function detectContract(session) {
  const {inputNames, outputNames} = session;
  const matches = (names, expected) => names.length === expected.length && expected.every(name => names.includes(name));
  if (matches(inputNames, ['x', 'mask'])) {
    if (matches(outputNames, ['preds', 'conf_logits', 'miss_logits', 'miss_centers'])) return 'rank';
    if (matches(outputNames, ['preds', 'conf_logits'])) return 'wta';
  }
  if (matches(inputNames, ['scan_features', 'mask']) && matches(outputNames, ['boxes_pred'])) return 'legacy';
  return null;
}

async function getSession(file, key) {
  if (cachedSession && cachedKey === key) return {ort:await getRuntime(), session:cachedSession, contract:cachedContract};
  phase('Loading ONNX model…');
  const bytes = await modelBytes(file);
  const ort = await getRuntime();
  const next = await ort.InferenceSession.create(bytes, {executionProviders:['wasm']});
  const contract = detectContract(next);
  if (!contract) {
    await next.release();
    throw new Error('Model contract mismatch. v4 Rank requires x and mask and outputs preds, conf_logits, miss_logits and miss_centers.');
  }
  const previous = cachedSession;
  cachedSession = next;
  cachedKey = key;
  cachedContract = contract;
  if (previous) await previous.release();
  return {ort, session:next, contract};
}

self.onmessage = async ({data:{log, model, key}}) => {
  try {
    phase('Preparing scan features…');
    const scans = encodeScanLog(JSON.parse((await log.text()).replace(/^\uFEFF/, '')));
    self.postMessage({kind:'scans', truncated:scans.truncated});
    const {ort, session, contract} = await getSession(model, key);
    phase('Running inference…');
    const features = new ort.Tensor('float32', scans.features, [1, MAX_LEN, 8]);
    const mask = new ort.Tensor('float32', scans.mask, [1, MAX_LEN]);
    let outputs, hypotheses;
    try {
      const source = contract === 'legacy' ? 'scan_features' : 'x';
      outputs = await session.run({[source]:features, mask});
      phase('Building pallet hypotheses…');
      hypotheses = decodeHypotheses(outputs, scans.types, contract);
    } finally {
      features.dispose();
      mask.dispose();
      if (outputs) for (const tensor of Object.values(outputs)) tensor.dispose();
    }
    self.postMessage({kind:'result', hypotheses});
  } catch (error) {
    self.postMessage({kind:'error', message:error.message || String(error)});
  }
};
