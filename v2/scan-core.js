export const SIDES = ['FRONT', 'RIGHT', 'BACK', 'LEFT'];
export const PATTERNS = {
  'vertical-snake-right': 'Vertical Snake Right',
  'vertical-snake-left': 'Vertical Snake Left',
  'horizontal-snake': 'Horizontal Snake (top to bottom)',
  'vertical-down': 'Vertical, top to bottom',
  'horizontal-right': 'Horizontal, left to right',
  'horizontal-left': 'Horizontal, right to left',
};
export const DEFAULT_SCAN = {
  start: 'Random', direction: 'clockwise', top: 'with-side', pattern: 'vertical-snake-right',
  allowed: Object.keys(PATTERNS), hidden: 'visible', skipMode: 'count', skip: 0, tolerance: 3,
  scanMin: .45, scanMax: 1.1, secondsPerMeter: .8, cornerMin: 2.5, cornerMax: 5,
  retryChance: 5, retryMin: 1.5, retryMax: 3.5, hiddenMin: 1.5, hiddenMax: 3,
  pauseCount: 0, pauseMin: 30, pauseMax: 120, timeFormat: 'elapsed', clock: '12:00:00',
};

const WALLS = {
  FRONT: [1, -1], RIGHT: [0, 1], BACK: [1, 1], LEFT: [0, -1], TOP: [2, 1], BOTTOM: [2, -1],
};
const MARKERS = new Set(['spawner', 'substitute', 'overflow', 'remainder']);
const vector = (items, positive = false) => Array.isArray(items) && items.length === 3
  && items.every(value => Number.isSafeInteger(value) && (!positive || value > 0));

export function readPallet(data) {
  if (!data || !vector(data.pallet_dims, true) || !Array.isArray(data.boxes)) {
    throw new Error('Expected pallet_dims and a boxes array.');
  }
  const ids = new Set();
  const boxes = [];
  for (const box of data.boxes) {
    if (!box || !Number.isSafeInteger(box.id) || ids.has(box.id)
      || typeof box.type !== 'string' || !box.type.trim() || !vector(box.corner_pos)
      || !vector(box.dims, true) || box.corner_pos[2] < 0
      || box.corner_pos.some((v, i) => !Number.isSafeInteger(v + box.dims[i]))
      || (box.normal !== undefined && !Object.hasOwn(WALLS, box.normal))) {
      throw new Error('Invalid box ID, type, geometry or normal.');
    }
    ids.add(box.id);
    if (!MARKERS.has(box.kind)) boxes.push(box);
  }
  return { pallet_dims: data.pallet_dims, boxes };
}

export function shuffled(items, rng) {
  const values = [...items];
  for (let i = values.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [values[i], values[j]] = [values[j], values[i]];
  }
  return values;
}

function nearestSide(box, pallet) {
  const gaps = [box.low[1], pallet[0] - box.high[0], pallet[1] - box.high[1], box.low[0]];
  return SIDES.reduce((best, side, i) => gaps[i] < gaps[SIDES.indexOf(best)] ? side : best, SIDES[0]);
}

function faceVisible(box, face, others, pallet) {
  const [axis, sign] = WALLS[face];
  const [a, b] = [0, 1, 2].filter(i => i !== axis);
  const position = (sign > 0 ? box.high : box.low)[axis];
  if (face === 'BOTTOM' && box.center[0] >= 0 && box.center[0] <= pallet[0]
    && box.center[1] >= 0 && box.center[1] <= pallet[1]) return false;
  const blockers = others.filter(other => other !== box
    && (sign > 0 ? other.high[axis] > position : other.low[axis] < position)
    && other.low[a] < box.high[a] && other.high[a] > box.low[a]
    && other.low[b] < box.high[b] && other.high[b] > box.low[b]);
  const clear = (fx, fy) => {
    const x = box.low[a] + fx * box.dims[a], y = box.low[b] + fy * box.dims[b];
    return !blockers.some(other => other.low[a] <= x && x <= other.high[a]
      && other.low[b] <= y && y <= other.high[b]);
  };
  return clear(.5, .5) && [[.3,.3],[.3,.7],[.7,.3],[.7,.7]].filter(([x,y]) => clear(x, y)).length >= 2;
}

export function preparePallet(raw) {
  const {pallet_dims: pallet, boxes} = readPallet(raw);
  const bounds = boxes.map(box => ({
    ...box, low: box.corner_pos,
    high: box.corner_pos.map((p, i) => p + box.dims[i]),
    center: box.corner_pos.map((p, i) => p + box.dims[i] / 2),
  }));
  const roof = bounds.reduce((top, box) => Math.max(top, box.high[2]), 0);
  return bounds.map(box => {
    const nearest = nearestSide(box, pallet);
    let face = box.normal;
    let visible;
    if (!face && box.high[2] === roof && faceVisible(box, 'TOP', bounds, pallet)) {
      face = 'TOP';
      visible = true;
    }
    face ??= nearest;
    visible ??= faceVisible(box, face, bounds, pallet);
    return { ...box, face, visible, nearest };
  });
}

function projection(box, side) {
  const [x, y, z] = box.center;
  switch (side) {
    case 'FRONT': return [x, z];
    case 'RIGHT': return [y, z];
    case 'BACK': return [-x, z];
    case 'LEFT': return [-y, z];
    default: return [x, y];
  }
}

export function orderOnSide(boxes, side, pattern, tolerance) {
  const vertical = pattern.startsWith('vertical');
  const snake = pattern.startsWith('vertical-snake') || pattern === 'horizontal-snake';
  const reverseFirst = vertical || pattern === 'horizontal-left';
  const projected = boxes.map(box => {
    const [u, v] = projection(box, side);
    return {box, primary: vertical ? u : v, secondary: vertical ? v : u};
  }).sort((a,b) => a.primary - b.primary || a.box.id - b.box.id);
  const lanes = [];
  for (const item of projected) {
    const lane = lanes.at(-1);
    if (!lane || item.primary - lane[0].primary > tolerance) lanes.push([item]);
    else lane.push(item);
  }
  // Lanes are grouped in ascending order before choosing which edge to start from.
  if (pattern === 'vertical-snake-left' || pattern === 'horizontal-snake') lanes.reverse();
  return lanes.flatMap((lane, i) => {
    const sign = reverseFirst !== (snake && i % 2 === 1) ? -1 : 1;
    return lane.sort((a,b) => sign * (a.secondary - b.secondary) || a.primary - b.primary
      || a.box.id - b.box.id).map(item => item.box);
  });
}

const pick = (items, rng) => items[Math.floor(rng() * items.length)];
const between = (lo, hi, rng) => lo + (hi - lo) * rng();
const pad = (value, size = 2) => String(value).padStart(size, '0');

export function scanTime(ms, format, start = '12:00:00') {
  if (format === 'clock') {
    const [h, m, s = 0] = start.split(':').map(Number);
    const time = (ms + (h * 3600 + m * 60 + s) * 1000) % 86400000;
    return pad(Math.floor(time / 3600000)) + ':' + pad(Math.floor(time / 60000) % 60) + ':'
      + pad(Math.floor(time / 1000) % 60) + '.' + pad(time % 1000, 3);
  }
  return pad(Math.floor(ms / 60000)) + ':' + pad(Math.floor(ms / 1000) % 60) + '.'
    + pad(Math.floor(ms % 1000 / 10));
}

function itemCode(box) {
  const supplied = box.item_code ?? box.barcode;
  if (typeof supplied === 'string' && supplied.trim()) {
    const code = supplied.trim();
    const legacy = /^PL-([A-Z0-9]+)-(\d{5,})$/.exec(code);
    return legacy ? 'ANS00' + legacy[1] + legacy[2].replace(/^0+(?=\d{4})/, '') : code;
  }
  if (Number.isSafeInteger(supplied) && supplied >= 0) return String(supplied);
  const type = box.type.toUpperCase().replace(/[^A-Z0-9]+/g, '') || 'CUSTOM';
  return 'ANS00' + type + pad(box.id, 4);
}

export function planScan(prepared, filename, settings = {}, rng = Math.random) {
  const options = {...DEFAULT_SCAN, ...settings};
  const allowed = options.allowed.filter(pattern => Object.hasOwn(PATTERNS, pattern));
  if (!allowed.length) throw new Error('Choose at least one scan pattern.');
  const direction = options.direction === 'random' ? pick(['clockwise', 'counterclockwise'], rng) : options.direction;
  const start = options.start === 'Random' ? pick(SIDES, rng) : options.start;
  const startIndex = SIDES.indexOf(start);
  const turn = direction === 'counterclockwise' ? 1 : -1;
  const route = SIDES.map((_, i) => SIDES[(startIndex + turn * i + 4) % 4]);
  if (options.top === 'separate') route.push('TOP');

  const grouped = Object.fromEntries(route.map(side => [side, []]));
  const hidden = [];
  for (const box of prepared) {
    if (options.hidden === 'visible' && !box.visible) {
      hidden.push(box.id);
      continue;
    }
    const side = box.visible && (SIDES.includes(box.face) || box.face === 'TOP' && options.top === 'separate')
      ? box.face : box.nearest;
    grouped[side].push(box);
  }

  const candidates = Object.values(grouped).flat();
  const missed = new Set(options.skipMode === 'probability'
    ? candidates.filter(() => rng() * 100 < options.skip).map(box => box.id)
    : shuffled(candidates, rng).slice(0, options.skip).map(box => box.id));
  const sharedPattern = options.pattern === 'random-pallet' ? pick(allowed, rng) : options.pattern;
  const sidePatterns = {};
  const sequence = route.flatMap((side, leg) => {
    const pattern = sharedPattern === 'random-side' ? pick(allowed, rng) : sharedPattern;
    sidePatterns[side] = pattern;
    return orderOnSide(grouped[side].filter(box => !missed.has(box.id)), side, pattern, options.tolerance)
      .map(box => ({ box, side, leg, pattern }));
  });
  const pauses = new Set(shuffled(sequence.slice(1).map((_, i) => i + 1), rng).slice(0, options.pauseCount));
  let time = 0;
  let previous;
  const rows = sequence.map(({box, side, leg, pattern}, i) => {
    let delay = 0, longPause = 0;
    for (let n = previous?.leg ?? 0; n < leg; n++) delay += between(options.cornerMin, options.cornerMax, rng);
    delay += between(options.scanMin, options.scanMax, rng);
    if (previous?.leg === leg) {
      delay += Math.hypot(...box.center.map((v, axis) => v - previous.box.center[axis])) / 100 * options.secondsPerMeter;
    }
    if (!box.visible) delay += between(options.hiddenMin, options.hiddenMax, rng);
    if (rng() * 100 < options.retryChance) delay += between(options.retryMin, options.retryMax, rng);
    if (pauses.has(i)) {
      longPause = between(options.pauseMin, options.pauseMax, rng);
      delay += longPause;
    }
    time += Math.max(1, Math.round(delay * 1000));
    previous = {leg, box};
    return {
      order: i + 1, item_code: itemCode(box), timestamp_sec: time / 1000,
      added_time: scanTime(time, options.timeFormat, options.clock), box_type: box.type,
      box_id: box.id, side, pattern, corner_pos: box.corner_pos, dims: box.dims,
      face: box.face, internal: !box.visible, timeMs: time, pauseMs: Math.round(longPause * 1000),
    };
  });
  return {filename, rows, route, start, direction, sidePatterns, hidden, missed: [...missed]};
}

export function scanJson(plan, count = plan.rows.length, extended = false) {
  const rows = plan.rows.slice(0, count);
  const fields = ['order', 'item_code', 'timestamp_sec', 'added_time', 'box_type'];
  if (extended) fields.push('box_id', 'side', 'pattern', 'corner_pos', 'dims');
  const data = {
    pallet_file: plan.filename,
    total_scanned: rows.length,
    total_duration_sec: rows.at(-1)?.timestamp_sec ?? 0,
    scan_sequence: rows.map(row => Object.fromEntries(fields.map(key => [key, row[key]]))),
  };
  if (extended) Object.assign(data, {
    skipped_box_ids: [...plan.hidden, ...plan.missed],
    hidden_box_ids: plan.hidden, missed_box_ids: plan.missed,
    start_side: plan.start, direction: plan.direction, side_patterns: plan.sidePatterns,
  });
  return JSON.stringify(data, null, 2);
}

function csvCell(value) {
  const safe = /^[=+\-@\t\r]/.test(value) ? "'" + value : value;
  return '"' + safe.replaceAll('"', '""') + '"';
}

export function scanCsv(plan, count = plan.rows.length) {
  return '\uFEFFКод товару,Час додавання,Тип посилки\r\n'
    + plan.rows.slice(0, count).map(row => [row.item_code, row.added_time, row.box_type].map(csvCell).join(',')).join('\r\n')
    + (count ? '\r\n' : '');
}

