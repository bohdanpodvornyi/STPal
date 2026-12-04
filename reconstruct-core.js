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

// 'RAW' — чистий вихід моделі (оверлап дозволено, видно реальні X, Y, Z без зсувів)
// 'GRAVITY_ONLY' — реальні X, Y моделі + тільки гравітаційне опускання вниз по Z
export const RECONSTRUCT_MODE = 'RAW';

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
  settle([...boxes].sort(byHeight));
}

function nearestSide(box) {
  const [x, y] = box.corner_pos, [dx, dy] = box.dims;
  const distances = [[y, 'FRONT'], [NORM_Y - y - dy, 'BACK'], [x, 'LEFT'], [NORM_X - x - dx, 'RIGHT']];
  return distances.reduce((best, side) => side[0] < best[0] ? side : best)[1];
}

export function decodePrediction(tensor, types) {
  const {data, dims, type} = tensor ?? {};
  if (type !== 'float32' || !(data instanceof Float32Array) || data.length !== MAX_LEN * 6
      || dims?.length !== 3 || dims[0] !== 1 || dims[1] !== MAX_LEN || dims[2] !== 6) {
    throw new Error('Expected boxes_pred as a float32 tensor with shape [1, 200, 6].');
  }
  const boxes = types.map((type, i) => {
    const values = data.subarray(i * 6, i * 6 + 6);
    if (!values.every(Number.isFinite)) throw new Error('The model returned a nonfinite prediction for box #' + (i + 1) + '.');
    const raw = Array.from(values, (value, axis) => clamp(value, 0, 1) * scale[axis % 3]);
    const dims = snapOrientation(type, raw.slice(3));
    const corner_pos = [
      clampXY(Math.round(raw[0]), 0, dims),
      clampXY(Math.round(raw[1]), 1, dims),
      Math.max(0, Math.round(raw[2])),
    ];
    return {id:i + 1, type, dims, corner_pos};
  });

  if (RECONSTRUCT_MODE === 'GRAVITY_ONLY') {
    settle([...boxes].sort(byHeight));
  }

  for (const box of boxes) box.normal = nearestSide(box);
  return {pallet_dims:[...PALLET], boxes};
}