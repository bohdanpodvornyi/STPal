import {fitJob, photoPanel} from './photo-ui.js?v=24';
import {PALLET} from './reconstruct-core.js?v=24';

const el = id => document.getElementById(id);
const form = el('reconstruct-form');
const log = el('reconstruct-log');
const model = el('reconstruct-model');
const status = el('reconstruct-status');
const warning = el('reconstruct-warning');
const summary = el('reconstruct-summary');
const controls = el('reconstruct-results');
const head = el('reconstruct-head');
const geometry = el('reconstruct-geometry');
const heat = el('reconstruct-heat');
const depth = el('reconstruct-heat-depth');
const peak = el('reconstruct-peak');
const mode = el('mode');

let worker, busy = false, modelRevision = 0, result = null, pendingDisplay = false;
const settled = new WeakMap();
const photos = new WeakMap();
const settleJob = fitJob();
const photo = photoPanel(() => result?.hypotheses, (hypothesis, fit) => {
  photos.set(hypothesis,fit);
  head.value = String(result.hypotheses.indexOf(hypothesis));
  geometry.value = 'photo';
  showHypothesis(true);
});
const selected = () => result?.hypotheses[Number(head.value)];

function setBusy(value) {
  busy = value;
  form.setAttribute('aria-busy', String(value));
  for (const input of [log, model, el('reconstruct-run')]) input.disabled = value;
  el('reconstruct-progress').hidden = !value;
}

function fail(message) {
  setBusy(false);
  status.textContent = message;
  status.classList.add('reconstruct-error');
}

function updateHeat() {
  const hypothesis = selected();
  const candidates = hypothesis?.missingCandidates ?? [];
  const visible = mode.value === 'reconstruct' && heat.checked && candidates.length > 0;
  heat.disabled = !candidates.length;
  depth.disabled = !visible;
  peak.hidden = !visible;
  if (visible) {
    const {afterScan, probability} = candidates[0];
    peak.textContent = 'Top zone after scan #' + (afterScan + 1) + ' · ' + (probability * 100).toFixed(1) + '%';
  }
  const zones = visible ? candidates.slice(0, Number(depth.value)) : [];
  const mirror = geometry.value === 'photo' && photos.get(hypothesis)?.mirror;
  window.palletScene?.setReconstructionHeat(mirror ? zones.map(zone => ({
    ...zone, center:zone.center.map((v,axis) => mirror & (1 << axis) ? PALLET[axis]-v : v),
  })) : zones);
}

function clearResult() {
  settleJob.cancel();
  photo.close();
  el('photo-error').hidden = true;
  el('photo-result').hidden = true;
  if (geometry.value === 'photo') geometry.value = 'raw';
  result = null;
  pendingDisplay = false;
  status.classList.remove('reconstruct-error');
  status.textContent = '';
  warning.hidden = true;
  summary.hidden = true;
  controls.hidden = true;
  heat.checked = false;
  updateHeat();
}

function showHypothesis(fit = false) {
  const hypothesis = selected();
  if (!hypothesis || mode.value !== 'reconstruct') return;
  settleJob.cancel();
  const fitted = photos.get(hypothesis);
  const option = el('photo-option');
  option.hidden = option.disabled = !fitted;
  if (!fitted && geometry.value === 'photo') geometry.value = 'settled';
  const isPhoto = geometry.value === 'photo';
  const isSettled = geometry.value === 'settled';
  if (isSettled && !settled.has(hypothesis)) {
    status.classList.remove('reconstruct-error');
    status.textContent = 'Finding stable positions…';
    summary.hidden = true;
    el('photo-result').hidden = true;
    window.palletScene?.setReconstructionHeat([]);
    settleJob.run({task:'settle',head:hypothesis},layout=>{
      settled.set(hypothesis,layout);
      showHypothesis(fit);
    },fail);
    return;
  }
  const layout = isPhoto ? fitted : isSettled ? settled.get(hypothesis) : null;
  const boxes = layout?.boxes ?? hypothesis.boxes;
  const detail = {
    payload:JSON.stringify({pallet_dims:PALLET, boxes}), name:result.name,
    fit, accepted:false, error:'',
  };
  window.dispatchEvent(new CustomEvent('stpal-reconstruction', {detail}));
  if (!detail.accepted) {
    fail(detail.error || 'The workspace is not ready to open the pallet.');
    return;
  }
  pendingDisplay = false;
  controls.hidden = false;
  summary.textContent = detail.count + ' boxes reconstructed · load ' + detail.height + ' cm · '
    + (detail.height + PALLET[2]) + ' cm including pallet · '
    + (detail.collisions ? detail.collisions + ' boxes with overlaps' : 'no collisions');
  if (layout?.weak) summary.textContent += ' · Check support under ' + layout.weak + ' box(es).';
  summary.hidden = false;
  const photoResult = el('photo-result');
  photoResult.hidden = !fitted;
  if (fitted) {
    photoResult.textContent = fitted.side + ' · ' + fitted.aligned + ' of ' + fitted.total
      + ' visible faces within 5 cm in projection. '
      + (fitted.usedBaseline ? 'Settled layout retained.' : fitted.baselineAligned + ' matched before fitting.')
      + (fitted.heightError>5 ? ' Load height differs from your measurement by '+fitted.heightError+' cm.' : '')
      + (isPhoto ? '' : ' Select Photo fit to view.');
  }
  status.classList.remove('reconstruct-error');
  status.textContent = 'Reconstruction complete.';
  updateHeat();
}

function run() {
  if (busy || !log.files.length || mode.value !== 'reconstruct') return;
  if (result) {
    if (pendingDisplay) showHypothesis(true);
    return;
  }
  clearResult();
  setBusy(true);
  status.textContent = 'Preparing scan log…';
  const file = log.files[0];
  const selectedModel = model.files[0] ?? null;
  try {
    worker ??= new Worker(new URL('./reconstruct-worker.js?v=24', import.meta.url), {type:'module'});
    worker.onerror = event => {
      worker.terminate();
      worker = undefined;
      fail(event.message || 'The reconstruction worker failed to start.');
    };
    worker.onmessage = ({data}) => {
      if (data.kind === 'phase') {
        status.textContent = data.message;
      } else if (data.kind === 'scans') {
        warning.hidden = !data.truncated;
        warning.textContent = data.truncated
          ? 'Used the first 200 scans. Omitted ' + data.truncated + ' additional scan(s).' : '';
      } else if (data.kind === 'error') {
        fail(data.message);
      } else if (data.kind === 'result') {
        setBusy(false);
        result = {hypotheses:data.hypotheses, name:file.name.replace(/\.json$/i, '')};
        pendingDisplay = true;
        head.replaceChildren(...data.hypotheses.map(({confidence}, index) =>
          new Option('Hypothesis ' + (index + 1) + ' (' + (confidence * 100).toFixed(1) + '%)', index)));
        head.value = '0';
        if (mode.value === 'reconstruct') {
          status.textContent = 'Building pallet…';
          showHypothesis(true);
        } else {
          status.textContent = 'Reconstruction ready.';
        }
      }
    };
    worker.postMessage({log:file, model:selectedModel, key:selectedModel ? modelRevision : 'default'});
  } catch (error) {
    fail(error.message);
  }
}

model.addEventListener('change', () => {
  modelRevision++;
  clearResult();
  run();
});
log.addEventListener('change', () => {
  clearResult();
  run();
});
mode.addEventListener('change', () => {
  if (mode.value !== 'reconstruct') {
    photo.close();
    if (geometry.value === 'settled' && selected() && !settled.has(selected())) pendingDisplay = true;
    settleJob.cancel();
    heat.checked = false;
    updateHeat();
  } else if (pendingDisplay) {
    queueMicrotask(() => showHypothesis(true));
  }
});
head.addEventListener('change', () => {
  if (photos.has(selected())) geometry.value = 'photo';
  showHypothesis();
});
geometry.addEventListener('change', () => showHypothesis());
heat.addEventListener('change', updateHeat);
depth.addEventListener('change', updateHeat);
form.addEventListener('submit', event => {
  event.preventDefault();
  run();
});
