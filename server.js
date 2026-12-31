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
// Safety-net token (Matthew, 2026-12-25): /state-export and
// /state-import answer only when the SHA-256 of the x-oq-state-token
// header matches this env var. The server holds only the hash, so the
// hash itself is not the key and can travel openly; the token never
// leaves Roman's side. Unset = both routes stay dark (404).
const STATE_TOKEN_SHA256 = process.env.OQ_STATE_TOKEN_SHA256 || '';
const DATA_FILE = path.join(__dirname, 'data.json');

const VALID_TYPES = new Set(['heart', 'emoji', 'comment', 'ping', 'answered', 'thumb']);
// The door's one question (Dec 26, 2026): "How did you find us?" —
// the only choices the door offers. Answers are aggregate counts
// only: the foundUs bucket in the state holds one number per
// choice, and nothing about the person who tapped is stored
// with an answer.
const FOUND_US_CHOICES = ['friend', 'facebook', 'play', 'youtube', 'search', 'stumbled'];
// Per-app open counts (Dec 26, 2026): Matthew's standing order is
// "put all our popular apps at the top of the page" — ranked by
// REAL opens. The appOpens bucket holds one aggregate number per
// app: how many times that app was opened, and nothing else. No
// name, no email and no per-device record rides with an open —
// the same counts-only rule as foundUs. The names are the All
// Areas grid's settled display names (plus one route name used
// inside CineQuest); anything else is refused, so the bucket can
// only ever hold real app names.
const APP_OPEN_NAMES = [
  'Home — Posting Wall', 'Home', 'Quest Flips', 'Business Center', 'Quest Tickets and Merch', 'CineQuest', 'CineQuest Games', 'CineQuest Movies', 'Quest Mail', 'Bros Mail', 'Buddy Messages', 'Complaints Box', 'News', 'Community News', 'House Rules', 'Idea Center', 'Settings', 'Moose', 'Video Editor', 'Face Fun', 'Builders Board', 'Work Board', 'Lawn Care Board', 'Neighbor Hands', 'Hour Bank', 'Quest Family and Care', 'Village Stroll', 'The Park', 'Creators Collide', 'Birthday Wall', 'True Price Meter', 'Quest Market and Trail', 'Lost Lantern', 'Quest Purse', 'Porch Clubs', 'Borrow Barn', 'Free Porch', 'Town RSVP', 'Our Quest Ave.', 'Wish Compass', 'Convenient Spots', 'Check Your Neighborhood', 'Boost Button', 'Everything Pass', 'Crew of Two', 'Giant Chest Day', 'Village Green Board', 'Question of the Day', 'Quest DJ Booth', 'Treasure Tags', 'Style Quest Boards', 'Been-There Circles', 'My Quest Home Base', 'Maker How-To Shelf', 'Quest Stall Room', 'Shop Scribbles', 'Quest Endorsements', 'Treasure Box Club', 'One Honest Grade', 'Reunion Rooms', 'Almost Met You', 'Captain\'s Passport', 'Kick It', 'Compadres', 'Shop', 'Quest Retro Games and Media',
];
const MAX_BODY_BYTES = 16 * 1024; // events are tiny; reject anything bigger
const MAX_FIELD_LEN = 128;

// Wall content (posts & comments) limits — added so people can actually
// talk on the Quest Scroll, not just tap hearts.
const MAX_CONTENT_BODY_BYTES = 32 * 1024; // a 2,000-char post fits comfortably
const MAX_TEXT_LEN = 2000; // max chars in a post or comment body
const MAX_POSTS_STORED = 500; // oldest posts roll off beyond this
const POSTS_RETURNED = 200; // GET /posts returns at most this many, newest first
const MAX_COMMENTS_STORED = 5000; // total across all threads; oldest roll off
const MAX_MESSAGES_STORED = 5000; // direct messages, total; oldest roll off
// Code cards (Dec 19, wall code cards travel to every device): a post may
// carry ONE code card { label, code }. The code is data, never code to
// run — it is stored and handed back byte-for-byte (no trim, no quote
// conversion, and never cut off mid-snippet: over the cap the card is
// absent, not truncated — a half snippet is broken code).
const MAX_CODECARD_LABEL_LEN = 120; // the card's file-name label
const MAX_CODECARD_CODE_LEN = 20000; // the snippet itself
// POST /post gets a bigger body budget than the other content endpoints:
// a max-size code card (20,000 chars, multi-byte ones included) riding
// with a max-size post text must still fit. Comments/edits keep the
// smaller MAX_CONTENT_BODY_BYTES above, exactly as today.
const MAX_POST_BODY_BYTES = 96 * 1024;
// Profile spot records (Dec 27, 2026 — Matthew's ruling: "should be an
// email when you sign in"; everybody gets a spot to build their profile,
// and the profile rides with the sign-in identifier). A profile picture
// is a downscaled data URL (the site's own 256px JPEG runs ~15-30 KB of
// base64), so /profile/save gets a bigger body budget than the event
// endpoints, and the picture field gets its own cap.
const MAX_PROFILE_BODY_BYTES = 192 * 1024;
const MAX_PROFILE_PIC_LEN = 140000; // chars; a 256px photo fits with room to spare
const MAX_PROFILE_NAME_LEN = 80;
const MAX_PROFILE_ABOUT_LEN = 300;
const PROFILE_STATUSES = ['Single', 'In a relationship', 'Married', "It's complicated"];
const MAX_PROFILE_TOWN_LEN = 60;
// Where-you're-from (Dec 27, 2026 — Matthew on the call: "Make sure
// they gotta put their state in", town written by the person). The
// state is only ever one of these — the fifty states plus one line
// for everybody outside the US; anything else is cleaned to blank.
// The list mirrors STATES in assets/oq-profile.js exactly.
const PROFILE_STATES = ['Alabama', 'Alaska', 'Arizona', 'Arkansas', 'California', 'Colorado', 'Connecticut', 'Delaware', 'Florida', 'Georgia', 'Hawaii', 'Idaho', 'Illinois', 'Indiana', 'Iowa', 'Kansas', 'Kentucky', 'Louisiana', 'Maine', 'Maryland', 'Massachusetts', 'Michigan', 'Minnesota', 'Mississippi', 'Missouri', 'Montana', 'Nebraska', 'Nevada', 'New Hampshire', 'New Jersey', 'New Mexico', 'New York', 'North Carolina', 'North Dakota', 'Ohio', 'Oklahoma', 'Oregon', 'Pennsylvania', 'Rhode Island', 'South Carolina', 'South Dakota', 'Tennessee', 'Texas', 'Utah', 'Vermont', 'Virginia', 'Washington', 'West Virginia', 'Wisconsin', 'Wyoming', 'Outside the US'];
// The profile shapes the platform already offers (oqDotShape in the site):
const PERSON_SHAPES = new Set(['circle', 'square', 'star', 'heart', 'diamond', 'triangle']);
// The ringtone ids the site's Sounds screen offers (ringtone library,
// 2026-12-11). A person's chosen ring id rides in their person record the
// same way their picture and shape do — it is saved as theirs. Playback
// itself stays on each person's own device (their Sounds choice); the
// record simply carries the choice with the person.
const PERSON_RINGS = new Set(['lantern', 'porch', 'meadow', 'harbor', 'classic', 'bells', 'chimes', 'sunrise', 'stardust', 'quest', 'drumbeat', 'bubbles', 'cuckoo', 'oceanring', 'piano', 'wakeup', 'musicbox', 'night']);

// ---------- persistence ----------

function emptyState() {
  return {
    totals: { heart: 0, emoji: 0, comment: 0, ping: 0, answered: 0, thumb: 0 },
    areas: {}, // area -> { heart, emoji, comment, ping, answered, thumb }
    devices: {}, // deviceId -> last seen ISO timestamp (devices that DID something: heart/post/ping/presence/friend)
    visitors: {}, // deviceId -> visit record { firstSeen, lastSeen, visits, returns, entryMethod } (everyone who came through the front door, lookers included; older saves held a bare timestamp — loadState migrates them)
    ips: {}, // deviceId -> last IP seen for that device (Matthew's ruling, 2026-12-25: "Ip is fine") — handed back on GET /people only
    friendAdds: 0, // total friend adds/requests accepted, platform-wide (a count only — no names, no graph)
    vrEntries: 0, // total VR sessions actually entered, platform-wide (Dec 19, Matthew: "keep count on that too" — a count only)
    vrAreas: { town: 0, game: 0 }, // the same VR entries split by where they stepped in: the town or the game
    foundUs: { friend: 0, facebook: 0, play: 0, youtube: 0, search: 0, stumbled: 0 }, // "How did you find us?" — the door's one question (Dec 26): aggregate counts per choice, nothing per-person
    appOpens: { 'Home — Posting Wall': 0, 'Home': 0, 'Quest Flips': 0, 'Business Center': 0, 'Quest Tickets and Merch': 0, 'CineQuest': 0, 'CineQuest Games': 0, 'CineQuest Movies': 0, 'Quest Mail': 0, 'Bros Mail': 0, 'Buddy Messages': 0, 'Complaints Box': 0, 'News': 0, 'Community News': 0, 'House Rules': 0, 'Idea Center': 0, 'Settings': 0, 'Moose': 0, 'Video Editor': 0, 'Face Fun': 0, 'Builders Board': 0, 'Work Board': 0, 'Lawn Care Board': 0, 'Neighbor Hands': 0, 'Hour Bank': 0, 'Quest Family and Care': 0, 'Village Stroll': 0, 'The Park': 0, 'Creators Collide': 0, 'Birthday Wall': 0, 'True Price Meter': 0, 'Quest Market and Trail': 0, 'Lost Lantern': 0, 'Quest Purse': 0, 'Porch Clubs': 0, 'Borrow Barn': 0, 'Free Porch': 0, 'Town RSVP': 0, 'Our Quest Ave.': 0, 'Wish Compass': 0, 'Convenient Spots': 0, 'Check Your Neighborhood': 0, 'Boost Button': 0, 'Everything Pass': 0, 'Crew of Two': 0, 'Giant Chest Day': 0, 'Village Green Board': 0, 'Question of the Day': 0, 'Quest DJ Booth': 0, 'Treasure Tags': 0, 'Style Quest Boards': 0, 'Been-There Circles': 0, 'My Quest Home Base': 0, 'Maker How-To Shelf': 0, 'Quest Stall Room': 0, 'Shop Scribbles': 0, 'Quest Endorsements': 0, 'Treasure Box Club': 0, 'One Honest Grade': 0, 'Reunion Rooms': 0, 'Almost Met You': 0, 'Captain\'s Passport': 0, 'Kick It': 0, 'Compadres': 0, 'Shop': 0, 'Quest Retro Games and Media': 0 }, // per-app open counts (Dec 26): aggregate opens per app name, nothing per-person
    parachuteJumps: 0, // total Tower parachute jumps that reached the ground, platform-wide (Dec 24 — a count only)
    parachuteJumpers: {}, // anonymous per-device token -> first jump ISO timestamp (the "how many people" count — tokens only: no names, no IPs, no user agents)
    posts: [], // wall posts, oldest first: { id, deviceId, name, text, ts, edited, codeCard? }
    comments: [], // wall comments, oldest first: { id, postId, deviceId, name, text, ts, edited }
    pushSubs: [], // web-push subscriptions: { endpoint, keys: { p256dh, auth }, deviceId?, name? }
    fcmTokens: [], // Play-app FCM tokens: { token, deviceId?, name?, updatedAt } — the app-side buzz (Play App Buzz build, Dec 26, 2026): same door identity model as pushSubs, keyed by token
    people: {}, // deviceId -> { name, ts } — who has come through the door (name from the door record)
    profiles: {}, // profile-spot records, keyed by the sign-in identifier ("email:<lowercased>" or "phone:<digits>") -> { name, pic, age, status, about, figure, share, pub, state, town, updatedAt } (Dec 27, 2026; share + pub added later the same morning for the wall sharing option; state + town added the same morning for the where-you're-from line). The key is the person's own email/phone: it stays on the server and is never handed back — /profile answers carry the profile fields only.
    messages: [], // direct messages, oldest first: { id, from, fromName, to, text, ts, deliveredTs }
    friendReqs: [], // pending friend requests: { id, from, to, note, ts } — declined/withdrawn ones are REMOVED (silent decline)
    reqOutcomes: {}, // deviceId -> last 20 request outcomes [{ ts, outcome }] — only for the slow-down rule, never shown to anyone
    reqDaily: {}, // deviceId -> { day, count } — outgoing requests sent today, for the daily limit
    friends: {}, // deviceId -> [deviceId] — friendships, always stored both ways
    follows: {}, // deviceId -> [deviceId] — one-way following (the person's own "watching" list)
    blocks: {}, // deviceId -> [deviceId] — people this person has blocked
    friendSettings: {}, // deviceId -> { findByEmail, suggestMe, whoCanAdd }
    dismissals: {}, // deviceId -> [deviceId] — suggestions this person has permanently dismissed
    roomMates: {}, // deviceId -> { otherId: { rooms: [names], lastRoom, lastTs } } — who shared a room with whom (presence-derived)
    lastUpdated: null,
    startedAt: new Date().toISOString(),
  };
}


// Wall shorts-by-link (Dec 27, 2026): a signed-in person posts a link to a
// short on another platform; the post carries { provider, id, url, tall?, kind? }.
// The server NEVER trusts the client's shape: provider and id must match the
// provider's real patterns, and the url is rebuilt canonically unless the
// supplied one is an https URL on that provider's own host carrying the
// same id. Anything else simply doesn't ride — the post itself still posts.
const SHORT_YT_ID = /^[A-Za-z0-9_-]{6,20}$/;
const SHORT_TT_ID = /^\d{8,25}$/;
const SHORT_IG_ID = /^[A-Za-z0-9_.-]{5,40}$/;
function cleanShortLink(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const provider = typeof value.provider === 'string' ? value.provider : '';
  const id = typeof value.id === 'string' ? value.id : '';
  const urlIn = typeof value.url === 'string' ? value.url : '';
  if (urlIn.length > 500) return null;
  if (provider === 'youtube') {
    if (!SHORT_YT_ID.test(id)) return null;
    let url = 'https://www.youtube.com/watch?v=' + id;
    if (urlIn.startsWith('https://') && /(youtube\.com|youtu\.be)\//.test(urlIn) && urlIn.includes(id)) url = urlIn;
    return { provider, id, url, tall: value.tall ? 1 : 0 };
  }
  if (provider === 'tiktok') {
    if (!SHORT_TT_ID.test(id)) return null;
    let url = 'https://www.tiktok.com/embed/v2/' + id;
    if (urlIn.startsWith('https://') && /tiktok\.com\//.test(urlIn) && urlIn.includes('/video/' + id)) url = urlIn;
    return { provider, id, url, tall: 1 };
  }
  if (provider === 'instagram') {
    if (!SHORT_IG_ID.test(id)) return null;
    const kind = value.kind === 'p' ? 'p' : 'reel';
    let url = 'https://www.instagram.com/' + kind + '/' + id + '/';
    if (urlIn.startsWith('https://') && /instagram\.com\//.test(urlIn) && urlIn.includes('/' + id)) url = urlIn;
    return { provider, id, kind, url, tall: 1 };
  }
  if (provider === 'facebook') {
    if (!/^https:\/\/(www\.|m\.|web\.)?facebook\.com\//.test(urlIn) && !/^https:\/\/fb\.watch\//.test(urlIn)) return null;
    if (!/\/(videos|watch|reel|reels)\b/.test(urlIn) && !/watch\?v=/.test(urlIn) && !/^https:\/\/fb\.watch\//.test(urlIn)) return null;
    return { provider, id: id.slice(0, 40), url: urlIn, tall: 0 };
  }
  return null;
}

function cleanStoredPost(p) {
  if (!p || typeof p !== 'object') return null;
  if (typeof p.id !== 'string' || typeof p.text !== 'string') return null;
  const out = {
    id: p.id,
    deviceId: typeof p.deviceId === 'string' ? p.deviceId : null,
    name: typeof p.name === 'string' ? p.name : 'Anonymous',
    text: p.text,
    ts: typeof p.ts === 'string' ? p.ts : null,
    edited: typeof p.edited === 'string' ? p.edited : null,
  };
  // A stored code card rides along only if it still passes the same
  // cleaning as a fresh one — a card written by anything else (or by an
  // older/newer build with different limits) drops off, never corrupts.
  const cc = cleanCodeCard(p.codeCard);
  if (cc) out.codeCard = cc;
  const sh = cleanShortLink(p.short);
  if (sh) out.short = sh;
  return out;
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
  const out = { endpoint: s.endpoint, keys: { p256dh: s.keys.p256dh, auth: s.keys.auth } };
  // Optional identity (added 2026-12-11, message transport build): which
  // person/device this subscription belongs to, so a buzz can be addressed
  // to ONE person instead of every subscribed phone. Old subscriptions
  // without identity stay valid — they just remain broadcast-only.
  if (typeof s.deviceId === 'string' && s.deviceId) out.deviceId = s.deviceId;
  if (typeof s.name === 'string' && s.name) out.name = s.name;
  return out;
}

// Play App Buzz (Dec 26, 2026): an FCM token record, the app-side twin
// of cleanStoredSub. Identity is optional on the record but required
// for TARGETED sends (message/call/comment): a token with no deviceId
// is only ever reached by broadcast sends, exactly like a web-push
// subscription without identity.
function cleanStoredFcmToken(t) {
  if (!t || typeof t !== 'object') return null;
  if (typeof t.token !== 'string' || !t.token || t.token.length > 512) return null;
  const out = { token: t.token, updatedAt: new Date().toISOString() };
  if (typeof t.deviceId === 'string' && t.deviceId) out.deviceId = t.deviceId.slice(0, MAX_FIELD_LEN);
  if (typeof t.name === 'string' && t.name) out.name = t.name.slice(0, MAX_FIELD_LEN);
  return out;
}

// Profile spot (Dec 27, 2026): the storage key for a person's profile
// is their sign-in identifier, normalized so the same person always
// lands on the same record however they typed it: emails lowercased;
// phone numbers digits-only, with a leading US "1" dropped. The key
// itself never leaves the server (see the /profile routes).
function profileKeyFor(kind, id) {
  if (typeof id !== 'string') return null;
  if (kind === 'email') {
    const v = id.trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v) || v.length > MAX_FIELD_LEN) return null;
    return 'email:' + v;
  }
  if (kind === 'phone') {
    let d = id.replace(/\D/g, '');
    if (d.length === 11 && d.charAt(0) === '1') d = d.slice(1);
    if (!/^[0-9]{7,15}$/.test(d)) return null;
    return 'phone:' + d;
  }
  return null;
}

// One profile record, cleaned for storage or return. Every field is
// the person's own choice; blanks stay blank (an unfilled age, status
// or about simply isn't in the record). Returns null only when the
// input isn't an object at all — a present-but-invalid field is a 400
// at the route, never silently stored.
function cleanProfile(p) {
  if (!p || typeof p !== 'object') return null;
  const out = {
    name: typeof p.name === 'string' ? p.name.trim().slice(0, MAX_PROFILE_NAME_LEN) : '',
    pic: typeof p.pic === 'string' ? p.pic : '',
    age: null,
    status: '',
    about: typeof p.about === 'string' ? p.about.trim().slice(0, MAX_PROFILE_ABOUT_LEN) : '',
    figure: typeof p.figure === 'string' && /^[a-z0-9-]{1,32}$/.test(p.figure) ? p.figure : '',
    // Wall sharing (Dec 27, 02:43 — Matthew: "They have the option if
    // they want to be shared on the wall"): opt-in only, default off.
    share: p.share === true,
    // Where you're from (Dec 27, 2026): the state is a pick from
    // PROFILE_STATES only — anything else cleans to blank, never
    // stored. The town is the person's own writing: trimmed, control
    // characters stripped, capped like the other short fields.
    state: typeof p.state === 'string' && PROFILE_STATES.includes(p.state) ? p.state : '',
    town: typeof p.town === 'string' ? p.town.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, MAX_PROFILE_TOWN_LEN) : '',
    // A random public handle for the wall card, assigned by the save
    // route when sharing is on. It is NOT derived from the identifier
    // and reveals nothing about it.
    pub: typeof p.pub === 'string' && /^[a-f0-9]{12}$/.test(p.pub) ? p.pub : '',
    updatedAt: typeof p.updatedAt === 'string' ? p.updatedAt : '',
  };
  if (typeof out.pic === 'string' && out.pic.length > MAX_PROFILE_PIC_LEN) out.pic = '';
  if (out.pic && !(out.pic.startsWith('data:image/') || out.pic.startsWith('assets/') || out.pic.startsWith('https://'))) out.pic = '';
  const age = typeof p.age === 'string' && p.age.trim() !== '' ? Number(p.age) : p.age;
  if (typeof age === 'number' && Number.isFinite(age) && age >= 1 && age <= 120) out.age = Math.floor(age);
  if (typeof p.status === 'string' && PROFILE_STATUSES.includes(p.status)) out.status = p.status;
  return out;
}

// The wall card's public handle: twelve random hex characters,
// assigned once and kept across saves (see /profile/save).
function newProfilePub() {
  return crypto.randomBytes(6).toString('hex');
}

function cleanStoredMessage(m) {
  if (!m || typeof m !== 'object') return null;
  if (typeof m.id !== 'string' || typeof m.from !== 'string' || typeof m.to !== 'string') return null;
  if (typeof m.text !== 'string') return null;
  return {
    id: m.id,
    from: m.from,
    fromName: typeof m.fromName === 'string' ? m.fromName : 'Someone',
    fromPic: typeof m.fromPic === 'string' ? m.fromPic.slice(0, 512) : '',
    fromShape: PERSON_SHAPES.has(m.fromShape) ? m.fromShape : 'circle',
    to: m.to,
    text: m.text,
    ts: typeof m.ts === 'string' ? m.ts : null,
    deliveredTs: typeof m.deliveredTs === 'string' ? m.deliveredTs : null,
  };
}

function sanitizeLoadedState(parsed) {
  const state = emptyState();
  if (parsed && typeof parsed === 'object') {
      if (parsed.totals) {
        for (const t of VALID_TYPES) {
          if (Number.isFinite(parsed.totals[t])) state.totals[t] = parsed.totals[t];
        }
      }
      if (parsed.areas && typeof parsed.areas === 'object') {
        state.areas = parsed.areas;
        // Normalize older saves: every area record carries every type
        // (a missing key would turn count += 1 into NaN).
        for (const rec of Object.values(state.areas)) {
          if (rec && typeof rec === 'object') {
            for (const t of VALID_TYPES) {
              if (!Number.isFinite(rec[t])) rec[t] = 0;
            }
          }
        }
      }
      if (parsed.devices && typeof parsed.devices === 'object') state.devices = parsed.devices;
      if (parsed.visitors && typeof parsed.visitors === 'object') {
        // Migrate older saves (deviceId -> bare ISO timestamp) into
        // visit records; sanitize records saved by newer builds.
        for (const [id, v] of Object.entries(parsed.visitors)) {
          const key = id.slice(0, MAX_FIELD_LEN);
          if (typeof v === 'string' && v) {
            state.visitors[key] = { firstSeen: v, lastSeen: v, visits: 1, returns: 0, entryMethod: '' };
          } else if (v && typeof v === 'object') {
            state.visitors[key] = {
              firstSeen: typeof v.firstSeen === 'string' ? v.firstSeen : (typeof v.lastSeen === 'string' ? v.lastSeen : ''),
              lastSeen: typeof v.lastSeen === 'string' ? v.lastSeen : (typeof v.firstSeen === 'string' ? v.firstSeen : ''),
              visits: Number.isFinite(v.visits) && v.visits > 0 ? Math.floor(v.visits) : 1,
              returns: Number.isFinite(v.returns) && v.returns > 0 ? Math.floor(v.returns) : 0,
              entryMethod: typeof v.entryMethod === 'string' ? v.entryMethod.slice(0, 32) : '',
            };
          }
        }
      }
      if (parsed.ips && typeof parsed.ips === 'object') {
        for (const [id, ip] of Object.entries(parsed.ips)) {
          if (typeof ip === 'string' && ip) state.ips[id.slice(0, MAX_FIELD_LEN)] = ip.slice(0, 64);
        }
      }
      if (Number.isFinite(parsed.friendAdds) && parsed.friendAdds >= 0) {
        state.friendAdds = Math.floor(parsed.friendAdds);
      }
      if (Number.isFinite(parsed.vrEntries) && parsed.vrEntries >= 0) {
        state.vrEntries = Math.floor(parsed.vrEntries);
      }
      if (parsed.vrAreas && typeof parsed.vrAreas === 'object') {
        for (const a of ['town', 'game']) {
          if (Number.isFinite(parsed.vrAreas[a]) && parsed.vrAreas[a] >= 0) {
            state.vrAreas[a] = Math.floor(parsed.vrAreas[a]);
          }
        }
      }
      if (parsed.foundUs && typeof parsed.foundUs === 'object') {
        for (const c of FOUND_US_CHOICES) {
          if (Number.isFinite(parsed.foundUs[c]) && parsed.foundUs[c] >= 0) {
            state.foundUs[c] = Math.floor(parsed.foundUs[c]);
          }
        }
      }
      if (parsed.appOpens && typeof parsed.appOpens === 'object') {
        for (const n of APP_OPEN_NAMES) {
          if (Number.isFinite(parsed.appOpens[n]) && parsed.appOpens[n] >= 0) {
            state.appOpens[n] = Math.floor(parsed.appOpens[n]);
          }
        }
      }
      if (Number.isFinite(parsed.parachuteJumps) && parsed.parachuteJumps >= 0) {
        state.parachuteJumps = Math.floor(parsed.parachuteJumps);
      }
      if (parsed.parachuteJumpers && typeof parsed.parachuteJumpers === 'object') {
        for (const [tok, ts] of Object.entries(parsed.parachuteJumpers)) {
          if (typeof ts === 'string') state.parachuteJumpers[tok.slice(0, MAX_FIELD_LEN)] = ts;
        }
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
      if (Array.isArray(parsed.fcmTokens)) {
        state.fcmTokens = parsed.fcmTokens.map(cleanStoredFcmToken).filter(Boolean).slice(-500);
      }
      if (parsed.people && typeof parsed.people === 'object') {
        for (const [id, p] of Object.entries(parsed.people)) {
          if (p && typeof p === 'object' && typeof p.name === 'string' && p.name) {
            state.people[id] = {
              name: p.name,
              pic: typeof p.pic === 'string' ? p.pic.slice(0, 512) : '',
              shape: PERSON_SHAPES.has(p.shape) ? p.shape : 'circle',
              ring: PERSON_RINGS.has(p.ring) ? p.ring : '',
              email: typeof p.email === 'string' ? p.email.slice(0, 128) : '',
              inviterName: typeof p.inviterName === 'string' ? p.inviterName.slice(0, 128) : '',
              firstSeen: typeof p.firstSeen === 'string' ? p.firstSeen : null,
              ts: typeof p.ts === 'string' ? p.ts : null,
            };
          }
        }
      }
      if (parsed.profiles && typeof parsed.profiles === 'object') {
        // Profile-spot records (Dec 27, 2026): keys are identifier keys
        // ("email:..." / "phone:..."); anything else is dropped, and
        // every record is re-cleaned field by field.
        for (const [key, p] of Object.entries(parsed.profiles)) {
          if (!/^(email|phone):/.test(key) || key.length > MAX_FIELD_LEN + 8) continue;
          const c = cleanProfile(p);
          if (c) state.profiles[key] = c;
        }
      }
      if (Array.isArray(parsed.messages)) {
        state.messages = parsed.messages.map(cleanStoredMessage).filter(Boolean).slice(-MAX_MESSAGES_STORED);
      }
      if (Array.isArray(parsed.friendReqs)) {
        state.friendReqs = parsed.friendReqs
          .filter((r) => r && typeof r.id === 'string' && typeof r.from === 'string' && typeof r.to === 'string')
          .map((r) => ({
            id: r.id,
            from: r.from,
            to: r.to,
            note: typeof r.note === 'string' ? r.note.slice(0, 200) : '',
            ts: typeof r.ts === 'string' ? r.ts : null,
          }))
          .slice(-1000);
      }
      for (const key of ['friends', 'follows', 'blocks', 'dismissals']) {
        if (parsed[key] && typeof parsed[key] === 'object') {
          const clean = {};
          for (const [id, list] of Object.entries(parsed[key])) {
            if (Array.isArray(list)) clean[id] = list.filter((x) => typeof x === 'string').slice(0, 500);
          }
          state[key] = clean;
        }
      }
      if (parsed.friendSettings && typeof parsed.friendSettings === 'object') {
        for (const [id, s] of Object.entries(parsed.friendSettings)) {
          if (s && typeof s === 'object') {
            state.friendSettings[id] = {
              findByEmail: s.findByEmail === true,
              suggestMe: s.suggestMe !== false,
              whoCanAdd: ['everybody', 'roommates', 'nobody'].includes(s.whoCanAdd) ? s.whoCanAdd : 'everybody',
            };
          }
        }
      }
      if (parsed.reqOutcomes && typeof parsed.reqOutcomes === 'object') {
        for (const [id, list] of Object.entries(parsed.reqOutcomes)) {
          if (Array.isArray(list)) {
            state.reqOutcomes[id] = list
              .filter((o) => o && typeof o.ts === 'string' && ['accepted', 'declined', 'withdrawn'].includes(o.outcome))
              .map((o) => ({ ts: o.ts, outcome: o.outcome }))
              .slice(-20);
          }
        }
      }
      if (parsed.reqDaily && typeof parsed.reqDaily === 'object') {
        for (const [id, rec] of Object.entries(parsed.reqDaily)) {
          if (rec && typeof rec.day === 'string' && Number.isFinite(rec.count)) {
            state.reqDaily[id] = { day: rec.day, count: Math.max(0, Math.floor(rec.count)) };
          }
        }
      }
      if (parsed.roomMates && typeof parsed.roomMates === 'object') {
        for (const [id, mates] of Object.entries(parsed.roomMates)) {
          if (!mates || typeof mates !== 'object') continue;
          const clean = {};
          for (const [otherId, m] of Object.entries(mates)) {
            if (m && typeof m === 'object' && Array.isArray(m.rooms)) {
              clean[otherId] = {
                rooms: m.rooms.filter((x) => typeof x === 'string').slice(0, 10),
                lastRoom: typeof m.lastRoom === 'string' ? m.lastRoom : '',
                lastTs: typeof m.lastTs === 'string' ? m.lastTs : null,
              };
            }
          }
          state.roomMates[id] = clean;
        }
      }
      if (parsed.lastUpdated) state.lastUpdated = parsed.lastUpdated;
      if (parsed.startedAt) state.startedAt = parsed.startedAt;
    }
  return state;
}

function loadState() {
  try {
    const raw = fs.readFileSync(DATA_FILE, 'utf8');
    return sanitizeLoadedState(JSON.parse(raw));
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

// The safety-net merge (Matthew, 2026-12-25): an imported snapshot
// fills what the live state is missing and never lowers a number or
// drops a live record. Posts, comments, messages and friend requests
// merge by id (the live copy wins a tie); people, devices, visitors,
// IPs and the rest fill missing keys (earliest firstSeen wins);
// counters take the larger value. startedAt is never imported — it
// belongs to the live boot.
function mergeStateSnapshot(incoming) {
  const inc = sanitizeLoadedState(incoming);
  for (const t of VALID_TYPES) state.totals[t] = Math.max(state.totals[t] || 0, inc.totals[t] || 0);
  state.friendAdds = Math.max(state.friendAdds, inc.friendAdds);
  state.vrEntries = Math.max(state.vrEntries, inc.vrEntries);
  for (const c of FOUND_US_CHOICES) state.foundUs[c] = Math.max(state.foundUs[c] || 0, inc.foundUs[c] || 0);
  for (const n of APP_OPEN_NAMES) state.appOpens[n] = Math.max(state.appOpens[n] || 0, inc.appOpens[n] || 0);
  state.parachuteJumps = Math.max(state.parachuteJumps, inc.parachuteJumps);
  for (const a of ['town', 'game']) state.vrAreas[a] = Math.max(state.vrAreas[a] || 0, inc.vrAreas[a] || 0);
  for (const [area, counts] of Object.entries(inc.areas)) {
    if (!state.areas[area]) { state.areas[area] = counts; continue; }
    if (counts && typeof counts === 'object') {
      for (const t of VALID_TYPES) state.areas[area][t] = Math.max(state.areas[area][t] || 0, counts[t] || 0);
    }
  }
  for (const [id, ts] of Object.entries(inc.devices)) if (!(id in state.devices)) state.devices[id] = ts;
  for (const [id, ip] of Object.entries(inc.ips)) if (!(id in state.ips)) state.ips[id] = ip;
  for (const [tok, ts] of Object.entries(inc.parachuteJumpers)) if (!(tok in state.parachuteJumpers)) state.parachuteJumpers[tok] = ts;
  for (const [id, rec] of Object.entries(inc.visitors)) {
    const live = state.visitors[id];
    if (!live) { state.visitors[id] = rec; continue; }
    state.visitors[id] = {
      firstSeen: live.firstSeen && rec.firstSeen ? (live.firstSeen < rec.firstSeen ? live.firstSeen : rec.firstSeen) : (live.firstSeen || rec.firstSeen),
      lastSeen: live.lastSeen > rec.lastSeen ? live.lastSeen : rec.lastSeen,
      visits: Math.max(live.visits || 0, rec.visits || 0),
      returns: Math.max(live.returns || 0, rec.returns || 0),
      entryMethod: live.entryMethod || rec.entryMethod || '',
    };
  }
  for (const [id, p] of Object.entries(inc.people)) {
    const live = state.people[id];
    if (!live) { state.people[id] = p; continue; }
    if (p.firstSeen && (!live.firstSeen || p.firstSeen < live.firstSeen)) live.firstSeen = p.firstSeen;
  }
  const unionById = (liveArr, incArr, cap) => {
    const seen = new Set(liveArr.map((x) => x.id));
    const merged = liveArr.slice();
    for (const item of incArr) if (item && item.id && !seen.has(item.id)) { merged.push(item); seen.add(item.id); }
    merged.sort((a, b) => (String(a.ts || '') < String(b.ts || '') ? -1 : 1));
    return merged.slice(-cap);
  };
  state.posts = unionById(state.posts, inc.posts, MAX_POSTS_STORED);
  state.comments = unionById(state.comments, inc.comments, MAX_COMMENTS_STORED);
  state.messages = unionById(state.messages, inc.messages, MAX_MESSAGES_STORED);
  state.friendReqs = unionById(state.friendReqs, inc.friendReqs, 1000);
  const subSeen = new Set(state.pushSubs.map((s) => s.endpoint));
  for (const s of inc.pushSubs) if (s && s.endpoint && !subSeen.has(s.endpoint)) { state.pushSubs.push(s); subSeen.add(s.endpoint); }
  state.pushSubs = state.pushSubs.slice(-500);
  const fcmSeen = new Set(state.fcmTokens.map((t) => t.token));
  for (const t of inc.fcmTokens) if (t && t.token && !fcmSeen.has(t.token)) { state.fcmTokens.push(t); fcmSeen.add(t.token); }
  state.fcmTokens = state.fcmTokens.slice(-500);
  for (const key of ['friends', 'follows', 'blocks', 'dismissals']) {
    for (const [id, list] of Object.entries(inc[key])) {
      const set = new Set(state[key][id] || []);
      for (const x of list) set.add(x);
      state[key][id] = Array.from(set).slice(0, 500);
    }
  }
  for (const key of ['friendSettings', 'reqOutcomes', 'reqDaily', 'roomMates']) {
    for (const [id, v] of Object.entries(inc[key])) if (!(id in state[key])) state[key][id] = v;
  }
  // Profile-spot records (Dec 27, 2026): fill missing keys; when both
  // sides hold a record, the newer updatedAt wins — a merge can never
  // roll a person's profile back to an older copy.
  for (const [key, p] of Object.entries(inc.profiles)) {
    const live = state.profiles[key];
    if (!live || String(p.updatedAt || '') > String(live.updatedAt || '')) state.profiles[key] = p;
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

// Speed Cuts Round 3 (2026-12-26): conditional reads. GET /totals,
// GET /posts and GET /comments are read-only and are re-read constantly
// by the site (and now stale-while-revalidate-cached by its service
// worker). Answer them with a strong ETag and a short freshness window
// so an unchanged revalidation is a ~200-byte 304 instead of the full
// body. Writes and every other route keep going through sendJson and
// are untouched. Presence inside /totals can lag by the 30-second
// window at most; posts and comments change on human timescales.
function sendJsonRead(req, res, obj) {
  const body = JSON.stringify(obj);
  const etag = '"' + crypto.createHash('sha1').update(body).digest('hex') + '"';
  const headers = {
    'Cache-Control': 'private, max-age=30, stale-while-revalidate=60',
    'ETag': etag,
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  };
  const inm = req.headers['if-none-match'];
  const inmHit = typeof inm === 'string' && inm.split(',').some((t) => { const v = t.trim(); return v === '*' || v.replace(/^W\//, '') === etag; });
  if (inmHit) {
    res.writeHead(304, headers);
    res.end();
    return;
  }
  res.writeHead(200, Object.assign({ 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }, headers));
  res.end(body);
}

function cleanField(value) {
  if (typeof value !== 'string') return null;
  const v = value.trim();
  if (!v || v.length > MAX_FIELD_LEN) return null;
  return v;
}

// The visitor's IP address. Render (like most proxies) puts the
// original visitor first in x-forwarded-for; with no proxy in front,
// the socket's own address is all there is. User agents are
// deliberately never read anywhere in this service.
function clientIp(req) {
  const xff = req.headers && req.headers['x-forwarded-for'];
  if (typeof xff === 'string') {
    const first = xff.split(',')[0].trim();
    if (first) return first.slice(0, 64);
  }
  const ra = req.socket && req.socket.remoteAddress;
  return typeof ra === 'string' ? ra.slice(0, 64) : '';
}

// Remember the last IP seen for a device (Matthew's ruling,
// 2026-12-25: "Ip is fine"). Stored per deviceId next to the visitor
// records; the only place it is handed back is GET /people, which
// Matthew's private stat board reads. Nothing else about any record
// changes.
function noteIp(deviceId, req) {
  const ip = clientIp(req);
  if (ip) state.ips[deviceId] = ip;
}

// Post / comment body text: required, non-empty once trimmed, capped.
function cleanText(value) {
  if (typeof value !== 'string') return null;
  const v = value.trim();
  if (!v || v.length > MAX_TEXT_LEN) return null;
  return v;
}

// Optional code card on a wall post: { label, code }, both strings.
// Defensive by design — anything malformed coerces to ABSENT (null) and
// the post itself still posts, just without a card:
//   - not a plain object, or code missing / not a string / empty -> null
//   - code longer than MAX_CODECARD_CODE_LEN -> null (NEVER truncated:
//     a cut-off snippet is broken code, and the code string is never
//     transformed in any way — no trim, no quote conversion, nothing)
//   - label missing / not a string -> '' (the module shows its default)
//   - label longer than the cap -> capped, like other display fields
// The returned object is a fresh { label, code } — no other keys ride.
function cleanCodeCard(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (typeof value.code !== 'string' || !value.code) return null;
  if (value.code.length > MAX_CODECARD_CODE_LEN) return null;
  const label = typeof value.label === 'string' ? value.label.slice(0, MAX_CODECARD_LABEL_LEN) : '';
  return { label, code: value.code };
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
  const out = {
    id: p.id,
    deviceId: p.deviceId,
    name: p.name,
    text: p.text,
    ts: p.ts,
    edited: p.edited || null,
    commentCount: commentCountFor(p.id),
  };
  // Only posts that carry a card grow the extra key — every other post
  // serializes exactly as it did before code cards existed.
  if (p.codeCard) out.codeCard = { label: p.codeCard.label, code: p.codeCard.code };
  if (p.short) {
    const sh = { provider: p.short.provider, id: p.short.id, url: p.short.url, tall: p.short.tall ? 1 : 0 };
    if (p.short.kind) sh.kind = p.short.kind;
    out.short = sh;
  }
  return out;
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
// Send one payload to a specific list of subscriptions, pruning dead
// ones (404/410) from state. Returns how many were accepted.
async function pushToSubs(list, payloadText) {
  const results = await Promise.all(list.map((s) => sendPush(s, payloadText)));
  let sent = 0;
  let changed = false;
  results.forEach((r, i) => {
    if (r.ok) sent += 1;
    if (r.status === 404 || r.status === 410) {
      const ix = state.pushSubs.indexOf(list[i]);
      if (ix >= 0) state.pushSubs[ix] = null;
      changed = true;
    }
  });
  if (changed) {
    state.pushSubs = state.pushSubs.filter(Boolean);
    saveState();
  }
  return sent;
}

function callPayloadText(name, pic, shape) {
  return JSON.stringify({
    type: 'call',
    name: name,
    kind: 'voice',
    pic: typeof pic === 'string' ? pic.slice(0, 512) : '',
    shape: PERSON_SHAPES.has(shape) ? shape : 'circle',
    title: 'Our Quest — incoming call',
    body: name + ' is calling you on Our Quest. Open Our Quest to answer.',
  });
}

// Buzz ONLY the subscribed phones that belong to one person (deviceId).
// Subscriptions with no identity recorded are NOT buzzed by a targeted
// send — a message or call for one person must not land on everybody.
async function pushBuzzTo(deviceId, payloadText) {
  const mine = state.pushSubs.filter((s) => s.deviceId && s.deviceId === deviceId);
  if (!mine.length) return 0;
  return pushToSubs(mine, payloadText);
}

async function pushBuzzAll(name, pic, shape) {
  // The payload shape is the contract with assets/oq-sw.js on the site:
  // type:'call' + name is what makes the phone render the real call
  // notification ("<name> is calling…", Answer/Decline buttons, tap lands
  // on the call screen via the #oqcall= deep link). Title/body stay as the
  // plain-words fallback for anything that ignores the type.
  return pushToSubs(state.pushSubs.slice(), callPayloadText(name, pic, shape));
}

// ---------- the wall-post buzz (Dec 26, 2026) ----------
// Matthew's build-list order: "everybody should be notified" — a new
// post on the wall buzzes every subscribed phone, except the poster's
// own phones (subscriptions carrying the poster's deviceId are skipped;
// a person does not need a buzz for their own post). The payload is
// the contract with the root oq-sw.js: type:'post' + title/body in
// plain words is what makes the phone render "New post on Our Quest".

function postPayloadText(post) {
  const name = typeof post.name === 'string' && post.name ? post.name : 'Someone';
  const text = typeof post.text === 'string' ? post.text.replace(/\s+/g, ' ').trim() : '';
  const preview = text.length > 90 ? text.slice(0, 87) + '...' : text;
  return JSON.stringify({
    type: 'post',
    name: name,
    title: 'New post on Our Quest',
    body: preview ? name + ' posted on the wall: ' + preview : name + ' posted on the wall.',
  });
}

// Fire-and-forget from POST /post: the post itself never waits on push
// services. Every attempt is logged, so a buzz can be checked after
// the fact. Returns a promise for how many phones accepted the buzz.
function pushPostBuzz(post) {
  fcmBuzzForPost(post); // Play-app twin (FCM) — fire-and-forget, own targeting + logging
  const targets = state.pushSubs.filter(
    (s) => !(s.deviceId && post.deviceId && s.deviceId === post.deviceId)
  );
  if (!targets.length) {
    console.log('[push] post ' + post.id + ': no subscribed phones to buzz');
    return Promise.resolve(0);
  }
  return pushToSubs(targets, postPayloadText(post))
    .then((sent) => {
      console.log(
        '[push] post ' + post.id + ': buzzed ' + sent + ' of ' + targets.length + ' subscribed phones'
      );
      return sent;
    })
    .catch((err) => {
      console.log('[push] post ' + post.id + ': buzz failed: ' + err.message);
      return 0;
    });
}

// ---------- the comment-on-your-post buzz (Dec 26, 2026) ----------
// Matthew's scope confirmation (Dec 26, 16:52): the posts piece fires
// "when somebody posts or when somebody comments on your post." A
// comment buzzes ONLY the post author's subscribed phones (targeted,
// via pushBuzzTo) — not everybody, and never the commenter's own
// phones when they comment on their own post. Same posts sound (buzz)
// as a new post. The author is found in state.posts by postId; a
// comment on a built-in site post (postId not in state.posts) has no
// server-side author device to buzz, so it logs and skips — stated
// plainly in the build report, not faked.

function commentPayloadText(comment) {
  const name = typeof comment.name === 'string' && comment.name ? comment.name : 'Someone';
  const text = typeof comment.text === 'string' ? comment.text.replace(/\s+/g, ' ').trim() : '';
  const preview = text.length > 90 ? text.slice(0, 87) + '...' : text;
  return JSON.stringify({
    type: 'comment',
    name: name,
    title: 'New comment on your post',
    body: preview ? name + ' commented on your post: ' + preview : name + ' commented on your post.',
  });
}

// Fire-and-forget from POST /comment: the comment itself never waits
// on push services. Every outcome is logged server-side.
function pushCommentBuzz(comment) {
  fcmBuzzForComment(comment); // Play-app twin (FCM) — fire-and-forget, own targeting + logging
  const post = state.posts.find((p) => p.id === comment.postId);
  if (!post || !post.deviceId) {
    console.log('[push] comment ' + comment.id + ': post author not on the server (built-in post) — no buzz');
    return Promise.resolve(0);
  }
  if (post.deviceId === comment.deviceId) {
    console.log('[push] comment ' + comment.id + ': commenter is the post author — no buzz');
    return Promise.resolve(0);
  }
  return pushBuzzTo(post.deviceId, commentPayloadText(comment))
    .then((sent) => {
      console.log(
        '[push] comment ' + comment.id + ': buzzed ' + sent + ' of the post author\'s subscribed phones'
      );
      return sent;
    })
    .catch((err) => {
      console.log('[push] comment ' + comment.id + ': buzz failed: ' + err.message);
      return 0;
    });
}

// ---------- the friend-add buzz (Dec 26, 2026) ----------
// Matthew's order (Dec 26, 23:07): "Put a special sound for that
// too" — a friend add gets its OWN sound, the friend chime (the
// Glad-You're-Here chime, in-page in assets/oq-friend-chime.js),
// next to posts = buzz, messages = doorbell ding-dong and calls =
// the old-fashioned ring. On the web, the sound a phone makes for
// a push is the phone's own notification sound — the same honest
// limit as the post and comment buzzes; what this server controls
// is the words and the type:'friend' contract with the root
// oq-sw.js (its friend branch shows the buzz under its own tag)
// and with the app (the FCM twins below carry the same type).
// Two moments count as "a friend add happened" for the person who
// is NOT the one acting:
//   - a friend request lands for you (POST /friends/request) —
//     buzzes only the person asked, never the asker;
//   - your request is accepted (POST /friends/respond, accept) —
//     buzzes only the person who asked, never the accepter.
// Fire-and-forget from both handlers, exactly like the post and
// comment buzzes: the request/accept itself never waits on push.

function friendRequestPayloadText(request) {
  const from = personInfo(request.from);
  const name = from && from.name ? from.name : 'Someone';
  return JSON.stringify({
    type: 'friend',
    name: name,
    title: 'New friend request',
    body: name + ' wants to be your mate on Our Quest.',
  });
}

// Fire-and-forget from POST /friends/request, after the request is
// saved. Every outcome is logged server-side.
function pushFriendRequestBuzz(request) {
  fcmBuzzForFriendRequest(request); // Play-app twin (FCM) — fire-and-forget, own targeting + logging
  return pushBuzzTo(request.to, friendRequestPayloadText(request))
    .then((sent) => {
      console.log(
        '[push] friend request ' + request.id + ': buzzed ' + sent + ' of the subscribed phones of the person asked'
      );
      return sent;
    })
    .catch((err) => {
      console.log('[push] friend request ' + request.id + ': buzz failed: ' + err.message);
      return 0;
    });
}

function friendAcceptedPayloadText(request, accepter) {
  const by = personInfo(accepter);
  const name = by && by.name ? by.name : 'Someone';
  return JSON.stringify({
    type: 'friend',
    name: name,
    title: 'You have a new mate',
    body: name + ' accepted your friend request. You are mates now.',
  });
}

// Fire-and-forget from POST /friends/respond (accept only — a
// decline stays silent, exactly as it already is everywhere else:
// the sender is never told no). Every outcome is logged.
function pushFriendAcceptedBuzz(request, accepter) {
  fcmBuzzForFriendAccepted(request, accepter); // Play-app twin (FCM) — fire-and-forget, own targeting + logging
  return pushBuzzTo(request.from, friendAcceptedPayloadText(request, accepter))
    .then((sent) => {
      console.log(
        '[push] friend accepted ' + request.id + ': buzzed ' + sent + ' of the subscribed phones of the person who asked'
      );
      return sent;
    })
    .catch((err) => {
      console.log('[push] friend accepted ' + request.id + ': buzz failed: ' + err.message);
      return 0;
    });
}

// ---------- Play-app buzz (FCM) — Play App Buzz build, Dec 26, 2026 ----------
// The Play app is a WebView wrapper, and Android's WebView has no Web
// Push API — the web buzz above can never reach it. So the app carries
// Firebase Cloud Messaging: each install registers its FCM token at
// POST /fcm/register against the same door identity (deviceId + name)
// as a web-push subscription, and the four buzz paths (/post, /comment,
// /message, /ring) fan out to FCM tokens alongside web push.
//
// Sends use the FCM HTTP v1 API. The service account lives ONLY in the
// FCM_SERVICE_ACCOUNT_JSON environment variable on the host (the whole
// JSON as one value) — named here, never valued in code, repo or
// report, the same rule as VAPID_PRIVATE_JWK. Without it every FCM
// send quietly no-ops and web push carries on alone.
//
// Messages are DATA-ONLY on purpose: the app's OqMessagingService
// renders each one on its own channel with its settled sound (posts =
// buzz, messages = doorbell ding-dong, calls = old-fashioned ring).
// FCM's automatic notification rendering would put everything on one
// default channel with one default sound — not the settled design.

function fcmServiceAccount() {
  const raw = process.env.FCM_SERVICE_ACCOUNT_JSON;
  if (!raw) return null;
  try {
    const sa = JSON.parse(raw);
    if (!sa.client_email || !sa.private_key || !sa.project_id) return null;
    return sa;
  } catch (err) {
    console.error('FCM_SERVICE_ACCOUNT_JSON is set but unusable:', err.message);
    return null;
  }
}

let fcmAccessTokenCache = { token: '', exp: 0 };

// OAuth2 for the service account: a self-signed RS256 JWT exchanged at
// Google's token endpoint. Node built-ins only, like everything here.
function fcmAccessToken(sa) {
  return new Promise((resolve) => {
    const now = Math.floor(Date.now() / 1000);
    if (fcmAccessTokenCache.token && fcmAccessTokenCache.exp > now + 60) {
      return resolve(fcmAccessTokenCache.token);
    }
    const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claims = b64url(
      JSON.stringify({
        iss: sa.client_email,
        scope: 'https://www.googleapis.com/auth/firebase.messaging',
        aud: 'https://oauth2.googleapis.com/token',
        iat: now,
        exp: now + 3600,
      })
    );
    const signingInput = header + '.' + claims;
    let sig;
    try {
      sig = crypto.sign('sha256', Buffer.from(signingInput), sa.private_key);
    } catch (err) {
      console.log('[fcm] service-account key unusable: ' + err.message);
      return resolve('');
    }
    const jwt = signingInput + '.' + b64url(sig);
    const body =
      'grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=' +
      encodeURIComponent(jwt);
    const req = https.request(
      'https://oauth2.googleapis.com/token',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Content-Length': Buffer.byteLength(body),
        },
        timeout: 10000,
      },
      (resp) => {
        let data = '';
        resp.on('data', (c) => { data += c; });
        resp.on('end', () => {
          try {
            const parsed = JSON.parse(data);
            if (parsed.access_token) {
              fcmAccessTokenCache = {
                token: parsed.access_token,
                exp: now + (Number(parsed.expires_in) || 3600),
              };
              return resolve(parsed.access_token);
            }
          } catch (err) { /* fall through to the log below */ }
          console.log('[fcm] access-token exchange failed (HTTP ' + resp.statusCode + ')');
          resolve('');
        });
      }
    );
    req.on('error', (err) => {
      console.log('[fcm] access-token exchange error: ' + err.message);
      resolve('');
    });
    req.on('timeout', () => { req.destroy(); resolve(''); });
    req.write(body);
    req.end();
  });
}

// One data message to one token. Answers 'ok' | 'gone' (token dead —
// prune it, the FCM twin of the 404/410 web-push prune) | 'fail'.
function fcmSendOne(sa, accessToken, token, data) {
  const payload = JSON.stringify({
    message: {
      token,
      data,
      android: { priority: 'HIGH', ttl: data.type === 'call' ? '60s' : '3600s' },
    },
  });
  return new Promise((resolve) => {
    const req = https.request(
      'https://fcm.googleapis.com/v1/projects/' + sa.project_id + '/messages:send',
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + accessToken,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
        },
        timeout: 10000,
      },
      (resp) => {
        let body = '';
        resp.on('data', (c) => { body += c; });
        resp.on('end', () => {
          if (resp.statusCode >= 200 && resp.statusCode < 300) return resolve('ok');
          if (resp.statusCode === 404 || body.includes('UNREGISTERED')) return resolve('gone');
          resolve('fail');
        });
      }
    );
    req.on('error', () => resolve('fail'));
    req.on('timeout', () => { req.destroy(); resolve('fail'); });
    req.write(payload);
    req.end();
  });
}

// Fan one payload out to a list of token records, pruning dead ones.
// Returns how many FCM accepted. No-ops to 0 when FCM is not configured.
async function fcmFanout(list, data) {
  const sa = fcmServiceAccount();
  if (!sa || !list.length) return 0;
  const accessToken = await fcmAccessToken(sa);
  if (!accessToken) return 0;
  const results = await Promise.all(list.map((t) => fcmSendOne(sa, accessToken, t.token, data)));
  let sent = 0;
  let changed = false;
  results.forEach((r, i) => {
    if (r === 'ok') sent += 1;
    if (r === 'gone') {
      const ix = state.fcmTokens.indexOf(list[i]);
      if (ix >= 0) state.fcmTokens[ix] = null;
      changed = true;
    }
  });
  if (changed) {
    state.fcmTokens = state.fcmTokens.filter(Boolean);
    saveState();
  }
  return sent;
}

// The app's data contract is the web payload's own words, flattened to
// strings (FCM data rule) plus the deep-link target: calls carry
// "#oqcall=<name>" — the same deep link the web worker's call branch
// uses — everything else lands on the wall (empty target).
function fcmDataFromPayload(payloadText, target) {
  let p = {};
  try { p = JSON.parse(payloadText); } catch (err) { /* defaults below */ }
  const data = {
    type: typeof p.type === 'string' ? p.type : 'post',
    title: typeof p.title === 'string' ? p.title : 'Our Quest',
    body: typeof p.body === 'string' ? p.body : '',
    target: target || '',
  };
  if (typeof p.name === 'string') data.name = p.name;
  return data;
}

// Fire-and-forget mirrors of the four web-push buzzes. Each re-does
// its own targeting against state.fcmTokens so the web-push path is
// untouched, and each logs its outcome like the web path does.
function fcmBuzzForPost(post) {
  const targets = state.fcmTokens.filter(
    (t) => !(t.deviceId && post.deviceId && t.deviceId === post.deviceId)
  );
  if (!targets.length) return;
  fcmFanout(targets, fcmDataFromPayload(postPayloadText(post), ''))
    .then((sent) => {
      console.log('[fcm] post ' + post.id + ': buzzed ' + sent + ' of ' + targets.length + ' app phones');
    })
    .catch((err) => {
      console.log('[fcm] post ' + post.id + ': buzz failed: ' + err.message);
    });
}

function fcmBuzzForComment(comment) {
  const post = state.posts.find((p) => p.id === comment.postId);
  if (!post || !post.deviceId) return; // built-in post: nobody to buzz (same as web)
  if (post.deviceId === comment.deviceId) return; // own post: no buzz (same as web)
  const targets = state.fcmTokens.filter((t) => t.deviceId && t.deviceId === post.deviceId);
  if (!targets.length) return;
  fcmFanout(targets, fcmDataFromPayload(commentPayloadText(comment), ''))
    .then((sent) => {
      console.log('[fcm] comment ' + comment.id + ': buzzed ' + sent + ' of the post author\'s app phones');
    })
    .catch((err) => {
      console.log('[fcm] comment ' + comment.id + ': buzz failed: ' + err.message);
    });
}

// Friend-add twins (Dec 26, 2026). Same targeting as the web-push
// friend buzzes above, against state.fcmTokens. Honest note on
// the app side: OqNotifications.showBuzz sends any type it does
// not know to the Posts channel, so until a later app build gives
// type 'friend' its own channel carrying the friend chime, the
// app renders a friend buzz as a Posts-channel buzz with these
// same words — it is never dropped.
function fcmBuzzForFriendRequest(request) {
  const targets = state.fcmTokens.filter((t) => t.deviceId && t.deviceId === request.to);
  if (!targets.length) return;
  fcmFanout(targets, fcmDataFromPayload(friendRequestPayloadText(request), ''))
    .then((sent) => {
      console.log('[fcm] friend request ' + request.id + ': buzzed ' + sent + ' of the app phones of the person asked');
    })
    .catch((err) => {
      console.log('[fcm] friend request ' + request.id + ': buzz failed: ' + err.message);
    });
}

function fcmBuzzForFriendAccepted(request, accepter) {
  const targets = state.fcmTokens.filter((t) => t.deviceId && t.deviceId === request.from);
  if (!targets.length) return;
  fcmFanout(targets, fcmDataFromPayload(friendAcceptedPayloadText(request, accepter), ''))
    .then((sent) => {
      console.log('[fcm] friend accepted ' + request.id + ': buzzed ' + sent + ' of the app phones of the person who asked');
    })
    .catch((err) => {
      console.log('[fcm] friend accepted ' + request.id + ': buzz failed: ' + err.message);
    });
}

// Targeted: only the named person's app phones (messages, aimed calls).
function fcmBuzzTo(deviceId, payloadText, target) {
  const mine = state.fcmTokens.filter((t) => t.deviceId && t.deviceId === deviceId);
  if (!mine.length) return;
  fcmFanout(mine, fcmDataFromPayload(payloadText, target)).catch(() => {});
}

// Broadcast call (no "to" — the town model, mirroring pushBuzzAll).
function fcmBuzzAllCall(name, pic, shape) {
  if (!state.fcmTokens.length) return;
  const target = '#oqcall=' + encodeURIComponent(name);
  fcmFanout(state.fcmTokens.slice(), fcmDataFromPayload(callPayloadText(name, pic, shape), target)).catch(() => {});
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
const presence = new Map(); // deviceId -> { room, ts, ip } — memory only

function presenceBeat(deviceId, room, ip, pos) {
  if (!room) {
    presence.delete(deviceId);
    return;
  }
  // Game presence (Dec 29): a beat may carry a validated pose for one
  // of the games (cleanPos, below). It rides this same in-memory entry
  // and the same TTL — never on disk. The pose survives only while the
  // device stays in the same room; a room change or a checkout clears
  // it, so nobody ghosts in a game they have left. Beats with no pose
  // (every platform room) behave exactly as before.
  const prev = presence.get(deviceId);
  const keep = pos && prev && prev.room === room ? pos : (pos || null);
  presence.set(deviceId, { room, ts: Date.now(), ip: ip || '', pos: keep });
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

// The IPs currently in each room, from the same live presence beats.
// Additive only: roomsNow / inRoomsNow keep their exact old shape for
// every existing consumer; this rides along on GET /presence for
// Matthew's stat board ("who's where", 2026-12-25).
function presenceIpsByRoom() {
  const cutoff = Date.now() - PRESENCE_TTL_MS;
  const byRoom = {};
  for (const p of presence.values()) {
    if (p.ts < cutoff || !p.ip) continue;
    if (!byRoom[p.room]) byRoom[p.room] = [];
    if (!byRoom[p.room].includes(p.ip)) byRoom[p.room].push(p.ip);
  }
  return byRoom;
}

// ---------- game presence (Dec 29, Matthew's build order) ----------
// The one named exception to "numbers only, no names" above — and it
// is Matthew's own order: inside the two GAMES (Quest Royal, Quest
// Animals and Epic Trails) players see EACH OTHER, as figures with
// their door names, moving as they move. A game beat is the ordinary
// presence heartbeat plus a pose. The pose is memory-only like the
// rest of presence, and it is only handed back out (a) for the game
// it belongs to, (b) while it is fresh (GAME_POS_TTL_MS), and (c)
// with the identity resolved HERE from the /people record — the name
// a player is shown under is the name they gave at the front door,
// never a name their client sent. No IP is ever part of a player
// entry: ipsByRoom above stays Matthew's stat board only.

const GAME_POS_TTL_MS = 10 * 1000; // a pose is "where they are" for 10s
const GAME_IDS = { royal: 'Quest Royal', park: 'Quest Animals and Epic Trails' };

function cleanPos(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const g = cleanField(raw.g);
  if (!GAME_IDS[g]) return null;
  const num = (v, lo, hi) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : null;
  };
  const x = num(raw.x, -2000, 2000), y = num(raw.y, -500, 2000), z = num(raw.z, -2000, 2000);
  const a = num(raw.a, -1000, 1000);
  if (x === null || y === null || z === null || a === null) return null;
  return { g, x, y, z, a, m: raw.m === 'bike' ? 'bike' : 'foot' };
}

function gamePlayers(g) {
  const room = GAME_IDS[g];
  if (!room) return null;
  const cutoff = Date.now() - GAME_POS_TTL_MS;
  const out = [];
  for (const [deviceId, p] of presence) {
    if (p.room !== room || !p.pos || p.pos.g !== g || p.ts < cutoff) continue;
    const info = personInfo(deviceId);
    out.push({
      id: deviceId,
      name: info ? info.name : 'Guest',
      pic: info ? info.pic : '',
      shape: info ? info.shape : 'circle',
      x: p.pos.x, y: p.pos.y, z: p.pos.z, a: p.pos.a, m: p.pos.m,
      ts: new Date(p.ts).toISOString(),
    });
  }
  return out;
}

// ---------- friend finding (2026-12-11, Matthew's build order) ----------
// The find-friends / friend-request system. It lives on the same honest
// rules as the rest of this server: identity is the door identity
// (deviceId + the name given at the front door), names are NOT unique,
// and everything here is keyed by deviceId. Declining a request is
// SILENT by design — the sender is never told, here or anywhere.

const FRIEND_DAILY_LIMIT = 20; // outgoing requests per person per day
const FRIEND_SLOW_STREAK = 10; // last N requests all declined/withdrawn = slowed

function personInfo(deviceId) {
  const p = state.people[deviceId];
  if (!p) return null;
  return { deviceId, name: p.name, pic: p.pic || '', shape: p.shape || 'circle', ts: p.ts || null };
}

function settingsFor(deviceId) {
  const s = state.friendSettings[deviceId] || {};
  return {
    findByEmail: s.findByEmail === true, // off until the person turns it on
    suggestMe: s.suggestMe !== false, // on unless the person turns it off
    whoCanAdd: ['everybody', 'roommates', 'nobody'].includes(s.whoCanAdd) ? s.whoCanAdd : 'everybody',
  };
}

function listHas(map, a, b) {
  return Array.isArray(map[a]) && map[a].includes(b);
}
function addToList(map, a, b) {
  if (!Array.isArray(map[a])) map[a] = [];
  if (!map[a].includes(b)) map[a].push(b);
}
function removeFromList(map, a, b) {
  if (Array.isArray(map[a])) map[a] = map[a].filter((x) => x !== b);
}
function blockedEitherWay(a, b) {
  return listHas(state.blocks, a, b) || listHas(state.blocks, b, a);
}
function areFriends(a, b) {
  return listHas(state.friends, a, b);
}

// Room-mates: presence heartbeats pair up the devices that are in the
// same room at the same time. Only the room NAMES and when it last
// happened are kept — enough for an honest "you were in the Main Wall
// together", never a whereabouts history.
function linkRoomMates(a, b, room, nowIso) {
  if (!state.roomMates[a]) state.roomMates[a] = {};
  let m = state.roomMates[a][b];
  if (!m) m = state.roomMates[a][b] = { rooms: [], lastRoom: room, lastTs: nowIso };
  if (!m.rooms.includes(room)) {
    m.rooms.push(room);
    if (m.rooms.length > 10) m.rooms.shift();
  }
  m.lastRoom = room;
  m.lastTs = nowIso;
  const keys = Object.keys(state.roomMates[a]);
  if (keys.length > 100) {
    keys.sort((x, y) => String(state.roomMates[a][x].lastTs).localeCompare(String(state.roomMates[a][y].lastTs)));
    for (const k of keys.slice(0, keys.length - 100)) delete state.roomMates[a][k];
  }
}

function noteRoomMates(deviceId, room) {
  const nowIso = new Date().toISOString();
  for (const [otherId, p] of presence) {
    if (otherId === deviceId || p.room !== room) continue;
    linkRoomMates(deviceId, otherId, room, nowIso);
    linkRoomMates(otherId, deviceId, room, nowIso);
  }
}

function sharedRoomsBetween(a, b) {
  const m = (state.roomMates[a] || {})[b];
  if (!m || !Array.isArray(m.rooms) || !m.rooms.length) return null;
  return m;
}

function mutualFriendIds(a, b) {
  const theirs = new Set(state.friends[b] || []);
  return (state.friends[a] || []).filter((id) => theirs.has(id));
}

// The plain-words reason two people are being connected, built ONLY from
// data this server really holds: rooms shared, friends in common, an
// invite, or simply being new. No reason is ever invented.
function reasonBetween(me, other) {
  const shared = sharedRoomsBetween(me, other);
  const mutuals = mutualFriendIds(me, other);
  let reason = '';
  if (shared) {
    reason = shared.rooms.length > 1
      ? 'You were in ' + shared.rooms.length + ' rooms together'
      : 'You were in the ' + shared.lastRoom + ' together';
  }
  if (mutuals.length) {
    const firstName = (state.people[mutuals[0]] || {}).name || 'a friend';
    const mText = mutuals.length === 1 ? 'Friends with ' + firstName : mutuals.length + ' friends in common';
    reason = reason ? reason + ' · ' + mText : mText;
  }
  return reason;
}

function recordOutcome(deviceId, outcome) {
  if (!Array.isArray(state.reqOutcomes[deviceId])) state.reqOutcomes[deviceId] = [];
  state.reqOutcomes[deviceId].push({ ts: new Date().toISOString(), outcome });
  if (state.reqOutcomes[deviceId].length > 20) {
    state.reqOutcomes[deviceId] = state.reqOutcomes[deviceId].slice(-20);
  }
}

// Slowed down: the sender's last 10 requests ALL ended declined or
// withdrawn, and the most recent one was within the last day.
function senderSlowed(deviceId) {
  const out = state.reqOutcomes[deviceId] || [];
  if (out.length < FRIEND_SLOW_STREAK) return false;
  const lastN = out.slice(-FRIEND_SLOW_STREAK);
  if (!lastN.every((o) => o.outcome === 'declined' || o.outcome === 'withdrawn')) return false;
  const lastTs = Date.parse(lastN[lastN.length - 1].ts);
  return Number.isFinite(lastTs) && Date.now() - lastTs < 24 * 60 * 60 * 1000;
}

function sentToday(deviceId) {
  const day = new Date().toISOString().slice(0, 10);
  const rec = state.reqDaily[deviceId];
  return rec && rec.day === day ? rec.count : 0;
}
function bumpSentToday(deviceId) {
  const day = new Date().toISOString().slice(0, 10);
  const rec = state.reqDaily[deviceId];
  if (rec && rec.day === day) rec.count += 1;
  else state.reqDaily[deviceId] = { day, count: 1 };
}

function pendingBetween(a, b) {
  return state.friendReqs.find(
    (r) => (r.from === a && r.to === b) || (r.from === b && r.to === a)
  );
}

function relationBetween(me, other) {
  if (areFriends(me, other)) return 'friend';
  const pending = pendingBetween(me, other);
  if (pending) return pending.from === me ? 'requestedOut' : 'requestedIn';
  if (listHas(state.follows, me, other)) return 'following';
  return 'none';
}

// Resolve a name to a person ONLY when exactly one registered person
// carries it — names are not unique, and a shared name must never be
// guessed at (the invite links carry a name, so this is where an invite
// becomes a person, or honestly doesn't).
function uniquePersonByName(name) {
  if (!name) return null;
  const want = String(name).trim().toLowerCase();
  const matches = Object.keys(state.people).filter(
    (id) => (state.people[id].name || '').trim().toLowerCase() === want
  );
  return matches.length === 1 ? matches[0] : null;
}

// The id a /friend add points at, turned into a real deviceId on this
// server — or null when it points at nobody we know. A plain deviceId
// resolves to itself. The platform pages send the short name "matthew"
// for the host, which is Matthew's own person record (the person named
// "Matthew Duty"); the game pages send "mate", which names nobody
// registered here, so it stays count-only until it can be resolved
// honestly — never guessed at, never stored as a junk entry.
function resolveFriendTarget(friendId) {
  if (!friendId) return null;
  if (state.people[friendId]) return friendId;
  if (friendId === 'matthew') {
    // Matthew has checked in from many devices, so his name sits on
    // many person records and a unique-name lookup finds nobody.
    // "matthew" means his main record — the device he posts from.
    const main = state.people['oq-eeq0kk0nmkvo'];
    if (main && /matthew/i.test(main.name || '')) return 'oq-eeq0kk0nmkvo';
    return uniquePersonByName('Matthew Duty');
  }
  return null;
}

// ---------- Neocities views / hits (for Matthew's stat board) ----------
// GET /views reads the Neocities site-info API from here and hands
// back { views, hits }. Neocities sends no CORS headers, so a browser
// cannot read that API itself — the board used to go through a flaky
// public relay. This server already answers with open CORS, so the
// board reads the numbers from here instead. A ~30-second server-side
// cache keeps board polls from hammering Neocities; if a refresh
// fails, the last good numbers are served rather than an error.
const NEOCITIES_INFO_URL = 'https://neocities.org/api/info?sitename=our-quest';
const VIEWS_CACHE_MS = 30 * 1000;
let viewsCache = { views: null, hits: null, fetchedAt: 0 };

function fetchNeocitiesViews(cb) {
  const up = https.get(NEOCITIES_INFO_URL, (resp) => {
    let data = '';
    resp.on('data', (chunk) => { data += chunk; });
    resp.on('end', () => {
      try {
        const info = (JSON.parse(data) || {}).info || {};
        const views = Number(info.views);
        const hits = Number(info.hits);
        if (!Number.isFinite(views) || !Number.isFinite(hits)) {
          cb(new Error('unexpected Neocities payload'));
          return;
        }
        cb(null, { views, hits });
      } catch (e) {
        cb(e);
      }
    });
  });
  up.on('error', cb);
  up.setTimeout(8000, () => up.destroy(new Error('Neocities read timed out')));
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

  // The safety net (Matthew, 2026-12-25): state export/import for
  // Roman's off-server backup, so a restart or redeploy can never
  // empty the wall, the people, or the counters again. Both routes
  // need the OQ_STATE_TOKEN header; without a match (or with the
  // token unset) they answer exactly like an unknown route. Import
  // MERGES (see mergeStateSnapshot) — it cannot lower a number or
  // drop a live record.
  if (pathname === '/state-export' || pathname === '/state-import') {
    const given = req.headers['x-oq-state-token'];
    const givenHash = typeof given === 'string' && given ? crypto.createHash('sha256').update(given).digest('hex') : '';
    const tokenOk = !!STATE_TOKEN_SHA256 && givenHash.length === STATE_TOKEN_SHA256.length &&
      crypto.timingSafeEqual(Buffer.from(givenHash), Buffer.from(STATE_TOKEN_SHA256));
    if (!tokenOk) { sendJson(res, 404, { ok: false, error: 'not found' }); return; }
    if (req.method === 'GET' && pathname === '/state-export') {
      sendJson(res, 200, { ok: true, exportedAt: new Date().toISOString(), state });
      return;
    }
    if (req.method === 'POST' && pathname === '/state-import') {
      readJsonBody(req, 32 * 1024 * 1024, (err, body) => {
        if (err === 'too large') { sendJson(res, 413, { ok: false, error: 'body too large' }); return; }
        if (err || !body || typeof body !== 'object') { sendJson(res, 400, { ok: false, error: 'a JSON state object is required' }); return; }
        const incoming = body.state && typeof body.state === 'object' ? body.state : body;
        mergeStateSnapshot(incoming);
        state.lastUpdated = new Date().toISOString();
        saveState();
        sendJson(res, 200, { ok: true, posts: state.posts.length, peopleCount: Object.keys(state.people).length, deviceCount: Object.keys(state.devices).length, visitorCount: Object.keys(state.visitors).length });
      });
      return;
    }
    sendJson(res, 404, { ok: false, error: 'not found' });
    return;
  }

  if (req.method === 'GET' && pathname === '/totals') {
    const now = roomsNow();
    sendJsonRead(req, res, {
      totals: state.totals,
      areas: state.areas,
      deviceCount: Object.keys(state.devices).length,
      visitorCount: Object.keys(state.visitors).length,
      returnVisits: Object.values(state.visitors).reduce((n, v) => n + ((v && v.returns) || 0), 0),
      friendAdds: state.friendAdds,
      vrEntries: state.vrEntries,
      vrAreas: state.vrAreas,
      foundUs: state.foundUs,
      appOpens: state.appOpens,
      parachuteJumps: state.parachuteJumps,
      parachutePeople: Object.keys(state.parachuteJumpers).length,
      peopleCount: Object.keys(state.people).length,
      messageCount: state.messages.length,
      countLabels: {
        visitorCount: 'everyone who came in (entered through the front door, lookers included)',
        returnVisits: 'people who came back and were recognized (counted from Dec 2026 door tracking)',
        deviceCount: 'devices that did something (heart, post, ping, presence, friend add)',
        friendAdds: 'friend requests/adds accepted, platform-wide total',
        vrEntries: 'times somebody actually stepped into VR (town + game together; vrAreas splits the two)',
        foundUs: 'how people found Our Quest — answers to the one question on the door (aggregate counts per choice; nothing about the person is kept)',
        appOpens: 'how many times each app was opened — one count per open of an app on the All Areas grid (aggregate counts per app; nothing about the person is kept)',
        parachuteJumps: 'Tower parachute jumps that reached the ground, platform-wide total',
        parachutePeople: 'people who have jumped off the Tower (anonymous per-device tokens — one token, one person)',
      },
      roomsNow: now.roomsNow,
      inRoomsNow: now.inRoomsNow,
      lastUpdated: state.lastUpdated,
      startedAt: state.startedAt,
    });
    return;
  }

  if (req.method === 'GET' && pathname === '/views') {
    if (viewsCache.views !== null && Date.now() - viewsCache.fetchedAt < VIEWS_CACHE_MS) {
      sendJson(res, 200, { ok: true, views: viewsCache.views, hits: viewsCache.hits, cached: true });
      return;
    }
    fetchNeocitiesViews((err, v) => {
      if (err) {
        if (viewsCache.views !== null) {
          sendJson(res, 200, { ok: true, views: viewsCache.views, hits: viewsCache.hits, cached: true, stale: true });
          return;
        }
        sendJson(res, 502, { ok: false, error: 'could not read Neocities right now' });
        return;
      }
      viewsCache = { views: v.views, hits: v.hits, fetchedAt: Date.now() };
      sendJson(res, 200, { ok: true, views: v.views, hits: v.hits, cached: false });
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
          error: 'type must be one of: heart, emoji, comment, ping, answered, thumb',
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
        state.areas[area] = { heart: 0, emoji: 0, comment: 0, ping: 0, answered: 0, thumb: 0 };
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
    readJsonBody(req, MAX_POST_BODY_BYTES, (err, body) => {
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
      // Shorts-by-link: a post with a valid short link may carry no words —
      // the short IS the post. A wordless post with no short still 400s.
      const shortLink = cleanShortLink(body.short);
      if (!text && !shortLink) {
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
        text: text || '', 
        ts: cleanTs(body.ts) || new Date().toISOString(),
        edited: null, // set to an ISO timestamp by POST /post/edit
      };
      // Optional code card (Dec 19): cleaned defensively; a malformed or
      // oversized card simply doesn't ride — the post itself still posts.
      const codeCard = cleanCodeCard(body.codeCard);
      if (codeCard) post.codeCard = codeCard;
      if (shortLink) post.short = shortLink;
      state.posts.push(post);
      while (state.posts.length > MAX_POSTS_STORED) state.posts.shift();
      state.devices[deviceId] = new Date().toISOString();
      state.lastUpdated = new Date().toISOString();
      saveState();

      // The wall-post buzz (Dec 26): a landed post notifies every
      // subscribed phone except the poster's own. Not awaited —
      // posting stays instant; the attempt is logged server-side.
      pushPostBuzz(post);

      sendJson(res, 200, { ok: true, post: publicPost(post) });
    });
    return;
  }

  if (req.method === 'GET' && pathname === '/posts') {
    const posts = state.posts.slice(-POSTS_RETURNED).reverse().map(publicPost);
    sendJsonRead(req, res, { ok: true, posts, count: posts.length });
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

      // The comment-on-your-post buzz (Dec 26): a landed comment
      // buzzes the post author's subscribed phones only. Not
      // awaited — commenting stays instant; the attempt is logged.
      pushCommentBuzz(comment);

      sendJson(res, 200, { ok: true, comment });
    });
    return;
  }

  if (req.method === 'GET' && pathname === '/comments') {
    const postId = url.searchParams.get('postId');
    if (postId) {
      const comments = state.comments.filter((c) => c.postId === postId);
      sendJsonRead(req, res, { ok: true, postId, comments, count: comments.length });
      return;
    }
    // No postId: a map of postId -> comments (oldest first per thread),
    // covering every stored thread, built-in site posts included.
    const commentsByPost = {};
    for (const c of state.comments) {
      if (!commentsByPost[c.postId]) commentsByPost[c.postId] = [];
      commentsByPost[c.postId].push(c);
    }
    sendJsonRead(req, res, { ok: true, commentsByPost });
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

  // POST /push/unsubscribe { endpoint } — the other half of the
  // Settings notifications toggle (Dec 26): turning notifications off
  // removes the subscription here as well as on the phone itself, so
  // the server stops buzzing a phone that said stop. An unknown
  // endpoint is a quiet no-op — already gone is off.
  if (req.method === 'POST' && pathname === '/push/unsubscribe') {
    readJsonBody(req, MAX_BODY_BYTES, (err, body) => {
      if (err) {
        sendJson(res, 400, { ok: false, error: err || 'bad body' });
        return;
      }
      const endpoint = body && typeof body.endpoint === 'string' ? body.endpoint : '';
      if (!endpoint) {
        sendJson(res, 400, { ok: false, error: 'endpoint is required' });
        return;
      }
      const before = state.pushSubs.length;
      state.pushSubs = state.pushSubs.filter((s) => s.endpoint !== endpoint);
      const removed = before - state.pushSubs.length;
      if (removed) {
        state.lastUpdated = new Date().toISOString();
        saveState();
      }
      sendJson(res, 200, { ok: true, removed, subscriptions: state.pushSubs.length });
    });
    return;
  }

  // POST /fcm/register { token, deviceId?, name? } — a Play-app install
  // hands in its FCM token against its door identity (Play App Buzz,
  // Dec 26, 2026). The app-side twin of /push/subscribe: upsert by
  // token, so a re-register (token refresh, identity arriving after
  // the token) replaces the old record instead of doubling it. Tokens
  // persist in data.json and ride the safety net like subscriptions.
  if (req.method === 'POST' && pathname === '/fcm/register') {
    readJsonBody(req, MAX_BODY_BYTES, (err, body) => {
      if (err === 'too large') {
        sendJson(res, 413, { ok: false, error: 'body too large' });
        return;
      }
      if (err) {
        sendJson(res, 400, { ok: false, error: err });
        return;
      }
      const rec = cleanStoredFcmToken(body);
      if (!rec) {
        sendJson(res, 400, { ok: false, error: 'token is required (string, max 512 chars)' });
        return;
      }
      const existing = state.fcmTokens.findIndex((t) => t.token === rec.token);
      if (existing >= 0) state.fcmTokens[existing] = rec;
      else state.fcmTokens.push(rec);
      while (state.fcmTokens.length > 500) state.fcmTokens.shift();
      state.lastUpdated = new Date().toISOString();
      saveState();
      sendJson(res, 200, { ok: true, tokens: state.fcmTokens.length });
    });
    return;
  }

  // POST /fcm/unregister { token } — the other half of /fcm/register:
  // an install that turns app notifications off (or is signed out of
  // the door) hands its token back. Unknown token = quiet 200.
  if (req.method === 'POST' && pathname === '/fcm/unregister') {
    readJsonBody(req, MAX_BODY_BYTES, (err, body) => {
      if (err === 'too large') {
        sendJson(res, 413, { ok: false, error: 'body too large' });
        return;
      }
      if (err) {
        sendJson(res, 400, { ok: false, error: err });
        return;
      }
      const token = body && typeof body.token === 'string' ? body.token : '';
      if (!token) {
        sendJson(res, 400, { ok: false, error: 'token is required' });
        return;
      }
      const before = state.fcmTokens.length;
      state.fcmTokens = state.fcmTokens.filter((t) => t.token !== token);
      const removed = before - state.fcmTokens.length;
      if (removed) {
        state.lastUpdated = new Date().toISOString();
        saveState();
      }
      sendJson(res, 200, { ok: true, removed, tokens: state.fcmTokens.length });
    });
    return;
  }

  // POST /push/decline { name } — the service worker's Decline button posts
  // here. Broadcast a ring-end down every open page's stream so a page that
  // is showing the ring stops. (No deviceId: a decline comes from a phone
  // whose page may be closed; the name is all the worker has.)
  if (req.method === 'POST' && pathname === '/push/decline') {
    readJsonBody(req, MAX_BODY_BYTES, (err, body) => {
      if (err) {
        sendJson(res, 400, { ok: false, error: err || 'bad body' });
        return;
      }
      const name = cleanField(body && body.name) || 'Someone';
      let delivered = 0;
      for (const set of sseClients.values()) {
        for (const res of set) {
          sseSend(res, 'ring-end', { name, ts: new Date().toISOString() });
          delivered += 1;
        }
      }
      sendJson(res, 200, { ok: true, delivered });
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
    // Explicit reconnect guidance (Dec 11 speed trim): browsers retry a
    // dropped stream after ~5s instead of guessing; the 25s comment
    // heartbeat above keeps the stream itself alive between events.
    res.write('retry: 5000\n\n');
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
      const caller = state.people[deviceId] || {};
      const fromPic = (typeof body.pic === 'string' ? body.pic.slice(0, 512) : '') || caller.pic || '';
      const fromShape = PERSON_SHAPES.has(body.shape) ? body.shape : (caller.shape || 'circle');
      const payload = { from: deviceId, name, pic: fromPic, shape: fromShape, ts: new Date().toISOString() };
      const delivered = to
        ? sseDeliver(to, event, payload)
        : sseBroadcastOthers(deviceId, event, payload);
      if (pathname === '/ring') {
        // The buzz: also wake subscribed phones whose page is closed.
        // Targeted when the caller named who they are calling ("to"):
        // only THAT person's subscribed phones buzz. With no "to" the
        // town broadcast stands (legacy callers).
        // Play-app twin (FCM): aimed calls ring only the callee's app
        // phones, untargeted calls ring every app phone — same shape
        // as the web buzz, with the #oqcall= deep link the page hears.
        if (to) fcmBuzzTo(to, callPayloadText(name, fromPic, fromShape), '#oqcall=' + encodeURIComponent(name));
        else fcmBuzzAllCall(name, fromPic, fromShape);
        const buzz = to ? pushBuzzTo(to, callPayloadText(name, fromPic, fromShape)) : pushBuzzAll(name, fromPic, fromShape);
        buzz
          .then((buzzed) => sendJson(res, 200, { ok: true, delivered, buzzed }))
          .catch(() => sendJson(res, 200, { ok: true, delivered, buzzed: 0 }));
      } else {
        sendJson(res, 200, { ok: true, delivered });
      }
    });
    return;
  }

  // ---------- people & direct messages (message transport, 2026-12-11) ----------
  // The person-to-person road Matthew ordered: a message travels through
  // this server to ONE specific person and buzzes THAT person's phone.
  // Identity is the door identity — the deviceId the site already keeps
  // plus the name the visitor gave at the front door. No accounts, no
  // passwords. Honest limit, stated plainly: names are NOT unique (two
  // people can both be "Sam"), so delivery is keyed by deviceId and the
  // name is only the label people see. House Rule 49 stands: messages
  // have NO edit and NO delete endpoint, here or anywhere.

  // POST /people { deviceId, name, pic, shape, ring } — register (or
  // refresh) who I am, so other people can find me by name and send to
  // my device. pic/shape/ring are my chosen picture, its shape, and my
  // chosen ringtone id — all saved as mine and carried with me.
  if (req.method === 'POST' && pathname === '/people') {
    readJsonBody(req, MAX_BODY_BYTES, (err, body) => {
      if (err === 'too large') { sendJson(res, 413, { ok: false, error: 'body too large' }); return; }
      if (err) { sendJson(res, 400, { ok: false, error: err }); return; }
      const deviceId = cleanField(body.deviceId);
      if (!deviceId) { sendJson(res, 400, { ok: false, error: 'deviceId is required (string, max 128 chars)' }); return; }
      const name = cleanField(body.name);
      if (!name) { sendJson(res, 400, { ok: false, error: 'name is required (string, max 128 chars)' }); return; }
      // The person's chosen profile picture (a reference — an https URL
      // or site picture path the site already has; no upload system) and
      // their chosen shape, so both travel with their messages and calls.
      const pic = typeof body.pic === 'string' ? body.pic.slice(0, 512) : '';
      const shape = PERSON_SHAPES.has(body.shape) ? body.shape : 'circle';
      // Their chosen ringtone id from the Sounds screen (validated against
      // the library the site offers; anything else is stored as no choice).
      // A field a caller does not mention keeps its stored value, so the
      // friend-finding registration below (which sends only email /
      // inviter) can never wipe a picture, shape or ring, and the message
      // sync (which sends no email / inviter) can never wipe those.
      const prev = state.people[deviceId] || {};
      const ring = PERSON_RINGS.has(body.ring)
        ? body.ring
        : body.ring === undefined
          ? prev.ring || ''
          : '';
      const mergedPic = typeof body.pic === 'string' ? pic : prev.pic || '';
      const mergedShape = PERSON_SHAPES.has(body.shape) ? shape : prev.shape || 'circle';
      // Optional door facts (friend finding, 2026-12-11): the email the
      // visitor came in with, and the name of whoever invited them. The
      // email is stored ONLY so the person can be found by it when they
      // switch that on — it is never returned in any people list.
      const emailRaw = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
      const email = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(emailRaw) ? emailRaw.slice(0, 128) : prev.email || '';
      const inviterName = cleanField(body.inviter) || prev.inviterName || '';
      noteIp(deviceId, req);
      state.people[deviceId] = { name, pic: mergedPic, shape: mergedShape, ring, email, inviterName, firstSeen: prev.firstSeen || new Date().toISOString(), ts: new Date().toISOString() };
      state.devices[deviceId] = new Date().toISOString();
      state.lastUpdated = new Date().toISOString();
      saveState();
      sendJson(res, 200, { ok: true, deviceId, name, peopleCount: Object.keys(state.people).length });
    });
    return;
  }

  // GET /people — everyone who has registered, newest door visit first.
  // Carries deviceId + name only: the deviceId is the delivery address,
  // the name is what people pick from.
  if (req.method === 'GET' && pathname === '/people') {
    const people = Object.entries(state.people)
      .map(([deviceId, p]) => ({ deviceId, name: p.name, pic: p.pic || '', shape: p.shape || 'circle', ring: p.ring || '', ip: state.ips[deviceId] || '', ts: p.ts }))
      .sort((a, b) => String(b.ts || '').localeCompare(String(a.ts || '')));
    sendJson(res, 200, { ok: true, people, count: people.length });
    return;
  }

  // POST /message { deviceId, name, to, text } — send a direct message to
  // ONE person ("to" is their deviceId). The message is stored, pushed
  // down their open page's stream if they have one, and buzzed to their
  // subscribed phones ONLY. Answers with the stored message; the sender's
  // "Delivered" is honest — it is shown only after this acceptance.
  if (req.method === 'POST' && pathname === '/message') {
    readJsonBody(req, MAX_CONTENT_BODY_BYTES, (err, body) => {
      if (err === 'too large') { sendJson(res, 413, { ok: false, error: 'body too large' }); return; }
      if (err) { sendJson(res, 400, { ok: false, error: err }); return; }
      const deviceId = cleanField(body.deviceId);
      if (!deviceId) { sendJson(res, 400, { ok: false, error: 'deviceId is required (string, max 128 chars)' }); return; }
      const to = cleanField(body.to);
      if (!to) { sendJson(res, 400, { ok: false, error: 'to is required (the recipient deviceId, max 128 chars)' }); return; }
      if (to === deviceId) { sendJson(res, 400, { ok: false, error: 'you cannot message yourself' }); return; }
      const text = cleanText(body.text);
      if (!text) { sendJson(res, 400, { ok: false, error: 'text is required (non-empty string, max ' + MAX_TEXT_LEN + ' chars)' }); return; }
      const fromName = cleanField(body.name) || (state.people[deviceId] && state.people[deviceId].name) || 'Someone';
      const me = state.people[deviceId] || {};
      const msg = {
        id: makeId('m_'),
        from: deviceId,
        fromName,
        fromPic: typeof me.pic === 'string' ? me.pic : '',
        fromShape: PERSON_SHAPES.has(me.shape) ? me.shape : 'circle',
        to,
        text,
        ts: cleanTs(body.ts) || new Date().toISOString(),
        deliveredTs: null, // set by POST /message/delivered when the recipient's device picks it up
      };
      state.messages.push(msg);
      while (state.messages.length > MAX_MESSAGES_STORED) state.messages.shift();
      state.devices[deviceId] = new Date().toISOString();
      state.lastUpdated = new Date().toISOString();
      saveState();
      // Live delivery to an open page, then the buzz to closed phones —
      // both addressed to the recipient only.
      const live = sseDeliver(to, 'message', { message: msg });
      const payload = JSON.stringify({
        type: 'message',
        name: fromName,
        pic: msg.fromPic,
        shape: msg.fromShape,
        title: 'Our Quest — new message from ' + fromName,
        body: text.length > 120 ? text.slice(0, 117) + '...' : text,
      });
      fcmBuzzTo(to, payload, ''); // Play-app twin (FCM) — recipient's app phones only
      pushBuzzTo(to, payload)
        .then((buzzed) => sendJson(res, 200, { ok: true, message: msg, live, buzzed }))
        .catch(() => sendJson(res, 200, { ok: true, message: msg, live, buzzed: 0 }));
    });
    return;
  }

  // GET /messages?deviceId=X — my messages: everything I sent and
  // everything sent to me, oldest first. Nobody else's messages are in
  // the answer — the deviceId is the key, both ways.
  if (req.method === 'GET' && pathname === '/messages') {
    const deviceId = cleanField(url.searchParams.get('deviceId'));
    if (!deviceId) { sendJson(res, 400, { ok: false, error: 'deviceId is required (string, max 128 chars)' }); return; }
    const messages = state.messages.filter((m) => m.from === deviceId || m.to === deviceId);
    sendJson(res, 200, { ok: true, messages, count: messages.length });
    return;
  }

  // POST /message/delivered { deviceId, ids: [...] } — the recipient's
  // device picked these messages up (inbox fetch). Marks deliveredTs on
  // messages addressed TO that device only; a device cannot mark other
  // people's mail, and cannot mark its own sent mail as delivered-to-self.
  if (req.method === 'POST' && pathname === '/message/delivered') {
    readJsonBody(req, MAX_CONTENT_BODY_BYTES, (err, body) => {
      if (err === 'too large') { sendJson(res, 413, { ok: false, error: 'body too large' }); return; }
      if (err) { sendJson(res, 400, { ok: false, error: err }); return; }
      const deviceId = cleanField(body.deviceId);
      if (!deviceId) { sendJson(res, 400, { ok: false, error: 'deviceId is required (string, max 128 chars)' }); return; }
      const ids = Array.isArray(body.ids) ? body.ids.filter((x) => typeof x === 'string').slice(0, 500) : [];
      const now = new Date().toISOString();
      let marked = 0;
      for (const m of state.messages) {
        if (m.to === deviceId && !m.deliveredTs && ids.includes(m.id)) {
          m.deliveredTs = now;
          marked += 1;
        }
      }
      if (marked) { state.lastUpdated = now; saveState(); }
      sendJson(res, 200, { ok: true, marked });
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
      noteIp(deviceId, req);
      const visitNow = new Date().toISOString();
      const prevVisit = state.visitors[deviceId];
      const isReturn = body.returning === true || !!prevVisit;
      state.visitors[deviceId] = {
        firstSeen: (prevVisit && prevVisit.firstSeen) || visitNow,
        lastSeen: visitNow,
        visits: ((prevVisit && prevVisit.visits) || 0) + 1,
        returns: ((prevVisit && prevVisit.returns) || 0) + (isReturn ? 1 : 0),
        entryMethod: cleanField(body.entryMethod) || (prevVisit && prevVisit.entryMethod) || '',
      };
      state.lastUpdated = new Date().toISOString();
      saveState();
      sendJson(res, 200, { ok: true, visitorCount: Object.keys(state.visitors).length });
    });
    return;
  }

  // POST /friend { deviceId, friendId? } — one friend add happened on
  // a visitor's device (the platform and game pages fire this for
  // their standing automatic pairings). The chart needs the real
  // platform total, so the counter always moves. Since 2026-12-30 the
  // add is also STORED: when friendId resolves to a real person on
  // this server, the two become friends both ways in state.friends —
  // the same store /friends/list reads — so the add shows up in the
  // person's friends, not just in the count. (Before this, the add was
  // counted but never stored, and every friends list came back empty.)
  // Adds stay AUTOMATIC (Matthew's rule): no request, no approval, no
  // waiting. An id that resolves to nobody stays count-only, exactly
  // as before — no junk entries.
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
      const targetId = resolveFriendTarget(cleanField(body.friendId));
      if (targetId && targetId !== deviceId) {
        addToList(state.friends, deviceId, targetId);
        addToList(state.friends, targetId, deviceId);
      }
      state.friendAdds += 1;
      state.devices[deviceId] = new Date().toISOString();
      state.lastUpdated = new Date().toISOString();
      saveState();
      sendJson(res, 200, { ok: true, friendAdds: state.friendAdds });
    });
    return;
  }

  // POST /vr { deviceId, area } — one visitor actually stepped into
  // a VR session (Dec 19, Matthew: "keep count on that too"). The
  // client fires this only when a WebXR session really starts — the
  // renderer's sessionstart event, after requestSession() succeeded —
  // never on a button render or a tap that goes nowhere, so the count
  // is real entries, one per session. area is "town" or "game": the
  // platform total is vrEntries, the split is vrAreas. Stepping into
  // VR is also "doing something", so the device joins the devices set
  // like it does for friend adds. Counts only — nothing about the
  // person is stored beyond the anonymous deviceId timestamp every
  // counter already keeps.
  if (req.method === 'POST' && pathname === '/vr') {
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
      const area = cleanField(body.area);
      if (area !== 'town' && area !== 'game') {
        sendJson(res, 400, { ok: false, error: 'area must be "town" or "game"' });
        return;
      }
      state.vrEntries += 1;
      state.vrAreas[area] += 1;
      state.devices[deviceId] = new Date().toISOString();
      state.lastUpdated = new Date().toISOString();
      saveState();
      sendJson(res, 200, { ok: true, vrEntries: state.vrEntries, vrAreas: state.vrAreas });
    });
    return;
  }

  // ---------- "How did you find us?" (Dec 26, 2026) ----------
  // POST /found-us { choice, deviceId? } — one tap answering the
  // door's one question. choice must be one of FOUND_US_CHOICES.
  // The answer is a single +1 in the aggregate foundUs bucket:
  // no name, no email and no per-device record of the answer is
  // kept — the same counts-only rule as the VR and parachute
  // counts. deviceId is optional; when it comes along it only
  // refreshes that device's last-seen time, exactly like /vr.
  if (req.method === 'POST' && pathname === '/found-us') {
    readJsonBody(req, MAX_BODY_BYTES, (err, body) => {
      if (err === 'too large') {
        sendJson(res, 413, { ok: false, error: 'body too large' });
        return;
      }
      if (err) {
        sendJson(res, 400, { ok: false, error: err });
        return;
      }
      const choice = cleanField(body.choice);
      if (!choice || !FOUND_US_CHOICES.includes(choice)) {
        sendJson(res, 400, {
          ok: false,
          error: 'choice must be one of: ' + FOUND_US_CHOICES.join(', '),
        });
        return;
      }
      state.foundUs[choice] += 1;
      const deviceId = cleanField(body.deviceId);
      if (deviceId) state.devices[deviceId] = new Date().toISOString();
      state.lastUpdated = new Date().toISOString();
      saveState();
      sendJson(res, 200, { ok: true, choice, count: state.foundUs[choice], foundUs: state.foundUs });
    });
    return;
  }

  // ---------- per-app open counts (Dec 26, 2026) ----------
  // POST /app-open { app, deviceId? } — the site fires one of
  // these each time a visitor opens an app. app must be one of
  // APP_OPEN_NAMES (the grid's settled display names). The open is
  // a single +1 in the aggregate appOpens bucket: no name, no
  // email and no per-device record of the open is kept — the same
  // counts-only rule as /found-us. deviceId is optional; when it
  // comes along it only refreshes that device's last-seen time,
  // exactly like /found-us and /vr.
  if (req.method === 'POST' && pathname === '/app-open') {
    readJsonBody(req, MAX_BODY_BYTES, (err, body) => {
      if (err === 'too large') {
        sendJson(res, 413, { ok: false, error: 'body too large' });
        return;
      }
      if (err) {
        sendJson(res, 400, { ok: false, error: err });
        return;
      }
      const app = cleanField(body.app);
      if (!app || !APP_OPEN_NAMES.includes(app)) {
        sendJson(res, 400, {
          ok: false,
          error: 'app must be one of: ' + APP_OPEN_NAMES.join(', '),
        });
        return;
      }
      state.appOpens[app] += 1;
      const deviceId = cleanField(body.deviceId);
      if (deviceId) state.devices[deviceId] = new Date().toISOString();
      state.lastUpdated = new Date().toISOString();
      saveState();
      sendJson(res, 200, { ok: true, app, count: state.appOpens[app], appOpens: state.appOpens });
    });
    return;
  }

  // ---------- parachute counts (Dec 24) ----------
  // POST /parachute/jump { token } — one Tower parachute jump reached
  // the ground. Matthew approved the platform-wide count (Dec 24,
  // 10:15 EST: "Yes I want it"). token is an anonymous per-device
  // token the town page generates once and keeps in localStorage —
  // no name, no IP and no user agent is read or stored, the same
  // rule as the door counts. jumps counts EVERY landing; the
  // jumpers set counts PEOPLE (one token = one person). The honest
  // limit: a person who clears their browser storage comes back as
  // a new token, so people is "devices that have jumped", counted
  // as people the same way visitorCount counts lookers.
  if (req.method === 'POST' && pathname === '/parachute/jump') {
    readJsonBody(req, MAX_BODY_BYTES, (err, body) => {
      if (err === 'too large') {
        sendJson(res, 413, { ok: false, error: 'body too large' });
        return;
      }
      if (err) {
        sendJson(res, 400, { ok: false, error: err });
        return;
      }
      const token = cleanField(body.token);
      if (!token) {
        sendJson(res, 400, { ok: false, error: 'token is required (string, max 128 chars)' });
        return;
      }
      state.parachuteJumps += 1;
      if (!state.parachuteJumpers[token]) {
        state.parachuteJumpers[token] = new Date().toISOString();
      }
      state.lastUpdated = new Date().toISOString();
      saveState();
      sendJson(res, 200, {
        ok: true,
        people: Object.keys(state.parachuteJumpers).length,
        jumps: state.parachuteJumps,
      });
    });
    return;
  }

  // GET /parachute/totals — the same two numbers, read-only, so the
  // town (and the media-center chart) can show them without jumping.
  if (req.method === 'GET' && pathname === '/parachute/totals') {
    sendJson(res, 200, {
      ok: true,
      people: Object.keys(state.parachuteJumpers).length,
      jumps: state.parachuteJumps,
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
      noteIp(deviceId, req);
      presenceBeat(deviceId, room, clientIp(req), room ? cleanPos(body.pos) : null);
      if (room) noteRoomMates(deviceId, room); // friend finding: remember who shared this room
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
    const answer = { ok: true, roomsNow: now.roomsNow, inRoomsNow: now.inRoomsNow, ipsByRoom: presenceIpsByRoom() };
    // Game presence (Dec 29): ?game=royal|park adds that game's player
    // list. No parameter (or an unknown game) = the answer is exactly
    // as before, for every existing consumer.
    const players = gamePlayers(url.searchParams.get('game'));
    if (players) answer.players = players;
    sendJson(res, 200, answer);
    return;
  }

  // ---------- friend finding endpoints (2026-12-11) ----------
  // All POST with a JSON body carrying the caller's deviceId, matching
  // the house pattern. Search is by name (names are public here) or by
  // exact email — email search answers ONLY for people who switched
  // "find me by my email" on, and an email is never shown to anyone.

  if (req.method === 'POST' && pathname === '/friends/search') {
    readJsonBody(req, MAX_BODY_BYTES, (err, body) => {
      if (err === 'too large') { sendJson(res, 413, { ok: false, error: 'body too large' }); return; }
      if (err) { sendJson(res, 400, { ok: false, error: err }); return; }
      const deviceId = cleanField(body.deviceId);
      if (!deviceId) { sendJson(res, 400, { ok: false, error: 'deviceId is required (string, max 128 chars)' }); return; }
      const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
      const found = [];
      if (email) {
        for (const [id, p] of Object.entries(state.people)) {
          if (id === deviceId) continue;
          if (!p.email || p.email !== email) continue;
          if (!settingsFor(id).findByEmail) continue;
          if (blockedEitherWay(deviceId, id)) continue;
          found.push(id);
        }
      } else {
        const q = cleanField(body.q);
        if (!q) { sendJson(res, 400, { ok: false, error: 'q (a name to look for) is required' }); return; }
        const needle = q.toLowerCase();
        for (const [id, p] of Object.entries(state.people)) {
          if (id === deviceId) continue;
          if (!(p.name || '').toLowerCase().includes(needle)) continue;
          if (blockedEitherWay(deviceId, id)) continue;
          found.push(id);
        }
        found.sort((a, b) => String(state.people[a].name).localeCompare(String(state.people[b].name)));
      }
      const people = found.slice(0, 20).map((id) => {
        const info = personInfo(id);
        info.relation = relationBetween(deviceId, id);
        return info;
      });
      sendJson(res, 200, { ok: true, people, count: people.length });
    });
    return;
  }

  // POST /friends/request { deviceId, to, note? } — ask someone to be
  // your friend. The target's own settings rule here: who-can-add is
  // enforced on THIS server, not just hidden in a page.
  if (req.method === 'POST' && pathname === '/friends/request') {
    readJsonBody(req, MAX_BODY_BYTES, (err, body) => {
      if (err === 'too large') { sendJson(res, 413, { ok: false, error: 'body too large' }); return; }
      if (err) { sendJson(res, 400, { ok: false, error: err }); return; }
      const deviceId = cleanField(body.deviceId);
      if (!deviceId) { sendJson(res, 400, { ok: false, error: 'deviceId is required (string, max 128 chars)' }); return; }
      const to = cleanField(body.to);
      if (!to) { sendJson(res, 400, { ok: false, error: 'to is required (the person deviceId, max 128 chars)' }); return; }
      if (to === deviceId) { sendJson(res, 400, { ok: false, error: "You can't send a friend request to yourself." }); return; }
      if (!state.people[deviceId]) { sendJson(res, 400, { ok: false, error: 'Come through the front door first, so people know your name.' }); return; }
      const target = personInfo(to);
      if (!target) { sendJson(res, 404, { ok: false, error: "That person isn't on Our Quest yet." }); return; }
      if (blockedEitherWay(deviceId, to)) { sendJson(res, 403, { ok: false, error: "You can't add this person." }); return; }
      if (areFriends(deviceId, to)) { sendJson(res, 400, { ok: false, error: 'You are already friends with ' + target.name + '.' }); return; }
      if (pendingBetween(deviceId, to)) { sendJson(res, 400, { ok: false, error: 'A friend request between you two is already waiting. Check your requests.' }); return; }
      const targetSettings = settingsFor(to);
      if (targetSettings.whoCanAdd === 'nobody') {
        sendJson(res, 403, { ok: false, error: target.name + " isn't taking friend requests right now." });
        return;
      }
      if (targetSettings.whoCanAdd === 'roommates' && !sharedRoomsBetween(deviceId, to)) {
        sendJson(res, 403, { ok: false, error: target.name + " only takes friend requests from people they've been in a room with." });
        return;
      }
      if (senderSlowed(deviceId)) {
        sendJson(res, 429, { ok: false, error: "Too many of your friend requests didn't land, so requests are paused for a day. Try again tomorrow." });
        return;
      }
      if (sentToday(deviceId) >= FRIEND_DAILY_LIMIT) {
        sendJson(res, 429, { ok: false, error: "You've sent " + FRIEND_DAILY_LIMIT + ' friend requests today — that is the daily limit. Try again tomorrow.' });
        return;
      }
      const note = typeof body.note === 'string' ? body.note.trim().slice(0, 200) : '';
      const request = { id: makeId('fr_'), from: deviceId, to, note, ts: new Date().toISOString() };
      state.friendReqs.push(request);
      if (state.friendReqs.length > 1000) state.friendReqs = state.friendReqs.slice(-1000);
      bumpSentToday(deviceId);
      state.devices[deviceId] = new Date().toISOString();
      state.lastUpdated = new Date().toISOString();
      saveState();
      sseDeliver(to, 'friend-request', { from: personInfo(deviceId), note, ts: request.ts });
      pushFriendRequestBuzz(request); // the friend-add buzz (Dec 26) — fire-and-forget
      sendJson(res, 200, { ok: true, request: { id: request.id, to: target, note, ts: request.ts } });
    });
    return;
  }

  // POST /friends/inbox { deviceId } — requests waiting for ME, split
  // honestly: people I have a real connection with (a room shared, a
  // friend in common) apart from brand-new people I have no link to yet.
  if (req.method === 'POST' && pathname === '/friends/inbox') {
    readJsonBody(req, MAX_BODY_BYTES, (err, body) => {
      if (err === 'too large') { sendJson(res, 413, { ok: false, error: 'body too large' }); return; }
      if (err) { sendJson(res, 400, { ok: false, error: err }); return; }
      const deviceId = cleanField(body.deviceId);
      if (!deviceId) { sendJson(res, 400, { ok: false, error: 'deviceId is required (string, max 128 chars)' }); return; }
      const connected = [];
      const newPeople = [];
      const mine = state.friendReqs
        .filter((r) => r.to === deviceId)
        .sort((a, b) => String(b.ts).localeCompare(String(a.ts)));
      for (const r of mine) {
        const from = personInfo(r.from);
        if (!from) continue;
        const reason = reasonBetween(deviceId, r.from);
        const item = { id: r.id, from, note: r.note || '', ts: r.ts, reason, connected: !!reason };
        if (reason) connected.push(item);
        else newPeople.push(item);
      }
      sendJson(res, 200, { ok: true, connected, newPeople, count: connected.length + newPeople.length });
    });
    return;
  }

  // POST /friends/outgoing { deviceId } — requests I sent that are still
  // waiting. A request that was quietly declined simply isn't here any
  // more — the sender is never shown a "no" (silent decline).
  if (req.method === 'POST' && pathname === '/friends/outgoing') {
    readJsonBody(req, MAX_BODY_BYTES, (err, body) => {
      if (err === 'too large') { sendJson(res, 413, { ok: false, error: 'body too large' }); return; }
      if (err) { sendJson(res, 400, { ok: false, error: err }); return; }
      const deviceId = cleanField(body.deviceId);
      if (!deviceId) { sendJson(res, 400, { ok: false, error: 'deviceId is required (string, max 128 chars)' }); return; }
      const requests = state.friendReqs
        .filter((r) => r.from === deviceId)
        .sort((a, b) => String(b.ts).localeCompare(String(a.ts)))
        .map((r) => ({ id: r.id, to: personInfo(r.to), note: r.note || '', ts: r.ts }))
        .filter((r) => r.to);
      sendJson(res, 200, { ok: true, requests, count: requests.length });
    });
    return;
  }

  // POST /friends/respond { deviceId, id, action: "accept"|"decline" }
  // Accept: the two become friends both ways and the platform friend-add
  // count goes up by one (the same counter the stat board reads).
  // Decline: the request is gone and the sender is told NOTHING.
  if (req.method === 'POST' && pathname === '/friends/respond') {
    readJsonBody(req, MAX_BODY_BYTES, (err, body) => {
      if (err === 'too large') { sendJson(res, 413, { ok: false, error: 'body too large' }); return; }
      if (err) { sendJson(res, 400, { ok: false, error: err }); return; }
      const deviceId = cleanField(body.deviceId);
      if (!deviceId) { sendJson(res, 400, { ok: false, error: 'deviceId is required (string, max 128 chars)' }); return; }
      const id = cleanField(body.id);
      if (!id) { sendJson(res, 400, { ok: false, error: 'id is required (the request id)' }); return; }
      const action = cleanField(body.action);
      if (action !== 'accept' && action !== 'decline') {
        sendJson(res, 400, { ok: false, error: 'action must be "accept" or "decline"' });
        return;
      }
      const ix = state.friendReqs.findIndex((r) => r.id === id);
      if (ix < 0 || state.friendReqs[ix].to !== deviceId) {
        sendJson(res, 404, { ok: false, error: 'That request is not waiting for you.' });
        return;
      }
      const request = state.friendReqs[ix];
      state.friendReqs.splice(ix, 1);
      if (action === 'accept') {
        addToList(state.friends, deviceId, request.from);
        addToList(state.friends, request.from, deviceId);
        state.friendAdds += 1; // the platform total the stat board reads
        recordOutcome(request.from, 'accepted');
        state.devices[deviceId] = new Date().toISOString();
        state.lastUpdated = new Date().toISOString();
        saveState();
        sseDeliver(request.from, 'friend-accepted', { by: personInfo(deviceId), ts: new Date().toISOString() });
        pushFriendAcceptedBuzz(request, deviceId); // the friend-add buzz (Dec 26) — fire-and-forget
        sendJson(res, 200, { ok: true, accepted: true, friend: personInfo(request.from), friendAdds: state.friendAdds });
      } else {
        recordOutcome(request.from, 'declined');
        saveState();
        // Silent on purpose: no event, no message, no state the sender
        // can read. The request simply stops existing.
        sendJson(res, 200, { ok: true, accepted: false });
      }
    });
    return;
  }

  // POST /friends/withdraw { deviceId, id } — take back a request I sent.
  if (req.method === 'POST' && pathname === '/friends/withdraw') {
    readJsonBody(req, MAX_BODY_BYTES, (err, body) => {
      if (err === 'too large') { sendJson(res, 413, { ok: false, error: 'body too large' }); return; }
      if (err) { sendJson(res, 400, { ok: false, error: err }); return; }
      const deviceId = cleanField(body.deviceId);
      if (!deviceId) { sendJson(res, 400, { ok: false, error: 'deviceId is required (string, max 128 chars)' }); return; }
      const id = cleanField(body.id);
      if (!id) { sendJson(res, 400, { ok: false, error: 'id is required (the request id)' }); return; }
      const ix = state.friendReqs.findIndex((r) => r.id === id);
      if (ix < 0 || state.friendReqs[ix].from !== deviceId) {
        sendJson(res, 404, { ok: false, error: 'That request is not one you sent.' });
        return;
      }
      state.friendReqs.splice(ix, 1);
      recordOutcome(deviceId, 'withdrawn');
      saveState();
      sendJson(res, 200, { ok: true });
    });
    return;
  }

  // POST /friends/list { deviceId } — my friends, the people I follow
  // (my "watching" list), and the people I have blocked.
  if (req.method === 'POST' && pathname === '/friends/list') {
    readJsonBody(req, MAX_BODY_BYTES, (err, body) => {
      if (err === 'too large') { sendJson(res, 413, { ok: false, error: 'body too large' }); return; }
      if (err) { sendJson(res, 400, { ok: false, error: err }); return; }
      const deviceId = cleanField(body.deviceId);
      if (!deviceId) { sendJson(res, 400, { ok: false, error: 'deviceId is required (string, max 128 chars)' }); return; }
      const infos = (list) => (Array.isArray(list) ? list : []).map(personInfo).filter(Boolean);
      sendJson(res, 200, {
        ok: true,
        friends: infos(state.friends[deviceId]),
        following: infos(state.follows[deviceId]),
        blocked: infos(state.blocks[deviceId]),
      });
    });
    return;
  }

  // POST /friends/remove { deviceId, friendId } — take someone off my
  // friends. Quiet and two-way; it is not a block (they can be found
  // and asked again).
  if (req.method === 'POST' && pathname === '/friends/remove') {
    readJsonBody(req, MAX_BODY_BYTES, (err, body) => {
      if (err === 'too large') { sendJson(res, 413, { ok: false, error: 'body too large' }); return; }
      if (err) { sendJson(res, 400, { ok: false, error: err }); return; }
      const deviceId = cleanField(body.deviceId);
      if (!deviceId) { sendJson(res, 400, { ok: false, error: 'deviceId is required (string, max 128 chars)' }); return; }
      const friendId = cleanField(body.friendId);
      if (!friendId) { sendJson(res, 400, { ok: false, error: 'friendId is required' }); return; }
      removeFromList(state.friends, deviceId, friendId);
      removeFromList(state.friends, friendId, deviceId);
      saveState();
      sendJson(res, 200, { ok: true });
    });
    return;
  }

  // POST /friends/follow and /friends/unfollow { deviceId, to } — the
  // pressure-free channel for people you don't know yet: one-way, no
  // approval needed, kept as your own "watching" list on the server.
  if (req.method === 'POST' && (pathname === '/friends/follow' || pathname === '/friends/unfollow')) {
    readJsonBody(req, MAX_BODY_BYTES, (err, body) => {
      if (err === 'too large') { sendJson(res, 413, { ok: false, error: 'body too large' }); return; }
      if (err) { sendJson(res, 400, { ok: false, error: err }); return; }
      const deviceId = cleanField(body.deviceId);
      if (!deviceId) { sendJson(res, 400, { ok: false, error: 'deviceId is required (string, max 128 chars)' }); return; }
      const to = cleanField(body.to);
      if (!to) { sendJson(res, 400, { ok: false, error: 'to is required (the person deviceId)' }); return; }
      if (pathname === '/friends/follow') {
        if (to === deviceId) { sendJson(res, 400, { ok: false, error: "You can't follow yourself." }); return; }
        if (!state.people[to]) { sendJson(res, 404, { ok: false, error: "That person isn't on Our Quest yet." }); return; }
        if (blockedEitherWay(deviceId, to)) { sendJson(res, 403, { ok: false, error: "You can't follow this person." }); return; }
        addToList(state.follows, deviceId, to);
      } else {
        removeFromList(state.follows, deviceId, to);
      }
      saveState();
      sendJson(res, 200, { ok: true, following: listHas(state.follows, deviceId, to) });
    });
    return;
  }

  // POST /friends/block { deviceId, target } — the full stop: the
  // friendship ends both ways, follows end both ways, waiting requests
  // between the two are cleared, and neither can find or be suggested
  // to the other. /friends/unblock lifts my side of it.
  if (req.method === 'POST' && (pathname === '/friends/block' || pathname === '/friends/unblock')) {
    readJsonBody(req, MAX_BODY_BYTES, (err, body) => {
      if (err === 'too large') { sendJson(res, 413, { ok: false, error: 'body too large' }); return; }
      if (err) { sendJson(res, 400, { ok: false, error: err }); return; }
      const deviceId = cleanField(body.deviceId);
      if (!deviceId) { sendJson(res, 400, { ok: false, error: 'deviceId is required (string, max 128 chars)' }); return; }
      const target = cleanField(body.target);
      if (!target) { sendJson(res, 400, { ok: false, error: 'target is required (the person deviceId)' }); return; }
      if (pathname === '/friends/block') {
        if (target === deviceId) { sendJson(res, 400, { ok: false, error: "You can't block yourself." }); return; }
        addToList(state.blocks, deviceId, target);
        removeFromList(state.friends, deviceId, target);
        removeFromList(state.friends, target, deviceId);
        removeFromList(state.follows, deviceId, target);
        removeFromList(state.follows, target, deviceId);
        state.friendReqs = state.friendReqs.filter(
          (r) => !((r.from === deviceId && r.to === target) || (r.from === target && r.to === deviceId))
        );
      } else {
        removeFromList(state.blocks, deviceId, target);
      }
      saveState();
      sendJson(res, 200, { ok: true, blocked: listHas(state.blocks, deviceId, target) });
    });
    return;
  }

  // POST /friends/dismiss { deviceId, target } — "stop suggesting this
  // person to me", remembered on the server so it sticks on every
  // phone and visit, not just this one.
  if (req.method === 'POST' && pathname === '/friends/dismiss') {
    readJsonBody(req, MAX_BODY_BYTES, (err, body) => {
      if (err === 'too large') { sendJson(res, 413, { ok: false, error: 'body too large' }); return; }
      if (err) { sendJson(res, 400, { ok: false, error: err }); return; }
      const deviceId = cleanField(body.deviceId);
      if (!deviceId) { sendJson(res, 400, { ok: false, error: 'deviceId is required (string, max 128 chars)' }); return; }
      const target = cleanField(body.target);
      if (!target) { sendJson(res, 400, { ok: false, error: 'target is required (the person deviceId)' }); return; }
      addToList(state.dismissals, deviceId, target);
      saveState();
      sendJson(res, 200, { ok: true });
    });
    return;
  }

  // POST /friends/suggestions { deviceId } — people I might know, in
  // the order Matthew set: the person who invited me first, then people
  // I've shared a room with, then friends-of-friends, then the newest
  // members ("New here"). Every entry carries its honest reason. Never
  // suggested: myself, my friends, anyone blocked either way, anyone I
  // dismissed, anyone who turned "suggest me" off, and anyone with a
  // request already between us.
  if (req.method === 'POST' && pathname === '/friends/suggestions') {
    readJsonBody(req, MAX_BODY_BYTES, (err, body) => {
      if (err === 'too large') { sendJson(res, 413, { ok: false, error: 'body too large' }); return; }
      if (err) { sendJson(res, 400, { ok: false, error: err }); return; }
      const deviceId = cleanField(body.deviceId);
      if (!deviceId) { sendJson(res, 400, { ok: false, error: 'deviceId is required (string, max 128 chars)' }); return; }
      const me = state.people[deviceId];
      if (!me) { sendJson(res, 200, { ok: true, suggestions: [], count: 0 }); return; }
      const excluded = (id) =>
        id === deviceId ||
        areFriends(deviceId, id) ||
        blockedEitherWay(deviceId, id) ||
        listHas(state.dismissals, deviceId, id) ||
        !settingsFor(id).suggestMe ||
        !!pendingBetween(deviceId, id);
      const tiers = [[], [], [], []];
      const seen = new Set();
      const put = (tier, id, reason) => {
        if (seen.has(id) || excluded(id)) return;
        const info = personInfo(id);
        if (!info) return;
        seen.add(id);
        tiers[tier].push({ ...info, reason });
      };
      // Tier 0: the invite link, both directions.
      const inviterId = uniquePersonByName(me.inviterName);
      if (inviterId && inviterId !== deviceId) {
        put(0, inviterId, (state.people[inviterId] || {}).name + ' invited you');
      }
      for (const [id, p] of Object.entries(state.people)) {
        if (p.inviterName && me.name && p.inviterName.trim().toLowerCase() === me.name.trim().toLowerCase()) {
          if (uniquePersonByName(p.inviterName) === deviceId) put(0, id, 'You invited ' + p.name);
        }
      }
      // Tier 1: room-mates, most rooms shared first, then most recent.
      const mates = Object.entries(state.roomMates[deviceId] || {})
        .sort((a, b) => (b[1].rooms.length - a[1].rooms.length) || String(b[1].lastTs).localeCompare(String(a[1].lastTs)));
      for (const [id] of mates) put(1, id, reasonBetween(deviceId, id));
      // Tier 2: friends of my friends, most in common first.
      const mutualRanked = Object.keys(state.people)
        .map((id) => ({ id, n: mutualFriendIds(deviceId, id).length }))
        .filter((x) => x.n > 0)
        .sort((a, b) => b.n - a.n);
      for (const x of mutualRanked) put(2, x.id, reasonBetween(deviceId, x.id));
      // Tier 3: newest members first.
      const newest = Object.keys(state.people).sort((a, b) =>
        String(state.people[b].ts || '').localeCompare(String(state.people[a].ts || ''))
      );
      for (const id of newest) put(3, id, 'New here');
      const suggestions = [].concat(...tiers).slice(0, 30);
      sendJson(res, 200, { ok: true, suggestions, count: suggestions.length });
    });
    return;
  }

  // POST /friends/settings { deviceId, findByEmail?, suggestMe?,
  // whoCanAdd? } — read or change my friend-finding switches. With no
  // change fields it simply answers with the current settings. The
  // switches are real: search, suggestions and request creation all
  // read them on this server.
  if (req.method === 'POST' && pathname === '/friends/settings') {
    readJsonBody(req, MAX_BODY_BYTES, (err, body) => {
      if (err === 'too large') { sendJson(res, 413, { ok: false, error: 'body too large' }); return; }
      if (err) { sendJson(res, 400, { ok: false, error: err }); return; }
      const deviceId = cleanField(body.deviceId);
      if (!deviceId) { sendJson(res, 400, { ok: false, error: 'deviceId is required (string, max 128 chars)' }); return; }
      const cur = settingsFor(deviceId);
      const next = { ...cur };
      if (typeof body.findByEmail === 'boolean') next.findByEmail = body.findByEmail;
      if (typeof body.suggestMe === 'boolean') next.suggestMe = body.suggestMe;
      if (typeof body.whoCanAdd === 'string') {
        if (!['everybody', 'roommates', 'nobody'].includes(body.whoCanAdd)) {
          sendJson(res, 400, { ok: false, error: 'whoCanAdd must be "everybody", "roommates" or "nobody"' });
          return;
        }
        next.whoCanAdd = body.whoCanAdd;
      }
      state.friendSettings[deviceId] = next;
      saveState();
      sendJson(res, 200, { ok: true, settings: next });
    });
    return;
  }

  // Profile spot (Dec 27, 2026 — Matthew's ruling: the profile is tied
  // to the email you sign in with). Two routes, both POST so the
  // identifier rides in the body, never in a URL:
  //   POST /profile/get  { kind: "email"|"phone", id } -> { ok, profile|null }
  //   POST /profile/save { kind, id, profile: { name, pic, age, status, about, figure, state, town } }
  // Answers carry the profile fields ONLY — never the identifier, never
  // the storage key (his settled rule: emails and phone numbers are
  // never shown anywhere). A person can only read or write the profile
  // of the identifier they signed in with. The ONE list route is
  // /profile/shared (added Dec 27, 02:43 for the wall sharing option):
  // it hands out ONLY the profiles whose owners turned sharing on,
  // and only their public face — name, picture, status, about line,
  // figure, town, state, and the random public handle. No identifier,
  // no key, no age, and nothing at all for anybody who didn't opt in.
  if (req.method === 'POST' && pathname === '/profile/get') {
    readJsonBody(req, MAX_BODY_BYTES, (err, body) => {
      if (err === 'too large') { sendJson(res, 413, { ok: false, error: 'body too large' }); return; }
      if (err) { sendJson(res, 400, { ok: false, error: err }); return; }
      const key = profileKeyFor(body.kind, body.id);
      if (!key) { sendJson(res, 400, { ok: false, error: 'a valid email or phone identifier is required' }); return; }
      sendJson(res, 200, { ok: true, profile: state.profiles[key] || null });
    });
    return;
  }

  if (req.method === 'POST' && pathname === '/profile/save') {
    readJsonBody(req, MAX_PROFILE_BODY_BYTES, (err, body) => {
      if (err === 'too large') { sendJson(res, 413, { ok: false, error: 'body too large' }); return; }
      if (err) { sendJson(res, 400, { ok: false, error: err }); return; }
      const key = profileKeyFor(body.kind, body.id);
      if (!key) { sendJson(res, 400, { ok: false, error: 'a valid email or phone identifier is required' }); return; }
      if (!body.profile || typeof body.profile !== 'object') { sendJson(res, 400, { ok: false, error: 'profile is required (object)' }); return; }
      if (typeof body.profile.pic === 'string' && body.profile.pic.length > MAX_PROFILE_PIC_LEN) {
        sendJson(res, 400, { ok: false, error: 'picture is too large — the app downscales it before sending' });
        return;
      }
      const rec = cleanProfile(body.profile);
      // The public handle survives saves: keep the one already on the
      // record, and mint one the first time sharing is turned on.
      const prev = state.profiles[key];
      if (!rec.pub && prev && prev.pub) rec.pub = prev.pub;
      if (rec.share && !rec.pub) rec.pub = newProfilePub();
      rec.updatedAt = new Date().toISOString();
      state.profiles[key] = rec;
      saveState();
      sendJson(res, 200, { ok: true, profile: rec });
    });
    return;
  }

  // Wall sharing (Dec 27, 02:43 — Matthew: "They have the option if
  // they want to be shared on the wall"). POST /profile/shared ->
  // { ok, profiles: [...] }: every profile whose owner turned the
  // share option on, most recently updated first, public face only
  // (pub, name, pic, status, about, figure, updatedAt). A profile
  // with no name has nothing to show and is skipped. Opted-out and
  // never-saved profiles simply do not exist here.
  if (req.method === 'POST' && pathname === '/profile/shared') {
    readJsonBody(req, MAX_BODY_BYTES, (err, body) => {
      if (err === 'too large') { sendJson(res, 413, { ok: false, error: 'body too large' }); return; }
      if (err) { sendJson(res, 400, { ok: false, error: err }); return; }
      const out = [];
      for (const rec of Object.values(state.profiles)) {
        if (!rec || rec.share !== true || !rec.name) continue;
        out.push({ pub: rec.pub || '', name: rec.name, pic: rec.pic || '', status: rec.status || '', about: rec.about || '', figure: rec.figure || '', state: rec.state || '', town: rec.town || '', updatedAt: rec.updatedAt || '' });
      }
      out.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
      sendJson(res, 200, { ok: true, profiles: out.slice(0, 60) });
    });
    return;
  }

  // Coverage counts (Dec 27, 2026 — the where-you're-from line feeds
  // Matthew's US coverage map: a state lights up as people from it
  // arrive). POST /profile/states -> { ok, total, counts }: how many
  // saved profiles carry each state, across ALL profiles (not just
  // the shared ones — the map is about where people come from).
  // Counts ONLY: no names, no identifiers, no keys, nothing about
  // any one person. States with nobody yet simply aren't in the map.
  if (req.method === 'POST' && pathname === '/profile/states') {
    readJsonBody(req, MAX_BODY_BYTES, (err, body) => {
      if (err === 'too large') { sendJson(res, 413, { ok: false, error: 'body too large' }); return; }
      if (err) { sendJson(res, 400, { ok: false, error: err }); return; }
      const counts = {};
      let total = 0;
      for (const rec of Object.values(state.profiles)) {
        if (!rec || !rec.state || !PROFILE_STATES.includes(rec.state)) continue;
        counts[rec.state] = (counts[rec.state] || 0) + 1;
        total++;
      }
      sendJson(res, 200, { ok: true, total, counts });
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
