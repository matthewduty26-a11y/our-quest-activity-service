'use strict';

// Our Quest activity service
// Collects hearts, emojis, comments, and Lantern Call pings/answers from
// visitors' browsers so totals are shared instead of per-device.
// Node.js built-in modules only — no npm dependencies.

const http = require('http');
const fs = require('fs');
const path = require('path');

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
    devices: {}, // deviceId -> last seen ISO timestamp (count of known devices only; no personal data)
    posts: [], // wall posts, oldest first: { id, deviceId, name, text, ts }
    comments: [], // wall comments, oldest first: { id, postId, deviceId, name, text, ts }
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
  };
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
      if (Array.isArray(parsed.posts)) {
        state.posts = parsed.posts.map(cleanStoredPost).filter(Boolean).slice(-MAX_POSTS_STORED);
      }
      if (Array.isArray(parsed.comments)) {
        state.comments = parsed.comments.map(cleanStoredComment).filter(Boolean).slice(-MAX_COMMENTS_STORED);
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
    commentCount: commentCountFor(p.id),
  };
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
    sendJson(res, 200, {
      totals: state.totals,
      areas: state.areas,
      deviceCount: Object.keys(state.devices).length,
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
