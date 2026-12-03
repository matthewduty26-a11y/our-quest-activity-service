# Our Quest — Activity Service

A tiny server that collects activity from the Our Quest website so the counts
are **real and shared**, not stored separately on each visitor's phone.

Today the Our Quest site is a static page (hosted on Neocities). Hearts,
emojis, comments, and Lantern Call pings happen in each visitor's own browser
and nobody else ever sees them. This service is the missing piece: every phone
POSTs its events here, and this service keeps the running totals that the
private media-center chart (and later the site itself) can read back.

## What it does

- Receives events from browsers: **heart**, **emoji**, **comment**,
  **ping** (a Lantern Call ping sent), and **answered** (a Lantern Call answered).
- Keeps overall counts per type, plus counts per area per type
  (for example: Village Wall, Shorts, Merch Store, Lantern Call).
- Persists counts to `data.json` in this folder so a restart doesn't lose them.
- Allows cross-origin requests from any origin (CORS `*`), because the static
  Our Quest site on Neocities POSTs to it directly from visitors' browsers.
- Written with Node.js built-in modules only — **no npm dependencies**.

No personal information is collected: an event is just a type, an area name,
and an anonymous per-device ID generated in the visitor's browser.

## Endpoints

| Method | Path      | What it does |
| ------ | --------- | ------------ |
| GET    | `/health` | Returns `{"ok":true}` — used to check the service is up. |
| POST   | `/event`  | Records one event. JSON body: `{"type":"heart","area":"Village Wall","deviceId":"..."}`. `type` must be one of `heart`, `emoji`, `comment`, `ping`, `answered` — anything else gets a `400`. |
| GET    | `/totals` | Returns overall counts per type, counts per area per type, the number of distinct devices seen, and a `lastUpdated` timestamp. |
| POST   | `/post`   | Stores a Quest Scroll (Village Wall) post so it travels to every phone. JSON body: `{"deviceId":"...","name":"...","text":"..."}` (`name` optional, defaults to "Anonymous"; `ts` optional). Text must be non-empty, max 2,000 chars. Returns `{"ok":true,"post":{...}}` with the server-assigned `id`. At most 500 posts are stored (oldest roll off). |
| GET    | `/posts`  | Returns `{"ok":true,"posts":[...],"count":n}` — stored wall posts, **newest first**, at most 200. Each post carries a `commentCount`. |
| POST   | `/comment` | Stores a comment. JSON body: `{"deviceId":"...","postId":"...","name":"...","text":"..."}`. `postId` may be a server post id **or a built-in site post id (any string)** — comments key off the string either way, so built-in posts accept comments too. Same text rules as `/post`. Returns `{"ok":true,"comment":{...}}`. At most 5,000 comments stored in total (oldest roll off). |
| GET    | `/comments?postId=X` | Returns `{"ok":true,"postId":"X","comments":[...],"count":n}` for one post, **oldest first**. With no `postId`, returns `{"ok":true,"commentsByPost":{postId:[...]}}` — every stored thread in one map. |

The content endpoints (`/post`, `/comment`) carry words only — they do **not**
change the counters. Counts keep flowing through `/event` exactly as before.

### Example

```bash
curl https://<service-url>/health
# {"ok":true}

curl -X POST https://<service-url>/event \
  -H 'Content-Type: application/json' \
  -d '{"type":"heart","area":"Village Wall","deviceId":"test-1"}'
# {"ok":true,"type":"heart","area":"Village Wall","total":1,"areaTotal":1,"lastUpdated":"..."}

curl https://<service-url>/totals
```

## Run it locally

```bash
node server.js          # or: npm start
# listens on $PORT, or 3000 if PORT is not set
```

## Remaining deploy steps (Render)

Billing is already set up on Render (card on file, workspace on the free
Hobby plan). **No service has been created yet, and no charge starts until
one is.** To finish:

1. **Get this code into a place Render can pull from.** Either:
   - push this folder to a Git repository (GitHub/GitLab) and connect it, or
   - build the included `Dockerfile` and push the image to a registry, then
     use Render's "Existing Image" option.
2. **Create the web service** in the Render dashboard:
   - New → Web Service → pick the repo (or existing image).
   - Runtime: Node (or Docker if using the image). Build command: none needed
     (no dependencies). Start command: `npm start`.
   - Instance type: **Starter — $7/month** (0.5 CPU / 512 MB).
   - Render sets `PORT` automatically; this service already listens on it.
3. **Verify it's live:** open `https://<service-url>/health` — it should
   return `{"ok":true}`. Then POST a test event and check `/totals`.
4. **Wire the site to it:** in the Our Quest site code, POST events to
   `https://<service-url>/event` whenever a visitor taps the heart / emoji /
   comment / Lantern Call ping controls, and read `/totals` for the shared
   counters. Until this step is done, the site keeps its per-device counts
   and nothing changes for visitors.
5. **Note on persistence:** counts are stored in `data.json` on the service's
   local disk. Render's filesystem is reset on redeploys/restarts unless a
   persistent disk is attached — attach a Render persistent disk mounted at
   the app folder, or accept that counts can reset on redeploy. (For a first
   version this is acceptable; the chart's nightly confirmed totals remain
   the record.)

## Files

- `server.js` — the whole service (Node built-ins only).
- `package.json` — name + `npm start` script.
- `Dockerfile` — `node:20-alpine`, runs `server.js`.
- `data.json` — created at runtime; the persisted counters.
