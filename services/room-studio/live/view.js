import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';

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
}) {
  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: true,
    powerPreference: 'high-performance',
    preserveDrawingBuffer: true,
  });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.NeutralToneMapping;
  renderer.toneMappingExposure = 0.95;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0xe6e4df);

  const pmrem = new THREE.PMREMGenerator(renderer);
  const envScene = new RoomEnvironment();
  const envRT = pmrem.fromScene(envScene, 0.04);
  envScene.dispose();
  pmrem.dispose();
  scene.environment = envRT.texture;
  scene.environmentIntensity = 0.22;

  const camera = new THREE.PerspectiveCamera(46, 4 / 3, 1, 1400);

  const shellGroup = new THREE.Group();
  const newGroup = new THREE.Group();
  const todayGroup = new THREE.Group();
  const lightsGroup = new THREE.Group();
  const workLightsGroup = new THREE.Group();
  const helperGroup = new THREE.Group();
  todayGroup.visible = false;
  scene.add(shellGroup, newGroup, todayGroup, lightsGroup, workLightsGroup, helperGroup);

  // Neutral daylight bounce from below keeps the ceiling light gray and recessed shaker frames readable.
  const hemi = new THREE.HemisphereLight(0xf7f8fb, 0xe2ddd5, 1.15);
  scene.add(hemi);
  const ambient = new THREE.AmbientLight(0xfff6ea, 0.3);
  scene.add(ambient);

  const grainTextures = {
    wood: makeGrainTexture('wood'),
    carpet: makeGrainTexture('carpet'),
    cloth: makeGrainTexture('cloth'),
  };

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
      emissive: glow > 0 ? color : new THREE.Color(0x000000),
      emissiveIntensity: glow > 0 ? Math.min(glow * 0.22, 2.0) : 0,
      transparent: isGlass,
      opacity: isGlass ? 0.26 : 1,
      side: doubleSided ? THREE.DoubleSide : THREE.FrontSide,
    });
    matCache.set(key, mat);
    return mat;
  }

  function getBoxGeom(dx, dy, dz, bev) {
    const b = bev > 0 && Math.min(dx, dy, dz) > bev * 2.2 ? Math.round(bev * 100) / 100 : 0;
    const key = `${dx.toFixed(2)}_${dy.toFixed(2)}_${dz.toFixed(2)}_${b}`;
    if (geomCache.has(key)) return geomCache.get(key);
    const g = b > 0 ? new RoundedBoxGeometry(dx, dy, dz, 2, b) : new THREE.BoxGeometry(dx, dy, dz);
    applyBoxUVs(g);
    g.userData.cached = true;
    geomCache.set(key, g);
    return g;
  }

  function buildPrimMesh(prim, thingRef) {
    const mat = getMaterial(prim.m, prim.t === 'mesh');
    let mesh = null;

    if (prim.t === 'box') {
      const dx = Math.max(0.06, Math.abs(prim.b[0] - prim.a[0]));
      const dy = Math.max(0.06, Math.abs(prim.b[2] - prim.a[2]));
      const dz = Math.max(0.06, Math.abs(prim.b[1] - prim.a[1]));
      mesh = new THREE.Mesh(getBoxGeom(dx, dy, dz, prim.bev || 0), mat);
      mesh.position.set(
        (prim.a[0] + prim.b[0]) / 2,
        (prim.a[2] + prim.b[2]) / 2,
        (prim.a[1] + prim.b[1]) / 2
      );
    } else if (prim.t === 'prism') {
      mesh = new THREE.Mesh(buildPrismGeometry(prim.ax, prim.p, prim.from, prim.to), mat);
    } else if (prim.t === 'mesh') {
      mesh = new THREE.Mesh(buildMeshGeometry(prim.v, prim.f), mat);
    } else if (prim.t === 'cyl') {
      const a = toThree(prim.a);
      const b = toThree(prim.b);
      const d = b.clone().sub(a);
      const len = Math.max(0.05, d.length());
      const g = new THREE.CylinderGeometry(prim.r || 0.5, prim.r || 0.5, len, 18);
      mesh = new THREE.Mesh(g, mat);
      mesh.position.copy(a).add(b).multiplyScalar(0.5);
      if (len > 1e-4) {
        mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), d.normalize());
      }
    } else if (prim.t === 'tube') {
      const pts = (prim.p || []).map(toThree);
      if (pts.length >= 2) {
        const curve = new THREE.CatmullRomCurve3(pts);
        const g = new THREE.TubeGeometry(curve, Math.max(12, pts.length * 6), prim.r || 1, 12, false);
        mesh = new THREE.Mesh(g, mat);
      }
    }

    if (!mesh) return null;
    const isGlow = prim.m === 'daylight' || prim.m === 'led' || prim.m === 'glass';
    const isShell = thingRef.group === 'shell';
    const wallX = room.size?.wall || 120;
    const isBoundaryFixture = thingRef.group === 'fixed' && thingRef.box && thingRef.box[1][0] >= wallX - 0.1;
    mesh.castShadow = !isGlow && !isShell && !isBoundaryFixture;
    mesh.receiveShadow = !isGlow;
    mesh.userData.thing = thingRef;
    return mesh;
  }

  function buildThingGroup(thing) {
    const outer = new THREE.Group();
    outer.userData.thing = thing;

    let targetParent = outer;
    let pivot = null;

    if (thing.movable && thing.at) {
      outer.position.copy(toThree(thing.at.pos));
      outer.rotation.y = -(thing.at.rot || 0) * DEG;
    } else if (thing.open) {
      if (thing.open.type === 'hinge' && Array.isArray(thing.open.axis)) {
        const [ax, ay] = thing.open.axis;
        pivot = new THREE.Group();
        pivot.position.set(ax, 0, ay);
        const inner = new THREE.Group();
        inner.position.set(-ax, 0, -ay);
        pivot.add(inner);
        outer.add(pivot);
        targetParent = inner;
      } else if (thing.open.type === 'slide') {
        pivot = new THREE.Group();
        outer.add(pivot);
        targetParent = pivot;
      }
    }

    for (const prim of thing.prims || []) {
      const m = buildPrimMesh(prim, thing);
      if (m) targetParent.add(m);
    }
    return { outer, pivot };
  }

  function disposeGroup(group) {
    while (group.children.length) {
      const child = group.children[0];
      group.remove(child);
      child.traverse((o) => {
        if (o.isMesh && o.geometry && !o.geometry.userData?.cached) {
          // Keep shared box geometries cached; dispose custom prisms/tubes/cyls.
          if (!geomCache.has(o.geometry.uuid) && o.geometry.type === 'BufferGeometry') {
            o.geometry.dispose();
          }
        }
      });
    }
  }

  // Track interactive state across scene rebuilds.
  const openTarget = new Map();
  const openCurrent = new Map();
  const openPivots = new Map();
  const thingGroups = new Map();
  const movableMeta = new Map();
  let currentSurfaces = [];
  let currentSceneData = null;
  let currentPins = [];
  const pinRecords = []; // { pin, anchor, parentGroup }

  let arrangeMode = false;
  let selectedMovableId = null;
  let pinMode = false;
  let compareEnabled = false;
  let comparePct = 50;

  // Outline mesh for selected movable item.
  const outlineMat = new THREE.LineBasicMaterial({ color: 0xe0a03c, transparent: true, opacity: 0.95 });
  const outlineGroup = new THREE.Group();
  outlineGroup.visible = false;
  helperGroup.add(outlineGroup);

  const surfaceHintMat = new THREE.MeshBasicMaterial({
    color: 0xe0a03c,
    transparent: true,
    opacity: 0.14,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
  const surfaceHints = new THREE.Group();
  helperGroup.add(surfaceHints);

  function rebuildLights(lights, targetGroup = lightsGroup, targetWorkLights = workLightsGroup) {
    disposeGroup(targetGroup);
    if (targetWorkLights) disposeGroup(targetWorkLights);
    const wall = room.size?.wall || 120;
    const depth = room.size?.depth || 96;
    const cx = wall / 2;
    const cy = Math.min(depth * 0.28, 44);
    const span = Math.min(Math.max(wall, depth * 0.65), 125);

    const windows = (lights || []).filter((l) => l.type === 'window');
    const sideWin = windows.find((l) => Math.abs(l.dir?.[0] ?? 0) > 0.35);
    const key = new THREE.DirectionalLight(0xfffaf3, 1.0);
    if (sideWin) {
      // Place key just inside the window plane so trim/railing never cast hard light-shaft stripes.
      const wy = clamp(sideWin.p?.[1] ?? cy + 30, 30, depth * 0.6);
      const wz = clamp(sideWin.p?.[2] ?? 72, 48, 95);
      key.position.set(wall - 2, wz + 28, wy + 55);
      const bounce = new THREE.PointLight(0xf6f9ff, 6, Math.max(wall, depth) * 1.6, 0.6);
      bounce.position.set(wall - 12, wz, wy);
      targetGroup.add(bounce);
    } else {
      key.position.set(wall + 20, 105, depth * 0.55);
    }
    key.target.position.set(cx - 8, 28, cy);
    key.castShadow = true;
    key.shadow.mapSize.set(2048, 2048);
    key.shadow.camera.near = 10;
    key.shadow.camera.far = 420;
    key.shadow.camera.left = -span;
    key.shadow.camera.right = span;
    key.shadow.camera.top = span;
    key.shadow.camera.bottom = -span;
    key.shadow.bias = -0.00012;
    key.shadow.normalBias = 0.06;
    key.shadow.radius = 2.8;
    targetGroup.add(key, key.target);

    // Soft camera-side daylight fill + floor bounce so ceiling stays light gray and white cabinets stay crisp.
    const roomBounce = new THREE.DirectionalLight(0xfffaf4, 0.35);
    roomBounce.position.set(cx * 0.9, 68, Math.min(depth * 0.95, 220));
    roomBounce.target.position.set(cx, 36, 8);
    targetGroup.add(roomBounce, roomBounce.target);

    const floorBounce = new THREE.DirectionalLight(0xfaf6ef, 0.95);
    floorBounce.position.set(cx, 4, cy + 40);
    floorBounce.target.position.set(cx, 96, 18);
    targetGroup.add(floorBounce, floorBounce.target);

    const workDest = targetWorkLights || targetGroup;
    for (const l of lights || []) {
      if (l.type === 'strip') {
        const pt = new THREE.PointLight(l.warm === false ? 0xf2f7ff : 0xffd29a, 9, 40, 1.15);
        pt.position.copy(toThree(l.p)).add(new THREE.Vector3(0, -1.5, 1.5));
        workDest.add(pt);
      } else if (l.type === 'lamp') {
        const pt = new THREE.PointLight(l.warm === false ? 0xf2f7ff : 0xffd29a, 5, 110, 1.2);
        pt.position.copy(toThree(l.p));
        workDest.add(pt);
      }
    }
  }

  function updateOutline() {
    disposeGroup(outlineGroup);
    disposeGroup(surfaceHints);
    if (!arrangeMode || !selectedMovableId) {
      outlineGroup.visible = false;
      return;
    }
    const grp = thingGroups.get(selectedMovableId);
    const meta = movableMeta.get(selectedMovableId);
    if (!grp) {
      outlineGroup.visible = false;
      return;
    }
    const box = new THREE.Box3().setFromObject(grp);
    if (box.isEmpty()) {
      outlineGroup.visible = false;
      return;
    }
    const size = new THREE.Vector3();
    const center = new THREE.Vector3();
    box.getSize(size);
    box.getCenter(center);
    const pad = 0.6;
    const wire = new THREE.LineSegments(
      new THREE.EdgesGeometry(new THREE.BoxGeometry(size.x + pad, size.y + pad, size.z + pad)),
      outlineMat
    );
    wire.position.copy(center);
    outlineGroup.add(wire);
    outlineGroup.visible = true;

    const allowedIds = meta?.itemDef?.on || [];
    for (const s of currentSurfaces) {
      if (!allowedIds.includes(s.id)) continue;
      const g = new THREE.PlaneGeometry(s.w, s.h);
      const m = new THREE.Mesh(g, surfaceHintMat);
      const o = toThree(s.origin);
      const u = toThree(s.u).normalize();
      const v = toThree(s.v).normalize();
      const n = new THREE.Vector3().crossVectors(u, v).normalize();
      const basis = new THREE.Matrix4().makeBasis(u, v, n);
      m.quaternion.setFromRotationMatrix(basis);
      m.position.copy(o)
        .addScaledVector(u, s.w / 2)
        .addScaledVector(v, s.h / 2)
        .addScaledVector(n, 0.15);
      surfaceHints.add(m);
    }
  }

  function syncPinAnchors() {
    for (const rec of pinRecords) {
      if (rec.anchor.parent) rec.anchor.parent.remove(rec.anchor);
    }
    pinRecords.length = 0;

    for (const pin of currentPins) {
      const worldVec = toThree(pin.p);
      const parent = (pin.thing && thingGroups.get(pin.thing)) || scene;
      const anchor = new THREE.Object3D();
      parent.updateMatrixWorld(true);
      const localVec = parent === scene ? worldVec.clone() : parent.worldToLocal(worldVec.clone());
      anchor.position.copy(localVec);
      parent.add(anchor);
      pinRecords.push({ pin, anchor, parent });
    }
  }

  function applyOpenTransforms() {
    let anyMoving = false;
    const instant = Boolean(calmMotion?.matches);
    for (const [id, entry] of openPivots.entries()) {
      const target = openTarget.get(id) ? 1 : 0;
      const cur = openCurrent.get(id) ?? 0;
      const diff = target - cur;
      const next = instant || Math.abs(diff) < 0.004 ? target : cur + diff * 0.22;
      if (next !== target) anyMoving = true;
      openCurrent.set(id, next);
      if (entry.open.type === 'hinge') {
        entry.pivot.rotation.y = -(entry.open.deg || 90) * next * DEG;
      } else if (entry.open.type === 'slide') {
        const by = entry.open.by || [0, 0, 0];
        entry.pivot.position.set(by[0] * next, by[2] * next, by[1] * next);
      }
    }
    return anyMoving;
  }

  // Camera orbit state + room bounds clamping.
  const camState = {
    target: new THREE.Vector3(60, 38, 12),
    goalTarget: new THREE.Vector3(60, 38, 12),
    yaw: 0,
    goalYaw: 0,
    pitch: 0.22,
    goalPitch: 0.22,
    dist: 92,
    goalDist: 92,
    fov: 46,
    goalFov: 46,
  };

  const viewBounds = (() => {
    const xs = [8, (room.size?.wall || 120) - 8];
    const ys = [8, (room.size?.depth || 96) - 6];
    for (const v of Object.values(room.views || {})) {
      if (v.from) {
        xs.push(v.from[0]);
        ys.push(v.from[1]);
      }
    }
    return {
      minX: Math.min(...xs),
      maxX: Math.max(...xs),
      minY: Math.min(...ys),
      maxY: Math.max(...ys),
    };
  })();

  function clampCameraPos(pos, target) {
    const x = clamp(pos.x, viewBounds.minX, viewBounds.maxX);
    const z = clamp(pos.z, viewBounds.minY, viewBounds.maxY);
    const ceilAtX = room.ceil ? room.ceil(clamp(x, 0, room.size?.wall || 120)) : 108;
    const y = clamp(pos.y, 10, Math.max(24, ceilAtX - 6));
    const out = new THREE.Vector3(x, y, z);
    if (out.distanceTo(target) < 12) {
      const dir = out.clone().sub(target);
      if (dir.lengthSq() < 1e-4) dir.set(0, 0.2, 1);
      dir.normalize().multiplyScalar(12);
      out.copy(target).add(dir);
    }
    return out;
  }

  function applyCamera(instant = false) {
    const k = instant ? 1 : 0.24;
    const lerpAngle = (a, b, t) => {
      let d = ((b - a + Math.PI) % (2 * Math.PI)) - Math.PI;
      if (d < -Math.PI) d += 2 * Math.PI;
      return a + d * t;
    };
    camState.target.lerp(camState.goalTarget, k);
    camState.yaw = lerpAngle(camState.yaw, camState.goalYaw, k);
    camState.pitch = camState.pitch + (camState.goalPitch - camState.pitch) * k;
    camState.dist = camState.dist + (camState.goalDist - camState.dist) * k;
    camState.fov = camState.fov + (camState.goalFov - camState.fov) * k;

    const cp = Math.cos(camState.pitch);
    const sp = Math.sin(camState.pitch);
    const rawPos = new THREE.Vector3(
      camState.target.x + camState.dist * cp * Math.sin(camState.yaw),
      camState.target.y + camState.dist * sp,
      camState.target.z + camState.dist * cp * Math.cos(camState.yaw)
    );
    const clampedPos = clampCameraPos(rawPos, camState.target);
    camera.position.copy(clampedPos);
    camera.lookAt(camState.target);
    if (Math.abs(camera.fov - vFov(camState.fov, camera.aspect)) > 0.05) {
      camera.fov = vFov(camState.fov, camera.aspect);
      camera.updateProjectionMatrix();
    }
    const moving =
      camState.target.distanceTo(camState.goalTarget) > 0.08 ||
      Math.abs(camState.pitch - camState.goalPitch) > 0.002 ||
      Math.abs(camState.dist - camState.goalDist) > 0.08 ||
      Math.abs(((camState.goalYaw - camState.yaw + Math.PI) % (2 * Math.PI)) - Math.PI) > 0.002;
    if (!moving) {
      camState.target.copy(camState.goalTarget);
      camState.yaw = camState.goalYaw;
      camState.pitch = camState.goalPitch;
      camState.dist = camState.goalDist;
    }
    return moving;
  }

  function projectPins() {
    if (!onPinsProject) return;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (!w || !h) return;
    scene.updateMatrixWorld(true);
    camera.updateMatrixWorld(true);
    const out = [];
    const tmp = new THREE.Vector3();
    for (const rec of pinRecords) {
      rec.anchor.getWorldPosition(tmp);
      const camSpace = tmp.clone().applyMatrix4(camera.matrixWorldInverse);
      const ndc = tmp.clone().project(camera);
      const visible = camSpace.z < -1 && ndc.x >= -1.05 && ndc.x <= 1.05 && ndc.y >= -1.05 && ndc.y <= 1.05;
      out.push({
        n: rec.pin.n,
        x: (ndc.x * 0.5 + 0.5) * w,
        y: (-ndc.y * 0.5 + 0.5) * h,
        visible,
      });
    }
    onPinsProject(out);
  }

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
        samples: 4,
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
    if (!ensureTargets(pw, ph)) {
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

  let rafId = 0;
  let disposed = false;

  function renderFrame() {
    rafId = 0;
    if (disposed) return;

    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    const pr = Math.min(window.devicePixelRatio || 1, 2);
    const pw = Math.max(1, Math.round(w * pr));
    const ph = Math.max(1, Math.round(h * pr));
    if (w > 0 && h > 0) {
      if (canvas.width !== pw || canvas.height !== ph) {
        renderer.setSize(w, h, false);
      }
      const nextAspect = w / h;
      if (Math.abs(camera.aspect - nextAspect) > 1e-4) {
        camera.aspect = nextAspect;
        camera.updateProjectionMatrix();
      }
    }

    const camMoving = applyCamera(false);
    const doorMoving = applyOpenTransforms();
    if (arrangeMode && selectedMovableId) updateOutline();

    if (compareEnabled) {
      const cw = canvas.clientWidth || 1;
      const ch = canvas.clientHeight || 1;
      const splitPx = Math.round((clamp(comparePct, 0, 100) / 100) * cw);

      todayGroup.visible = true;
      newGroup.visible = false;
      workLightsGroup.visible = false;
      helperGroup.visible = false;
      renderWithAO(scene, camera, pw, ph, { x: 0, w: splitPx, cw, ch });

      todayGroup.visible = false;
      newGroup.visible = true;
      workLightsGroup.visible = true;
      helperGroup.visible = true;
      renderWithAO(scene, camera, pw, ph, { x: splitPx, w: Math.max(0, cw - splitPx), cw, ch });

      renderer.setScissorTest(false);
    } else {
      todayGroup.visible = false;
      newGroup.visible = true;
      workLightsGroup.visible = true;
      helperGroup.visible = true;
      renderWithAO(scene, camera, pw, ph);
    }

    projectPins();

    if (camMoving || doorMoving) {
      requestRender();
    }
  }

  function requestRender() {
    if (!rafId && !disposed) {
      rafId = requestAnimationFrame(renderFrame);
    }
  }

  const ro = new ResizeObserver(() => requestRender());
  ro.observe(canvas);

  // Pointer & touch handling: orbit, pinch zoom, door/drawer tap, arrange drag, long press, pin placement.
  const raycaster = new THREE.Raycaster();
  const activePointers = new Map();
  let dragState = null;
  let longPressTimer = 0;

  const getNdc = (clientX, clientY) => {
    const r = canvas.getBoundingClientRect();
    return new THREE.Vector2(
      ((clientX - r.left) / Math.max(1, r.width)) * 2 - 1,
      -((clientY - r.top) / Math.max(1, r.height)) * 2 + 1
    );
  };

  function pickIntersect(clientX, clientY, roots) {
    raycaster.setFromCamera(getNdc(clientX, clientY), camera);
    const hits = raycaster.intersectObjects(roots, true);
    return hits.find((h) => h.object.visible) || null;
  }

  function dragItemToPointer(itemId, clientX, clientY, commit = false) {
    const meta = movableMeta.get(itemId);
    const grp = thingGroups.get(itemId);
    if (!meta || !grp || !placeFn) return;
    raycaster.setFromCamera(getNdc(clientX, clientY), camera);

    const allowedIds = meta.itemDef?.on || [];
    const allowedSurfaces = currentSurfaces.filter((s) => allowedIds.includes(s.id));
    if (!allowedSurfaces.length) return;

    let chosen = null;
    let bestInsideDist = Infinity;
    let bestFallback = null;
    let bestFallbackScore = Infinity;

    for (const s of allowedSurfaces) {
      const origin = toThree(s.origin);
      const u = toThree(s.u).normalize();
      const v = toThree(s.v).normalize();
      const normal = new THREE.Vector3().crossVectors(u, v).normalize();
      const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(normal, origin);
      const hit = new THREE.Vector3();
      if (!raycaster.ray.intersectPlane(plane, hit)) continue;
      const rel = hit.clone().sub(origin);
      const su = rel.dot(u);
      const sv = rel.dot(v);
      const camDist = hit.distanceTo(camera.position);
      const inside = su >= -4 && su <= s.w + 4 && sv >= -4 && sv <= s.h + 4;
      if (inside && camDist < bestInsideDist) {
        bestInsideDist = camDist;
        chosen = { surf: s, u: su, v: sv };
      }
      const edgeErr = Math.max(0, -su, su - s.w) + Math.max(0, -sv, sv - s.h);
      if (edgeErr < bestFallbackScore) {
        bestFallbackScore = edgeErr;
        bestFallback = { surf: s, u: su, v: sv };
      }
    }

    const pickSurf = chosen || bestFallback;
    if (!pickSurf) return;

    const currentAt = meta.at || {};
    const placed = placeFn(itemId, {
      on: pickSurf.surf.id,
      u: pickSurf.u,
      v: pickSurf.v,
      rot: currentAt.rot ?? meta.itemDef?.home?.rot ?? 0,
    });
    if (!placed) return;

    const worldPos = toThree(pickSurf.surf.origin)
      .addScaledVector(toThree(pickSurf.surf.u), placed.u)
      .addScaledVector(toThree(pickSurf.surf.v), placed.v);
    grp.position.copy(worldPos);
    grp.rotation.y = -(placed.rot || 0) * DEG;
    meta.at = placed;
    updateOutline();
    requestRender();

    if (commit) {
      onMoveCommit?.(itemId, placed);
    } else {
      onMoveMovable?.(itemId, placed);
    }
  }

  function clearLongPress() {
    if (longPressTimer) {
      clearTimeout(longPressTimer);
      longPressTimer = 0;
    }
  }

  canvas.addEventListener('pointerdown', (e) => {
    try { canvas.setPointerCapture(e.pointerId); } catch {}
    activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    clearLongPress();

    if (activePointers.size === 2) {
      const pts = [...activePointers.values()];
      const d = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      dragState = { mode: 'pinch', startDist: d, baseGoalDist: camState.goalDist };
      return;
    }

    if (pinMode) {
      dragState = { mode: 'pin', x: e.clientX, y: e.clientY, moved: false };
      return;
    }

    const hitNew = pickIntersect(e.clientX, e.clientY, [newGroup]);
    let hitThing = hitNew?.object?.userData?.thing;

    if (arrangeMode && (!hitThing || !hitThing.movable)) {
      raycaster.setFromCamera(getNdc(e.clientX, e.clientY), camera);
      let bestDist = Infinity;
      for (const [id, grp] of thingGroups.entries()) {
        if (!movableMeta.has(id)) continue;
        const b = new THREE.Box3().setFromObject(grp).expandByScalar(1.5);
        const pt = new THREE.Vector3();
        if (raycaster.ray.intersectBox(b, pt)) {
          const d = pt.distanceTo(camera.position);
          if (d < bestDist) {
            bestDist = d;
            hitThing = grp.userData.thing;
          }
        }
      }
    }

    if (arrangeMode && hitThing?.movable) {
      selectedMovableId = hitThing.id;
      onSelectMovable?.(hitThing.id);
      updateOutline();
      requestRender();
      dragState = { mode: 'item', itemId: hitThing.id, x: e.clientX, y: e.clientY, moved: false };
      return;
    }

    if (!arrangeMode && hitThing?.movable) {
      longPressTimer = setTimeout(() => {
        longPressTimer = 0;
        if (dragState && !dragState.moved) {
          arrangeMode = true;
          selectedMovableId = hitThing.id;
          onSelectMovable?.(hitThing.id, true);
          updateOutline();
          requestRender();
          dragState = { mode: 'item', itemId: hitThing.id, x: dragState.x, y: dragState.y, moved: false };
        }
      }, 420);
    }

    dragState = {
      mode: 'orbit',
      x: e.clientX,
      y: e.clientY,
      moved: false,
      hitThing,
    };
  });

  canvas.addEventListener('pointermove', (e) => {
    if (!activePointers.has(e.pointerId)) return;
    activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (dragState?.mode === 'pinch' && activePointers.size === 2) {
      const pts = [...activePointers.values()];
      const d = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      if (d > 4 && dragState.startDist > 4) {
        const scale = dragState.startDist / d;
        camState.goalDist = clamp(dragState.baseGoalDist * scale, 22, 260);
        requestRender();
      }
      return;
    }

    if (!dragState) return;
    const dx = e.clientX - dragState.x;
    const dy = e.clientY - dragState.y;
    if (Math.hypot(dx, dy) > 5) {
      dragState.moved = true;
      clearLongPress();
    }

    if (dragState.mode === 'item') {
      dragItemToPointer(dragState.itemId, e.clientX, e.clientY, false);
    } else if (dragState.mode === 'orbit') {
      dragState.x = e.clientX;
      dragState.y = e.clientY;
      camState.goalYaw -= dx * 0.0075;
      camState.goalPitch = clamp(camState.goalPitch + dy * 0.006, 0.06, 1.32);
      requestRender();
    }
  });

  function endPointer(e) {
    activePointers.delete(e.pointerId);
    clearLongPress();

    if (activePointers.size < 2 && dragState?.mode === 'pinch') {
      dragState = null;
      return;
    }
    if (!dragState) return;

    if (dragState.mode === 'item') {
      if (dragState.moved) {
        dragItemToPointer(dragState.itemId, e.clientX, e.clientY, true);
      }
    } else if (!dragState.moved) {
      if (dragState.mode === 'pin') {
        const hit = pickIntersect(e.clientX, e.clientY, [newGroup, shellGroup]);
        if (hit) {
          const roomPt = toRoom(hit.point).map((n) => Math.round(n * 100) / 100);
          const thingId = hit.object.userData?.thing?.id || '';
          onPinPlace?.({ thing: thingId, p: roomPt });
        }
      } else if (dragState.mode === 'orbit') {
        if (arrangeMode && !dragState.hitThing?.movable) {
          selectedMovableId = null;
          onSelectMovable?.(null);
          updateOutline();
          requestRender();
        } else if (!arrangeMode && dragState.hitThing?.open) {
          const id = dragState.hitThing.id;
          const nextOpen = !openTarget.get(id);
          openTarget.set(id, nextOpen);
          onOpenToggle?.(id, nextOpen);
          requestRender();
        }
      }
    }

    dragState = null;
  }

  canvas.addEventListener('pointerup', endPointer);
  canvas.addEventListener('pointercancel', endPointer);

  canvas.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      const factor = 1 + clamp(e.deltaY * 0.0012, -0.25, 0.25);
      camState.goalDist = clamp(camState.goalDist * factor, 22, 260);
      requestRender();
    },
    { passive: false }
  );

  function setScene(sceneData, todayThings = [], surfaces = [], items = [], atMap = {}) {
    currentSceneData = sceneData;
    currentSurfaces = surfaces;

    disposeGroup(shellGroup);
    disposeGroup(newGroup);
    disposeGroup(todayGroup);
    openPivots.clear();
    thingGroups.clear();
    movableMeta.clear();

    const itemById = Object.fromEntries((items || []).map((it) => [it.id, it]));

    for (const thing of sceneData.things || []) {
      const { outer, pivot } = buildThingGroup(thing);
      thingGroups.set(thing.id, outer);
      if (thing.group === 'shell') {
        shellGroup.add(outer);
      } else {
        newGroup.add(outer);
      }
      if (thing.open && pivot) {
        if (!openTarget.has(thing.id)) openTarget.set(thing.id, false);
        if (!openCurrent.has(thing.id)) openCurrent.set(thing.id, 0);
        openPivots.set(thing.id, { pivot, open: thing.open });
      }
      if (thing.movable) {
        movableMeta.set(thing.id, {
          itemDef: itemById[thing.id],
          at: atMap[thing.id] || itemById[thing.id]?.home,
        });
      }
    }

    for (const thing of todayThings || []) {
      const { outer } = buildThingGroup(thing);
      todayGroup.add(outer);
    }

    rebuildLights(sceneData.lights || []);
    applyOpenTransforms();
    syncPinAnchors();
    updateOutline();
    requestRender();
  }

  function setView(viewDef, instant = false) {
    if (!viewDef) return;
    const from = toThree(viewDef.from);
    const to = toThree(viewDef.to);
    const diff = from.clone().sub(to);
    const dist = Math.max(18, diff.length());
    camState.goalTarget.copy(to);
    camState.goalDist = dist;
    camState.goalYaw = Math.atan2(diff.x, diff.z);
    camState.goalPitch = clamp(Math.asin(clamp(diff.y / dist, -0.95, 0.95)), 0.05, 1.32);
    camState.goalFov = viewDef.fov || 46;
    if (instant) {
      applyCamera(true);
    }
    requestRender();
  }

  function setCompare(enabled, pct = 50) {
    compareEnabled = Boolean(enabled);
    comparePct = pct;
    requestRender();
  }

  function setArrangeMode(enabled, selId = selectedMovableId) {
    arrangeMode = Boolean(enabled);
    selectedMovableId = selId;
    canvas.style.cursor = pinMode ? 'crosshair' : arrangeMode ? 'grab' : 'default';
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
    const val = Boolean(open);
    for (const id of openPivots.keys()) {
      openTarget.set(id, val);
    }
    applyOpenTransforms();
    requestRender();
  }

  function getOpenState() {
    let total = 0;
    let openCount = 0;
    for (const id of openPivots.keys()) {
      total++;
      if (openTarget.get(id)) openCount++;
    }
    return { total, openCount, allOpen: total > 0 && openCount === total };
  }

  function renderThumbnail(sceneData, viewDef, width = 240, height = 160) {
    if (!viewDef) return '';
    const prevW = canvas.clientWidth;
    const prevH = canvas.clientHeight;
    const prevCompare = compareEnabled;
    const prevCam = {
      target: camState.target.clone(),
      goalTarget: camState.goalTarget.clone(),
      yaw: camState.yaw,
      goalYaw: camState.goalYaw,
      pitch: camState.pitch,
      goalPitch: camState.goalPitch,
      dist: camState.dist,
      goalDist: camState.goalDist,
      fov: camState.fov,
      goalFov: camState.goalFov,
    };

    const tempShell = new THREE.Group();
    const tempNew = new THREE.Group();
    const tempLights = new THREE.Group();
    const tempWorkLights = new THREE.Group();
    const tempScene = new THREE.Scene();
    tempScene.background = scene.background;
    tempScene.environment = scene.environment;
    tempScene.environmentIntensity = scene.environmentIntensity;
    tempScene.add(new THREE.HemisphereLight(0xf7f8fb, 0xe2ddd5, 1.15));
    tempScene.add(new THREE.AmbientLight(0xfff6ea, 0.3));
    tempScene.add(tempShell, tempNew, tempLights, tempWorkLights);

    for (const thing of sceneData.things || []) {
      const { outer } = buildThingGroup(thing);
      if (thing.group === 'shell') tempShell.add(outer);
      else tempNew.add(outer);
    }
    rebuildLights(sceneData.lights || [], tempLights, tempWorkLights);

    const tempCam = new THREE.PerspectiveCamera(vFov(viewDef.fov || 46, width / height), width / height, 1, 1400);
    tempCam.position.copy(clampCameraPos(toThree(viewDef.from), toThree(viewDef.to)));
    tempCam.lookAt(toThree(viewDef.to));

    renderer.setScissorTest(false);
    renderer.setPixelRatio(1);
    renderer.setSize(width, height, false);
    renderWithAO(tempScene, tempCam, width, height);

    const c2 = document.createElement('canvas');
    c2.width = width;
    c2.height = height;
    const ctx2 = c2.getContext('2d');
    ctx2?.drawImage(renderer.domElement, 0, 0, width, height);
    const dataUrl = c2.toDataURL('image/jpeg', 0.82);

    disposeGroup(tempShell);
    disposeGroup(tempNew);
    disposeGroup(tempLights);
    disposeGroup(tempWorkLights);

    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    if (prevW > 0 && prevH > 0) renderer.setSize(prevW, prevH, false);
    compareEnabled = prevCompare;
    Object.assign(camState, prevCam);
    requestRender();
    return dataUrl;
  }

  function getPinPositions() {
    scene.updateMatrixWorld(true);
    const tmp = new THREE.Vector3();
    return pinRecords.map((rec) => {
      rec.anchor.getWorldPosition(tmp);
      return {
        n: rec.pin.n,
        thing: rec.pin.thing,
        p: toRoom(tmp).map((v) => Math.round(v * 100) / 100),
      };
    });
  }

  function dispose() {
    disposed = true;
    if (rafId) cancelAnimationFrame(rafId);
    ro.disconnect();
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
    setView,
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
