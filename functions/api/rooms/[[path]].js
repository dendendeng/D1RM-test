// functions/api/rooms/[[path]].js

const ROOM_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const ALLOWED_MAP_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const MAX_MAP_ASSET_BYTES = 15 * 1024 * 1024;
const DEFAULT_MAX_BUCKET_MB = 8000; // 8 GB safety buffer under R2's 10 GB-month free tier
const MAX_BUCKET_LIST_PAGES = 20;
const ASSET_ID_RE = /^[a-zA-Z0-9_-]{8,64}$/;

function resolveMaxBucketBytes(env) {
  const rawMb = env && env.MAX_BUCKET_MB !== undefined && env.MAX_BUCKET_MB !== ''
    ? Number(env.MAX_BUCKET_MB)
    : DEFAULT_MAX_BUCKET_MB;
  const mb = Number.isFinite(rawMb) && rawMb > 0 ? rawMb : DEFAULT_MAX_BUCKET_MB;
  return Math.floor(mb * 1000 * 1000);
}

async function checkBucketCapacity(bucket, incomingBytes, maxBucketBytes) {
  let usedBytes = 0;
  let cursor = undefined;
  let pages = 0;

  while (pages < MAX_BUCKET_LIST_PAGES) {
    const listed = await bucket.list({ cursor, limit: 1000 });
    const objects = Array.isArray(listed.objects) ? listed.objects : [];
    for (const obj of objects) {
      usedBytes += Number(obj.size) || 0;
      if (usedBytes + incomingBytes > maxBucketBytes) {
        return { allowed: false, usedBytes, limitBytes: maxBucketBytes };
      }
    }
    pages += 1;
    if (!listed.truncated || !listed.cursor) {
      return {
        allowed: usedBytes + incomingBytes <= maxBucketBytes,
        usedBytes,
        limitBytes: maxBucketBytes
      };
    }
    cursor = listed.cursor;
  }

  // Fail closed if the bucket exceeds MAX_BUCKET_LIST_PAGES objects
  return { allowed: false, usedBytes, limitBytes: maxBucketBytes };
}

function generateRoomCode(length = 6) {
  let code = '';
  const randomBytes = new Uint8Array(length);
  crypto.getRandomValues(randomBytes);
  for (let i = 0; i < length; i++) {
    code += ROOM_CHARS[randomBytes[i] % ROOM_CHARS.length];
  }
  return code;
}

async function hashPassword(roomCode, password) {
  const cleanPw = String(password || '');
  if (!cleanPw) return '';
  const encoder = new TextEncoder();
  const data = encoder.encode(`${roomCode}:${cleanPw}`);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
}

async function timingSafeHexEqual(a, b) {
  const encoder = new TextEncoder();
  const [digestA, digestB] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(String(a || ''))),
    crypto.subtle.digest('SHA-256', encoder.encode(String(b || '')))
  ]);
  const bytesA = new Uint8Array(digestA);
  const bytesB = new Uint8Array(digestB);
  if (typeof crypto.subtle.timingSafeEqual === 'function') {
    return crypto.subtle.timingSafeEqual(bytesA, bytesB);
  }
  let diff = 0;
  for (let i = 0; i < bytesA.length; i++) {
    diff |= bytesA[i] ^ bytesB[i];
  }
  return diff === 0;
}

async function verifyRoomPassword(db, roomCode, providedPw) {
  const row = await db
    .prepare('SELECT password_hash FROM rooms WHERE code = ?1')
    .bind(roomCode)
    .first();

  if (!row) {
    return { ok: false, status: 404, error: 'Room not found.' };
  }

  if (row.password_hash) {
    const candidateHash = await hashPassword(roomCode, providedPw || '');
    const match = await timingSafeHexEqual(candidateHash, row.password_hash);
    if (!match) {
      return { ok: false, status: 401, error: 'Password required or incorrect.', requiresPassword: true };
    }
  }

  return { ok: true, row };
}

async function readBoundedBody(request, maxBytes) {
  const clHeader = request.headers.get('Content-Length');
  if (clHeader !== null) {
    const declared = Number(clHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return { tooLarge: true };
    }
  }

  if (!request.body) {
    return { bytes: new Uint8Array(0) };
  }

  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { tooLarge: true };
      }
      chunks.push(value);
    }
  } catch (_) {
    return { error: 'Failed to read upload body.' };
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes: out };
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store'
    }
  });
}

export async function onRequest(context) {
  const { request, env, params } = context;
  const db = env.DB;

  if (!db) {
    return jsonResponse({ error: 'D1 database binding "DB" is missing.' }, 500);
  }

  const url = new URL(request.url);
  const pathSegments = Array.isArray(params.path)
    ? params.path
    : params.path
    ? [params.path]
    : [];
  const roomCode = (pathSegments[0] || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  const subAction = (pathSegments[1] || '').trim().toLowerCase();
  const assetId = (pathSegments[2] || '').trim();

  // -------------------------------------------------------------------------
  // 1. POST /api/rooms -> Create a new password-protected room in D1
  // -------------------------------------------------------------------------
  if (request.method === 'POST' && !roomCode) {
    let body = {};
    try {
      body = await request.json();
    } catch (_) {}

    const title = String(body.title || 'Untitled Campaign').trim().slice(0, 60) || 'Untitled Campaign';
    const rawPassword = String(body.password || '').trim();
    const creatorPasscode = String(body.creatorPasscode || '').trim();
    const expectedPasscode = String(env.CREATOR_PASSCODE || '').trim();

    if (!expectedPasscode) {
      return jsonResponse({ error: 'Creator passcode is not configured on the server.' }, 500);
    }

    if (!creatorPasscode || creatorPasscode !== expectedPasscode) {
      return jsonResponse({ error: 'Invalid creator passcode.' }, 403);
    }

    if (!rawPassword) {
      return jsonResponse({ error: 'A campaign password is required.' }, 400);
    }

    const initialData = JSON.stringify({ nodes: [], edges: [] });
    const now = Date.now();

    for (let attempt = 0; attempt < 6; attempt++) {
      const candidateCode = generateRoomCode(6);
      const pwHash = await hashPassword(candidateCode, rawPassword);
      try {
        await db
          .prepare(
            'INSERT INTO rooms (code, title, password_hash, data, revision, updated_at) VALUES (?1, ?2, ?3, ?4, 1, ?5)'
          )
          .bind(candidateCode, title, pwHash, initialData, now)
          .run();

        return jsonResponse({
          code: candidateCode,
          title,
          requiresPassword: true,
          data: { nodes: [], edges: [] },
          revision: 1,
          updated_at: now
        }, 201);
      } catch (err) {
        if (!String(err).includes('UNIQUE')) {
          return jsonResponse({ error: 'Failed to create room.' }, 500);
        }
      }
    }

    return jsonResponse({ error: 'Could not allocate a unique room code.' }, 500);
  }

  // -------------------------------------------------------------------------
  // 2. GET /api/rooms/:code/info -> Check room existence & password requirement
  // -------------------------------------------------------------------------
  if (request.method === 'GET' && roomCode && subAction === 'info') {
    const row = await db
      .prepare('SELECT code, title, password_hash FROM rooms WHERE code = ?1')
      .bind(roomCode)
      .first();

    if (!row) {
      return jsonResponse({ error: 'Room not found.' }, 404);
    }

    return jsonResponse({
      code: row.code,
      title: row.title,
      requiresPassword: Boolean(row.password_hash),
      mapAssetsEnabled: Boolean(env.MAPS_BUCKET)
    });
  }

  // -------------------------------------------------------------------------
  // 3. POST /api/rooms/:code/verify -> Verify room password before entering
  // -------------------------------------------------------------------------
  if (request.method === 'POST' && roomCode && subAction === 'verify') {
    let body = {};
    try {
      body = await request.json();
    } catch (_) {}

    const row = await db
      .prepare('SELECT code, title, password_hash FROM rooms WHERE code = ?1')
      .bind(roomCode)
      .first();

    if (!row) {
      return jsonResponse({ error: 'Room not found.' }, 404);
    }

    if (row.password_hash) {
      const candidateHash = await hashPassword(roomCode, body.password || '');
      if (candidateHash !== row.password_hash) {
        return jsonResponse({ error: 'Incorrect campaign password.' }, 401);
      }
    }

    return jsonResponse({
      ok: true,
      code: row.code,
      title: row.title
    });
  }

  // -------------------------------------------------------------------------
  // 4. GET /api/rooms/:code -> Fetch or poll room data (password protected)
  // -------------------------------------------------------------------------
  if (request.method === 'GET' && roomCode && !subAction) {
    const row = await db
      .prepare('SELECT code, title, password_hash, data, revision, updated_at FROM rooms WHERE code = ?1')
      .bind(roomCode)
      .first();

    if (!row) {
      return jsonResponse({ error: 'Room not found.' }, 404);
    }

    if (row.password_hash) {
      const providedPw = request.headers.get('X-Room-Password') || '';
      const candidateHash = await hashPassword(roomCode, providedPw);
      if (candidateHash !== row.password_hash) {
        return jsonResponse({ error: 'Password required or incorrect.', requiresPassword: true }, 401);
      }
    }

    const sinceRev = Number(url.searchParams.get('since') || 0);
    if (sinceRev > 0 && row.revision <= sinceRev) {
      return jsonResponse({
        unchanged: true,
        revision: row.revision
      });
    }

    return jsonResponse({
      code: row.code,
      title: row.title,
      data: row.data,
      revision: row.revision,
      updated_at: row.updated_at
    });
  }

  // -------------------------------------------------------------------------
  // 5. PUT /api/rooms/:code -> Save map edits to D1 (password protected)
  // -------------------------------------------------------------------------
  if (request.method === 'PUT' && roomCode && !subAction) {
    let body = {};
    try {
      body = await request.json();
    } catch (_) {
      return jsonResponse({ error: 'Invalid JSON payload.' }, 400);
    }

    if (!body.data || !Array.isArray(body.data.nodes) || !Array.isArray(body.data.edges)) {
      return jsonResponse({ error: 'Payload must contain data.nodes and data.edges arrays.' }, 400);
    }

    const existing = await db
      .prepare('SELECT password_hash FROM rooms WHERE code = ?1')
      .bind(roomCode)
      .first();

    if (!existing) {
      return jsonResponse({ error: 'Room not found.' }, 404);
    }

    if (existing.password_hash) {
      const providedPw = request.headers.get('X-Room-Password') || '';
      const candidateHash = await hashPassword(roomCode, providedPw);
      if (candidateHash !== existing.password_hash) {
        return jsonResponse({ error: 'Password required or incorrect.', requiresPassword: true }, 401);
      }
    }

    const serialized = JSON.stringify(body.data);
    const now = Date.now();

    const updated = await db
      .prepare(
        'UPDATE rooms SET data = ?1, revision = revision + 1, updated_at = ?2 WHERE code = ?3 RETURNING revision'
      )
      .bind(serialized, now, roomCode)
      .first();

    return jsonResponse({
      ok: true,
      revision: updated.revision,
      updated_at: now
    });
  }

  // -------------------------------------------------------------------------
  // 6. POST /api/rooms/:code/map-assets -> Upload map image to R2 (auth)
  // -------------------------------------------------------------------------
  if (request.method === 'POST' && roomCode && subAction === 'map-assets' && !assetId && pathSegments.length === 2) {
    if (!env.MAPS_BUCKET) {
      return jsonResponse({
        error: 'R2 bucket binding "MAPS_BUCKET" is not configured on the server.',
        r2NotConfigured: true
      }, 501);
    }

    const auth = await verifyRoomPassword(db, roomCode, request.headers.get('X-Room-Password') || '');
    if (!auth.ok) {
      return jsonResponse({
        error: auth.error,
        ...(auth.requiresPassword ? { requiresPassword: true } : {})
      }, auth.status);
    }

    const rawContentType = request.headers.get('Content-Type') || '';
    const contentType = rawContentType.split(';')[0].trim().toLowerCase();
    if (!ALLOWED_MAP_MIME_TYPES.has(contentType)) {
      return jsonResponse({ error: 'Unsupported image type. Allowed: PNG, JPEG, WebP, GIF.' }, 415);
    }

    const bodyResult = await readBoundedBody(request, MAX_MAP_ASSET_BYTES);
    if (bodyResult.tooLarge) {
      return jsonResponse({ error: 'Map image exceeds the 15 MB limit.' }, 413);
    }
    if (bodyResult.error) {
      return jsonResponse({ error: bodyResult.error }, 400);
    }
    if (!bodyResult.bytes || bodyResult.bytes.byteLength === 0) {
      return jsonResponse({ error: 'Empty image payload.' }, 400);
    }

    const maxBucketBytes = resolveMaxBucketBytes(env);
    const capacity = await checkBucketCapacity(env.MAPS_BUCKET, bodyResult.bytes.byteLength, maxBucketBytes);
    if (!capacity.allowed) {
      return jsonResponse({
        error: 'Cloud map storage limit reached. Use an external Image URL or delete unused maps.',
        storageLimitReached: true,
        usedBytes: capacity.usedBytes,
        limitBytes: capacity.limitBytes
      }, 507);
    }

    const newAssetId = crypto.randomUUID().replace(/-/g, '');
    const r2Key = `rooms/${roomCode}/${newAssetId}`;
    await env.MAPS_BUCKET.put(r2Key, bodyResult.bytes, {
      httpMetadata: { contentType }
    });

    return jsonResponse({
      ok: true,
      assetId: newAssetId,
      contentType,
      size: bodyResult.bytes.byteLength,
      url: `/api/rooms/${roomCode}/map-assets/${newAssetId}`
    }, 201);
  }

  // -------------------------------------------------------------------------
  // 7. GET /api/rooms/:code/map-assets/:assetId -> Stream map image (auth)
  // -------------------------------------------------------------------------
  if (request.method === 'GET' && roomCode && subAction === 'map-assets') {
    if (pathSegments.length !== 3 || !ASSET_ID_RE.test(assetId)) {
      return jsonResponse({ error: 'Invalid map asset ID.' }, 400);
    }
    if (!env.MAPS_BUCKET) {
      return jsonResponse({
        error: 'R2 bucket binding "MAPS_BUCKET" is not configured on the server.',
        r2NotConfigured: true
      }, 501);
    }

    const auth = await verifyRoomPassword(db, roomCode, request.headers.get('X-Room-Password') || '');
    if (!auth.ok) {
      return jsonResponse({
        error: auth.error,
        ...(auth.requiresPassword ? { requiresPassword: true } : {})
      }, auth.status);
    }

    const r2Key = `rooms/${roomCode}/${assetId}`;
    const obj = await env.MAPS_BUCKET.get(r2Key);
    if (!obj) {
      return jsonResponse({ error: 'Map asset not found.' }, 404);
    }

    const headers = {
      'Content-Type': obj.httpMetadata?.contentType || 'application/octet-stream',
      'Cache-Control': 'private, max-age=31536000, immutable'
    };
    if (obj.httpEtag) {
      headers['ETag'] = obj.httpEtag;
    }

    return new Response(obj.body, {
      status: 200,
      headers
    });
  }

  // -------------------------------------------------------------------------
  // 8. DELETE /api/rooms/:code/map-assets/:assetId -> Remove map image (auth)
  // -------------------------------------------------------------------------
  if (request.method === 'DELETE' && roomCode && subAction === 'map-assets') {
    if (pathSegments.length !== 3 || !ASSET_ID_RE.test(assetId)) {
      return jsonResponse({ error: 'Invalid map asset ID.' }, 400);
    }
    if (!env.MAPS_BUCKET) {
      return jsonResponse({
        error: 'R2 bucket binding "MAPS_BUCKET" is not configured on the server.',
        r2NotConfigured: true
      }, 501);
    }

    const auth = await verifyRoomPassword(db, roomCode, request.headers.get('X-Room-Password') || '');
    if (!auth.ok) {
      return jsonResponse({
        error: auth.error,
        ...(auth.requiresPassword ? { requiresPassword: true } : {})
      }, auth.status);
    }

    const r2Key = `rooms/${roomCode}/${assetId}`;
    await env.MAPS_BUCKET.delete(r2Key);
    return jsonResponse({ ok: true });
  }

  return jsonResponse({ error: 'Method or route not allowed.' }, 405);
}