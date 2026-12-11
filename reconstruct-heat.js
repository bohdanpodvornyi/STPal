const STEP = 3;
const SIGMA = 6;
const THRESHOLD = .075;
const RADIUS = Math.ceil(SIGMA * Math.sqrt(-2 * Math.log(THRESHOLD)) / STEP) * STEP;

export function heatVoxels(candidates) {
  const peak = candidates[0]?.probability ?? 0;
  if (peak <= 0) return [];

  const cells = new Map();
  for (const {probability, center:[cx, cy, cz]} of candidates) {
    const relative = probability / peak;
    if (relative < THRESHOLD) continue;
    for (let x = Math.ceil((cx - RADIUS) / STEP) * STEP; x <= cx + RADIUS; x += STEP) {
      for (let y = Math.ceil((cy - RADIUS) / STEP) * STEP; y <= cy + RADIUS; y += STEP) {
        for (let z = Math.max(0, Math.ceil((cz - RADIUS) / STEP) * STEP); z <= cz + RADIUS; z += STEP) {
          const distanceSquared = (x - cx) ** 2 + (y - cy) ** 2 + (z - cz) ** 2;
          const heat = relative * Math.exp(-distanceSquared / (2 * SIGMA ** 2));
          if (heat < THRESHOLD) continue;
          const key = x + ',' + y + ',' + z;
          if ((cells.get(key)?.heat ?? 0) < heat) cells.set(key, {x, y, z, heat});
        }
      }
    }
  }

  const sampledPeak = Math.max(...Array.from(cells.values(), cell => cell.heat));
  return Array.from(cells.values(), ({x, y, z, heat}) => [x, y, z, heat / sampledPeak]);
}
