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

// ---------- persistence ----------

function emptyState() {
  return {
    totals: { heart: 0, emoji: 0, comment: 0, ping: 0, answered: 0 },
    areas: {}, // area -> { heart, emoji, comment, ping, answered }
    devices: {}, // deviceId -> last seen ISO timestamp (count of known devices only; no personal data)
    lastUpdated: null,
    startedAt: new Date().toISOString(),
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
