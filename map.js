// map.js - Standalone zero-build Interactive World & Town Map engine for D壹
(function () {
  'use strict';

  const WORLD_BASE_W = 2000;
  const DEFAULT_WORLD_W = 1600;
  const DEFAULT_WORLD_H = 1000;
  const MAX_OPTIMIZE_DIM = 4096;
  const MAX_UPLOAD_BYTES = 15 * 1024 * 1024;
  const MAX_FEATHER_BAKE_DIM = 2048;
  const IDB_NAME = 'dnd_yi_map_assets_v1';
  const IDB_STORE = 'assets';
  const DEBOUNCE_EDIT_MS = 1500;
  const DEBOUNCE_STRUCTURAL_MS = 450;

  // Math helpers
  function clamp(val, min, max) {
    return Math.min(max, Math.max(min, val));
  }

  function clamp01(val) {
    return clamp(Number.isFinite(val) ? val : 0.5, 0, 1);
  }

  function smoothstep(edge0, edge1, x) {
    if (edge1 <= edge0) return x >= edge1 ? 1 : 0;
    const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
    return t * t * (3 - 2 * t);
  }

  function makeId(prefix) {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return prefix + '_' + crypto.randomUUID().replace(/-/g, '').slice(0, 10);
    }
    return prefix + '_' + Math.random().toString(36).slice(2, 11);
  }

  function isSafeHttpUrl(rawUrl) {
    try {
      const parsed = new URL(String(rawUrl || '').trim());
      return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch (_) {
      return false;
    }
  }

  // ---------------------------------------------------------------------------
  // 1. Data Model, Sanitization & LWW/Tombstone Merge
  // ---------------------------------------------------------------------------
  function createEmptyMapState() {
    return {
      world: {
        assetType: 'none',
        assetId: '',
        url: '',
        width: DEFAULT_WORLD_W,
        height: DEFAULT_WORLD_H,
        updatedAt: 0
      },
      towns: [],
      pins: []
    };
  }

  function sanitizeWorld(raw) {
    if (!raw || typeof raw !== 'object') {
      return createEmptyMapState().world;
    }
    const validTypes = ['none', 'r2', 'url', 'local'];
    const assetType = validTypes.includes(raw.assetType) ? raw.assetType : 'none';
    const url = assetType === 'url' && isSafeHttpUrl(raw.url) ? String(raw.url).trim() : '';
    const assetId = (assetType === 'r2' || assetType === 'local') ? String(raw.assetId || '').trim() : '';
    const finalType =
      (assetType === 'url' && !url) ||
      ((assetType === 'r2' || assetType === 'local') && !assetId)
        ? 'none'
        : assetType;

    return {
      assetType: finalType,
      assetId: finalType === 'r2' || finalType === 'local' ? assetId : '',
      url: finalType === 'url' ? url : '',
      width: Math.max(100, Number(raw.width) || DEFAULT_WORLD_W),
      height: Math.max(100, Number(raw.height) || DEFAULT_WORLD_H),
      updatedAt: Number(raw.updatedAt) || 0
    };
  }

  function sanitizeTown(raw, validNodeIds) {
    if (!raw || typeof raw !== 'object') return null;
    const validTypes = ['r2', 'url', 'local'];
    const assetType = validTypes.includes(raw.assetType) ? raw.assetType : 'url';
    const url = assetType === 'url' && isSafeHttpUrl(raw.url) ? String(raw.url).trim() : '';
    const assetId = (assetType === 'r2' || assetType === 'local') ? String(raw.assetId || '').trim() : '';
    if ((assetType === 'url' && !url) || ((assetType === 'r2' || assetType === 'local') && !assetId)) {
      return null;
    }
    const imgW = Math.max(64, Number(raw.imgWidth) || 800);
    const imgH = Math.max(64, Number(raw.imgHeight) || 600);
    const width = clamp(Number(raw.width) || 0.22, 0.015, 2.0);
    const height = clamp(Number(raw.height) || width * (imgH / imgW), 0.015, 2.0);
    const rawPlaceId = raw.linkedPlaceNodeId ? String(raw.linkedPlaceNodeId) : '';
    const linkedPlaceNodeId = rawPlaceId && (!validNodeIds || validNodeIds.has(rawPlaceId)) ? rawPlaceId : '';

    return {
      id: String(raw.id || makeId('t')),
      name: String(raw.name || 'Town').slice(0, 48),
      linkedPlaceNodeId,
      assetType,
      assetId: assetType === 'r2' || assetType === 'local' ? assetId : '',
      url: assetType === 'url' ? url : '',
      imgWidth: imgW,
      imgHeight: imgH,
      x: clamp(Number.isFinite(Number(raw.x)) ? Number(raw.x) : 0.5, -0.5, 1.5),
      y: clamp(Number.isFinite(Number(raw.y)) ? Number(raw.y) : 0.5, -0.5, 1.5),
      width,
      height,
      rotation: Number.isFinite(Number(raw.rotation)) ? Number(raw.rotation) : 0,
      editOpacity: clamp(Number.isFinite(Number(raw.editOpacity)) ? Number(raw.editOpacity) : 0.85, 0.2, 1),
      edgeFeather: clamp(Number.isFinite(Number(raw.edgeFeather)) ? Number(raw.edgeFeather) : 0.12, 0, 0.35),
      revealThreshold: clamp(Number.isFinite(Number(raw.revealThreshold)) ? Number(raw.revealThreshold) : 0, 0, 600),
      zIndex: Number.isFinite(Number(raw.zIndex)) ? Math.round(Number(raw.zIndex)) : 0,
      updatedAt: Number(raw.updatedAt) || 1
    };
  }

  function sanitizePin(raw, validNodeIds, validTownIds) {
    if (!raw || typeof raw !== 'object' || !raw.nodeId) return null;
    const nodeId = String(raw.nodeId);
    if (validNodeIds && !validNodeIds.has(nodeId)) return null;
    let layerId = raw.layerId ? String(raw.layerId) : 'world';
    if (layerId !== 'world' && validTownIds && !validTownIds.has(layerId)) {
      layerId = 'world';
    }
    return {
      id: String(raw.id || makeId('p')),
      nodeId,
      layerId,
      u: clamp01(Number.isFinite(Number(raw.u)) ? Number(raw.u) : 0.5),
      v: clamp01(Number.isFinite(Number(raw.v)) ? Number(raw.v) : 0.5),
      showAtWorldZoom: Boolean(raw.showAtWorldZoom),
      updatedAt: Number(raw.updatedAt) || 1
    };
  }

  function sanitizeMapState(raw, validNodeIds) {
    const empty = createEmptyMapState();
    if (!raw || typeof raw !== 'object') return empty;
    const world = sanitizeWorld(raw.world);
    const towns = Array.isArray(raw.towns)
      ? raw.towns.map(t => sanitizeTown(t, validNodeIds)).filter(Boolean)
      : [];
    const validTownIds = new Set(towns.map(t => t.id));
    const pins = Array.isArray(raw.pins)
      ? raw.pins.map(p => sanitizePin(p, validNodeIds, validTownIds)).filter(Boolean)
      : [];
    return { world, towns, pins };
  }

  function serializeMapState(mapState) {
    const safe = mapState || createEmptyMapState();
    return {
      world: {
        assetType: safe.world.assetType || 'none',
        assetId: safe.world.assetId || '',
        url: safe.world.url || '',
        width: safe.world.width || DEFAULT_WORLD_W,
        height: safe.world.height || DEFAULT_WORLD_H,
        updatedAt: safe.world.updatedAt || 0
      },
      towns: (safe.towns || []).map(t => ({
        id: t.id,
        name: t.name,
        linkedPlaceNodeId: t.linkedPlaceNodeId || '',
        assetType: t.assetType,
        assetId: t.assetId || '',
        url: t.url || '',
        imgWidth: t.imgWidth,
        imgHeight: t.imgHeight,
        x: Math.round(t.x * 10000) / 10000,
        y: Math.round(t.y * 10000) / 10000,
        width: Math.round(t.width * 10000) / 10000,
        height: Math.round(t.height * 10000) / 10000,
        rotation: Math.round((t.rotation || 0) * 10) / 10,
        editOpacity: Math.round(t.editOpacity * 100) / 100,
        edgeFeather: Math.round(t.edgeFeather * 1000) / 1000,
        revealThreshold: Math.round(t.revealThreshold || 0),
        zIndex: Math.round(t.zIndex || 0),
        updatedAt: t.updatedAt || 1
      })),
      pins: (safe.pins || []).map(p => ({
        id: p.id,
        nodeId: p.nodeId,
        layerId: p.layerId || 'world',
        u: Math.round(p.u * 10000) / 10000,
        v: Math.round(p.v * 10000) / 10000,
        showAtWorldZoom: Boolean(p.showAtWorldZoom),
        updatedAt: p.updatedAt || 1
      }))
    };
  }

  function mergeMapStates(localMapRaw, remoteMapRaw, mergedDeleted, validNodeIds) {
    const localMap = sanitizeMapState(localMapRaw, validNodeIds);
    const remoteMap = sanitizeMapState(remoteMapRaw, validNodeIds);
    let changedFromRemote = false;

    const mergedWorld = (remoteMap.world.updatedAt || 0) > (localMap.world.updatedAt || 0)
      ? remoteMap.world
      : localMap.world;
    if (mergedWorld === remoteMap.world && (remoteMap.world.updatedAt || 0) > (localMap.world.updatedAt || 0)) {
      changedFromRemote = true;
    }

    const localTownMap = new Map(localMap.towns.map(t => [t.id, t]));
    const remoteTownMap = new Map(remoteMap.towns.map(t => [t.id, t]));
    const allTownIds = new Set([...localTownMap.keys(), ...remoteTownMap.keys()]);
    const mergedTowns = [];

    allTownIds.forEach(id => {
      const delTs = (mergedDeleted && mergedDeleted[id]) || 0;
      const lt = localTownMap.get(id);
      const rt = remoteTownMap.get(id);
      let chosen = null;
      if (lt && rt) {
        chosen = (rt.updatedAt || 0) > (lt.updatedAt || 0) ? rt : lt;
        if (delTs > (chosen.updatedAt || 0)) {
          changedFromRemote = true;
          return;
        }
        if (chosen === rt && (rt.updatedAt || 0) > (lt.updatedAt || 0)) changedFromRemote = true;
      } else if (lt) {
        if (delTs > (lt.updatedAt || 0)) {
          changedFromRemote = true;
          return;
        }
        chosen = lt;
      } else if (rt) {
        if (delTs > (rt.updatedAt || 0)) return;
        changedFromRemote = true;
        chosen = rt;
      }
      if (chosen) {
        if (chosen.linkedPlaceNodeId && validNodeIds && !validNodeIds.has(chosen.linkedPlaceNodeId)) {
          chosen = { ...chosen, linkedPlaceNodeId: '' };
        }
        mergedTowns.push(chosen);
      }
    });

    const validTownIds = new Set(mergedTowns.map(t => t.id));
    const localPinMap = new Map(localMap.pins.map(p => [p.id, p]));
    const remotePinMap = new Map(remoteMap.pins.map(p => [p.id, p]));
    const allPinIds = new Set([...localPinMap.keys(), ...remotePinMap.keys()]);
    const mergedPins = [];

    allPinIds.forEach(id => {
      const delTs = (mergedDeleted && mergedDeleted[id]) || 0;
      const lp = localPinMap.get(id);
      const rp = remotePinMap.get(id);
      let chosen = null;
      if (lp && rp) {
        chosen = (rp.updatedAt || 0) > (lp.updatedAt || 0) ? rp : lp;
        if (delTs > (chosen.updatedAt || 0)) {
          changedFromRemote = true;
          return;
        }
        if (chosen === rp && (rp.updatedAt || 0) > (lp.updatedAt || 0)) changedFromRemote = true;
      } else if (lp) {
        if (delTs > (lp.updatedAt || 0)) {
          changedFromRemote = true;
          return;
        }
        chosen = lp;
      } else if (rp) {
        if (delTs > (rp.updatedAt || 0)) return;
        changedFromRemote = true;
        chosen = rp;
      }
      if (chosen && (!validNodeIds || validNodeIds.has(chosen.nodeId))) {
        if (chosen.layerId !== 'world' && !validTownIds.has(chosen.layerId)) {
          chosen = { ...chosen, layerId: 'world', u: 0.5, v: 0.5 };
        }
        mergedPins.push(chosen);
      }
    });

    return {
      map: { world: mergedWorld, towns: mergedTowns, pins: mergedPins },
      changedFromRemote
    };
  }

  // ---------------------------------------------------------------------------
  // 2. IndexedDB Blob Store & Asset Manager
  // ---------------------------------------------------------------------------
  let idbPromise = null;

  function openAssetDb() {
    if (idbPromise) return idbPromise;
    if (typeof indexedDB === 'undefined') return Promise.resolve(null);
    idbPromise = new Promise((resolve) => {
      try {
        const req = indexedDB.open(IDB_NAME, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(IDB_STORE)) {
            db.createObjectStore(IDB_STORE, { keyPath: 'key' });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch (_) {
        resolve(null);
      }
    });
    return idbPromise;
  }

  async function idbGetBlob(key) {
    const db = await openAssetDb();
    if (!db) return null;
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(IDB_STORE, 'readonly');
        const req = tx.objectStore(IDB_STORE).get(key);
        req.onsuccess = () => resolve(req.result ? req.result.blob : null);
        req.onerror = () => resolve(null);
      } catch (_) {
        resolve(null);
      }
    });
  }

  async function idbPutBlob(key, blob, contentType) {
    const db = await openAssetDb();
    if (!db) return;
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).put({ key, blob, contentType: contentType || blob.type || '', updatedAt: Date.now() });
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch (_) {
        resolve();
      }
    });
  }

  async function idbDeleteBlob(key) {
    const db = await openAssetDb();
    if (!db) return;
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).delete(key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch (_) {
        resolve();
      }
    });
  }

  function decodeBlobDimensions(blob) {
    return new Promise((resolve, reject) => {
      const objUrl = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => {
        const dims = { width: img.naturalWidth || img.width, height: img.naturalHeight || img.height };
        URL.revokeObjectURL(objUrl);
        resolve(dims);
      };
      img.onerror = () => {
        URL.revokeObjectURL(objUrl);
        reject(new Error('Invalid image file'));
      };
      img.src = objUrl;
    });
  }

  function canvasToBlob(canvas, type, quality) {
    return new Promise((resolve) => {
      canvas.toBlob((blob) => resolve(blob), type, quality);
    });
  }

  async function prepareMapImageUpload(file, keepOriginal) {
    const allowed = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
    if (keepOriginal) {
      if (file.size > MAX_UPLOAD_BYTES) {
        const err = new Error('FILE_TOO_LARGE');
        err.code = 'FILE_TOO_LARGE';
        throw err;
      }
      if (!allowed.includes(file.type)) {
        throw new Error('UNSUPPORTED_TYPE');
      }
      const dims = await decodeBlobDimensions(file);
      return { blob: file, width: dims.width, height: dims.height, contentType: file.type };
    }

    const objUrl = URL.createObjectURL(file);
    try {
      const img = await new Promise((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('Invalid image file'));
        el.src = objUrl;
      });
      let w = img.naturalWidth || img.width;
      let h = img.naturalHeight || img.height;
      if (w > MAX_OPTIMIZE_DIM || h > MAX_OPTIMIZE_DIM) {
        if (w >= h) {
          h = Math.max(1, Math.round((h * MAX_OPTIMIZE_DIM) / w));
          w = MAX_OPTIMIZE_DIM;
        } else {
          w = Math.max(1, Math.round((w * MAX_OPTIMIZE_DIM) / h));
          h = MAX_OPTIMIZE_DIM;
        }
      }
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      const ctx = c.getContext('2d');
      ctx.drawImage(img, 0, 0, w, h);

      let blob = await canvasToBlob(c, 'image/webp', 0.88);
      let contentType = 'image/webp';
      if (!blob || blob.type !== 'image/webp') {
        blob = await canvasToBlob(c, 'image/jpeg', 0.88);
        contentType = 'image/jpeg';
      }
      if (!blob) throw new Error('Could not encode image');
      if (blob.size > MAX_UPLOAD_BYTES) {
        const err = new Error('FILE_TOO_LARGE');
        err.code = 'FILE_TOO_LARGE';
        throw err;
      }
      return { blob, width: w, height: h, contentType };
    } finally {
      URL.revokeObjectURL(objUrl);
    }
  }

  // ---------------------------------------------------------------------------
  // 3. Module Runtime State
  // ---------------------------------------------------------------------------
  let bridge = null;
  let canvas = null;
  let ctx = null;

  const ui = {
    initialized: false,
    active: false,
    mode: 'play', // 'play' | 'edit'
    movePins: false,
    showAllLinks: false,
    blueprintOpen: false,
    blueprintTab: 'unplaced', // 'unplaced' | 'placed'
    selectedTownId: null,
    selectedPinId: null,
    hoveredPinId: null,
    hoveredTownBadgeId: null,
    placingNodeId: null,
    placingAddAnother: false,
    armedNewPin: false,
    camera: { x: 0, y: 0, scale: 0.5 },
    cameraAnim: null,
    hasFittedOnce: false,
    renderRequested: true,
    isPanning: false,
    panOrigin: { x: 0, y: 0 },
    pointerMoved: false,
    draggingPinId: null,
    quickCardWasOpenOnDrag: false,
    lastJumpedTownId: null,
    dragPinOffsetWorld: { x: 0, y: 0 },
    dragPinScreen: { x: 0, y: 0 },
    draggingTownState: null, // { townId, mode: 'move'|'resize'|'rotate', ... }
    pinchStartDist: 0,
    pinchStartScale: 1,
    townBadgeHits: [],
    pinHits: [],
    modalContext: null, // { kind: 'world'|'town'|'replace-world'|'replace-town', townId? }
    modalTab: 'upload', // 'upload' | 'url'
    modalFile: null
  };

  // Caches
  const imageCache = new Map(); // cacheKey -> { status: 'loading'|'ready'|'error', img, objectUrl }
  const featherCache = new Map(); // `${townId}|${imgSrc}|${feather}` -> HTMLCanvasElement
  const portraitCache = new Map(); // url -> { status: 'loading'|'ready'|'error', img }

  function requestRender() {
    ui.renderRequested = true;
  }

  function getMapState() {
    const st = bridge.getState();
    if (!st.map) st.map = createEmptyMapState();
    return st.map;
  }

  function getWorldDims() {
    const world = getMapState().world;
    const ratio = (world.width > 0 && world.height > 0)
      ? (world.height / world.width)
      : (DEFAULT_WORLD_H / DEFAULT_WORLD_W);
    return { w: WORLD_BASE_W, h: clamp(WORLD_BASE_W * ratio, 400, 8000) };
  }

  function getTownWorldRect(town) {
    const wd = getWorldDims();
    const cx = town.x * wd.w;
    const cy = town.y * wd.h;
    const tw = town.width * wd.w;
    const th = town.height * wd.w;
    const rad = ((town.rotation || 0) * Math.PI) / 180;
    return { cx, cy, tw, th, rad };
  }

  function pinToWorld(pin) {
    const wd = getWorldDims();
    if (!pin || pin.layerId === 'world') {
      return { x: clamp01(pin ? pin.u : 0.5) * wd.w, y: clamp01(pin ? pin.v : 0.5) * wd.h };
    }
    const town = getMapState().towns.find(t => t.id === pin.layerId);
    if (!town) {
      return { x: clamp01(pin.u) * wd.w, y: clamp01(pin.v) * wd.h };
    }
    const r = getTownWorldRect(town);
    const lx = (pin.u - 0.5) * r.tw;
    const ly = (pin.v - 0.5) * r.th;
    const cos = Math.cos(r.rad);
    const sin = Math.sin(r.rad);
    return {
      x: r.cx + lx * cos - ly * sin,
      y: r.cy + lx * sin + ly * cos
    };
  }

  function worldToTownLocal(wx, wy, town) {
    const r = getTownWorldRect(town);
    const dx = wx - r.cx;
    const dy = wy - r.cy;
    const cos = Math.cos(-r.rad);
    const sin = Math.sin(-r.rad);
    const lx = dx * cos - dy * sin;
    const ly = dx * sin + dy * cos;
    return {
      u: lx / r.tw + 0.5,
      v: ly / r.th + 0.5,
      lx,
      ly
    };
  }

  function getTownReveal(town) {
    if (ui.mode === 'edit') return 1;
    const r = getTownWorldRect(town);
    const screenSpan = Math.max(r.tw, r.th) * ui.camera.scale;
    const revealStart = town.revealThreshold > 0 ? town.revealThreshold : 130;
    const revealFull = revealStart * 2.3;
    return smoothstep(revealStart, revealFull, screenSpan);
  }

  function getSortedTowns() {
    return [...getMapState().towns].sort((a, b) => (a.zIndex || 0) - (b.zIndex || 0));
  }

  function findTargetLayerForWorldPoint(wx, wy, preferRevealedOnly) {
    const townsDesc = getSortedTowns().reverse();
    for (const town of townsDesc) {
      if (preferRevealedOnly && getTownReveal(town) < 0.35) continue;
      const loc = worldToTownLocal(wx, wy, town);
      if (loc.u >= 0 && loc.u <= 1 && loc.v >= 0 && loc.v <= 1) {
        return { layerId: town.id, u: clamp01(loc.u), v: clamp01(loc.v) };
      }
    }
    const wd = getWorldDims();
    return {
      layerId: 'world',
      u: clamp01(wx / wd.w),
      v: clamp01(wy / wd.h)
    };
  }

  function getDynamicZoomBounds() {
    const rect = canvas ? canvas.getBoundingClientRect() : { width: 1000, height: 600 };
    const wd = getWorldDims();
    const fitScale = Math.min(Math.max(120, rect.width) / wd.w, Math.max(120, rect.height) / wd.h) * 0.92;
    const minScale = Math.min(0.18, fitScale * 0.65);

    let maxTownFit = 6;
    const towns = getMapState().towns;
    for (const t of towns) {
      const r = getTownWorldRect(t);
      const tFit = Math.min(Math.max(200, rect.width) / Math.max(1, r.tw), Math.max(200, rect.height) / Math.max(1, r.th));
      if (tFit > maxTownFit) maxTownFit = tFit;
    }
    return { minScale, maxScale: Math.max(24, maxTownFit * 4.5), fitScale };
  }

  function screenToWorld(clientX, clientY) {
    const rect = canvas.getBoundingClientRect();
    const sx = clientX - rect.left;
    const sy = clientY - rect.top;
    return {
      x: (sx - ui.camera.x) / ui.camera.scale,
      y: (sy - ui.camera.y) / ui.camera.scale,
      sx,
      sy
    };
  }

  function worldToScreen(wx, wy) {
    return {
      x: wx * ui.camera.scale + ui.camera.x,
      y: wy * ui.camera.scale + ui.camera.y
    };
  }

  function prefersReducedMotion() {
    try {
      return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    } catch (_) {
      return false;
    }
  }

  function animateCameraTo(targetX, targetY, targetScale, durationMs = 360) {
    if (prefersReducedMotion() || durationMs <= 0) {
      ui.camera.x = targetX;
      ui.camera.y = targetY;
      ui.camera.scale = targetScale;
      ui.cameraAnim = null;
      requestRender();
      positionQuickCard();
      return;
    }
    ui.cameraAnim = {
      startTime: performance.now(),
      durationMs,
      fromX: ui.camera.x,
      fromY: ui.camera.y,
      fromScale: ui.camera.scale,
      toX: targetX,
      toY: targetY,
      toScale: targetScale
    };
    requestRender();
  }

  function stepCameraAnim(now) {
    if (!ui.cameraAnim) return;
    const a = ui.cameraAnim;
    const p = clamp((now - a.startTime) / a.durationMs, 0, 1);
    const ease = 1 - Math.pow(1 - p, 3);
    ui.camera.x = a.fromX + (a.toX - a.fromX) * ease;
    ui.camera.y = a.fromY + (a.toY - a.fromY) * ease;
    ui.camera.scale = a.fromScale + (a.toScale - a.fromScale) * ease;
    if (p >= 1) ui.cameraAnim = null;
    positionQuickCard();
  }

  function fitWorld(instant = false) {
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    if (rect.width < 10 || rect.height < 10) return;
    ui.lastJumpedTownId = null;
    const wd = getWorldDims();
    const { minScale, maxScale } = getDynamicZoomBounds();
    const scale = clamp(Math.min(rect.width / wd.w, rect.height / wd.h) * 0.92, minScale, maxScale);
    const tx = (rect.width - wd.w * scale) * 0.5;
    const ty = (rect.height - wd.h * scale) * 0.5;
    ui.hasFittedOnce = true;
    animateCameraTo(tx, ty, scale, instant ? 0 : 320);
    renderTownSwitcher();
  }

  function flyToTown(townId) {
    const town = getMapState().towns.find(t => t.id === townId);
    if (!town || !canvas) return;
    ui.lastJumpedTownId = townId;
    const rect = canvas.getBoundingClientRect();
    const r = getTownWorldRect(town);
    const cos = Math.abs(Math.cos(r.rad));
    const sin = Math.abs(Math.sin(r.rad));
    const bw = r.tw * cos + r.th * sin;
    const bh = r.tw * sin + r.th * cos;
    const { minScale, maxScale } = getDynamicZoomBounds();
    const targetScale = clamp(Math.min(rect.width / bw, rect.height / bh) * 0.78, minScale, maxScale);
    const tx = rect.width * 0.5 - r.cx * targetScale;
    const ty = rect.height * 0.5 - r.cy * targetScale;
    animateCameraTo(tx, ty, targetScale, 420);
    renderTownSwitcher();
  }

  function flyToPin(pinId) {
    const pin = getMapState().pins.find(p => p.id === pinId);
    if (!pin || !canvas) return;
    const rect = canvas.getBoundingClientRect();
    const wpos = pinToWorld(pin);
    const { minScale, maxScale } = getDynamicZoomBounds();
    let targetScale = Math.max(ui.camera.scale, 1.0);
    if (pin.layerId !== 'world') {
      const town = getMapState().towns.find(t => t.id === pin.layerId);
      if (town) {
        const r = getTownWorldRect(town);
        const revealStart = town.revealThreshold > 0 ? town.revealThreshold : 130;
        const neededScale = (revealStart * 2.5) / Math.max(1, Math.max(r.tw, r.th));
        targetScale = Math.max(targetScale, neededScale);
      }
    }
    targetScale = clamp(targetScale, minScale, maxScale);
    const tx = rect.width * 0.5 - wpos.x * targetScale;
    const ty = rect.height * 0.5 - wpos.y * targetScale;
    ui.selectedPinId = pin.id;
    animateCameraTo(tx, ty, targetScale, 400);
    renderQuickCard();
  }

  function zoomBy(factor) {
    if (!canvas) return;
    ui.cameraAnim = null;
    const rect = canvas.getBoundingClientRect();
    const cx = rect.width * 0.5;
    const cy = rect.height * 0.5;
    const { minScale, maxScale } = getDynamicZoomBounds();
    const nextScale = clamp(ui.camera.scale * factor, minScale, maxScale);
    const ratio = nextScale / ui.camera.scale;
    ui.camera.x = cx - (cx - ui.camera.x) * ratio;
    ui.camera.y = cy - (cy - ui.camera.y) * ratio;
    ui.camera.scale = nextScale;
    requestRender();
    positionQuickCard();
  }

  // ---------------------------------------------------------------------------
  // 4. Image Loader, Portrait Cache & Feathering Cache
  // ---------------------------------------------------------------------------
  function getAssetCacheKey(assetType, assetId, url) {
    if (assetType === 'url') return `url:${url}`;
    if (assetType === 'r2') return `r2:${bridge.getRoomCode()}:${assetId}`;
    if (assetType === 'local') return `local:${assetId}`;
    return 'none';
  }

  function ensureImageLoaded(assetType, assetId, url) {
    if (assetType === 'none') return { status: 'none', img: null };
    const key = getAssetCacheKey(assetType, assetId, url);
    if (imageCache.has(key)) return imageCache.get(key);

    const entry = { status: 'loading', img: null, objectUrl: null };
    imageCache.set(key, entry);

    const finishWithBlob = (blob) => {
      const objUrl = URL.createObjectURL(blob);
      entry.objectUrl = objUrl;
      const img = new Image();
      img.onload = () => {
        entry.status = 'ready';
        entry.img = img;
        requestRender();
      };
      img.onerror = () => {
        entry.status = 'error';
        requestRender();
      };
      img.src = objUrl;
    };

    if (assetType === 'url') {
      if (!isSafeHttpUrl(url)) {
        entry.status = 'error';
        return entry;
      }
      const img = new Image();
      img.referrerPolicy = 'no-referrer';
      img.onload = () => {
        entry.status = 'ready';
        entry.img = img;
        requestRender();
      };
      img.onerror = () => {
        entry.status = 'error';
        requestRender();
      };
      img.src = url;
    } else if (assetType === 'local') {
      idbGetBlob(`local:${assetId}`).then(blob => {
        if (blob) finishWithBlob(blob);
        else { entry.status = 'error'; requestRender(); }
      }).catch(() => { entry.status = 'error'; requestRender(); });
    } else if (assetType === 'r2') {
      const roomCode = bridge.getRoomCode();
      const idbKey = `r2:${roomCode}:${assetId}`;
      idbGetBlob(idbKey).then(cachedBlob => {
        if (cachedBlob) {
          finishWithBlob(cachedBlob);
          return;
        }
        if (!roomCode) {
          entry.status = 'error';
          requestRender();
          return;
        }
        fetch(`/api/rooms/${encodeURIComponent(roomCode)}/map-assets/${encodeURIComponent(assetId)}`, {
          headers: bridge.buildApiHeaders(false)
        }).then(async (res) => {
          if (!res.ok) throw new Error('HTTP ' + res.status);
          const blob = await res.blob();
          await idbPutBlob(idbKey, blob, res.headers.get('Content-Type') || blob.type);
          finishWithBlob(blob);
        }).catch(() => {
          entry.status = 'error';
          requestRender();
        });
      });
    }

    return entry;
  }

  function ensurePortraitLoaded(url) {
    if (!url) return null;
    if (portraitCache.has(url)) return portraitCache.get(url);
    const entry = { status: 'loading', img: null };
    portraitCache.set(url, entry);
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      entry.status = 'ready';
      entry.img = img;
      requestRender();
    };
    img.onerror = () => {
      // Retry without crossOrigin for opaque display if CORS not set on remote host
      const fallback = new Image();
      fallback.referrerPolicy = 'no-referrer';
      fallback.onload = () => {
        entry.status = 'ready';
        entry.img = fallback;
        requestRender();
      };
      fallback.onerror = () => {
        entry.status = 'error';
      };
      fallback.src = url;
    };
    img.src = url;
    return entry;
  }

  function getFeatheredTownCanvas(town, img) {
    const feather = clamp(town.edgeFeather || 0, 0, 0.35);
    if (feather <= 0.005) return img;
    const key = `${town.id}|${img.src}|${feather.toFixed(3)}`;
    if (featherCache.has(key)) return featherCache.get(key);

    const srcW = img.naturalWidth || img.width || 1;
    const srcH = img.naturalHeight || img.height || 1;
    const scale = Math.min(1, MAX_FEATHER_BAKE_DIM / Math.max(srcW, srcH));
    const cw = Math.max(2, Math.round(srcW * scale));
    const ch = Math.max(2, Math.round(srcH * scale));
    const edge = Math.max(2, feather * Math.min(cw, ch));

    const off = document.createElement('canvas');
    off.width = cw;
    off.height = ch;
    const octx = off.getContext('2d');
    octx.drawImage(img, 0, 0, cw, ch);
    octx.globalCompositeOperation = 'destination-in';

    // Left edge
    let g = octx.createLinearGradient(0, 0, edge, 0);
    g.addColorStop(0, 'rgba(0,0,0,0)');
    g.addColorStop(1, 'rgba(0,0,0,1)');
    octx.fillStyle = g;
    octx.fillRect(0, 0, cw, ch);

    // Right edge
    g = octx.createLinearGradient(cw - edge, 0, cw, 0);
    g.addColorStop(0, 'rgba(0,0,0,1)');
    g.addColorStop(1, 'rgba(0,0,0,0)');
    octx.fillStyle = g;
    octx.fillRect(0, 0, cw, ch);

    // Top edge
    g = octx.createLinearGradient(0, 0, 0, edge);
    g.addColorStop(0, 'rgba(0,0,0,0)');
    g.addColorStop(1, 'rgba(0,0,0,1)');
    octx.fillStyle = g;
    octx.fillRect(0, 0, cw, ch);

    // Bottom edge
    g = octx.createLinearGradient(0, ch - edge, 0, ch);
    g.addColorStop(0, 'rgba(0,0,0,1)');
    g.addColorStop(1, 'rgba(0,0,0,0)');
    octx.fillStyle = g;
    octx.fillRect(0, 0, cw, ch);

    octx.globalCompositeOperation = 'source-over';

    // Prune stale entries for this town
    for (const k of featherCache.keys()) {
      if (k.startsWith(`${town.id}|`)) featherCache.delete(k);
    }
    featherCache.set(key, off);
    return off;
  }

  async function cleanupUnreferencedAsset(assetType, assetId) {
    if (!assetId || (assetType !== 'r2' && assetType !== 'local')) return;
    const ms = getMapState();
    const stillUsed =
      (ms.world.assetType === assetType && ms.world.assetId === assetId) ||
      ms.towns.some(t => t.assetType === assetType && t.assetId === assetId);
    if (stillUsed) return;

    if (assetType === 'local') {
      await idbDeleteBlob(`local:${assetId}`);
      imageCache.delete(`local:${assetId}`);
      return;
    }

    const roomCode = bridge.getRoomCode();
    await idbDeleteBlob(`r2:${roomCode}:${assetId}`);
    imageCache.delete(`r2:${roomCode}:${assetId}`);
    if (roomCode) {
      fetch(`/api/rooms/${encodeURIComponent(roomCode)}/map-assets/${encodeURIComponent(assetId)}`, {
        method: 'DELETE',
        headers: bridge.buildApiHeaders(false)
      }).catch(() => {});
    }
  }

  async function uploadMapImage(file, keepOriginal) {
    const prepared = await prepareMapImageUpload(file, keepOriginal);
    const roomCode = bridge.getRoomCode();

    if (roomCode) {
      const res = await fetch(`/api/rooms/${encodeURIComponent(roomCode)}/map-assets`, {
        method: 'POST',
        headers: {
          ...bridge.buildApiHeaders(false),
          'Content-Type': prepared.contentType
        },
        body: prepared.blob
      });

      if (res.status === 501) {
        let data = {};
        try { data = await res.json(); } catch (_) {}
        if (data.r2NotConfigured) {
          const localId = makeId('loc');
          await idbPutBlob(`local:${localId}`, prepared.blob, prepared.contentType);
          imageCache.delete(`local:${localId}`);
          bridge.showToast(bridge.t('map.r2FallbackToast'));
          return { assetType: 'local', assetId: localId, url: '', width: prepared.width, height: prepared.height };
        }
      }

      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        if (res.status === 507 || errData.storageLimitReached) {
          throw new Error(bridge.t('map.storageCapError'));
        }
        throw new Error(errData.error || ('HTTP ' + res.status));
      }

      const uploaded = await res.json();
      await idbPutBlob(`r2:${roomCode}:${uploaded.assetId}`, prepared.blob, prepared.contentType);
      imageCache.delete(`r2:${roomCode}:${uploaded.assetId}`);
      return {
        assetType: 'r2',
        assetId: uploaded.assetId,
        url: uploaded.url || '',
        width: prepared.width,
        height: prepared.height
      };
    }

    // Local mode -> IndexedDB
    const localId = makeId('loc');
    await idbPutBlob(`local:${localId}`, prepared.blob, prepared.contentType);
    imageCache.delete(`local:${localId}`);
    return { assetType: 'local', assetId: localId, url: '', width: prepared.width, height: prepared.height };
  }

  // ---------------------------------------------------------------------------
  // 5. Link-Aware Helpers & Pin Manipulation
  // ---------------------------------------------------------------------------
  function getNodeById(nodeId) {
    return bridge.getState().nodes.find(n => n.id === nodeId) || null;
  }

  function getPinsForNode(nodeId) {
    return getMapState().pins.filter(p => p.nodeId === nodeId);
  }

  function getLinkedNodeIds(placeNodeId) {
    if (!placeNodeId) return [];
    const st = bridge.getState();
    const ids = new Set();
    st.edges.forEach(e => {
      if (e.source === placeNodeId) ids.add(e.target);
      if (e.target === placeNodeId) ids.add(e.source);
    });
    return [...ids];
  }

  function getTownSummaryEntries(town) {
    const ms = getMapState();
    const seen = new Set();
    const entries = [];
    // Pinned directly inside this town
    ms.pins.forEach(p => {
      if (p.layerId === town.id && !seen.has(p.nodeId)) {
        const node = getNodeById(p.nodeId);
        if (node) {
          seen.add(node.id);
          entries.push(node);
        }
      }
    });
    // Unpinned entries linked to town's Place node
    if (town.linkedPlaceNodeId) {
      const pinnedIds = new Set(ms.pins.map(p => p.nodeId));
      getLinkedNodeIds(town.linkedPlaceNodeId).forEach(nid => {
        if (!pinnedIds.has(nid) && !seen.has(nid)) {
          const node = getNodeById(nid);
          if (node) {
            seen.add(node.id);
            entries.push(node);
          }
        }
      });
    }
    return entries;
  }

  function addPin(nodeId, target) {
    const node = getNodeById(nodeId);
    if (!node) return null;
    const ms = getMapState();
    const pin = {
      id: makeId('p'),
      nodeId,
      layerId: target.layerId || 'world',
      u: clamp01(target.u),
      v: clamp01(target.v),
      showAtWorldZoom: Boolean(node.category === 'person' && node.role === 'player'),
      updatedAt: Date.now()
    };
    ms.pins.push(pin);
    ui.selectedPinId = pin.id;
    bridge.saveToStorage({ sync: true, delayMs: DEBOUNCE_STRUCTURAL_MS });
    refreshAllUi();
    requestRender();
    return pin;
  }

  function pinLinkedEntriesNearby(anchorPlaceNodeId, townId = '') {
    const ms = getMapState();
    const pinnedIds = new Set(ms.pins.map(p => p.nodeId));
    const linked = getLinkedNodeIds(anchorPlaceNodeId)
      .filter(nid => !pinnedIds.has(nid))
      .map(getNodeById)
      .filter(Boolean);
    if (linked.length === 0) return 0;

    const town = townId ? ms.towns.find(t => t.id === townId) : ms.towns.find(t => t.linkedPlaceNodeId === anchorPlaceNodeId);
    const placePin = ms.pins.find(p => p.nodeId === anchorPlaceNodeId);
    const now = Date.now();

    linked.forEach((node, idx) => {
      const angle = (idx / Math.max(1, linked.length)) * Math.PI * 2 - Math.PI * 0.5;
      let target;
      if (town) {
        const radius = linked.length === 1 ? 0.14 : Math.min(0.32, 0.18 + Math.floor(idx / 6) * 0.09);
        target = {
          layerId: town.id,
          u: clamp01(0.5 + Math.cos(angle) * radius),
          v: clamp01(0.5 + Math.sin(angle) * radius)
        };
      } else if (placePin && placePin.layerId !== 'world') {
        const radius = 0.14 + Math.floor(idx / 6) * 0.08;
        target = {
          layerId: placePin.layerId,
          u: clamp01(placePin.u + Math.cos(angle) * radius),
          v: clamp01(placePin.v + Math.sin(angle) * radius)
        };
      } else {
        const baseU = placePin ? placePin.u : 0.5;
        const baseV = placePin ? placePin.v : 0.5;
        const radius = 0.045 + Math.floor(idx / 6) * 0.035;
        target = {
          layerId: 'world',
          u: clamp01(baseU + Math.cos(angle) * radius),
          v: clamp01(baseV + Math.sin(angle) * radius)
        };
      }
      ms.pins.push({
        id: makeId('p'),
        nodeId: node.id,
        layerId: target.layerId,
        u: target.u,
        v: target.v,
        showAtWorldZoom: Boolean(node.category === 'person' && node.role === 'player'),
        updatedAt: now
      });
    });

    bridge.saveToStorage({ sync: true, delayMs: DEBOUNCE_STRUCTURAL_MS });
    bridge.showToast(bridge.t('map.pinnedNearbyToast', { count: linked.length }));
    refreshAllUi();
    requestRender();
    return linked.length;
  }

  function pinSingleLinkedNearby(anchorPlaceNodeId, targetNodeId, townId = '') {
    const ms = getMapState();
    const town = townId ? ms.towns.find(t => t.id === townId) : ms.towns.find(t => t.linkedPlaceNodeId === anchorPlaceNodeId);
    const placePin = ms.pins.find(p => p.nodeId === anchorPlaceNodeId);
    const jitterAngle = Math.random() * Math.PI * 2;
    let target;
    if (town) {
      target = {
        layerId: town.id,
        u: clamp01(0.5 + Math.cos(jitterAngle) * 0.16),
        v: clamp01(0.5 + Math.sin(jitterAngle) * 0.16)
      };
    } else if (placePin && placePin.layerId !== 'world') {
      target = {
        layerId: placePin.layerId,
        u: clamp01(placePin.u + Math.cos(jitterAngle) * 0.12),
        v: clamp01(placePin.v + Math.sin(jitterAngle) * 0.12)
      };
    } else {
      target = {
        layerId: 'world',
        u: clamp01((placePin ? placePin.u : 0.5) + Math.cos(jitterAngle) * 0.045),
        v: clamp01((placePin ? placePin.v : 0.5) + Math.sin(jitterAngle) * 0.045)
      };
    }
    const created = addPin(targetNodeId, target);
    const n = getNodeById(targetNodeId);
    if (created && n) {
      bridge.showToast(bridge.t('map.pinnedToast', { name: n.name }));
    }
    return created;
  }

  function unpin(pinId) {
    const ms = getMapState();
    const target = ms.pins.find(p => p.id === pinId);
    if (!target) return;
    const node = getNodeById(target.nodeId);
    bridge.recordDeleted(pinId);
    ms.pins = ms.pins.filter(p => p.id !== pinId);
    if (ui.selectedPinId === pinId) ui.selectedPinId = null;
    bridge.saveToStorage({ sync: true, delayMs: DEBOUNCE_STRUCTURAL_MS });
    bridge.showToast(bridge.t('map.unpinnedToast', { name: node ? node.name : '' }));
    refreshAllUi();
    requestRender();
  }

  function deleteTownPreservingPins(townId) {
    const ms = getMapState();
    const town = ms.towns.find(t => t.id === townId);
    if (!town) return;
    const wd = getWorldDims();
    const now = Date.now();
    ms.pins.forEach(p => {
      if (p.layerId === town.id) {
        const wpos = pinToWorld(p);
        p.layerId = 'world';
        p.u = clamp01(wpos.x / wd.w);
        p.v = clamp01(wpos.y / wd.h);
        p.updatedAt = now;
      }
    });
    const oldAssetType = town.assetType;
    const oldAssetId = town.assetId;
    bridge.recordDeleted(town.id);
    ms.towns = ms.towns.filter(t => t.id !== town.id);
    if (ui.selectedTownId === town.id) ui.selectedTownId = null;
    cleanupUnreferencedAsset(oldAssetType, oldAssetId);
    bridge.saveToStorage({ sync: true, delayMs: DEBOUNCE_STRUCTURAL_MS });
    bridge.showToast(bridge.t('map.townDeletedToast'));
    refreshAllUi();
    requestRender();
  }

  // ---------------------------------------------------------------------------
  // 6. Canvas Rendering Engine (Semantic Zoom + Feathering + Arcs + Portraits)
  // ---------------------------------------------------------------------------
  function drawRoundedRect(c, x, y, w, h, r) {
    const rad = Math.min(r, w * 0.5, h * 0.5);
    c.beginPath();
    c.moveTo(x + rad, y);
    c.arcTo(x + w, y, x + w, y + h, rad);
    c.arcTo(x + w, y + h, x, y + h, rad);
    c.arcTo(x, y + h, x, y, rad);
    c.arcTo(x, y, x + w, y, rad);
    c.closePath();
  }

  function drawPinShape(c, sx, sy, radius, fillColor, isSelected, isHovered, isPlayer) {
    c.save();
    if (isSelected || isHovered) {
      c.shadowColor = isSelected ? '#ffffff' : fillColor;
      c.shadowBlur = isSelected ? 18 : 12;
    } else {
      c.shadowColor = 'rgba(0,0,0,0.45)';
      c.shadowBlur = 8;
      c.shadowOffsetY = 2;
    }

    // Teardrop pointer below circle
    c.beginPath();
    c.arc(sx, sy, radius, Math.PI * 0.72, Math.PI * 0.28, false);
    c.lineTo(sx, sy + radius + 9);
    c.closePath();
    c.fillStyle = fillColor;
    c.fill();
    c.lineWidth = isSelected ? 3 : (isPlayer ? 2.5 : 1.75);
    c.strokeStyle = isSelected ? '#ffffff' : (isPlayer ? '#ffd166' : '#0b0d2b');
    c.stroke();

    // Inner dark disc backing
    c.shadowBlur = 0;
    c.shadowOffsetY = 0;
    c.beginPath();
    c.arc(sx, sy, radius - 3, 0, Math.PI * 2);
    c.fillStyle = '#141742';
    c.fill();
    c.restore();
  }

  function rectsOverlap(a, b) {
    return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
  }

  function getTownHandlesWorld(town) {
    const r = getTownWorldRect(town);
    const cos = Math.cos(r.rad);
    const sin = Math.sin(r.rad);
    const toW = (lx, ly) => ({ x: r.cx + lx * cos - ly * sin, y: r.cy + lx * sin + ly * cos });
    const hw = r.tw * 0.5;
    const hh = r.th * 0.5;
    const rotDist = 34 / Math.max(0.05, ui.camera.scale);
    return {
      tl: toW(-hw, -hh),
      tr: toW(hw, -hh),
      br: toW(hw, hh),
      bl: toW(-hw, hh),
      rot: toW(0, -hh - rotDist),
      topMid: toW(0, -hh)
    };
  }

  function renderFrame(now) {
    if (!ui.active || !canvas || !ctx) return;
    if (ui.cameraAnim) {
      stepCameraAnim(now);
      ui.renderRequested = true;
    }
    if (!ui.renderRequested && !ui.cameraAnim && !ui.draggingPinId && !ui.draggingTownState && !ui.isPanning) {
      return;
    }
    ui.renderRequested = false;

    const dpr = window.devicePixelRatio || 1;
    const rect = canvas.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return;
    const targetW = Math.round(rect.width * dpr);
    const targetH = Math.round(rect.height * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, rect.width, rect.height);

    const ms = getMapState();
    const wd = getWorldDims();
    const cam = ui.camera;
    const hasWorldAsset = ms.world.assetType !== 'none';
    const sortedTowns = getSortedTowns();
    const townRevealMap = new Map();
    sortedTowns.forEach(t => townRevealMap.set(t.id, getTownReveal(t)));

    // 1. World Map Base
    ctx.save();
    ctx.translate(cam.x, cam.y);
    ctx.scale(cam.scale, cam.scale);

    // Subtle cartographic parchment/astral frame
    ctx.fillStyle = '#11153a';
    ctx.strokeStyle = 'rgba(129, 140, 248, 0.35)';
    ctx.lineWidth = Math.max(1.5, 2 / cam.scale);
    ctx.fillRect(0, 0, wd.w, wd.h);
    ctx.strokeRect(0, 0, wd.w, wd.h);

    if (hasWorldAsset) {
      const worldRes = ensureImageLoaded(ms.world.assetType, ms.world.assetId, ms.world.url);
      if (worldRes.status === 'ready' && worldRes.img) {
        ctx.drawImage(worldRes.img, 0, 0, wd.w, wd.h);
      } else if (worldRes.status === 'error') {
        ctx.fillStyle = 'rgba(255, 59, 127, 0.14)';
        ctx.fillRect(0, 0, wd.w, wd.h);
        ctx.fillStyle = 'rgba(255,255,255,0.75)';
        ctx.font = `600 ${Math.round(15 / Math.max(0.25, cam.scale))}px Inter, sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('⚠ ' + bridge.t('toast.imgLoadError'), wd.w * 0.5, wd.h * 0.5);
      }
    } else {
      // Subtle grid lines inside empty world frame
      ctx.strokeStyle = 'rgba(129, 140, 248, 0.08)';
      ctx.lineWidth = 1 / cam.scale;
      for (let gx = 200; gx < wd.w; gx += 200) {
        ctx.beginPath(); ctx.moveTo(gx, 0); ctx.lineTo(gx, wd.h); ctx.stroke();
      }
      for (let gy = 200; gy < wd.h; gy += 200) {
        ctx.beginPath(); ctx.moveTo(0, gy); ctx.lineTo(wd.w, gy); ctx.stroke();
      }
    }

    // 2. Town Map Overlays
    for (const town of sortedTowns) {
      const reveal = townRevealMap.get(town.id) || 0;
      const drawAlpha = ui.mode === 'edit' ? town.editOpacity : reveal;
      if (drawAlpha <= 0.01) continue;

      const r = getTownWorldRect(town);
      const rad = r.rad;
      const cos = Math.abs(Math.cos(rad));
      const sin = Math.abs(Math.sin(rad));
      const halfBW = (r.tw * cos + r.th * sin) * 0.5;
      const halfBH = (r.tw * sin + r.th * cos) * 0.5;
      const tlS = worldToScreen(r.cx - halfBW, r.cy - halfBH);
      const brS = worldToScreen(r.cx + halfBW, r.cy + halfBH);
      if (brS.x < -40 || brS.y < -40 || tlS.x > rect.width + 40 || tlS.y > rect.height + 40) continue;

      const townRes = ensureImageLoaded(town.assetType, town.assetId, town.url);
      ctx.save();
      ctx.translate(r.cx, r.cy);
      ctx.rotate(rad);
      ctx.globalAlpha = drawAlpha;

      if (townRes.status === 'ready' && townRes.img) {
        const drawable = ui.mode === 'edit' ? townRes.img : getFeatheredTownCanvas(town, townRes.img);
        ctx.drawImage(drawable, -r.tw * 0.5, -r.th * 0.5, r.tw, r.th);
      } else {
        ctx.fillStyle = townRes.status === 'error' ? 'rgba(255, 59, 127, 0.25)' : 'rgba(45, 51, 130, 0.45)';
        ctx.fillRect(-r.tw * 0.5, -r.th * 0.5, r.tw, r.th);
      }

      if (ui.mode === 'edit') {
        const isSel = ui.selectedTownId === town.id;
        ctx.globalAlpha = 1;
        ctx.setLineDash([8 / cam.scale, 6 / cam.scale]);
        ctx.lineWidth = (isSel ? 2.5 : 1.5) / cam.scale;
        ctx.strokeStyle = isSel ? '#ffb703' : 'rgba(255, 255, 255, 0.65)';
        ctx.strokeRect(-r.tw * 0.5, -r.th * 0.5, r.tw, r.th);
        ctx.setLineDash([]);
      }
      ctx.restore();
    }
    ctx.restore();

    // 3. Screen-space Edit Handles for Selected Town
    if (ui.mode === 'edit' && ui.selectedTownId) {
      const selTown = ms.towns.find(t => t.id === ui.selectedTownId);
      if (selTown) {
        const h = getTownHandlesWorld(selTown);
        const sTL = worldToScreen(h.tl.x, h.tl.y);
        const sTR = worldToScreen(h.tr.x, h.tr.y);
        const sBR = worldToScreen(h.br.x, h.br.y);
        const sBL = worldToScreen(h.bl.x, h.bl.y);
        const sTop = worldToScreen(h.topMid.x, h.topMid.y);
        const sRot = worldToScreen(h.rot.x, h.rot.y);

        ctx.save();
        ctx.strokeStyle = '#ffb703';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(sTop.x, sTop.y);
        ctx.lineTo(sRot.x, sRot.y);
        ctx.stroke();

        // Corner handles
        [sTL, sTR, sBR, sBL].forEach(pt => {
          ctx.fillStyle = '#0b0d2b';
          ctx.strokeStyle = '#ffb703';
          ctx.lineWidth = 2.2;
          ctx.beginPath();
          ctx.rect(pt.x - 6, pt.y - 6, 12, 12);
          ctx.fill();
          ctx.stroke();
        });

        // Rotation knob
        ctx.fillStyle = '#ffb703';
        ctx.strokeStyle = '#0b0d2b';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(sRot.x, sRot.y, 7, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();

        // Town name tag in edit mode
        ctx.font = '700 11px Inter, sans-serif';
        const label = selTown.name;
        const lw = ctx.measureText(label).width + 16;
        const midX = (sTL.x + sTR.x) * 0.5;
        const midY = (sTL.y + sTR.y) * 0.5 + 16;
        drawRoundedRect(ctx, midX - lw * 0.5, midY - 10, lw, 20, 6);
        ctx.fillStyle = 'rgba(11, 13, 43, 0.9)';
        ctx.fill();
        ctx.strokeStyle = '#ffb703';
        ctx.lineWidth = 1;
        ctx.stroke();
        ctx.fillStyle = '#ffffff';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(label, midX, midY);
        ctx.restore();
      }
    }

    // Precompute screen positions & visibility for all pins
    const searchQ = (bridge.getState().searchQuery || '').trim().toLowerCase();
    const visiblePinInfos = [];
    const pinById = new Map();
    const nodePinsScreen = new Map(); // nodeId -> [{ pin, sx, sy, alpha }]

    for (const pin of ms.pins) {
      const node = getNodeById(pin.nodeId);
      if (!node) continue;
      const wpos = pinToWorld(pin);
      const spos = worldToScreen(wpos.x, wpos.y);
      if (ui.draggingPinId === pin.id) {
        spos.x = ui.dragPinScreen.x;
        spos.y = ui.dragPinScreen.y;
      }
      const isPlayer = node.category === 'person' && node.role === 'player';
      let alpha = 1;
      if (pin.layerId !== 'world' && ui.mode !== 'edit' && !isPlayer && !pin.showAtWorldZoom) {
        const trev = townRevealMap.get(pin.layerId) || 0;
        alpha = smoothstep(0.25, 0.85, trev);
      }
      const matchesFilter = bridge.nodeMatchesFilters(node);
      const info = { pin, node, sx: spos.x, sy: spos.y, alpha, isPlayer, matchesFilter };
      pinById.set(pin.id, info);
      if (alpha > 0.03) {
        visiblePinInfos.push(info);
        if (!nodePinsScreen.has(node.id)) nodePinsScreen.set(node.id, []);
        nodePinsScreen.get(node.id).push(info);
      }
    }

    // 4. Web Relationship Arcs (selected pin OR Show All Links)
    const selectedPinInfo = ui.selectedPinId ? pinById.get(ui.selectedPinId) : null;
    if (selectedPinInfo || ui.showAllLinks) {
      const edges = bridge.getState().edges;
      ctx.save();
      for (const edge of edges) {
        const involvesSelected = selectedPinInfo && (edge.source === selectedPinInfo.node.id || edge.target === selectedPinInfo.node.id);
        if (!ui.showAllLinks && !involvesSelected) continue;

        const srcInfos = nodePinsScreen.get(edge.source) || [];
        const tgtInfos = nodePinsScreen.get(edge.target) || [];
        if (srcInfos.length === 0 || tgtInfos.length === 0) continue;

        const tone = bridge.getToneStyle(edge.tone);
        const aInfo = involvesSelected && selectedPinInfo.node.id === edge.source ? selectedPinInfo : srcInfos[0];
        const bInfo = involvesSelected && selectedPinInfo.node.id === edge.target ? selectedPinInfo : tgtInfos[0];

        const dx = bInfo.sx - aInfo.sx;
        const dy = bInfo.sy - aInfo.sy;
        const dist = Math.hypot(dx, dy);
        if (dist < 10) continue;

        const nx = -dy / dist;
        const ny = dx / dist;
        const curve = Math.min(85, Math.max(18, dist * 0.16));
        const mx = (aInfo.sx + bInfo.sx) * 0.5 + nx * curve;
        const my = (aInfo.sy + bInfo.sy) * 0.5 + ny * curve;

        ctx.beginPath();
        ctx.moveTo(aInfo.sx, aInfo.sy);
        ctx.quadraticCurveTo(mx, my, bInfo.sx, bInfo.sy);
        ctx.strokeStyle = tone.stroke;
        ctx.lineWidth = involvesSelected ? 2.6 : 1.5;
        ctx.globalAlpha = involvesSelected ? 0.92 : 0.42;
        if (tone.dashed) ctx.setLineDash([6, 5]);
        else ctx.setLineDash([]);
        ctx.stroke();

        // Crisp midpoint label for selected pin connections
        if (involvesSelected && edge.label) {
          ctx.setLineDash([]);
          const lx = 0.25 * aInfo.sx + 0.5 * mx + 0.25 * bInfo.sx;
          const ly = 0.25 * aInfo.sy + 0.5 * my + 0.25 * bInfo.sy;
          ctx.font = '600 10px Inter, sans-serif';
          const tw = ctx.measureText(edge.label).width + 12;
          ctx.globalAlpha = 0.96;
          drawRoundedRect(ctx, lx - tw * 0.5, ly - 9, tw, 18, 9);
          ctx.fillStyle = '#0b0d2b';
          ctx.fill();
          ctx.strokeStyle = tone.stroke;
          ctx.lineWidth = 1.2;
          ctx.stroke();
          ctx.fillStyle = '#ffffff';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(edge.label, lx, ly);
        }
      }
      ctx.restore();
    }

    // 5. Town Summary Badges (Play Mode only when zoomed out)
    ui.townBadgeHits = [];
    if (ui.mode === 'play') {
      for (const town of sortedTowns) {
        const reveal = townRevealMap.get(town.id) || 0;
        const badgeAlpha = 1 - smoothstep(0.15, 0.75, reveal);
        if (badgeAlpha <= 0.02) continue;

        const r = getTownWorldRect(town);
        const spos = worldToScreen(r.cx, r.cy);
        if (spos.x < -120 || spos.y < -80 || spos.x > rect.width + 120 || spos.y > rect.height + 80) continue;

        const entries = getTownSummaryEntries(town).filter(n => bridge.nodeMatchesFilters(n));
        const counts = { person: 0, place: 0, mission: 0, faction: 0, item: 0 };
        entries.forEach(n => { if (counts[n.category] !== undefined) counts[n.category]++; });
        const catItems = Object.keys(counts)
          .filter(k => counts[k] > 0)
          .map(k => ({ cat: k, count: counts[k], color: bridge.getCategoryColor(k) }));

        ctx.save();
        ctx.globalAlpha = badgeAlpha;
        const isHov = ui.hoveredTownBadgeId === town.id;
        ctx.font = '700 12px Inter, sans-serif';
        const nameW = ctx.measureText(town.name).width;
        let dotsW = 0;
        catItems.forEach(it => { dotsW += 26; });
        const pillW = Math.max(96, Math.max(nameW, dotsW) + 28);
        const pillH = catItems.length > 0 ? 44 : 28;
        const px = spos.x - pillW * 0.5;
        const py = spos.y - pillH * 0.5;

        ctx.shadowColor = 'rgba(0,0,0,0.45)';
        ctx.shadowBlur = isHov ? 16 : 10;
        drawRoundedRect(ctx, px, py, pillW, pillH, 12);
        ctx.fillStyle = isHov ? '#23286b' : 'rgba(20, 23, 66, 0.94)';
        ctx.fill();
        ctx.shadowBlur = 0;
        ctx.lineWidth = isHov ? 2 : 1.3;
        ctx.strokeStyle = isHov ? '#ffffff' : 'rgba(129, 140, 248, 0.65)';
        ctx.stroke();

        ctx.fillStyle = '#ffffff';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(town.name, spos.x, py + (catItems.length > 0 ? 15 : 14));

        if (catItems.length > 0) {
          let curX = spos.x - (catItems.length * 26) * 0.5 + 13;
          const rowY = py + 31;
          ctx.font = '700 10px Inter, sans-serif';
          catItems.forEach(it => {
            ctx.beginPath();
            ctx.arc(curX - 6, rowY, 4, 0, Math.PI * 2);
            ctx.fillStyle = it.color;
            ctx.fill();
            ctx.fillStyle = '#e5e7eb';
            ctx.textAlign = 'left';
            ctx.fillText(String(it.count), curX, rowY + 0.5);
            curX += 26;
          });
        }
        ctx.restore();

        ui.townBadgeHits.push({ townId: town.id, x: px, y: py, w: pillW, h: pillH, alpha: badgeAlpha });
      }
    }

    // 6. Pins (sorted so selected/hovered/players render on top)
    visiblePinInfos.sort((a, b) => {
      const score = (i) =>
        (i.pin.id === ui.selectedPinId ? 100 : 0) +
        (i.pin.id === ui.hoveredPinId ? 80 : 0) +
        (i.matchesFilter ? 40 : 0) +
        (i.isPlayer ? 20 : 0);
      return score(a) - score(b);
    });

    ui.pinHits = [];
    for (const info of visiblePinInfos) {
      const { pin, node, sx, sy, alpha, isPlayer, matchesFilter } = info;
      if (sx < -50 || sy < -50 || sx > rect.width + 50 || sy > rect.height + 50) continue;

      const isSelected = pin.id === ui.selectedPinId;
      const isHovered = pin.id === ui.hoveredPinId;
      const color = bridge.getCategoryColor(node.category);
      const radius = isSelected ? 21 : (isPlayer ? 19 : 16);
      const effectiveAlpha = alpha * (matchesFilter ? 1 : 0.22);

      ctx.save();
      ctx.globalAlpha = effectiveAlpha;

      // Search highlight pulse halo
      if (searchQ && matchesFilter) {
        ctx.beginPath();
        ctx.arc(sx, sy, radius + 7, 0, Math.PI * 2);
        ctx.strokeStyle = '#ffb703';
        ctx.lineWidth = 2.5;
        ctx.stroke();
      }

      drawPinShape(ctx, sx, sy, radius, color, isSelected, isHovered, isPlayer);

      // Show portrait thumbnail when zoomed in (or for Player pins)
      const trev = pin.layerId !== 'world' ? (townRevealMap.get(pin.layerId) || 0) : 0;
      const showPortrait = Boolean(node.bgImage) && alpha > 0.6 && (cam.scale >= 0.85 || trev > 0.5 || isPlayer || isSelected);
      let drewPortrait = false;
      if (showPortrait) {
        const pEntry = ensurePortraitLoaded(node.bgImage);
        if (pEntry && pEntry.status === 'ready' && pEntry.img) {
          ctx.save();
          ctx.beginPath();
          ctx.arc(sx, sy, radius - 3, 0, Math.PI * 2);
          ctx.clip();
          const iw = pEntry.img.naturalWidth || pEntry.img.width || 1;
          const ih = pEntry.img.naturalHeight || pEntry.img.height || 1;
          const sz = (radius - 3) * 2;
          const imgScale = Math.max(sz / iw, sz / ih);
          const dw = iw * imgScale;
          const dh = ih * imgScale;
          try {
            ctx.drawImage(pEntry.img, sx - dw * 0.5, sy - dh * 0.5, dw, dh);
            drewPortrait = true;
          } catch (_) {
            drewPortrait = false;
          }
          ctx.restore();
        }
      }

      if (!drewPortrait) {
        ctx.save();
        ctx.translate(sx, sy);
        const iconScale = (radius / 26) * 1.15;
        ctx.scale(iconScale, iconScale);
        bridge.drawCategoryIcon(ctx, node.category, 0, 0);
        ctx.restore();
      }

      ctx.restore();
      ui.pinHits.push({ pinId: pin.id, sx, sy, radius: radius + 6 });
    }

    // 7. Greedy Screen-Space Label Decluttering
    const labelCandidates = visiblePinInfos.filter(info =>
      info.sx > -80 && info.sx < rect.width + 80 &&
      info.sy > -60 && info.sy < rect.height + 60 &&
      info.matchesFilter && info.alpha > 0.45
    );
    const labelPriority = (i) => {
      if (i.pin.id === ui.selectedPinId) return 100;
      if (i.pin.id === ui.hoveredPinId) return 90;
      if (searchQ && i.matchesFilter) return 80;
      if (i.isPlayer) return 70;
      if (i.node.category === 'place') return 55;
      if (i.node.category === 'mission') return 45;
      return 30;
    };
    labelCandidates.sort((a, b) => labelPriority(b) - labelPriority(a));

    const placedRects = [];
    for (const info of labelCandidates) {
      const { pin, node, sx, sy, alpha, isPlayer } = info;
      const isSelected = pin.id === ui.selectedPinId;
      const isHovered = pin.id === ui.hoveredPinId;
      const radius = isSelected ? 21 : (isPlayer ? 19 : 16);

      ctx.save();
      ctx.font = '700 10.5px Inter, sans-serif';
      const label = node.name || '';
      const lw = Math.min(164, ctx.measureText(label).width + 14);
      const lh = 19;
      const lx = sx - lw * 0.5;
      const ly = sy - radius - lh - 6;
      const box = { x: lx - 2, y: ly - 2, w: lw + 4, h: lh + 4 };

      const collides = !isSelected && !isHovered && placedRects.some(r => rectsOverlap(r, box));
      if (!collides) {
        placedRects.push(box);
        ctx.globalAlpha = alpha;
        drawRoundedRect(ctx, lx, ly, lw, lh, 6);
        ctx.fillStyle = isSelected ? '#2d3382' : 'rgba(11, 13, 43, 0.9)';
        ctx.fill();
        ctx.strokeStyle = isSelected ? '#ffffff' : bridge.getCategoryColor(node.category);
        ctx.lineWidth = isSelected ? 1.5 : 1;
        ctx.stroke();
        ctx.fillStyle = '#ffffff';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(label, sx, ly + lh * 0.5 + 0.5, lw - 10);
      }
      ctx.restore();
    }

    // 8. Empty World Map Overlay sync
    const emptyEl = document.getElementById('mapEmptyOverlay');
    if (emptyEl) {
      emptyEl.classList.toggle('hidden', hasWorldAsset || ms.towns.length > 0 || ms.pins.length > 0 || ui.mode === 'edit');
    }
  }

  // ---------------------------------------------------------------------------
  // 7. Hit-Testing Helpers
  // ---------------------------------------------------------------------------
  function hitTestPin(sx, sy) {
    for (let i = ui.pinHits.length - 1; i >= 0; i--) {
      const h = ui.pinHits[i];
      if (Math.hypot(sx - h.sx, sy - h.sy) <= h.radius) {
        return h.pinId;
      }
    }
    return null;
  }

  function hitTestTownBadge(sx, sy) {
    for (let i = ui.townBadgeHits.length - 1; i >= 0; i--) {
      const b = ui.townBadgeHits[i];
      if (sx >= b.x && sx <= b.x + b.w && sy >= b.y && sy <= b.y + b.h) {
        return b.townId;
      }
    }
    return null;
  }

  function hitTestTownHandle(sx, sy, town) {
    const h = getTownHandlesWorld(town);
    const sRot = worldToScreen(h.rot.x, h.rot.y);
    if (Math.hypot(sx - sRot.x, sy - sRot.y) <= 13) return { mode: 'rotate' };
    const corners = [
      { key: 'tl', pt: worldToScreen(h.tl.x, h.tl.y) },
      { key: 'tr', pt: worldToScreen(h.tr.x, h.tr.y) },
      { key: 'br', pt: worldToScreen(h.br.x, h.br.y) },
      { key: 'bl', pt: worldToScreen(h.bl.x, h.bl.y) }
    ];
    for (const c of corners) {
      if (Math.abs(sx - c.pt.x) <= 12 && Math.abs(sy - c.pt.y) <= 12) {
        return { mode: 'resize', corner: c.key };
      }
    }
    return null;
  }

  function hitTestTownBody(wx, wy) {
    const townsDesc = getSortedTowns().reverse();
    for (const town of townsDesc) {
      const loc = worldToTownLocal(wx, wy, town);
      if (loc.u >= 0 && loc.u <= 1 && loc.v >= 0 && loc.v <= 1) {
        return town;
      }
    }
    return null;
  }

  // ---------------------------------------------------------------------------
  // 8. Pointer / Touch / Drag-Drop / Keyboard Handlers
  // ---------------------------------------------------------------------------
  function bindCanvasEvents() {
    canvas.addEventListener('pointerdown', (e) => {
      bridge.markUserActive();
      ui.cameraAnim = null;
      ui.pointerMoved = false;
      const w = screenToWorld(e.clientX, e.clientY);

      // Placement / New-Pin armed click
      if (ui.placingNodeId || ui.armedNewPin) return;

      // In Play Mode, dragging pins only if Move Pins toggle is ON; in Edit Mode always allowed if clicked directly
      const hitPinId = hitTestPin(w.sx, w.sy);
      if (hitPinId && (ui.mode === 'edit' || ui.movePins)) {
        const pin = getMapState().pins.find(p => p.id === hitPinId);
        if (pin) {
          const cardEl = document.getElementById('mapQuickCard');
          ui.quickCardWasOpenOnDrag = Boolean(ui.selectedPinId === pin.id && cardEl && !cardEl.classList.contains('hidden'));
          ui.draggingPinId = pin.id;
          ui.dragPinScreen = { x: w.sx, y: w.sy };
          ui.dragPinOffsetWorld = { x: w.x, y: w.y };
          canvas.setPointerCapture(e.pointerId);
          canvas.style.cursor = 'grabbing';
          requestRender();
          return;
        }
      }

      // Edit Mode town handles & dragging
      if (ui.mode === 'edit') {
        const selTown = ui.selectedTownId ? getMapState().towns.find(t => t.id === ui.selectedTownId) : null;
        if (selTown) {
          const handleHit = hitTestTownHandle(w.sx, w.sy, selTown);
          if (handleHit) {
            const r = getTownWorldRect(selTown);
            ui.draggingTownState = {
              townId: selTown.id,
              mode: handleHit.mode,
              corner: handleHit.corner,
              startWx: w.x,
              startWy: w.y,
              origX: selTown.x,
              origY: selTown.y,
              origW: selTown.width,
              origH: selTown.height,
              origRot: selTown.rotation || 0,
              origCx: r.cx,
              origCy: r.cy,
              origTw: r.tw,
              origTh: r.th,
              origAngle: Math.atan2(w.y - r.cy, w.x - r.cx),
              origDist: Math.max(10, Math.hypot(w.x - r.cx, w.y - r.cy))
            };
            canvas.setPointerCapture(e.pointerId);
            canvas.style.cursor = handleHit.mode === 'rotate' ? 'grabbing' : 'nwse-resize';
            return;
          }
        }
        if (!hitPinId) {
          const bodyTown = hitTestTownBody(w.x, w.y);
          if (bodyTown && bodyTown.id === ui.selectedTownId) {
            ui.draggingTownState = {
              townId: bodyTown.id,
              mode: 'move',
              startWx: w.x,
              startWy: w.y,
              origX: bodyTown.x,
              origY: bodyTown.y
            };
            canvas.setPointerCapture(e.pointerId);
            canvas.style.cursor = 'grabbing';
            return;
          }
        }
      }

      ui.isPanning = true;
      ui.panOrigin = { x: e.clientX - ui.camera.x, y: e.clientY - ui.camera.y };
      canvas.setPointerCapture(e.pointerId);
      canvas.style.cursor = 'grabbing';
    });

    canvas.addEventListener('pointermove', (e) => {
      const w = screenToWorld(e.clientX, e.clientY);

      if (ui.draggingPinId) {
        if (Math.hypot(w.x - ui.dragPinOffsetWorld.x, w.y - ui.dragPinOffsetWorld.y) > 2 / ui.camera.scale) {
          ui.pointerMoved = true;
        }
        ui.dragPinScreen = { x: w.sx, y: w.sy };
        requestRender();
        return;
      }

      if (ui.draggingTownState) {
        const dt = ui.draggingTownState;
        const town = getMapState().towns.find(t => t.id === dt.townId);
        if (!town) return;
        const wd = getWorldDims();
        ui.pointerMoved = true;

        if (dt.mode === 'move') {
          town.x = clamp(dt.origX + (w.x - dt.startWx) / wd.w, -0.5, 1.5);
          town.y = clamp(dt.origY + (w.y - dt.startWy) / wd.h, -0.5, 1.5);
        } else if (dt.mode === 'rotate') {
          const curAngle = Math.atan2(w.y - dt.origCy, w.x - dt.origCx);
          town.rotation = Math.round(((dt.origRot + ((curAngle - dt.origAngle) * 180) / Math.PI) % 360) * 10) / 10;
        } else if (dt.mode === 'resize') {
          if (e.shiftKey) {
            const loc = worldToTownLocal(w.x, w.y, { ...town, width: dt.origW, height: dt.origH });
            const scaleX = Math.max(0.15, Math.abs(loc.lx) * 2 / Math.max(1, dt.origTw));
            const scaleY = Math.max(0.15, Math.abs(loc.ly) * 2 / Math.max(1, dt.origTh));
            town.width = clamp(dt.origW * scaleX, 0.015, 2.0);
            town.height = clamp(dt.origH * scaleY, 0.015, 2.0);
          } else {
            const curDist = Math.max(10, Math.hypot(w.x - dt.origCx, w.y - dt.origCy));
            const ratio = curDist / dt.origDist;
            town.width = clamp(dt.origW * ratio, 0.015, 2.0);
            town.height = clamp(dt.origH * ratio, 0.015, 2.0);
          }
        }
        requestRender();
        return;
      }

      if (ui.isPanning) {
        ui.pointerMoved = true;
        ui.camera.x = e.clientX - ui.panOrigin.x;
        ui.camera.y = e.clientY - ui.panOrigin.y;
        requestRender();
        positionQuickCard();
        return;
      }

      // Hover state update
      const nextHovPin = hitTestPin(w.sx, w.sy);
      const nextHovBadge = (!nextHovPin && ui.mode === 'play') ? hitTestTownBadge(w.sx, w.sy) : null;
      if (nextHovPin !== ui.hoveredPinId || nextHovBadge !== ui.hoveredTownBadgeId) {
        ui.hoveredPinId = nextHovPin;
        ui.hoveredTownBadgeId = nextHovBadge;
        requestRender();
      }
      if (ui.placingNodeId || ui.armedNewPin) {
        canvas.style.cursor = 'crosshair';
      } else if (nextHovPin || nextHovBadge) {
        canvas.style.cursor = (ui.mode === 'edit' || ui.movePins) && nextHovPin ? 'move' : 'pointer';
      } else {
        canvas.style.cursor = 'grab';
      }
    });

    canvas.addEventListener('pointerup', (e) => {
      const w = screenToWorld(e.clientX, e.clientY);

      if (ui.placingNodeId) {
        const nid = ui.placingNodeId;
        const target = findTargetLayerForWorldPoint(w.x, w.y, ui.mode === 'play');
        const created = addPin(nid, target);
        const node = getNodeById(nid);
        exitPlacementMode();
        if (created && node) {
          bridge.showToast(bridge.t('map.pinnedToast', { name: node.name }));
          renderQuickCard();
        }
        return;
      }

      if (ui.armedNewPin) {
        const target = findTargetLayerForWorldPoint(w.x, w.y, ui.mode === 'play');
        exitPlacementMode();
        bridge.openNewEntryAtMapTarget(target);
        return;
      }

      if (ui.draggingPinId) {
        const pid = ui.draggingPinId;
        const wasOpen = ui.quickCardWasOpenOnDrag;
        ui.draggingPinId = null;
        ui.quickCardWasOpenOnDrag = false;
        canvas.style.cursor = 'grab';
        if (ui.pointerMoved) {
          const pin = getMapState().pins.find(p => p.id === pid);
          if (pin) {
            const target = findTargetLayerForWorldPoint(w.x, w.y, ui.mode === 'play');
            pin.layerId = target.layerId;
            pin.u = target.u;
            pin.v = target.v;
            pin.updatedAt = Date.now();
            bridge.saveToStorage({ sync: true, delayMs: DEBOUNCE_EDIT_MS });
            updateToolbarState();
            renderTownSwitcher();
            renderBlueprintDrawer();
            if (wasOpen && ui.selectedPinId === pid) renderQuickCard();
            requestRender();
          }
          return;
        }
        ui.selectedPinId = pid;
        renderQuickCard();
        requestRender();
        return;
      }

      if (ui.draggingTownState) {
        const dt = ui.draggingTownState;
        ui.draggingTownState = null;
        canvas.style.cursor = 'grab';
        if (ui.pointerMoved) {
          const town = getMapState().towns.find(t => t.id === dt.townId);
          if (town) {
            town.updatedAt = Date.now();
            bridge.saveToStorage({ sync: true, delayMs: DEBOUNCE_EDIT_MS });
            renderLayerPanel();
          }
          requestRender();
        }
        return;
      }

      ui.isPanning = false;
      canvas.style.cursor = 'grab';

      if (!ui.pointerMoved) {
        const hitPinId = hitTestPin(w.sx, w.sy);
        if (hitPinId) {
          ui.selectedPinId = hitPinId;
          renderQuickCard();
          requestRender();
          return;
        }
        if (ui.mode === 'play') {
          const hitBadgeId = hitTestTownBadge(w.sx, w.sy);
          if (hitBadgeId) {
            ui.selectedPinId = null;
            renderQuickCard();
            flyToTown(hitBadgeId);
            return;
          }
        } else if (ui.mode === 'edit') {
          const hitTown = hitTestTownBody(w.x, w.y);
          ui.selectedTownId = hitTown ? hitTown.id : null;
          ui.selectedPinId = null;
          renderQuickCard();
          renderLayerPanel();
          renderBlueprintDrawer();
          requestRender();
          return;
        }
        ui.selectedPinId = null;
        renderQuickCard();
        requestRender();
      }
    });

    canvas.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      if (ui.placingNodeId || ui.armedNewPin) {
        exitPlacementMode();
        return;
      }
      const w = screenToWorld(e.clientX, e.clientY);
      const target = findTargetLayerForWorldPoint(w.x, w.y, ui.mode === 'play');
      bridge.openNewEntryAtMapTarget(target);
    });

    canvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      ui.cameraAnim = null;
      const rect = canvas.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      const { minScale, maxScale } = getDynamicZoomBounds();
      const nextScale = clamp(ui.camera.scale * (e.deltaY < 0 ? 1.12 : 0.89), minScale, maxScale);
      const ratio = nextScale / ui.camera.scale;
      ui.camera.x = mx - (mx - ui.camera.x) * ratio;
      ui.camera.y = my - (my - ui.camera.y) * ratio;
      ui.camera.scale = nextScale;
      requestRender();
      positionQuickCard();
    }, { passive: false });

    canvas.addEventListener('touchstart', (e) => {
      if (e.touches.length === 2) {
        ui.cameraAnim = null;
        ui.draggingPinId = null;
        ui.draggingTownState = null;
        ui.isPanning = false;
        ui.pinchStartDist = Math.hypot(
          e.touches[0].clientX - e.touches[1].clientX,
          e.touches[0].clientY - e.touches[1].clientY
        );
        ui.pinchStartScale = ui.camera.scale;
      }
    }, { passive: true });

    canvas.addEventListener('touchmove', (e) => {
      if (e.touches.length === 2 && ui.pinchStartDist > 0) {
        e.preventDefault();
        const rect = canvas.getBoundingClientRect();
        const midX = (e.touches[0].clientX + e.touches[1].clientX) * 0.5 - rect.left;
        const midY = (e.touches[0].clientY + e.touches[1].clientY) * 0.5 - rect.top;
        const curDist = Math.hypot(
          e.touches[0].clientX - e.touches[1].clientX,
          e.touches[0].clientY - e.touches[1].clientY
        );
        const { minScale, maxScale } = getDynamicZoomBounds();
        const nextScale = clamp(ui.pinchStartScale * (curDist / ui.pinchStartDist), minScale, maxScale);
        const ratio = nextScale / ui.camera.scale;
        ui.camera.x = midX - (midX - ui.camera.x) * ratio;
        ui.camera.y = midY - (midY - ui.camera.y) * ratio;
        ui.camera.scale = nextScale;
        requestRender();
        positionQuickCard();
      }
    }, { passive: false });

    canvas.addEventListener('touchend', (e) => {
      if (e.touches.length < 2) ui.pinchStartDist = 0;
    });

    // HTML5 drag-and-drop from Blueprint Drawer onto Canvas
    canvas.addEventListener('dragover', (e) => {
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    });
    canvas.addEventListener('drop', (e) => {
      e.preventDefault();
      const nodeId = e.dataTransfer ? e.dataTransfer.getData('text/d1-node-id') : '';
      if (!nodeId) return;
      const w = screenToWorld(e.clientX, e.clientY);
      const target = findTargetLayerForWorldPoint(w.x, w.y, ui.mode === 'play');
      const created = addPin(nodeId, target);
      const node = getNodeById(nodeId);
      if (created && node) {
        bridge.showToast(bridge.t('map.pinnedToast', { name: node.name }));
        renderQuickCard();
      }
    });
  }

  // ---------------------------------------------------------------------------
  // 9. UI Panels: Toolbar, Town Switcher, Blueprint, Quick-Card, Layer Panel
  // ---------------------------------------------------------------------------
  function setupToolbarKeyboardFallback() {
    const bar = document.getElementById('mapToolbar');
    if (!bar || 'focusGroup' in HTMLElement.prototype) return;
    const getItems = () => [...bar.querySelectorAll('button:not(.hidden), select:not(.hidden)')];
    const syncTabs = () => {
      const items = getItems();
      items.forEach((el, idx) => { el.tabIndex = idx === 0 ? 0 : -1; });
    };
    syncTabs();
    bar.addEventListener('focusin', (e) => {
      const items = getItems();
      if (items.includes(e.target)) {
        items.forEach(el => { el.tabIndex = el === e.target ? 0 : -1; });
      }
    });
    bar.addEventListener('keydown', (e) => {
      const items = getItems();
      const idx = items.indexOf(document.activeElement);
      if (idx === -1) return;
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        items[(idx + 1) % items.length].focus();
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        items[(idx - 1 + items.length) % items.length].focus();
      } else if (e.key === 'Home') {
        e.preventDefault();
        items[0].focus();
      } else if (e.key === 'End') {
        e.preventDefault();
        items[items.length - 1].focus();
      }
    });
  }

  function enterPlaceNodeMode(nodeId, addAnother = false) {
    const node = getNodeById(nodeId);
    if (!node) return;
    ui.placingNodeId = nodeId;
    ui.placingAddAnother = addAnother;
    ui.armedNewPin = false;
    const banner = document.getElementById('mapPlacementBanner');
    const txt = document.getElementById('mapPlacementBannerText');
    if (banner && txt) {
      txt.textContent = bridge.t('map.placingHint', { name: node.name });
      banner.classList.remove('hidden');
    }
    if (canvas) canvas.style.cursor = 'crosshair';
    updateToolbarState();
  }

  function enterNewPinMode() {
    ui.armedNewPin = !ui.armedNewPin;
    ui.placingNodeId = null;
    const banner = document.getElementById('mapPlacementBanner');
    const txt = document.getElementById('mapPlacementBannerText');
    if (ui.armedNewPin) {
      if (banner && txt) {
        txt.textContent = bridge.t('map.newPinBanner');
        banner.classList.remove('hidden');
      }
      if (canvas) canvas.style.cursor = 'crosshair';
    } else {
      if (banner) banner.classList.add('hidden');
      if (canvas) canvas.style.cursor = 'grab';
    }
    updateToolbarState();
  }

  function exitPlacementMode() {
    ui.placingNodeId = null;
    ui.placingAddAnother = false;
    ui.armedNewPin = false;
    const banner = document.getElementById('mapPlacementBanner');
    if (banner) banner.classList.add('hidden');
    if (canvas) canvas.style.cursor = 'grab';
    updateToolbarState();
  }

  function updateToolbarState() {
    const isEdit = ui.mode === 'edit';
    const setActive = (id, active) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.setAttribute('aria-pressed', String(Boolean(active)));
      el.classList.toggle('indigo-control-active', Boolean(active));
      el.classList.toggle('indigo-control', !active);
    };
    setActive('btnMapModePlay', !isEdit);
    setActive('btnMapModeEdit', isEdit);
    setActive('btnMapMovePins', ui.movePins);
    setActive('btnMapShowLinks', ui.showAllLinks);
    setActive('btnMapNewPin', ui.armedNewPin);
    setActive('btnMapBlueprintToggle', ui.blueprintOpen);

    document.getElementById('btnMapMovePins')?.classList.toggle('hidden', isEdit);
    document.getElementById('btnMapAddWorld')?.classList.toggle('hidden', !isEdit);
    document.getElementById('btnMapAddTown')?.classList.toggle('hidden', !isEdit);
    document.getElementById('btnMapWorldSettingsBtn')?.classList.toggle('hidden', !isEdit);

    const worldBtnText = document.querySelector('#btnMapAddWorld span');
    if (worldBtnText) {
      const hasWorld = getMapState().world.assetType !== 'none';
      worldBtnText.textContent = bridge.t(hasWorld ? 'map.replaceWorldMap' : 'map.setWorldMap');
    }

    const nodes = bridge.getState().nodes;
    const pinnedSet = new Set(getMapState().pins.map(p => p.nodeId));
    const unplacedCount = nodes.filter(n => !pinnedSet.has(n.id)).length;
    const badge = document.getElementById('mapBlueprintUnplacedCount');
    if (badge) {
      badge.textContent = String(unplacedCount);
      badge.classList.toggle('hidden', unplacedCount === 0);
    }
  }

  function renderTownSwitcher() {
    const sel = document.getElementById('mapTownSwitcher');
    if (!sel) return;
    const esc = bridge.escapeHtml;
    const towns = getSortedTowns();
    let html = `<option value="world">${esc(bridge.t('map.worldOverview'))}</option>`;
    towns.forEach(t => {
      const cnt = getTownSummaryEntries(t).length;
      html += `<option value="${bridge.escapeAttr(t.id)}">${esc(t.name)} (${cnt})</option>`;
    });
    sel.innerHTML = html;
    const activeTownId = ui.selectedTownId || ui.lastJumpedTownId;
    sel.value = activeTownId && towns.some(t => t.id === activeTownId) ? activeTownId : 'world';
  }

  function renderBlueprintDrawer() {
    const drawer = document.getElementById('mapBlueprintDrawer');
    if (!drawer) return;
    drawer.classList.toggle('hidden', !ui.blueprintOpen);
    if (!ui.blueprintOpen) return;

    const ms = getMapState();
    const nodes = bridge.getState().nodes;
    const pinnedByNode = new Map();
    ms.pins.forEach(p => {
      if (!pinnedByNode.has(p.nodeId)) pinnedByNode.set(p.nodeId, []);
      pinnedByNode.get(p.nodeId).push(p);
    });

    const filtered = nodes.filter(n => bridge.nodeMatchesFilters(n));
    const unplaced = filtered.filter(n => !pinnedByNode.has(n.id));
    const placed = filtered.filter(n => pinnedByNode.has(n.id));

    document.getElementById('bpUnplacedCount').textContent = String(unplaced.length);
    document.getElementById('bpPlacedCount').textContent = String(placed.length);
    const tabU = document.getElementById('tabBpUnplaced');
    const tabP = document.getElementById('tabBpPlaced');
    tabU.className = ui.blueprintTab === 'unplaced'
      ? 'flex-1 py-1.5 rounded-lg text-[11px] font-bold indigo-control-active'
      : 'flex-1 py-1.5 rounded-lg text-[11px] font-semibold text-white/75 hover:text-white';
    tabP.className = ui.blueprintTab === 'placed'
      ? 'flex-1 py-1.5 rounded-lg text-[11px] font-bold indigo-control-active'
      : 'flex-1 py-1.5 rounded-lg text-[11px] font-semibold text-white/75 hover:text-white';

    // Link-aware suggestions when a Place pin or linked Town is selected
    const linkedBox = document.getElementById('mapBpLinkedBox');
    let anchorPlaceId = '';
    let anchorTownId = '';
    let anchorName = '';
    if (ui.mode === 'edit' && ui.selectedTownId) {
      const tw = ms.towns.find(t => t.id === ui.selectedTownId);
      if (tw && tw.linkedPlaceNodeId) {
        anchorPlaceId = tw.linkedPlaceNodeId;
        anchorTownId = tw.id;
        anchorName = tw.name;
      }
    } else if (ui.selectedPinId) {
      const sp = ms.pins.find(p => p.id === ui.selectedPinId);
      const sn = sp ? getNodeById(sp.nodeId) : null;
      if (sn && sn.category === 'place') {
        anchorPlaceId = sn.id;
        anchorName = sn.name;
      } else if (sp && sp.layerId !== 'world') {
        const tw = ms.towns.find(t => t.id === sp.layerId);
        if (tw && tw.linkedPlaceNodeId) {
          anchorPlaceId = tw.linkedPlaceNodeId;
          anchorTownId = tw.id;
          anchorName = tw.name;
        }
      }
    }

    const unpinnedLinked = anchorPlaceId
      ? getLinkedNodeIds(anchorPlaceId).filter(id => !pinnedByNode.has(id)).map(getNodeById).filter(Boolean)
      : [];

    if (linkedBox) {
      if (unpinnedLinked.length > 0) {
        linkedBox.classList.remove('hidden');
        linkedBox.innerHTML = `
          <div class="flex items-center justify-between gap-2 mb-1.5">
            <span class="text-[10px] font-bold uppercase tracking-wider text-[#ffb703] truncate">${bridge.escapeHtml(bridge.t('map.linkedSuggestions', { name: anchorName }))}</span>
            <button type="button" id="btnBpPinAllNearby" class="indigo-control-active px-2 py-0.5 rounded-md text-[10px] font-bold shrink-0">${bridge.escapeHtml(bridge.t('map.pinAllNearby'))}</button>
          </div>
          <div class="space-y-1">
            ${unpinnedLinked.map(n => `
              <div class="flex items-center justify-between gap-1.5 bg-indigoPanel/90 border border-white/15 rounded-lg px-2 py-1.5">
                <div class="flex items-center gap-1.5 min-w-0">
                  <span class="w-2 h-2 rounded-full shrink-0" style="background:${bridge.getCategoryColor(n.category)}"></span>
                  <span class="text-[11px] font-semibold text-white truncate">${bridge.escapeHtml(n.name)}</span>
                </div>
                <button type="button" data-bp-pin-nearby="${bridge.escapeAttr(n.id)}" class="indigo-control px-2 py-0.5 rounded-md text-[10px] font-semibold shrink-0">${bridge.escapeHtml(bridge.t('map.pinNearby'))}</button>
              </div>`).join('')}
          </div>`;
        linkedBox.querySelector('#btnBpPinAllNearby')?.addEventListener('click', () => {
          pinLinkedEntriesNearby(anchorPlaceId, anchorTownId);
        });
        linkedBox.querySelectorAll('[data-bp-pin-nearby]').forEach(btn => {
          btn.addEventListener('click', () => {
            pinSingleLinkedNearby(anchorPlaceId, btn.getAttribute('data-bp-pin-nearby'), anchorTownId);
          });
        });
      } else {
        linkedBox.classList.add('hidden');
        linkedBox.innerHTML = '';
      }
    }

    const listEl = document.getElementById('mapBlueprintList');
    const esc = bridge.escapeHtml;
    const escA = bridge.escapeAttr;
    const townMap = new Map(ms.towns.map(t => [t.id, t]));

    if (ui.blueprintTab === 'unplaced') {
      if (unplaced.length === 0) {
        listEl.innerHTML = `<div class="text-xs text-white/65 bg-indigoCard/60 border border-white/15 rounded-xl p-3 text-center">${esc(bridge.t('map.noUnplaced'))}</div>`;
      } else {
        listEl.innerHTML = unplaced.map(n => `
          <div draggable="true" data-bp-drag-id="${escA(n.id)}" class="bp-item indigo-card rounded-xl px-2.5 py-2 flex items-center justify-between gap-2 cursor-grab active:cursor-grabbing">
            <div class="flex items-center gap-2 min-w-0">
              <span class="w-2.5 h-2.5 rounded-full shrink-0" style="background:${bridge.getCategoryColor(n.category)}"></span>
              <div class="min-w-0">
                <div class="text-xs font-bold text-white truncate">${esc(n.name)}</div>
                <div class="text-[10px] text-white/65 truncate">${esc(bridge.getCategorySingular(n.category))}${n.status ? ' · ' + esc(n.status) : ''}</div>
              </div>
            </div>
            <button type="button" data-bp-place-id="${escA(n.id)}" class="indigo-control-active px-2.5 py-1 rounded-lg text-[10px] font-bold shrink-0">${esc(bridge.t('map.placeOnMap'))}</button>
          </div>`).join('');
      }
    } else {
      if (placed.length === 0) {
        listEl.innerHTML = `<div class="text-xs text-white/65 bg-indigoCard/60 border border-white/15 rounded-xl p-3 text-center">${esc(bridge.t('map.noPlaced'))}</div>`;
      } else {
        listEl.innerHTML = placed.map(n => {
          const nPins = pinnedByNode.get(n.id) || [];
          const locs = nPins.map(p => p.layerId === 'world' ? bridge.t('map.onWorld') : (townMap.get(p.layerId)?.name || bridge.t('map.onWorld')));
          const locText = [...new Set(locs)].join(', ');
          return `
            <div class="indigo-card rounded-xl px-2.5 py-2 space-y-1.5">
              <div class="flex items-center gap-2 min-w-0">
                <span class="w-2.5 h-2.5 rounded-full shrink-0" style="background:${bridge.getCategoryColor(n.category)}"></span>
                <div class="min-w-0 flex-1">
                  <div class="text-xs font-bold text-white truncate">${esc(n.name)}</div>
                  <div class="text-[10px] text-white/65 truncate">${esc(locText)}${nPins.length > 1 ? ' · ' + nPins.length + '×' : ''}</div>
                </div>
              </div>
              <div class="flex items-center gap-1.5">
                <button type="button" data-bp-locate-id="${escA(n.id)}" class="flex-1 indigo-control px-2 py-1 rounded-lg text-[10px] font-semibold">${esc(bridge.t('map.locate'))}</button>
                <button type="button" data-bp-addpin-id="${escA(n.id)}" class="indigo-control px-2 py-1 rounded-lg text-[10px] font-semibold shrink-0">${esc(bridge.t('map.addAnotherPin'))}</button>
              </div>
            </div>`;
        }).join('');
      }
    }

    listEl.querySelectorAll('[data-bp-drag-id]').forEach(el => {
      el.addEventListener('dragstart', (e) => {
        if (e.dataTransfer) {
          e.dataTransfer.setData('text/d1-node-id', el.getAttribute('data-bp-drag-id'));
          e.dataTransfer.effectAllowed = 'copy';
        }
      });
    });
    listEl.querySelectorAll('[data-bp-place-id]').forEach(btn => {
      btn.addEventListener('click', () => enterPlaceNodeMode(btn.getAttribute('data-bp-place-id'), false));
    });
    listEl.querySelectorAll('[data-bp-addpin-id]').forEach(btn => {
      btn.addEventListener('click', () => enterPlaceNodeMode(btn.getAttribute('data-bp-addpin-id'), true));
    });
    listEl.querySelectorAll('[data-bp-locate-id]').forEach(btn => {
      btn.addEventListener('click', () => locateNodeOnMap(btn.getAttribute('data-bp-locate-id')));
    });
  }

  function renderQuickCard() {
    const card = document.getElementById('mapQuickCard');
    if (!card) return;
    const inspEl = document.getElementById('inspectorDrawer');
    if (!ui.selectedPinId || (inspEl && !inspEl.classList.contains('hidden'))) {
      card.classList.add('hidden');
      return;
    }
    const ms = getMapState();
    const pin = ms.pins.find(p => p.id === ui.selectedPinId);
    const node = pin ? getNodeById(pin.nodeId) : null;
    if (!pin || !node) {
      ui.selectedPinId = null;
      card.classList.add('hidden');
      return;
    }

    const esc = bridge.escapeHtml;
    const escA = bridge.escapeAttr;
    const catColor = bridge.getCategoryColor(node.category);
    const town = pin.layerId !== 'world' ? ms.towns.find(t => t.id === pin.layerId) : null;
    const locLabel = town ? bridge.t('map.inTown', { town: town.name }) : bridge.t('map.onWorld');
    const isPlayer = node.category === 'person' && node.role === 'player';

    // Linked entries list (with 1-click Pin Nearby if this pin is a Place!)
    const pinnedIds = new Set(ms.pins.map(p => p.nodeId));
    const relatedEdges = bridge.getState().edges.filter(e => e.source === node.id || e.target === node.id);
    const linkedHtml = relatedEdges.length === 0 ? '' : `
      <div class="pt-2 border-t border-white/15 space-y-1">
        <div class="flex items-center justify-between">
          <span class="text-[10px] font-bold uppercase tracking-wider text-white/70">${esc(bridge.t('map.linkedEntriesTitle'))} (${relatedEdges.length})</span>
          ${node.category === 'place' && relatedEdges.some(e => !pinnedIds.has(e.source === node.id ? e.target : e.source))
            ? `<button type="button" id="qcPinAllNearby" class="text-[10px] font-bold text-[#ffb703] hover:underline">${esc(bridge.t('map.pinAllNearby'))}</button>`
            : ''}
        </div>
        <div class="max-h-28 overflow-y-auto space-y-1 pr-0.5">
          ${relatedEdges.slice(0, 8).map(edge => {
            const otherId = edge.source === node.id ? edge.target : edge.source;
            const other = getNodeById(otherId);
            if (!other) return '';
            const isPinned = pinnedIds.has(other.id);
            return `
              <div class="flex items-center justify-between gap-1.5 bg-indigoCard/80 rounded-lg px-2 py-1">
                <div class="flex items-center gap-1.5 min-w-0">
                  <span class="w-2 h-2 rounded-full shrink-0" style="background:${bridge.getCategoryColor(other.category)}"></span>
                  <span class="text-[11px] text-white truncate">${esc(other.name)}</span>
                </div>
                ${isPinned
                  ? `<button type="button" data-qc-locate="${escA(other.id)}" class="text-[10px] text-[#00d285] font-semibold shrink-0 hover:underline">${esc(bridge.t('map.locate'))}</button>`
                  : `<button type="button" data-qc-pin-nearby="${escA(other.id)}" class="text-[10px] text-[#ffb703] font-semibold shrink-0 hover:underline">${esc(bridge.t('map.pinNearby'))}</button>`}
              </div>`;
          }).join('')}
        </div>
      </div>`;

    card.innerHTML = `
      <div class="relative p-3 space-y-2.5">
        <div class="flex items-start gap-2.5">
          ${node.bgImage
            ? `<div class="w-11 h-11 rounded-xl bg-cover bg-center border shrink-0" style="background-image:url('${escA(node.bgImage)}');border-color:${catColor}"></div>`
            : `<div class="w-10 h-10 rounded-xl flex items-center justify-center border border-white/20 shrink-0" style="background:${catColor}26"><span class="w-3.5 h-3.5 rounded-full" style="background:${catColor}"></span></div>`}
          <div class="min-w-0 flex-1">
            <div class="flex items-center gap-1.5 flex-wrap">
              <span class="text-[9.5px] font-bold uppercase tracking-wider px-1.5 py-0.5 rounded bg-indigoCard border border-white/20 text-white/90">${esc(bridge.getCategorySingular(node.category))}</span>
              ${isPlayer ? `<span class="text-[9.5px] font-bold uppercase px-1.5 py-0.5 rounded bg-[#3b2f0b] border border-[#ffd166] text-[#ffd166]">${esc(bridge.t('role.playerBadge'))}</span>` : ''}
              <span class="text-[9.5px] text-white/65 truncate">📍 ${esc(locLabel)}</span>
            </div>
            <h4 class="font-bold text-sm text-white leading-snug truncate mt-0.5">${esc(node.name)}</h4>
            ${node.status ? `<div class="text-[11px] text-white/75 truncate">${esc(node.status)}</div>` : ''}
          </div>
          <button type="button" id="qcCloseBtn" class="indigo-control w-6 h-6 rounded-lg text-[11px] font-bold flex items-center justify-center shrink-0" aria-label="Close">✕</button>
        </div>
        ${node.notes ? `<p class="text-[11px] text-white/85 line-clamp-3 leading-relaxed">${esc(node.notes)}</p>` : ''}
        <label class="flex items-center gap-2 text-[11px] text-white/85 cursor-pointer select-none">
          <input id="qcShowAtWorldCheck" type="checkbox" ${pin.showAtWorldZoom ? 'checked' : ''} class="rounded accent-[#ffb703]" />
          <span>${esc(bridge.t('map.showAtWorldZoom'))}</span>
        </label>
        ${linkedHtml}
        <div class="grid grid-cols-2 gap-1.5 pt-1">
          <button type="button" id="qcShowInWeb" class="indigo-control py-1.5 rounded-lg text-[11px] font-semibold">${esc(bridge.t('map.showInWeb'))}</button>
          <button type="button" id="qcOpenInspector" class="indigo-control-active py-1.5 rounded-lg text-[11px] font-bold">${esc(bridge.t('map.openInspector'))}</button>
        </div>
        <div class="flex items-center justify-between gap-2 text-[10.5px]">
          <button type="button" id="qcAddAnotherPin" class="text-white/80 hover:text-white underline">${esc(bridge.t('map.addAnotherPin'))}</button>
          <button type="button" id="qcUnpinBtn" class="text-[#ff6b9d] hover:text-[#ff3b7f] font-semibold">${esc(bridge.t('map.unpin'))}</button>
        </div>
      </div>`;

    card.classList.remove('hidden');
    card.querySelector('#qcCloseBtn')?.addEventListener('click', () => {
      ui.selectedPinId = null;
      card.classList.add('hidden');
      requestRender();
    });
    card.querySelector('#qcShowAtWorldCheck')?.addEventListener('change', (e) => {
      pin.showAtWorldZoom = Boolean(e.target.checked);
      pin.updatedAt = Date.now();
      bridge.saveToStorage({ sync: true, delayMs: DEBOUNCE_STRUCTURAL_MS });
      requestRender();
    });
    card.querySelector('#qcShowInWeb')?.addEventListener('click', () => {
      bridge.focusNodeInWeb(node.id);
    });
    card.querySelector('#qcOpenInspector')?.addEventListener('click', () => {
      card.classList.add('hidden');
      bridge.openFullInspector(node.id);
    });
    card.querySelector('#qcAddAnotherPin')?.addEventListener('click', () => {
      enterPlaceNodeMode(node.id, true);
    });
    card.querySelector('#qcUnpinBtn')?.addEventListener('click', () => unpin(pin.id));
    card.querySelector('#qcPinAllNearby')?.addEventListener('click', () => {
      pinLinkedEntriesNearby(node.id, town ? town.id : '');
      renderQuickCard();
    });
    card.querySelectorAll('[data-qc-pin-nearby]').forEach(btn => {
      btn.addEventListener('click', () => {
        pinSingleLinkedNearby(node.id, btn.getAttribute('data-qc-pin-nearby'), town ? town.id : '');
        renderQuickCard();
      });
    });
    card.querySelectorAll('[data-qc-locate]').forEach(btn => {
      btn.addEventListener('click', () => locateNodeOnMap(btn.getAttribute('data-qc-locate')));
    });

    positionQuickCard();
  }

  function positionQuickCard() {
    const card = document.getElementById('mapQuickCard');
    if (!card || card.classList.contains('hidden') || !ui.selectedPinId || !canvas) return;
    const pin = getMapState().pins.find(p => p.id === ui.selectedPinId);
    if (!pin) return;
    const rect = canvas.getBoundingClientRect();
    if (rect.width < 480) {
      // Mobile bottom sheet positioning
      card.style.left = '12px';
      card.style.right = '12px';
      card.style.top = 'auto';
      card.style.bottom = 'calc(4.5rem + env(safe-area-inset-bottom, 0px))';
      card.style.width = 'auto';
      return;
    }
    const wpos = pinToWorld(pin);
    const spos = worldToScreen(wpos.x, wpos.y);
    const cw = Math.min(300, card.offsetWidth || 288);
    const ch = card.offsetHeight || 240;
    let left = spos.x + 28;
    if (left + cw > rect.width - 12) left = spos.x - cw - 28;
    left = clamp(left, 12, Math.max(12, rect.width - cw - 12));
    const top = clamp(spos.y - ch * 0.4, 58, Math.max(58, rect.height - ch - 14));
    card.style.right = 'auto';
    card.style.bottom = 'auto';
    card.style.width = '288px';
    card.style.left = `${Math.round(left)}px`;
    card.style.top = `${Math.round(top)}px`;
  }

  function renderLayerPanel(forceRebuild = false) {
    const panel = document.getElementById('mapLayerPanel');
    if (!panel) return;
    if (ui.mode !== 'edit' || !ui.selectedTownId) {
      panel.dataset.townId = '';
      panel.dataset.placeSig = '';
      panel.classList.add('hidden');
      return;
    }
    const ms = getMapState();
    const town = ms.towns.find(t => t.id === ui.selectedTownId);
    if (!town) {
      ui.selectedTownId = null;
      panel.dataset.townId = '';
      panel.dataset.placeSig = '';
      panel.classList.add('hidden');
      return;
    }
    const places = bridge.getState().nodes.filter(n => n.category === 'place');
    const esc = bridge.escapeHtml;
    const escA = bridge.escapeAttr;
    const placeSig = places.map(p => `${p.id}:${p.name}`).join('|');

    if (!forceRebuild && panel.dataset.townId === town.id && !panel.classList.contains('hidden')) {
      const activeEl = document.activeElement;
      const nameIn = panel.querySelector('#lpNameInput');
      if (nameIn && activeEl !== nameIn && nameIn.value !== town.name) nameIn.value = town.name;

      const placeSel = panel.querySelector('#lpLinkedPlaceSelect');
      if (placeSel && panel.dataset.placeSig !== placeSig) {
        panel.dataset.placeSig = placeSig;
        placeSel.innerHTML = `<option value="">${esc(bridge.t('map.noLinkedPlace'))}</option>` +
          places.map(p => `<option value="${escA(p.id)}" ${p.id === town.linkedPlaceNodeId ? 'selected' : ''}>${esc(p.name)}</option>`).join('');
      } else if (placeSel && activeEl !== placeSel) {
        placeSel.value = town.linkedPlaceNodeId || '';
      }

      const opPct = Math.round(town.editOpacity * 100);
      const opSl = panel.querySelector('#lpOpacitySlider');
      const opVal = panel.querySelector('#lpOpacityVal');
      if (opSl && activeEl !== opSl) opSl.value = String(opPct);
      if (opVal) opVal.textContent = `${opPct}%`;

      const ftPct = Math.round(town.edgeFeather * 100);
      const ftSl = panel.querySelector('#lpFeatherSlider');
      const ftVal = panel.querySelector('#lpFeatherVal');
      if (ftSl && activeEl !== ftSl) ftSl.value = String(ftPct);
      if (ftVal) ftVal.textContent = `${ftPct}%`;

      const rvPx = Math.round(town.revealThreshold || 0);
      const rvSl = panel.querySelector('#lpRevealSlider');
      const rvVal = panel.querySelector('#lpRevealVal');
      if (rvSl && activeEl !== rvSl) rvSl.value = String(rvPx);
      if (rvVal) rvVal.textContent = rvPx > 0 ? `${rvPx}px` : bridge.t('map.revealAuto');

      const rotVal = panel.querySelector('#lpRotVal');
      if (rotVal) rotVal.textContent = `${Math.round(town.rotation || 0)}°`;
      return;
    }

    panel.dataset.townId = town.id;
    panel.dataset.placeSig = placeSig;

    panel.innerHTML = `
      <div class="px-3 py-2 bg-indigoCard border-b border-white/20 flex items-center justify-between gap-2">
        <span class="text-[11px] font-bold uppercase tracking-wider text-white truncate">${esc(bridge.t('map.layerSettings'))}</span>
        <button type="button" id="lpCloseBtn" class="indigo-control w-6 h-6 rounded-lg text-[11px] font-bold flex items-center justify-center">✕</button>
      </div>
      <div class="p-3 space-y-2.5 overflow-y-auto max-h-[65vh]">
        <div>
          <label class="block text-[10px] font-bold uppercase tracking-wider text-white/75 mb-1">${esc(bridge.t('map.townName'))}</label>
          <input id="lpNameInput" type="text" maxlength="48" value="${escA(town.name)}" placeholder="${escA(bridge.t('map.townNamePlaceholder'))}" class="w-full bg-indigoCard border border-white/20 focus:border-white rounded-lg px-2.5 py-1.5 text-xs text-white outline-none" />
        </div>
        <div>
          <label class="block text-[10px] font-bold uppercase tracking-wider text-white/75 mb-1">${esc(bridge.t('map.linkedPlace'))}</label>
          <select id="lpLinkedPlaceSelect" class="w-full bg-indigoCard border border-white/20 focus:border-white rounded-lg px-2 py-1.5 text-xs text-white outline-none">
            <option value="">${esc(bridge.t('map.noLinkedPlace'))}</option>
            ${places.map(p => `<option value="${escA(p.id)}" ${p.id === town.linkedPlaceNodeId ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}
          </select>
        </div>
        <div>
          <div class="flex justify-between text-[10px] text-white/80 mb-0.5">
            <span>${esc(bridge.t('map.editOpacity'))}</span>
            <span id="lpOpacityVal" class="font-bold text-white">${Math.round(town.editOpacity * 100)}%</span>
          </div>
          <input id="lpOpacitySlider" type="range" min="20" max="100" value="${Math.round(town.editOpacity * 100)}" class="w-full h-1.5 bg-indigoCard rounded-lg cursor-pointer" />
        </div>
        <div>
          <div class="flex justify-between text-[10px] text-white/80 mb-0.5">
            <span>${esc(bridge.t('map.edgeFeather'))}</span>
            <span id="lpFeatherVal" class="font-bold text-white">${Math.round(town.edgeFeather * 100)}%</span>
          </div>
          <input id="lpFeatherSlider" type="range" min="0" max="35" value="${Math.round(town.edgeFeather * 100)}" class="w-full h-1.5 bg-indigoCard rounded-lg cursor-pointer" />
        </div>
        <div>
          <div class="flex justify-between text-[10px] text-white/80 mb-0.5">
            <span>${esc(bridge.t('map.revealZoom'))}</span>
            <span id="lpRevealVal" class="font-bold text-white">${town.revealThreshold > 0 ? town.revealThreshold + 'px' : esc(bridge.t('map.revealAuto'))}</span>
          </div>
          <input id="lpRevealSlider" type="range" min="0" max="420" step="10" value="${Math.round(town.revealThreshold || 0)}" class="w-full h-1.5 bg-indigoCard rounded-lg cursor-pointer" />
        </div>
        <div class="flex items-center justify-between gap-2">
          <div class="text-[10px] text-white/80">${esc(bridge.t('map.rotation'))}: <strong id="lpRotVal" class="text-white">${Math.round(town.rotation || 0)}°</strong></div>
          <button type="button" id="lpResetRot" class="indigo-control px-2 py-1 rounded-md text-[10px] font-semibold">${esc(bridge.t('map.resetRotation'))}</button>
        </div>
        <div class="grid grid-cols-2 gap-1.5">
          <button type="button" id="lpSendBack" class="indigo-control py-1.5 rounded-lg text-[10px] font-semibold">${esc(bridge.t('map.sendBack'))}</button>
          <button type="button" id="lpBringFwd" class="indigo-control py-1.5 rounded-lg text-[10px] font-semibold">${esc(bridge.t('map.bringForward'))}</button>
        </div>
        <div class="grid grid-cols-2 gap-1.5 pt-1 border-t border-white/15">
          <button type="button" id="lpReplaceImg" class="indigo-control py-1.5 rounded-lg text-[10px] font-semibold">${esc(bridge.t('map.replaceImage'))}</button>
          <button type="button" id="lpDeleteTown" class="indigo-control py-1.5 rounded-lg text-[10px] font-semibold text-[#ff6b9d]">${esc(bridge.t('map.deleteTown'))}</button>
        </div>
      </div>`;

    panel.classList.remove('hidden');

    panel.querySelector('#lpCloseBtn').addEventListener('click', () => {
      ui.selectedTownId = null;
      panel.classList.add('hidden');
      requestRender();
    });
    panel.querySelector('#lpNameInput').addEventListener('input', (e) => {
      town.name = e.target.value.slice(0, 48);
      town.updatedAt = Date.now();
      renderTownSwitcher();
      bridge.saveToStorage({ sync: true, delayMs: DEBOUNCE_EDIT_MS });
      requestRender();
    });
    panel.querySelector('#lpLinkedPlaceSelect').addEventListener('change', (e) => {
      town.linkedPlaceNodeId = e.target.value || '';
      town.updatedAt = Date.now();
      bridge.saveToStorage({ sync: true, delayMs: DEBOUNCE_STRUCTURAL_MS });
      renderBlueprintDrawer();
      renderTownSwitcher();
      requestRender();
    });
    panel.querySelector('#lpOpacitySlider').addEventListener('input', (e) => {
      town.editOpacity = Number(e.target.value) / 100;
      panel.querySelector('#lpOpacityVal').textContent = `${e.target.value}%`;
      town.updatedAt = Date.now();
      bridge.saveToStorage({ sync: true, delayMs: DEBOUNCE_EDIT_MS });
      requestRender();
    });
    panel.querySelector('#lpFeatherSlider').addEventListener('input', (e) => {
      town.edgeFeather = Number(e.target.value) / 100;
      panel.querySelector('#lpFeatherVal').textContent = `${e.target.value}%`;
      town.updatedAt = Date.now();
      bridge.saveToStorage({ sync: true, delayMs: DEBOUNCE_EDIT_MS });
      requestRender();
    });
    panel.querySelector('#lpRevealSlider').addEventListener('input', (e) => {
      const val = Number(e.target.value) || 0;
      town.revealThreshold = val;
      panel.querySelector('#lpRevealVal').textContent = val > 0 ? `${val}px` : bridge.t('map.revealAuto');
      town.updatedAt = Date.now();
      bridge.saveToStorage({ sync: true, delayMs: DEBOUNCE_EDIT_MS });
      requestRender();
    });
    panel.querySelector('#lpResetRot').addEventListener('click', () => {
      town.rotation = 0;
      panel.querySelector('#lpRotVal').textContent = '0°';
      town.updatedAt = Date.now();
      bridge.saveToStorage({ sync: true, delayMs: DEBOUNCE_STRUCTURAL_MS });
      requestRender();
    });
    panel.querySelector('#lpBringFwd').addEventListener('click', () => {
      const maxZ = ms.towns.reduce((m, t) => Math.max(m, t.zIndex || 0), 0);
      town.zIndex = maxZ + 1;
      town.updatedAt = Date.now();
      bridge.saveToStorage({ sync: true, delayMs: DEBOUNCE_STRUCTURAL_MS });
      requestRender();
    });
    panel.querySelector('#lpSendBack').addEventListener('click', () => {
      const minZ = ms.towns.reduce((m, t) => Math.min(m, t.zIndex || 0), 0);
      town.zIndex = minZ - 1;
      town.updatedAt = Date.now();
      bridge.saveToStorage({ sync: true, delayMs: DEBOUNCE_STRUCTURAL_MS });
      requestRender();
    });
    panel.querySelector('#lpReplaceImg').addEventListener('click', () => {
      openAssetModal({ kind: 'replace-town', townId: town.id });
    });
    panel.querySelector('#lpDeleteTown').addEventListener('click', () => {
      bridge.showConfirmDialog(
        bridge.t('map.deleteTownConfirmTitle'),
        bridge.t('map.deleteTownConfirmMsg', { name: town.name }),
        () => deleteTownPreservingPins(town.id)
      );
    });
  }

  function renderSearchDropdown() {
    const box = document.getElementById('mapSearchResults');
    if (!box) return;
    const q = (bridge.getState().searchQuery || '').trim();
    if (!ui.active || !q) {
      box.classList.add('hidden');
      box.innerHTML = '';
      return;
    }
    const matches = bridge.getState().nodes.filter(n => bridge.nodeMatchesFilters(n)).slice(0, 8);
    if (matches.length === 0) {
      box.classList.add('hidden');
      return;
    }
    const pinnedSet = new Set(getMapState().pins.map(p => p.nodeId));
    box.innerHTML = `
      <div class="text-[10px] font-bold uppercase tracking-wider text-white/60 px-2.5 pt-2 pb-1">${bridge.escapeHtml(bridge.t('map.searchMatches'))}</div>
      ${matches.map(n => {
        const pinned = pinnedSet.has(n.id);
        return `
          <button type="button" data-ms-jump="${bridge.escapeAttr(n.id)}" class="w-full px-2.5 py-1.5 hover:bg-indigoHover flex items-center justify-between gap-2 text-left text-xs text-white transition">
            <span class="flex items-center gap-2 min-w-0">
              <span class="w-2 h-2 rounded-full shrink-0" style="background:${bridge.getCategoryColor(n.category)}"></span>
              <span class="font-semibold truncate">${bridge.escapeHtml(n.name)}</span>
            </span>
            <span class="text-[10px] font-semibold shrink-0 ${pinned ? 'text-[#00d285]' : 'text-[#ffb703]'}">${bridge.escapeHtml(bridge.t(pinned ? 'map.locate' : 'map.placeOnMap'))}</span>
          </button>`;
      }).join('')}`;
    box.classList.remove('hidden');
    box.querySelectorAll('[data-ms-jump]').forEach(btn => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-ms-jump');
        box.classList.add('hidden');
        locateNodeOnMap(id);
      });
    });
  }

  // ---------------------------------------------------------------------------
  // 10. Map Asset Upload / URL Modal
  // ---------------------------------------------------------------------------
  function openAssetModal(context) {
    ui.modalContext = context;
    ui.modalTab = 'upload';
    ui.modalFile = null;

    const modal = document.getElementById('mapAssetModal');
    const title = document.getElementById('mapAssetModalTitle');
    const errBox = document.getElementById('mapAssetErrorBox');
    const townRow = document.getElementById('mapAssetTownNameRow');
    const townNameInput = document.getElementById('mapAssetTownNameInput');
    const urlInput = document.getElementById('mapAssetUrlInput');
    const fileInput = document.getElementById('mapAssetFileInput');
    const fileMeta = document.getElementById('mapAssetFileMeta');
    const previewWrap = document.getElementById('mapAssetPreviewWrap');
    const optCheck = document.getElementById('mapAssetOptimizeCheck');

    errBox.classList.add('hidden');
    previewWrap.classList.add('hidden');
    fileInput.value = '';
    urlInput.value = '';
    fileMeta.textContent = '';
    if (optCheck) optCheck.checked = true;

    if (context.kind === 'world') {
      title.textContent = bridge.t('map.modalWorldTitle');
      townRow.classList.add('hidden');
    } else if (context.kind === 'town') {
      title.textContent = bridge.t('map.modalTownTitle');
      townRow.classList.remove('hidden');
      townNameInput.value = '';
    } else {
      title.textContent = bridge.t('map.modalReplaceTitle');
      townRow.classList.add('hidden');
    }

    syncModalTabs();
    modal.classList.remove('hidden');
  }

  function syncModalTabs() {
    const isUp = ui.modalTab === 'upload';
    document.getElementById('tabMapAssetUpload').className = isUp
      ? 'flex-1 py-1.5 rounded-lg text-xs font-bold indigo-control-active'
      : 'flex-1 py-1.5 rounded-lg text-xs font-semibold text-white/75 hover:text-white';
    document.getElementById('tabMapAssetUrl').className = !isUp
      ? 'flex-1 py-1.5 rounded-lg text-xs font-bold indigo-control-active'
      : 'flex-1 py-1.5 rounded-lg text-xs font-semibold text-white/75 hover:text-white';
    document.getElementById('boxMapAssetUpload').classList.toggle('hidden', !isUp);
    document.getElementById('boxMapAssetUrl').classList.toggle('hidden', isUp);
  }

  function closeAssetModal() {
    document.getElementById('mapAssetModal').classList.add('hidden');
    ui.modalContext = null;
    ui.modalFile = null;
  }

  async function applyAssetModal() {
    const ctxModal = ui.modalContext;
    if (!ctxModal) return;
    const errBox = document.getElementById('mapAssetErrorBox');
    const applyBtn = document.getElementById('btnApplyMapAssetModal');
    errBox.classList.add('hidden');

    const showErr = (msg) => {
      errBox.textContent = msg;
      errBox.classList.remove('hidden');
    };

    applyBtn.disabled = true;
    const origText = applyBtn.textContent;
    applyBtn.textContent = bridge.t('map.uploading');

    try {
      let asset;
      if (ui.modalTab === 'upload') {
        if (!ui.modalFile) {
          showErr(bridge.t('map.chooseImage'));
          return;
        }
        const optimize = Boolean(document.getElementById('mapAssetOptimizeCheck').checked);
        asset = await uploadMapImage(ui.modalFile, !optimize);
      } else {
        const rawUrl = document.getElementById('mapAssetUrlInput').value.trim();
        if (!isSafeHttpUrl(rawUrl)) {
          showErr(bridge.t('map.invalidUrl'));
          return;
        }
        const dims = await new Promise((resolve, reject) => {
          const img = new Image();
          img.referrerPolicy = 'no-referrer';
          img.onload = () => resolve({ width: img.naturalWidth || 1600, height: img.naturalHeight || 1000 });
          img.onerror = () => reject(new Error(bridge.t('toast.imgLoadError')));
          img.src = rawUrl;
        });
        asset = { assetType: 'url', assetId: '', url: rawUrl, width: dims.width, height: dims.height };
      }

      const ms = getMapState();
      const now = Date.now();
      if (ctxModal.kind === 'world' || ctxModal.kind === 'replace-world') {
        const oldType = ms.world.assetType;
        const oldId = ms.world.assetId;
        ms.world = {
          assetType: asset.assetType,
          assetId: asset.assetId,
          url: asset.url,
          width: asset.width,
          height: asset.height,
          updatedAt: now
        };
        if (oldId && (oldType !== asset.assetType || oldId !== asset.assetId)) {
          cleanupUnreferencedAsset(oldType, oldId);
        }
        bridge.saveToStorage({ sync: true, delayMs: DEBOUNCE_STRUCTURAL_MS });
        bridge.showToast(bridge.t('map.worldUpdatedToast'));
        closeAssetModal();
        fitWorld(false);
        refreshAllUi();
        requestRender();
      } else if (ctxModal.kind === 'town') {
        const rawName = document.getElementById('mapAssetTownNameInput').value.trim();
        const defaultName = ui.modalFile ? ui.modalFile.name.replace(/\.[^/.]+$/, '').slice(0, 48) : 'New Town';
        const name = (rawName || defaultName || 'New Town').slice(0, 48);
        const wd = getWorldDims();
        const rect = canvas.getBoundingClientRect();
        const centerW = screenToWorld(rect.left + rect.width * 0.5, rect.top + rect.height * 0.5);
        const aspect = asset.height / Math.max(1, asset.width);
        const width = 0.24;
        const maxZ = ms.towns.reduce((m, t) => Math.max(m, t.zIndex || 0), 0);

        const newTown = {
          id: makeId('t'),
          name,
          linkedPlaceNodeId: '',
          assetType: asset.assetType,
          assetId: asset.assetId,
          url: asset.url,
          imgWidth: asset.width,
          imgHeight: asset.height,
          x: clamp(centerW.x / wd.w, 0.08, 0.92),
          y: clamp(centerW.y / wd.h, 0.08, 0.92),
          width,
          height: clamp(width * aspect, 0.02, 1.5),
          rotation: 0,
          editOpacity: 0.85,
          edgeFeather: 0.12,
          revealThreshold: 0,
          zIndex: maxZ + 1,
          updatedAt: now
        };
        ms.towns.push(newTown);
        ui.mode = 'edit';
        ui.selectedTownId = newTown.id;
        bridge.saveToStorage({ sync: true, delayMs: DEBOUNCE_STRUCTURAL_MS });
        bridge.showToast(bridge.t('map.townAddedToast', { name: newTown.name }));
        closeAssetModal();
        refreshAllUi();
        requestRender();
      } else if (ctxModal.kind === 'replace-town') {
        const town = ms.towns.find(t => t.id === ctxModal.townId);
        if (town) {
          const oldType = town.assetType;
          const oldId = town.assetId;
          town.assetType = asset.assetType;
          town.assetId = asset.assetId;
          town.url = asset.url;
          town.imgWidth = asset.width;
          town.imgHeight = asset.height;
          town.height = clamp(town.width * (asset.height / Math.max(1, asset.width)), 0.015, 2.0);
          town.updatedAt = now;
          for (const k of featherCache.keys()) {
            if (k.startsWith(`${town.id}|`)) featherCache.delete(k);
          }
          if (oldId && (oldType !== asset.assetType || oldId !== asset.assetId)) {
            cleanupUnreferencedAsset(oldType, oldId);
          }
          bridge.saveToStorage({ sync: true, delayMs: DEBOUNCE_STRUCTURAL_MS });
          refreshAllUi();
          requestRender();
        }
        closeAssetModal();
      }
    } catch (err) {
      if (err && err.code === 'FILE_TOO_LARGE') {
        showErr(bridge.t('map.fileTooLarge'));
      } else {
        showErr(err && err.message ? err.message : bridge.t('map.uploadFailed'));
      }
    } finally {
      applyBtn.disabled = false;
      applyBtn.textContent = origText;
    }
  }

  function bindUiEvents() {
    document.getElementById('btnMapModePlay')?.addEventListener('click', () => {
      ui.mode = 'play';
      ui.selectedTownId = null;
      refreshAllUi();
      requestRender();
    });
    document.getElementById('btnMapModeEdit')?.addEventListener('click', () => {
      ui.mode = 'edit';
      ui.movePins = false;
      ui.selectedPinId = null;
      exitPlacementMode();
      refreshAllUi();
      requestRender();
    });
    document.getElementById('btnMapMovePins')?.addEventListener('click', () => {
      ui.movePins = !ui.movePins;
      updateToolbarState();
    });
    document.getElementById('btnMapShowLinks')?.addEventListener('click', () => {
      ui.showAllLinks = !ui.showAllLinks;
      updateToolbarState();
      requestRender();
    });
    document.getElementById('btnMapNewPin')?.addEventListener('click', enterNewPinMode);
    document.getElementById('btnMapBlueprintToggle')?.addEventListener('click', () => {
      ui.blueprintOpen = !ui.blueprintOpen;
      updateToolbarState();
      renderBlueprintDrawer();
    });
    document.getElementById('btnCloseMapBlueprint')?.addEventListener('click', () => {
      ui.blueprintOpen = false;
      updateToolbarState();
      renderBlueprintDrawer();
    });
    document.getElementById('tabBpUnplaced')?.addEventListener('click', () => {
      ui.blueprintTab = 'unplaced';
      renderBlueprintDrawer();
    });
    document.getElementById('tabBpPlaced')?.addEventListener('click', () => {
      ui.blueprintTab = 'placed';
      renderBlueprintDrawer();
    });
    document.getElementById('btnCancelMapPlacement')?.addEventListener('click', exitPlacementMode);

    document.getElementById('mapTownSwitcher')?.addEventListener('change', (e) => {
      const val = e.target.value;
      if (val === 'world') {
        ui.selectedTownId = null;
        fitWorld(false);
        renderLayerPanel();
      } else {
        if (ui.mode === 'edit') {
          ui.selectedTownId = val;
          renderLayerPanel();
        }
        flyToTown(val);
      }
    });

    document.getElementById('btnMapAddWorld')?.addEventListener('click', () => openAssetModal({ kind: 'world' }));
    document.getElementById('btnMapEmptySetWorld')?.addEventListener('click', () => openAssetModal({ kind: 'world' }));
    document.getElementById('btnMapAddTown')?.addEventListener('click', () => openAssetModal({ kind: 'town' }));
    document.getElementById('btnMapWorldSettingsBtn')?.addEventListener('click', () => {
      const ms = getMapState();
      if (ms.world.assetType === 'none') {
        openAssetModal({ kind: 'world' });
        return;
      }
      bridge.showConfirmDialog(
        bridge.t('map.removeWorldConfirmTitle'),
        bridge.t('map.removeWorldConfirmMsg'),
        () => {
          const oldType = ms.world.assetType;
          const oldId = ms.world.assetId;
          ms.world = { ...createEmptyMapState().world, updatedAt: Date.now() };
          cleanupUnreferencedAsset(oldType, oldId);
          bridge.saveToStorage({ sync: true, delayMs: DEBOUNCE_STRUCTURAL_MS });
          refreshAllUi();
          requestRender();
        }
      );
    });

    document.getElementById('btnMapZoomIn')?.addEventListener('click', () => zoomBy(1.28));
    document.getElementById('btnMapZoomOut')?.addEventListener('click', () => zoomBy(0.78));
    document.getElementById('btnMapZoomFit')?.addEventListener('click', () => fitWorld(false));

    // Asset Modal bindings
    document.getElementById('btnCloseMapAssetModal')?.addEventListener('click', closeAssetModal);
    document.getElementById('btnCancelMapAssetModal')?.addEventListener('click', closeAssetModal);
    document.getElementById('tabMapAssetUpload')?.addEventListener('click', () => { ui.modalTab = 'upload'; syncModalTabs(); });
    document.getElementById('tabMapAssetUrl')?.addEventListener('click', () => { ui.modalTab = 'url'; syncModalTabs(); });
    document.getElementById('btnApplyMapAssetModal')?.addEventListener('click', applyAssetModal);

    const handleModalFileSelected = (f) => {
      if (!f) return;
      ui.modalFile = f;
      const mb = (f.size / (1024 * 1024)).toFixed(2);
      document.getElementById('mapAssetFileMeta').textContent = `${f.name} (${mb} MB)`;
      const prevUrl = URL.createObjectURL(f);
      const prevImg = document.getElementById('mapAssetPreviewImg');
      prevImg.onload = () => URL.revokeObjectURL(prevUrl);
      prevImg.src = prevUrl;
      document.getElementById('mapAssetPreviewWrap').classList.remove('hidden');
      document.getElementById('mapAssetPreviewErr').classList.add('hidden');
    };

    const fileInput = document.getElementById('mapAssetFileInput');
    fileInput?.addEventListener('change', (e) => {
      handleModalFileSelected(e.target.files && e.target.files[0]);
    });

    const dropZone = document.getElementById('mapAssetDropZone');
    dropZone?.addEventListener('dragover', (e) => {
      e.preventDefault();
      dropZone.classList.add('border-white');
    });
    dropZone?.addEventListener('dragleave', () => {
      dropZone.classList.remove('border-white');
    });
    dropZone?.addEventListener('drop', (e) => {
      e.preventDefault();
      dropZone.classList.remove('border-white');
      const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (f) handleModalFileSelected(f);
    });

    document.getElementById('mapAssetUrlInput')?.addEventListener('input', (e) => {
      const raw = e.target.value.trim();
      const wrap = document.getElementById('mapAssetPreviewWrap');
      const img = document.getElementById('mapAssetPreviewImg');
      const err = document.getElementById('mapAssetPreviewErr');
      if (!isSafeHttpUrl(raw)) {
        wrap.classList.add('hidden');
        return;
      }
      img.referrerPolicy = 'no-referrer';
      img.onload = () => { wrap.classList.remove('hidden'); err.classList.add('hidden'); };
      img.onerror = () => { wrap.classList.remove('hidden'); err.classList.remove('hidden'); };
      img.src = raw;
    });

    // Escape key handling when Map is active
    window.addEventListener('keydown', (e) => {
      if (!ui.active || e.key !== 'Escape') return;
      const modal = document.getElementById('mapAssetModal');
      if (modal && !modal.classList.contains('hidden')) {
        closeAssetModal();
        return;
      }
      if (ui.placingNodeId || ui.armedNewPin) {
        exitPlacementMode();
        return;
      }
      if (ui.selectedPinId) {
        ui.selectedPinId = null;
        renderQuickCard();
        requestRender();
      }
    });
  }

  function refreshAllUi(forceLayerRebuild = false) {
    if (!ui.initialized) return;
    updateToolbarState();
    renderTownSwitcher();
    renderBlueprintDrawer();
    renderQuickCard();
    renderLayerPanel(forceLayerRebuild);
    renderSearchDropdown();
  }

  function locateNodeOnMap(nodeId) {
    const pins = getPinsForNode(nodeId);
    if (pins.length === 0) {
      const node = getNodeById(nodeId);
      ui.blueprintOpen = true;
      ui.blueprintTab = 'unplaced';
      refreshAllUi();
      if (node) bridge.showToast(bridge.t('map.notPlacedYet', { name: node.name }));
      return false;
    }
    flyToPin(pins[0].id);
    return true;
  }

  // ---------------------------------------------------------------------------
  // 11. Public API
  // ---------------------------------------------------------------------------
  window.D1_MAP = {
    createEmptyMapState,
    sanitizeMapState,
    serializeMapState,
    mergeMapStates,

    init(bridgeApi) {
      bridge = bridgeApi;
      canvas = document.getElementById('mapCanvas');
      ctx = canvas ? canvas.getContext('2d') : null;
      if (!canvas || !ctx) return;
      ui.initialized = true;
      bindCanvasEvents();
      bindUiEvents();
      setupToolbarKeyboardFallback();
      refreshAllUi();
    },

    activate() {
      ui.active = true;
      refreshAllUi();
      if (!ui.hasFittedOnce) {
        requestAnimationFrame(() => fitWorld(true));
      } else {
        requestRender();
      }
    },

    deactivate() {
      ui.active = false;
      exitPlacementMode();
      document.getElementById('mapQuickCard')?.classList.add('hidden');
      document.getElementById('mapSearchResults')?.classList.add('hidden');
    },

    renderFrame(now) {
      renderFrame(now);
    },

    onStateUpdated() {
      if (!ui.initialized) return;
      refreshAllUi();
      requestRender();
    },

    onFiltersChanged() {
      if (!ui.initialized) return;
      renderBlueprintDrawer();
      renderSearchDropdown();
      requestRender();
    },

    onLangChange() {
      if (!ui.initialized) return;
      refreshAllUi(true);
      requestRender();
    },

    onResize() {
      if (!ui.active) return;
      requestRender();
      positionQuickCard();
    },

    handleNewNodePinned(nodeId, target) {
      if (!nodeId || !target) return;
      addPin(nodeId, target);
      if (ui.active) renderQuickCard();
    },

    locateNodeOnMap,

    isDragging() {
      return Boolean(ui.draggingPinId || ui.draggingTownState);
    },

    preserveActiveDrag(mergedMap) {
      if (!mergedMap) return;
      const cur = getMapState();
      if (ui.draggingTownState) {
        const dt = ui.draggingTownState;
        const localT = cur.towns.find(t => t.id === dt.townId);
        const mergedT = mergedMap.towns.find(t => t.id === dt.townId);
        if (localT && mergedT) {
          mergedT.x = localT.x;
          mergedT.y = localT.y;
          mergedT.width = localT.width;
          mergedT.height = localT.height;
          mergedT.rotation = localT.rotation;
        }
      }
    },

    getNodePinCount(nodeId) {
      return getPinsForNode(nodeId).length;
    }
  };
})();
