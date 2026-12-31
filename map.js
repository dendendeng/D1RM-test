// map.js - Standalone zero-build Interactive World & Town Map engine for D壹
(function () {
  'use strict';

  const WORLD_BASE_W = 2000;
  const DEFAULT_WORLD_W = 1600;
  const DEFAULT_WORLD_H = 1000;
  const MAX_OPTIMIZE_DIM = 4096;
  const MAX_UPLOAD_BYTES = 15 * 1024 * 1024;
  const MAX_FEATHER_BAKE_DIM = 2048;
  const MAX_EDGE_FEATHER = 0.80;
  const MAX_EDGE_CROP_SIDE = 0.45;
  const MAX_EDGE_CROP_AXIS_SUM = 0.85;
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

  function sanitizeCrop(raw) {
    const num = (val, fallback) => (Number.isFinite(Number(val)) ? Number(val) : fallback);
    const x = clamp(num(raw && raw.x, 0), -1, 1);
    const y = clamp(num(raw && raw.y, 0), -1, 1);
    const zoom = clamp(num(raw && raw.zoom, 1), 1, 3);
    return {
      x: Math.round(x * 1000) / 1000,
      y: Math.round(y * 1000) / 1000,
      zoom: Math.round(zoom * 1000) / 1000
    };
  }

  function sanitizeEdgeCrop(raw) {
    const num = val => (Number.isFinite(Number(val)) ? Number(val) : 0);
    let top = clamp(num(raw && raw.top), 0, MAX_EDGE_CROP_SIDE);
    let bottom = clamp(num(raw && raw.bottom), 0, MAX_EDGE_CROP_SIDE);
    let left = clamp(num(raw && raw.left), 0, MAX_EDGE_CROP_SIDE);
    let right = clamp(num(raw && raw.right), 0, MAX_EDGE_CROP_SIDE);
    if (top + bottom > MAX_EDGE_CROP_AXIS_SUM) {
      const s = MAX_EDGE_CROP_AXIS_SUM / (top + bottom);
      top *= s;
      bottom *= s;
    }
    if (left + right > MAX_EDGE_CROP_AXIS_SUM) {
      const s = MAX_EDGE_CROP_AXIS_SUM / (left + right);
      left *= s;
      right *= s;
    }
    top = Math.round(top * 1000) / 1000;
    bottom = Math.round(bottom * 1000) / 1000;
    left = Math.round(left * 1000) / 1000;
    right = Math.round(right * 1000) / 1000;
    if (top + bottom > MAX_EDGE_CROP_AXIS_SUM) {
      const excess = Math.round((top + bottom - MAX_EDGE_CROP_AXIS_SUM) * 1000) / 1000;
      if (top >= bottom) top = Math.max(0, Math.round((top - excess) * 1000) / 1000);
      else bottom = Math.max(0, Math.round((bottom - excess) * 1000) / 1000);
    }
    if (left + right > MAX_EDGE_CROP_AXIS_SUM) {
      const excess = Math.round((left + right - MAX_EDGE_CROP_AXIS_SUM) * 1000) / 1000;
      if (left >= right) left = Math.max(0, Math.round((left - excess) * 1000) / 1000);
      else right = Math.max(0, Math.round((right - excess) * 1000) / 1000);
    }
    return { top, right, bottom, left };
  }

  function isDefaultEdgeCrop(ec) {
    if (!ec) return true;
    return !(ec.top > 0 || ec.right > 0 || ec.bottom > 0 || ec.left > 0);
  }

  function applyTownEdgeCrop(town, nextCropRaw) {
    if (!town) return;
    const oldCrop = sanitizeEdgeCrop(town.edgeCrop);
    const nextCrop = sanitizeEdgeCrop(nextCropRaw);
    const pins = getMapState().pins || [];
    const pinSnapshots = [];
    for (const p of pins) {
      if (p.layerId === town.id) {
        pinSnapshots.push({ pin: p, wpos: pinToWorld(p) });
      }
    }
    const wd = getWorldDims();
    const fullW = town.width / Math.max(0.15, 1 - oldCrop.left - oldCrop.right);
    const fullH = town.height / Math.max(0.15, 1 - oldCrop.top - oldCrop.bottom);
    town.width = clamp(fullW * (1 - nextCrop.left - nextCrop.right), 0.015, 2.0);
    town.height = clamp(fullH * (1 - nextCrop.top - nextCrop.bottom), 0.015, 2.0);
    const dlx = (((nextCrop.left - nextCrop.right) - (oldCrop.left - oldCrop.right)) * 0.5) * fullW * wd.w;
    const dly = (((nextCrop.top - nextCrop.bottom) - (oldCrop.top - oldCrop.bottom)) * 0.5) * fullH * wd.w;
    const rad = ((town.rotation || 0) * Math.PI) / 180;
    const dxWorld = dlx * Math.cos(rad) - dly * Math.sin(rad);
    const dyWorld = dlx * Math.sin(rad) + dly * Math.cos(rad);
    town.x = clamp(town.x + dxWorld / wd.w, -0.5, 1.5);
    town.y = clamp(town.y + dyWorld / wd.h, -0.5, 1.5);
    town.edgeCrop = nextCrop;
    town.updatedAt = Date.now();
    for (const snap of pinSnapshots) {
      const loc = worldToTownLocal(snap.wpos.x, snap.wpos.y, town);
      snap.pin.u = clamp01(loc.u);
      snap.pin.v = clamp01(loc.v);
      snap.pin.updatedAt = Date.now();
    }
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
      edgeFeather: clamp(Number.isFinite(Number(raw.edgeFeather)) ? Number(raw.edgeFeather) : 0.18, 0, MAX_EDGE_FEATHER),
      edgeCrop: sanitizeEdgeCrop(raw.edgeCrop),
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
      locked: Boolean(raw.locked),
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
      towns: (safe.towns || []).map(t => {
        const ec = sanitizeEdgeCrop(t.edgeCrop);
        const townOut = {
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
        };
        if (!isDefaultEdgeCrop(ec)) {
          townOut.edgeCrop = {
            top: Math.round(ec.top * 1000) / 1000,
            right: Math.round(ec.right * 1000) / 1000,
            bottom: Math.round(ec.bottom * 1000) / 1000,
            left: Math.round(ec.left * 1000) / 1000
          };
        }
        return townOut;
      }),
      pins: (safe.pins || []).map(p => ({
        id: p.id,
        nodeId: p.nodeId,
        layerId: p.layerId || 'world',
        u: Math.round(p.u * 10000) / 10000,
        v: Math.round(p.v * 10000) / 10000,
        showAtWorldZoom: Boolean(p.showAtWorldZoom),
        locked: Boolean(p.locked),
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
    blueprintOpen: false,
    blueprintTab: 'unplaced', // 'unplaced' | 'placed'
    bpCatFilter: 'all',
    toolbarCollapsed: false,
    zoomCollapsed: false,
    sidebarOpen: true,
    sidebarTab: 'missions', // 'details' | 'missions'
    overlayHidden: false,
    selectedTownId: null,
    selectedPinId: null,
    selectedClusterPinIds: [],
    selectedNodeDetailId: null,
    activeTownDetailId: null,
    autoDetectedTownId: null,
    dismissedTownDetailId: null,
    detailReturnToTownEditId: null,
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
    modalPlaceMode: 'existing', // 'existing' | 'new'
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

  function getTownDisplayName(town) {
    if (!town) return 'Town';
    if (town.linkedPlaceNodeId && bridge) {
      const placeNode = getNodeById(town.linkedPlaceNodeId);
      if (placeNode && placeNode.name) return placeNode.name;
    }
    return town.name || 'Town';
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

  function animateCameraTo(targetX, targetY, targetScale, durationMs = 360, easingMode = 'cubicOut') {
    if (prefersReducedMotion() || durationMs <= 0) {
      ui.camera.x = targetX;
      ui.camera.y = targetY;
      ui.camera.scale = targetScale;
      ui.cameraAnim = null;
      requestRender();
      return;
    }
    const rect = canvas ? canvas.getBoundingClientRect() : { width: 1000, height: 600 };
    const viewW = Math.max(1, rect.width || 1000);
    const viewH = Math.max(1, rect.height || 600);
    const fromScaleSafe = Math.max(0.0001, ui.camera.scale);
    const toScaleSafe = Math.max(0.0001, targetScale);
    ui.cameraAnim = {
      startTime: performance.now(),
      durationMs,
      easing: easingMode,
      viewW,
      viewH,
      startWX: (viewW * 0.5 - ui.camera.x) / fromScaleSafe,
      startWY: (viewH * 0.5 - ui.camera.y) / fromScaleSafe,
      endWX: (viewW * 0.5 - targetX) / toScaleSafe,
      endWY: (viewH * 0.5 - targetY) / toScaleSafe,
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
    if (a.easing === 'inOutCloud') {
      const ease = p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2;
      const panEase = 1 - Math.pow(1 - p, 2.4);
      const fromS = Math.max(0.0001, a.fromScale);
      const toS = Math.max(0.0001, a.toScale);
      const curScale = fromS * Math.pow(toS / fromS, ease);
      const curWX = a.startWX + (a.endWX - a.startWX) * panEase;
      const curWY = a.startWY + (a.endWY - a.startWY) * panEase;
      ui.camera.scale = curScale;
      ui.camera.x = a.viewW * 0.5 - curWX * curScale;
      ui.camera.y = a.viewH * 0.5 - curWY * curScale;
    } else {
      const ease = 1 - Math.pow(1 - p, 3);
      ui.camera.x = a.fromX + (a.toX - a.fromX) * ease;
      ui.camera.y = a.fromY + (a.toY - a.fromY) * ease;
      ui.camera.scale = a.fromScale + (a.toScale - a.fromScale) * ease;
    }
    if (p >= 1) ui.cameraAnim = null;
  }

  function fitWorld(instant = false) {
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    if (rect.width < 10 || rect.height < 10) return;
    ui.lastJumpedTownId = null;
    const wd = getWorldDims();
    const { minScale, maxScale } = getDynamicZoomBounds();
    const scale = clamp(Math.min(rect.width / wd.w, rect.height / wd.h) * 0.88, minScale, maxScale);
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
    const isCloudDescent = ui.mode === 'play' && (targetScale > ui.camera.scale * 1.15 || getTownReveal(town) < 0.7);
    animateCameraTo(tx, ty, targetScale, isCloudDescent ? 1350 : 460, isCloudDescent ? 'inOutCloud' : 'cubicOut');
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
    ui.selectedClusterPinIds = [];
    ui.sidebarTab = 'details';
    ui.sidebarOpen = true;
    animateCameraTo(tx, ty, targetScale, 400);
    renderRightSidebar(true);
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
    const ec = sanitizeEdgeCrop(town.edgeCrop);
    const hasCrop = !isDefaultEdgeCrop(ec);
    const feather = clamp(town.edgeFeather || 0, 0, MAX_EDGE_FEATHER);
    if (!hasCrop && feather <= 0.005) return img;
    const key = `${town.id}|${img.src}|${ec.top.toFixed(3)},${ec.right.toFixed(3)},${ec.bottom.toFixed(3)},${ec.left.toFixed(3)}|${feather.toFixed(3)}`;
    if (featherCache.has(key)) return featherCache.get(key);

    const srcW = img.naturalWidth || img.width || 1;
    const srcH = img.naturalHeight || img.height || 1;
    const sx = Math.round(ec.left * srcW);
    const sy = Math.round(ec.top * srcH);
    const sw = Math.max(2, Math.round(srcW * (1 - ec.left - ec.right)));
    const sh = Math.max(2, Math.round(srcH * (1 - ec.top - ec.bottom)));
    const scale = Math.min(1, MAX_FEATHER_BAKE_DIM / Math.max(sw, sh));
    const cw = Math.max(2, Math.round(sw * scale));
    const ch = Math.max(2, Math.round(sh * scale));

    const off = document.createElement('canvas');
    off.width = cw;
    off.height = ch;
    const octx = off.getContext('2d');
    // 1. Crop source edges first
    octx.drawImage(img, sx, sy, sw, sh, 0, 0, cw, ch);

    // 2. Apply smooth per-axis edge feathering to the cropped result
    if (feather > 0.005) {
      const edgeX = Math.max(2, feather * (cw * 0.5));
      const edgeY = Math.max(2, feather * (ch * 0.5));
      octx.globalCompositeOperation = 'destination-in';

      const addEasedIn = (grad) => {
        grad.addColorStop(0, 'rgba(0,0,0,0)');
        grad.addColorStop(0.25, 'rgba(0,0,0,0.22)');
        grad.addColorStop(0.55, 'rgba(0,0,0,0.68)');
        grad.addColorStop(0.82, 'rgba(0,0,0,0.94)');
        grad.addColorStop(1, 'rgba(0,0,0,1)');
      };
      const addEasedOut = (grad) => {
        grad.addColorStop(0, 'rgba(0,0,0,1)');
        grad.addColorStop(0.18, 'rgba(0,0,0,0.94)');
        grad.addColorStop(0.45, 'rgba(0,0,0,0.68)');
        grad.addColorStop(0.75, 'rgba(0,0,0,0.22)');
        grad.addColorStop(1, 'rgba(0,0,0,0)');
      };

      // Left edge
      let g = octx.createLinearGradient(0, 0, edgeX, 0);
      addEasedIn(g);
      octx.fillStyle = g;
      octx.fillRect(0, 0, cw, ch);

      // Right edge
      g = octx.createLinearGradient(cw - edgeX, 0, cw, 0);
      addEasedOut(g);
      octx.fillStyle = g;
      octx.fillRect(0, 0, cw, ch);

      // Top edge
      g = octx.createLinearGradient(0, 0, 0, edgeY);
      addEasedIn(g);
      octx.fillStyle = g;
      octx.fillRect(0, 0, cw, ch);

      // Bottom edge
      g = octx.createLinearGradient(0, ch - edgeY, 0, ch);
      addEasedOut(g);
      octx.fillStyle = g;
      octx.fillRect(0, 0, cw, ch);

      octx.globalCompositeOperation = 'source-over';
    }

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

  function getAssignedTownPlaceIds() {
    return new Set(getMapState().towns.map(t => t.linkedPlaceNodeId).filter(Boolean));
  }

  function getTownForPlaceNode(placeNodeId) {
    if (!placeNodeId) return null;
    return getMapState().towns.find(t => t.linkedPlaceNodeId === placeNodeId) || null;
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
      locked: false,
      updatedAt: Date.now()
    };
    ms.pins.push(pin);
    ui.selectedPinId = pin.id;
    bridge.saveToStorage({ sync: true, delayMs: DEBOUNCE_STRUCTURAL_MS });
    refreshAllUi();
    requestRender();
    return pin;
  }

  function computeTightRingOffset(idx, total, mode) {
    const angle = (idx / Math.max(1, total)) * Math.PI * 2 - Math.PI * 0.5;
    let radius = 0.032;
    if (mode === 'shop') {
      radius = idx < 6 ? 0.032 : 0.056;
    } else if (mode === 'town') {
      radius = idx < 6 ? 0.06 : 0.095;
    } else {
      radius = idx < 6 ? 0.025 : 0.042;
    }
    return { du: Math.cos(angle) * radius, dv: Math.sin(angle) * radius };
  }

  function pinLinkedEntriesNearby(anchorPlaceNodeId, townId = '') {
    const ms = getMapState();
    const pinnedIds = new Set(ms.pins.map(p => p.nodeId));
    const assignedTownPlaceIds = getAssignedTownPlaceIds();
    const linked = getLinkedNodeIds(anchorPlaceNodeId)
      .filter(nid => !pinnedIds.has(nid) && !assignedTownPlaceIds.has(nid))
      .map(getNodeById)
      .filter(Boolean);
    if (linked.length === 0) return 0;

    const placePin = ms.pins.find(p => p.nodeId === anchorPlaceNodeId);
    const town = townId ? ms.towns.find(t => t.id === townId) : ms.towns.find(t => t.linkedPlaceNodeId === anchorPlaceNodeId);
    const now = Date.now();

    linked.forEach((node, idx) => {
      let target;
      if (placePin && placePin.layerId !== 'world') {
        const off = computeTightRingOffset(idx, linked.length, 'shop');
        target = {
          layerId: placePin.layerId,
          u: clamp01(placePin.u + off.du),
          v: clamp01(placePin.v + off.dv)
        };
      } else if (town) {
        const off = computeTightRingOffset(idx, linked.length, 'town');
        target = {
          layerId: town.id,
          u: clamp01(0.5 + off.du),
          v: clamp01(0.5 + off.dv)
        };
      } else {
        const baseU = placePin ? placePin.u : 0.5;
        const baseV = placePin ? placePin.v : 0.5;
        const off = computeTightRingOffset(idx, linked.length, 'world');
        target = {
          layerId: 'world',
          u: clamp01(baseU + off.du),
          v: clamp01(baseV + off.dv)
        };
      }
      ms.pins.push({
        id: makeId('p'),
        nodeId: node.id,
        layerId: target.layerId,
        u: target.u,
        v: target.v,
        showAtWorldZoom: Boolean(node.category === 'person' && node.role === 'player'),
        locked: false,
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
    if (getAssignedTownPlaceIds().has(targetNodeId)) return null;
    const ms = getMapState();
    const placePin = ms.pins.find(p => p.nodeId === anchorPlaceNodeId);
    const town = townId ? ms.towns.find(t => t.id === townId) : ms.towns.find(t => t.linkedPlaceNodeId === anchorPlaceNodeId);
    const jitterAngle = Math.random() * Math.PI * 2;
    let target;
    if (placePin && placePin.layerId !== 'world') {
      target = {
        layerId: placePin.layerId,
        u: clamp01(placePin.u + Math.cos(jitterAngle) * 0.032),
        v: clamp01(placePin.v + Math.sin(jitterAngle) * 0.032)
      };
    } else if (town) {
      target = {
        layerId: town.id,
        u: clamp01(0.5 + Math.cos(jitterAngle) * 0.06),
        v: clamp01(0.5 + Math.sin(jitterAngle) * 0.06)
      };
    } else {
      target = {
        layerId: 'world',
        u: clamp01((placePin ? placePin.u : 0.5) + Math.cos(jitterAngle) * 0.025),
        v: clamp01((placePin ? placePin.v : 0.5) + Math.sin(jitterAngle) * 0.025)
      };
    }
    const created = addPin(targetNodeId, target);
    const n = getNodeById(targetNodeId);
    if (created && n) {
      bridge.showToast(bridge.t('map.pinnedToast', { name: n.name }));
    }
    return created;
  }

  function gatherLinkedPinsAroundPlace(placePinId) {
    const ms = getMapState();
    const placePin = ms.pins.find(p => p.id === placePinId);
    if (!placePin) return 0;
    const linkedIds = new Set(getLinkedNodeIds(placePin.nodeId));
    const movablePins = ms.pins.filter(p =>
      p.id !== placePin.id &&
      linkedIds.has(p.nodeId) &&
      !p.locked
    );
    if (movablePins.length === 0) return 0;
    const mode = placePin.layerId === 'world' ? 'world' : 'shop';
    const now = Date.now();
    movablePins.forEach((p, idx) => {
      const off = computeTightRingOffset(idx, movablePins.length, mode);
      p.layerId = placePin.layerId;
      p.u = clamp01(placePin.u + off.du);
      p.v = clamp01(placePin.v + off.dv);
      p.updatedAt = now;
    });
    bridge.saveToStorage({ sync: true, delayMs: DEBOUNCE_STRUCTURAL_MS });
    bridge.showToast(bridge.t('map.gatheredToast', { count: movablePins.length }));
    refreshAllUi(true);
    requestRender();
    return movablePins.length;
  }

  function unpin(pinId) {
    const ms = getMapState();
    const target = ms.pins.find(p => p.id === pinId);
    if (!target) return;
    const node = getNodeById(target.nodeId);
    if (ui.mode === 'play' && target.locked) {
      bridge.showToast(bridge.t('map.pinLockedToast', { name: node ? node.name : '' }));
      return;
    }
    bridge.recordDeleted(pinId);
    ms.pins = ms.pins.filter(p => p.id !== pinId);
    if (ui.selectedPinId === pinId) ui.selectedPinId = null;
    bridge.saveToStorage({ sync: true, delayMs: DEBOUNCE_STRUCTURAL_MS });
    bridge.showToast(bridge.t('map.unpinnedToast', { name: node ? node.name : '' }));
    refreshAllUi(true);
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
    refreshAllUi(true);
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

  // ---------------------------------------------------------------------------
  // 6b. Cloud Transition Sprites & Pin Clustering
  // ---------------------------------------------------------------------------
  let cloudSprites = null;
  function getCloudSprites() {
    if (cloudSprites) return cloudSprites;
    const makePuff = (seed, rCol, gCol, bCol) => {
      const c = document.createElement('canvas');
      c.width = 256;
      c.height = 256;
      const g = c.getContext('2d');
      const lobes = [
        [128, 128, 88, 0.68],
        [82 + (seed % 11), 136, 66, 0.56],
        [172 - (seed % 9), 132, 68, 0.58],
        [112, 92 + (seed % 8), 62, 0.50],
        [148, 98 - (seed % 7), 58, 0.46],
        [96, 160, 56, 0.44],
        [156, 158, 54, 0.42],
        [62, 118 + (seed % 10), 46, 0.34],
        [192, 118 - (seed % 9), 44, 0.32]
      ];
      lobes.forEach(([lx, ly, lr, alpha]) => {
        const grad = g.createRadialGradient(lx, ly, 4, lx, ly, lr);
        grad.addColorStop(0, `rgba(${rCol}, ${gCol}, ${bCol}, ${alpha})`);
        grad.addColorStop(0.45, `rgba(${rCol}, ${gCol}, ${bCol}, ${(alpha * 0.58).toFixed(3)})`);
        grad.addColorStop(0.76, `rgba(${rCol}, ${gCol}, ${bCol}, ${(alpha * 0.22).toFixed(3)})`);
        grad.addColorStop(1, `rgba(${rCol}, ${gCol}, ${bCol}, 0)`);
        g.fillStyle = grad;
        g.beginPath();
        g.arc(lx, ly, lr, 0, Math.PI * 2);
        g.fill();
      });
      return c;
    };
    cloudSprites = [
      makePuff(3, 236, 240, 255),
      makePuff(7, 206, 216, 250),
      makePuff(11, 166, 180, 235),
      makePuff(17, 120, 136, 204)
    ];
    return cloudSprites;
  }

  const CLUSTER_PRIORITY = {
    player: 60,
    place: 50,
    mission: 40,
    faction: 30,
    npc: 20,
    item: 10
  };

  function getPinClusterPriority(info) {
    if (info.isPlayer) return CLUSTER_PRIORITY.player;
    const cat = info.node && info.node.category;
    if (cat === 'place') return CLUSTER_PRIORITY.place;
    if (cat === 'mission') return CLUSTER_PRIORITY.mission;
    if (cat === 'faction') return CLUSTER_PRIORITY.faction;
    if (cat === 'item') return CLUSTER_PRIORITY.item;
    return CLUSTER_PRIORITY.npc;
  }

  function buildPlayModeClusters(pinInfos, distPx = 46) {
    const sorted = [...pinInfos].sort((a, b) => {
      const diff = getPinClusterPriority(b) - getPinClusterPriority(a);
      if (diff !== 0) return diff;
      return String(a.pin.id).localeCompare(String(b.pin.id));
    });
    const clusters = [];
    for (const info of sorted) {
      let target = null;
      let bestDist = distPx;
      for (const cl of clusters) {
        const d = Math.hypot(info.sx - cl.sx, info.sy - cl.sy);
        if (d <= bestDist) {
          bestDist = d;
          target = cl;
        }
      }
      if (target) {
        target.members.push(info);
        target.pinIds.push(info.pin.id);
        const n = target.members.length;
        target.sx = (target.sx * (n - 1) + info.sx) / n;
        target.sy = (target.sy * (n - 1) + info.sy) / n;
        target.alpha = Math.max(target.alpha, info.alpha);
        if (info.matchesFilter) target.matchesFilter = true;
      } else {
        clusters.push({
          kind: 'cluster',
          rep: info,
          members: [info],
          pinIds: [info.pin.id],
          sx: info.sx,
          sy: info.sy,
          alpha: info.alpha,
          matchesFilter: info.matchesFilter,
          radius: 28
        });
      }
    }
    return clusters.map(cl => {
      if (cl.members.length === 1) {
        return { kind: 'pin', ...cl.rep };
      }
      return cl;
    });
  }

  function zoomClusterToSeparate(memberPins) {
    if (!canvas || !Array.isArray(memberPins) || memberPins.length < 2) return;
    const wpts = memberPins.map(pinToWorld);
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    wpts.forEach(p => {
      minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x);
      minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y);
    });
    const spreadX = maxX - minX;
    const spreadY = maxY - minY;
    const { minScale, maxScale } = getDynamicZoomBounds();
    if (spreadX < 0.01 && spreadY < 0.01) return;
    if (ui.camera.scale >= maxScale * 0.92) return;

    const rect = canvas.getBoundingClientRect();
    const cxW = (minX + maxX) * 0.5;
    const cyW = (minY + maxY) * 0.5;
    const sepScale = Math.max(120 / Math.max(1, spreadX), 120 / Math.max(1, spreadY));
    const targetScale = clamp(Math.max(ui.camera.scale * 1.9, Math.min(sepScale, maxScale * 0.9)), minScale, maxScale);
    const tx = rect.width * 0.5 - cxW * targetScale;
    const ty = rect.height * 0.5 - cyW * targetScale;
    animateCameraTo(tx, ty, targetScale, 360);
  }

  function drawCroppedCirclePortrait(c, img, sx, sy, innerRadius, crop) {
    const ic = sanitizeCrop(crop);
    const sz = innerRadius * 2;
    const iw = img.naturalWidth || img.width || 1;
    const ih = img.naturalHeight || img.height || 1;
    const baseScale = Math.max(sz / iw, sz / ih);
    const dw = iw * baseScale * ic.zoom;
    const dh = ih * baseScale * ic.zoom;
    const dx = sx + ic.x * sz * 0.5 - dw * 0.5;
    const dy = sy + ic.y * sz * 0.5 - dh * 0.5;
    c.save();
    c.beginPath();
    c.arc(sx, sy, innerRadius, 0, Math.PI * 2);
    c.clip();
    c.drawImage(img, dx, dy, dw, dh);
    c.restore();
  }

  function drawWorldBorderMist(c, wd, cam, rect, maxTownReveal) {
    const worldMistVis = 1 - smoothstep(0.15, 0.72, maxTownReveal || 0);
    if (worldMistVis <= 0.01) return;
    const modeMult = ui.mode === 'edit' ? 0.42 : 1.0;
    const alphaScale = worldMistVis * modeMult;
    if (alphaScale <= 0.01) return;

    const outSpan = Math.max(wd.w, wd.h) * 0.34;
    const inSpan = Math.min(wd.w, wd.h) * 0.055;

    c.save();
    c.translate(cam.x, cam.y);
    c.scale(cam.scale, cam.scale);

    // 1. Outer twilight mist halo fading outward seamlessly from all 4 borders & corners
    const addBandStops = (g) => {
      g.addColorStop(0, `rgba(154, 172, 232, ${(0.28 * alphaScale).toFixed(3)})`);
      g.addColorStop(0.32, `rgba(74, 88, 154, ${(0.16 * alphaScale).toFixed(3)})`);
      g.addColorStop(1, 'rgba(11, 13, 43, 0)');
    };
    const fillBand = (g, x, y, w, h) => {
      addBandStops(g);
      c.fillStyle = g;
      c.fillRect(x, y, w, h);
    };
    fillBand(c.createLinearGradient(0, 0, 0, -outSpan), 0, -outSpan, wd.w, outSpan);
    fillBand(c.createLinearGradient(0, wd.h, 0, wd.h + outSpan), 0, wd.h, wd.w, outSpan);
    fillBand(c.createLinearGradient(0, 0, -outSpan, 0), -outSpan, 0, outSpan, wd.h);
    fillBand(c.createLinearGradient(wd.w, 0, wd.w + outSpan, 0), wd.w, 0, outSpan, wd.h);

    const fillCorner = (cx, cy, rx, ry) => {
      const g = c.createRadialGradient(cx, cy, 0, cx, cy, outSpan);
      addBandStops(g);
      c.fillStyle = g;
      c.fillRect(rx, ry, outSpan, outSpan);
    };
    fillCorner(0, 0, -outSpan, -outSpan);
    fillCorner(wd.w, 0, wd.w, -outSpan);
    fillCorner(0, wd.h, -outSpan, wd.h);
    fillCorner(wd.w, wd.h, wd.w, wd.h);

    // 2. Soft inward mist lip melting the hard world rectangle into surrounding clouds
    const fillLip = (g, x, y, w, h) => {
      g.addColorStop(0, `rgba(182, 198, 246, ${(0.24 * alphaScale).toFixed(3)})`);
      g.addColorStop(0.55, `rgba(120, 136, 204, ${(0.08 * alphaScale).toFixed(3)})`);
      g.addColorStop(1, 'rgba(182, 198, 246, 0)');
      c.fillStyle = g;
      c.fillRect(x, y, w, h);
    };
    fillLip(c.createLinearGradient(0, 0, 0, inSpan), 0, 0, wd.w, inSpan);
    fillLip(c.createLinearGradient(0, wd.h, 0, wd.h - inSpan), 0, wd.h - inSpan, wd.w, inSpan);
    fillLip(c.createLinearGradient(0, 0, inSpan, 0), 0, 0, inSpan, wd.h);
    fillLip(c.createLinearGradient(wd.w, 0, wd.w - inSpan, 0), wd.w - inSpan, 0, inSpan, wd.h);

    // 3. Deterministic billowing cumulus clouds hugging outer border (frustum-culled)
    const sprites = getCloudSprites();
    const baseSize = Math.min(wd.w, wd.h) * 0.44;
    const drawWorldPuff = (wx, wy, size, spriteIdx, aMult) => {
      const sHalf = size * 0.5 * cam.scale;
      const sx = wx * cam.scale + cam.x;
      const sy = wy * cam.scale + cam.y;
      if (sx + sHalf < -20 || sx - sHalf > rect.width + 20 || sy + sHalf < -20 || sy - sHalf > rect.height + 20) return;
      c.globalAlpha = clamp(aMult * alphaScale, 0, 1);
      c.drawImage(sprites[spriteIdx % sprites.length], wx - size * 0.5, wy - size * 0.5, size, size);
    };

    // Top & Bottom borders (12 overlapping puffs each + softer outer drift)
    for (let i = 0; i < 12; i++) {
      const t = i / 11;
      const x = -baseSize * 0.14 + t * (wd.w + baseSize * 0.28);
      const szT = baseSize * (0.88 + ((i * 7) % 5) * 0.09);
      const szB = baseSize * (0.88 + ((i * 11) % 5) * 0.09);
      const jT = ((i * 13) % 5 - 2) * baseSize * 0.04;
      const jB = ((i * 17) % 5 - 2) * baseSize * 0.04;
      drawWorldPuff(x + jB * 0.45, -szT * 0.18 + jT, szT, i, 0.42);
      drawWorldPuff(x - jT * 0.35, -szT * 0.52 + jT, szT * 1.28, i + 2, 0.22);
      drawWorldPuff(x + jT * 0.45, wd.h + szB * 0.18 + jB, szB, i + 1, 0.42);
      drawWorldPuff(x - jB * 0.35, wd.h + szB * 0.52 + jB, szB * 1.28, i + 3, 0.22);
    }

    // Left & Right borders (8 overlapping puffs each + softer outer drift)
    for (let i = 0; i < 8; i++) {
      const t = i / 7;
      const y = -baseSize * 0.10 + t * (wd.h + baseSize * 0.20);
      const szL = baseSize * (0.90 + ((i * 11) % 5) * 0.09);
      const szR = baseSize * (0.90 + ((i * 7) % 5) * 0.09);
      const jL = ((i * 19) % 5 - 2) * baseSize * 0.04;
      const jR = ((i * 23) % 5 - 2) * baseSize * 0.04;
      drawWorldPuff(-szL * 0.18 + jL, y + jR * 0.4, szL, i + 1, 0.42);
      drawWorldPuff(-szL * 0.52 + jL, y - jL * 0.3, szL * 1.28, i + 3, 0.22);
      drawWorldPuff(wd.w + szR * 0.18 + jR, y + jL * 0.4, szR, i + 2, 0.42);
      drawWorldPuff(wd.w + szR * 0.52 + jR, y - jR * 0.3, szR * 1.28, i, 0.22);
    }

    // 4 soft corner anchors
    const cSz = baseSize * 1.22;
    drawWorldPuff(-cSz * 0.14, -cSz * 0.14, cSz, 0, 0.48);
    drawWorldPuff(wd.w + cSz * 0.14, -cSz * 0.14, cSz, 1, 0.48);
    drawWorldPuff(-cSz * 0.14, wd.h + cSz * 0.14, cSz, 2, 0.48);
    drawWorldPuff(wd.w + cSz * 0.14, wd.h + cSz * 0.14, cSz, 3, 0.48);

    c.restore();
  }

  function drawCloudTransitionOverlay(c, rect, maxTownReveal, focusScreenX, focusScreenY, townScreenSpan) {
    if (maxTownReveal <= 0.01) return;
    const rev = clamp(maxTownReveal, 0, 1);

    // Softer twilight mist veil hiding stretched World Map pixels without going pitch-black early
    const mistAlpha = smoothstep(0.16, 0.88, rev) * 0.88;
    if (mistAlpha > 0.01) {
      c.save();
      c.fillStyle = `rgba(14, 18, 52, ${mistAlpha.toFixed(3)})`;
      c.fillRect(0, 0, rect.width, rect.height);
      c.restore();
    }

    // Luminous mid-zoom cloud-sea wash so manual mid-zoom feels cloudy instead of dark
    const cloudWashAlpha = Math.sin(rev * Math.PI) * 0.36;
    if (cloudWashAlpha > 0.01) {
      c.save();
      c.fillStyle = `rgba(182, 198, 246, ${cloudWashAlpha.toFixed(3)})`;
      c.fillRect(0, 0, rect.width, rect.height);
      c.restore();
    }

    if (prefersReducedMotion()) return;
    const sprites = getCloudSprites();
    const diag = Math.hypot(rect.width, rect.height);
    const maxDim = Math.max(rect.width, rect.height);

    // Layer 1: Dense mid-zoom cloud deck (24 puffs) parting radially around emerging town
    const midDeckAlpha = Math.pow(Math.sin(rev * Math.PI), 0.72) * 0.92;
    if (midDeckAlpha > 0.02) {
      const count = 24;
      c.save();
      for (let i = 0; i < count; i++) {
        const sprite = sprites[i % sprites.length];
        const ring = i % 3; // inner, mid, outer
        const angle = (i / count) * Math.PI * 2 + ring * 0.38;
        const baseDist = (ring === 0 ? 0.03 : (ring === 1 ? 0.14 : 0.25)) * diag + ((i * 19) % 7) * 0.012 * diag;
        const travel = smoothstep(0.0, 1.0, rev) * (0.20 + ring * 0.11 + (i % 4) * 0.04) * diag;
        const dist = baseDist + travel;
        const px = focusScreenX + Math.cos(angle) * dist;
        const py = focusScreenY + Math.sin(angle) * dist * 0.80;
        const size = (0.34 + ring * 0.09 + rev * 0.26 + (i % 3) * 0.05) * maxDim;
        c.globalAlpha = midDeckAlpha * (0.56 + (i % 3) * 0.14);
        c.drawImage(sprite, px - size * 0.5, py - size * 0.5, size, size);
      }
      c.restore();
    }

    // Layer 2: Persistent soft perimeter cloud bed (14 puffs) framing the feathered town edges
    const bedAlpha = smoothstep(0.30, 0.85, rev) * 0.56;
    if (bedAlpha > 0.02) {
      const count = 14;
      const bedRadius = Math.max((townScreenSpan || 0) * 0.52, diag * 0.28);
      c.save();
      for (let i = 0; i < count; i++) {
        const sprite = sprites[(i + 1) % sprites.length];
        const angle = (i / count) * Math.PI * 2 + 0.17;
        const wobble = 0.90 + ((i * 31) % 5) * 0.07;
        const dist = bedRadius * wobble;
        const px = focusScreenX + Math.cos(angle) * dist;
        const py = focusScreenY + Math.sin(angle) * dist * 0.86;
        const size = (0.42 + (i % 3) * 0.10) * maxDim;
        c.globalAlpha = bedAlpha * (0.52 + (i % 2) * 0.18);
        c.drawImage(sprite, px - size * 0.5, py - size * 0.5, size, size);
      }
      c.restore();
    }
  }

  function drawCloudForegroundWisps(c, rect, maxTownReveal, focusScreenX, focusScreenY) {
    if (prefersReducedMotion()) return;
    if (maxTownReveal <= 0.08 || maxTownReveal >= 0.84) return;
    const t = clamp((maxTownReveal - 0.08) / 0.76, 0, 1);
    const alpha = Math.sin(t * Math.PI) * 0.52;
    if (alpha <= 0.02) return;

    const sprites = getCloudSprites();
    const diag = Math.hypot(rect.width, rect.height);
    const maxDim = Math.max(rect.width, rect.height);
    const count = 10;
    c.save();
    for (let i = 0; i < count; i++) {
      const sprite = sprites[(i + 2) % sprites.length];
      const angle = (i / count) * Math.PI * 2 + 0.31;
      const dist = (0.04 + t * (0.42 + (i % 3) * 0.09)) * diag;
      const px = focusScreenX + Math.cos(angle) * dist;
      const py = focusScreenY + Math.sin(angle) * dist * 0.78;
      const size = (0.30 + t * 0.38 + (i % 2) * 0.08) * maxDim;
      c.globalAlpha = alpha * (0.55 + (i % 3) * 0.15);
      c.drawImage(sprite, px - size * 0.5, py - size * 0.5, size, size);
    }
    c.restore();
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
    c.lineWidth = isSelected ? 3 : (isPlayer ? 2.6 : 1.9);
    c.strokeStyle = isSelected ? '#ffffff' : (isPlayer ? '#ffd166' : '#0b0d2b');
    c.stroke();

    // Inner dark disc backing
    c.shadowBlur = 0;
    c.shadowOffsetY = 0;
    c.beginPath();
    c.arc(sx, sy, radius - 3.5, 0, Math.PI * 2);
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
    let maxTownReveal = 0;
    let cloudFocusX = rect.width * 0.5;
    let cloudFocusY = rect.height * 0.5;
    let cloudTownScreenSpan = Math.min(rect.width, rect.height) * 0.5;
    sortedTowns.forEach(t => {
      const rev = getTownReveal(t);
      townRevealMap.set(t.id, rev);
      if (ui.mode === 'play' && rev > maxTownReveal) {
        const r = getTownWorldRect(t);
        const rad = r.rad;
        const cos = Math.abs(Math.cos(rad));
        const sin = Math.abs(Math.sin(rad));
        const halfBW = (r.tw * cos + r.th * sin) * 0.5;
        const halfBH = (r.tw * sin + r.th * cos) * 0.5;
        const tlS = worldToScreen(r.cx - halfBW, r.cy - halfBH);
        const brS = worldToScreen(r.cx + halfBW, r.cy + halfBH);
        if (brS.x >= -120 && brS.y >= -120 && tlS.x <= rect.width + 120 && tlS.y <= rect.height + 120) {
          maxTownReveal = rev;
          const midS = worldToScreen(r.cx, r.cy);
          cloudFocusX = midS.x;
          cloudFocusY = midS.y;
          cloudTownScreenSpan = Math.max(brS.x - tlS.x, brS.y - tlS.y);
        }
      }
    });

    // 1. World Map Base
    ctx.save();
    ctx.translate(cam.x, cam.y);
    ctx.scale(cam.scale, cam.scale);

    // Subtle cartographic parchment/astral frame
    ctx.fillStyle = '#11153a';
    ctx.fillRect(0, 0, wd.w, wd.h);
    if (!(hasWorldAsset && ui.mode === 'play')) {
      ctx.strokeStyle = 'rgba(129, 140, 248, 0.35)';
      ctx.lineWidth = Math.max(1.5, 2 / cam.scale);
      ctx.strokeRect(0, 0, wd.w, wd.h);
    }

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
      ctx.strokeStyle = 'rgba(129, 140, 248, 0.08)';
      ctx.lineWidth = 1 / cam.scale;
      for (let gx = 200; gx < wd.w; gx += 200) {
        ctx.beginPath(); ctx.moveTo(gx, 0); ctx.lineTo(gx, wd.h); ctx.stroke();
      }
      for (let gy = 200; gy < wd.h; gy += 200) {
        ctx.beginPath(); ctx.moveTo(0, gy); ctx.lineTo(wd.w, gy); ctx.stroke();
      }
    }
    ctx.restore();

    // 1a. Misty Cloud Effect Outside the World Map Border
    if (hasWorldAsset) {
      drawWorldBorderMist(ctx, wd, cam, rect, maxTownReveal);
    }

    // 1b. Zooming Through Clouds Sea & Perimeter Cloud Bed (Play Mode only)
    if (ui.mode === 'play' && maxTownReveal > 0.01) {
      drawCloudTransitionOverlay(ctx, rect, maxTownReveal, cloudFocusX, cloudFocusY, cloudTownScreenSpan);
    }

    // 2. Town Map Overlays
    ctx.save();
    ctx.translate(cam.x, cam.y);
    ctx.scale(cam.scale, cam.scale);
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
        const drawable = getFeatheredTownCanvas(town, townRes.img);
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

    // 2b. Mid-Zoom Parting Foreground Cloud Wisps (Play Mode only, completely clear by reveal >= 0.84)
    if (ui.mode === 'play' && maxTownReveal > 0.08 && maxTownReveal < 0.84) {
      drawCloudForegroundWisps(ctx, rect, maxTownReveal, cloudFocusX, cloudFocusY);
    }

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

        [sTL, sTR, sBR, sBL].forEach(pt => {
          ctx.fillStyle = '#0b0d2b';
          ctx.strokeStyle = '#ffb703';
          ctx.lineWidth = 2.2;
          ctx.beginPath();
          ctx.rect(pt.x - 6, pt.y - 6, 12, 12);
          ctx.fill();
          ctx.stroke();
        });

        ctx.fillStyle = '#ffb703';
        ctx.strokeStyle = '#0b0d2b';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(sRot.x, sRot.y, 7, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();

        ctx.font = '700 11px Inter, sans-serif';
        const label = getTownDisplayName(selTown);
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

    // Precompute screen positions & visibility for all pins (ignoring Web category/role filters!)
    const searchQ = (bridge.getState().searchQuery || '').trim().toLowerCase();
    const visiblePinInfos = [];
    const pinById = new Map();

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
      const matchesFilter = bridge.mapNodeMatchesSearch(node);
      const info = { pin, node, sx: spos.x, sy: spos.y, alpha, isPlayer, matchesFilter };
      pinById.set(pin.id, info);
      if (alpha > 0.03) {
        visiblePinInfos.push(info);
      }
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

        const entries = getTownSummaryEntries(town).filter(n => bridge.mapNodeMatchesSearch(n));
        const counts = { person: 0, place: 0, mission: 0, faction: 0, item: 0 };
        entries.forEach(n => { if (counts[n.category] !== undefined) counts[n.category]++; });
        const catItems = Object.keys(counts)
          .filter(k => counts[k] > 0)
          .map(k => ({ cat: k, count: counts[k], color: bridge.getCategoryColor(k) }));

        ctx.save();
        ctx.globalAlpha = badgeAlpha;
        const isHov = ui.hoveredTownBadgeId === town.id;
        ctx.font = '700 12px Inter, sans-serif';
        const dispName = getTownDisplayName(town);
        const nameW = ctx.measureText(dispName).width;
        let dotsW = 0;
        catItems.forEach(() => { dotsW += 26; });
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
        ctx.fillText(dispName, spos.x, py + (catItems.length > 0 ? 15 : 14));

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

    // 6. Pins & Play-Mode Clusters (Play mode clusters within 46px when !movePins)
    const renderItems = (ui.mode === 'play' && !ui.movePins)
      ? buildPlayModeClusters(visiblePinInfos, 46)
      : visiblePinInfos.map(info => ({ kind: 'pin', ...info }));

    renderItems.sort((a, b) => {
      const score = (it) => {
        if (it.kind === 'cluster') {
          const isSelCl = ui.selectedClusterPinIds.length > 0 && it.pinIds.includes(ui.selectedClusterPinIds[0]);
          const isHovCl = ui.hoveredPinId === 'cluster:' + it.pinIds[0];
          return (isSelCl ? 100 : 0) + (isHovCl ? 80 : 0) + (it.matchesFilter ? 40 : 0) + 15;
        }
        return (it.pin.id === ui.selectedPinId ? 100 : 0) +
          (it.pin.id === ui.hoveredPinId ? 80 : 0) +
          (it.matchesFilter ? 40 : 0) +
          (it.isPlayer ? 20 : 0);
      };
      return score(a) - score(b);
    });

    ui.pinHits = [];
    for (const item of renderItems) {
      if (item.sx < -60 || item.sy < -60 || item.sx > rect.width + 60 || item.sy > rect.height + 60) continue;

      if (item.kind === 'cluster') {
        const rep = item.rep;
        const repNode = rep.node;
        const isSelected = ui.selectedClusterPinIds.length > 0 && item.pinIds.includes(ui.selectedClusterPinIds[0]);
        const isHovered = ui.hoveredPinId === 'cluster:' + item.pinIds[0];
        const color = bridge.getCategoryColor(repNode.category);
        const radius = 28;
        const effectiveAlpha = item.alpha * (item.matchesFilter ? 1 : 0.22);

        ctx.save();
        ctx.globalAlpha = effectiveAlpha;
        if (searchQ && item.matchesFilter) {
          ctx.beginPath();
          ctx.arc(item.sx, item.sy, radius + 7, 0, Math.PI * 2);
          ctx.strokeStyle = '#ffb703';
          ctx.lineWidth = 2.5;
          ctx.stroke();
        }
        drawPinShape(ctx, item.sx, item.sy, radius, color, isSelected, isHovered, rep.isPlayer);

        let drewPortrait = false;
        if (repNode.bgImage && item.alpha > 0.35) {
          const pEntry = ensurePortraitLoaded(repNode.bgImage);
          if (pEntry && pEntry.status === 'ready' && pEntry.img) {
            try {
              drawCroppedCirclePortrait(ctx, pEntry.img, item.sx, item.sy, radius - 3.5, repNode.iconCrop);
              drewPortrait = true;
            } catch (_) { drewPortrait = false; }
          }
        }
        if (!drewPortrait) {
          ctx.save();
          ctx.translate(item.sx, item.sy);
          const iconScale = (radius / 26) * 1.15;
          ctx.scale(iconScale, iconScale);
          bridge.drawCategoryIcon(ctx, repNode.category, 0, 0);
          ctx.restore();
        }

        // Top-right count badge
        const bx = item.sx + radius * 0.68;
        const by = item.sy - radius * 0.64;
        const cntStr = String(item.members.length);
        ctx.font = '800 10.5px Inter, sans-serif';
        const bw = Math.max(20, ctx.measureText(cntStr).width + 10);
        drawRoundedRect(ctx, bx - bw * 0.5, by - 9.5, bw, 19, 9.5);
        ctx.fillStyle = '#0b0d2b';
        ctx.fill();
        ctx.lineWidth = 1.8;
        ctx.strokeStyle = '#ffb703';
        ctx.stroke();
        ctx.fillStyle = '#ffd166';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(cntStr, bx, by + 0.5);

        // Bottom category dot pips (up to 5)
        const catOrder = [...new Set(item.members.map(m => m.node.category))].slice(0, 5);
        const pipGap = 8;
        const startX = item.sx - ((catOrder.length - 1) * pipGap) * 0.5;
        const pipY = item.sy + radius - 2;
        catOrder.forEach((catKey, idx) => {
          ctx.beginPath();
          ctx.arc(startX + idx * pipGap, pipY, 3.2, 0, Math.PI * 2);
          ctx.fillStyle = bridge.getCategoryColor(catKey);
          ctx.fill();
          ctx.lineWidth = 1;
          ctx.strokeStyle = '#0b0d2b';
          ctx.stroke();
        });

        ctx.restore();
        ui.pinHits.push({ kind: 'cluster', pinIds: item.pinIds, sx: item.sx, sy: item.sy, radius: radius + 7 });
        continue;
      }

      const { pin, node, sx, sy, alpha, isPlayer, matchesFilter } = item;
      const isSelected = pin.id === ui.selectedPinId;
      const isHovered = pin.id === ui.hoveredPinId;
      const color = bridge.getCategoryColor(node.category);
      const radius = isSelected ? 27 : (isPlayer ? 25 : 22);
      const effectiveAlpha = alpha * (matchesFilter ? 1 : 0.22);

      ctx.save();
      ctx.globalAlpha = effectiveAlpha;

      if (searchQ && matchesFilter) {
        ctx.beginPath();
        ctx.arc(sx, sy, radius + 7, 0, Math.PI * 2);
        ctx.strokeStyle = '#ffb703';
        ctx.lineWidth = 2.5;
        ctx.stroke();
      }

      drawPinShape(ctx, sx, sy, radius, color, isSelected, isHovered, isPlayer);

      // Show circular cropped portrait for ANY category with bgImage
      let drewPortrait = false;
      if (node.bgImage && alpha > 0.35) {
        const pEntry = ensurePortraitLoaded(node.bgImage);
        if (pEntry && pEntry.status === 'ready' && pEntry.img) {
          try {
            drawCroppedCirclePortrait(ctx, pEntry.img, sx, sy, radius - 3.5, node.iconCrop);
            drewPortrait = true;
          } catch (_) {
            drewPortrait = false;
          }
        }
      }

      if (!drewPortrait) {
        ctx.save();
        ctx.translate(sx, sy);
        const iconScale = (radius / 26) * 1.18;
        ctx.scale(iconScale, iconScale);
        bridge.drawCategoryIcon(ctx, node.category, 0, 0);
        ctx.restore();
      }

      ctx.restore();
      ui.pinHits.push({ kind: 'pin', pinId: pin.id, sx, sy, radius: radius + 6 });
    }

    // 7. Greedy Screen-Space Label Decluttering
    const labelCandidates = renderItems.filter(it =>
      it.sx > -80 && it.sx < rect.width + 80 &&
      it.sy > -60 && it.sy < rect.height + 60 &&
      it.matchesFilter && it.alpha > 0.45
    );
    const labelPriority = (it) => {
      if (it.kind === 'cluster') {
        const isSelCl = ui.selectedClusterPinIds.length > 0 && it.pinIds.includes(ui.selectedClusterPinIds[0]);
        return isSelCl ? 100 : (searchQ && it.matchesFilter ? 80 : 62);
      }
      if (it.pin.id === ui.selectedPinId) return 100;
      if (it.pin.id === ui.hoveredPinId) return 90;
      if (searchQ && it.matchesFilter) return 80;
      if (it.isPlayer) return 70;
      if (it.node.category === 'place') return 55;
      if (it.node.category === 'mission') return 45;
      return 30;
    };
    labelCandidates.sort((a, b) => labelPriority(b) - labelPriority(a));

    const placedRects = [];
    for (const it of labelCandidates) {
      const isCluster = it.kind === 'cluster';
      const isSelected = isCluster
        ? (ui.selectedClusterPinIds.length > 0 && it.pinIds.includes(ui.selectedClusterPinIds[0]))
        : (it.pin.id === ui.selectedPinId);
      const isHovered = isCluster
        ? (ui.hoveredPinId === 'cluster:' + it.pinIds[0])
        : (it.pin.id === ui.hoveredPinId);
      const node = isCluster ? it.rep.node : it.node;
      const radius = isCluster ? 28 : (isSelected ? 27 : (it.isPlayer ? 25 : 22));
      const rawLabel = isCluster ? `${node.name} +${it.members.length - 1}` : (node.name || '');

      ctx.save();
      ctx.font = '700 10.5px Inter, sans-serif';
      const maxLabelW = node.category === 'mission' ? 250 : 176;
      const maxTextW = maxLabelW - 14;
      let label = rawLabel;
      if (ctx.measureText(label).width > maxTextW) {
        while (label.length > 1 && ctx.measureText(label + '…').width > maxTextW) {
          label = label.slice(0, -1);
        }
        label = label.trimEnd() + '…';
      }
      const lw = Math.min(maxLabelW, ctx.measureText(label).width + 14);
      const lh = 19;
      const lx = it.sx - lw * 0.5;
      const ly = it.sy - radius - lh - 7;
      const box = { x: lx - 2, y: ly - 2, w: lw + 4, h: lh + 4 };

      const collides = !isSelected && !isHovered && placedRects.some(r => rectsOverlap(r, box));
      if (!collides) {
        placedRects.push(box);
        ctx.globalAlpha = it.alpha;
        drawRoundedRect(ctx, lx, ly, lw, lh, 6);
        ctx.fillStyle = isSelected ? '#2d3382' : 'rgba(11, 13, 43, 0.9)';
        ctx.fill();
        ctx.strokeStyle = isSelected ? '#ffffff' : (isCluster ? '#ffb703' : bridge.getCategoryColor(node.category));
        ctx.lineWidth = isSelected ? 1.5 : 1;
        ctx.stroke();
        ctx.fillStyle = '#ffffff';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(label, it.sx, ly + lh * 0.5 + 0.5, maxTextW);
      }
      ctx.restore();
    }

    // 8. Empty World Map Overlay sync
    const emptyEl = document.getElementById('mapEmptyOverlay');
    if (emptyEl) {
      emptyEl.classList.toggle('hidden', hasWorldAsset || ms.towns.length > 0 || ms.pins.length > 0 || ui.mode === 'edit');
    }

    // 9. Play Mode Auto-Show Town Details on zoom transition (never thrash per frame)
    if (ui.mode === 'play') {
      const zoomedTown = getZoomedInTown();
      if (zoomedTown && zoomedTown.id !== ui.autoDetectedTownId) {
        ui.autoDetectedTownId = zoomedTown.id;
        if (!ui.selectedPinId && ui.selectedClusterPinIds.length === 0 && !ui.selectedNodeDetailId && ui.dismissedTownDetailId !== zoomedTown.id) {
          ui.activeTownDetailId = zoomedTown.id;
          ui.sidebarTab = 'details';
          if (window.innerWidth >= 640) ui.sidebarOpen = true;
          renderRightSidebar(true);
        }
        renderTownSwitcher();
      } else if (!zoomedTown && ui.autoDetectedTownId) {
        ui.autoDetectedTownId = null;
        ui.dismissedTownDetailId = null;
        if (!ui.cameraAnim && ui.activeTownDetailId) {
          ui.activeTownDetailId = null;
          renderRightSidebar(true);
        }
        renderTownSwitcher();
      }
    }
  }

  // ---------------------------------------------------------------------------
  // 7. Hit-Testing Helpers
  // ---------------------------------------------------------------------------
  function hitTestPin(sx, sy) {
    for (let i = ui.pinHits.length - 1; i >= 0; i--) {
      const h = ui.pinHits[i];
      if (Math.hypot(sx - h.sx, sy - h.sy) <= h.radius) {
        return h;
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
      const hitTarget = hitTestPin(w.sx, w.sy);
      if (hitTarget && hitTarget.kind === 'pin' && (ui.mode === 'edit' || ui.movePins)) {
        const pin = getMapState().pins.find(p => p.id === hitTarget.pinId);
        if (pin) {
          if (ui.mode === 'play' && pin.locked) {
            const pNode = getNodeById(pin.nodeId);
            bridge.showToast(bridge.t('map.pinLockedToast', { name: pNode ? pNode.name : '' }));
            ui.selectedPinId = pin.id;
            ui.selectedClusterPinIds = [];
            ui.sidebarTab = 'details';
            ui.sidebarOpen = true;
            renderRightSidebar(true);
            requestRender();
            return;
          }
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
        if (!hitTarget) {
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
        return;
      }

      // Hover state update
      const nextHov = hitTestPin(w.sx, w.sy);
      const nextHovPin = nextHov ? (nextHov.kind === 'cluster' ? 'cluster:' + nextHov.pinIds[0] : nextHov.pinId) : null;
      const nextHovBadge = (!nextHovPin && ui.mode === 'play') ? hitTestTownBadge(w.sx, w.sy) : null;
      if (nextHovPin !== ui.hoveredPinId || nextHovBadge !== ui.hoveredTownBadgeId) {
        ui.hoveredPinId = nextHovPin;
        ui.hoveredTownBadgeId = nextHovBadge;
        requestRender();
      }
      if (ui.placingNodeId || ui.armedNewPin) {
        canvas.style.cursor = 'crosshair';
      } else if (nextHov || nextHovBadge) {
        canvas.style.cursor = (ui.mode === 'edit' || ui.movePins) && nextHov && nextHov.kind === 'pin' ? 'move' : 'pointer';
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
          ui.selectedClusterPinIds = [];
          ui.selectedNodeDetailId = null;
          ui.activeTownDetailId = null;
          ui.detailReturnToTownEditId = null;
          ui.sidebarTab = 'details';
          ui.sidebarOpen = true;
          bridge.showToast(bridge.t('map.pinnedToast', { name: node.name }));
          renderRightSidebar(true);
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
        ui.draggingPinId = null;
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
            if (ui.selectedPinId === pid && ui.sidebarOpen && ui.sidebarTab === 'details') {
              renderRightSidebar(true);
            }
            requestRender();
          }
          return;
        }
        ui.selectedPinId = pid;
        ui.selectedClusterPinIds = [];
        ui.selectedNodeDetailId = null;
        ui.detailReturnToTownEditId = null;
        ui.sidebarTab = 'details';
        ui.sidebarOpen = true;
        renderRightSidebar(true);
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
            renderRightSidebar();
          }
          requestRender();
        }
        return;
      }

      ui.isPanning = false;
      canvas.style.cursor = 'grab';

      if (!ui.pointerMoved) {
        const hitTarget = hitTestPin(w.sx, w.sy);
        if (hitTarget) {
          if (hitTarget.kind === 'cluster') {
            ui.selectedClusterPinIds = [...hitTarget.pinIds];
            ui.selectedPinId = null;
            ui.selectedNodeDetailId = null;
            ui.detailReturnToTownEditId = null;
            ui.sidebarTab = 'details';
            ui.sidebarOpen = true;
            renderRightSidebar(true);
            const memberPins = hitTarget.pinIds.map(pid => getMapState().pins.find(p => p.id === pid)).filter(Boolean);
            zoomClusterToSeparate(memberPins);
            requestRender();
            return;
          }
          ui.selectedPinId = hitTarget.pinId;
          ui.selectedClusterPinIds = [];
          ui.selectedNodeDetailId = null;
          ui.detailReturnToTownEditId = null;
          ui.sidebarTab = 'details';
          ui.sidebarOpen = true;
          renderRightSidebar(true);
          requestRender();
          return;
        }
        if (ui.mode === 'play') {
          const hitBadgeId = hitTestTownBadge(w.sx, w.sy);
          if (hitBadgeId) {
            ui.activeTownDetailId = hitBadgeId;
            ui.dismissedTownDetailId = null;
            ui.selectedPinId = null;
            ui.selectedClusterPinIds = [];
            ui.selectedNodeDetailId = null;
            ui.detailReturnToTownEditId = null;
            ui.sidebarTab = 'details';
            ui.sidebarOpen = true;
            flyToTown(hitBadgeId);
            renderRightSidebar(true);
            return;
          }
          const insideTown = getZoomedInTown();
          const hitTown = insideTown || (() => {
            const ht = hitTestTownBody(w.x, w.y);
            return ht && getTownReveal(ht) >= 0.55 ? ht : null;
          })();
          ui.selectedPinId = null;
          ui.selectedClusterPinIds = [];
          ui.selectedNodeDetailId = null;
          ui.detailReturnToTownEditId = null;
          if (hitTown) {
            ui.activeTownDetailId = hitTown.id;
            ui.dismissedTownDetailId = null;
            ui.sidebarTab = 'details';
          } else {
            ui.activeTownDetailId = null;
          }
          renderRightSidebar(true);
          requestRender();
          return;
        } else if (ui.mode === 'edit') {
          const hitTown = hitTestTownBody(w.x, w.y);
          ui.selectedTownId = hitTown ? hitTown.id : null;
          ui.selectedPinId = null;
          ui.selectedClusterPinIds = [];
          ui.selectedNodeDetailId = null;
          ui.detailReturnToTownEditId = null;
          if (hitTown) {
            ui.sidebarTab = 'details';
            ui.sidebarOpen = true;
          }
          renderRightSidebar(true);
          renderBlueprintDrawer();
          requestRender();
          return;
        }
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
        ui.selectedClusterPinIds = [];
        ui.sidebarTab = 'details';
        ui.sidebarOpen = true;
        bridge.showToast(bridge.t('map.pinnedToast', { name: node.name }));
        renderRightSidebar(true);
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
    setActive('btnMapNewPin', ui.armedNewPin);
    setActive('btnMapBlueprintToggle', ui.blueprintOpen);

    document.getElementById('mapToolbar')?.classList.toggle('hidden', ui.toolbarCollapsed);
    document.getElementById('btnMapToolbarShow')?.classList.toggle('hidden', !ui.toolbarCollapsed);
    document.getElementById('btnMapToolbarHide')?.setAttribute('aria-expanded', String(!ui.toolbarCollapsed));

    const zoomBtns = document.getElementById('mapZoomButtons');
    const zoomToggle = document.getElementById('btnMapZoomToggle');
    const zoomChevron = document.getElementById('mapZoomToggleChevron');
    const zoomLabel = document.getElementById('mapZoomToggleLabel');
    if (zoomBtns) zoomBtns.classList.toggle('hidden', ui.zoomCollapsed);
    if (zoomToggle) {
      zoomToggle.setAttribute('aria-expanded', String(!ui.zoomCollapsed));
      zoomToggle.setAttribute('title', bridge.t(ui.zoomCollapsed ? 'map.showZoom' : 'map.hideZoom'));
    }
    if (zoomChevron) zoomChevron.textContent = ui.zoomCollapsed ? '›' : '‹';
    if (zoomLabel) {
      zoomLabel.textContent = bridge.t('map.showZoom');
      zoomLabel.classList.toggle('hidden', !ui.zoomCollapsed);
    }

    document.getElementById('btnMapMovePins')?.classList.toggle('hidden', isEdit);
    document.getElementById('btnMapAddWorld')?.classList.toggle('hidden', !isEdit);
    document.getElementById('btnMapAddTown')?.classList.toggle('hidden', !isEdit);

    const worldBtnText = document.querySelector('#btnMapAddWorld span');
    if (worldBtnText) {
      const hasWorld = getMapState().world.assetType !== 'none';
      worldBtnText.textContent = bridge.t(hasWorld ? 'map.replaceWorldMap' : 'map.setWorldMap');
    }

    const nodes = bridge.getState().nodes;
    const pinnedSet = new Set(getMapState().pins.map(p => p.nodeId));
    const assignedTownPlaceIds = getAssignedTownPlaceIds();
    const unplacedCount = nodes.filter(n => !pinnedSet.has(n.id) && !assignedTownPlaceIds.has(n.id)).length;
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
      html += `<option value="${bridge.escapeAttr(t.id)}">${esc(getTownDisplayName(t))} (${cnt})</option>`;
    });
    sel.innerHTML = html;
    const activeTownId = ui.selectedTownId || ui.activeTownDetailId || ui.autoDetectedTownId || ui.lastJumpedTownId;
    sel.value = activeTownId && towns.some(t => t.id === activeTownId) ? activeTownId : 'world';
    sel.title = (sel.options[sel.selectedIndex] && sel.options[sel.selectedIndex].text) || bridge.t('map.jumpToTown');
  }

  function renderBlueprintDrawer() {
    const drawer = document.getElementById('mapBlueprintDrawer');
    if (!drawer) return;
    drawer.classList.toggle('hidden', !ui.blueprintOpen);
    if (!ui.blueprintOpen) return;

    document.querySelectorAll('#mapBpCatBar .bp-cat-pill').forEach(btn => {
      const cat = btn.getAttribute('data-bp-cat') || 'all';
      const active = cat === ui.bpCatFilter;
      btn.classList.toggle('indigo-control-active', active);
      btn.classList.toggle('indigo-control', !active);
    });

    const ms = getMapState();
    const nodes = bridge.getState().nodes;
    const assignedTownPlaceIds = getAssignedTownPlaceIds();
    const pinnedByNode = new Map();
    ms.pins.forEach(p => {
      if (!pinnedByNode.has(p.nodeId)) pinnedByNode.set(p.nodeId, []);
      pinnedByNode.get(p.nodeId).push(p);
    });

    const filtered = nodes.filter(n =>
      !assignedTownPlaceIds.has(n.id) &&
      bridge.mapNodeMatchesSearch(n) &&
      (ui.bpCatFilter === 'all' || n.category === ui.bpCatFilter)
    );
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
        anchorName = getTownDisplayName(tw);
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
          anchorName = getTownDisplayName(tw);
        }
      }
    }

    const unpinnedLinked = anchorPlaceId
      ? getLinkedNodeIds(anchorPlaceId).filter(id => !pinnedByNode.has(id) && !assignedTownPlaceIds.has(id)).map(getNodeById).filter(Boolean)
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
          const locs = nPins.map(p => p.layerId === 'world' ? bridge.t('map.onWorld') : (townMap.has(p.layerId) ? getTownDisplayName(townMap.get(p.layerId)) : bridge.t('map.onWorld')));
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

  // ---------------------------------------------------------------------------
  // 9b. Unified Collapsible Right-Hand Sidebar (Details | Missions)
  // ---------------------------------------------------------------------------
  function getMissionNodesSplit() {
    const allMissions = bridge.getState().nodes.filter(n => n.category === 'mission');
    const sortByName = (a, b) => (a.name || '').localeCompare(b.name || '', undefined, { sensitivity: 'base' });
    const inProgress = allMissions.filter(n => n.missionStatus !== 'completed').sort(sortByName);
    const completed = allMissions.filter(n => n.missionStatus === 'completed').sort(sortByName);
    return { inProgress, completed };
  }

  function locateMissionOnMap(missionNode) {
    if (!missionNode) return false;
    const ms = getMapState();
    const directPins = getPinsForNode(missionNode.id);
    if (directPins.length > 0) {
      flyToPin(directPins[0].id);
      return true;
    }
    const linkedIds = getLinkedNodeIds(missionNode.id);
    for (const lid of linkedIds) {
      const linkedNode = getNodeById(lid);
      if (!linkedNode || linkedNode.category !== 'place') continue;
      const town = ms.towns.find(t => t.linkedPlaceNodeId === linkedNode.id);
      if (town) {
        flyToTown(town.id);
        return true;
      }
      const placePins = getPinsForNode(linkedNode.id);
      if (placePins.length > 0) {
        flyToPin(placePins[0].id);
        return true;
      }
    }
    ui.blueprintOpen = true;
    ui.blueprintTab = 'unplaced';
    refreshAllUi();
    bridge.showToast(bridge.t('map.notPlacedYet', { name: missionNode.name }));
    return false;
  }

  function renderCroppedAvatarHtml(node, sizeClass, borderColor) {
    const escA = bridge.escapeAttr;
    const catColor = bridge.getCategoryColor(node.category);
    if (node.bgImage) {
      const ic = sanitizeCrop(node.iconCrop);
      const tf = `translate(${(ic.x * 50).toFixed(2)}%, ${(ic.y * 50).toFixed(2)}%) scale(${ic.zoom.toFixed(3)})`;
      return `<div class="${sizeClass} rounded-full overflow-hidden border-2 shrink-0 bg-indigoBg" style="border-color:${borderColor || catColor}"><img src="${escA(node.bgImage)}" alt="" class="w-full h-full object-cover pointer-events-none select-none" style="transform-origin:center center;transform:${tf}" /></div>`;
    }
    return `<div class="${sizeClass} rounded-full flex items-center justify-center border-2 shrink-0" style="background:${catColor}26;border-color:${borderColor || catColor}"><span class="w-3.5 h-3.5 rounded-full" style="background:${catColor}"></span></div>`;
  }

  function getZoomedInTown() {
    if (ui.mode !== 'play' || !canvas) return null;
    const rect = canvas.getBoundingClientRect();
    if (rect.width < 10 || rect.height < 10) return null;
    const viewCX = rect.width * 0.5;
    const viewCY = rect.height * 0.5;
    const towns = getSortedTowns();
    let best = null;
    let bestScore = -Infinity;
    for (const town of towns) {
      const rev = getTownReveal(town);
      if (rev < 0.55) continue;
      const r = getTownWorldRect(town);
      const cos = Math.abs(Math.cos(r.rad));
      const sin = Math.abs(Math.sin(r.rad));
      const halfBW = (r.tw * cos + r.th * sin) * 0.5;
      const halfBH = (r.tw * sin + r.th * cos) * 0.5;
      const tlS = worldToScreen(r.cx - halfBW, r.cy - halfBH);
      const brS = worldToScreen(r.cx + halfBW, r.cy + halfBH);
      if (brS.x < 0 || brS.y < 0 || tlS.x > rect.width || tlS.y > rect.height) continue;
      const midS = worldToScreen(r.cx, r.cy);
      const distNorm = Math.hypot(midS.x - viewCX, midS.y - viewCY) / Math.max(1, Math.hypot(rect.width, rect.height));
      const score = rev - distNorm * 0.85;
      if (score > bestScore) {
        bestScore = score;
        best = town;
      }
    }
    return best;
  }

  function syncSidebarChrome() {
    const sidebar = document.getElementById('mapRightSidebar');
    const showBtn = document.getElementById('btnMapSidebarShow');
    const wrap = document.getElementById('mapToolbarWrap');
    const detailsTab = document.getElementById('tabMapRightDetails');
    const missionsTab = document.getElementById('tabMapRightMissions');
    const badge = document.getElementById('mapMissionsActiveBadge');
    const showBadge = document.getElementById('mapSidebarShowBadge');

    const { inProgress } = getMissionNodesSplit();
    const activeCount = inProgress.length;
    if (badge) {
      badge.textContent = String(activeCount);
      badge.classList.toggle('hidden', activeCount === 0);
    }
    if (showBadge) {
      showBadge.textContent = String(activeCount);
      showBadge.classList.toggle('hidden', activeCount === 0);
    }

    if (sidebar) sidebar.classList.toggle('hidden', !ui.sidebarOpen || ui.overlayHidden);
    if (showBtn) showBtn.classList.toggle('hidden', ui.sidebarOpen || ui.overlayHidden);
    if (wrap) wrap.classList.toggle('sm:pr-[362px]', ui.sidebarOpen || ui.overlayHidden);

    if (detailsTab) {
      const isDet = ui.sidebarTab === 'details';
      detailsTab.className = isDet
        ? 'flex-1 py-1.5 px-2 rounded-lg text-[11px] font-bold indigo-control-active truncate transition'
        : 'flex-1 py-1.5 px-2 rounded-lg text-[11px] font-semibold text-white/75 hover:text-white truncate transition';
    }
    if (missionsTab) {
      const isMis = ui.sidebarTab === 'missions';
      missionsTab.className = isMis
        ? 'flex-1 py-1.5 px-2 rounded-lg text-[11px] font-bold indigo-control-active flex items-center justify-center gap-1.5 truncate transition'
        : 'flex-1 py-1.5 px-2 rounded-lg text-[11px] font-semibold text-white/75 hover:text-white flex items-center justify-center gap-1.5 truncate transition';
    }
  }

  function renderEntityDetailsIntoSidebar(body, node, opts = {}) {
    const ms = getMapState();
    const esc = bridge.escapeHtml;
    const escA = bridge.escapeAttr;
    const pin = opts.pin || null;
    const town = opts.town || (pin && pin.layerId !== 'world' ? ms.towns.find(t => t.id === pin.layerId) : null);
    const isTownView = Boolean(opts.isTownView);
    const returnToTownEditId = opts.returnToTownEditId || '';

    const catColor = bridge.getCategoryColor(node.category);
    const isPlayer = node.category === 'person' && node.role === 'player';
    const isMission = node.category === 'mission';
    const isDone = isMission && node.missionStatus === 'completed';
    const opacity = typeof node.bgOpacity === 'number' ? node.bgOpacity : 0.35;
    const cropFn = bridge.sanitizeCrop || sanitizeCrop;
    const bgCrop = cropFn(node.bgCrop);
    const bgTransform = `translate(${(bgCrop.x * 50).toFixed(2)}%, ${(bgCrop.y * 50).toFixed(2)}%) scale(${bgCrop.zoom.toFixed(3)})`;
    const locLabel = isTownView && town
      ? getTownDisplayName(town)
      : (town ? bridge.t('map.inTown', { town: getTownDisplayName(town) }) : bridge.t('map.onWorld'));
    const tags = Array.isArray(node.tags) ? node.tags.filter(Boolean) : [];

    const relatedEdges = bridge.getState().edges.filter(e => e.source === node.id || e.target === node.id);
    const pinnedIds = new Set(ms.pins.map(p => p.nodeId));
    const assignedTownPlaceIds = getAssignedTownPlaceIds();
    const currentTownPlaceId = (town && town.linkedPlaceNodeId) || '';
    const unpinnedLinkedCount = relatedEdges.filter(e => {
      const oid = e.source === node.id ? e.target : e.source;
      return !pinnedIds.has(oid) && !assignedTownPlaceIds.has(oid);
    }).length;

    const linkedHtml = `
      <div class="space-y-2 pt-1">
        <div class="flex items-center justify-between gap-2">
          <span class="text-[10.5px] font-bold uppercase tracking-wider text-white/80">${esc(bridge.t('map.linkedEntriesTitle'))} (${relatedEdges.length})</span>
          ${unpinnedLinkedCount > 0 ? `<button type="button" id="rsPinAllNearby" class="text-[10px] font-bold text-[#ffb703] hover:underline shrink-0">${esc(bridge.t('map.pinAllNearby'))}</button>` : ''}
        </div>
        ${relatedEdges.length === 0
          ? `<div class="text-xs text-white/60 bg-indigoCard/60 rounded-xl px-3 py-2 border border-white/15">${esc(bridge.t('dir.noLinks'))}</div>`
          : `<div class="space-y-1.5">
              ${relatedEdges.map(edge => {
                const isOutgoing = edge.source === node.id;
                const otherId = isOutgoing ? edge.target : edge.source;
                const other = getNodeById(otherId);
                if (!other) return '';
                const otherCatColor = bridge.getCategoryColor(other.category);
                const tone = bridge.getToneStyle(edge.tone);
                const arrow = edge.bidirectional ? '↔' : (isOutgoing ? '→' : '←');
                const isAssignedPlace = assignedTownPlaceIds.has(other.id);
                const otherTown = isAssignedPlace ? getTownForPlaceNode(other.id) : null;
                const isCurrentTownPlace = Boolean(currentTownPlaceId && other.id === currentTownPlaceId);
                const isPinned = pinnedIds.has(other.id);
                let actionHtml = '';
                if (isAssignedPlace) {
                  if (!isCurrentTownPlace && otherTown) {
                    actionHtml = `<button type="button" data-rs-locate-town="${escA(otherTown.id)}" class="text-[10px] text-[#00d285] font-semibold shrink-0 hover:underline px-1">${esc(bridge.t('map.locate'))}</button>`;
                  }
                } else if (isPinned) {
                  actionHtml = `<button type="button" data-rs-locate="${escA(other.id)}" class="text-[10px] text-[#00d285] font-semibold shrink-0 hover:underline px-1">${esc(bridge.t('map.locate'))}</button>`;
                } else {
                  actionHtml = `<button type="button" data-rs-pin-nearby="${escA(other.id)}" class="text-[10px] text-[#ffb703] font-semibold shrink-0 hover:underline px-1">${esc(bridge.t('map.pinNearby'))}</button>`;
                }
                return `
                  <div class="indigo-card rounded-xl px-2.5 py-2 flex items-center justify-between gap-2">
                    <button type="button" data-rs-open-node="${escA(other.id)}" class="flex items-center gap-2 min-w-0 flex-1 text-left group">
                      <span class="w-2.5 h-2.5 rounded-full shrink-0" style="background:${otherCatColor}"></span>
                      <div class="min-w-0 flex-1">
                        <div class="text-xs font-bold text-white group-hover:underline truncate">${esc(other.name)}</div>
                        <div class="text-[10.5px] text-white/80 flex items-center gap-1 truncate">
                          <span>${arrow}</span>
                          <span class="font-semibold" style="color:${tone.stroke}">${esc(edge.label)}</span>
                        </div>
                      </div>
                    </button>
                    ${actionHtml}
                  </div>`;
              }).join('')}
            </div>`}
      </div>`;

    const editSettingsHtml = (ui.mode === 'edit' && pin) ? `
      <div class="indigo-card rounded-xl p-2.5 space-y-2 border border-[#ffb703]/35">
        <div class="text-[10px] font-bold uppercase tracking-wider text-[#ffb703]">${esc(bridge.t('map.pinSettingsTitle'))}</div>
        <label class="flex items-start gap-2 text-[11px] text-white/90 cursor-pointer select-none">
          <input id="rsLockPinCheck" type="checkbox" ${pin.locked ? 'checked' : ''} class="mt-0.5 rounded accent-[#ffb703]" />
          <span>
            <span class="font-semibold block">${esc(bridge.t('map.lockPin'))}</span>
            <span class="text-[10px] text-white/60 block">${esc(bridge.t('map.lockPinHint'))}</span>
          </span>
        </label>
        <label class="flex items-center gap-2 text-[11px] text-white/90 cursor-pointer select-none">
          <input id="rsShowAtWorldCheck" type="checkbox" ${pin.showAtWorldZoom ? 'checked' : ''} class="rounded accent-[#ffb703]" />
          <span>${esc(bridge.t('map.showAtWorldZoom'))}</span>
        </label>
        ${node.category === 'place' ? `<button type="button" id="rsGatherLinkedBtn" class="indigo-control w-full py-1.5 rounded-lg text-[11px] font-semibold">${esc(bridge.t('map.gatherLinked'))}</button>` : ''}
      </div>` : '';

    const canUnpin = pin && (ui.mode === 'edit' || !pin.locked);
    const townPinCount = (isTownView && town) ? getTownSummaryEntries(town).length : 0;

    let secondaryFooterHtml = '';
    if (pin) {
      secondaryFooterHtml = `
        <div class="flex items-center justify-between gap-2 text-[10.5px]">
          <button type="button" id="rsAddAnotherPinBtn" class="text-white/80 hover:text-white underline">${esc(bridge.t('map.addAnotherPin'))}</button>
          ${canUnpin
            ? `<button type="button" id="rsUnpinBtn" class="text-[#ff6b9d] hover:text-[#ff3b7f] font-semibold">${esc(bridge.t('map.unpin'))}</button>`
            : `<span class="text-white/45 font-semibold">🔒 ${esc(bridge.t('map.pinLockedBadge'))}</span>`}
        </div>`;
    } else if (isTownView && town) {
      secondaryFooterHtml = `<div class="text-[10.5px] text-white/60 text-center">${esc(bridge.t('map.pinsHere', { count: townPinCount }))}</div>`;
    } else if (!assignedTownPlaceIds.has(node.id)) {
      secondaryFooterHtml = `<button type="button" id="rsPlaceThisNodeBtn" class="indigo-control w-full py-1.5 rounded-lg text-[11px] font-semibold text-[#ffb703]">${esc(bridge.t('map.placeOnMapBtn'))}</button>`;
    }

    const rolePillHtml = isPlayer
      ? `<span class="px-2 py-0.5 rounded-md bg-indigoControl/95 border border-[#ffd166]/80 text-[9.5px] font-bold uppercase tracking-wider text-[#ffd166]">${esc(bridge.t('role.playerBadge'))}</span>`
      : (node.category === 'person'
        ? `<span class="px-2 py-0.5 rounded-md bg-indigoControl/95 border border-white/45 text-[9.5px] font-bold uppercase tracking-wider text-white">${esc(bridge.t('role.npc'))}</span>`
        : (isMission
          ? `<span class="px-2 py-0.5 rounded-md ${isDone ? 'bg-[#00d285]/20 border-[#00d285] text-[#00d285]' : 'bg-[#ffb703]/20 border-[#ffb703] text-[#ffb703]'} border text-[9.5px] font-bold uppercase tracking-wider">${esc(bridge.t(isDone ? 'mission.completed' : 'mission.inProgress'))}</span>`
          : ''));

    body.innerHTML = `
      <div class="space-y-3">
        <div class="relative rounded-2xl overflow-hidden border border-white/20 bg-indigoCard min-h-[145px] flex flex-col justify-between p-3.5 shadow-lg">
          ${node.bgImage ? `<div class="absolute inset-0 overflow-hidden pointer-events-none" style="opacity:${opacity.toFixed(2)}"><img src="${escA(node.bgImage)}" alt="" class="w-full h-full object-cover pointer-events-none select-none" style="transform-origin:center center;transform:${bgTransform}" /></div>` : ''}
          <div class="absolute inset-0 bg-gradient-to-t from-[#141742] via-[#141742]/80 to-[#1b1f54]/45 pointer-events-none" style="opacity:${node.bgImage ? Math.max(0.22, 0.96 - opacity * 0.72).toFixed(2) : '1'}"></div>

          <div class="relative z-10 flex items-center justify-between gap-2">
            ${returnToTownEditId
              ? `<button type="button" id="rsBackToTownEdit" class="indigo-control px-2 py-0.5 rounded-lg text-[10px] font-semibold">${esc(bridge.t('map.backToLayerSettings'))}</button>`
              : '<span></span>'}
            <button type="button" id="rsClearSelBtn" class="indigo-control w-6 h-6 rounded-lg text-[11px] font-bold flex items-center justify-center shrink-0" aria-label="Close">✕</button>
          </div>

          <div class="relative z-10 space-y-1.5 pt-4">
            <div class="flex items-end justify-between gap-2">
              <div class="min-w-0 flex-1">
                <div class="flex items-center gap-1 mb-1 flex-wrap">
                  <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-indigoPanel/95 border border-white/20 text-[9.5px] font-bold uppercase tracking-wider text-white">
                    <span class="w-2 h-2 rounded-full" style="background:${catColor}"></span>
                    <span>${esc(bridge.getCategoryLabel(node.category))}</span>
                  </span>
                  ${rolePillHtml}
                  ${isTownView ? `<span class="px-2 py-0.5 rounded-md bg-[#00d285]/20 border border-[#00d285]/80 text-[9.5px] font-bold uppercase tracking-wider text-[#00d285]">${esc(bridge.t('map.townMapBadge'))}</span>` : ''}
                  ${pin && pin.locked ? `<span class="px-2 py-0.5 rounded-md bg-[#3b2f0b] border border-[#ffb703]/80 text-[9.5px] font-bold uppercase tracking-wider text-[#ffd166]">🔒 ${esc(bridge.t('map.pinLockedBadge'))}</span>` : ''}
                </div>
                <h4 class="font-bold text-base text-white leading-snug break-words">${esc(node.name)}</h4>
                <div class="text-[10.5px] text-white/75 truncate mt-0.5">📍 ${esc(locLabel)}</div>
              </div>
              ${node.status ? `<span class="shrink-0 px-2 py-0.5 rounded-md bg-indigoPanel/95 border border-white/20 text-[10.5px] font-semibold text-white">${esc(node.status)}</span>` : ''}
            </div>
            ${tags.length > 0 ? `<div class="flex flex-wrap gap-1 pt-0.5">${tags.map(tag => `<span class="px-1.5 py-0.5 rounded-md bg-indigoPanel/95 border border-white/20 text-[9.5px] font-semibold text-white">#${esc(tag)}</span>`).join('')}</div>` : ''}
          </div>
        </div>

        ${isMission ? `<button type="button" id="rsMissionToggleBtn" class="w-full py-1.5 rounded-xl text-xs font-bold ${isDone ? 'indigo-control' : 'bg-[#00d285]/15 hover:bg-[#00d285]/25 border border-[#00d285] text-[#00d285]'} transition">${esc(bridge.t(isDone ? 'map.markInProgress' : 'map.markComplete'))}</button>` : ''}

        <div class="indigo-card rounded-xl p-3 space-y-1">
          <div class="text-[10.5px] font-bold uppercase tracking-wider text-white/80">${esc(bridge.t('insp.notesLabel'))}</div>
          <p class="text-xs leading-relaxed whitespace-pre-wrap break-words ${node.notes && node.notes.trim() ? 'text-white/95' : 'text-white/55 italic'}">${esc(node.notes && node.notes.trim() ? node.notes : bridge.t('dir.noNotes'))}</p>
        </div>

        ${editSettingsHtml}
        ${linkedHtml}

        <div class="grid grid-cols-2 gap-1.5 pt-2 border-t border-white/15">
          <button type="button" id="rsModifyBtn" class="indigo-control-active hover:bg-indigoHover py-2 rounded-xl text-[11px] font-bold">${esc(bridge.t('insp.edit'))}</button>
          <button type="button" id="rsShowInWebBtn" class="indigo-control py-2 rounded-xl text-[11px] font-semibold">${esc(bridge.t('map.showInWeb'))}</button>
        </div>
        ${secondaryFooterHtml}
      </div>`;

    body.querySelector('#rsBackToTownEdit')?.addEventListener('click', () => {
      ui.selectedNodeDetailId = null;
      ui.selectedTownId = returnToTownEditId;
      ui.detailReturnToTownEditId = null;
      renderRightSidebar(true);
    });
    body.querySelector('#rsClearSelBtn')?.addEventListener('click', () => {
      if (pin) {
        ui.selectedPinId = null;
      } else if (isTownView && town) {
        ui.dismissedTownDetailId = town.id;
        ui.activeTownDetailId = null;
      } else {
        ui.selectedNodeDetailId = null;
        ui.detailReturnToTownEditId = null;
      }
      renderRightSidebar(true);
      requestRender();
    });
    body.querySelector('#rsMissionToggleBtn')?.addEventListener('click', () => {
      if (bridge.toggleMissionStatus) {
        bridge.toggleMissionStatus(node.id, isDone ? 'in_progress' : 'completed');
        renderRightSidebar(true);
        requestRender();
      }
    });
    body.querySelector('#rsLockPinCheck')?.addEventListener('change', (e) => {
      if (!pin) return;
      pin.locked = Boolean(e.target.checked);
      pin.updatedAt = Date.now();
      bridge.saveToStorage({ sync: true, delayMs: DEBOUNCE_STRUCTURAL_MS });
      renderRightSidebar(true);
      requestRender();
    });
    body.querySelector('#rsShowAtWorldCheck')?.addEventListener('change', (e) => {
      if (!pin) return;
      pin.showAtWorldZoom = Boolean(e.target.checked);
      pin.updatedAt = Date.now();
      bridge.saveToStorage({ sync: true, delayMs: DEBOUNCE_STRUCTURAL_MS });
      requestRender();
    });
    body.querySelector('#rsGatherLinkedBtn')?.addEventListener('click', () => {
      if (pin) gatherLinkedPinsAroundPlace(pin.id);
    });
    body.querySelector('#rsModifyBtn')?.addEventListener('click', () => {
      bridge.openFullInspector(node.id, true);
    });
    body.querySelector('#rsShowInWebBtn')?.addEventListener('click', () => {
      bridge.focusNodeInWeb(node.id);
    });
    body.querySelector('#rsAddAnotherPinBtn')?.addEventListener('click', () => {
      enterPlaceNodeMode(node.id, true);
    });
    body.querySelector('#rsPlaceThisNodeBtn')?.addEventListener('click', () => {
      enterPlaceNodeMode(node.id, false);
    });
    body.querySelector('#rsUnpinBtn')?.addEventListener('click', () => {
      if (pin) unpin(pin.id);
    });
    body.querySelector('#rsPinAllNearby')?.addEventListener('click', () => {
      pinLinkedEntriesNearby(node.id, town ? town.id : '');
      renderRightSidebar(true);
    });
    body.querySelectorAll('[data-rs-pin-nearby]').forEach(btn => {
      btn.addEventListener('click', () => {
        pinSingleLinkedNearby(node.id, btn.getAttribute('data-rs-pin-nearby'), town ? town.id : '');
        renderRightSidebar(true);
      });
    });
    body.querySelectorAll('[data-rs-locate]').forEach(btn => {
      btn.addEventListener('click', () => locateNodeOnMap(btn.getAttribute('data-rs-locate')));
    });
    body.querySelectorAll('[data-rs-locate-town]').forEach(btn => {
      btn.addEventListener('click', () => {
        const tid = btn.getAttribute('data-rs-locate-town');
        if (!tid) return;
        ui.activeTownDetailId = tid;
        ui.dismissedTownDetailId = null;
        ui.selectedPinId = null;
        ui.selectedClusterPinIds = [];
        ui.selectedNodeDetailId = null;
        ui.detailReturnToTownEditId = null;
        flyToTown(tid);
        renderRightSidebar(true);
      });
    });
    body.querySelectorAll('[data-rs-open-node]').forEach(btn => {
      btn.addEventListener('click', () => {
        const oid = btn.getAttribute('data-rs-open-node');
        if (!oid) return;
        const otherPins = getPinsForNode(oid);
        const otherTown = getTownForPlaceNode(oid);
        ui.detailReturnToTownEditId = null;
        if (otherPins.length > 0) {
          ui.selectedPinId = otherPins[0].id;
          ui.selectedClusterPinIds = [];
          ui.selectedNodeDetailId = null;
        } else if (otherTown) {
          ui.activeTownDetailId = otherTown.id;
          ui.dismissedTownDetailId = null;
          ui.selectedPinId = null;
          ui.selectedClusterPinIds = [];
          ui.selectedNodeDetailId = null;
        } else {
          ui.selectedNodeDetailId = oid;
          ui.selectedPinId = null;
          ui.selectedClusterPinIds = [];
        }
        renderRightSidebar(true);
        requestRender();
      });
    });
  }

  function renderRightSidebar(forceRebuild = false) {
    syncSidebarChrome();
    const body = document.getElementById('mapRightSidebarBody');
    if (!body || !ui.sidebarOpen || ui.overlayHidden) return;

    const ms = getMapState();
    const esc = bridge.escapeHtml;
    const escA = bridge.escapeAttr;

    if (ui.sidebarTab === 'missions') {
      body.dataset.view = 'missions';
      body.dataset.townId = '';
      body.dataset.placeSig = '';
      const { inProgress, completed } = getMissionNodesSplit();
      const cropFn = bridge.sanitizeCrop || sanitizeCrop;
      const renderMissionCard = (m, isDone) => {
        const linkedIds = getLinkedNodeIds(m.id);
        const linkedPlaces = linkedIds.map(getNodeById).filter(n => n && n.category === 'place');
        const directPins = getPinsForNode(m.id);
        const locHint = directPins.length > 0
          ? (directPins[0].layerId === 'world' ? bridge.t('map.onWorld') : getTownDisplayName(ms.towns.find(t => t.id === directPins[0].layerId)))
          : (linkedPlaces.length > 0 ? linkedPlaces[0].name : '');
        const hasBg = Boolean(m.bgImage);
        const opacity = typeof m.bgOpacity === 'number' ? m.bgOpacity : 0.35;
        const gradOpacity = Math.max(0.18, 0.92 - opacity * 0.72);
        const bgCrop = cropFn(m.bgCrop);
        const bgTransform = `translate(${(bgCrop.x * 50).toFixed(2)}%, ${(bgCrop.y * 50).toFixed(2)}%) scale(${bgCrop.zoom.toFixed(3)})`;
        const notesText = m.notes && m.notes.trim() ? m.notes.trim() : '';
        return `
          <div data-ms-card="${escA(m.id)}" class="relative rounded-2xl overflow-hidden border border-white/25 hover:border-white/60 bg-indigoCard cursor-pointer transition shadow-lg ${isDone ? 'opacity-80' : ''}">
            ${hasBg ? `<img src="${escA(m.bgImage)}" alt="" class="absolute inset-0 w-full h-full object-cover pointer-events-none select-none" style="opacity:${opacity.toFixed(2)};transform-origin:center center;transform:${bgTransform}" />` : ''}
            <div class="absolute inset-0 pointer-events-none" style="background:linear-gradient(180deg, rgba(20, 23, 66, ${(gradOpacity * 0.55).toFixed(2)}) 0%, rgba(20, 23, 66, ${(gradOpacity * 0.92).toFixed(2)}) 68%, rgba(20, 23, 66, 0.98) 100%)"></div>
            <div class="relative z-10 p-3.5 space-y-2.5 flex flex-col justify-between min-h-[152px]">
              <div class="space-y-2">
                <div class="flex items-center justify-between gap-2 flex-wrap">
                  <div class="flex items-center gap-1.5 flex-wrap">
                    <span class="px-2 py-0.5 rounded-md ${isDone ? 'bg-[#00d285]/20 border-[#00d285] text-[#00d285]' : 'bg-[#ffb703]/20 border-[#ffb703] text-[#ffb703]'} border text-[9.5px] font-bold uppercase tracking-wider">${esc(bridge.t(isDone ? 'mission.completed' : 'mission.inProgress'))}</span>
                    ${m.status ? `<span class="px-2 py-0.5 rounded-md bg-indigoPanel/90 border border-white/20 text-[9.5px] font-semibold text-white truncate max-w-[120px]">${esc(m.status)}</span>` : ''}
                  </div>
                  ${locHint ? `<span class="text-[10px] text-white/75 truncate max-w-[140px]">📍 ${esc(locHint)}</span>` : ''}
                </div>
                <h4 class="font-bold text-base text-white leading-snug break-words ${isDone ? 'line-through text-white/75' : ''}">${esc(m.name)}</h4>
                <p class="text-xs leading-relaxed whitespace-pre-wrap break-words line-clamp-4 ${notesText ? 'text-white/90' : 'text-white/55 italic'}">${esc(notesText || bridge.t('dir.noNotes'))}</p>
              </div>
              <div class="grid grid-cols-2 gap-1.5 pt-2 border-t border-white/15">
                <button type="button" data-ms-toggle-done="${escA(m.id)}" data-ms-next="${isDone ? 'in_progress' : 'completed'}" class="${isDone ? 'indigo-control' : 'bg-[#00d285]/18 hover:bg-[#00d285]/28 border border-[#00d285]/80 text-[#00d285]'} py-1.5 px-2.5 rounded-xl text-[11px] font-bold transition">${esc(bridge.t(isDone ? 'map.markInProgress' : 'map.markComplete'))}</button>
                <button type="button" data-ms-locate="${escA(m.id)}" class="indigo-control py-1.5 px-2.5 rounded-xl text-[11px] font-semibold">${esc(bridge.t('map.locate'))}</button>
              </div>
            </div>
          </div>`;
      };

      const activeHtml = inProgress.length === 0
        ? `<div class="text-xs text-white/65 bg-indigoCard/60 border border-white/15 rounded-xl p-3.5 text-center leading-relaxed">${esc(bridge.t('map.noActiveMissions'))}</div>`
        : `<div class="space-y-2.5">${inProgress.map(m => renderMissionCard(m, false)).join('')}</div>`;

      const completedHtml = completed.length > 0 ? `
        <details class="group pt-1">
          <summary class="cursor-pointer select-none text-[10.5px] font-bold uppercase tracking-wider text-white/70 hover:text-white flex items-center justify-between px-1 py-1">
            <span>${esc(bridge.t('map.missionsCompleted'))} (${completed.length})</span>
            <span class="group-open:rotate-180 transition-transform text-[9px]">▼</span>
          </summary>
          <div class="space-y-2.5 mt-2">${completed.map(m => renderMissionCard(m, true)).join('')}</div>
        </details>` : '';

      body.innerHTML = `
        <div class="flex items-center justify-between px-0.5">
          <span class="text-[10.5px] font-bold uppercase tracking-wider text-[#ffb703]">${esc(bridge.t('map.missionsInProgress'))} (${inProgress.length})</span>
        </div>
        ${activeHtml}
        ${completedHtml}`;

      body.querySelectorAll('[data-ms-card]').forEach(card => {
        card.addEventListener('click', (e) => {
          if (e.target.closest('button')) return;
          const nid = card.getAttribute('data-ms-card');
          if (!nid) return;
          const pins = getPinsForNode(nid);
          ui.detailReturnToTownEditId = null;
          ui.selectedClusterPinIds = [];
          if (pins.length > 0) {
            ui.selectedPinId = pins[0].id;
            ui.selectedNodeDetailId = null;
          } else {
            ui.selectedPinId = null;
            ui.selectedNodeDetailId = nid;
          }
          ui.sidebarTab = 'details';
          renderRightSidebar(true);
          requestRender();
        });
      });
      body.querySelectorAll('[data-ms-toggle-done]').forEach(btn => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const nid = btn.getAttribute('data-ms-toggle-done');
          const next = btn.getAttribute('data-ms-next');
          if (nid && bridge.toggleMissionStatus) {
            bridge.toggleMissionStatus(nid, next);
            renderRightSidebar(true);
            requestRender();
          }
        });
      });
      body.querySelectorAll('[data-ms-locate]').forEach(btn => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const m = getNodeById(btn.getAttribute('data-ms-locate'));
          if (m) locateMissionOnMap(m);
        });
      });
      return;
    }

    // Details Tab
    // Case 1: Edit Maps mode with a Town Layer selected (and no pin or linked entity open)
    if (ui.mode === 'edit' && ui.selectedTownId && !ui.selectedPinId && !ui.selectedNodeDetailId) {
      const town = ms.towns.find(t => t.id === ui.selectedTownId);
      if (!town) {
        ui.selectedTownId = null;
        renderRightSidebar(true);
        return;
      }
      const townId = town.id;
      const getLiveTown = () => getMapState().towns.find(t => t.id === townId) || null;
      const places = bridge.getState().nodes.filter(n => n.category === 'place');
      const placeSig = places.map(p => `${p.id}:${p.name}`).join('|');

      const syncCropPreviewDom = (ec, forceSliders = false) => {
        const tPct = Math.round(ec.top * 100);
        const bPct = Math.round(ec.bottom * 100);
        const lPct = Math.round(ec.left * 100);
        const rPct = Math.round(ec.right * 100);
        const activeEl = document.activeElement;
        const setSl = (id, valId, pct) => {
          const sl = body.querySelector(id);
          const vl = body.querySelector(valId);
          if (sl && (forceSliders || activeEl !== sl)) sl.value = String(pct);
          if (vl) vl.textContent = `${pct}%`;
        };
        setSl('#lpCropTopSlider', '#lpCropTopVal', tPct);
        setSl('#lpCropBottomSlider', '#lpCropBottomVal', bPct);
        setSl('#lpCropLeftSlider', '#lpCropLeftVal', lPct);
        setSl('#lpCropRightSlider', '#lpCropRightVal', rPct);
        const topMask = body.querySelector('#lpCropMaskTop');
        const botMask = body.querySelector('#lpCropMaskBottom');
        const leftMask = body.querySelector('#lpCropMaskLeft');
        const rightMask = body.querySelector('#lpCropMaskRight');
        const keepBox = body.querySelector('#lpCropKeepBox');
        if (topMask) topMask.style.height = `${tPct}%`;
        if (botMask) botMask.style.height = `${bPct}%`;
        if (leftMask) {
          leftMask.style.top = `${tPct}%`;
          leftMask.style.bottom = `${bPct}%`;
          leftMask.style.width = `${lPct}%`;
        }
        if (rightMask) {
          rightMask.style.top = `${tPct}%`;
          rightMask.style.bottom = `${bPct}%`;
          rightMask.style.width = `${rPct}%`;
        }
        if (keepBox) {
          keepBox.style.top = `${tPct}%`;
          keepBox.style.bottom = `${bPct}%`;
          keepBox.style.left = `${lPct}%`;
          keepBox.style.right = `${rPct}%`;
        }
      };

      const ecNow = sanitizeEdgeCrop(town.edgeCrop);

      // In-place update so continuous slider dragging stays silky smooth
      if (!forceRebuild && body.dataset.view === 'town' && body.dataset.townId === town.id) {
        const activeEl = document.activeElement;
        const placeSel = body.querySelector('#lpLinkedPlaceSelect');
        if (placeSel && body.dataset.placeSig !== placeSig) {
          body.dataset.placeSig = placeSig;
          placeSel.innerHTML = places.map(p => `<option value="${escA(p.id)}" ${p.id === town.linkedPlaceNodeId ? 'selected' : ''}>${esc(p.name)}</option>`).join('');
        } else if (placeSel && activeEl !== placeSel && town.linkedPlaceNodeId) {
          placeSel.value = town.linkedPlaceNodeId;
        }
        const titleEl = body.querySelector('#lpTownTitle');
        if (titleEl) titleEl.textContent = getTownDisplayName(town);

        const opPct = Math.round(town.editOpacity * 100);
        const opSl = body.querySelector('#lpOpacitySlider');
        const opVal = body.querySelector('#lpOpacityVal');
        if (opSl && activeEl !== opSl) opSl.value = String(opPct);
        if (opVal) opVal.textContent = `${opPct}%`;

        const previewBox = body.querySelector('#lpCropPreview');
        if (previewBox) {
          const liveRes = ensureImageLoaded(town.assetType, town.assetId, town.url);
          const liveSrc = liveRes.objectUrl || (liveRes.img && liveRes.img.src) || town.url || '';
          let previewImg = previewBox.querySelector('img');
          if (liveSrc) {
            if (!previewImg) {
              previewImg = document.createElement('img');
              previewImg.alt = '';
              previewImg.className = 'w-full h-full object-fill pointer-events-none select-none';
              previewBox.insertBefore(previewImg, previewBox.firstChild);
            }
            if (previewImg.getAttribute('src') !== liveSrc) {
              previewImg.src = liveSrc;
            }
          }
        }

        syncCropPreviewDom(ecNow);

        const ftPct = Math.round(town.edgeFeather * 100);
        const ftSl = body.querySelector('#lpFeatherSlider');
        const ftVal = body.querySelector('#lpFeatherVal');
        if (ftSl && activeEl !== ftSl) ftSl.value = String(ftPct);
        if (ftVal) ftVal.textContent = `${ftPct}%`;

        const rvPx = Math.round(town.revealThreshold || 0);
        const rvSl = body.querySelector('#lpRevealSlider');
        const rvVal = body.querySelector('#lpRevealVal');
        if (rvSl && activeEl !== rvSl) rvSl.value = String(rvPx);
        if (rvVal) rvVal.textContent = rvPx > 0 ? `${rvPx}px` : bridge.t('map.revealAuto');

        const rotVal = body.querySelector('#lpRotVal');
        if (rotVal) rotVal.textContent = `${Math.round(town.rotation || 0)}°`;
        return;
      }

      body.dataset.view = 'town';
      body.dataset.townId = town.id;
      body.dataset.placeSig = placeSig;
      const townDisplay = getTownDisplayName(town);
      const assignedIds = new Set(ms.towns.filter(t => t.id !== town.id && t.linkedPlaceNodeId).map(t => t.linkedPlaceNodeId));
      const townRes = ensureImageLoaded(town.assetType, town.assetId, town.url);
      const previewSrc = townRes.objectUrl || (townRes.img && townRes.img.src) || town.url || '';
      const tPct = Math.round(ecNow.top * 100);
      const bPct = Math.round(ecNow.bottom * 100);
      const lPct = Math.round(ecNow.left * 100);
      const rPct = Math.round(ecNow.right * 100);
      const maxSidePct = Math.round(MAX_EDGE_CROP_SIDE * 100);

      body.innerHTML = `
        <div class="space-y-3">
          <div class="flex items-start justify-between gap-2 pb-2 border-b border-white/15">
            <div class="min-w-0">
              <div class="text-[10px] font-bold uppercase tracking-wider text-[#00d285]">${esc(bridge.t('map.layerSettings'))}</div>
              <h4 id="lpTownTitle" class="text-sm font-bold text-white truncate mt-0.5">${esc(townDisplay)}</h4>
            </div>
            <button type="button" id="lpCloseBtn" class="indigo-control w-6 h-6 rounded-lg text-[11px] font-bold flex items-center justify-center shrink-0" aria-label="Close">✕</button>
          </div>
          <div class="space-y-1.5">
            <label for="lpLinkedPlaceSelect" class="block text-[10px] font-bold uppercase tracking-wider text-white/75">${esc(bridge.t('map.townPlaceLink'))}</label>
            <select id="lpLinkedPlaceSelect" class="w-full bg-indigoCard border border-white/20 focus:border-white rounded-lg px-2.5 py-1.5 text-xs text-white outline-none">
              ${!town.linkedPlaceNodeId ? `<option value="">${esc(bridge.t('map.noLinkedPlace'))}</option>` : ''}
              ${places.map(p => `<option value="${escA(p.id)}" ${p.id === town.linkedPlaceNodeId ? 'selected' : ''}>${esc(p.name)}${assignedIds.has(p.id) ? ' ' + esc(bridge.t('map.alreadyAssignedSuffix')) : ''}</option>`).join('')}
            </select>
            ${town.linkedPlaceNodeId ? `<button type="button" id="lpInspectPlaceBtn" class="indigo-control w-full py-1.5 rounded-lg text-[11px] font-semibold">${esc(bridge.t('map.inspectPlace'))}</button>` : ''}
          </div>
          <div>
            <div class="flex justify-between text-[10.5px] text-white/80 mb-0.5">
              <span>${esc(bridge.t('map.editOpacity'))}</span>
              <span id="lpOpacityVal" class="font-bold text-white">${Math.round(town.editOpacity * 100)}%</span>
            </div>
            <input id="lpOpacitySlider" type="range" min="20" max="100" value="${Math.round(town.editOpacity * 100)}" class="w-full h-1.5 bg-indigoCard rounded-lg cursor-pointer" />
          </div>
          <div class="indigo-card rounded-xl p-2.5 space-y-2 border border-white/15">
            <div class="flex items-center justify-between gap-2">
              <div class="min-w-0">
                <div class="text-[10.5px] font-bold uppercase tracking-wider text-white/90">${esc(bridge.t('map.cropEdges'))}</div>
                <div class="text-[9.5px] text-white/60 leading-tight">${esc(bridge.t('map.cropHint'))}</div>
              </div>
              <button type="button" id="lpResetCrop" class="indigo-control px-2 py-0.5 rounded-md text-[10px] font-semibold shrink-0">${esc(bridge.t('map.cropReset'))}</button>
            </div>
            <div id="lpCropPreview" class="relative w-full aspect-[16/10] rounded-lg overflow-hidden border border-white/20 bg-indigoBg select-none">
              ${previewSrc ? `<img src="${escA(previewSrc)}" alt="" class="w-full h-full object-fill pointer-events-none select-none" />` : ''}
              <div id="lpCropMaskTop" class="absolute left-0 right-0 top-0 bg-[#0b0d2b]/75 pointer-events-none" style="height:${tPct}%"></div>
              <div id="lpCropMaskBottom" class="absolute left-0 right-0 bottom-0 bg-[#0b0d2b]/75 pointer-events-none" style="height:${bPct}%"></div>
              <div id="lpCropMaskLeft" class="absolute left-0 bg-[#0b0d2b]/75 pointer-events-none" style="top:${tPct}%;bottom:${bPct}%;width:${lPct}%"></div>
              <div id="lpCropMaskRight" class="absolute right-0 bg-[#0b0d2b]/75 pointer-events-none" style="top:${tPct}%;bottom:${bPct}%;width:${rPct}%"></div>
              <div id="lpCropKeepBox" class="absolute border-2 border-[#ffb703]/90 rounded-[2px] pointer-events-none" style="top:${tPct}%;bottom:${bPct}%;left:${lPct}%;right:${rPct}%"></div>
            </div>
            <div class="grid grid-cols-2 gap-x-2.5 gap-y-2">
              <div>
                <div class="flex justify-between text-[10px] text-white/80 mb-0.5">
                  <span>${esc(bridge.t('map.cropTop'))}</span>
                  <span id="lpCropTopVal" class="font-bold text-white">${tPct}%</span>
                </div>
                <input id="lpCropTopSlider" type="range" min="0" max="${maxSidePct}" value="${tPct}" class="w-full h-1.5 bg-indigoPanel rounded-lg cursor-pointer" />
              </div>
              <div>
                <div class="flex justify-between text-[10px] text-white/80 mb-0.5">
                  <span>${esc(bridge.t('map.cropBottom'))}</span>
                  <span id="lpCropBottomVal" class="font-bold text-white">${bPct}%</span>
                </div>
                <input id="lpCropBottomSlider" type="range" min="0" max="${maxSidePct}" value="${bPct}" class="w-full h-1.5 bg-indigoPanel rounded-lg cursor-pointer" />
              </div>
              <div>
                <div class="flex justify-between text-[10px] text-white/80 mb-0.5">
                  <span>${esc(bridge.t('map.cropLeft'))}</span>
                  <span id="lpCropLeftVal" class="font-bold text-white">${lPct}%</span>
                </div>
                <input id="lpCropLeftSlider" type="range" min="0" max="${maxSidePct}" value="${lPct}" class="w-full h-1.5 bg-indigoPanel rounded-lg cursor-pointer" />
              </div>
              <div>
                <div class="flex justify-between text-[10px] text-white/80 mb-0.5">
                  <span>${esc(bridge.t('map.cropRight'))}</span>
                  <span id="lpCropRightVal" class="font-bold text-white">${rPct}%</span>
                </div>
                <input id="lpCropRightSlider" type="range" min="0" max="${maxSidePct}" value="${rPct}" class="w-full h-1.5 bg-indigoPanel rounded-lg cursor-pointer" />
              </div>
            </div>
          </div>
          <div>
            <div class="flex justify-between text-[10.5px] text-white/80 mb-0.5">
              <span>${esc(bridge.t('map.edgeFeather'))}</span>
              <span id="lpFeatherVal" class="font-bold text-white">${Math.round(town.edgeFeather * 100)}%</span>
            </div>
            <input id="lpFeatherSlider" type="range" min="0" max="80" value="${Math.round(town.edgeFeather * 100)}" class="w-full h-1.5 bg-indigoCard rounded-lg cursor-pointer" />
          </div>
          <div>
            <div class="flex justify-between text-[10.5px] text-white/80 mb-0.5">
              <span>${esc(bridge.t('map.revealZoom'))}</span>
              <span id="lpRevealVal" class="font-bold text-white">${town.revealThreshold > 0 ? town.revealThreshold + 'px' : esc(bridge.t('map.revealAuto'))}</span>
            </div>
            <input id="lpRevealSlider" type="range" min="0" max="420" step="10" value="${Math.round(town.revealThreshold || 0)}" class="w-full h-1.5 bg-indigoCard rounded-lg cursor-pointer" />
          </div>
          <div class="flex items-center justify-between gap-2">
            <div class="text-[10.5px] text-white/80">${esc(bridge.t('map.rotation'))}: <strong id="lpRotVal" class="text-white">${Math.round(town.rotation || 0)}°</strong></div>
            <button type="button" id="lpResetRot" class="indigo-control px-2 py-1 rounded-md text-[10px] font-semibold">${esc(bridge.t('map.resetRotation'))}</button>
          </div>
          <div class="grid grid-cols-2 gap-1.5">
            <button type="button" id="lpSendBack" class="indigo-control py-1.5 rounded-lg text-[10.5px] font-semibold">${esc(bridge.t('map.sendBack'))}</button>
            <button type="button" id="lpBringFwd" class="indigo-control py-1.5 rounded-lg text-[10.5px] font-semibold">${esc(bridge.t('map.bringForward'))}</button>
          </div>
          <div class="grid grid-cols-2 gap-1.5 pt-2 border-t border-white/15">
            <button type="button" id="lpReplaceImg" class="indigo-control py-1.5 rounded-lg text-[10.5px] font-semibold">${esc(bridge.t('map.replaceImage'))}</button>
            <button type="button" id="lpDeleteTown" class="indigo-control py-1.5 rounded-lg text-[10.5px] font-semibold text-[#ff6b9d]">${esc(bridge.t('map.deleteTown'))}</button>
          </div>
        </div>`;

      body.querySelector('#lpCloseBtn')?.addEventListener('click', () => {
        ui.selectedTownId = null;
        renderRightSidebar(true);
        requestRender();
      });
      body.querySelector('#lpLinkedPlaceSelect')?.addEventListener('change', (e) => {
        const curTown = getLiveTown();
        if (!curTown) return;
        const nextPlaceId = e.target.value || '';
        curTown.linkedPlaceNodeId = nextPlaceId;
        const pNode = nextPlaceId ? getNodeById(nextPlaceId) : null;
        if (pNode) curTown.name = pNode.name.slice(0, 48);
        curTown.updatedAt = Date.now();
        bridge.saveToStorage({ sync: true, delayMs: DEBOUNCE_STRUCTURAL_MS });
        const titleEl = body.querySelector('#lpTownTitle');
        if (titleEl) titleEl.textContent = getTownDisplayName(curTown);
        renderBlueprintDrawer();
        renderTownSwitcher();
        requestRender();
      });
      body.querySelector('#lpInspectPlaceBtn')?.addEventListener('click', () => {
        const curTown = getLiveTown();
        if (!curTown) return;
        if (curTown.linkedPlaceNodeId) {
          ui.selectedNodeDetailId = curTown.linkedPlaceNodeId;
          ui.detailReturnToTownEditId = curTown.id;
          renderRightSidebar(true);
        }
      });
      body.querySelector('#lpOpacitySlider')?.addEventListener('input', (e) => {
        const curTown = getLiveTown();
        if (!curTown) return;
        curTown.editOpacity = Number(e.target.value) / 100;
        const opVal = body.querySelector('#lpOpacityVal');
        if (opVal) opVal.textContent = `${e.target.value}%`;
        curTown.updatedAt = Date.now();
        bridge.saveToStorage({ sync: true, delayMs: DEBOUNCE_EDIT_MS });
        requestRender();
      });

      const bindCropSlider = (sel, key, oppKey) => {
        body.querySelector(sel)?.addEventListener('input', (e) => {
          const curTown = getLiveTown();
          if (!curTown) return;
          const cur = sanitizeEdgeCrop(curTown.edgeCrop);
          const maxPct = Math.min(maxSidePct, Math.round((MAX_EDGE_CROP_AXIS_SUM - cur[oppKey]) * 100));
          const pct = clamp(Number(e.target.value) || 0, 0, maxPct);
          e.target.value = String(pct);
          const next = { ...cur, [key]: pct / 100 };
          applyTownEdgeCrop(curTown, next);
          syncCropPreviewDom(sanitizeEdgeCrop(curTown.edgeCrop));
          bridge.saveToStorage({ sync: true, delayMs: DEBOUNCE_EDIT_MS });
          requestRender();
        });
      };
      bindCropSlider('#lpCropTopSlider', 'top', 'bottom');
      bindCropSlider('#lpCropBottomSlider', 'bottom', 'top');
      bindCropSlider('#lpCropLeftSlider', 'left', 'right');
      bindCropSlider('#lpCropRightSlider', 'right', 'left');

      body.querySelector('#lpResetCrop')?.addEventListener('click', () => {
        const curTown = getLiveTown();
        if (!curTown) return;
        applyTownEdgeCrop(curTown, { top: 0, right: 0, bottom: 0, left: 0 });
        syncCropPreviewDom(sanitizeEdgeCrop(curTown.edgeCrop), true);
        bridge.saveToStorage({ sync: true, delayMs: DEBOUNCE_STRUCTURAL_MS });
        requestRender();
      });

      body.querySelector('#lpFeatherSlider')?.addEventListener('input', (e) => {
        const curTown = getLiveTown();
        if (!curTown) return;
        curTown.edgeFeather = Number(e.target.value) / 100;
        const ftVal = body.querySelector('#lpFeatherVal');
        if (ftVal) ftVal.textContent = `${e.target.value}%`;
        curTown.updatedAt = Date.now();
        bridge.saveToStorage({ sync: true, delayMs: DEBOUNCE_EDIT_MS });
        requestRender();
      });
      body.querySelector('#lpRevealSlider')?.addEventListener('input', (e) => {
        const curTown = getLiveTown();
        if (!curTown) return;
        const val = Number(e.target.value) || 0;
        curTown.revealThreshold = val;
        const rvVal = body.querySelector('#lpRevealVal');
        if (rvVal) rvVal.textContent = val > 0 ? `${val}px` : bridge.t('map.revealAuto');
        curTown.updatedAt = Date.now();
        bridge.saveToStorage({ sync: true, delayMs: DEBOUNCE_EDIT_MS });
        requestRender();
      });
      body.querySelector('#lpResetRot')?.addEventListener('click', () => {
        const curTown = getLiveTown();
        if (!curTown) return;
        curTown.rotation = 0;
        const rotVal = body.querySelector('#lpRotVal');
        if (rotVal) rotVal.textContent = '0°';
        curTown.updatedAt = Date.now();
        bridge.saveToStorage({ sync: true, delayMs: DEBOUNCE_STRUCTURAL_MS });
        requestRender();
      });
      body.querySelector('#lpBringFwd')?.addEventListener('click', () => {
        const curTown = getLiveTown();
        if (!curTown) return;
        const liveTowns = getMapState().towns || [];
        const maxZ = liveTowns.reduce((m, t) => Math.max(m, t.zIndex || 0), 0);
        curTown.zIndex = maxZ + 1;
        curTown.updatedAt = Date.now();
        bridge.saveToStorage({ sync: true, delayMs: DEBOUNCE_STRUCTURAL_MS });
        requestRender();
      });
      body.querySelector('#lpSendBack')?.addEventListener('click', () => {
        const curTown = getLiveTown();
        if (!curTown) return;
        const liveTowns = getMapState().towns || [];
        const minZ = liveTowns.reduce((m, t) => Math.min(m, t.zIndex || 0), 0);
        curTown.zIndex = minZ - 1;
        curTown.updatedAt = Date.now();
        bridge.saveToStorage({ sync: true, delayMs: DEBOUNCE_STRUCTURAL_MS });
        requestRender();
      });
      body.querySelector('#lpReplaceImg')?.addEventListener('click', () => {
        const curTown = getLiveTown();
        if (!curTown) return;
        openAssetModal({ kind: 'replace-town', townId: curTown.id });
      });
      body.querySelector('#lpDeleteTown')?.addEventListener('click', () => {
        const curTown = getLiveTown();
        if (!curTown) return;
        bridge.showConfirmDialog(
          bridge.t('map.deleteTownConfirmTitle'),
          bridge.t('map.deleteTownConfirmMsg', { name: getTownDisplayName(curTown) }),
          () => deleteTownPreservingPins(curTown.id)
        );
      });
      return;
    }

    // Case 2: Single Pin Selected
    if (ui.selectedPinId) {
      const pin = ms.pins.find(p => p.id === ui.selectedPinId);
      const node = pin ? getNodeById(pin.nodeId) : null;
      if (!pin || !node) {
        ui.selectedPinId = null;
        renderRightSidebar(true);
        return;
      }
      body.dataset.view = 'pin';
      body.dataset.townId = '';
      body.dataset.placeSig = '';
      renderEntityDetailsIntoSidebar(body, node, { pin });
      return;
    }

    // Case 2b: Unpinned / Linked Entity Selected inside sidebar
    if (ui.selectedNodeDetailId) {
      const node = getNodeById(ui.selectedNodeDetailId);
      if (!node) {
        ui.selectedNodeDetailId = null;
        ui.detailReturnToTownEditId = null;
        renderRightSidebar(true);
        return;
      }
      body.dataset.view = 'node';
      body.dataset.townId = '';
      body.dataset.placeSig = '';
      const retTown = ui.detailReturnToTownEditId ? ms.towns.find(t => t.id === ui.detailReturnToTownEditId) : null;
      renderEntityDetailsIntoSidebar(body, node, {
        town: retTown || getTownForPlaceNode(node.id),
        isTownView: Boolean(getTownForPlaceNode(node.id)),
        returnToTownEditId: ui.detailReturnToTownEditId || ''
      });
      return;
    }

    // Case 3: Cluster Selected
    if (ui.selectedClusterPinIds && ui.selectedClusterPinIds.length > 1) {
      body.dataset.view = 'cluster';
      body.dataset.townId = '';
      body.dataset.placeSig = '';
      const members = ui.selectedClusterPinIds
        .map(pid => ms.pins.find(p => p.id === pid))
        .filter(Boolean)
        .map(pin => ({ pin, node: getNodeById(pin.nodeId) }))
        .filter(m => Boolean(m.node));

      if (members.length <= 1) {
        ui.selectedClusterPinIds = [];
        if (members.length === 1) ui.selectedPinId = members[0].pin.id;
        renderRightSidebar(true);
        return;
      }

      body.innerHTML = `
        <div class="space-y-3">
          <div class="flex items-start justify-between gap-2 pb-2 border-b border-white/15">
            <div>
              <div class="text-[10px] font-bold uppercase tracking-wider text-[#ffb703]">${esc(bridge.t('map.clusterMembers'))}</div>
              <h4 class="font-bold text-sm text-white mt-0.5">${esc(bridge.t('map.clusterTitle', { count: members.length }))}</h4>
            </div>
            <button type="button" id="rsClusterCloseBtn" class="indigo-control w-6 h-6 rounded-lg text-[11px] font-bold flex items-center justify-center shrink-0" aria-label="Close">✕</button>
          </div>
          <button type="button" id="rsClusterZoomBtn" class="indigo-control-active w-full py-1.5 rounded-lg text-[11px] font-bold">${esc(bridge.t('map.zoomToSeparate'))}</button>
          <div class="space-y-1.5">
            ${members.map(({ pin, node }) => `
              <button type="button" data-rs-cluster-pin="${escA(pin.id)}" class="w-full indigo-card hover:bg-indigoHover rounded-xl p-2 flex items-center gap-2.5 text-left transition">
                ${renderCroppedAvatarHtml(node, 'w-9 h-9', node.category === 'person' && node.role === 'player' ? '#ffd166' : bridge.getCategoryColor(node.category))}
                <div class="min-w-0 flex-1">
                  <div class="text-xs font-bold text-white truncate">${esc(node.name)}</div>
                  <div class="text-[10px] text-white/65 truncate">${esc(bridge.getCategorySingular(node.category))}${node.status ? ' · ' + esc(node.status) : ''}${pin.locked ? ' · 🔒' : ''}</div>
                </div>
                <span class="text-xs text-white/50">›</span>
              </button>`).join('')}
          </div>
        </div>`;

      body.querySelector('#rsClusterCloseBtn')?.addEventListener('click', () => {
        ui.selectedClusterPinIds = [];
        renderRightSidebar(true);
        requestRender();
      });
      body.querySelector('#rsClusterZoomBtn')?.addEventListener('click', () => {
        zoomClusterToSeparate(members.map(m => m.pin));
      });
      body.querySelectorAll('[data-rs-cluster-pin]').forEach(btn => {
        btn.addEventListener('click', () => {
          ui.selectedPinId = btn.getAttribute('data-rs-cluster-pin');
          ui.selectedClusterPinIds = [];
          renderRightSidebar(true);
          requestRender();
        });
      });
      return;
    }

    // Case 4: Auto Town Details in Play Mode (clicked, switcher-selected, or zoomed in)
    if (ui.mode === 'play') {
      const targetTownId = ui.activeTownDetailId || ((getZoomedInTown() || {}).id || '');
      const town = targetTownId && ui.dismissedTownDetailId !== targetTownId
        ? ms.towns.find(t => t.id === targetTownId)
        : null;
      if (town) {
        body.dataset.view = 'town-detail';
        body.dataset.townId = town.id;
        body.dataset.placeSig = '';
        const placeNode = town.linkedPlaceNodeId ? getNodeById(town.linkedPlaceNodeId) : null;
        if (placeNode) {
          renderEntityDetailsIntoSidebar(body, placeNode, { town, isTownView: true });
          return;
        }
        const pinCount = getTownSummaryEntries(town).length;
        body.innerHTML = `
          <div class="space-y-3">
            <div class="indigo-card rounded-2xl p-3.5 space-y-2 border border-[#00d285]/40">
              <div class="flex items-start justify-between gap-2">
                <div class="min-w-0">
                  <span class="inline-block px-2 py-0.5 rounded-md bg-[#00d285]/20 border border-[#00d285]/80 text-[9.5px] font-bold uppercase tracking-wider text-[#00d285]">${esc(bridge.t('map.townMapBadge'))}</span>
                  <h4 class="font-bold text-base text-white leading-snug break-words mt-1">${esc(getTownDisplayName(town))}</h4>
                  <div class="text-[10.5px] text-white/65 mt-0.5">📍 ${esc(bridge.t('map.pinsHere', { count: pinCount }))}</div>
                </div>
                <button type="button" id="rsTownCloseBtn" class="indigo-control w-6 h-6 rounded-lg text-[11px] font-bold flex items-center justify-center shrink-0" aria-label="Close">✕</button>
              </div>
              <p class="text-xs text-white/65 leading-relaxed">${esc(bridge.t('map.townNoPlaceHint'))}</p>
            </div>
          </div>`;
        body.querySelector('#rsTownCloseBtn')?.addEventListener('click', () => {
          ui.dismissedTownDetailId = town.id;
          ui.activeTownDetailId = null;
          renderRightSidebar(true);
        });
        return;
      }
    }

    // Case 5: Empty Details View
    body.dataset.view = 'empty';
    body.dataset.townId = '';
    body.dataset.placeSig = '';
    body.innerHTML = `
      <div class="text-xs text-white/65 bg-indigoCard/50 border border-white/15 rounded-xl p-4 text-center leading-relaxed">${esc(bridge.t('map.noSelectionHint'))}</div>`;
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
    const matches = bridge.getState().nodes.filter(n => bridge.mapNodeMatchesSearch(n)).slice(0, 8);
    if (matches.length === 0) {
      box.classList.add('hidden');
      return;
    }
    const pinnedSet = new Set(getMapState().pins.map(p => p.nodeId));
    const assignedTownPlaceIds = getAssignedTownPlaceIds();
    box.innerHTML = `
      <div class="text-[10px] font-bold uppercase tracking-wider text-white/60 px-2.5 pt-2 pb-1">${bridge.escapeHtml(bridge.t('map.searchMatches'))}</div>
      ${matches.map(n => {
        const onMap = pinnedSet.has(n.id) || assignedTownPlaceIds.has(n.id);
        return `
          <button type="button" data-ms-jump="${bridge.escapeAttr(n.id)}" class="w-full px-2.5 py-1.5 hover:bg-indigoHover flex items-center justify-between gap-2 text-left text-xs text-white transition">
            <span class="flex items-center gap-2 min-w-0">
              <span class="w-2 h-2 rounded-full shrink-0" style="background:${bridge.getCategoryColor(n.category)}"></span>
              <span class="font-semibold truncate">${bridge.escapeHtml(n.name)}</span>
            </span>
            <span class="text-[10px] font-semibold shrink-0 ${onMap ? 'text-[#00d285]' : 'text-[#ffb703]'}">${bridge.escapeHtml(bridge.t(onMap ? 'map.locate' : 'map.placeOnMap'))}</span>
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
  // 10. Map Asset Upload / URL Modal (Town maps assign a Place node)
  // ---------------------------------------------------------------------------
  function syncModalPlaceModeTabs() {
    const isExisting = ui.modalPlaceMode === 'existing';
    const tabEx = document.getElementById('tabTownPlaceExisting');
    const tabNew = document.getElementById('tabTownPlaceNew');
    if (tabEx) {
      tabEx.className = isExisting
        ? 'flex-1 py-1.5 rounded-lg text-[11px] font-bold indigo-control-active'
        : 'flex-1 py-1.5 rounded-lg text-[11px] font-semibold text-white/75 hover:text-white';
    }
    if (tabNew) {
      tabNew.className = !isExisting
        ? 'flex-1 py-1.5 rounded-lg text-[11px] font-bold indigo-control-active'
        : 'flex-1 py-1.5 rounded-lg text-[11px] font-semibold text-white/75 hover:text-white';
    }
    document.getElementById('boxTownPlaceExisting')?.classList.toggle('hidden', !isExisting);
    document.getElementById('boxTownPlaceNew')?.classList.toggle('hidden', isExisting);
  }

  function openAssetModal(context) {
    ui.modalContext = context;
    ui.modalTab = 'upload';
    ui.modalFile = null;

    const modal = document.getElementById('mapAssetModal');
    const title = document.getElementById('mapAssetModalTitle');
    const errBox = document.getElementById('mapAssetErrorBox');
    const placeRow = document.getElementById('mapAssetPlaceAssignRow');
    const placeSelect = document.getElementById('mapAssetPlaceSelect');
    const newPlaceInput = document.getElementById('mapAssetNewPlaceInput');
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
      placeRow?.classList.add('hidden');
    } else if (context.kind === 'town') {
      title.textContent = bridge.t('map.modalTownTitle');
      placeRow?.classList.remove('hidden');
      const places = bridge.getState().nodes.filter(n => n.category === 'place');
      const assignedIds = new Set(getMapState().towns.map(t => t.linkedPlaceNodeId).filter(Boolean));
      if (placeSelect) {
        if (places.length === 0) {
          placeSelect.innerHTML = `<option value="">${bridge.escapeHtml(bridge.t('map.noLinkedPlace'))}</option>`;
        } else {
          placeSelect.innerHTML = places.map(p => {
            const suffix = assignedIds.has(p.id) ? ' ' + bridge.t('map.alreadyAssignedSuffix') : '';
            return `<option value="${bridge.escapeAttr(p.id)}">${bridge.escapeHtml(p.name + suffix)}</option>`;
          }).join('');
          const firstFree = places.find(p => !assignedIds.has(p.id));
          placeSelect.value = firstFree ? firstFree.id : places[0].id;
        }
      }
      if (newPlaceInput) newPlaceInput.value = '';
      ui.modalPlaceMode = places.length > 0 ? 'existing' : 'new';
      syncModalPlaceModeTabs();
    } else {
      title.textContent = bridge.t('map.modalReplaceTitle');
      placeRow?.classList.add('hidden');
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

    // Validate Place assignment BEFORE uploading to R2
    let selectedExistingPlaceId = '';
    let newPlaceName = '';
    if (ctxModal.kind === 'town') {
      if (ui.modalPlaceMode === 'existing') {
        selectedExistingPlaceId = (document.getElementById('mapAssetPlaceSelect')?.value || '').trim();
        if (!selectedExistingPlaceId || !getNodeById(selectedExistingPlaceId)) {
          showErr(bridge.t('map.selectPlaceRequired'));
          return;
        }
      } else {
        newPlaceName = (document.getElementById('mapAssetNewPlaceInput')?.value || '').trim();
        if (!newPlaceName) {
          showErr(bridge.t('map.selectPlaceRequired'));
          return;
        }
      }
    }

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
        let placeNode = null;
        if (ui.modalPlaceMode === 'new') {
          placeNode = bridge.createPlaceNode ? bridge.createPlaceNode(newPlaceName) : null;
        } else {
          placeNode = getNodeById(selectedExistingPlaceId);
        }
        const linkedPlaceNodeId = placeNode ? placeNode.id : '';
        const name = (placeNode ? placeNode.name : (newPlaceName || 'Town')).slice(0, 48);

        const wd = getWorldDims();
        const rect = canvas.getBoundingClientRect();
        const centerW = screenToWorld(rect.left + rect.width * 0.5, rect.top + rect.height * 0.5);
        const aspect = asset.height / Math.max(1, asset.width);
        const width = 0.24;
        const maxZ = ms.towns.reduce((m, t) => Math.max(m, t.zIndex || 0), 0);

        const newTown = {
          id: makeId('t'),
          name,
          linkedPlaceNodeId,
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
          edgeFeather: 0.18,
          edgeCrop: { top: 0, right: 0, bottom: 0, left: 0 },
          revealThreshold: 0,
          zIndex: maxZ + 1,
          updatedAt: now
        };
        ms.towns.push(newTown);
        ui.mode = 'edit';
        ui.selectedTownId = newTown.id;
        ui.selectedPinId = null;
        ui.selectedClusterPinIds = [];
        ui.sidebarTab = 'details';
        ui.sidebarOpen = true;
        bridge.saveToStorage({ sync: true, delayMs: DEBOUNCE_STRUCTURAL_MS });
        bridge.showToast(bridge.t('map.townAddedToast', { name: getTownDisplayName(newTown) }));
        closeAssetModal();
        refreshAllUi(true);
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
          town.edgeCrop = { top: 0, right: 0, bottom: 0, left: 0 };
          town.height = clamp(town.width * (asset.height / Math.max(1, asset.width)), 0.015, 2.0);
          town.updatedAt = now;
          for (const k of featherCache.keys()) {
            if (k.startsWith(`${town.id}|`)) featherCache.delete(k);
          }
          if (oldId && (oldType !== asset.assetType || oldId !== asset.assetId)) {
            cleanupUnreferencedAsset(oldType, oldId);
          }
          bridge.saveToStorage({ sync: true, delayMs: DEBOUNCE_STRUCTURAL_MS });
          refreshAllUi(true);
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
    document.getElementById('btnMapToolbarHide')?.addEventListener('click', () => {
      ui.toolbarCollapsed = true;
      updateToolbarState();
    });
    document.getElementById('btnMapToolbarShow')?.addEventListener('click', () => {
      ui.toolbarCollapsed = false;
      updateToolbarState();
    });
    document.getElementById('btnMapZoomToggle')?.addEventListener('click', () => {
      ui.zoomCollapsed = !ui.zoomCollapsed;
      updateToolbarState();
    });
    document.getElementById('btnMapSidebarHide')?.addEventListener('click', () => {
      ui.sidebarOpen = false;
      syncSidebarChrome();
    });
    document.getElementById('btnMapSidebarShow')?.addEventListener('click', () => {
      ui.sidebarOpen = true;
      renderRightSidebar(true);
    });
    document.getElementById('tabMapRightDetails')?.addEventListener('click', () => {
      ui.sidebarTab = 'details';
      ui.sidebarOpen = true;
      renderRightSidebar(true);
    });
    document.getElementById('tabMapRightMissions')?.addEventListener('click', () => {
      ui.sidebarTab = 'missions';
      ui.sidebarOpen = true;
      renderRightSidebar(true);
    });

    document.querySelectorAll('#mapBpCatBar .bp-cat-pill').forEach(btn => {
      btn.addEventListener('click', () => {
        ui.bpCatFilter = btn.getAttribute('data-bp-cat') || 'all';
        renderBlueprintDrawer();
      });
    });

    document.getElementById('btnMapModePlay')?.addEventListener('click', () => {
      ui.mode = 'play';
      ui.selectedTownId = null;
      ui.selectedNodeDetailId = null;
      ui.detailReturnToTownEditId = null;
      refreshAllUi(true);
      requestRender();
    });
    document.getElementById('btnMapModeEdit')?.addEventListener('click', () => {
      ui.mode = 'edit';
      ui.movePins = false;
      ui.selectedClusterPinIds = [];
      ui.activeTownDetailId = null;
      ui.autoDetectedTownId = null;
      ui.selectedNodeDetailId = null;
      ui.detailReturnToTownEditId = null;
      exitPlacementMode();
      refreshAllUi(true);
      requestRender();
    });
    document.getElementById('btnMapMovePins')?.addEventListener('click', () => {
      ui.movePins = !ui.movePins;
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
        ui.activeTownDetailId = null;
        ui.autoDetectedTownId = null;
        ui.dismissedTownDetailId = null;
        ui.selectedNodeDetailId = null;
        ui.detailReturnToTownEditId = null;
        fitWorld(false);
        renderRightSidebar(true);
      } else {
        if (ui.mode === 'edit') {
          ui.selectedTownId = val;
          ui.selectedPinId = null;
          ui.selectedNodeDetailId = null;
          ui.detailReturnToTownEditId = null;
          ui.sidebarTab = 'details';
          ui.sidebarOpen = true;
          renderRightSidebar(true);
        } else {
          ui.activeTownDetailId = val;
          ui.dismissedTownDetailId = null;
          ui.selectedPinId = null;
          ui.selectedClusterPinIds = [];
          ui.selectedNodeDetailId = null;
          ui.detailReturnToTownEditId = null;
          ui.sidebarTab = 'details';
          ui.sidebarOpen = true;
          renderRightSidebar(true);
        }
        flyToTown(val);
      }
    });

    document.getElementById('btnMapAddWorld')?.addEventListener('click', () => openAssetModal({ kind: 'world' }));
    document.getElementById('btnMapEmptySetWorld')?.addEventListener('click', () => openAssetModal({ kind: 'world' }));
    document.getElementById('btnMapAddTown')?.addEventListener('click', () => openAssetModal({ kind: 'town' }));

    document.getElementById('btnMapZoomIn')?.addEventListener('click', () => zoomBy(1.28));
    document.getElementById('btnMapZoomOut')?.addEventListener('click', () => zoomBy(0.78));

    // Asset Modal bindings
    document.getElementById('btnCloseMapAssetModal')?.addEventListener('click', closeAssetModal);
    document.getElementById('btnCancelMapAssetModal')?.addEventListener('click', closeAssetModal);
    document.getElementById('tabMapAssetUpload')?.addEventListener('click', () => { ui.modalTab = 'upload'; syncModalTabs(); });
    document.getElementById('tabMapAssetUrl')?.addEventListener('click', () => { ui.modalTab = 'url'; syncModalTabs(); });
    document.getElementById('tabTownPlaceExisting')?.addEventListener('click', () => { ui.modalPlaceMode = 'existing'; syncModalPlaceModeTabs(); });
    document.getElementById('tabTownPlaceNew')?.addEventListener('click', () => { ui.modalPlaceMode = 'new'; syncModalPlaceModeTabs(); });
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
      if (ui.selectedPinId || ui.selectedClusterPinIds.length > 0) {
        ui.selectedPinId = null;
        ui.selectedClusterPinIds = [];
        renderRightSidebar(true);
        requestRender();
      }
    });
  }

  function refreshAllUi(forceSidebarRebuild = false) {
    if (!ui.initialized) return;
    updateToolbarState();
    renderTownSwitcher();
    renderBlueprintDrawer();
    renderRightSidebar(forceSidebarRebuild);
    renderSearchDropdown();
  }

  function locateNodeOnMap(nodeId) {
    const node = getNodeById(nodeId);
    if (node && node.category === 'mission') {
      return locateMissionOnMap(node);
    }
    const assignedTown = getTownForPlaceNode(nodeId);
    if (assignedTown) {
      ui.activeTownDetailId = assignedTown.id;
      ui.dismissedTownDetailId = null;
      ui.selectedPinId = null;
      ui.selectedClusterPinIds = [];
      ui.selectedNodeDetailId = null;
      ui.detailReturnToTownEditId = null;
      ui.sidebarTab = 'details';
      ui.sidebarOpen = true;
      flyToTown(assignedTown.id);
      renderRightSidebar(true);
      return true;
    }
    const pins = getPinsForNode(nodeId);
    if (pins.length === 0) {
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
    sanitizeCrop,
    sanitizeEdgeCrop,
    applyTownEdgeCrop,
    buildPlayModeClusters,
    pinLinkedEntriesNearby,
    getAssignedTownPlaceIds,

    init(bridgeApi) {
      bridge = bridgeApi;
      canvas = document.getElementById('mapCanvas');
      ctx = canvas ? canvas.getContext('2d') : null;
      if (!canvas || !ctx) return;
      ui.initialized = true;
      ui.sidebarOpen = window.innerWidth >= 768;
      bindCanvasEvents();
      bindUiEvents();
      setupToolbarKeyboardFallback();
      refreshAllUi(true);
    },

    activate() {
      ui.active = true;
      refreshAllUi(true);
      if (!ui.hasFittedOnce) {
        requestAnimationFrame(() => fitWorld(true));
      } else {
        requestRender();
      }
    },

    deactivate() {
      ui.active = false;
      exitPlacementMode();
      document.getElementById('mapSearchResults')?.classList.add('hidden');
    },

    renderFrame(now) {
      renderFrame(now);
    },

    requestRender() {
      requestRender();
    },

    setOverlayHidden(hidden) {
      ui.overlayHidden = Boolean(hidden);
      syncSidebarChrome();
    },

    onStateUpdated(forceRebuild = false) {
      if (!ui.initialized) return;
      refreshAllUi(Boolean(forceRebuild));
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
    },

    handleNewNodePinned(nodeId, target) {
      if (!nodeId || !target) return;
      addPin(nodeId, target);
      if (ui.active) {
        ui.selectedClusterPinIds = [];
        ui.selectedNodeDetailId = null;
        ui.activeTownDetailId = null;
        ui.detailReturnToTownEditId = null;
        ui.sidebarTab = 'details';
        ui.sidebarOpen = true;
        renderRightSidebar(true);
      }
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
