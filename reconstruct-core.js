export const MAX_LEN = 200;
export const NORM_X = 80;
export const NORM_Y = 120;
export const NORM_Z = 300;
export const TIME_SCALE = 100;
export const PALLET = [NORM_X, NORM_Y, 14];
export const TYPE_TO_ID = {A:0, B:1, C:2, D:3, E:4, CUSTOM:5};
export const BASE_DIMS = {
  A:[34,27,14], B:[44,31,14], C:[40,32,29], D:[64,40,14], E:[49,32,30], CUSTOM:[50,40,30],
};

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const scale = [NORM_X, NORM_Y, NORM_Z];
const clampXY = (value, axis, dims) => clamp(value, 0, PALLET[axis] - dims[axis]);

export function encodeScanLog(data) {
  const scans = Array.isArray(data) ? data
    : [data?.scan_sequence, data?.sequence, data?.scans].find(Array.isArray);
  if (!scans?.length) throw new Error('The scan log must contain at least one scan.');
  const used = scans.slice(0, MAX_LEN);
  const types = [], times = [];
  for (const [i, row] of used.entries()) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      throw new Error('Invalid scan entry #' + (i + 1) + '.');
    }
    const value = row.box_type ?? row.type;
    const type = typeof value === 'string' ? value.trim().toUpperCase() : '';
    types.push(Object.hasOwn(TYPE_TO_ID, type) ? type : 'CUSTOM');
    const raw = row.timestamp_sec ?? row.timestamp ?? i * .8;
    const seconds = typeof raw === 'number' || typeof raw === 'string' && raw.trim() ? Number(raw) : NaN;
    if (!Number.isFinite(seconds) || !Number.isFinite(Math.fround(seconds / TIME_SCALE))) {
      throw new Error('Invalid timestamp at scan #' + (i + 1) + '.');
    }
    times.push(seconds);
  }
  const features = new Float32Array(MAX_LEN * 8), mask = new Float32Array(MAX_LEN);
  for (const [i, type] of types.entries()) {
    const [dx, dy, dz] = BASE_DIMS[type];
    const prev = i ? times[i] - times[i - 1] : 0;
    const next = i + 1 < times.length ? times[i + 1] - times[i] : 0;
    features.set([TYPE_TO_ID[type], dx / 100, dy / 100, dz / 100,
      clamp(prev, 0, 30) / 10, clamp(next, 0, 30) / 10,
      times[i] / TIME_SCALE, (i + 1) / types.length], i * 8);
    mask[i] = 1;
  }
  return {features, mask, types, truncated:scans.length - types.length};
}

const orders = [[0,1,2], [0,2,1], [1,0,2], [1,2,0], [2,0,1], [2,1,0]];
const orientations = Object.fromEntries(Object.entries(BASE_DIMS).map(([type, size]) => [
  type, [...new Map(orders.map(order => order.map(axis => size[axis]))
    .filter(([dx, dy]) => dx <= NORM_X && dy <= NORM_Y).map(dims => [dims.join(','), dims])).values()],
]));

function snapOrientation(type, raw) {
  if (type === 'CUSTOM') {
    return [clamp(Math.round(raw[0]), 10, NORM_X), clamp(Math.round(raw[1]), 10, NORM_Y),
      Math.max(10, Math.round(raw[2]))];
  }
  const error = dims => dims.reduce((sum, size, i) => sum + Math.abs(size - raw[i]), 0);
  return [...orientations[type].reduce((best, dims) => error(dims) < error(best) ? dims : best)];
}

const top = box => box.corner_pos[2] + box.dims[2];
const intersectsOn = (a, b, axis) => a.corner_pos[axis] < b.corner_pos[axis] + b.dims[axis]
  && b.corner_pos[axis] < a.corner_pos[axis] + a.dims[axis];
const overlapsXY = (a, b) => intersectsOn(a, b, 0) && intersectsOn(a, b, 1);
const overlaps = (a, b) => overlapsXY(a, b) && intersectsOn(a, b, 2);
const byHeight = (a, b) => a.corner_pos[2] - b.corner_pos[2] || top(a) - top(b) || a.id - b.id;

function snapLateral(boxes) {
  const atWall = box => [0, 1].map(axis => {
    const limit = PALLET[axis] - box.dims[axis];
    const current = box.corner_pos[axis];
    if (current <= 2 && current <= limit - current) return 0;
    if (limit - current <= 2) return limit;
    return current;
  });
  for (const box of boxes) box.corner_pos.splice(0, 2, ...atWall(box));
  for (const box of boxes) {
    for (const axis of [0, 1]) {
      const current = box.corner_pos[axis];
      const limit = PALLET[axis] - box.dims[axis];
      if (current === 0 || current === limit) continue;
      const candidates = new Set();
      for (const other of boxes) {
        if (other === box || !intersectsOn(box, other, 2) || !intersectsOn(box, other, 1 - axis)) continue;
        candidates.add(other.corner_pos[axis] + other.dims[axis]);
        candidates.add(other.corner_pos[axis] - box.dims[axis]);
      }
      const offsets = [...candidates].filter(value => value >= 0 && value <= limit && value !== current
        && Math.abs(value - current) <= 2).sort((a, b) => Math.abs(a - current) - Math.abs(b - current) || a - b);
      for (const value of offsets) {
        box.corner_pos[axis] = value;
        if (!boxes.some(other => other !== box && overlaps(box, other))) break;
        box.corner_pos[axis] = current;
      }
    }
  }
}

function settle(ordered) {
  const placed = [];
  for (const box of ordered) {
    box.corner_pos[2] = placed.reduce((z, other) => overlapsXY(box, other) ? Math.max(z, top(other)) : z, 0);
    placed.push(box);
  }
}

export function countCollisions(boxes) {
  return boxes.reduce((count, box, i) => {
    for (let j = 0; j < i; j++) if (overlaps(box, boxes[j])) count++;
    return count;
  }, 0);
}

export function cleanOverlaps(boxes) {
  if (!countCollisions(boxes)) return;
  const ordered = [...boxes].sort(byHeight);
  const placed = [];
  for (const box of ordered) {
    if (placed.some(other => overlaps(box, other))) {
      const [x, y, z] = box.corner_pos;
      let moved = false;
      search: for (let radius = 1; radius <= 4; radius++) {
        for (let dx = -radius; dx <= radius; dx++) {
          const dy = radius - Math.abs(dx);
          for (const deltaY of dy ? [dy, -dy] : [0]) {
            if (clampXY(x + dx, 0, box.dims) !== x + dx || clampXY(y + deltaY, 1, box.dims) !== y + deltaY) continue;
            box.corner_pos = [x + dx, y + deltaY, z];
            if (!placed.some(other => overlaps(box, other))) {
              moved = true;
              break search;
            }
          }
        }
      }
      if (!moved) {
        box.corner_pos = [x, y, z];
        box.corner_pos[2] = placed.reduce((height, other) => overlapsXY(box, other) ? Math.max(height, top(other)) : height, z);
      }
    }
    placed.push(box);
  }
  settle(ordered);
}

function nearestSide(box) {
  const [x, y] = box.corner_pos, [dx, dy] = box.dims;
  const distances = [[y, 'FRONT'], [NORM_Y - y - dy, 'BACK'], [x, 'LEFT'], [NORM_X - x - dx, 'RIGHT']];
  return distances.reduce((best, side) => side[0] < best[0] ? side : best)[1];
}

export const HEAD_COUNT = 8;

function tensorData(tensor, shape, name) {
  const {data, dims, type} = tensor ?? {};
  if (type !== 'float32' || !(data instanceof Float32Array)
      || data.length !== shape.reduce((a, b) => a * b, 1)
      || dims?.length !== shape.length || shape.some((dim, i) => dims[i] !== dim)) {
    throw new Error('Expected ' + name + ' as float32 [' + shape.join(', ') + '].');
  }
  return data;
}

function decodeBoxes(types, readValues) {
  return types.map((type, i) => {
    const values = readValues(i);
    if (!values.every(Number.isFinite)) {
      throw new Error('The model returned a nonfinite prediction for box #' + (i + 1) + '.');
    }
    const raw = Array.from(values, (value, axis) => clamp(value, 0, 1) * scale[axis % 3]);
    const dims = snapOrientation(type, raw.slice(3));
    const corner_pos = [clampXY(Math.round(raw[0]), 0, dims), clampXY(Math.round(raw[1]), 1, dims),
      Math.max(0, Math.round(raw[2]))];
    const box = {id:i + 1, type, dims, corner_pos};
    return {...box, normal:nearestSide(box)};
  });
}

export function settlePrediction(rawBoxes) {
  const boxes = rawBoxes.map(box => ({...box, corner_pos:[...box.corner_pos]}));
  snapLateral(boxes);
  settle([...boxes].sort(byHeight));
  cleanOverlaps(boxes);
  for (const box of boxes) box.normal = nearestSide(box);
  return boxes;
}

export function decodePrediction(tensor, types) {
  const data = tensorData(tensor, [1, MAX_LEN, 6], 'boxes_pred');
  return {pallet_dims:[...PALLET], boxes:settlePrediction(decodeBoxes(types, i => data.subarray(i * 6, i * 6 + 6)))};
}

function softmax(logits, name) {
  if (!logits.length) return [];
  if (!logits.every(Number.isFinite)) throw new Error('The model returned nonfinite ' + name + '.');
  const peak = Math.max(...logits);
  const weights = Array.from(logits, value => Math.exp(value - peak));
  const sum = weights.reduce((total, value) => total + value, 0);
  return weights.map(value => value / sum);
}

export function decodeHypotheses(outputs, types, contract) {
  if (contract === 'legacy') {
    const data = tensorData(outputs.boxes_pred, [1, MAX_LEN, 6], 'boxes_pred');
    return [{headIndex:0, confidence:1, missingCandidates:[],
      boxes:decodeBoxes(types, i => data.subarray(i * 6, i * 6 + 6))}];
  }
  const ranked = contract === 'rank';
  const heads = ranked ? HEAD_COUNT : outputs.preds?.dims?.[2];
  if (!Number.isInteger(heads) || heads < 1 || heads > HEAD_COUNT) throw new Error('Invalid hypothesis count.');
  const preds = tensorData(outputs.preds, [1, MAX_LEN, heads, 6], 'preds');
  const confidences = softmax(tensorData(outputs.conf_logits, [1, heads], 'conf_logits'), 'confidence logits');
  const logits = ranked ? tensorData(outputs.miss_logits, [1, MAX_LEN, heads], 'miss_logits') : null;
  const centers = ranked ? tensorData(outputs.miss_centers, [1, MAX_LEN, heads, 3], 'miss_centers') : null;
  return confidences.map((confidence, headIndex) => {
    const boxes = decodeBoxes(types, i => {
      const offset = (i * heads + headIndex) * 6;
      return preds.subarray(offset, offset + 6);
    });
    let missingCandidates = [];
    if (ranked) {
      // Ignore the last scan and all padded slots, even if a model returns non-masked logits there.
      const gaps = Array.from({length:Math.max(0, types.length - 1)}, (_, i) => logits[i * heads + headIndex]);
      missingCandidates = softmax(gaps, 'missing parcel logits').map((probability, afterScan) => {
        const offset = (afterScan * heads + headIndex) * 3;
        const values = centers.subarray(offset, offset + 3);
        if (!values.every(Number.isFinite)) throw new Error('The model returned a nonfinite missing parcel center.');
        return {afterScan, probability, center:Array.from(values, (value, axis) => value * scale[axis])};
      }).sort((a, b) => b.probability - a.probability || a.afterScan - b.afterScan);
    }
    return {headIndex, confidence, boxes, missingCandidates};
  }).sort((a, b) => b.confidence - a.confidence || a.headIndex - b.headIndex);
}
