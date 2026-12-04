import * as THREE from 'three';

const faceCorners = [
  [0, 2, 6, 4], [1, 5, 7, 3], [0, 4, 5, 1],
  [2, 3, 7, 6], [0, 1, 3, 2], [4, 6, 7, 5]
];

function overlapsFrustum(box, projection) {
  const corners = Array.from({ length: 8 }, (_, mask) => {
    const points = box.corner_pos.map((p, i) => p + ((mask & (1 << i)) ? box.dims[i] : 0));
    return new THREE.Vector4(...points, 1).applyMatrix4(projection);
  });
  return faceCorners.some(face => {
    let polygon = face.map(index => corners[index]);
    for (let axis = 0; axis < 3; axis++) {
      for (const sign of [-1, 1]) {
        const kept = [];
        for (let i = 0; i < polygon.length; i++) {
          const a = polygon[i], b = polygon[(i + 1) % polygon.length];
          const da = a.w + sign * a.getComponent(axis);
          const db = b.w + sign * b.getComponent(axis);
          if (da >= 0) kept.push(a);
          if ((da >= 0) !== (db >= 0)) kept.push(a.clone().lerp(b, da / (da - db)));
        }
        polygon = kept;
        if (!polygon.length) return false;
      }
    }
    return true;
  });
}

export function marqueePicker(renderer, canvas, unitCube) {
  const target = new THREE.WebGLRenderTarget(1, 1, { depthBuffer: true });
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0);
  const identifier = new THREE.Vector3();
  const material = new THREE.ShaderMaterial({
    uniforms: { identifier: { value: identifier } },
    vertexShader: `void main() { gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
    fragmentShader: `uniform vec3 identifier; void main() { gl_FragColor = vec4(identifier, 1.0); }`,
    toneMapped: false
  });

  function mesh(position, dimensions, code) {
    const object = new THREE.Mesh(unitCube, material);
    object.position.fromArray(position.map((p, i) => p + dimensions[i] / 2));
    object.scale.fromArray(dimensions);
    object.onBeforeRender = () => {
      identifier.set((code & 255) / 255, ((code >> 8) & 255) / 255, ((code >> 16) & 255) / 255);
      material.uniformsNeedUpdate = true;
    };
    return object;
  }

  return (rect, camera, state) => {
    const [left, top, right, bottom] = rect;
    const fullWidth = Math.max(1, Math.round(canvas.clientWidth));
    const fullHeight = Math.max(1, Math.round(canvas.clientHeight));
    const x = THREE.MathUtils.clamp(Math.floor(left), 0, fullWidth - 1);
    const y = THREE.MathUtils.clamp(Math.floor(top), 0, fullHeight - 1);
    const width = Math.max(1, Math.min(fullWidth, Math.floor(right) + 1) - x);
    const height = Math.max(1, Math.min(fullHeight, Math.floor(bottom) + 1) - y);
    const crop = camera.clone();
    crop.setViewOffset(fullWidth, fullHeight, x, y, width, height);
    crop.updateMatrixWorld(true);
    if (state.xray) {
      const projection = new THREE.Matrix4().multiplyMatrices(crop.projectionMatrix, crop.matrixWorldInverse);
      return state.boxes.filter(box => overlapsFrustum(box, projection)).map(box => box.id);
    }
    scene.clear();
    scene.add(mesh([0, 0, -state.pallet[2]], state.pallet, 0));
    state.boxes.forEach((box, index) => scene.add(mesh(box.corner_pos, box.dims, index + 1)));
    target.setSize(width, height);
    const pixels = new Uint8Array(width * height * 4);
    const original = renderer.getRenderTarget();
    try {
      renderer.setRenderTarget(target);
      renderer.render(scene, crop);
      renderer.readRenderTargetPixels(target, 0, 0, width, height, pixels);
    } finally {
      renderer.setRenderTarget(original);
      scene.clear();
    }
    const visible = new Set();
    for (let i = 0; i < pixels.length; i += 4) {
      const code = pixels[i] | (pixels[i + 1] << 8) | (pixels[i + 2] << 16);
      if (code > 0 && code <= state.boxes.length) visible.add(state.boxes[code - 1].id);
    }
    return [...visible];
  };
}
