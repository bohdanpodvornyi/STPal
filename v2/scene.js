/*
 * Three.js presentation adapter. Python owns the document, picking,
 * editing, and geometry decisions. This module owns only WebGL resources,
 * camera controls, and the conversion from screen input to camera rays.
 */
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { BOX_TEXTURE_WIDTH, BOX_TEXTURE_HEIGHT, largestFaceAxis, parcelGeometry } from './box-appearance.js?v=24';
import { heatVoxels } from './reconstruct-heat.js?v=24';
import { marqueePicker } from './marquee.js?v=24';

const mount = document.getElementById('three-canvas');
const viewport = document.getElementById('viewport');
const marquee = document.getElementById('selection-rectangle');
const world = new THREE.Scene();
const perspective = new THREE.PerspectiveCamera(38, 1, .2, 20000);
const orthographic = new THREE.OrthographicCamera(-1, 1, 1, -1, .2, 20000);
const zUp = new THREE.Vector3(0, 0, 1);
const directions = [
  new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 1, 0), zUp
];
const faces = {
  FRONT: [0, -1, 0], BACK: [0, 1, 0], LEFT: [-1, 0, 0],
  RIGHT: [1, 0, 0], TOP: [0, 0, 1], BOTTOM: [0, 0, -1]
};

function showBootError(message) {
  document.getElementById('boot').classList.add('failed');
  document.getElementById('boot-message').textContent = message;
}
window.addEventListener('py:error', event => {
  if (!document.getElementById('boot').hidden) {
    showBootError('Python could not start. Check that the vendor directory was deployed and reload the page.');
  }
  console.error(event.detail);
});
const bootTimeout = setTimeout(() => {
  const boot = document.getElementById('boot');
  if (!boot.hidden && !boot.classList.contains('failed')) {
    showBootError('The Python runtime is taking longer than expected. Check that the project files are being served and reload.');
  }
}, 45000);

function initialize() {
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
  renderer.setClearColor(0xeaf2fb, 0);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.shadowMap.autoUpdate = false;
  renderer.domElement.setAttribute('aria-hidden', 'true');
  mount.appendChild(renderer.domElement);
  const canvas = renderer.domElement;
  canvas.addEventListener('webglcontextlost', event => {
    event.preventDefault();
    document.getElementById('boot').hidden = false;
    showBootError('The WebGL context was lost. Reload the page to restore the viewport.');
  });

  perspective.up.copy(zUp);
  orthographic.up.copy(zUp);
  perspective.position.set(160, -156, 162);
  let camera = perspective;
  const orbit = new OrbitControls(camera, canvas);
  orbit.enableDamping = true;
  orbit.dampingFactor = .09;
  orbit.minDistance = 28;
  orbit.maxDistance = 16000;
  orbit.minZoom = .12;
  orbit.maxZoom = 12;
  orbit.maxPolarAngle = Math.PI * .505;
  orbit.mouseButtons.MIDDLE = THREE.MOUSE.PAN;
  orbit.mouseButtons.RIGHT = null;

  const deck = new THREE.Group();
  const load = new THREE.Group();
  const gizmo = new THREE.Group();
  const guides = new THREE.Group();
  const facePreview = new THREE.Group();
  const links = new THREE.Group();
  world.add(deck, load, gizmo, guides, facePreview, links);
  const light = new THREE.DirectionalLight(0xfff3e5, 2.45);
  light.castShadow = true;
  light.shadow.mapSize.set(2048, 2048);
  light.shadow.normalBias = .28;
  light.shadow.bias = -.00012;
  world.add(light, light.target, new THREE.HemisphereLight(0xfafcff, 0xa39e92, 1.78));
  const fill = new THREE.DirectionalLight(0xc3deff, .55);
  fill.position.set(-110, 30, 110);
  world.add(fill);

  const cube = new THREE.BoxGeometry(1, 1, 1);
  const edges = new THREE.EdgesGeometry(cube);
  const shared = new Set([cube, edges]);
  const typeColors = { A: '#d8c5ac', B: '#d3bda5', C: '#dbcaaf', D: '#d4c3ae', E: '#d8c1ad', CUSTOM: '#cdc1b2' };
  const outlineNormal = new THREE.MeshBasicMaterial({ color: 0x907b66 });
  const outlineCustom = new THREE.MeshBasicMaterial({ color: 0x897968 });
  const outlineSelected = new THREE.MeshBasicMaterial({ color: 0x069ce5 });
  const outlineGhost = new THREE.MeshBasicMaterial({ color: 0xfb6a2c });
  const outlineOccluded = new THREE.MeshBasicMaterial({ color: 0xff7b7b });
  const outlineSpawner = new THREE.MeshBasicMaterial({ color: 0xa43d76 });
  const outlineRemainder = new THREE.MeshBasicMaterial({ color: 0x6844a6 });
  const previewBody = new THREE.MeshBasicMaterial({ color: 0x12a781, transparent: true, opacity: .31, depthWrite: false });
  const previewEdge = new THREE.LineBasicMaterial({ color: 0x087d65 });
  const paleRayOutline = new THREE.MeshBasicMaterial({ color: 0x977d5b, transparent: true, opacity: .30, depthWrite: false });
  const scannedOutline = new THREE.MeshBasicMaterial({ color:0x43ac71 });
  const scanningOutline = new THREE.MeshBasicMaterial({ color:0xff5353, depthTest:false, depthWrite:false });
  const laser = new THREE.Group();
  const laserPlane = new THREE.PlaneGeometry(1, 1);
  const beam = new THREE.Mesh(laserPlane, new THREE.MeshBasicMaterial({ color:0xff2318, side:THREE.DoubleSide }));
  const glow = new THREE.Mesh(laserPlane, new THREE.MeshBasicMaterial({
    color:0xff442a, transparent:true, opacity:.28, depthWrite:false, side:THREE.DoubleSide,
  }));
  glow.position.z = -.02;
  beam.renderOrder = glow.renderOrder = 8;
  laser.visible = false;
  laser.add(beam, glow);
  world.add(laser);
  const heatCloud = new THREE.Group();
  const heatPeak = new THREE.Group();
  world.add(heatCloud, heatPeak);
  heatPeak.visible = false;
  const cold = new THREE.Color(0x4a0410), warm = new THREE.Color(0xc8281e), hot = new THREE.Color(0xffe600);
  const peakGeometry = new THREE.SphereGeometry(1, 16, 12);
  const marker = new THREE.Mesh(peakGeometry, new THREE.MeshBasicMaterial({
    color:0xfff000, transparent:true, depthTest:false, depthWrite:false, toneMapped:false,
  }));
  const halo = new THREE.Mesh(peakGeometry, new THREE.MeshBasicMaterial({
    color:0xfff000, transparent:true, depthTest:false, depthWrite:false, toneMapped:false, opacity:.21,
  }));
  halo.renderOrder = 29;
  marker.renderOrder = 30;
  heatPeak.add(halo, marker);
  let heatActive = false;

  function setReconstructionHeat(candidates) {
    clear(heatCloud);
    const active = candidates.length > 0;
    heatPeak.visible = active;
    if (active) {
      const voxels = heatVoxels(candidates);
      if (voxels.length) {
        const cloud = new THREE.InstancedMesh(
          new THREE.SphereGeometry(1, 7, 5),
          new THREE.MeshBasicMaterial({transparent:true, opacity:.34, depthWrite:false, toneMapped:false}),
          voxels.length,
        );
        const matrix = new THREE.Matrix4(), color = new THREE.Color();
        voxels.forEach(([x, y, z, t], index) => {
          matrix.makeScale(.65 + t * 1.6, .65 + t * 1.6, .65 + t * 1.6).setPosition(x, y, z);
          cloud.setMatrixAt(index, matrix);
          cloud.setColorAt(index, t < .5 ? color.copy(cold).lerp(warm, t * 2)
            : color.copy(warm).lerp(hot, (t - .5) * 2));
        });
        cloud.instanceMatrix.needsUpdate = true;
        cloud.instanceColor.needsUpdate = true;
        cloud.renderOrder = 15;
        heatCloud.add(cloud);
      }
      heatPeak.position.fromArray(candidates[0].center);
    }
    if (active !== heatActive) {
      heatActive = active;
      for (const box of state?.boxes ?? []) {
        const visual = meshes.get(box.id);
        if (visual) paintBox(visual, box);
      }
      renderer.shadowMap.needsUpdate = true;
    }
    dirty = true;
  }

  let scanFaces = new Map(), scanOn = false, activeScan = null, scanTurn = null;
  const scanned = new Set();

  function scanEdge(id) {
    const visual = meshes.get(id);
    if (!visual) return;
    visual.edge.material = activeScan === id ? scanningOutline
      : scanned.has(id) && !state.selection.includes(id) ? scannedOutline : visual.baseOutline;
    visual.edge.renderOrder = activeScan === id ? 7 : state.selection.includes(id) ? 4 : 0;
  }

  function setScanFaces(entries) {
    scanOn = entries !== null;
    scanFaces = new Map(entries ?? []);
    if (!state) return;
    for (const box of state.boxes) {
      const visual = meshes.get(box.id);
      if (visual) paintBox(visual, box);
    }
    dirty = true;
  }

  function clearScan() {
    const changed = [...scanned, activeScan];
    scanned.clear();
    activeScan = null;
    laser.visible = false;
    scanTurn = null;
    changed.forEach(scanEdge);
    dirty = true;
  }

  function scanDone(ids) {
    for (const id of ids) {
      scanned.add(id);
      scanEdge(id);
    }
    dirty = true;
  }

  function scanHighlight(row, fraction) {
    const previous = activeScan;
    activeScan = row?.box_id ?? null;
    if (previous !== activeScan) {
      scanEdge(previous);
      scanEdge(activeScan);
      dirty = true;
    }
    const visual = meshes.get(activeScan);
    if (!visual) {
      if (laser.visible) dirty = true;
      laser.visible = false;
      return;
    }
    const {sticker, group} = visual;
    laser.quaternion.copy(sticker.quaternion);
    laser.position.copy(group.position).add(sticker.position);
    laser.position.add(new THREE.Vector3(0, 0, .13).applyQuaternion(laser.quaternion));
    laser.position.add(new THREE.Vector3(0, (.5 - THREE.MathUtils.clamp(fraction, 0, 1)) * sticker.scale.y, 0)
      .applyQuaternion(laser.quaternion));
    beam.scale.set(sticker.scale.x * 1.15, .16, 1);
    glow.scale.set(sticker.scale.x * 1.22, .62, 1);
    laser.visible = true;
    dirty = true;
  }

  function scanFollow(side) {
    const direction = faces[side];
    if (!direction) return;
    const offset = camera.position.clone().sub(orbit.target);
    const azimuth = Math.atan2(offset.y, offset.x);
    const pitch = Math.atan2(offset.z, Math.hypot(offset.x, offset.y));
    const end = side === 'TOP' ? -Math.PI / 2 : Math.atan2(direction[1], direction[0]);
    const swing = Math.atan2(Math.sin(end - azimuth), Math.cos(end - azimuth));
    scanTurn = { camera, azimuth, swing, pitch, endPitch:side === 'TOP' ? Math.PI / 2 - .003 : .26,
      distance:offset.length(), start:performance.now() };
    activity();
  }

  const labelTextures = new Map();
  const texture = (w, h, draw) => {
    const source = document.createElement('canvas');
    source.width = w;
    source.height = h;
    draw(source.getContext('2d'));
    const output = new THREE.CanvasTexture(source);
    output.colorSpace = THREE.SRGBColorSpace;
    output.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
    return output;
  };

  function noise(seed) {
    let n = seed >>> 0;
    return () => {
      n = (Math.imul(1664525, n) + 1013904223) >>> 0;
      return n / 4294967296;
    };
  }

  const wood = [
    ['#bf925d', '#845632', '#eac189'],
    ['#b28250', '#795032', '#d6a86f'],
    ['#c19a67', '#886138', '#ebc794'],
    ['#ad7f54', '#765032', '#d5a779'],
  ].map(([base, dark, pale], index) => {
    const rand = noise(index + 12);
    return texture(384, 128, ctx => {
      ctx.fillStyle = base;
      ctx.fillRect(0, 0, 384, 128);
      for (let i = 0; i < 245; i++) {
        const y = rand() * 128;
        ctx.beginPath();
        ctx.strokeStyle = i % 2 ? dark : pale;
        ctx.globalAlpha = rand() * .28 + .03;
        ctx.lineWidth = rand() * 1.15 + .35;
        ctx.moveTo(-6, y);
        ctx.bezierCurveTo(132, y + rand() * 9 - 4.5, 212, y + rand() * 9 - 4.5, 390, y + rand() * 4 - 2);
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
    });
  });
  const woodMaterials = wood.map(map => new THREE.MeshStandardMaterial({ map, roughness: .94 }));
  const nailMaterial = new THREE.MeshStandardMaterial({ color: 0x655950, roughness: .72, metalness: .25 });
  const nailGeo = new THREE.CircleGeometry(.33, 7);
  const sharedMaterials = new Set([
    outlineNormal, outlineCustom, outlineSelected, outlineGhost,
    outlineOccluded, outlineSpawner, outlineRemainder, previewBody, previewEdge, paleRayOutline,
    ...woodMaterials, nailMaterial
  ]);
  shared.add(nailGeo);

  const cardboard = texture(256, 256, ctx => {
    const rand = noise(42);
    ctx.fillStyle = '#e6ded2';
    ctx.fillRect(0, 0, 256, 256);
    ctx.lineWidth = .65;
    for (let i = 0; i < 7100; i++) {
      ctx.strokeStyle = rand() < .56 ? '#f6eee5' : '#8f7a68';
      ctx.globalAlpha = .15 + rand() * .35;
      const x = rand() * 256, y = rand() * 256;
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(x + 1 + rand() * 5, y + rand() * 2 - 1);
      ctx.stroke();
    }
  });
  const parcelGeometries = [0, 1, 2].map(axis => {
    const geometry = parcelGeometry(cube, axis);
    shared.add(geometry);
    return geometry;
  });
  const boxTextures = {
    sides:{filename:'box-sides.png', fallback:'Default cardboard', current:null, version:0},
    edges:{filename:'box-edges.png', fallback:'Default cardboard', current:null, version:0},
  };

  function applyBoxTexture(slot, entry) {
    const previous = slot.current;
    slot.current = entry;
    for (const box of state?.boxes ?? []) {
      const visual = meshes.get(box.id);
      if (visual) paintBox(visual, box);
    }
    if (previous?.local && previous !== entry) previous.map.dispose();
    dirty = true;
  }

  async function decodeBoxTexture(blob) {
    const bitmap = await createImageBitmap(blob);
    try {
      if (bitmap.width !== BOX_TEXTURE_WIDTH || bitmap.height !== BOX_TEXTURE_HEIGHT) {
        throw new Error('Expected 1024 px wide × 512 px high. Received '
          + bitmap.width + ' × ' + bitmap.height + ' px.');
      }
      return texture(BOX_TEXTURE_WIDTH, BOX_TEXTURE_HEIGHT, ctx => {
        ctx.drawImage(cardboard.image, 0, 0, BOX_TEXTURE_WIDTH, BOX_TEXTURE_HEIGHT);
        ctx.drawImage(bitmap, 0, 0);
      });
    } finally {
      bitmap.close();
    }
  }

  for (const [part, slot] of Object.entries(boxTextures)) {
    const input = document.getElementById('box-texture-' + part);
    const status = document.getElementById('box-texture-' + part + '-status');
    async function useProject() {
      const version = ++slot.version;
      input.value = '';
      try {
        slot.project ??= fetch(new URL('./' + slot.filename, import.meta.url), {cache:'no-cache'}).then(async response => {
          if (response.status === 404) return null;
          if (!response.ok) throw new Error('HTTP ' + response.status);
          return {map:await decodeBoxTexture(await response.blob()), name:slot.filename};
        });
        const entry = await slot.project;
        if (version !== slot.version) return;
        applyBoxTexture(slot, entry);
        status.textContent = entry?.name ?? slot.fallback;
      } catch (error) {
        slot.project = null;
        if (version !== slot.version) return;
        applyBoxTexture(slot, null);
        status.textContent = slot.filename + ': ' + error.message;
      }
    }
    input.addEventListener('change', async () => {
      const file = input.files[0];
      if (!file) return;
      const version = ++slot.version;
      try {
        const map = await decodeBoxTexture(file);
        if (version !== slot.version) {
          map.dispose();
          return;
        }
        applyBoxTexture(slot, {map, name:file.name, local:true});
        status.textContent = file.name;
      } catch (error) {
        if (version !== slot.version) return;
        input.value = '';
        status.textContent = error.message || 'This image could not be opened.';
      }
    });
    document.getElementById('box-texture-reset').addEventListener('click', useProject);
    useProject();
  }
  const appearance = document.getElementById('box-texture-dialog');
  document.getElementById('box-appearance').addEventListener('click', () => appearance.showModal());

  const edgeRod = new THREE.CylinderGeometry(1, 1, 1, 4);
  const directionTip = new THREE.ConeGeometry(1.6, 3.8, 3);
  const directionInk = new THREE.MeshBasicMaterial({ color: 0x623899, depthTest: false });
  const yUp = new THREE.Vector3(0, 1, 0);
  const edgeRotations = directions.map(direction => new THREE.Quaternion().setFromUnitVectors(yUp, direction));
  shared.add(edgeRod);
  shared.add(directionTip);
  sharedMaterials.add(directionInk);
  const pickMarquee = marqueePicker(renderer, canvas, cube);

  function parcelColor(type) {
    if (Object.hasOwn(typeColors, type)) return typeColors[type];
    let hash = 0;
    for (const char of type) hash = (hash * 31 + char.codePointAt(0)) >>> 0;
    return new THREE.Color().setHSL((25 + hash % 14) / 360, .22 + (hash % 11) / 100, .73 + (hash % 7) / 100, THREE.SRGBColorSpace);
  }

  function labelMap(name) {
    if (labelTextures.has(name)) return labelTextures.get(name);
    const art = texture(256, 150, ctx => {
      ctx.fillStyle = '#fefdf8';
      ctx.fillRect(0, 0, 256, 150);
      ctx.strokeStyle = '#ddd9ce';
      ctx.lineWidth = 3;
      ctx.strokeRect(2, 2, 252, 146);
      ctx.fillStyle = '#273747';
      ctx.font = 'bold 42px Arial';
      ctx.fillText(name === 'CUSTOM' ? 'CST' : name.slice(0, 5), 14, 51, 142);
      ctx.lineWidth = 5;
      ctx.strokeStyle = '#273747';
      ctx.beginPath();
      ctx.moveTo(216, 47); ctx.lineTo(216, 15);
      ctx.moveTo(205, 26); ctx.lineTo(216, 15); ctx.lineTo(227, 26);
      ctx.stroke();
      const rand = noise(27);
      for (let x = 16; x < 239;) {
        const lineWidth = 2 + Math.floor(rand() * 5);
        ctx.fillRect(x, 64, lineWidth, 45);
        x += lineWidth + 2 + Math.floor(rand() * 5);
      }
      ctx.fillStyle = '#586473';
      ctx.font = '13px monospace';
      ctx.fillText('WAREHOUSE LABEL', 15, 131);
    });
    labelTextures.set(name, art);
    return art;
  }

  function disposeTree(root) {
    root.traverse(object => {
      if (object.isInstancedMesh) object.dispose();
      if (object.geometry && !shared.has(object.geometry)) object.geometry.dispose();
      const materials = Array.isArray(object.material) ? object.material : [object.material];
      for (const material of materials) {
        if (material && !sharedMaterials.has(material)) material.dispose();
      }
    });
  }

  function clear(group) {
    for (const child of [...group.children]) {
      disposeTree(child);
      group.remove(child);
    }
  }

  let state = null;
  let mode = 'perspective';
  let dirty = true;
  let idle = false;
  let idleAllowed = true;
  let lastActivity = performance.now();
  let callbacks = null;
  let pointer = null;
  let dragging = false;
  let gridSize = null;
  const meshes = new Map();
  let downloadUrl = null;

  const activity = () => { lastActivity = performance.now(); };
  for (const event of ['pointermove', 'pointerdown', 'keydown', 'wheel', 'touchstart']) {
    document.addEventListener(event, activity, { passive: true });
  }
  orbit.addEventListener('change', () => { dirty = true; });

  function makePlank(dx, dy, dz, x, y, z, variant) {
    const board = new THREE.Mesh(new THREE.BoxGeometry(dx, dy, dz), woodMaterials[variant]);
    // Run the texture grain along the longest side of each wooden member.
    const uv = board.geometry.attributes.uv;
    for (let i = 0; i < uv.count; i++) {
      const alongY = dy > dx && i >= 8;
      if (alongY) uv.setXY(i, uv.getY(i), 1 - uv.getX(i));
    }
    board.position.set(x, y, z);
    board.castShadow = true;
    board.receiveShadow = true;
    deck.add(board);
  }

  function rebuildDeck(size) {
    clear(deck);
    gridSize = size;
    const [w, l, h] = size;
    const xs = [w * .09, w * .5, w * .91];
    const ys = [l * .07, l * .50, l * .93];
    const footW = w * .16, footL = l * .135;
    xs.forEach((x, i) => {
      makePlank(footW, l, h * .15, x, l / 2, -h * .925, (i + 1) % 4);
      ys.forEach((y, j) => makePlank(footW, footL, h * .53, x, y, -h * .585, (i + j + 1) % 4));
    });
    ys.forEach((y, i) => makePlank(w, footL, h * .16, w / 2, y, -h * .24, (i + 2) % 4));
    const boards = [[.076, .152], [.274, .113], [.5, .156], [.726, .113], [.924, .152]];
    boards.forEach(([x, width], i) => {
      makePlank(w * width, l, h * .16, w * x, l / 2, -.08 * h, i % 4);
      ys.forEach(y => [-1, 1].forEach(side => {
        const nail = new THREE.Mesh(nailGeo, nailMaterial);
        nail.position.set(w * (x + side * width * .27), y, .012);
        deck.add(nail);
      }));
    });

    const span = Math.max(w, l) * 5;
    const floor = new THREE.Mesh(new THREE.PlaneGeometry(span * 2, span * 2), new THREE.ShadowMaterial({ opacity: .22 }));
    floor.position.set(w / 2, l / 2, -h - .45);
    floor.receiveShadow = true;
    deck.add(floor);
    for (const major of [false, true]) {
      const geometry = new THREE.BufferGeometry();
      const vertices = [];
      const gridStep = 10 * Math.max(1, Math.ceil(span / 600));
      const limit = Math.ceil(span / gridStep);
      for (let i = -limit; i <= limit; i++) {
        if ((i % 5 === 0) !== major) continue;
        const t = i * gridStep;
        vertices.push(w / 2 - span, l / 2 + t, -h - .4, w / 2 + span, l / 2 + t, -h - .4);
        vertices.push(w / 2 + t, l / 2 - span, -h - .4, w / 2 + t, l / 2 + span, -h - .4);
      }
      geometry.setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3));
      const material = new THREE.LineBasicMaterial({
        color: major ? 0x98b5d3 : 0xb5c9e0, transparent: true,
        opacity: major ? .40 : .33, depthWrite: false,
      });
      material.onBeforeCompile = shader => {
        shader.uniforms.gridCenter = { value: new THREE.Vector2(w / 2, l / 2) };
        shader.uniforms.fadeDistance = { value: Math.max(w, l) * 2.65 };
        shader.vertexShader = 'varying vec2 gridPoint;\n' + shader.vertexShader.replace(
          '#include <begin_vertex>', '#include <begin_vertex>\ngridPoint = position.xy;');
        shader.fragmentShader = 'varying vec2 gridPoint;\nuniform vec2 gridCenter;\nuniform float fadeDistance;\n'
          + shader.fragmentShader.replace('#include <opaque_fragment>',
            'diffuseColor.a *= 1.0 - smoothstep(fadeDistance * 0.30, fadeDistance, distance(gridPoint, gridCenter));\n#include <opaque_fragment>');
      };
      deck.add(new THREE.LineSegments(geometry, material));
    }

    const radius = Math.max(w, l) * 1.36;
    light.position.set(w * .10, -l * .65, radius * 2);
    light.target.position.set(w / 2, l / 2, Math.max(h * 2, 25));
    Object.assign(light.shadow.camera, { left: -radius, right: radius, top: radius, bottom: -radius, near: 1, far: radius * 6 });
    light.shadow.camera.updateProjectionMatrix();
  }

  function boxVisual(box) {
    const group = new THREE.Group();
    const material = new THREE.MeshStandardMaterial({ map: cardboard, roughness: .90 });
    const body = new THREE.Mesh(cube, material);
    const edge = new THREE.InstancedMesh(edgeRod, outlineNormal, 12);
    edge.frustumCulled = false;
    const sticker = new THREE.Mesh(new THREE.PlaneGeometry(1, 1),
      new THREE.MeshBasicMaterial({ map: labelMap(box.type), polygonOffset: true, polygonOffsetFactor: -1 }));
    group.add(body, edge, sticker);
    let directionArrow = null;
    if (box.kind === 'overflow') {
      directionArrow = new THREE.Mesh(directionTip, directionInk);
      directionArrow.renderOrder = 6;
      group.add(directionArrow);
    }
    body.castShadow = body.receiveShadow = true;
    load.add(group);
    return { group, body, edge, sticker, directionArrow, material, faceMaterials:null, type: box.type, kind: box.kind, key: '' };
  }

  function paintBox(visual, box, position = box.corner_pos, ghost = false) {
    const { body, edge, sticker, directionArrow, group } = visual;
    const [dx, dy, dz] = box.dims;
    const center = position.map((value, i) => value + box.dims[i] / 2);
    group.position.fromArray(center);
    body.scale.set(dx, dy, dz);
    const thickness = Math.min(.38, Math.min(dx, dy, dz) * .06);
    const positionOnEdge = new THREE.Vector3();
    const matrix = new THREE.Matrix4();
    let index = 0;
    for (let axis = 0; axis < 3; axis++) {
      const j = (axis + 1) % 3, k = (axis + 2) % 3;
      const scale = new THREE.Vector3(thickness, box.dims[axis] + thickness * 2, thickness);
      for (const a of [-1, 1]) for (const b of [-1, 1]) {
        positionOnEdge.set(0, 0, 0).setComponent(j, a * box.dims[j] / 2).setComponent(k, b * box.dims[k] / 2);
        edge.setMatrixAt(index++, matrix.compose(positionOnEdge, edgeRotations[axis], scale));
      }
    }
    edge.instanceMatrix.needsUpdate = true;
    const selected = state.selection.includes(box.id);
    const occluded = state.xray && box.occluded;
    const transparent = box.template_ghost || heatActive || (state.xray && !box.overlap && !ghost && !occluded);
    const special = ['spawner', 'overflow', 'substitute'].includes(box.kind);
    const logoMap = special ? null : boxTextures.sides.current?.map;
    const narrowMap = special ? null : boxTextures.edges.current?.map;
    const labelNormal = faces[box.normal];
    if (logoMap || narrowMap) {
      visual.faceMaterials ??= [visual.material, visual.material.clone()];
      body.material = visual.faceMaterials;
      body.geometry = parcelGeometries[largestFaceAxis(box.dims, labelNormal)];
    } else {
      visual.faceMaterials?.[1].dispose();
      visual.faceMaterials = null;
      body.material = visual.material;
      body.geometry = cube;
    }
    const warning = ghost || box.overlap ? 0xf97316 : occluded ? 0xef4444 : null;
    const color = warning ?? (box.kind === 'spawner' ? 0xe0abcd
      : box.kind === 'overflow' ? 0xc6b5e3
      : box.kind === 'substitute' ? 0x88cbc0
      : parcelColor(box.type));
    const opacity = box.template_ghost ? .17 : heatActive ? .34 : transparent ? .25 : ghost ? .65 : 1;
    const maps = [logoMap, narrowMap];
    for (const [index, material] of (visual.faceMaterials ?? [visual.material]).entries()) {
      const map = maps[index] ?? cardboard;
      if (material.map !== map) {
        material.map = map;
        material.needsUpdate = true;
      }
      material.color.set(maps[index] ? (warning ?? 0xffffff) : color);
      if (material.transparent !== (opacity < 1)) material.needsUpdate = true;
      material.transparent = opacity < 1;
      material.opacity = opacity;
      material.depthWrite = opacity === 1;
    }
    body.castShadow = opacity === 1;
    visual.baseOutline = ghost ? outlineGhost : selected ? outlineSelected : box.overlap ? outlineGhost
      : occluded ? outlineOccluded
      : transparent ? paleRayOutline
      : box.kind === 'spawner' ? outlineSpawner
      : box.kind === 'overflow' ? outlineRemainder
      : box.type === 'CUSTOM' ? outlineCustom : outlineNormal;
    edge.material = visual.baseOutline;
    edge.renderOrder = selected ? 4 : 0;
    if (!ghost && meshes.has(box.id)) scanEdge(box.id);
    if (directionArrow) {
      const dir = new THREE.Vector3(...faces[box.direction]);
      directionArrow.position.set(0, 0, dz / 2 + 1.8);
      if (dir.z < 0) directionArrow.position.z = -dz / 2 - 1.8;
      directionArrow.quaternion.setFromUnitVectors(yUp, dir);
    }

    const normal = new THREE.Vector3(...faces[scanFaces.get(box.id) ?? box.normal]);
    const vertical = Math.abs(normal.z) === 1 ? new THREE.Vector3(0, 1, 0) : zUp;
    const right = new THREE.Vector3().crossVectors(vertical, normal).normalize();
    const up = new THREE.Vector3().crossVectors(normal, right).normalize();
    const dims = new THREE.Vector3(dx, dy, dz);
    const absolute = vector => new THREE.Vector3(Math.abs(vector.x), Math.abs(vector.y), Math.abs(vector.z));
    const faceWidth = dims.dot(absolute(right)), faceHeight = dims.dot(absolute(up));
    const labelWidth = Math.min(faceWidth * .66, faceHeight * 1.10, 23);
    const labelHeight = labelWidth * 150 / 256;
    sticker.scale.set(labelWidth, labelHeight, 1);
    sticker.position.copy(normal).multiplyScalar(dims.dot(absolute(normal)) * .5 + .055);
    sticker.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(right, up, normal));
    sticker.material.transparent = transparent;
    sticker.material.opacity = heatActive ? .22 : transparent ? .34 : 1;
    sticker.material.depthWrite = !transparent;
    sticker.material.needsUpdate = true;
  }

  const colors = [0xe34f64, 0x22a574, 0x2785eb];
  const turnRadius = 5.2;
  const moveBases = [];
  const turnHandles = [];
  let highlighted = null;

  function handleMaterial(color) {
    return new THREE.MeshBasicMaterial({ color, transparent: true, depthTest: false, depthWrite: false });
  }

  function glowMaterial(color) {
    return new THREE.MeshBasicMaterial({ color, transparent: true, opacity: .31, depthTest: false, depthWrite: false });
  }

  directions.forEach((dir, axis) => {
    const base = new THREE.Group();
    const material = handleMaterial(colors[axis]);
    const shaft = new THREE.Mesh(new THREE.CylinderGeometry(.70, .70, 17, 9), material);
    const head = new THREE.Mesh(new THREE.ConeGeometry(1.95, 4.6, 12), material);
    shaft.position.y = 8.5;
    head.position.y = 19;
    shaft.renderOrder = head.renderOrder = 8;
    const visual = new THREE.Group();
    visual.quaternion.copy(edgeRotations[axis]);
    const glow = new THREE.Mesh(shaft.geometry, glowMaterial(colors[axis]));
    glow.position.copy(shaft.position);
    glow.scale.set(2.5, 1, 2.5);
    glow.renderOrder = 9;
    glow.visible = false;
    visual.add(shaft, head, glow);
    base.position.set(-2.2, -2.2, -1.1);
    base.position.setComponent(axis, 0);
    moveBases.push({ base, material, shaft, head, glow, axis, action: 'move' });
    base.add(visual);
    gizmo.add(base);

    const j = (axis + 1) % 3, k = (axis + 2) % 3;
    const points = Array.from({ length: 19 }, (_, i) => {
      const angle = -Math.PI * .83 + i * Math.PI * 1.53 / 18;
      return directions[j].clone().multiplyScalar(turnRadius * Math.cos(angle))
        .addScaledVector(directions[k], turnRadius * Math.sin(angle));
    });
    const curve = new THREE.CatmullRomCurve3(points);
    const path = new THREE.TubeGeometry(curve, 22, .58, 8);
    const brightPath = new THREE.TubeGeometry(curve, 22, .96, 8);
    const glowPath = new THREE.TubeGeometry(curve, 22, 1.45, 8);
    const headShape = new THREE.ConeGeometry(1.32, 2.5, 9);
    for (const sign of [-1, 1]) {
      const handle = new THREE.Group();
      const ink = handleMaterial(colors[axis]);
      const arc = new THREE.Mesh(path, ink);
      const tip = new THREE.Mesh(headShape, ink);
      const glow = new THREE.Mesh(glowPath, glowMaterial(colors[axis]));
      glow.renderOrder = 9;
      glow.visible = false;
      tip.position.copy(curve.getPoint(1));
      tip.quaternion.setFromUnitVectors(yUp, curve.getTangent(1));
      arc.renderOrder = tip.renderOrder = 8;
      handle.add(arc, tip, glow);
      gizmo.add(handle);
      turnHandles.push({ handle, axis, sign, points, j, k, arc, path, brightPath, head: tip, glow, material: ink, action: 'turn' });
    }
  });
  const hub = new THREE.Mesh(new THREE.SphereGeometry(1.3, 10, 6),
    handleMaterial(0x0295db));
  hub.renderOrder = 9;
  gizmo.add(hub);
  gizmo.visible = false;

  function highlight(hit) {
    if (highlighted === hit) return;
    for (const item of [highlighted, hit]) {
      if (!item) continue;
      const active = item === hit;
      item.material.color.setHex(colors[item.axis]);
      if (active) item.material.color.lerp(new THREE.Color(0xffffff), .36).multiplyScalar(1.45);
      if (item.arc) item.arc.geometry = active ? item.brightPath : item.path;
      else item.shaft.scale.set(active ? 1.65 : 1, 1, active ? 1.65 : 1);
      item.head.scale.setScalar(active ? 1.23 : 1);
      item.glow.visible = active;
      for (const part of [item.arc ?? item.shaft, item.head]) part.renderOrder = active ? 10 : 8;
    }
    highlighted = hit;
    dirty = true;
  }

  function gizmoPosition(box, position) {
    gizmo.position.fromArray(position);
    for (const { handle, axis, sign } of turnHandles) {
      handle.position.fromArray(box.dims.map(size => size / 2));
      handle.position.setComponent(axis, sign > 0 ? box.dims[axis] + 1.8 : -1.8);
    }
    gizmo.updateMatrixWorld(true);
  }

  function faceHandleVisibility() {
    const towardCamera = camera.getWorldDirection(new THREE.Vector3()).negate();
    for (const { handle, axis, sign } of turnHandles) {
      handle.visible = sign * towardCamera.getComponent(axis) > .16;
    }
  }

  function update(json) {
    const first = !state;
    state = JSON.parse(json);
    if (!gridSize || gridSize.some((value, i) => value !== state.pallet[i])) rebuildDeck(state.pallet);
    const ids = new Set(state.boxes.map(box => box.id));
    for (const [id, visual] of meshes) {
      if (!ids.has(id)) {
        load.remove(visual.group);
        disposeTree(visual.group);
        meshes.delete(id);
      }
    }
    for (const box of state.boxes) {
      let visual = meshes.get(box.id);
      if (visual && (visual.type !== box.type || visual.kind !== box.kind)) {
        load.remove(visual.group);
        disposeTree(visual.group);
        visual = undefined;
      }
      if (!visual) {
        visual = boxVisual(box);
        meshes.set(box.id, visual);
      }
      const key = JSON.stringify([box, state.xray, state.selection.includes(box.id)]);
      if (visual.key !== key) {
        paintBox(visual, box);
        visual.key = key;
      }
    }
    const selected = state.boxes.find(box => box.id === state.selected);
    gizmo.visible = Boolean(selected && state.editable && !state.painting);
    if (!gizmo.visible) highlight(null);
    canvas.classList.toggle('painting', state.painting);
    if (selected) gizmoPosition(selected, selected.corner_pos);
    clear(links);
    if (selected?.batch !== undefined) {
      const members = state.boxes.filter(box => box.batch === selected.batch);
      const anchor = members.find(box => box.kind === 'overflow') ?? members[0];
      const center = box => new THREE.Vector3(...box.corner_pos.map((p, i) => p + box.dims[i] / 2));
      for (const member of members) {
        if (member === anchor) continue;
        const geometry = new THREE.BufferGeometry().setFromPoints([center(anchor), center(member)]);
        const line = new THREE.Line(geometry, new THREE.LineDashedMaterial({
          color: 0x9156c4, dashSize: 2, gapSize: 1.5, transparent: true, opacity: .72, depthTest: false
        }));
        line.computeLineDistances();
        line.renderOrder = 5;
        links.add(line);
      }
    }
    clear(guides);
    if (first) fit('perspective');
    renderer.shadowMap.needsUpdate = dirty = true;
  }

  function preview(json) {
    const box = state.boxes.find(item => item.id === state.selected);
    if (!box || !meshes.has(box.id)) return;
    const data = json ? JSON.parse(json) : null;
    clear(guides);
    const items = data?.boxes ?? state.boxes.filter(item => state.selection.includes(item.id));
    for (const item of items) {
      const visual = meshes.get(item.id);
      const current = state.boxes.find(entry => entry.id === item.id);
      paintBox(visual, { ...current, ...item }, item.corner_pos, Boolean(data?.invalid));
      visual.key = '';
    }
    gizmoPosition(box, data?.position ?? box.corner_pos);
    if (data) {
      for (const [axis, value] of data.guides) {
        const [w, l] = state.pallet;
        const points = axis === 0 ? [[value, -4, .17], [value, l + 4, .17]]
          : axis === 1 ? [[-4, value, .17], [w + 4, value, .17]]
          : [[-4, data.position[1], value], [w + 4, data.position[1], value]];
        const geometry = new THREE.BufferGeometry().setFromPoints(points.map(p => new THREE.Vector3(...p)));
        guides.add(new THREE.Line(geometry, new THREE.LineBasicMaterial({ color: 0x259ee0, depthTest: false })));
      }
    }
    renderer.shadowMap.needsUpdate = dirty = true;
  }

  function previewFaces(json) {
    clear(facePreview);
    for (const box of JSON.parse(json)) {
      const ghost = new THREE.Group();
      ghost.position.fromArray(box.corner_pos.map((p, i) => p + box.dims[i] / 2));
      ghost.scale.fromArray(box.dims);
      ghost.add(new THREE.Mesh(cube, previewBody), new THREE.LineSegments(edges, previewEdge));
      facePreview.add(ghost);
    }
    dirty = true;
  }

  function bounds() {
    const [w, l, h] = state?.pallet ?? [80, 120, 14];
    const area = new THREE.Box3(new THREE.Vector3(0, 0, -h), new THREE.Vector3(w, l, 0));
    for (const box of state?.boxes ?? []) {
      area.expandByPoint(new THREE.Vector3(...box.corner_pos));
      area.expandByPoint(new THREE.Vector3(...box.corner_pos.map((p, i) => p + box.dims[i])));
    }
    return area;
  }

  function setFrusta(aspect, halfHeight) {
    perspective.aspect = aspect;
    orthographic.left = -halfHeight * aspect;
    orthographic.right = halfHeight * aspect;
    orthographic.top = halfHeight;
    orthographic.bottom = -halfHeight;
  }

  function setProjection(useOrthographic) {
    const next = useOrthographic ? orthographic : perspective;
    if (camera === next) return;
    const offset = camera.position.clone().sub(orbit.target);
    const distance = offset.length();
    const tangent = Math.tan(THREE.MathUtils.degToRad(perspective.fov / 2));
    if (useOrthographic) {
      setFrusta(perspective.aspect, distance * tangent / perspective.zoom);
    } else {
      offset.setLength(THREE.MathUtils.clamp(orthographic.top / orthographic.zoom / tangent,
        orbit.minDistance, orbit.maxDistance));
    }
    next.position.copy(orbit.target).add(offset);
    next.quaternion.copy(camera.quaternion);
    next.far = Math.max(camera.far, next.far);
    next.zoom = 1;
    camera = next;
    orbit.object = camera;
    camera.updateProjectionMatrix();
    orbit.update();
    activity();
    dirty = true;
  }

  function fit(view = mode, useOrthographic = camera === orthographic) {
    scanTurn = null;
    mode = view;
    idleAllowed = view === 'perspective';
    activity();
    const area = bounds();
    const center = area.getCenter(new THREE.Vector3());
    // Fit the projected bounding box against both viewport dimensions.
    const direction = new THREE.Vector3(...(
      view === 'top' ? [0, -.00002, 1] : view === 'front' ? [0, -1, 0] : [1, -1.57, 1.13]
    )).normalize();
    const lateral = new THREE.Vector3().crossVectors(zUp, direction).normalize();
    const vertical = new THREE.Vector3().crossVectors(direction, lateral).normalize();
    const aspect = Math.max(.01, mount.clientWidth / Math.max(1, mount.clientHeight));
    const tan = Math.tan(THREE.MathUtils.degToRad(perspective.fov / 2));
    let distance = 30, orthoHeight = 32;
    for (const x of [area.min.x, area.max.x]) for (const y of [area.min.y, area.max.y]) {
      for (const z of [area.min.z, area.max.z]) {
        const p = new THREE.Vector3(x, y, z).sub(center);
        const extent = Math.max(Math.abs(p.dot(lateral)) / aspect, Math.abs(p.dot(vertical)));
        distance = Math.max(distance, extent / (tan * .81) + p.dot(direction));
        orthoHeight = Math.max(orthoHeight, extent / .77);
      }
    }
    camera = useOrthographic ? orthographic : perspective;
    orbit.object = camera;
    orbit.enableRotate = view === 'perspective';
    orbit.mouseButtons.LEFT = orbit.enableRotate ? THREE.MOUSE.ROTATE : THREE.MOUSE.PAN;
    orbit.maxDistance = Math.max(16000, distance * 10);
    camera.far = Math.max(20000, distance * 30);
    setFrusta(aspect, orthoHeight);
    camera.zoom = 1;
    if (view === 'perspective') center.addScaledVector(vertical, -Math.min(11, (area.max.z - area.min.z) * .16));
    camera.position.copy(center).addScaledVector(direction, distance);
    orbit.target.copy(center);
    camera.updateProjectionMatrix();
    orbit.update();
    dirty = true;
  }

  let previousAspect = 0;
  new ResizeObserver(() => {
    const width = mount.clientWidth, height = mount.clientHeight;
    if (!width || !height) return;
    renderer.setSize(width, height, false);
    const aspect = width / height;
    if (!previousAspect || Math.abs(previousAspect - aspect) > .12) fit();
    previousAspect = aspect;
    perspective.aspect = aspect;
    orthographic.right = orthographic.top * aspect;
    orthographic.left = -orthographic.right;
    camera.updateProjectionMatrix();
    dirty = true;
  }).observe(mount);

  const raycaster = new THREE.Raycaster();
  function ray(x, y) {
    const rect = canvas.getBoundingClientRect();
    const ndc = new THREE.Vector2((x - rect.left) / rect.width * 2 - 1, 1 - (y - rect.top) / rect.height * 2);
    camera.updateMatrixWorld();
    raycaster.setFromCamera(ndc, camera);
    return raycaster;
  }

  function axisProjection(axis) {
    const origin = gizmo.position.clone().add(moveBases[axis].base.position);
    return screenVector(origin, directions[axis], 8).toArray();
  }

  function screenPoint(worldPoint) {
    const rect = canvas.getBoundingClientRect();
    camera.updateMatrixWorld();
    const point = worldPoint.clone().project(camera);
    return new THREE.Vector2(rect.left + (point.x + 1) * rect.width / 2,
      rect.top + (1 - point.y) * rect.height / 2);
  }

  function screenVector(origin, direction, size) {
    return screenPoint(origin.clone().addScaledVector(direction, size)).sub(screenPoint(origin)).divideScalar(size);
  }

  function rayArgs(x, y) {
    const worldRay = ray(x, y).ray;
    return [...worldRay.origin.toArray(), ...worldRay.direction.toArray()];
  }

  function gizmoHit(x, y) {
    if (!gizmo.visible) return null;
    faceHandleVisibility();
    const target = new THREE.Vector2(x, y);
    function segmentDistance(a, b) {
      const step = b.clone().sub(a);
      const t = THREE.MathUtils.clamp(target.clone().sub(a).dot(step) / Math.max(.001, step.lengthSq()), 0, 1);
      return target.distanceTo(a.clone().addScaledVector(step, t));
    }
    let best = null, score = 11;
    for (const item of moveBases) {
      const start = item.base.getWorldPosition(new THREE.Vector3());
      const a = screenPoint(start);
      const b = screenPoint(start.clone().addScaledVector(directions[item.axis], 21));
      if (a.distanceTo(b) < 6) continue;
      const distance = segmentDistance(a.clone().lerp(b, .12), b);
      if (distance < score) [best, score] = [item, distance];
    }
    for (const item of turnHandles) {
      if (!item.handle.visible) continue;
      const center = item.handle.getWorldPosition(new THREE.Vector3());
      const points = item.points.map(point => screenPoint(center.clone().add(point)));
      const distance = Math.min(...points.slice(1).map((point, i) => segmentDistance(points[i], point)));
      const u = screenVector(center, directions[item.j], turnRadius).multiplyScalar(turnRadius);
      const v = screenVector(center, directions[item.k], turnRadius).multiplyScalar(turnRadius);
      const relative = target.clone().sub(screenPoint(center));
      const area = u.cross(v);
      const inner = Math.abs(area) > 18 &&
        Math.hypot(relative.cross(v) / area, u.cross(relative) / area) <= 1;
      const rank = inner ? Math.min(distance, 6.5) : distance;
      if (rank < score) [best, score] = [item, rank];
    }
    return best;
  }

  function faceMotion(gesture, x, y, moved) {
    const { face } = gesture;
    if (!face) return;
    if (!moved) {
      callbacks.faceMove(face.axis, 0, false);
      return;
    }
    const origin = new THREE.Vector3(...face.point);
    const delta = new THREE.Vector2(x - gesture.x, y - gesture.y);
    let best = face.axis, travel = face.sign, score = -Infinity;
    for (let axis = 0; axis < 3; axis++) {
      const step = screenVector(origin, directions[axis], face.dims[axis]).multiplyScalar(face.dims[axis]);
      if (step.lengthSq() < 12) continue;
      const dot = delta.dot(step);
      if (axis === face.axis && Math.sign(dot) !== face.sign) continue;
      const alignment = Math.abs(dot) / step.length() - (axis === face.axis ? .7 : 0);
      if (alignment > score) {
        [best, travel, score] = [axis, dot / step.lengthSq(), alignment];
      }
    }
    callbacks.faceMove(best, travel, true);
  }

  function drawSelection(gesture, x, y) {
    const bounds = canvas.getBoundingClientRect();
    const left = Math.max(0, Math.min(gesture.x, x) - bounds.left);
    const top = Math.max(0, Math.min(gesture.y, y) - bounds.top);
    const right = Math.min(bounds.width, Math.max(gesture.x, x) - bounds.left);
    const bottom = Math.min(bounds.height, Math.max(gesture.y, y) - bounds.top);
    Object.assign(marquee.style, {
      left: `${left}px`, top: `${top}px`,
      width: `${Math.max(1, right - left)}px`, height: `${Math.max(1, bottom - top)}px`
    });
    return [left, top, right, bottom];
  }

  function endSelection() {
    marquee.hidden = true;
    canvas.classList.remove('selecting');
    orbit.enabled = true;
  }

  function cancelSelection() {
    if (pointer?.action !== 'select') return;
    const { id } = pointer;
    pointer = null;
    if (canvas.hasPointerCapture(id)) canvas.releasePointerCapture(id);
    endSelection();
  }

  document.addEventListener('mousedown', event => {
    if (event.button === 1) event.preventDefault();
  }, true);
  canvas.addEventListener('auxclick', event => {
    if (event.button === 1 || event.button === 2) event.preventDefault();
  });
  canvas.addEventListener('contextmenu', event => event.preventDefault());
  canvas.addEventListener('pointerdown', event => {
    if (!callbacks || !event.isPrimary) return;
    const { clientX: x, clientY: y } = event;
    if (event.button === 2) {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (dragging || pointer) return;
      highlight(null);
      viewport.focus({ preventScroll: true });
      pointer = { id: event.pointerId, x, y, action: 'select', additive: event.shiftKey };
      orbit.enabled = false;
      marquee.hidden = false;
      canvas.classList.add('selecting');
      drawSelection(pointer, x, y);
      canvas.setPointerCapture(event.pointerId);
      return;
    }
    if (event.button !== 0) return;
    if (dragging) {
      event.stopImmediatePropagation();
      callbacks.finish(true);
      return;
    }
    const arrow = !event.shiftKey && gizmoHit(x, y);
    if (arrow?.action === 'move') {
      event.stopImmediatePropagation();
      viewport.focus({ preventScroll: true });
      const { axis, action } = arrow;
      highlight(arrow);
      const [vx, vy] = axisProjection(axis);
      callbacks.start(axis, x, y, vx, vy);
      if (dragging) {
        pointer = { id: event.pointerId, x, y, action };
        canvas.setPointerCapture(event.pointerId);
      }
      return;
    }
    const faceResult = !event.shiftKey && state.editable && callbacks.faceStart(...rayArgs(x, y));
    const face = faceResult ? JSON.parse(faceResult) : null;
    if (face || arrow) {
      event.stopImmediatePropagation();
      viewport.focus({ preventScroll: true });
      pointer = { id: event.pointerId, x, y, action: 'face', turn: arrow || null,
        face };
      if (state.painting) faceMotion(pointer, x, y, false);
      orbit.enabled = false;
      canvas.setPointerCapture(event.pointerId);
      return;
    }
    pointer = { id: event.pointerId, x, y, action: 'pick', additive: event.shiftKey };
  }, true);

  window.addEventListener('pointermove', event => {
    if (dragging && event.isPrimary && callbacks) callbacks.move(event.clientX, event.clientY);
    if (pointer?.action === 'select' && pointer.id === event.pointerId) {
      drawSelection(pointer, event.clientX, event.clientY);
    } else if (pointer?.action === 'face' && pointer.id === event.pointerId) {
      const moved = Math.hypot(event.clientX - pointer.x, event.clientY - pointer.y) >= 5;
      if (moved) highlight(null);
      if (moved || state.painting || pointer.moved) faceMotion(pointer, event.clientX, event.clientY, moved);
      pointer.moved = moved;
    } else if (event.target === canvas && !pointer && !dragging) {
      const hit = event.shiftKey ? null : gizmoHit(event.clientX, event.clientY);
      highlight(hit);
      canvas.classList.toggle('over-handle', Boolean(hit));
      canvas.title = hit ? (hit.action === 'turn' ? 'Rotate +90° about ' : 'Move along ') + 'XYZ'[hit.axis] : '';
    }
  }, { passive: true });
  canvas.addEventListener('pointerup', event => {
    if (!pointer || pointer.id !== event.pointerId || !callbacks) return;
    const gesture = pointer;
    const { action, x, y, additive } = gesture;
    pointer = null;
    const moved = Math.hypot(event.clientX - x, event.clientY - y) >= 5;
    if (action === 'select') {
      event.preventDefault();
      const rect = drawSelection(gesture, event.clientX, event.clientY);
      endSelection();
      const hits = pickMarquee(rect, camera, state);
      callbacks.selectRect(JSON.stringify(hits), additive || event.shiftKey);
    } else if (action === 'move') callbacks.finish(true);
    else if (action === 'face') {
      orbit.enabled = true;
      if (gesture.face && (moved || state.painting)) {
        faceMotion(gesture, event.clientX, event.clientY, moved);
        callbacks.faceFinish(true);
      } else {
        if (gesture.face) callbacks.faceFinish(false);
        if (!moved && gesture.turn) callbacks.rotate(gesture.turn.axis);
        else if (!moved) callbacks.pick(...rayArgs(event.clientX, event.clientY), false);
      }
    } else if (!moved) {
      callbacks.pick(...rayArgs(event.clientX, event.clientY), additive || event.shiftKey);
      viewport.focus({ preventScroll: true });
    }
  });
  function cancelPointer() {
    cancelSelection();
    if (dragging && callbacks) callbacks.finish(false);
    if (pointer?.action === 'face') {
      orbit.enabled = true;
      callbacks.faceFinish(false);
    }
    pointer = null;
    highlight(null);
  }
  canvas.addEventListener('pointercancel', cancelPointer);
  canvas.addEventListener('pointerleave', () => {
    if (!pointer && !dragging) highlight(null);
    canvas.classList.remove('over-handle');
  });
  window.addEventListener('blur', cancelPointer);

  let previous = performance.now();
  function frame(now) {
    const delta = Math.min((now - previous) / 1000, .05);
    previous = now;
    if (scanTurn && (scanTurn.camera !== camera || pointer)) scanTurn = null;
    if (scanTurn) {
      const turn = scanTurn;
      const t = Math.min(1, (now - turn.start) / 650);
      const ease = t * t * (3 - 2 * t);
      const azimuth = turn.azimuth + turn.swing * ease;
      const pitch = turn.pitch + (turn.endPitch - turn.pitch) * ease;
      const planar = turn.distance * Math.cos(pitch);
      camera.position.copy(orbit.target).add(new THREE.Vector3(
        planar * Math.cos(azimuth), planar * Math.sin(azimuth), turn.distance * Math.sin(pitch)));
      if (t === 1) scanTurn = null;
      dirty = true;
    }
    orbit.autoRotate = !scanOn && idle && idleAllowed && !dragging && !pointer && now - lastActivity >= 3000;
    orbit.autoRotateSpeed = .52;
    if (!dragging && pointer?.action !== 'select' && pointer?.action !== 'face') orbit.update(delta);
    if (heatPeak.visible) {
      const pulse = (Math.sin(now * .006) + 1) / 2;
      marker.material.opacity = .58 + pulse * .42;
      marker.scale.setScalar(1.05 + pulse * .56);
      halo.material.opacity = .10 + pulse * .17;
      halo.scale.setScalar(2.2 + pulse * 1.4);
      dirty = true;
    }
    if (dirty) {
      if (gizmo.visible) faceHandleVisibility();
      renderer.render(world, camera);
    }
    dirty = false;
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);

  const jsonUrl = payload => URL.createObjectURL(new Blob([payload], { type: 'application/json;charset=utf-8' }));
  function releaseDownload() {
    if (downloadUrl) URL.revokeObjectURL(downloadUrl);
    downloadUrl = null;
  }

  function prepareGroupExport(filename, payload) {
    releaseDownload();
    const blob = new Blob([payload], { type: 'application/json;charset=utf-8' });
    const link = document.getElementById('group-download');
    const save = document.getElementById('group-save-file');
    const copy = document.getElementById('group-copy');
    const text = document.getElementById('exported-json');
    const status = document.getElementById('group-export-status');
    downloadUrl = URL.createObjectURL(new Blob([payload], { type: 'application/octet-stream' }));
    link.href = downloadUrl;
    link.download = filename;
    link.addEventListener('click', () => {
      status.textContent = 'Download requested. Check your browser downloads, or use Save JSON or Copy JSON.';
    });
    save.hidden = typeof window.showSaveFilePicker !== 'function';
    save.addEventListener('click', async () => {
      try {
        const handle = await window.showSaveFilePicker({
          suggestedName: filename,
          types: [{ description: 'STPal group JSON', accept: { 'application/json': ['.json'] } }]
        });
        const writable = await handle.createWritable();
        await writable.write(blob);
        await writable.close();
        status.textContent = 'JSON file saved.';
      } catch (error) {
        if (error.name === 'AbortError') return;
        status.textContent = 'The file could not be saved here. Use Download JSON or Copy JSON.';
      }
    });
    copy.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(payload);
        status.textContent = 'JSON copied to clipboard.';
      } catch {
        text.focus();
        text.select();
        status.textContent = 'JSON selected. Press Ctrl+C to copy it.';
      }
    });
  }

  return {
    update, setScanFaces, clearScan, scanDone, scanHighlight, scanFollow, setReconstructionHeat,
    cancelScanFollow() { scanTurn = null; },
    preview, previewFaces, fit, setProjection, axisProjection, releaseDownload, prepareGroupExport, cancelSelection,
    async chooseBatchFolder() {
      if (typeof window.showDirectoryPicker !== 'function') {
        return { cancelled: false, error: 'Folder export needs a browser with directory access, such as Chrome or Edge on localhost or HTTPS.' };
      }
      try {
        const handle = await window.showDirectoryPicker({ mode: 'readwrite', id: 'stpal-batch' });
        return { handle, cancelled: false, error: null };
      } catch (error) {
        const cancelled = error.name === 'AbortError';
        return { cancelled, error: cancelled ? null : 'Unable to open the destination folder. ' + error.message };
      }
    },
    async existingBatchFile(folder, filenames) {
      const expected = new Set(JSON.parse(filenames).map(name => name.toLowerCase()));
      for await (const name of folder.keys()) {
        if (expected.has(name.toLowerCase())) return name;
      }
      return null;
    },
    async writeBatchFile(folder, filename, payload) {
      try {
        await folder.getFileHandle(filename);
        throw new Error(filename + ' already exists.');
      } catch (error) {
        if (error.name !== 'NotFoundError') throw error;
      }
      const file = await folder.getFileHandle(filename, { create: true });
      let writable;
      try {
        writable = await file.createWritable();
        await writable.write(payload);
        await writable.close();
      } catch (error) {
        try {
          if (writable) await writable.abort();
          await folder.removeEntry(filename);
        } catch {
          // Preserve the original write error.
        }
        throw error;
      }
    },
    downloadJson(filename, payload) {
      const url = jsonUrl(payload);
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    },
    releaseFace() {
      if (pointer?.action !== 'face') return;
      if (canvas.hasPointerCapture(pointer.id)) canvas.releasePointerCapture(pointer.id);
      pointer = null;
      orbit.enabled = true;
    },
    bind(events) { callbacks = events; },
    setIdle(enabled) { idle = enabled; activity(); },
    setDragging(enabled) {
      dragging = enabled;
      orbit.enabled = !enabled;
      canvas.classList.toggle('moving', enabled);
      activity();
    },
    ready() {
      clearTimeout(bootTimeout);
      document.getElementById('boot').hidden = true;
    },
  };
}

try {
  window.palletScene = initialize();
} catch (error) {
  console.error(error);
  window.palletSceneError = true;
  showBootError('A WebGL 2 renderer is unavailable. Enable browser hardware acceleration and reload.');
}
window.refreshIcons = () => window.lucide?.createIcons();
document.addEventListener('DOMContentLoaded', window.refreshIcons, { once: true });
