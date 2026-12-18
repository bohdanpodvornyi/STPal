import {SIDES, planScan, preparePallet, scanCsv, scanJson, shuffled} from './scan-core.js?v=24';
import {ScanZip} from './scan-zip.js?v=24';

function fileStem(name) {
  return name.replace(/\.json$/i, '').normalize('NFC')
    .replace(/[^\p{L}\p{N}_.-]+/gu, '_').replace(/^\.+|\.+$/g, '').slice(0, 90) || 'pallet';
}

function variants(options, count) {
  const starts = shuffled(SIDES, Math.random);
  const patterns = shuffled(options.allowed, Math.random);
  return Array.from({length: count}, (_, i) => {
    const side = i % starts.length;
    return {
      start: starts[side],
      pattern: options.pattern === 'random-side' ? 'random-side'
        : patterns[(side + Math.floor(i / starts.length)) % patterns.length],
    };
  });
}

self.onmessage = async ({data}) => {
  try {
    const {files, options, count, formats} = data;
    const zip = new ScanZip();
    const manifest = {sources_total: files.length, processed: 0, logs: [], errors: []};
    for (const [index, file] of files.entries()) {
      const source = file.webkitRelativePath || file.name;
      let prepared;
      try {
        prepared = preparePallet(JSON.parse((await file.text()).replace(/^\uFEFF/, '')));
      } catch (error) {
        manifest.errors.push({pallet_file: source, error: error.message});
      }
      if (prepared) {
        for (const [variant, selection] of variants(options, count).entries()) {
          const plan = planScan(prepared, source, {...options, ...selection});
          const stem = String(index + 1).padStart(3, '0') + '_' + fileStem(file.name)
            + '_scan_' + String(variant + 1).padStart(2, '0');
          const outputs = [];
          for (const format of formats) {
            const name = stem + (format === 'extended' ? '_extended.json' : format === 'csv' ? '.csv' : '.json');
            zip.add(name, format === 'csv' ? scanCsv(plan) : scanJson(plan, undefined, format === 'extended'));
            outputs.push(name);
          }
          manifest.logs.push({
            pallet_file: source, variant: variant + 1, start_side: plan.start, direction: plan.direction,
            route: plan.route, side_patterns: plan.sidePatterns, total_scanned: plan.rows.length,
            total_duration_sec: plan.rows.at(-1)?.timestamp_sec ?? 0, outputs,
          });
        }
        manifest.processed++;
      }
      self.postMessage({type:'progress', done:index + 1, total:files.length});
    }
    zip.add('summary_manifest.json', JSON.stringify(manifest, null, 2));
    self.postMessage({type:'complete', archive:zip.blob(), processed:manifest.processed,
      errors:manifest.errors.length, logs:manifest.logs.length});
  } catch (error) {
    self.postMessage({type:'error', message:error.message});
  }
};
