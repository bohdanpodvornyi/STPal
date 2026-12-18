import {DEFAULT_SCAN, PATTERNS, planScan, preparePallet, scanCsv, scanJson} from './scan-core.js?v=24';

const el = id => document.getElementById(id);
const on = (id, event, callback) => el(id).addEventListener(event, callback);
const text = (id, value) => { el(id).textContent = value; };
const form = el('scan-settings');
const rows = el('scan-rows');
const status = message => text('scan-status', message);
const scene = () => window.palletScene;

function numberField(name, label, min = 0, max = 600, step = '.01', value = DEFAULT_SCAN[name]) {
  return '<label>' + label + '<input required type="number" name="' + name + '" min="' + min
    + '" max="' + max + '" step="' + step + '" value="' + value + '"></label>';
}
function rangeField(title, min, max) {
  return '<div class="scan-time-pair"><span>' + title + '</span>'
    + numberField(min, 'Min') + numberField(max, 'Max') + '</div>';
}

el('scan-time-controls').innerHTML = rangeField('Between scans (s)', 'scanMin', 'scanMax')
  + rangeField('Around a corner (s)', 'cornerMin', 'cornerMax')
  + numberField('secondsPerMeter', 'Movement time per meter (s)', 0, 60)
  + numberField('retryChance', 'Retry probability (%)', 0, 100)
  + rangeField('Retry delay (s)', 'retryMin', 'retryMax')
  + rangeField('Covered label delay (s)', 'hiddenMin', 'hiddenMax')
  + numberField('tolerance', 'Row and column tolerance (cm)', 0, 100);
el('scan-pause-controls').innerHTML = numberField('pauseCount', 'Number of long pauses', 1, 3, 1, 2)
  + rangeField('Long pause (s)', 'pauseMin', 'pauseMax');

const option = (value, label) => new Option(label, value);
for (const [pattern, name] of Object.entries(PATTERNS)) {
  el('scan-pattern').add(option(pattern, name));
  const label = document.createElement('label');
  label.className = 'check-row';
  const check = document.createElement('input');
  check.type = 'checkbox';
  check.name = 'pattern';
  check.value = pattern;
  check.checked = true;
  label.append(check, name);
  el('scan-allowed').append(label);
}
el('scan-pattern').add(option('random-pallet', 'Random for whole pallet'));
el('scan-pattern').add(option('random-side', 'Random per side'));

function refreshSettings() {
  const probabilistic = form.elements.skipMode.value === 'probability';
  form.elements.skip.max = probabilistic ? '100' : '10000';
  form.elements.skip.step = probabilistic ? '.01' : '1';
  if (+form.elements.skip.value > +form.elements.skip.max) form.elements.skip.value = form.elements.skip.max;
  el('scan-skip-label').firstElementChild.textContent = probabilistic ? 'Skip probability (%)' : 'Skip count';
  el('scan-clock').hidden = form.elements.timeFormat.value !== 'clock';
  form.elements.clock.required = !el('scan-clock').hidden;
  el('scan-pause-controls').hidden = !el('scan-staged').checked;
  for (const input of el('scan-pause-controls').querySelectorAll('input')) input.disabled = !el('scan-staged').checked;
}

function readSettings() {
  if (!form.checkValidity()) throw new Error('Review the scan settings and timing values.');
  const result = {...DEFAULT_SCAN};
  for (const [key, value] of new FormData(form)) {
    if (Object.hasOwn(result, key)) result[key] = typeof result[key] === 'number' ? Number(value) : value;
  }
  if (!el('scan-staged').checked) result.pauseCount = 0;
  for (const [lo, hi] of [['scanMin','scanMax'],['cornerMin','cornerMax'],['retryMin','retryMax'],
    ['hiddenMin','hiddenMax'],['pauseMin','pauseMax']]) {
    if (result[lo] > result[hi]) throw new Error('Each timing minimum must be at most its maximum.');
  }
  return result;
}

class ScannerSound {
  constructor() {
    this.context = null;
    this.gain = null;
    this.custom = null;
    this.project = null;
    this.projectFile = null;
    this.projectSound = null;
    this.projectReady = false;
    this.pendingBeep = false;
    this.muted = false;
    this.last = -Infinity;
    this.revision = 0;
  }
  setup() {
    if (!this.context) {
      this.context = new AudioContext();
      this.gain = this.context.createGain();
      this.gain.connect(this.context.destination);
    }
    this.volume();
  }
  preloadProject() {
    this.projectFile ??= fetch(new URL('./scan.wav', import.meta.url), {cache:'no-cache'}).then(response =>
      response.ok ? response.arrayBuffer() : null).catch(() => null);
    return this.projectFile;
  }
  loadProject() {
    this.projectSound ??= this.preloadProject().then(bytes =>
      bytes ? this.context.decodeAudioData(bytes) : null).catch(() => null).then(buffer => {
        this.project = buffer;
        this.projectReady = true;
        if (!this.custom && !el('scan-sound').files.length) text('scan-sound-name', this.projectName());
      });
    return this.projectSound;
  }
  projectName() {
    return this.project ? 'Project sound (scan.wav)' : 'Standard scanner beep';
  }
  async unlock() {
    this.setup();
    await Promise.all([this.context.resume(), this.custom ? undefined : this.loadProject()]);
  }
  volume() {
    if (this.gain) this.gain.gain.value = this.muted ? 0 : Number(el('scan-volume').value) / 100;
  }
  beep() {
    if (!this.context || this.context.state !== 'running' || this.muted || !+el('scan-volume').value) return;
    if (!this.custom && !this.projectReady) {
      if (!this.pendingBeep) {
        this.pendingBeep = true;
        this.loadProject().then(() => {
          this.pendingBeep = false;
          this.beep();
        });
      }
      return;
    }
    const time = this.context.currentTime;
    if (time - this.last < .035) return;
    this.last = time;
    const buffer = this.custom ?? this.project;
    if (buffer) {
      const source = this.context.createBufferSource();
      source.buffer = buffer;
      source.connect(this.gain);
      source.onended = () => source.disconnect();
      const speed = Number(el('scan-speed').value);
      source.start(time, 0, Math.min(buffer.duration, speed >= 5 ? .18 : 1));
      return;
    }
    const tone = this.context.createOscillator(), envelope = this.context.createGain();
    tone.frequency.value = 2400;
    envelope.gain.setValueAtTime(0, time);
    envelope.gain.linearRampToValueAtTime(.42, time + .004);
    envelope.gain.setValueAtTime(.42, time + .063);
    envelope.gain.linearRampToValueAtTime(0, time + .08);
    tone.connect(envelope).connect(this.gain);
    tone.onended = () => { tone.disconnect(); envelope.disconnect(); };
    tone.start(time);
    tone.stop(time + .08);
  }
  reset() {
    this.revision++;
    this.custom = null;
    el('scan-sound').value = '';
    text('scan-sound-name', this.projectSound ? this.projectName() : 'Project sound (scan.wav)');
    if (this.context) this.loadProject();
  }
  async load(file) {
    if (!file) return;
    const revision = ++this.revision;
    try {
      this.setup();
      const buffer = await this.context.decodeAudioData(await file.arrayBuffer());
      if (revision !== this.revision) return;
      this.custom = buffer;
      text('scan-sound-name', file.name);
    } catch {
      if (revision !== this.revision) return;
      this.reset();
      await this.loadProject();
      if (revision + 1 === this.revision) {
        text('scan-sound-name', 'Audio could not be decoded. Using ' + this.projectName() + '.');
      }
    }
  }
}

const sound = new ScannerSound();
on('mode', 'change', () => {
  if (el('mode').value === 'scan') sound.preloadProject();
});
on('scan-volume', 'input', () => sound.volume());
on('scan-sound', 'change', () => sound.load(el('scan-sound').files[0]));
on('scan-sound-reset', 'click', () => sound.reset());
on('scan-mute', 'click', () => {
  sound.muted = !sound.muted;
  el('scan-mute').setAttribute('aria-pressed', String(sound.muted));
  text('scan-mute', sound.muted ? 'Unmute' : 'Mute');
  sound.volume();
});

class Playback {
  constructor() {
    this.document = null;
    this.geometry = null;
    this.active = false;
    this.plan = null;
    this.count = 0;
    this.elapsed = 0;
    this.running = false;
    this.request = 0;
    this.lastSide = null;
    this.lastFrame = null;
    this.selectedRow = null;
    this.tick = this.tick.bind(this);
  }
  load(encoded) {
    const next = encoded ? JSON.parse(encoded) : null;
    const geometry = next?.data;
    const key = geometry ? JSON.stringify(geometry) + next.filename : null;
    if (key === this.geometry) return;
    this.geometry = key;
    this.document = next;
    this.active = Boolean(next);
    this.prepared = next ? preparePallet(next.data) : [];
    scene()?.setScanFaces(next ? this.prepared.map(box => [box.id, box.face]) : null);
    this.reset(true);
  }
  refresh() {
    const total = this.plan?.rows.length ?? 0;
    const finished = this.plan && this.count === total;
    el('scan-progress').max = total || 1;
    el('scan-progress').value = this.count;
    text('scan-count', this.count + ' / ' + total);
    text('scan-start', this.running ? 'Pause' : finished ? 'Start again' : this.elapsed ? 'Resume' : 'Start');
    el('scan-step').disabled = this.running || !this.active || Boolean(finished);
    el('scan-start').disabled = !this.active;
    el('scan-instant').disabled = !this.active;
    for (const id of ['csv', 'json', 'extended']) el('scan-export-' + id).disabled = !this.plan;
  }
  reset(clearPlan) {
    cancelAnimationFrame(this.request);
    this.request = 0;
    this.running = false;
    this.lastFrame = null;
    this.lastSide = null;
    this.elapsed = 0;
    this.count = 0;
    this.selectedRow = null;
    if (clearPlan) this.plan = null;
    rows.replaceChildren();
    scene()?.clearScan();
    this.refresh();
    status(this.active ? (this.document.data.boxes.length ? 'Ready to simulate.' : 'Import or build a pallet with boxes.') : '');
    if (this.plan) this.describe();
  }
  describe() {
    if (!this.plan) return;
    const {hidden, missed, rows: entries} = this.plan;
    status((entries.length ? 'Start: ' + this.plan.start.toLowerCase() + ' · ' + this.plan.direction
      : 'No boxes to scan.') + ' · ' + hidden.length + ' covered · ' + missed.length + ' missed');
  }
  ensurePlan() {
    if (!this.active) return false;
    if (!this.plan) {
      try {
        this.plan = planScan(this.prepared, this.document.filename, readSettings());
        this.describe();
        this.refresh();
      } catch (error) {
        status(error.message);
        return false;
      }
    }
    return true;
  }
  toggle() {
    if (this.running) {
      this.pause();
      return;
    }
    if (this.plan && this.count === this.plan.rows.length) this.reset(true);
    if (!this.ensurePlan() || !this.plan.rows.length) return;
    sound.unlock().catch(() => {});
    this.running = true;
    this.lastFrame = null;
    this.refresh();
    this.request = requestAnimationFrame(this.tick);
  }
  pause() {
    this.running = false;
    this.lastFrame = null;
    cancelAnimationFrame(this.request);
    this.request = 0;
    scene()?.scanHighlight(null);
    scene()?.cancelScanFollow();
    this.refresh();
  }
  follow(row) {
    if (!row || row.side === this.lastSide || !el('scan-follow').checked) return;
    this.lastSide = row.side;
    scene()?.scanFollow(row.side);
  }
  tick(now) {
    if (this.lastFrame !== null) {
      this.elapsed += Math.min(now - this.lastFrame, 100) * Number(el('scan-speed').value);
    }
    this.lastFrame = now;
    const batch = [];
    while (this.plan.rows[this.count + batch.length]?.timeMs <= this.elapsed) {
      batch.push(this.plan.rows[this.count + batch.length]);
    }
    if (batch.length) {
      this.append(batch);
      sound.beep();
    }
    const next = this.plan.rows[this.count];
    if (!next) {
      this.pause();
      return;
    }
    this.follow(next);
    const previous = this.plan.rows[this.count - 1]?.timeMs ?? 0;
    const windowMs = Math.min(next.timeMs - previous, Math.max(220, Number(el('scan-speed').value) * 90));
    const progress = 1 - (next.timeMs - this.elapsed) / windowMs;
    scene()?.scanHighlight(progress < 0 ? null : next, progress);
    this.request = requestAnimationFrame(this.tick);
  }
  async step() {
    if (this.running || !this.ensurePlan()) return;
    const row = this.plan.rows[this.count];
    if (!row) return;
    const audio = sound.unlock().catch(() => {});
    cancelAnimationFrame(this.request);
    this.elapsed = row.timeMs;
    this.follow(row);
    this.append([row]);
    const start = performance.now();
    const draw = now => {
      const progress = (now - start) / 230;
      scene()?.scanHighlight(progress < 1 ? row : null, progress);
      this.request = progress < 1 ? requestAnimationFrame(draw) : 0;
    };
    this.request = requestAnimationFrame(draw);
    await audio;
    if (this.plan?.rows.includes(row)) sound.beep();
  }
  instant() {
    this.reset(true);
    if (this.ensurePlan()) {
      this.elapsed = this.plan.rows.at(-1)?.timeMs ?? 0;
      this.append(this.plan.rows);
    }
  }
  append(items) {
    if (!items.length) return;
    const fragment = document.createDocumentFragment();
    for (const row of items) {
      const entry = document.createElement('tr');
      entry.dataset.box = row.box_id;
      entry.tabIndex = 0;
      entry.title = 'Select box #' + row.box_id;
      for (const value of [row.order, row.item_code, row.added_time, row.box_type]) {
        entry.insertCell().textContent = value;
      }
      fragment.append(entry);
    }
    rows.append(fragment);
    this.count += items.length;
    scene()?.scanDone(items.map(row => row.box_id));
    this.refresh();
    el('scan-table-scroll').scrollTop = el('scan-table-scroll').scrollHeight;
  }
  pick(entry) {
    if (!entry || !this.active) return;
    this.selectedRow?.removeAttribute('aria-selected');
    this.selectedRow = entry;
    entry.setAttribute('aria-selected', 'true');
    window.dispatchEvent(new CustomEvent('stpal-scan-pick', { detail:Number(entry.dataset.box) }));
  }
}

const playback = new Playback();
window.addEventListener('stpal-scan-document', () => playback.load(window.stpalScanDocument));
playback.load(window.stpalScanDocument);
playback.refresh();
on('scan-start', 'click', () => playback.toggle());
on('scan-stop', 'click', () => playback.reset(false));
on('scan-step', 'click', () => playback.step());
on('scan-instant', 'click', () => playback.instant());
on('scan-follow', 'change', () => {
  if (!el('scan-follow').checked) scene()?.cancelScanFollow();
  playback.lastSide = null;
});
form.addEventListener('submit', event => event.preventDefault());
form.addEventListener('change', () => {
  refreshSettings();
  playback.reset(true);
});
refreshSettings();
on('scan-rows', 'click', event => playback.pick(event.target.closest('tr[data-box]')));
on('scan-rows', 'keydown', event => {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    playback.pick(event.target.closest('tr[data-box]'));
  }
});

function download(filename, blob) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}
for (const format of ['csv','json','extended']) {
  on('scan-export-' + format, 'click', () => {
    const {plan, count} = playback;
    if (!plan) return;
    const csv = format === 'csv';
    const name = plan.filename.replace(/\.json$/i, '') + '_scan' + (format === 'extended' ? '_extended' : '');
    const payload = csv ? scanCsv(plan, count) : scanJson(plan, count, format === 'extended');
    download(name + (csv ? '.csv' : '.json'), new Blob([payload], {
      type: csv ? 'text/csv;charset=utf-8' : 'application/json;charset=utf-8',
    }));
  });
}

let worker = null, archive = null, files = [];
const batch = el('scan-batch-form');
const batchStatus = message => text('scan-batch-status', message);
const batchDialog = el('scan-batch-dialog');
function disableBatch(working) {
  for (const field of batch.querySelectorAll('input, select, #scan-batch-run')) field.disabled = working;
  el('scan-batch-cancel').hidden = !working;
  el('scan-batch-download').disabled = working || !archive;
}
function stopBatch() {
  worker?.terminate();
  worker = null;
  disableBatch(false);
  batchStatus('Batch cancelled.');
}
for (const id of ['scan-folder', 'scan-files']) {
  on(id, 'change', () => {
    files = [...el(id).files].filter(file => /\.json$/i.test(file.name))
      .sort((a,b) => (a.webkitRelativePath || a.name).localeCompare(b.webkitRelativePath || b.name, undefined, {numeric:true}));
    el(id === 'scan-folder' ? 'scan-files' : 'scan-folder').value = '';
    text('scan-files-status', files.length + ' JSON files selected');
  });
}
on('scan-batch-open', 'click', () => { playback.pause(); batchDialog.showModal(); });
on('scan-batch-close', 'click', () => batchDialog.close());
on('scan-batch-cancel', 'click', stopBatch);
on('scan-batch-download', 'click', () => { if (archive) download('pallet_scan_logs.zip', archive); });
batch.addEventListener('submit', event => {
  event.preventDefault();
  if (worker) return;
  try {
    if (!files.length) throw new Error('Choose a folder or group of JSON files.');
    const data = new FormData(batch);
    const allowed = data.getAll('pattern'), formats = data.getAll('format');
    if (!allowed.length || !formats.length) throw new Error('Choose at least one pattern and one output format.');
    const options = {...readSettings(), allowed, start:'Random', pattern:el('scan-batch-scope').value};
    archive = null;
    const progress = el('scan-batch-progress');
    progress.max = files.length;
    progress.value = 0;
    batchStatus('Processed 0 / ' + files.length);
    worker = new Worker(new URL('./scan-worker.js?v=24', import.meta.url), {type:'module'});
    disableBatch(true);
    const finish = message => {
      worker.terminate();
      worker = null;
      disableBatch(false);
      batchStatus(message);
    };
    worker.onmessage = ({data: result}) => {
      if (result.type === 'progress') {
        progress.value = result.done;
        batchStatus('Processed ' + result.done + ' / ' + result.total);
      } else if (result.type === 'complete') {
        archive = result.archive;
        finish(result.logs + ' logs from ' + result.processed + ' pallets · ' + result.errors + ' errors. ZIP ready.');
      } else {
        finish(result.message);
      }
    };
    worker.onerror = event => finish(event.message || 'The batch worker did not start.');
    worker.postMessage({files, options, count:Number(el('scan-variants').value), formats});
  } catch (error) {
    batchStatus(error.message);
  }
});
