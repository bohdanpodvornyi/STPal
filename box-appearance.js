export const BOX_TEXTURE_WIDTH = 1024;
export const BOX_TEXTURE_HEIGHT = 512;

export function largestFaceAxis(dims, labelNormal) {
  // Opposite faces perpendicular to the shortest axis have the largest area.
  // If areas tie, favor the pair that already carries the label.
  const shortest = Math.min(...dims);
  const labelAxis = labelNormal.findIndex(value => value !== 0);
  return dims[labelAxis] === shortest ? labelAxis : dims.indexOf(shortest);
}

export function parcelGeometry(cube, logoAxis) {
  const geometry = cube.clone();
  const normals = geometry.getAttribute('normal');
  const positions = geometry.getAttribute('position');
  const uv = geometry.getAttribute('uv');
  for (let i = 0; i < uv.count; i++) {
    if (normals.getZ(i) !== 0) continue;
    // Keep graphics upright when viewed from any of the four vertical faces.
    const u = positions.getY(i) * normals.getX(i) - positions.getX(i) * normals.getY(i);
    uv.setXY(i, u + .5, positions.getZ(i) + .5);
  }
  const original = cube.getIndex().array;
  const byMaterial = [[], []];
  for (const {start, count} of cube.groups) {
    const vertex = original[start];
    const axis = [normals.getX(vertex), normals.getY(vertex), normals.getZ(vertex)]
      .findIndex(value => value !== 0);
    byMaterial[axis === logoAxis ? 0 : 1].push(...original.slice(start, start + count));
  }
  geometry.setIndex(byMaterial.flat());
  geometry.clearGroups();
  geometry.addGroup(0, byMaterial[0].length, 0);
  geometry.addGroup(byMaterial[0].length, byMaterial[1].length, 1);
  return geometry;
}
