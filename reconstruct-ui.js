const el = id => document.getElementById(id);
const form = el('reconstruct-form');
const log = el('reconstruct-log');
const model = el('reconstruct-model');
const status = el('reconstruct-status');
const warning = el('reconstruct-warning');
const summary = el('reconstruct-summary');
const mode = el('mode');
let worker, busy = false, abandoned = false, revision = 0;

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

function clearResult() {
  status.classList.remove('reconstruct-error');
  status.textContent = '';
  warning.hidden = true;
  summary.hidden = true;
}

model.addEventListener('change', () => {
  revision++;
  clearResult();
});
log.addEventListener('change', clearResult);
mode.addEventListener('change', () => {
  if (busy && mode.value !== 'reconstruct') abandoned = true;
});

form.addEventListener('submit', event => {
  event.preventDefault();
  if (busy || !log.files.length || mode.value !== 'reconstruct') return;
  clearResult();
  setBusy(true);
  abandoned = false;
  status.textContent = 'Preparing scan log…';
  const file = log.files[0];
  const selectedModel = model.files[0] ?? null;
  try {
    worker ??= new Worker(new URL('./reconstruct-worker.js?v=19', import.meta.url), {type:'module'});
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
        if (abandoned || mode.value !== 'reconstruct') {
          status.textContent = 'Run reconstruction again to open the result in this workspace.';
          return;
        }
        status.textContent = 'Building pallet…';
        const detail = {
          payload: JSON.stringify(data.pallet), name:file.name.replace(/\.json$/i, ''),
          accepted:false, error:'',
        };
        window.dispatchEvent(new CustomEvent('stpal-reconstruction', {detail}));
        if (!detail.accepted) {
          fail(detail.error || 'The workspace is not ready to open the pallet.');
          return;
        }
        summary.textContent = detail.count + ' boxes reconstructed · load ' + detail.height + ' cm · '
          + (detail.height + 14) + ' cm including pallet · '
          + (detail.collisions ? detail.collisions + ' boxes with overlaps' : 'no collisions');
        summary.hidden = false;
        status.textContent = 'Reconstruction complete.';
      }
    };
    worker.postMessage({log:file, model:selectedModel, key:selectedModel ? revision : 'default'});
  } catch (error) {
    fail(error.message);
  }
});
