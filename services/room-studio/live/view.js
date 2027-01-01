import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { RectAreaLightUniformsLib } from 'three/examples/jsm/lights/RectAreaLightUniformsLib.js';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

// ---------------------------------------------------------------- where one can stand
// docs/live-room.md: stay on `floor`, keep GAP inches from every box that starts below 40 inches, unless it is an open door.
export const GAP = 10;
const CELL = 2;

export function makeWalker(floor, things, isOpen = () => false) {
  const blocks = [];
  for (const t of things || []) {
    if (t.group === 'shell' || !t.box || t.box[0][2] >= 40) continue;
    blocks.push({ id: t.id, open: Boolean(t.open), x0: t.box[0][0] - GAP, y0: t.box[0][1] - GAP, x1: t.box[1][0] + GAP, y1: t.box[1][1] + GAP });
  }
  const inFloor = (x, y) => floor.some((r) => x >= r[0] && x <= r[2] && y >= r[1] && y <= r[3]);
  const valid = (x, y) => inFloor(x, y) && !blocks.some((b) => x > b.x0 && x < b.x1 && y > b.y0 && y < b.y1 && !(b.open && isOpen(b.id)));
  const bx0 = Math.min(...floor.map((r) => r[0])), by0 = Math.min(...floor.map((r) => r[1]));
  const nx = Math.ceil((Math.max(...floor.map((r) => r[2])) - bx0) / CELL) + 1, ny = Math.ceil((Math.max(...floor.map((r) => r[3])) - by0) / CELL) + 1;
  let ok = null;
  const cellAt = (i, j) => [bx0 + i * CELL, by0 + j * CELL];
  const refresh = () => {
    ok = new Uint8Array(nx * ny);
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) ok[j * nx + i] = valid(...cellAt(i, j)) ? 1 : 0;
  };
  const grid = () => { if (!ok) refresh(); return ok; };

  const los = (ax, ay, bx, by) => {
    const n = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / 1.5));
    for (let k = 1; k <= n; k++) if (!valid(ax + ((bx - ax) * k) / n, ay + ((by - ay) * k) / n)) return false;
    return true;
  };

  function nearest(x, y) {
    if (valid(x, y)) return [x, y];
    const g = grid(), ci = Math.round((x - bx0) / CELL), cj = Math.round((y - by0) / CELL);
    let best = null, bd = Infinity;
    for (let r = 0; r < Math.max(nx, ny); r++) {
      for (let j = Math.max(0, cj - r); j <= Math.min(ny - 1, cj + r); j++) {
        for (let i = Math.max(0, ci - r); i <= Math.min(nx - 1, ci + r); i++) {
          if (Math.max(Math.abs(i - ci), Math.abs(j - cj)) !== r || !g[j * nx + i]) continue;
          const [px, py] = cellAt(i, j), d = Math.hypot(px - x, py - y);
          if (d < bd) { bd = d; best = [px, py]; }
        }
      }
      if (best && r * CELL > bd) break;
    }
    return best;
  }

  /** One small move, sliding along whatever is in the way. */
  function slide(x, y, dx, dy) {
    const n = Math.max(1, Math.ceil(Math.hypot(dx, dy) / 2));
    for (let k = 0; k < n; k++) {
      const sx = dx / n, sy = dy / n;
      if (valid(x + sx, y + sy)) { x += sx; y += sy; }
      else if (valid(x + sx, y)) x += sx;
      else if (valid(x, y + sy)) y += sy;
    }
    return [x, y];
  }

  /** Points to walk through: as close to (tx, ty) as one can get, going around things. */
  function route(fx, fy, tx, ty) {
    const g = grid(), start = nearest(fx, fy);
    if (!start) return { pts: [[fx, fy]], end: [fx, fy] };
    const si = clampI(Math.round((start[0] - bx0) / CELL), nx), sj = clampI(Math.round((start[1] - by0) / CELL), ny);
    let s0 = sj * nx + si;
    if (!g[s0]) { const c = nearest(...cellAt(si, sj)); s0 = Math.round((c[1] - by0) / CELL) * nx + Math.round((c[0] - bx0) / CELL); }
    const parent = new Int32Array(nx * ny).fill(-2);
    parent[s0] = -1;
    const queue = [s0];
    let best = s0, bd = Infinity;
    for (let q = 0; q < queue.length; q++) {
      const c = queue[q], ci = c % nx, cj = (c / nx) | 0, [px, py] = cellAt(ci, cj), d = Math.hypot(px - tx, py - ty);
      if (d < bd) { bd = d; best = c; }
      for (let dj = -1; dj <= 1; dj++) {
        for (let di = -1; di <= 1; di++) {
          if (!di && !dj) continue;
          const i = ci + di, j = cj + dj;
          if (i < 0 || j < 0 || i >= nx || j >= ny || !g[j * nx + i] || parent[j * nx + i] !== -2) continue;
          if (di && dj && !(g[cj * nx + i] && g[j * nx + ci])) continue;
          parent[j * nx + i] = c;
          queue.push(j * nx + i);
        }
      }
    }
    const cells = [];
    for (let c = best; c !== -1; c = parent[c]) cells.push(cellAt(c % nx, (c / nx) | 0));
    cells.reverse();
    let end = cells[cells.length - 1];
    if (valid(tx, ty) && Math.hypot(end[0] - tx, end[1] - ty) <= CELL * 1.5) end = [tx, ty];
    const raw = [[fx, fy], ...cells.slice(1, -1), end];
    const pts = [raw[0]];
    for (let i = 0; i < raw.length - 1;) {
      let j = raw.length - 1;
      while (j > i + 1 && !los(raw[i][0], raw[i][1], raw[j][0], raw[j][1])) j--;
      pts.push(raw[j]);
      i = j;
    }
    return { pts, end };
  }

  return { valid, slide, route, nearest, refresh, los };
}

const clampI = (v, n) => Math.max(0, Math.min(n - 1, v));

const DEG = Math.PI / 180;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const toThree = (p) => new THREE.Vector3(p[0], p[2], p[1]);
const toRoom = (v) => [v.x, v.z, v.y];

// World-inch box projection (1 UV unit = 24 inches) so grain scale matches across all part sizes.
function applyBoxUVs(geom) {
  const pos = geom.getAttribute('position');
  const norm = geom.getAttribute('normal');
  if (!pos || !norm) return geom;
  const uvs = new Float32Array(pos.count * 2);
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    const nx = Math.abs(norm.getX(i)), ny = Math.abs(norm.getY(i)), nz = Math.abs(norm.getZ(i));
    let u, v;
    if (nx >= ny && nx >= nz) { u = z / 24; v = y / 24; }
    else if (ny >= nx && ny >= nz) { u = x / 24; v = z / 24; }
    else { u = x / 24; v = y / 24; }
    uvs[i * 2] = u;
    uvs[i * 2 + 1] = v;
  }
  geom.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  return geom;
}

function makeGrainTexture(kind) {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 256;
  const ctx = c.getContext('2d');
  if (!ctx) return null;

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, 256, 256);

  if (kind === 'wood') {
    ctx.fillStyle = '#f3ece2';
    ctx.fillRect(0, 0, 256, 256);
    for (let i = 0; i < 256; i++) {
      const a = 0.04 + 0.06 * Math.sin(i * 0.29) + 0.03 * Math.sin(i * 0.83) + 0.02 * Math.cos(i * 0.13);
      ctx.fillStyle = `rgba(92, 60, 32, ${a.toFixed(3)})`;
      ctx.fillRect(0, i, 256, 1);
    }
    for (let k = 0; k < 28; k++) {
      ctx.strokeStyle = 'rgba(72, 46, 24, 0.08)';
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      const y0 = (k * 9.1) % 256;
      ctx.moveTo(0, y0);
      ctx.bezierCurveTo(85, y0 + ((k % 5) - 2) * 3.5, 170, y0 - ((k % 3) - 1) * 3.5, 256, y0);
      ctx.stroke();
    }
  } else if (kind === 'carpet') {
    const img = ctx.getImageData(0, 0, 256, 256);
    const d = img.data;
    let seed = 1337;
    for (let y = 0; y < 256; y += 2) {
      for (let x = 0; x < 256; x += 2) {
        seed = (seed * 16807) % 2147483647;
        const v = 162 + (seed % 82);
        for (let dy = 0; dy < 2; dy++) {
          for (let dx = 0; dx < 2; dx++) {
            const idx = ((y + dy) * 256 + (x + dx)) * 4;
            d[idx] = v;
            d[idx + 1] = v;
            d[idx + 2] = v;
            d[idx + 3] = 255;
          }
        }
      }
    }
    ctx.putImageData(img, 0, 0);
  } else if (kind === 'cloth') {
    ctx.fillStyle = '#f8f6f2';
    ctx.fillRect(0, 0, 256, 256);
    ctx.fillStyle = 'rgba(110, 95, 78, 0.06)';
    for (let i = 0; i < 256; i += 4) {
      ctx.fillRect(i, 0, 1, 256);
      ctx.fillRect(0, i, 256, 1);
    }
  }

  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  if (kind === 'carpet') tex.repeat.set(1.5, 1.5);
  else if (kind === 'cloth') tex.repeat.set(2, 2);
  else tex.repeat.set(1, 1);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function buildPrismGeometry(ax, pts, from, to) {
  if (!pts || pts.length < 3) return new THREE.BoxGeometry(1, 1, 1);
  const vec2s = pts.map(([u, v]) => new THREE.Vector2(u, v));
  const contour = THREE.ShapeUtils.isClockWise(vec2s) ? [...vec2s].reverse() : vec2s;
  const tris = THREE.ShapeUtils.triangulateShape(contour, []);

  const mapPt = (u, v, w) => {
    if (ax === 'x') return toThree([w, u, v]);
    if (ax === 'y') return toThree([u, w, v]);
    return toThree([u, v, w]);
  };

  const axisDir = (() => {
    const d = mapPt(0, 0, to).sub(mapPt(0, 0, from));
    return d.lengthSq() > 1e-8 ? d.normalize() : new THREE.Vector3(0, 1, 0);
  })();

  const positions = [];
  const pushTri = (a, b, c, desiredNormal) => {
    const ab = b.clone().sub(a);
    const ac = c.clone().sub(a);
    const n = ab.cross(ac);
    if (desiredNormal && n.dot(desiredNormal) < 0) {
      positions.push(a.x, a.y, a.z, c.x, c.y, c.z, b.x, b.y, b.z);
    } else {
      positions.push(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z);
    }
  };

  const capA = contour.map((c) => mapPt(c.x, c.y, from));
  const capB = contour.map((c) => mapPt(c.x, c.y, to));
  const negDir = axisDir.clone().negate();

  for (const [ia, ib, ic] of tris) {
    pushTri(capA[ia], capA[ib], capA[ic], negDir);
    pushTri(capB[ia], capB[ib], capB[ic], axisDir);
  }

  for (let i = 0; i < contour.length; i++) {
    const j = (i + 1) % contour.length;
    const p0 = contour[i];
    const p1 = contour[j];
    const du = p1.x - p0.x;
    const dv = p1.y - p0.y;
    // Contour is CCW in 2D, so outward edge normal is (dv, -du).
    const outMid = mapPt((p0.x + p1.x) / 2 + dv, (p0.y + p1.y) / 2 - du, from);
    const inMid = mapPt((p0.x + p1.x) / 2, (p0.y + p1.y) / 2, from);
    const outNormal = outMid.sub(inMid).normalize();
    pushTri(capA[i], capA[j], capB[j], outNormal);
    pushTri(capA[i], capB[j], capB[i], outNormal);
  }

  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geom.computeVertexNormals();
  return applyBoxUVs(geom);
}

function buildMeshGeometry(verts, faces) {
  const positions = new Float32Array((verts || []).length * 3);
  for (let i = 0; i < (verts || []).length; i++) {
    const p = toThree(verts[i]);
    positions[i * 3] = p.x;
    positions[i * 3 + 1] = p.y;
    positions[i * 3 + 2] = p.z;
  }
  const indices = [];
  for (const f of faces || []) {
    if (!f || f.length < 3) continue;
    for (let i = 1; i < f.length - 1; i++) {
      indices.push(f[0], f[i], f[i + 1]);
    }
  }
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geom.setIndex(indices);
  geom.computeVertexNormals();
  return applyBoxUVs(geom);
}

// Views give the horizontal angle, as photo.py does; three.js wants the vertical one. On a tall phone the width still fits.
const vFov = (h, aspect) => (360 / Math.PI) * Math.atan(Math.tan((h * Math.PI) / 360) / aspect);

const STAND = 999;
const eyeHeight = (room, x) => Math.min(room.walk?.eye ?? 62, (room.ceil ? room.ceil(clamp(x, 0, room.size?.wall ?? 120)) : 108) - 6);
export { eyeHeight };

const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);
const wrapAngle = (a) => Math.atan2(Math.sin(a), Math.cos(a));

export function createView({
  canvas,
  materials,
  room,
  calmMotion,
  placeFn,
  onOpenToggle,
  onSelectMovable,
  onMoveMovable,
  onMoveCommit,
  onPinPlace,
  onPinsProject,
  onEye,
  onMarks,
  onInteract,
}) {
  RectAreaLightUniformsLib.init();
  const coarse = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: 'high-performance', preserveDrawingBuffer: true });
  const maxPR = window.__roomFixedPixelRatio || Math.min(window.devicePixelRatio || 1, coarse ? 1.5 : 2);
  let pr = maxPR;
  renderer.setPixelRatio(pr);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.NeutralToneMapping;
  renderer.toneMappingExposure = 1.06;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  // The shadow map is drawn again only when something in the room changes.
  renderer.shadowMap.autoUpdate = false;
  renderer.info.autoReset = false;

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0xdde6ee);

  const pmrem = new THREE.PMREMGenerator(renderer);
  const envScene = new RoomEnvironment();
  const envRT = pmrem.fromScene(envScene, 0.04);
  envScene.dispose();
  pmrem.dispose();
  scene.environment = envRT.texture;
  scene.environmentIntensity = 0.2;

  const camera = new THREE.PerspectiveCamera(60, 1.5, 0.6, 1400);
  const helperGroup = new THREE.Group();
  const lightsGroup = new THREE.Group();
  const workGroup = new THREE.Group();
  scene.add(helperGroup, lightsGroup, workGroup);

  const grainTextures = { wood: makeGrainTexture('wood'), carpet: makeGrainTexture('carpet'), cloth: makeGrainTexture('cloth') };
  const matCache = new Map();
  const geomCache = new Map();

  function getMaterial(specName, doubleSided = false) {
    const key = `${specName || 'paint'}|${doubleSided ? 1 : 0}`;
    if (matCache.has(key)) return matCache.get(key);
    const [baseName, overrideHex] = String(specName || 'paint').split(':');
    const def = materials[baseName] || materials.paint || { color: '#e0dedb', rough: 0.45, metal: 0, glow: 0 };
    const color = new THREE.Color(overrideHex || def.color || '#e0dedb');
    const isGlass = baseName === 'glass';
    const glow = def.glow || 0;
    const tex = def.grain && grainTextures[def.grain] ? grainTextures[def.grain] : null;
    const bumpScale = def.grain === 'carpet' ? 0.24 : def.grain === 'wood' ? 0.035 : def.grain === 'cloth' ? 0.04 : 0;
    const mat = new THREE.MeshStandardMaterial({
      color,
      roughness: def.rough ?? 0.5,
      metalness: def.metal ?? 0,
      map: tex,
      bumpMap: tex,
      bumpScale,
      // The ceiling faces away from every light, so it gets a little light of its own, as bounced light would give it.
      emissive: glow > 0 || baseName === 'ceiling' ? color : new THREE.Color(0x000000),
      emissiveIntensity: glow > 0 ? Math.min(glow * 0.22, 2.0) : baseName === 'ceiling' ? 0.7 : 0,
      transparent: isGlass,
      opacity: isGlass ? 0.26 : 1,
      depthWrite: !isGlass,
      side: doubleSided ? THREE.DoubleSide : THREE.FrontSide,
    });
    matCache.set(key, mat);
    return mat;
  }

  function getBoxGeom(dx, dy, dz, bev) {
    const b = bev > 0 && Math.min(dx, dy, dz) > bev * 2.2 ? Math.round(bev * 100) / 100 : 0;
    const key = `${dx.toFixed(2)}_${dy.toFixed(2)}_${dz.toFixed(2)}_${b}`;
    if (geomCache.has(key)) return geomCache.get(key);
    const g = b > 0 ? new RoundedBoxGeometry(dx, dy, dz, b > 0.15 ? 2 : 1, b) : new THREE.BoxGeometry(dx, dy, dz);
    geomCache.set(key, g);
    return g;
  }

  const flat = (g) => (g.index ? g.toNonIndexed() : g);

  // One prim -> one geometry in three.js axes (x, z up, y), not indexed, so that any of them can be merged.
  function primGeom(prim) {
    let g = null;
    if (prim.t === 'box') {
      const dx = Math.max(0.06, Math.abs(prim.b[0] - prim.a[0]));
      const dy = Math.max(0.06, Math.abs(prim.b[2] - prim.a[2]));
      const dz = Math.max(0.06, Math.abs(prim.b[1] - prim.a[1]));
      const base = getBoxGeom(dx, dy, dz, prim.bev || 0);
      g = base.index ? base.toNonIndexed() : base.clone();
      g.translate((prim.a[0] + prim.b[0]) / 2, (prim.a[2] + prim.b[2]) / 2, (prim.a[1] + prim.b[1]) / 2);
    } else if (prim.t === 'prism') {
      g = buildPrismGeometry(prim.ax, prim.p, prim.from, prim.to);
      g = flat(g);
    } else if (prim.t === 'mesh') {
      g = flat(buildMeshGeometry(prim.v, prim.f));
    } else if (prim.t === 'cyl') {
      const a = toThree(prim.a), b = toThree(prim.b), d = b.clone().sub(a), len = Math.max(0.05, d.length());
      g = flat(new THREE.CylinderGeometry(prim.r || 0.5, prim.r || 0.5, len, 18));
      if (len > 1e-4) g.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), d.normalize()));
      g.translate((a.x + b.x) / 2, (a.y + b.y) / 2, (a.z + b.z) / 2);
    } else if (prim.t === 'tube') {
      const pts = (prim.p || []).map(toThree);
      if (pts.length >= 2) g = flat(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(pts), Math.max(12, pts.length * 6), prim.r || 1, 12, false));
    }
    return g;
  }

  const castFlags = (thing) => {
    const isShell = thing.group === 'shell';
    const wallX = room.size?.wall || 120;
    const boundary = thing.group === 'fixed' && thing.box && thing.box[1][0] >= wallX - 0.1;
    return { cast: !isShell && !boundary, shell: isShell };
  };

  // Fixed things are merged: one mesh per material, so the room is a few dozen draw calls.
  function bucketMeshes(items, into) {
    const buckets = new Map();
    for (const { prim, geom, cast } of items) {
      const glow = prim.m === 'daylight' || prim.m === 'led' || prim.m === 'glass';
      const key = `${prim.m || 'paint'}|${prim.t === 'mesh' ? 1 : 0}|${cast && !glow ? 1 : 0}|${glow ? 0 : 1}`;
      if (!buckets.has(key)) buckets.set(key, { prim, cast: cast && !glow, recv: !glow, list: [] });
      buckets.get(key).list.push(geom);
    }
    for (const b of buckets.values()) {
      const geom = b.list.length === 1 ? b.list[0] : mergeGeometries(b.list, false);
      if (b.list.length > 1) b.list.forEach((g) => g.dispose());
      const mesh = new THREE.Mesh(geom, getMaterial(b.prim.m, b.prim.t === 'mesh'));
      mesh.castShadow = b.cast;
      mesh.receiveShadow = b.recv;
      if (b.prim.m === 'glass') mesh.renderOrder = 2;
      into.add(mesh);
    }
  }

  const pickMat = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide });
  function pickMesh(geoms, thing) {
    const parts = geoms.map((g) => {
      const p = new THREE.BufferGeometry();
      p.setAttribute('position', g.getAttribute('position'));
      return p;
    });
    if (!parts.length) return null;
    const geom = parts.length === 1 ? parts[0] : mergeGeometries(parts, false);
    const mesh = new THREE.Mesh(geom, pickMat);
    mesh.layers.set(1);
    mesh.userData.thing = thing;
    return mesh;
  }

  const groupMatrix = (thing) => {
    const m = new THREE.Matrix4();
    if (thing.movable && thing.at) m.compose(toThree(thing.at.pos), new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), -(thing.at.rot || 0) * DEG), new THREE.Vector3(1, 1, 1));
    return m;
  };

  function dynamicGroup(thing, cast) {
    const outer = new THREE.Group();
    outer.userData.thing = thing;
    let target = outer, pivot = null;
    if (thing.movable && thing.at) {
      outer.position.copy(toThree(thing.at.pos));
      outer.rotation.y = -(thing.at.rot || 0) * DEG;
    } else if (thing.open?.type === 'hinge' && Array.isArray(thing.open.axis)) {
      const [ax, ay] = thing.open.axis;
      pivot = new THREE.Group();
      pivot.position.set(ax, 0, ay);
      const inner = new THREE.Group();
      inner.position.set(-ax, 0, -ay);
      pivot.add(inner);
      outer.add(pivot);
      target = inner;
    } else if (thing.open?.type === 'slide') {
      pivot = new THREE.Group();
      outer.add(pivot);
      target = pivot;
    }
    const items = [];
    for (const prim of thing.prims || []) {
      const geom = primGeom(prim);
      if (!geom) continue;
      applyBoxUVs(geom);
      items.push({ prim, geom, cast });
    }
    const pm = pickMesh(items.map((i) => i.geom), thing);
    bucketMeshes(items, target);
    if (pm) target.add(pm);
    return { outer, pivot };
  }

  const layerOf = (thing, forced) => forced || (thing.group === 'shell' ? 'shell' : 'fresh');

  function makeStage(things, { dynItems = false, todayThings = [], picks = true } = {}) {
    const st = { shell: new THREE.Group(), fresh: new THREE.Group(), today: new THREE.Group(), pick: new THREE.Group(), dynamic: new Map(), pivots: new Map() };
    const fixed = { shell: [], fresh: [], today: [] }, pickGeoms = new Map();
    const add = (thing, forced) => {
      const layer = layerOf(thing, forced), { cast } = castFlags(thing);
      if (thing.open || (thing.movable && dynItems)) {
        const { outer, pivot } = dynamicGroup(thing, cast && layer !== 'today');
        st[layer].add(outer);
        st.dynamic.set(thing.id, outer);
        if (thing.open && pivot) st.pivots.set(thing.id, { pivot, open: thing.open });
        return;
      }
      const M = groupMatrix(thing), geoms = [];
      for (const prim of thing.prims || []) {
        const geom = primGeom(prim);
        if (!geom) continue;
        geom.applyMatrix4(M);
        applyBoxUVs(geom);
        fixed[layer].push({ prim, geom, cast });
        geoms.push(geom);
      }
      if (picks && layer !== 'today') pickGeoms.set(thing, geoms);
    };
    for (const t of things) add(t, null);
    for (const t of todayThings) add(t, 'today');
    for (const layer of ['shell', 'fresh', 'today']) bucketMeshes(fixed[layer], st[layer]);
    for (const [thing, geoms] of pickGeoms) {
      const pm = pickMesh(geoms, thing);
      if (pm) st.pick.add(pm);
    }
    return st;
  }

  function disposeStage(st) {
    for (const g of [st.shell, st.fresh, st.today, st.pick]) {
      g.traverse((o) => { if (o.isMesh && o.geometry) o.geometry.dispose(); });
      g.clear();
    }
  }

  // ---------------------------------------------------------------- light
  const glowTex = (() => {
    const c = document.createElement('canvas');
    c.width = c.height = 64;
    const x = c.getContext('2d');
    const gr = x.createRadialGradient(32, 32, 0, 32, 32, 32);
    gr.addColorStop(0, 'rgba(255,214,150,0.85)');
    gr.addColorStop(0.35, 'rgba(255,190,110,0.28)');
    gr.addColorStop(1, 'rgba(255,170,90,0)');
    x.fillStyle = gr;
    x.fillRect(0, 0, 64, 64);
    return new THREE.CanvasTexture(c);
  })();

  // Lights that are built from the scene list. Windows give daylight from the tall side that fades toward the low side.
  function buildLights(lights, group, work, shadowSize) {
    const wall = room.size?.wall || 120;
    const depth = room.size?.depth || 96;
    const cx = wall / 2;
    const cy = Math.min(depth * 0.28, 44);
    const span = Math.min(Math.max(wall, depth * 0.65), 150);
    const wins = (lights || []).filter((l) => l.type === 'window');
    const sideWin = wins.find((l) => Math.abs(l.dir?.[0] ?? 0) > 0.35);

    group.add(new THREE.HemisphereLight(0xf2f6ff, 0xe4e6ea, 1.1));
    group.add(new THREE.AmbientLight(0xfff4e6, 0.22));

    const key = new THREE.DirectionalLight(0xfff5e6, 1.05);
    if (sideWin) {
      const wy = clamp(sideWin.p?.[1] ?? cy + 30, 30, depth * 0.6);
      const wz = clamp(sideWin.p?.[2] ?? 72, 48, 95);
      key.position.set(wall - 2, wz + 28, wy + 55);
    } else {
      key.position.set(wall + 20, 105, depth * 0.55);
    }
    key.target.position.set(cx - 8, 28, cy);
    key.castShadow = true;
    key.shadow.mapSize.set(shadowSize, shadowSize);
    key.shadow.camera.near = 10;
    key.shadow.camera.far = 420;
    key.shadow.camera.left = -span;
    key.shadow.camera.right = span;
    key.shadow.camera.top = span;
    key.shadow.camera.bottom = -span;
    key.shadow.bias = -0.00012;
    key.shadow.normalBias = 0.06;
    key.shadow.radius = 2.8;
    group.add(key, key.target);

    // Light bounced off the floor, so the sloped ceiling reads light gray and not dark.
    const bounce = new THREE.DirectionalLight(0xf3f3f2, 0.55);
    bounce.position.set(cx, 4, cy + 40);
    bounce.target.position.set(cx, 96, 18);
    group.add(bounce, bounce.target);

    const fill = new THREE.DirectionalLight(0xfffaf4, 0.32);
    fill.position.set(cx * 0.9, 68, Math.min(depth * 0.95, 220));
    fill.target.position.set(cx, 36, 8);
    group.add(fill, fill.target);

    // Daylight: up to three soft lights just inside the window plane, spread along the windows. They fall off with distance.
    if (wins.length) {
      const pts = wins.map((w) => ({ p: toThree(w.p), d: toThree(w.dir || [-1, 0, 0]).normalize() }));
      const axis = Math.abs(pts[0].d.x) > 0.35 ? 'z' : 'x';
      pts.sort((a, b) => a.p[axis] - b.p[axis]);
      const n = Math.min(3, pts.length), size = Math.ceil(pts.length / n);
      for (let i = 0; i < n; i++) {
        const part = pts.slice(i * size, (i + 1) * size);
        if (!part.length) continue;
        const c = part.reduce((s, q) => s.add(q.p), new THREE.Vector3()).multiplyScalar(1 / part.length);
        const d = part.reduce((s, q) => s.add(q.d), new THREE.Vector3()).normalize();
        const pl = new THREE.PointLight(0xeaf2ff, 9 * Math.sqrt(part.length), Math.max(wall, depth) * 1.5, 0.9);
        pl.position.copy(c).addScaledVector(d, 14);
        group.add(pl);
      }
    } else {
      const pl = new THREE.PointLight(0xf6f2ea, 8, Math.max(wall, depth) * 1.6, 0.8);
      pl.position.set(cx, 60, depth / 2);
      group.add(pl);
    }

    // Shelf strips: one area light per row of strips, as wide as the row, so the light covers the whole shelf.
    const strips = (lights || []).filter((l) => l.type === 'strip').map((l) => ({ p: toThree(l.p), len: Math.max(l.size?.[0] ?? 12, l.size?.[1] ?? 1), warm: l.warm !== false }));
    const rows = [];
    for (const s of strips.sort((a, b) => a.p.y - b.p.y)) {
      const row = rows.find((r) => Math.abs(r.y - s.p.y) < 9 && Math.abs(r.z - s.p.z) < 14);
      if (row) row.list.push(s);
      else rows.push({ y: s.p.y, z: s.p.z, list: [s] });
    }
    while (rows.length > 4) {
      rows.sort((a, b) => a.y - b.y);
      let k = 0, bd = Infinity;
      for (let i = 0; i < rows.length - 1; i++) if (rows[i + 1].y - rows[i].y < bd) { bd = rows[i + 1].y - rows[i].y; k = i; }
      rows[k].list.push(...rows[k + 1].list);
      rows.splice(k + 1, 1);
    }
    for (const r of rows) {
      const x0 = Math.min(...r.list.map((s) => s.p.x - s.len / 2)), x1 = Math.max(...r.list.map((s) => s.p.x + s.len / 2));
      const py = r.list.reduce((a, s) => a + s.p.y, 0) / r.list.length, pz = r.list.reduce((a, s) => a + s.p.z, 0) / r.list.length;
      const warm = r.list.every((s) => s.warm);
      const rect = new THREE.RectAreaLight(warm ? 0xffd9ae : 0xeaf2ff, 1.5, Math.max(4, x1 - x0), 8);
      rect.position.set((x0 + x1) / 2, py - 0.5, pz + 2);
      rect.lookAt(rect.position.x, 0, rect.position.z);
      work.add(rect);
    }

    for (const l of lights || []) {
      if (l.type !== 'lamp') continue;
      const pt = new THREE.PointLight(l.warm === false ? 0xf2f7ff : 0xffd29a, 5.5, 120, 1.15);
      pt.position.copy(toThree(l.p));
      work.add(pt);
      const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: glowTex, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, opacity: 0.85 }));
      sp.position.copy(pt.position);
      sp.scale.set(26, 26, 1);
      sp.userData.glow = true;
      work.add(sp);
    }
  }

  function clearLights(group) {
    group.traverse((o) => { if (o.isLight && o.shadow?.map) o.shadow.dispose(); if (o.isSprite) o.material.dispose(); });
    group.clear();
  }

  // ---------------------------------------------------------------- state of the scene
  let stage = null;
  let currentSceneData = null;
  let currentSurfaces = [];
  let currentPins = [];
  let lastSetArgs = null;
  const openTarget = new Map();
  const openCurrent = new Map();
  const movableMeta = new Map();
  const pinRecords = [];
  let marks = [];
  let walker = null;

  let arrangeMode = false;
  let selectedMovableId = null;
  let pinMode = false;
  let compareEnabled = false;
  let comparePct = 50;
  let shadowDirty = true;

  const outlineMat = new THREE.LineBasicMaterial({ color: 0xe0a03c, transparent: true, opacity: 0.95 });
  const outlineGroup = new THREE.Group();
  outlineGroup.visible = false;
  helperGroup.add(outlineGroup);
  const surfaceHintMat = new THREE.MeshBasicMaterial({ color: 0xe0a03c, transparent: true, opacity: 0.14, side: THREE.DoubleSide, depthWrite: false });
  const surfaceHints = new THREE.Group();
  helperGroup.add(surfaceHints);
  const flashGroup = new THREE.Group();
  helperGroup.add(flashGroup);
  const ring = new THREE.Mesh(new THREE.RingGeometry(3.2, 4.6, 40).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ color: 0xe0a03c, transparent: true, opacity: 0, depthWrite: false }));
  ring.visible = false;
  ring.renderOrder = 3;
  helperGroup.add(ring);

  const thingGroup = (id) => stage?.dynamic.get(id) || null;

  function clearGroup(group) {
    group.traverse((o) => { if (o.geometry && o !== group) o.geometry.dispose(); });
    group.clear();
  }

  function updateOutline() {
    clearGroup(outlineGroup);
    clearGroup(surfaceHints);
    const grp = selectedMovableId && thingGroup(selectedMovableId);
    if (!arrangeMode || !grp) {
      outlineGroup.visible = false;
      return;
    }
    const box = new THREE.Box3().setFromObject(grp);
    if (box.isEmpty()) {
      outlineGroup.visible = false;
      return;
    }
    const size = box.getSize(new THREE.Vector3()), center = box.getCenter(new THREE.Vector3()), pad = 0.6;
    const wire = new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.BoxGeometry(size.x + pad, size.y + pad, size.z + pad)), outlineMat);
    wire.position.copy(center);
    outlineGroup.add(wire);
    outlineGroup.visible = true;

    const allowedIds = movableMeta.get(selectedMovableId)?.itemDef?.on || [];
    for (const s of currentSurfaces) {
      if (!allowedIds.includes(s.id)) continue;
      const m = new THREE.Mesh(new THREE.PlaneGeometry(s.w, s.h), surfaceHintMat);
      const u = toThree(s.u).normalize(), v = toThree(s.v).normalize(), n = new THREE.Vector3().crossVectors(u, v).normalize();
      m.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(u, v, n));
      m.position.copy(toThree(s.origin)).addScaledVector(u, s.w / 2).addScaledVector(v, s.h / 2).addScaledVector(n, 0.15);
      surfaceHints.add(m);
    }
  }

  function syncPinAnchors() {
    for (const rec of pinRecords) rec.anchor.parent?.remove(rec.anchor);
    pinRecords.length = 0;
    scene.updateMatrixWorld(true);
    for (const pin of currentPins) {
      const worldVec = toThree(pin.p);
      const parent = (pin.thing && thingGroup(pin.thing)) || scene;
      const anchor = new THREE.Object3D();
      anchor.position.copy(parent === scene ? worldVec : parent.worldToLocal(worldVec.clone()));
      parent.add(anchor);
      pinRecords.push({ pin, anchor, parent });
    }
  }

  function applyOpenTransforms() {
    let anyMoving = false;
    const instant = Boolean(calmMotion?.matches);
    for (const [id, entry] of stage?.pivots || []) {
      const target = openTarget.get(id) ? 1 : 0;
      const cur = openCurrent.get(id) ?? 0;
      const diff = target - cur;
      const next = instant || Math.abs(diff) < 0.004 ? target : cur + diff * 0.22;
      if (next !== target) anyMoving = true;
      openCurrent.set(id, next);
      if (entry.open.type === 'hinge') entry.pivot.rotation.y = -(entry.open.deg || 90) * next * DEG;
      else {
        const by = entry.open.by || [0, 0, 0];
        entry.pivot.position.set(by[0] * next, by[2] * next, by[1] * next);
      }
    }
    return anyMoving;
  }

  // ---------------------------------------------------------------- where the eye is
  const floor = room.walk?.floor?.length ? room.walk.floor : [[0, 0, room.size?.wall || 120, room.size?.depth || 96]];
  const eye = { x: 0, y: 0, yaw: 0, pitch: 0, zoom: 1, low: STAND };
  const goal = { yaw: 0, pitch: 0, zoom: 1, low: STAND };
  let walkAnim = null;
  let ringT = -1;
  let ringAt = [0, 0];
  const keys = new Set();
  let padMove = { f: 0, s: 0 };
  let lastEyeText = '';

  const baseLens = () => (camera.aspect >= 1 ? 78 : 70);
  const lensNow = () => clamp(baseLens() * eye.zoom, 35, 85);
  const hFovNow = () => (camera.aspect >= 1 ? lensNow() : (360 / Math.PI) * Math.atan(Math.tan((lensNow() * Math.PI) / 360) * camera.aspect));
  // An area may ask the visitor to crouch (`eye`); walking anywhere else stands them up again.
  const eyeZ = (x = eye.x, low = eye.low) => Math.min(low, eyeHeight(room, x));
  const clampPitch = (p) => clamp(p, -60 * DEG, 50 * DEG);

  function aimAt(fromX, fromY, look, low = STAND) {
    const dx = look[0] - fromX, dy = look[1] - fromY;
    return { yaw: Math.atan2(dx, -dy), pitch: clampPitch(Math.atan2(look[2] - eyeZ(fromX, low), Math.hypot(dx, dy))) };
  }

  function instantNow(opts) {
    return Boolean(opts?.instant || calmMotion?.matches);
  }

  function startWalk(pts, instant) {
    const last = pts[pts.length - 1];
    const cum = [0];
    for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
    if (instant || cum[cum.length - 1] < 0.5) {
      eye.x = last[0];
      eye.y = last[1];
      walkAnim = null;
    } else {
      walkAnim = { pts, cum, total: cum[cum.length - 1], t: 0 };
    }
    requestRender();
  }

  function walkTo(x, y, opts = {}) {
    if (!walker) return null;
    goal.low = STAND;
    const { pts, end } = walker.route(eye.x, eye.y, x, y);
    ringAt = end;
    ringT = 0;
    startWalk(pts, instantNow(opts));
    return end;
  }

  function lookAt(p, opts = {}) {
    const end = walkAnim ? walkAnim.pts[walkAnim.pts.length - 1] : [eye.x, eye.y];
    const a = aimAt(end[0], end[1], p, goal.low);
    goal.yaw = eye.yaw + wrapAngle(a.yaw - eye.yaw);
    goal.pitch = a.pitch;
    if (instantNow(opts)) {
      eye.yaw = goal.yaw;
      eye.pitch = goal.pitch;
    }
    requestRender();
  }

  function goTo(spot, opts = {}) {
    if (spot.at) {
      const { pts, end } = walker ? walker.route(eye.x, eye.y, spot.at[0], spot.at[1]) : { pts: [[eye.x, eye.y]], end: [eye.x, eye.y] };
      goal.low = spot.eye ?? STAND;
      if (instantNow(opts)) eye.low = goal.low;
      startWalk(pts, instantNow(opts));
      if (opts.ring) { ringAt = end; ringT = 0; }
      if (spot.look) {
        const a = aimAt(end[0], end[1], spot.look, goal.low);
        goal.yaw = eye.yaw + wrapAngle(a.yaw - eye.yaw);
        goal.pitch = a.pitch;
        if (instantNow(opts)) { eye.yaw = goal.yaw; eye.pitch = goal.pitch; }
      }
    }
    requestRender();
  }

  function turnAround() {
    goal.yaw += Math.PI;
    if (calmMotion?.matches) eye.yaw = goal.yaw;
    requestRender();
  }

  function settleEye() {
    if (!walker) return;
    walkAnim = null;
    if (!walker.valid(eye.x, eye.y)) {
      const n = walker.nearest(eye.x, eye.y);
      if (n) [eye.x, eye.y] = n;
    }
  }

  function updateCamera(dt) {
    let moving = false;
    // keys and walk pad
    const f = (keys.has('w') || keys.has('arrowup') ? 1 : 0) - (keys.has('s') || keys.has('arrowdown') ? 1 : 0) + padMove.f;
    const s = (keys.has('d') ? 1 : 0) - (keys.has('a') ? 1 : 0) + padMove.s;
    const t = (keys.has('arrowright') ? 1 : 0) - (keys.has('arrowleft') ? 1 : 0);
    if (t) {
      eye.yaw += t * dt * 1.7;
      goal.yaw = eye.yaw;
      moving = true;
    }
    if ((f || s) && walker) {
      walkAnim = null;
      goal.low = STAND;
      const sp = 72 * dt, fx = Math.sin(eye.yaw), fy = -Math.cos(eye.yaw), rx = Math.cos(eye.yaw), ry = Math.sin(eye.yaw);
      const len = Math.hypot(f, s) || 1;
      [eye.x, eye.y] = walker.slide(eye.x, eye.y, ((fx * f + rx * s) / len) * sp, ((fy * f + ry * s) / len) * sp);
      moving = true;
    }
    if (walkAnim) {
      walkAnim.t += dt / 0.7;
      const k = ease(Math.min(1, walkAnim.t)), d = k * walkAnim.total;
      let i = 1;
      while (i < walkAnim.cum.length - 1 && walkAnim.cum[i] < d) i++;
      const seg = walkAnim.cum[i] - walkAnim.cum[i - 1] || 1, u = clamp((d - walkAnim.cum[i - 1]) / seg, 0, 1);
      eye.x = walkAnim.pts[i - 1][0] + (walkAnim.pts[i][0] - walkAnim.pts[i - 1][0]) * u;
      eye.y = walkAnim.pts[i - 1][1] + (walkAnim.pts[i][1] - walkAnim.pts[i - 1][1]) * u;
      if (walkAnim.t >= 1) walkAnim = null;
      else moving = true;
    }
    const k = 1 - Math.exp(-dt * 11);
    const dy = goal.yaw - eye.yaw, dp = goal.pitch - eye.pitch, dz = goal.zoom - eye.zoom, dl = goal.low - eye.low;
    if (Math.abs(dl) > 0.05 || Math.abs(dy) > 0.0015 || Math.abs(dp) > 0.0015 || Math.abs(dz) > 0.002) {
      eye.yaw += dy * k;
      eye.pitch += dp * k;
      eye.zoom += dz * k;
      eye.low += dl * k;
      moving = true;
    } else {
      eye.yaw = goal.yaw;
      eye.pitch = goal.pitch;
      eye.zoom = goal.zoom;
      eye.low = goal.low;
    }
    return moving;
  }

  function placeCamera(cam, x, y, yaw, pitch, low = STAND) {
    const z = eyeZ(x, low);
    cam.position.set(x, z, y);
    const cp = Math.cos(pitch);
    cam.lookAt(x + Math.sin(yaw) * cp, z + Math.sin(pitch), y - Math.cos(yaw) * cp);
  }

  function applyCamera() {
    placeCamera(camera, eye.x, eye.y, eye.yaw, eye.pitch, eye.low);
    const v = camera.aspect >= 1 ? vFov(lensNow(), camera.aspect) : lensNow();
    if (Math.abs(camera.fov - v) > 0.02) {
      camera.fov = v;
      camera.updateProjectionMatrix();
    }
  }

  // ---------------------------------------------------------------- pins and marks
  const tmpV = new THREE.Vector3();
  function projectPins() {
    if (!onPinsProject) return;
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return;
    scene.updateMatrixWorld(true);
    const out = [];
    for (const rec of pinRecords) {
      rec.anchor.getWorldPosition(tmpV);
      const camSpace = tmpV.clone().applyMatrix4(camera.matrixWorldInverse);
      const ndc = tmpV.clone().project(camera);
      out.push({
        n: rec.pin.n,
        x: (ndc.x * 0.5 + 0.5) * w,
        y: (-ndc.y * 0.5 + 0.5) * h,
        visible: camSpace.z < -1 && ndc.x >= -1.05 && ndc.x <= 1.05 && ndc.y >= -1.05 && ndc.y <= 1.05,
      });
    }
    onPinsProject(out);
  }

  const raycaster = new THREE.Raycaster();
  raycaster.layers.set(1);
  const hideCache = new Map();
  let hideAt = 0;

  function projectMarks(force) {
    if (!onMarks || !marks.length) return;
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return;
    const now = performance.now();
    const doRay = force || now - hideAt > 120;
    if (doRay) hideAt = now;
    camera.updateMatrixWorld(true);
    const fwd = new THREE.Vector3();
    camera.getWorldDirection(fwd);
    const out = [];
    for (const m of marks) {
      const p = toThree(m.p), rel = p.clone().sub(camera.position), depth = rel.dot(fwd), ndc = p.clone().project(camera);
      let hidden = hideCache.get(m.id) ?? false;
      if (doRay && depth > 1 && stage) {
        const dist = rel.length();
        raycaster.set(camera.position, rel.clone().normalize());
        raycaster.far = Math.max(0, dist - 3.5);
        hidden = raycaster.intersectObject(stage.pick, true).length > 0;
        hideCache.set(m.id, hidden);
      }
      out.push({
        id: m.id,
        x: (ndc.x * 0.5 + 0.5) * w,
        y: (-ndc.y * 0.5 + 0.5) * h,
        depth,
        hidden,
        angle: depth > 0 ? Math.acos(clamp(rel.clone().normalize().dot(fwd), -1, 1)) / DEG : 180,
      });
    }
    onMarks(out, { w, h });
  }

  // ---------------------------------------------------------------- AO
  // Half-res screen-space contact AO + depth-aware blur + AgX composite.
  const canAO = renderer.capabilities.isWebGL2;
  const orthoCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const quadGeom = new THREE.PlaneGeometry(2, 2);
  let sceneTarget = null;
  let aoTarget = null;

  const aoMat = new THREE.ShaderMaterial({
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
    uniforms: {
      tDepth: { value: null },
      uInvProj: { value: new THREE.Matrix4() },
      uProj: { value: new THREE.Matrix4() },
      uTexel: { value: new THREE.Vector2(1 / 640, 1 / 480) },
    },
    vertexShader: `
      varying vec2 vUv;
      void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }
    `,
    fragmentShader: `
      precision highp float;
      uniform sampler2D tDepth;
      uniform mat4 uInvProj;
      uniform mat4 uProj;
      uniform vec2 uTexel;
      varying vec2 vUv;

      vec3 getViewPos(vec2 uv, float d) {
        vec4 ndc = vec4(uv * 2.0 - 1.0, d * 2.0 - 1.0, 1.0);
        vec4 vp = uInvProj * ndc;
        return vp.xyz / vp.w;
      }

      void main() {
        float dC = texture2D(tDepth, vUv).x;
        if (dC >= 0.9999) { gl_FragColor = vec4(1.0); return; }
        vec3 pC = getViewPos(vUv, dC);

        float dR = texture2D(tDepth, vUv + vec2(uTexel.x, 0.0)).x;
        float dL = texture2D(tDepth, vUv - vec2(uTexel.x, 0.0)).x;
        float dU = texture2D(tDepth, vUv + vec2(0.0, uTexel.y)).x;
        float dD = texture2D(tDepth, vUv - vec2(0.0, uTexel.y)).x;
        vec3 pR = getViewPos(vUv + vec2(uTexel.x, 0.0), dR);
        vec3 pL = getViewPos(vUv - vec2(uTexel.x, 0.0), dL);
        vec3 pU = getViewPos(vUv + vec2(0.0, uTexel.y), dU);
        vec3 pD = getViewPos(vUv - vec2(0.0, uTexel.y), dD);
        vec3 dx = (abs(pR.z - pC.z) < abs(pC.z - pL.z)) ? (pR - pC) : (pC - pL);
        vec3 dy = (abs(pU.z - pC.z) < abs(pC.z - pD.z)) ? (pU - pC) : (pC - pD);
        vec3 n = normalize(cross(dx, dy));

        float hash = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453);
        float baseAng = hash * 6.2831853;
        float occ = 0.0;
        float bias = 0.08 + 0.0015 * abs(pC.z);

        for (int i = 0; i < 12; i++) {
          float fi = float(i);
          float ang = baseAng + fi * 2.3999632;
          // 6 inner taps (1.8 in) for shaker recesses/trim, 6 outer taps (11 in) for room contact shadows.
          float radius = i < 6 ? (0.55 + 1.25 * ((fi + 0.5) / 6.0)) : (3.5 + 7.5 * ((fi - 5.5) / 6.0));
          vec3 sDir = vec3(cos(ang), sin(ang), 0.22);
          vec4 projS = uProj * vec4(pC + sDir * radius, 1.0);
          vec2 sUv = (projS.xy / projS.w) * 0.5 + 0.5;
          if (sUv.x < 0.0 || sUv.x > 1.0 || sUv.y < 0.0 || sUv.y > 1.0) continue;
          float dS = texture2D(tDepth, sUv).x;
          if (dS >= 0.9999) continue;
          vec3 pS = getViewPos(sUv, dS);
          vec3 diff = pS - pC;
          float dist = length(diff);
          if (dist < 0.001 || dist > radius * 1.4) continue;
          float vn = dot(n, diff / dist);
          float range = smoothstep(radius * 1.5, 0.0, dist);
          float wt = i < 6 ? 1.55 : 0.75;
          occ += max(0.0, vn - 0.04) * range * wt * (diff.z > -bias ? 1.0 : 0.0);
        }
        float ao = clamp(1.0 - (occ / 12.0) * 1.55, 0.3, 1.0);
        gl_FragColor = vec4(ao, ao, ao, 1.0);
      }
    `,
  });

  const compMat = new THREE.ShaderMaterial({
    depthTest: false,
    depthWrite: false,
    toneMapped: true,
    uniforms: {
      tDiffuse: { value: null },
      tAO: { value: null },
      tDepth: { value: null },
      uAoTexel: { value: new THREE.Vector2(1 / 320, 1 / 240) },
    },
    vertexShader: `
      varying vec2 vUv;
      void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }
    `,
    fragmentShader: `
      precision highp float;
      uniform sampler2D tDiffuse;
      uniform sampler2D tAO;
      uniform sampler2D tDepth;
      uniform vec2 uAoTexel;
      varying vec2 vUv;

      void main() {
        vec4 col = texture2D(tDiffuse, vUv);
        float dC = texture2D(tDepth, vUv).x;
        float ao = 1.0;
        if (dC < 0.9999) {
          float sum = texture2D(tAO, vUv).x;
          float wSum = 1.0;
          vec2 offs[4];
          offs[0] = vec2(-uAoTexel.x, -uAoTexel.y);
          offs[1] = vec2( uAoTexel.x, -uAoTexel.y);
          offs[2] = vec2(-uAoTexel.x,  uAoTexel.y);
          offs[3] = vec2( uAoTexel.x,  uAoTexel.y);
          for (int i = 0; i < 4; i++) {
            vec2 suv = vUv + offs[i];
            float dS = texture2D(tDepth, suv).x;
            float w = exp(-abs(dS - dC) * 4000.0);
            sum += texture2D(tAO, suv).x * w;
            wSum += w;
          }
          ao = sum / wSum;
          float luma = dot(col.rgb, vec3(0.2126, 0.7152, 0.0722));
          float strength = 0.9 * smoothstep(2.6, 0.85, luma);
          col.rgb *= mix(1.0, ao, strength);
        }
        gl_FragColor = vec4(col.rgb, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `,
  });

  const aoScene = new THREE.Scene();
  aoScene.add(new THREE.Mesh(quadGeom, aoMat));
  const compScene = new THREE.Scene();
  compScene.add(new THREE.Mesh(quadGeom, compMat));

  function ensureTargets(pw, ph) {
    if (!canAO || pw < 2 || ph < 2) return false;
    if (!sceneTarget || sceneTarget.width !== pw || sceneTarget.height !== ph) {
      sceneTarget?.dispose();
      aoTarget?.dispose();
      const depthTex = new THREE.DepthTexture(pw, ph);
      sceneTarget = new THREE.WebGLRenderTarget(pw, ph, {
        type: THREE.HalfFloatType,
        minFilter: THREE.LinearFilter,
        magFilter: THREE.LinearFilter,
        depthBuffer: true,
        samples: coarse ? 2 : 4,
        depthTexture: depthTex,
      });
      const aw = Math.min(pw, 1024);
      const ah = Math.max(1, Math.round((ph * aw) / pw));
      aoTarget = new THREE.WebGLRenderTarget(aw, ah, {
        type: THREE.UnsignedByteType,
        minFilter: THREE.LinearFilter,
        magFilter: THREE.LinearFilter,
        depthBuffer: false,
      });
    }
    return true;
  }

  function renderWithAO(targetScene, targetCam, pw, ph, scissor = null) {
    if (!aoOn || !ensureTargets(pw, ph)) {
      if (scissor) {
        renderer.setScissorTest(true);
        renderer.setScissor(scissor.x, 0, scissor.w, scissor.ch);
        renderer.setViewport(0, 0, scissor.cw, scissor.ch);
      } else {
        renderer.setScissorTest(false);
      }
      renderer.clear(true, true, false);
      renderer.render(targetScene, targetCam);
      return;
    }

    targetCam.updateMatrixWorld();
    aoMat.uniforms.tDepth.value = sceneTarget.depthTexture;
    aoMat.uniforms.uInvProj.value.copy(targetCam.projectionMatrixInverse);
    aoMat.uniforms.uProj.value.copy(targetCam.projectionMatrix);
    aoMat.uniforms.uTexel.value.set(1 / pw, 1 / ph);

    compMat.uniforms.tDiffuse.value = sceneTarget.texture;
    compMat.uniforms.tAO.value = aoTarget.texture;
    compMat.uniforms.tDepth.value = sceneTarget.depthTexture;
    compMat.uniforms.uAoTexel.value.set(1 / aoTarget.width, 1 / aoTarget.height);

    renderer.setRenderTarget(sceneTarget);
    renderer.setScissorTest(false);
    renderer.clear(true, true, false);
    renderer.render(targetScene, targetCam);

    renderer.setRenderTarget(aoTarget);
    renderer.clear(true, false, false);
    renderer.render(aoScene, orthoCam);

    renderer.setRenderTarget(null);
    if (scissor) {
      renderer.setScissorTest(true);
      renderer.setScissor(scissor.x, 0, scissor.w, scissor.ch);
      renderer.setViewport(0, 0, scissor.cw, scissor.ch);
    } else {
      renderer.setScissorTest(false);
    }
    renderer.clear(true, true, false);
    renderer.render(compScene, orthoCam);
  }


  let aoOn = !window.__roomNoAO;
  let rafId = 0;
  let disposed = false;
  let lastT = 0;
  let wasAnimating = false;
  let dirtyMarks = true;
  const frameGaps = [];
  const stats = { calls: 0, tris: 0, shadowCalls: 0 };
  let sizeKey = '';

  const flashes = [];

  function removeFlash(f) {
    for (const o of f.objs) { flashGroup.remove(o); o.geometry?.dispose(); o.material?.dispose(); }
  }

  function animateFlashes(now) {
    for (let i = flashes.length - 1; i >= 0; i--) {
      const f = flashes[i], t = (now - f.t0) / f.dur;
      if (t >= 1) { removeFlash(f); flashes.splice(i, 1); continue; }
      const env = t < 0.14 ? t / 0.14 : 1 - (t - 0.14) / 0.86, e = env * env * (3 - 2 * env);
      f.objs[0].material.opacity = e * f.fill;
      f.objs[1].material.opacity = e * 0.95;
    }
    return flashes.length > 0;
  }

  function thingById(id) {
    return currentSceneData?.things.find((t) => t.id === id);
  }

  function visibleNow(p) {
    const ndc = p.clone().project(camera);
    const rel = p.clone().sub(camera.position);
    const fwd = new THREE.Vector3();
    camera.getWorldDirection(fwd);
    return rel.dot(fwd) > 1 && Math.abs(ndc.x) < 0.82 && Math.abs(ndc.y) < 0.82;
  }

  /** A soft outline on these things for about a second. With `turn`, the eye turns to them when they are out of sight. */
  function flash(ids, { kind = 'change', turn = false } = {}) {
    const boxes = [];
    for (const id of ids) {
      const th = thingById(id);
      if (!th?.box || th.group === 'shell') continue;
      boxes.push(th.box);
    }
    if (!boxes.length) return;
    const now = performance.now();
    for (const b of boxes.slice(0, 40)) {
      const size = new THREE.Vector3(b[1][0] - b[0][0] + 0.9, b[1][2] - b[0][2] + 0.9, b[1][1] - b[0][1] + 0.9);
      const c = toThree([(b[0][0] + b[1][0]) / 2, (b[0][1] + b[1][1]) / 2, (b[0][2] + b[1][2]) / 2]);
      const geo = new THREE.BoxGeometry(size.x, size.y, size.z);
      const fill = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ color: 0xf2b548, transparent: true, opacity: 0, depthWrite: false }));
      const edges = new THREE.LineSegments(new THREE.EdgesGeometry(geo), new THREE.LineBasicMaterial({ color: 0xffd27a, transparent: true, opacity: 0 }));
      fill.position.copy(c);
      edges.position.copy(c);
      flashGroup.add(fill, edges);
      flashes.push({ objs: [fill, edges], t0: now, dur: kind === 'area' ? 1400 : 1000, fill: kind === 'area' ? 0.16 : 0.22 });
    }
    if (turn) {
      const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
      for (const b of boxes) for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], b[0][k]); hi[k] = Math.max(hi[k], b[1][k]); }
      const mid = [0, 1, 2].map((k) => (lo[k] + hi[k]) / 2);
      camera.updateMatrixWorld(true);
      if (!visibleNow(toThree(mid))) lookAt(mid);
    }
    requestRender();
  }

  function renderFrame(now) {
    rafId = 0;
    if (disposed) return;
    const raw = lastT ? now - lastT : 16;
    const dt = clamp(raw / 1000, 0.001, 0.08);
    lastT = now;

    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (w > 0 && h > 0) {
      const key = `${w}x${h}@${pr}`;
      if (key !== sizeKey) {
        sizeKey = key;
        renderer.setPixelRatio(pr);
        renderer.setSize(w, h, false);
        camera.aspect = w / h;
        camera.updateProjectionMatrix();
        dirtyMarks = true;
      }
    }
    const pw = canvas.width, ph = canvas.height;

    const camMoving = updateCamera(dt);
    const doorMoving = applyOpenTransforms();
    const flashing = animateFlashes(now);
    if (arrangeMode && selectedMovableId) updateOutline();

    let ringOn = false;
    if (ringT >= 0) {
      ringT += dt;
      const fade = walkAnim ? 1 : clamp(1 - (ringT - 0.2) / 0.9, 0, 1);
      ring.visible = fade > 0;
      ring.position.set(ringAt[0], 0.35, ringAt[1]);
      const s = 1 + 0.12 * Math.sin(ringT * 8);
      ring.scale.set(s, 1, s);
      ring.material.opacity = 0.9 * fade;
      ringOn = fade > 0;
      if (!ringOn) ringT = -1;
    } else ring.visible = false;

    applyCamera();
    if (doorMoving || shadowDirty) { renderer.shadowMap.needsUpdate = true; shadowDirty = false; }
    const shadowNow = renderer.shadowMap.needsUpdate;

    renderer.info.reset();
    if (stage) {
      if (compareEnabled) {
        const cw = w || 1, ch = h || 1, splitPx = Math.round((clamp(comparePct, 0, 100) / 100) * cw);
        setSide(true);
        renderer.shadowMap.needsUpdate = true;
        renderWithAO(scene, camera, pw, ph, { x: 0, w: splitPx, cw, ch });
        setSide(false);
        renderer.shadowMap.needsUpdate = true;
        renderWithAO(scene, camera, pw, ph, { x: splitPx, w: Math.max(0, cw - splitPx), cw, ch });
        renderer.setScissorTest(false);
      } else {
        setSide(false);
        renderWithAO(scene, camera, pw, ph);
        const extra = aoOn && sceneTarget ? 2 : 0;
        if (shadowNow) stats.shadowCalls = renderer.info.render.calls - extra;
        else { stats.calls = renderer.info.render.calls - extra; stats.tris = renderer.info.render.triangles - extra * 2; }
      }
    }
    renderer.shadowMap.needsUpdate = false;

    const text = `${eye.x.toFixed(1)},${eye.y.toFixed(1)},${(eye.yaw / DEG).toFixed(1)},${(eye.pitch / DEG).toFixed(1)},${lensNow().toFixed(1)},${eyeZ().toFixed(1)}`;
    if (text !== lastEyeText) {
      lastEyeText = text;
      canvas.dataset.eye = text;
      dirtyMarks = true;
      onEye?.({ x: eye.x, y: eye.y, yaw: eye.yaw, pitch: eye.pitch, hfov: hFovNow() });
    }
    canvas.dataset.walking = walkAnim ? '1' : '0';
    canvas.dataset.calls = String(stats.calls);
    canvas.dataset.tris = String(stats.tris);
    canvas.dataset.shadowCalls = String(stats.shadowCalls);
    canvas.dataset.pr = pr.toFixed(2);
    canvas.dataset.ao = aoOn ? '1' : '0';
    if (dirtyMarks || camMoving || doorMoving) { projectMarks(dirtyMarks); dirtyMarks = false; }
    projectPins();

    const animating = camMoving || doorMoving || flashing || ringOn || keys.size > 0 || padMove.f !== 0 || padMove.s !== 0;
    // A frame that takes over 33 ms while moving costs a smoother picture: draw fewer pixels, then drop the soft shading.
    if (animating && wasAnimating && !window.__roomFixedPixelRatio) {
      frameGaps.push(raw);
      if (frameGaps.length > 8) frameGaps.shift();
      if (frameGaps.length >= 8 && [...frameGaps].sort((a, b) => a - b)[4] > 36) {
        frameGaps.length = 0;
        if (pr > 0.75) pr = Math.max(0.7, pr * 0.85);
        else aoOn = false;
      }
    } else frameGaps.length = 0;
    wasAnimating = animating;
    // one more plain frame after a shadow frame, so the draw call count is of the picture alone
    if (animating || (shadowNow && !compareEnabled)) requestRender();
  }

  function setSide(today) {
    if (!stage) return;
    stage.today.visible = today;
    stage.fresh.visible = !today;
    workGroup.visible = !today;
    helperGroup.visible = !today;
  }

  function requestRender() {
    if (!rafId && !disposed) rafId = requestAnimationFrame(renderFrame);
  }

  const ro = new ResizeObserver(() => { sizeKey = ''; requestRender(); });
  ro.observe(canvas);

  // ---------------------------------------------------------------- touch, mouse and keys
  const activePointers = new Map();
  let dragState = null;
  let longPressTimer = 0;

  const getNdc = (clientX, clientY) => {
    const r = canvas.getBoundingClientRect();
    return new THREE.Vector2(((clientX - r.left) / Math.max(1, r.width)) * 2 - 1, -((clientY - r.top) / Math.max(1, r.height)) * 2 + 1);
  };

  function hitAt(clientX, clientY) {
    if (!stage) return null;
    scene.updateMatrixWorld(true);
    raycaster.setFromCamera(getNdc(clientX, clientY), camera);
    raycaster.far = Infinity;
    return raycaster.intersectObjects([stage.pick, stage.shell, stage.fresh], true)[0] || null;
  }

  function dragItemToPointer(itemId, clientX, clientY, commit = false) {
    const meta = movableMeta.get(itemId);
    const grp = thingGroup(itemId);
    if (!meta || !grp || !placeFn) return;
    raycaster.setFromCamera(getNdc(clientX, clientY), camera);
    const allowedIds = meta.itemDef?.on || [];
    const allowedSurfaces = currentSurfaces.filter((s) => allowedIds.includes(s.id));
    if (!allowedSurfaces.length) return;

    let chosen = null, bestInsideDist = Infinity, bestFallback = null, bestFallbackScore = Infinity;
    for (const s of allowedSurfaces) {
      const origin = toThree(s.origin), u = toThree(s.u).normalize(), v = toThree(s.v).normalize();
      const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(new THREE.Vector3().crossVectors(u, v).normalize(), origin);
      const hit = new THREE.Vector3();
      if (!raycaster.ray.intersectPlane(plane, hit)) continue;
      const rel = hit.clone().sub(origin), su = rel.dot(u), sv = rel.dot(v), camDist = hit.distanceTo(camera.position);
      const inside = su >= -4 && su <= s.w + 4 && sv >= -4 && sv <= s.h + 4;
      if (inside && camDist < bestInsideDist) { bestInsideDist = camDist; chosen = { surf: s, u: su, v: sv }; }
      const edgeErr = Math.max(0, -su, su - s.w) + Math.max(0, -sv, sv - s.h);
      if (edgeErr < bestFallbackScore) { bestFallbackScore = edgeErr; bestFallback = { surf: s, u: su, v: sv }; }
    }
    const pickSurf = chosen || bestFallback;
    if (!pickSurf) return;

    const currentAt = meta.at || {};
    const placed = placeFn(itemId, { on: pickSurf.surf.id, u: pickSurf.u, v: pickSurf.v, rot: currentAt.rot ?? meta.itemDef?.home?.rot ?? 0 });
    if (!placed) return;
    const worldPos = toThree(pickSurf.surf.origin).addScaledVector(toThree(pickSurf.surf.u), placed.u).addScaledVector(toThree(pickSurf.surf.v), placed.v);
    grp.position.copy(worldPos);
    grp.rotation.y = -(placed.rot || 0) * DEG;
    meta.at = placed;
    shadowDirty = true;
    updateOutline();
    requestRender();
    if (commit) onMoveCommit?.(itemId, placed);
    else onMoveMovable?.(itemId, placed);
  }

  function clearLongPress() {
    if (longPressTimer) { clearTimeout(longPressTimer); longPressTimer = 0; }
  }

  function thingAtPointer(clientX, clientY) {
    const hit = hitAt(clientX, clientY);
    let thing = hit?.object?.userData?.thing;
    if (arrangeMode && (!thing || !thing.movable)) {
      raycaster.setFromCamera(getNdc(clientX, clientY), camera);
      let best = Infinity;
      for (const [id, grp] of stage?.dynamic || []) {
        if (!movableMeta.has(id)) continue;
        const pt = new THREE.Vector3();
        if (raycaster.ray.intersectBox(new THREE.Box3().setFromObject(grp).expandByScalar(1.5), pt) && pt.distanceTo(camera.position) < best) {
          best = pt.distanceTo(camera.position);
          thing = grp.userData.thing;
        }
      }
    }
    return thing || null;
  }

  function toggleDoor(id) {
    const next = !openTarget.get(id);
    openTarget.set(id, next);
    walker?.refresh();
    onOpenToggle?.(id, next);
    requestRender();
  }

  function tap(clientX, clientY) {
    const hit = hitAt(clientX, clientY);
    if (!hit) return;
    const thing = hit.object.userData?.thing;
    if (pinMode) {
      onPinPlace?.({ thing: thing?.id || '', p: toRoom(hit.point).map((n) => Math.round(n * 100) / 100) });
      return;
    }
    if (arrangeMode) return;
    if (thing?.open) toggleDoor(thing.id);
    else if (hit.point.y < 1.6 && walker) walkTo(hit.point.x, hit.point.z, { ring: true });
  }

  function turnBy(dx, dy) {
    const hf = hFovNow() * DEG, vf = camera.fov * DEG, w = Math.max(1, canvas.clientWidth), h = Math.max(1, canvas.clientHeight);
    eye.yaw -= (dx / w) * hf;
    eye.pitch = clampPitch(eye.pitch + (dy / h) * vf);
    goal.yaw = eye.yaw;
    goal.pitch = eye.pitch;
    requestRender();
  }

  canvas.addEventListener('pointerdown', (e) => {
    try { canvas.setPointerCapture(e.pointerId); } catch {}
    activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    clearLongPress();
    onInteract?.();

    if (activePointers.size === 2) {
      const [a, b] = [...activePointers.values()];
      dragState = { mode: 'two', d0: Math.hypot(b.x - a.x, b.y - a.y), mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2, m0x: (a.x + b.x) / 2, m0y: (a.y + b.y) / 2, zoom0: goal.zoom, kind: null };
      return;
    }
    if (activePointers.size > 2) return;
    if (pinMode) { dragState = { mode: 'pin', x: e.clientX, y: e.clientY, moved: false }; return; }

    const hitThing = thingAtPointer(e.clientX, e.clientY);
    if (arrangeMode && hitThing?.movable) {
      selectedMovableId = hitThing.id;
      onSelectMovable?.(hitThing.id);
      updateOutline();
      requestRender();
      dragState = { mode: 'item', itemId: hitThing.id, x: e.clientX, y: e.clientY, moved: false };
      return;
    }
    dragState = { mode: 'look', x: e.clientX, y: e.clientY, sx: e.clientX, sy: e.clientY, t0: performance.now(), moved: false };
    if (!arrangeMode && hitThing?.movable) {
      longPressTimer = setTimeout(() => {
        longPressTimer = 0;
        if (dragState && !dragState.moved) {
          selectedMovableId = hitThing.id;
          arrangeMode = true;
          rebuildStage();
          onSelectMovable?.(hitThing.id, true);
          updateOutline();
          dragState = { mode: 'item', itemId: hitThing.id, x: dragState.x, y: dragState.y, moved: false };
        }
      }, 420);
    }
  });

  canvas.addEventListener('pointermove', (e) => {
    if (!activePointers.has(e.pointerId)) return;
    activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (!dragState) return;

    if (dragState.mode === 'two' && activePointers.size === 2) {
      const [a, b] = [...activePointers.values()];
      const d = Math.hypot(b.x - a.x, b.y - a.y), mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
      if (!dragState.kind) {
        const dd = Math.abs(d - dragState.d0), dm = Math.hypot(mx - dragState.m0x, my - dragState.m0y);
        if (Math.max(dd, dm) > 10) dragState.kind = dd > dm ? 'pinch' : 'pan';
      }
      if (dragState.kind === 'pinch' && d > 4 && dragState.d0 > 4) {
        goal.zoom = clamp(dragState.zoom0 * (dragState.d0 / d), 35 / baseLens(), 85 / baseLens());
        requestRender();
      } else if (dragState.kind === 'pan' && walker) {
        // Two fingers drag like a walk pad: up is forward, sideways is a step to the side.
        const f = -(my - dragState.my) * 0.35, s = (mx - dragState.mx) * 0.35;
        walkAnim = null;
        [eye.x, eye.y] = walker.slide(eye.x, eye.y, Math.sin(eye.yaw) * f + Math.cos(eye.yaw) * s, -Math.cos(eye.yaw) * f + Math.sin(eye.yaw) * s);
        requestRender();
      }
      dragState.mx = mx;
      dragState.my = my;
      return;
    }

    const dx = e.clientX - dragState.x, dy = e.clientY - dragState.y;
    if (dragState.sx !== undefined && Math.hypot(e.clientX - dragState.sx, e.clientY - dragState.sy) > 6) { dragState.moved = true; clearLongPress(); }
    else if (dragState.mode === 'item' && Math.hypot(dx, dy) > 5) dragState.moved = true;
    if (dragState.mode === 'pin' && Math.hypot(e.clientX - dragState.x, e.clientY - dragState.y) > 6) dragState.moved = true;

    if (dragState.mode === 'item') dragItemToPointer(dragState.itemId, e.clientX, e.clientY, false);
    else if (dragState.mode === 'look') {
      dragState.x = e.clientX;
      dragState.y = e.clientY;
      turnBy(dx, dy);
    }
  });

  function endPointer(e) {
    activePointers.delete(e.pointerId);
    clearLongPress();
    if (dragState?.mode === 'two') {
      if (activePointers.size === 0) dragState = null;
      else dragState = { mode: 'none' };
      return;
    }
    if (!dragState) return;
    if (dragState.mode === 'none') { if (activePointers.size === 0) dragState = null; return; }

    if (dragState.mode === 'item') {
      if (dragState.moved) dragItemToPointer(dragState.itemId, e.clientX, e.clientY, true);
    } else if (!dragState.moved && e.type === 'pointerup') {
      if (dragState.mode === 'look' && arrangeMode) {
        selectedMovableId = null;
        onSelectMovable?.(null);
        updateOutline();
        requestRender();
      } else tap(e.clientX, e.clientY);
    }
    dragState = null;
  }
  canvas.addEventListener('pointerup', endPointer);
  canvas.addEventListener('pointercancel', endPointer);

  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    goal.zoom = clamp(goal.zoom * (1 + clamp(e.deltaY * 0.0012, -0.2, 0.2)), 35 / baseLens(), 85 / baseLens());
    onInteract?.();
    requestRender();
  }, { passive: false });

  const editable = (t) => t && (['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName) || t.isContentEditable);
  const WALK_KEYS = ['w', 'a', 's', 'd', 'arrowup', 'arrowdown', 'arrowleft', 'arrowright'];
  const onKeyDown = (e) => {
    if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || editable(e.target)) return;
    const k = e.key.toLowerCase();
    if (!WALK_KEYS.includes(k)) return;
    const arrow = k.startsWith('arrow');
    if (arrow && (arrangeMode && selectedMovableId)) return;
    if (arrow && e.target !== document.body && e.target !== canvas) return;
    e.preventDefault();
    keys.add(k);
    onInteract?.();
    requestRender();
  };
  const onKeyUp = (e) => { keys.delete(e.key.toLowerCase()); };
  const onBlur = () => keys.clear();
  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('keyup', onKeyUp);
  window.addEventListener('blur', onBlur);

  // ---------------------------------------------------------------- what the page calls
  function rebuildStage() {
    if (lastSetArgs) setScene(...lastSetArgs);
  }

  let lightsSig = '';

  function setScene(sceneData, todayThings = [], surfaces = [], items = [], atMap = {}) {
    lastSetArgs = [sceneData, todayThings, surfaces, items, atMap];
    currentSceneData = sceneData;
    currentSurfaces = surfaces;

    if (stage) {
      for (const g of [stage.shell, stage.fresh, stage.today, stage.pick]) scene.remove(g);
      disposeStage(stage);
    }
    stage = makeStage(sceneData.things || [], { dynItems: arrangeMode, todayThings });
    scene.add(stage.shell, stage.fresh, stage.today, stage.pick);
    stage.today.visible = false;

    movableMeta.clear();
    const itemById = Object.fromEntries((items || []).map((it) => [it.id, it]));
    for (const thing of sceneData.things || []) {
      if (thing.open && !openTarget.has(thing.id)) { openTarget.set(thing.id, false); openCurrent.set(thing.id, 0); }
      if (thing.movable) movableMeta.set(thing.id, { itemDef: itemById[thing.id], at: atMap[thing.id] || itemById[thing.id]?.home });
    }

    const sig = JSON.stringify(sceneData.lights || []);
    if (sig !== lightsSig) {
      lightsSig = sig;
      clearLights(lightsGroup);
      clearLights(workGroup);
      buildLights(sceneData.lights || [], lightsGroup, workGroup, coarse ? 1024 : 2048);
    }

    walker = makeWalker(floor, sceneData.things || [], (id) => openTarget.get(id));
    settleEye();
    applyOpenTransforms();
    syncPinAnchors();
    updateOutline();
    shadowDirty = true;
    dirtyMarks = true;
    hideCache.clear();
    requestRender();
  }

  function setMarks(list) {
    marks = list || [];
    hideCache.clear();
    dirtyMarks = true;
    requestRender();
  }

  function setCompare(enabled, pct = 50) {
    compareEnabled = Boolean(enabled);
    comparePct = pct;
    requestRender();
  }

  function setArrangeMode(enabled, selId = selectedMovableId) {
    const flip = Boolean(enabled) !== arrangeMode;
    arrangeMode = Boolean(enabled);
    selectedMovableId = selId;
    canvas.style.cursor = pinMode ? 'crosshair' : arrangeMode ? 'grab' : 'default';
    if (flip) rebuildStage();
    updateOutline();
    requestRender();
  }

  function setPinMode(enabled) {
    pinMode = Boolean(enabled);
    canvas.style.cursor = pinMode ? 'crosshair' : arrangeMode ? 'grab' : 'default';
  }

  function setPins(pins) {
    currentPins = pins || [];
    syncPinAnchors();
    requestRender();
  }

  function setAllOpen(open) {
    for (const id of stage?.pivots.keys() || []) openTarget.set(id, Boolean(open));
    walker?.refresh();
    applyOpenTransforms();
    shadowDirty = true;
    requestRender();
  }

  function getOpenState() {
    let total = 0, openCount = 0;
    for (const id of stage?.pivots.keys() || []) {
      total++;
      if (openTarget.get(id)) openCount++;
    }
    return { total, openCount, allOpen: total > 0 && openCount === total };
  }

  // A picture from where one would stand for `spot` ({at:[x,y], look:[x,y,z]}), for the "Start with" tiles.
  function renderThumbnail(sceneData, spot, width = 240, height = 160) {
    if (!spot?.at) return '';
    const prevW = canvas.clientWidth, prevH = canvas.clientHeight, prevPR = pr;
    const ts = makeStage(sceneData.things || [], { picks: false });
    const tmp = new THREE.Scene();
    tmp.background = scene.background;
    tmp.environment = scene.environment;
    tmp.environmentIntensity = scene.environmentIntensity;
    const tl = new THREE.Group(), tw = new THREE.Group();
    tmp.add(ts.shell, ts.fresh, tl, tw);
    buildLights(sceneData.lights || [], tl, tw, 1024);
    const cam = new THREE.PerspectiveCamera(vFov(78, width / height), width / height, 0.6, 1400);
    const a = aimAt(spot.at[0], spot.at[1], spot.look);
    placeCamera(cam, spot.at[0], spot.at[1], a.yaw, a.pitch);

    renderer.setScissorTest(false);
    renderer.setPixelRatio(1);
    renderer.setSize(width, height, false);
    renderer.shadowMap.needsUpdate = true;
    renderWithAO(tmp, cam, width, height);
    renderer.shadowMap.needsUpdate = false;
    const c2 = document.createElement('canvas');
    c2.width = width;
    c2.height = height;
    c2.getContext('2d')?.drawImage(renderer.domElement, 0, 0, width, height);
    const dataUrl = c2.toDataURL('image/jpeg', 0.82);

    disposeStage(ts);
    clearLights(tl);
    clearLights(tw);
    renderer.setPixelRatio(prevPR);
    if (prevW > 0 && prevH > 0) renderer.setSize(prevW, prevH, false);
    sizeKey = '';
    requestRender();
    return dataUrl;
  }

  function getPinPositions() {
    scene.updateMatrixWorld(true);
    return pinRecords.map((rec) => {
      rec.anchor.getWorldPosition(tmpV);
      return { n: rec.pin.n, thing: rec.pin.thing, p: toRoom(tmpV).map((v) => Math.round(v * 100) / 100) };
    });
  }

  function dispose() {
    disposed = true;
    if (rafId) cancelAnimationFrame(rafId);
    ro.disconnect();
    window.removeEventListener('keydown', onKeyDown);
    window.removeEventListener('keyup', onKeyUp);
    window.removeEventListener('blur', onBlur);
    sceneTarget?.dispose();
    aoTarget?.dispose();
    quadGeom.dispose();
    aoMat.dispose();
    compMat.dispose();
    envRT.dispose();
    renderer.dispose();
  }

  return {
    setScene,
    setMarks,
    goTo,
    walkTo,
    lookAt,
    turnAround,
    flash,
    setLens(deg) { goal.zoom = clamp(deg / baseLens(), 35 / baseLens(), 85 / baseLens()); requestRender(); },
    eyeNow: () => ({ ...eye }),
    setMove(f, s) { padMove = { f, s }; requestRender(); },
    getEye: () => ({ x: eye.x, y: eye.y, yaw: eye.yaw, pitch: eye.pitch, hfov: hFovNow() }),
    canStand: (x, y) => (walker ? walker.valid(x, y) : true),
    stats: () => ({ ...stats }),
    setCompare,
    setArrangeMode,
    setPinMode,
    setPins,
    setAllOpen,
    getOpenState,
    getPinPositions,
    renderThumbnail,
    requestRender,
    dispose,
  };
}
