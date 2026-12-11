'use strict';

// Our Quest activity service
// Collects hearts, emojis, comments, and Lantern Call pings/answers from
// visitors' browsers so totals are shared instead of per-device.
// Node.js built-in modules only — no npm dependencies.

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const DATA_FILE = path.join(__dirname, 'data.json');

const VALID_TYPES = new Set(['heart', 'emoji', 'comment', 'ping', 'answered']);
const MAX_BODY_BYTES = 16 * 1024; // events are tiny; reject anything bigger
const MAX_FIELD_LEN = 128;

// Wall content (posts & comments) limits — added so people can actually
// talk on the Quest Scroll, not just tap hearts.
const MAX_CONTENT_BODY_BYTES = 32 * 1024; // a 2,000-char post fits comfortably
const MAX_TEXT_LEN = 2000; // max chars in a post or comment body
const MAX_POSTS_STORED = 500; // oldest posts roll off beyond this
const POSTS_RETURNED = 200; // GET /posts returns at most this many, newest first
const MAX_COMMENTS_STORED = 5000; // total across all threads; oldest roll off

// ---------- persistence ----------

function emptyState() {
  return {
    totals: { heart: 0, emoji: 0, comment: 0, ping: 0, answered: 0 },
    areas: {}, // area -> { heart, emoji, comment, ping, answered }
    devices: {}, // deviceId -> last seen ISO timestamp (devices that DID something: heart/post/ping/presence/friend)
    visitors: {}, // deviceId -> last entered ISO timestamp (everyone who came through the front door, lookers included)
    friendAdds: 0, // total friend adds/requests accepted, platform-wide (a count only — no names, no graph)
    posts: [], // wall posts, oldest first: { id, deviceId, name, text, ts, edited }
    comments: [], // wall comments, oldest first: { id, postId, deviceId, name, text, ts, edited }
    pushSubs: [], // web-push subscriptions: { endpoint, keys: { p256dh, auth } }
    lastUpdated: null,
    startedAt: new Date().toISOString(),
  };
}

function cleanStoredPost(p) {
  if (!p || typeof p !== 'object') return null;
  if (typeof p.id !== 'string' || typeof p.text !== 'string') return null;
  return {
    id: p.id,
    deviceId: typeof p.deviceId === 'string' ? p.deviceId : null,
    name: typeof p.name === 'string' ? p.name : 'Anonymous',
    text: p.text,
    ts: typeof p.ts === 'string' ? p.ts : null,
    edited: typeof p.edited === 'string' ? p.edited : null,
  };
}

function cleanStoredComment(c) {
  if (!c || typeof c !== 'object') return null;
  if (typeof c.id !== 'string' || typeof c.postId !== 'string' || typeof c.text !== 'string') return null;
  return {
    id: c.id,
    postId: c.postId,
    deviceId: typeof c.deviceId === 'string' ? c.deviceId : null,
    name: typeof c.name === 'string' ? c.name : 'Anonymous',
    text: c.text,
    ts: typeof c.ts === 'string' ? c.ts : null,
    edited: typeof c.edited === 'string' ? c.edited : null,
  };
}

function cleanStoredSub(s) {
  if (!s || typeof s !== 'object') return null;
  if (typeof s.endpoint !== 'string' || !s.endpoint.startsWith('https://')) return null;
  if (!s.keys || typeof s.keys.p256dh !== 'string' || typeof s.keys.auth !== 'string') return null;
  return { endpoint: s.endpoint, keys: { p256dh: s.keys.p256dh, auth: s.keys.auth } };
}

function loadState() {
  try {
    const raw = fs.readFileSync(DATA_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    const state = emptyState();
    if (parsed && typeof parsed === 'object') {
      if (parsed.totals) {
        for (const t of VALID_TYPES) {
          if (Number.isFinite(parsed.totals[t])) state.totals[t] = parsed.totals[t];
        }
      }
      if (parsed.areas && typeof parsed.areas === 'object') state.areas = parsed.areas;
      if (parsed.devices && typeof parsed.devices === 'object') state.devices = parsed.devices;
      if (parsed.visitors && typeof parsed.visitors === 'object') state.visitors = parsed.visitors;
      if (Number.isFinite(parsed.friendAdds) && parsed.friendAdds >= 0) {
        state.friendAdds = Math.floor(parsed.friendAdds);
      }
      if (Array.isArray(parsed.posts)) {
        state.posts = parsed.posts.map(cleanStoredPost).filter(Boolean).slice(-MAX_POSTS_STORED);
      }
      if (Array.isArray(parsed.comments)) {
        state.comments = parsed.comments.map(cleanStoredComment).filter(Boolean).slice(-MAX_COMMENTS_STORED);
      }
      if (Array.isArray(parsed.pushSubs)) {
        state.pushSubs = parsed.pushSubs.map(cleanStoredSub).filter(Boolean).slice(-500);
      }
      if (parsed.lastUpdated) state.lastUpdated = parsed.lastUpdated;
      if (parsed.startedAt) state.startedAt = parsed.startedAt;
    }
    return state;
  } catch (err) {
    if (err.code !== 'ENOENT') {
      console.error('Could not read data file, starting fresh:', err.message);
    }
    return emptyState();
  }
}

let state = loadState();
let saveTimer = null;

function saveState() {
  // Debounce writes so a burst of events doesn't hammer the disk.
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    const tmp = DATA_FILE + '.tmp';
    try {
      fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
      fs.renameSync(tmp, DATA_FILE);
    } catch (err) {
      console.error('Could not save data file:', err.message);
    }
  }, 250);
}

function saveStateNow() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  try {
    const tmp = DATA_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, DATA_FILE);
  } catch (err) {
    console.error('Could not save data file:', err.message);
  }
}

// ---------- helpers ----------

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  });
  res.end(body);
}

function cleanField(value) {
  if (typeof value !== 'string') return null;
  const v = value.trim();
  if (!v || v.length > MAX_FIELD_LEN) return null;
  return v;
}

// Post / comment body text: required, non-empty once trimmed, capped.
function cleanText(value) {
  if (typeof value !== 'string') return null;
  const v = value.trim();
  if (!v || v.length > MAX_TEXT_LEN) return null;
  return v;
}

// Optional client timestamp: keep it only if it parses as a real date.
function cleanTs(value) {
  if (typeof value !== 'string') return null;
  const t = Date.parse(value);
  if (!Number.isFinite(t)) return null;
  return new Date(t).toISOString();
}

let idCounter = 0;
function makeId(prefix) {
  idCounter += 1;
  return (
    prefix +
    Date.now().toString(36) +
    '-' +
    idCounter.toString(36) +
    '-' +
    Math.floor(Math.random() * 0xffffffff).toString(36)
  );
}

// Reads and parses a JSON body with a size cap; calls back with (err, body).
function readJsonBody(req, maxBytes, cb) {
  const chunks = [];
  let size = 0;
  let tooBig = false;
  let done = false;

  req.on('data', (chunk) => {
    size += chunk.length;
    if (size > maxBytes) {
      tooBig = true;
      return;
    }
    chunks.push(chunk);
  });

  req.on('end', () => {
    if (done) return;
    done = true;
    if (tooBig) return cb('too large');
    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch (err) {
      return cb('invalid JSON');
    }
    if (!body || typeof body !== 'object') return cb('body must be a JSON object');
    cb(null, body);
  });

  req.on('error', () => {
    if (done) return;
    done = true;
    cb('could not read body');
  });
}

function commentCountFor(postId) {
  let n = 0;
  for (const c of state.comments) if (c.postId === postId) n += 1;
  return n;
}

function publicPost(p) {
  return {
    id: p.id,
    deviceId: p.deviceId,
    name: p.name,
    text: p.text,
    ts: p.ts,
    edited: p.edited || null,
    commentCount: commentCountFor(p.id),
  };
}

// ---------- web push (the buzz) ----------
// VAPID public key is public by design and lives here. The private key
// NEVER goes in the code or the repo: it is read from the VAPID_PRIVATE_JWK
// environment variable on the host. Without it, /push/key answers 503 and
// the site keeps ringing in-page only.

const VAPID_PUBLIC_KEY =
  'BMZ3SwrETv_GeGD2PtSrmmcV3P-4HxDOwc5u0bWo70jlhotrYKwL8hL0jt4IIaLq3nKGQygFcwFGt72l_JNbMm4';
const VAPID_SUBJECT = 'mailto:matthewduty26@gmail.com';

function vapidPrivateKey() {
  const raw = process.env.VAPID_PRIVATE_JWK;
  if (!raw) return null;
  try {
    return crypto.createPrivateKey({ key: JSON.parse(raw), format: 'jwk' });
  } catch (err) {
    console.error('VAPID_PRIVATE_JWK is set but unusable:', err.message);
    return null;
  }
}

function b64url(buf) {
  return Buffer.from(buf).toString('base64url');
}

function vapidJwt(audience, privateKey) {
  const header = b64url(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const payload = b64url(
    JSON.stringify({
      aud: audience,
      exp: Math.floor(Date.now() / 1000) + 12 * 60 * 60,
      sub: VAPID_SUBJECT,
    })
  );
  const signingInput = header + '.' + payload;
  const sig = crypto.sign('sha256', Buffer.from(signingInput), {
    key: privateKey,
    dsaEncoding: 'ieee-p1363',
  });
  return signingInput + '.' + b64url(sig);
}

function hmac(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest();
}

// RFC 8291 aes128gcm payload encryption, Node built-ins only.
function encryptPushPayload(sub, payloadText) {
  const uaPublic = Buffer.from(sub.keys.p256dh, 'base64url');
  const authSecret = Buffer.from(sub.keys.auth, 'base64url');
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const serverPublic = ecdh.getPublicKey(null, 'uncompressed');
  const sharedSecret = ecdh.computeSecret(uaPublic);

  const ikm = hmac(
    hmac(authSecret, sharedSecret),
    Buffer.concat([
      Buffer.from('WebPush: info\0', 'utf8'),
      uaPublic,
      serverPublic,
      Buffer.from([1]),
    ])
  );
  const salt = crypto.randomBytes(16);
  const prk = hmac(salt, ikm);
  const cek = hmac(
    prk,
    Buffer.concat([Buffer.from('Content-Encoding: aes128gcm\0', 'utf8'), Buffer.from([1])])
  ).subarray(0, 16);
  const nonce = hmac(
    prk,
    Buffer.concat([Buffer.from('Content-Encoding: nonce\0', 'utf8'), Buffer.from([1])])
  ).subarray(0, 12);

  const plain = Buffer.concat([Buffer.from(payloadText, 'utf8'), Buffer.from([2])]);
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const ciphertext = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);

  const rs = Buffer.alloc(4);
  rs.writeUInt32BE(4096, 0);
  return Buffer.concat([salt, rs, Buffer.from([serverPublic.length]), serverPublic, ciphertext]);
}

function sendPush(sub, payloadText) {
  return new Promise((resolve) => {
    const privateKey = vapidPrivateKey();
    if (!privateKey) return resolve({ ok: false, error: 'push not configured' });
    let endpoint;
    try {
      endpoint = new URL(sub.endpoint);
    } catch (err) {
      return resolve({ ok: false, error: 'bad endpoint' });
    }
    let body;
    let jwt;
    try {
      body = encryptPushPayload(sub, payloadText);
      jwt = vapidJwt(endpoint.origin, privateKey);
    } catch (err) {
      return resolve({ ok: false, error: 'encrypt/sign failed: ' + err.message });
    }
    const req = https.request(
      endpoint,
      {
        method: 'POST',
        headers: {
          Authorization: 'vapid t=' + jwt + ', k=' + VAPID_PUBLIC_KEY,
          'Content-Encoding': 'aes128gcm',
          'Content-Type': 'application/octet-stream',
          'Content-Length': body.length,
          TTL: '60',
        },
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode }));
      }
    );
    req.on('error', (err) => resolve({ ok: false, error: err.message }));
    req.write(body);
    req.end();
  });
}

// Buzz every subscribed phone about a call. Dead subscriptions
// (404/410 from the push service) are dropped from the list.
async function pushBuzzAll(name) {
  const payload = JSON.stringify({
    title: 'Our Quest — incoming call',
    body: name + ' is calling you on Our Quest. Open Our Quest to answer.',
  });
  const results = await Promise.all(state.pushSubs.map((s) => sendPush(s, payload)));
  let sent = 0;
  let changed = false;
  results.forEach((r, i) => {
    if (r.ok) sent += 1;
    if (r.status === 404 || r.status === 410) {
      state.pushSubs[i] = null;
      changed = true;
    }
  });
  if (changed) {
    state.pushSubs = state.pushSubs.filter(Boolean);
    saveState();
  }
  return sent;
}

// ---------- live ring channel (Server-Sent Events) ----------
// Pages that are OPEN hold one /events stream each, keyed by deviceId.
// A POST /ring pushes a "ring" event down the callee's stream instantly —
// no polling — so an incoming call can light up the phone button right
// away. Streams are memory-only: nothing about a ring is stored, and a
// redeploy simply drops live streams (pages reconnect on their own).

const sseClients = new Map(); // deviceId -> Set<res>

function sseSend(res, event, data) {
  try {
    res.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n');
  } catch (err) {
    // Stream already gone; the close handler cleans the registry up.
  }
}

function sseDeliver(deviceId, event, data) {
  const set = sseClients.get(deviceId);
  if (!set) return 0;
  let n = 0;
  for (const res of set) {
    sseSend(res, event, data);
    n += 1;
  }
  return n;
}

function sseBroadcastOthers(exceptDeviceId, event, data) {
  let n = 0;
  for (const [id, set] of sseClients) {
    if (id === exceptDeviceId) continue;
    for (const res of set) {
      sseSend(res, event, data);
      n += 1;
    }
  }
  return n;
}

// Keepalive: a comment line every 25s keeps proxies from idling the
// stream out (research: stay under the ~100s idle limits) and lets dead
// streams surface as write errors.
setInterval(() => {
  for (const set of sseClients.values()) {
    for (const res of set) {
      try {
        res.write(': keepalive\n\n');
      } catch (err) {
        // cleaned up by the close handler
      }
    }
  }
}, 25000);

// ---------- room presence (numbers only, no names) ----------
// A visitor's browser sends a small heartbeat (POST /presence) every
// ~30 seconds while a room is open: just its anonymous deviceId and the
// room's name. We keep, per device, only the room it is in right now
// and when it last checked in — in memory only, never on disk, never
// sent back out. What the charts read is a head-count per room, and a
// device falls off the count ~75 seconds after its last heartbeat, so
// the numbers are always "in the room right now", never a history.

const PRESENCE_TTL_MS = 75 * 1000;
const presence = new Map(); // deviceId -> { room, ts } — memory only

function presenceBeat(deviceId, room) {
  if (!room) {
    presence.delete(deviceId);
    return;
  }
  presence.set(deviceId, { room, ts: Date.now() });
}

function roomsNow() {
  const cutoff = Date.now() - PRESENCE_TTL_MS;
  const counts = {};
  let total = 0;
  for (const [deviceId, p] of presence) {
    if (p.ts < cutoff) {
      presence.delete(deviceId);
      continue;
    }
    counts[p.room] = (counts[p.room] || 0) + 1;
    total += 1;
  }
  return { roomsNow: counts, inRoomsNow: total };
}

// ---------- server ----------

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const pathname = url.pathname;

  // CORS preflight
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '86400',
      'Content-Length': '0',
    });
    res.end();
    return;
  }

  if (req.method === 'GET' && pathname === '/health') {
    sendJson(res, 200, { ok: true });
    return;
  }

  if (req.method === 'GET' && pathname === '/totals') {
    const now = roomsNow();
    sendJson(res, 200, {
      totals: state.totals,
      areas: state.areas,
      deviceCount: Object.keys(state.devices).length,
      visitorCount: Object.keys(state.visitors).length,
      friendAdds: state.friendAdds,
      countLabels: {
        visitorCount: 'everyone who came in (entered through the front door, lookers included)',
        deviceCount: 'devices that did something (heart, post, ping, presence, friend add)',
        friendAdds: 'friend requests/adds accepted, platform-wide total',
      },
      roomsNow: now.roomsNow,
      inRoomsNow: now.inRoomsNow,
      lastUpdated: state.lastUpdated,
      startedAt: state.startedAt,
    });
    return;
  }

  if (req.method === 'POST' && pathname === '/event') {
    const chunks = [];
    let size = 0;
    let tooBig = false;

    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        tooBig = true;
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (tooBig) {
        sendJson(res, 413, { ok: false, error: 'body too large' });
        return;
      }

      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch (err) {
        sendJson(res, 400, { ok: false, error: 'invalid JSON' });
        return;
      }

      if (!body || typeof body !== 'object') {
        sendJson(res, 400, { ok: false, error: 'body must be a JSON object' });
        return;
      }

      const type = cleanField(body.type);
      if (!type || !VALID_TYPES.has(type)) {
        sendJson(res, 400, {
          ok: false,
          error: 'type must be one of: heart, emoji, comment, ping, answered',
        });
        return;
      }

      const area = cleanField(body.area);
      if (!area) {
        sendJson(res, 400, { ok: false, error: 'area is required (string, max 128 chars)' });
        return;
      }

      const deviceId = cleanField(body.deviceId);
      if (!deviceId) {
        sendJson(res, 400, { ok: false, error: 'deviceId is required (string, max 128 chars)' });
        return;
      }

      // Increment counters.
      state.totals[type] += 1;
      if (!state.areas[area]) {
        state.areas[area] = { heart: 0, emoji: 0, comment: 0, ping: 0, answered: 0 };
      }
      state.areas[area][type] += 1;
      state.devices[deviceId] = new Date().toISOString();
      state.lastUpdated = new Date().toISOString();
      saveState();

      sendJson(res, 200, {
        ok: true,
        type,
        area,
        total: state.totals[type],
        areaTotal: state.areas[area][type],
        lastUpdated: state.lastUpdated,
      });
    });

    req.on('error', () => {
      sendJson(res, 400, { ok: false, error: 'could not read body' });
    });
    return;
  }

  // ---------- wall content: posts & comments ----------
  // Content endpoints carry words, not counts — the counters above are
  // untouched by these (the site still reports hearts/comments via /event).

  if (req.method === 'POST' && pathname === '/post') {
    readJsonBody(req, MAX_CONTENT_BODY_BYTES, (err, body) => {
      if (err === 'too large') {
        sendJson(res, 413, { ok: false, error: 'body too large' });
        return;
      }
      if (err) {
        sendJson(res, 400, { ok: false, error: err });
        return;
      }

      const deviceId = cleanField(body.deviceId);
      if (!deviceId) {
        sendJson(res, 400, { ok: false, error: 'deviceId is required (string, max 128 chars)' });
        return;
      }
      const text = cleanText(body.text);
      if (!text) {
        sendJson(res, 400, {
          ok: false,
          error: 'text is required (non-empty string, max ' + MAX_TEXT_LEN + ' chars)',
        });
        return;
      }

      const post = {
        id: makeId('p_'),
        deviceId,
        name: cleanField(body.name) || 'Anonymous',
        text,
        ts: cleanTs(body.ts) || new Date().toISOString(),
        edited: null, // set to an ISO timestamp by POST /post/edit
      };
      state.posts.push(post);
      while (state.posts.length > MAX_POSTS_STORED) state.posts.shift();
      state.devices[deviceId] = new Date().toISOString();
      state.lastUpdated = new Date().toISOString();
      saveState();

      sendJson(res, 200, { ok: true, post: publicPost(post) });
    });
    return;
  }

  if (req.method === 'GET' && pathname === '/posts') {
    const posts = state.posts.slice(-POSTS_RETURNED).reverse().map(publicPost);
    sendJson(res, 200, { ok: true, posts, count: posts.length });
    return;
  }

  if (req.method === 'POST' && pathname === '/comment') {
    readJsonBody(req, MAX_CONTENT_BODY_BYTES, (err, body) => {
      if (err === 'too large') {
        sendJson(res, 413, { ok: false, error: 'body too large' });
        return;
      }
      if (err) {
        sendJson(res, 400, { ok: false, error: err });
        return;
      }

      const deviceId = cleanField(body.deviceId);
      if (!deviceId) {
        sendJson(res, 400, { ok: false, error: 'deviceId is required (string, max 128 chars)' });
        return;
      }
      // postId may be a server post id OR a built-in site post id (string) —
      // comments key off the string either way, so built-in posts work too.
      const postId = cleanField(body.postId);
      if (!postId) {
        sendJson(res, 400, { ok: false, error: 'postId is required (string, max 128 chars)' });
        return;
      }
      const text = cleanText(body.text);
      if (!text) {
        sendJson(res, 400, {
          ok: false,
          error: 'text is required (non-empty string, max ' + MAX_TEXT_LEN + ' chars)',
        });
        return;
      }

      const comment = {
        id: makeId('c_'),
        postId,
        deviceId,
        name: cleanField(body.name) || 'Anonymous',
        text,
        ts: cleanTs(body.ts) || new Date().toISOString(),
        edited: null, // set to an ISO timestamp by POST /comment/edit
      };
      state.comments.push(comment);
      while (state.comments.length > MAX_COMMENTS_STORED) state.comments.shift();
      state.devices[deviceId] = new Date().toISOString();
      state.lastUpdated = new Date().toISOString();
      saveState();

      sendJson(res, 200, { ok: true, comment });
    });
    return;
  }

  if (req.method === 'GET' && pathname === '/comments') {
    const postId = url.searchParams.get('postId');
    if (postId) {
      const comments = state.comments.filter((c) => c.postId === postId);
      sendJson(res, 200, { ok: true, postId, comments, count: comments.length });
      return;
    }
    // No postId: a map of postId -> comments (oldest first per thread),
    // covering every stored thread, built-in site posts included.
    const commentsByPost = {};
    for (const c of state.comments) {
      if (!commentsByPost[c.postId]) commentsByPost[c.postId] = [];
      commentsByPost[c.postId].push(c);
    }
    sendJson(res, 200, { ok: true, commentsByPost });
    return;
  }

  // ---------- wall content: edit & erase ----------
  // A person can fix or take back their OWN wall posts and comments: the
  // deviceId on the request must match the one stored with the content.
  // Somebody else's words are not yours to touch (403), and content that
  // is not here answers 404. Erasing a post takes its comments with it.
  // Messages are NOT wall content and are deliberately out of scope here:
  // no edit, no erase for messages (House Rule 49 — messages stand).

  if (req.method === 'POST' && pathname === '/post/edit') {
    readJsonBody(req, MAX_CONTENT_BODY_BYTES, (err, body) => {
      if (err === 'too large') {
        sendJson(res, 413, { ok: false, error: 'body too large' });
        return;
      }
      if (err) {
        sendJson(res, 400, { ok: false, error: err });
        return;
      }

      const id = cleanField(body.id);
      if (!id) {
        sendJson(res, 400, { ok: false, error: 'id is required (string, max 128 chars)' });
        return;
      }
      const deviceId = cleanField(body.deviceId);
      if (!deviceId) {
        sendJson(res, 400, { ok: false, error: 'deviceId is required (string, max 128 chars)' });
        return;
      }
      const post = state.posts.find((p) => p.id === id);
      if (!post) {
        sendJson(res, 404, { ok: false, error: 'post not found' });
        return;
      }
      if (post.deviceId !== deviceId) {
        sendJson(res, 403, { ok: false, error: 'you can only edit your own posts' });
        return;
      }
      const text = cleanText(body.text);
      if (!text) {
        sendJson(res, 400, {
          ok: false,
          error: 'text is required (non-empty string, max ' + MAX_TEXT_LEN + ' chars)',
        });
        return;
      }

      post.text = text;
      post.edited = new Date().toISOString();
      state.devices[deviceId] = new Date().toISOString();
      state.lastUpdated = new Date().toISOString();
      saveState();

      sendJson(res, 200, { ok: true, post: publicPost(post) });
    });
    return;
  }

  if (req.method === 'POST' && pathname === '/post/delete') {
    readJsonBody(req, MAX_CONTENT_BODY_BYTES, (err, body) => {
      if (err === 'too large') {
        sendJson(res, 413, { ok: false, error: 'body too large' });
        return;
      }
      if (err) {
        sendJson(res, 400, { ok: false, error: err });
        return;
      }

      const id = cleanField(body.id);
      if (!id) {
        sendJson(res, 400, { ok: false, error: 'id is required (string, max 128 chars)' });
        return;
      }
      const deviceId = cleanField(body.deviceId);
      if (!deviceId) {
        sendJson(res, 400, { ok: false, error: 'deviceId is required (string, max 128 chars)' });
        return;
      }
      const ix = state.posts.findIndex((p) => p.id === id);
      if (ix < 0) {
        sendJson(res, 404, { ok: false, error: 'post not found' });
        return;
      }
      if (state.posts[ix].deviceId !== deviceId) {
        sendJson(res, 403, { ok: false, error: 'you can only erase your own posts' });
        return;
      }

      state.posts.splice(ix, 1);
      // The post's comments go with it — a thread does not outlive its post.
      const before = state.comments.length;
      state.comments = state.comments.filter((c) => c.postId !== id);
      const removedComments = before - state.comments.length;
      state.devices[deviceId] = new Date().toISOString();
      state.lastUpdated = new Date().toISOString();
      saveState();

      sendJson(res, 200, { ok: true, id, removedComments });
    });
    return;
  }

  if (req.method === 'POST' && pathname === '/comment/edit') {
    readJsonBody(req, MAX_CONTENT_BODY_BYTES, (err, body) => {
      if (err === 'too large') {
        sendJson(res, 413, { ok: false, error: 'body too large' });
        return;
      }
      if (err) {
        sendJson(res, 400, { ok: false, error: err });
        return;
      }

      const id = cleanField(body.id);
      if (!id) {
        sendJson(res, 400, { ok: false, error: 'id is required (string, max 128 chars)' });
        return;
      }
      const deviceId = cleanField(body.deviceId);
      if (!deviceId) {
        sendJson(res, 400, { ok: false, error: 'deviceId is required (string, max 128 chars)' });
        return;
      }
      const comment = state.comments.find((c) => c.id === id);
      if (!comment) {
        sendJson(res, 404, { ok: false, error: 'comment not found' });
        return;
      }
      if (comment.deviceId !== deviceId) {
        sendJson(res, 403, { ok: false, error: 'you can only edit your own comments' });
        return;
      }
      const text = cleanText(body.text);
      if (!text) {
        sendJson(res, 400, {
          ok: false,
          error: 'text is required (non-empty string, max ' + MAX_TEXT_LEN + ' chars)',
        });
        return;
      }

      comment.text = text;
      comment.edited = new Date().toISOString();
      state.devices[deviceId] = new Date().toISOString();
      state.lastUpdated = new Date().toISOString();
      saveState();

      sendJson(res, 200, { ok: true, comment });
    });
    return;
  }

  if (req.method === 'POST' && pathname === '/comment/delete') {
    readJsonBody(req, MAX_CONTENT_BODY_BYTES, (err, body) => {
      if (err === 'too large') {
        sendJson(res, 413, { ok: false, error: 'body too large' });
        return;
      }
      if (err) {
        sendJson(res, 400, { ok: false, error: err });
        return;
      }

      const id = cleanField(body.id);
      if (!id) {
        sendJson(res, 400, { ok: false, error: 'id is required (string, max 128 chars)' });
        return;
      }
      const deviceId = cleanField(body.deviceId);
      if (!deviceId) {
        sendJson(res, 400, { ok: false, error: 'deviceId is required (string, max 128 chars)' });
        return;
      }
      const ix = state.comments.findIndex((c) => c.id === id);
      if (ix < 0) {
        sendJson(res, 404, { ok: false, error: 'comment not found' });
        return;
      }
      if (state.comments[ix].deviceId !== deviceId) {
        sendJson(res, 403, { ok: false, error: 'you can only erase your own comments' });
        return;
      }

      state.comments.splice(ix, 1);
      state.devices[deviceId] = new Date().toISOString();
      state.lastUpdated = new Date().toISOString();
      saveState();

      sendJson(res, 200, { ok: true, id });
    });
    return;
  }

  // ---------- web push endpoints ----------

  if (req.method === 'GET' && pathname === '/push/key') {
    if (!vapidPrivateKey()) {
      sendJson(res, 503, { ok: false, error: 'push is not configured on the server yet' });
      return;
    }
    sendJson(res, 200, { ok: true, publicKey: VAPID_PUBLIC_KEY });
    return;
  }

  if (req.method === 'POST' && pathname === '/push/subscribe') {
    readJsonBody(req, MAX_CONTENT_BODY_BYTES, (err, body) => {
      if (err === 'too large') {
        sendJson(res, 413, { ok: false, error: 'body too large' });
        return;
      }
      if (err) {
        sendJson(res, 400, { ok: false, error: err });
        return;
      }
      const sub = cleanStoredSub(body);
      if (!sub) {
        sendJson(res, 400, { ok: false, error: 'a subscription with an https endpoint and keys is required' });
        return;
      }
      const existing = state.pushSubs.findIndex((s) => s.endpoint === sub.endpoint);
      if (existing >= 0) state.pushSubs[existing] = sub;
      else state.pushSubs.push(sub);
      while (state.pushSubs.length > 500) state.pushSubs.shift();
      state.lastUpdated = new Date().toISOString();
      saveState();
      sendJson(res, 200, { ok: true, subscriptions: state.pushSubs.length });
    });
    return;
  }

  // ---------- live ring channel endpoints ----------

  if (req.method === 'GET' && pathname === '/events') {
    const deviceId = cleanField(url.searchParams.get('deviceId'));
    if (!deviceId) {
      sendJson(res, 400, { ok: false, error: 'deviceId is required (string, max 128 chars)' });
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'Access-Control-Allow-Origin': '*',
      'X-Accel-Buffering': 'no',
    });
    if (!sseClients.has(deviceId)) sseClients.set(deviceId, new Set());
    sseClients.get(deviceId).add(res);
    state.devices[deviceId] = new Date().toISOString();
    sseSend(res, 'hello', { ok: true, online: sseClients.size });
    req.on('close', () => {
      const set = sseClients.get(deviceId);
      if (set) {
        set.delete(res);
        if (set.size === 0) sseClients.delete(deviceId);
      }
    });
    return;
  }

  // POST /ring { deviceId, name, to? } — ring one device, or every other
  // open page when "to" is omitted (the town model: Lantern Call rings
  // your people; pages show the caller's name either way).
  // POST /ring-end { deviceId, name, to? } — stop the ringing (answered,
  // declined, or caller hung up).
  if (req.method === 'POST' && (pathname === '/ring' || pathname === '/ring-end')) {
    readJsonBody(req, MAX_BODY_BYTES, (err, body) => {
      if (err === 'too large') {
        sendJson(res, 413, { ok: false, error: 'body too large' });
        return;
      }
      if (err) {
        sendJson(res, 400, { ok: false, error: err });
        return;
      }
      const deviceId = cleanField(body.deviceId);
      if (!deviceId) {
        sendJson(res, 400, { ok: false, error: 'deviceId is required (string, max 128 chars)' });
        return;
      }
      const name = cleanField(body.name) || 'Someone';
      const to = cleanField(body.to);
      const event = pathname === '/ring' ? 'ring' : 'ring-end';
      const payload = { from: deviceId, name, ts: new Date().toISOString() };
      const delivered = to
        ? sseDeliver(to, event, payload)
        : sseBroadcastOthers(deviceId, event, payload);
      if (pathname === '/ring') {
        // The buzz: also wake subscribed phones whose page is closed.
        pushBuzzAll(name)
          .then((buzzed) => sendJson(res, 200, { ok: true, delivered, buzzed }))
          .catch(() => sendJson(res, 200, { ok: true, delivered, buzzed: 0 }));
      } else {
        sendJson(res, 200, { ok: true, delivered });
      }
    });
    return;
  }

  // ---------- door visits & friend adds (counts only) ----------
  // POST /visit { deviceId } — a visitor came through the front door.
  // Matthew's rule (2026-12-11): count EVERYONE who comes in, even if
  // they only look around and never tap anything. This registers the
  // device in the visitors set ONLY — it does not touch devices (that
  // count keeps its meaning: devices that did something) and stores
  // nothing but the anonymous deviceId and a timestamp.
  if (req.method === 'POST' && pathname === '/visit') {
    readJsonBody(req, MAX_BODY_BYTES, (err, body) => {
      if (err === 'too large') {
        sendJson(res, 413, { ok: false, error: 'body too large' });
        return;
      }
      if (err) {
        sendJson(res, 400, { ok: false, error: err });
        return;
      }
      const deviceId = cleanField(body.deviceId);
      if (!deviceId) {
        sendJson(res, 400, { ok: false, error: 'deviceId is required (string, max 128 chars)' });
        return;
      }
      state.visitors[deviceId] = new Date().toISOString();
      state.lastUpdated = new Date().toISOString();
      saveState();
      sendJson(res, 200, { ok: true, visitorCount: Object.keys(state.visitors).length });
    });
    return;
  }

  // POST /friend { deviceId, friendId? } — one friend add/request was
  // accepted on a visitor's device. The chart needs the real platform
  // total, so this is a plain counter: friendId is accepted for future
  // use but deliberately NOT stored — no social graph, no names.
  // A friend add is also "doing something", so the device joins the
  // devices set like it does for posts and events.
  if (req.method === 'POST' && pathname === '/friend') {
    readJsonBody(req, MAX_BODY_BYTES, (err, body) => {
      if (err === 'too large') {
        sendJson(res, 413, { ok: false, error: 'body too large' });
        return;
      }
      if (err) {
        sendJson(res, 400, { ok: false, error: err });
        return;
      }
      const deviceId = cleanField(body.deviceId);
      if (!deviceId) {
        sendJson(res, 400, { ok: false, error: 'deviceId is required (string, max 128 chars)' });
        return;
      }
      state.friendAdds += 1;
      state.devices[deviceId] = new Date().toISOString();
      state.lastUpdated = new Date().toISOString();
      saveState();
      sendJson(res, 200, { ok: true, friendAdds: state.friendAdds });
    });
    return;
  }

  // ---------- room presence endpoints ----------
  // POST /presence { deviceId, room } — one heartbeat. An empty or
  // missing room checks the device out (it left the room / the page
  // closed). Counts only: the answer carries no device information.
  if (req.method === 'POST' && pathname === '/presence') {
    readJsonBody(req, MAX_BODY_BYTES, (err, body) => {
      if (err === 'too large') {
        sendJson(res, 413, { ok: false, error: 'body too large' });
        return;
      }
      if (err) {
        sendJson(res, 400, { ok: false, error: err });
        return;
      }
      const deviceId = cleanField(body.deviceId);
      if (!deviceId) {
        sendJson(res, 400, { ok: false, error: 'deviceId is required (string, max 128 chars)' });
        return;
      }
      const room = cleanField(body.room); // null when empty/missing = check-out
      presenceBeat(deviceId, room);
      // A heartbeat is real activity (added 2026-12-09, counter fix):
      // count the device among the known devices and let the server's
      // last-activity time move. Before this, presence was memory-only,
      // so a whole afternoon of people in rooms left deviceCount and
      // lastUpdated untouched and the stat charts looked frozen even
      // while the rooms were busy.
      state.devices[deviceId] = new Date().toISOString();
      state.lastUpdated = new Date().toISOString();
      saveState();
      const now = roomsNow();
      sendJson(res, 200, { ok: true, roomsNow: now.roomsNow, inRoomsNow: now.inRoomsNow });
    });
    return;
  }

  // GET /presence — the counts on their own, for anything that does
  // not want the full /totals payload.
  if (req.method === 'GET' && pathname === '/presence') {
    const now = roomsNow();
    sendJson(res, 200, { ok: true, roomsNow: now.roomsNow, inRoomsNow: now.inRoomsNow });
    return;
  }

  sendJson(res, 404, { ok: false, error: 'not found' });
});

server.listen(PORT, () => {
  console.log(`Our Quest activity service listening on port ${PORT}`);
  console.log(`Data file: ${DATA_FILE}`);
});

process.on('SIGTERM', () => {
  saveStateNow();
  server.close(() => process.exit(0));
});
process.on('SIGINT', () => {
  saveStateNow();
  server.close(() => process.exit(0));
});
