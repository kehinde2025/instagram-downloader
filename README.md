# InstaDownload

A minimal Next.js app for downloading public Instagram photos, Reels and videos.

## Honest status of this build

**2026-12-13: migrated from scraping Instagram's embed page to the
"Instagram Reels & Stories Downloader API" on RapidAPI.** The app no
longer fetches instagram.com at all for media resolution — `/api/resolve`
now calls a third-party provider (`lib/rapidapi.js`) over `GET /convert`,
authenticated with `RAPIDAPI_KEY`/`RAPIDAPI_HOST`. This removes the
"Instagram can change their markup at any time and break this silently"
risk the previous build carried, at the cost of depending on a paid
provider instead. See "RapidAPI integration" below for exactly what is
and isn't confirmed about this provider's real response shape — **this
is the thing to read before trusting this build.**

The redirect-validated/timeout-guarded fetch layer (`lib/safeFetch.js`),
the CDN allowlist re-validation on every returned URL, and the rate
limiter are unchanged by this migration and keep the guarantees described
further down.

Here's exactly what's been checked, and how.

**Verified by automated tests that actually assert outcomes (`npm test`,
45 tests, all passing — full output below):**
- Invalid/non-Instagram URLs are rejected before any network call is made
  (including before spending a call on the paid API).
- Missing `RAPIDAPI_KEY`/`RAPIDAPI_HOST` is rejected with a clear
  `CONFIG_ERROR` (HTTP 500) rather than a confusing downstream failure.
- The RapidAPI request is sent with the right headers (`X-RapidAPI-Key`,
  `X-RapidAPI-Host`) and the Instagram URL as the `url` query param —
  verified by inspecting exactly what was passed to `fetch()`, not by
  calling the real API.
- **Media type is never assumed.** Tested: a response with an explicit
  `type: "image"`/`"video"` is trusted; a response with no type but a
  `video_url`-style field is inferred as video; a bare URL ending in
  `.mp4` with no other signal is inferred as video; a bare URL with *no*
  video signal at all defaults to `image`, not `video` — this was an
  explicit requirement for this migration (see "Media type handling"
  below) and is tested in both directions, not just the video case.
- Carousel (multiple returned items) is reported as `type: "carousel"`
  with each item's own type preserved.
- The media-CDN allowlist (`isAllowedMediaHost`) accepts real
  `cdninstagram.com`/`fbcdn.net` hosts and rejects lookalike hosts
  (`notcdninstagram.com`, `cdninstagram.com.evil.com`,
  `evilcdninstagram.com`) and non-HTTPS URLs.
- **Every URL the RapidAPI provider returns is re-validated against that
  same CDN allowlist before being handed to the client** — an item on a
  disallowed host is dropped (and logged by hostname only, never the full
  URL or any token in it); if every item in a response is dropped this
  way, the resolver throws `NOT_FOUND` rather than returning an empty or
  broken "success". Tested directly, including the "one bad item, one
  good item" case (the good one still comes through).
- Upstream error statuses are mapped to sane, non-leaking outcomes:
  401/403 → generic `FETCH_FAILED` (key/host details go to the server
  log only, and the key itself is never logged even there); 429 →
  `UPSTREAM_RATE_LIMITED`; any other non-2xx → `FETCH_FAILED`; malformed
  (non-JSON) bodies → `FETCH_FAILED` instead of an unhandled exception;
  an aborted/timed-out request → `TIMEOUT`.
- **Redirects are validated hop-by-hop before being followed, not after.**
  `lib/safeFetch.js` uses `redirect: 'manual'`, inspects the `Location`
  header of every 3xx response, validates the destination's protocol
  (HTTPS only) and hostname (against the caller's allowlist) *before*
  requesting it, and enforces a 5-redirect cap. Tested: a redirect to an
  allowed host is followed; a redirect to `attacker.example` is rejected
  without ever being requested; a missing or malformed `Location` header
  is rejected; exceeding the redirect cap is rejected.
- **Every request (to Instagram's embed page and to CDN media) is
  protected by a timeout across its ENTIRE lifecycle — connection,
  headers, and body streaming — not just until headers arrive.** Tested
  directly with a response whose headers arrive immediately but whose
  body then hangs indefinitely (no close, no error, no further data):
  the timeout still fires and aborts it. A separate test confirms a
  slow-but-steady multi-chunk transfer that legitimately takes *longer*
  than one `timeoutMs` window is NOT killed early — see "Timeout
  coverage" below for why this is an idle timeout, not a flat
  total-duration cap, and why that distinction matters for this app
  specifically.
- A live, non-mocked probe (an actual local HTTPS server, not a fetch
  mock) confirmed the guarded stream still delivers data progressively
  in real network chunks rather than buffering the whole response before
  yielding anything, and that it survived a transfer whose total time
  exceeded `timeoutMs` because the idle timer kept resetting on
  each chunk. Output reproduced in "Streaming verification" below.
- Rate limiting: tested as a unit (window/limit/reset logic) and smoke
  live via `curl` — 31 rapid requests to `/api/download` returned 29×400
  (expected validation failures) then 2×429 once the per-minute cap was
  hit, with a `Retry-After: 60` header confirmed present on the 429,
  re-run and re-confirmed after this pass's changes.
- **Client IP selection prefers the header Vercel's own docs identify as
  most trustworthy** (`x-vercel-forwarded-for`), falls back to
  `x-forwarded-for` and then `x-real-ip`, and falls back to a documented
  fixed placeholder (`'local-dev'`) when none are present (local
  development). Tested: the preferred header wins when multiple headers
  disagree (including a simulated spoofing attempt), each fallback
  engages in order when earlier ones are absent or empty, and
  comma-separated values are split and trimmed correctly. See "Client IP
  trust" below for exactly what is and isn't guaranteed here.
- `npm run build` passes clean, no errors or warnings beyond Next.js's
  own output.
- Homepage renders at http://localhost:3000, returns HTTP 200.

**Not verified — and this is still the one that matters most:** a real
call to the live RapidAPI endpoint. This sandbox has no RapidAPI key (you
add your own to `.env.local`) and could not reach either the live
endpoint or the provider's own RapidAPI documentation page to confirm its
exact JSON response shape ahead of time. Every test above mocks
`global.fetch` with response shapes `lib/rapidapi.js`'s normalizer is
*designed* to handle — they prove the parsing, type-inference, allowlist,
and error-handling logic behaves correctly *given* those shapes. **They
cannot prove the real provider's response actually looks like any of
them.** See "RapidAPI integration — what's unverified" below for exactly
what to check first, and what to adjust in the code if the real shape
differs.

**You must test this yourself, with your real key, before trusting it in
production.** Exact steps:

1. Add your real `RAPIDAPI_KEY` (and `RAPIDAPI_HOST`, if different from
   the default) to `.env.local`.
2. `npm install && npm run dev`
3. Open http://localhost:3000
4. Paste a real public post URL (`/p/...`), a Reel (`/reel/...`), and if
   you can find one, a carousel post — test all three kinds separately.
5. Confirm each actually shows a preview with the correct media type
   (an image doesn't show as a broken video player, a Reel isn't shown
   as a static image) and produces a working download (open the
   downloaded file, don't just check for a 200 response).
6. If something's wrong, open the browser's Network tab and check what
   `/api/resolve` returned, and check your server logs — a dropped item
   logs the exact hostname RapidAPI returned that isn't on the CDN
   allowlist (see "RapidAPI integration" below for what to do about it),
   and a rejected request logs the HTTP status from RapidAPI.

### Automated test output (this run)

```
$ npm test
...
1..45
# tests 45
# suites 0
# pass 45
# fail 0
# cancelled 0
# skipped 0
# todo 0
```

Run it yourself any time with `npm test` — see `tests/*.test.mjs` for
exactly what each test asserts. Nothing in that suite merely prints
"PASS"; every test uses `node:assert` and fails the process (non-zero
exit code) if an expected value, error code, or call count doesn't match.

### Build output (this run)

```
$ npm run build
  ▲ Next.js 14.2.35
 ✓ Compiled successfully
 ✓ Generating static pages (6/6)

Route (app)                Size     First Load JS
┌ ○ /                      1.71 kB  88.9 kB
├ ○ /_not-found            873 B    88.1 kB
├ ƒ /api/download          0 B      0 B
└ ƒ /api/resolve           0 B      0 B
```

## How retrieval works now (RapidAPI)

`lib/rapidapi.js` sends `GET https://<RAPIDAPI_HOST>/convert?url=<the
instagram URL>` to the configured RapidAPI provider, authenticated with
`X-RapidAPI-Key`/`X-RapidAPI-Host` headers, and normalizes whatever JSON
comes back into the shape the rest of the app already expects:
`{ type: 'image'|'video'|'carousel', items: [{ type, url, thumbnail }] }`.
That request goes through `lib/safeFetch.js` (the same redirect-validated,
timeout-guarded fetch wrapper used for the CDN media download), pinned to
only the configured RapidAPI host, with a 10s timeout and zero redirects
allowed.

Instagram's own servers are never contacted directly by this app anymore
— the frontend talks to `/api/resolve`, which talks to RapidAPI, which is
presumably doing whatever Instagram-facing work it does on its own
infrastructure.

### Media type handling — the part this migration was explicit about

A prior build of this app (when it scraped Instagram directly) always
knew exactly what it was looking at, because the Instagram GraphQL blob
has an explicit `is_video` flag. A generic third-party API doesn't
guarantee the same clarity, so `normalizeItem()` in `lib/rapidapi.js`
checks, **in this order, per item**, and never just assumes "video":

1. An explicit `type`/`media_type` field (`"video"`/`"reel"` →
   video, `"image"`/`"photo"` → image) — trusted outright when present.
2. A dedicated video-looking field (`video_url`, `videoUrl`, `video`,
   `hd_video_url`) with no explicit type → treated as video.
3. A dedicated image-looking field (`image_url`, `display_url`,
   `photo_url`, ...) with no explicit type → treated as image.
4. A generic `url`/`download_url`/`link`/`src` field with *no* type
   signal at all → inferred from the URL's extension (`.mp4` → video),
   and **defaults to `image`**, never `video`, if even that's
   inconclusive.

This is tested in both directions in `tests/rapidapi.test.mjs` — there's
a test asserting a bare, typeless, non-`.mp4` URL resolves as `image`
specifically so a future edit can't silently reintroduce "assume it's a
video."

### RapidAPI integration — what's unverified

**The endpoint path was initially guessed wrong** (`/media`, which
returned a live 404) **and has since been corrected to `/convert`**,
confirmed against this provider's own RapidAPI "Code Snippets" panel.
The request headers and the `url` query parameter name were already
correct. **The exact JSON shape of a successful response is still not
confirmed** — getting past the 404 only proves the path is right, not
what a 200 response body looks like. `pickContainer()` and
`normalizeItem()` in
`lib/rapidapi.js` were written to tolerate the handful of shapes this
class of "Instagram downloader" API commonly uses (`data`/`media`/
`medias`/`items`/`result`/`results` as the container key; `type` or
`is_video`-style fields; `video_url`/`image_url`/`url`/`download_url`-
style fields) — but that's an informed guess, not a confirmed contract.

**The first time you run this against a real post, check:**
1. Does a lookup succeed at all, or does it throw `NOT_FOUND`? If
   `NOT_FOUND`, check the server log for a line like `RapidAPI returned a
   media URL on a host not in the allowlist (<hostname>)` — that means
   the provider responded, but with media on a CDN host this app doesn't
   recognize (see "Security notes" below for why that's enforced, and
   add the host to `lib/mediaHost.js` if it's legitimately Instagram's).
   No such log line at all, with a `NOT_FOUND`, means `pickContainer()`/
   `normalizeItem()` didn't find anything resembling a media item in the
   raw response — log the raw body temporarily to see its real shape and
   adjust the field names those two functions look for.
2. Does an image come back as an image and a video as a video? If a
   video shows up with no `controls`/plays silently as an image (or vice
   versa), the provider's type signal isn't one of the fields
   `normalizeItem()` checks — add it.
3. Does a carousel post return all of its items, or just one? If just
   one, the provider's carousel shape isn't one of `pickContainer()`'s
   recognized container keys — add it.

None of this should require touching anything outside `lib/rapidapi.js`
— that file is deliberately the only place this provider's response
shape is known about.

### Timeout coverage

`lib/safeFetch.js` previously cleared its `AbortController` timer the
moment `fetch()` resolved with response headers — protecting the
connection/DNS/TLS/headers phase only. A connection that opened fine but
then produced a response body that hung (stopped sending bytes, never
closed) was **not** protected at all; the function could hang until
Vercel's own execution-duration limit killed it, which defeats the point
of having a short, intentional timeout.

Fixed by wrapping the response body in a guarded `ReadableStream`
(`guardResponseBody` in `lib/safeFetch.js`) that arms a fresh idle timer
every time a chunk of data arrives, and cancels the underlying stream if
no data arrives within `timeoutMs`.

**This is deliberately an idle (stall) timeout, not a flat total-duration
cap**, and that distinction is load-bearing for this app: the download
route legitimately streams multi-hundred-MB videos that can take much
longer than a single `timeoutMs` window (15s) to finish on a normal
connection — see "Large video downloads" below, where Vercel's own
function-duration limit is measured in minutes, not seconds. A flat cap
of "the whole response must finish within 15s" would break exactly the
large-file streaming this app is built around. An idle timeout instead
catches "nothing is happening" (a hung socket, a CDN edge that stopped
responding) without penalizing a slow-but-still-progressing transfer.
Verified directly: `tests/safeFetch.test.mjs` includes a case where 5
chunks arrive 16ms apart against a 25ms `timeoutMs` — total time (~80ms)
exceeds the timeout window, and it still completes successfully, because
each chunk resets the idle clock.

One implementation detail worth knowing if you touch this code: Node's
`ReadableStreamDefaultReader.cancel()` resolves a pending `read()` as
`{ done: true }` — it does **not** reject it. This was confirmed with a
small standalone probe before relying on it (not assumed from memory),
because it means a cancelled stream looks identical to a naturally-ended
one unless you track why it ended — `guardResponseBody` does this with a
`timedOut` flag, and the guarded stream reports a `TIMEOUT`-coded error
in that case instead of silently closing.

### Client IP trust (fixed this pass)

`lib/rateLimit.js`'s `getClientIp()` previously trusted the first entry
of `x-forwarded-for` without checking whether that header can actually be
trusted on the platform this runs on. Checked against Vercel's own docs
(vercel.com/docs/headers/request-headers, retrieved 2026-12-11) during
this pass:

- **`x-vercel-forwarded-for`** — Vercel's own header, set by its edge
  network. Vercel's docs call this out as the more robust of the two,
  because it is not touched even if a reverse proxy sits in front of the
  Vercel deployment (`x-forwarded-for` could be overwritten by such a
  proxy before reaching the function). **Now the primary source.**
- **`x-forwarded-for`** — per Vercel's own docs: "we currently overwrite
  the X-Forwarded-For header and do not forward external IPs... to
  prevent IP spoofing." On a normal Vercel deployment this is *not*
  client-controlled, so it remains a reasonable fallback.
- **`x-real-ip`** — documented by Vercel as identical to
  `x-forwarded-for`; last fallback.
- **`'local-dev'`** — a fixed, documented placeholder used only when none
  of the above headers are present at all, which is normal and expected
  during `next dev` (there's no Vercel edge in front of a local dev
  server, and no spoofing concern against a single local developer).

**This trust chain is specific to Vercel's own edge network.** If this
app is ever deployed somewhere else — a different host, or Vercel with an
Enterprise "Trusted Proxy" configuration that permits a custom
`X-Forwarded-For` — revisit this function; the guarantee above does not
automatically carry over.

Tested: the preferred header wins when both are present and disagree
(including a simulated spoofing attempt using a conflicting
`x-forwarded-for`), each fallback is used in order when earlier sources
are absent or empty, comma-separated values are split and trimmed, and
the local-dev placeholder is returned when no header is present.

### Streaming verification (this pass)

Beyond the mocked unit tests, a standalone local probe (an actual HTTPS
server on localhost with a self-signed cert, not a fetch mock — see
"Not part of the committed test suite" note below) exercised
`safeFetch`'s guarded stream end-to-end:

```
received 340 chunks, 5242880 bytes total
expected 20 chunks, 5242880 bytes
PASS: chunks arrived progressively over time (not buffered all at once),
      despite timeoutMs (200ms) being shorter than total transfer time
      (~300ms) -- confirms idle-timeout, not total-duration-timeout,
      behavior
PASS: full content received intact
```

(340 vs. 20 chunks: normal TCP/OS-level fragmentation of the 20
application-level writes — expected, not a bug.) This directly confirms
two things the review asked for: the body is still streamed rather than
buffered in memory, and a transfer whose total duration exceeds a single
`timeoutMs` window still completes, because the timeout is idle-based.

This probe script is not part of `tests/` (it needs a real TLS server and
isn't a fast, deterministic unit test) — it was a one-off verification
run during this review. If you want it repeatable, it's straightforward
to adapt into a `scripts/` helper; not done here to avoid adding files
outside the existing architecture without being asked.

### If this provider becomes unavailable or you want to switch providers

Everything provider-specific lives in `lib/rapidapi.js`, behind one
exported function, `resolveViaRapidApi(url)`, returning the same
`{ type, items: [{type, url, thumbnail}] }` shape the rest of the app
expects. Swapping to a different RapidAPI listing (or a different
provider entirely) means rewriting the body of that one function —
`app/api/resolve/route.js`, the frontend, and the download route don't
need to change, as long as the new provider's media URLs are still on
`cdninstagram.com`/`fbcdn.net` (if they're not, update
`lib/mediaHost.js`'s allowlist too — see "Security notes" below).

## Project structure

```
app/
  page.js               homepage UI (client component)
  layout.js
  globals.css
  api/
    resolve/route.js     POST { url } -> resolved media info (via RapidAPI)
    download/route.js    GET  ?url=&filename= -> streams the file for download
lib/
  rapidapi.js             RapidAPI client + response normalization (media
                          type inference, carousel handling, allowlist
                          re-validation of returned URLs)
  mediaHost.js            CDN host allowlist shared by lib/rapidapi.js and
                          the download route
  safeFetch.js            manual-redirect-validated fetch with full-lifecycle
                          (connect + header + body) idle timeout
  rateLimit.js            in-memory per-IP rate limiter, trusted-IP extraction
tests/
  rapidapi.test.mjs        resolver logic: request shape, media-type
                           inference (image/video/carousel), allowlist
                           re-validation, upstream error mapping
  mediaHost.test.mjs        CDN allowlist accept/reject cases
  safeFetch.test.mjs       redirect validation, SSRF rejection, timeouts
                           (connect-phase AND body-streaming-phase)
  rateLimit.test.mjs       window/limit/reset behavior, trusted-header
                           selection, spoofing resistance
```

## Security notes

- The resolve route never fetches the user-submitted URL as a raw
  pass-through — it validates the host is `instagram.com`/
  `www.instagram.com`, then sends it as a query parameter to the
  configured RapidAPI host only; the user's input is never used to
  construct a destination host for any server-side fetch.
- `RAPIDAPI_KEY`/`RAPIDAPI_HOST` are read from `process.env` on the
  server only (`lib/rapidapi.js`), never sent to the browser, and never
  logged — even the 401/403-rejected-request log line omits the key
  itself.
- **Redirects are validated before being followed, not after.**
  `lib/safeFetch.js` is used by both the RapidAPI request and the
  download route (CDN media): it fetches with `redirect: 'manual'`,
  checks the `Location` header's hostname and protocol against an
  allowlist before making the next request, and rejects missing or
  malformed `Location` headers. The RapidAPI call specifically allows
  zero redirects (it's pinned to exactly the configured host) and the
  CDN download allows up to 5. Confirmed by `tests/safeFetch.test.mjs`.
- The download route only proxies URLs whose host ends in
  `cdninstagram.com` or `fbcdn.net` (Instagram's media CDNs), over HTTPS
  only. Lookalike-host bypass attempts are tested and rejected.
- **The resolver re-validates every URL the third-party provider returns**
  against that same CDN allowlist before handing it back to the client —
  a response item on an unrecognized host is dropped (logged by hostname
  only, never the URL or any token it may carry) rather than producing a
  "successful" result the download route would then refuse. If this
  drops everything, the resolver throws `NOT_FOUND` rather than an empty
  or broken success. Tested directly in `tests/rapidapi.test.mjs`.
- **Both the RapidAPI request and the CDN media fetch are timeout-guarded
  across their entire lifecycle — connection, headers, and body
  streaming** (10s and 15s respectively) so a hung upstream can't hang a
  serverless function indefinitely at any stage, not just before headers
  arrive — see "Timeout coverage" above.
- Basic per-IP rate limiting on both API routes, keyed off the
  platform-trusted client IP header rather than a blindly-trusted
  client-suppliable one (see "Abuse protection" and "Client IP trust"
  above).
- No passwords, no login, no database, no stored user data of any kind.

## Abuse protection

`lib/rateLimit.js` is an in-memory, per-IP sliding-window limiter:
20 requests/minute on `/api/resolve`, 30/minute on `/api/download`,
returning HTTP 429 with a `Retry-After` header when exceeded. The "per-IP"
key now comes from a platform-trusted header rather than a blindly-trusted
client-suppliable one — see "Client IP trust" above for exactly which
header and why.

**Honest limitation:** this holds state in a single function instance's
memory. Vercel can run multiple instances of a function concurrently, and
a cold start clears this state, so it is *not* a hard, globally-accurate
limit — it won't stop a determined, distributed abuser. What it does do,
with no added infrastructure: meaningfully raise the cost of casual
scripted abuse against a warm instance, which is the realistic threat for
a small public tool like this. It was smoke-tested live (see "Honest
status" above) and confirmed to actually return 429s once the limit is
hit, not just unit-tested in isolation.

If you need a real, globally-enforced limit, swap `checkRateLimit`'s
implementation for a call to Vercel KV or Upstash Redis — same function
signature, different backing store. That's an infrastructure decision
intentionally left to you, consistent with "no database, no unnecessary
infrastructure" unless you decide you need it.

## Local development

```bash
npm install
npm run dev
```

Visit http://localhost:3000.

## Running tests

```bash
npm test
```

Runs `node --test` against everything in `tests/`. All tests assert real
expected values and error codes (see "Automated test output" above) —
none of them merely print success.

## Environment variables

Required:

```
RAPIDAPI_KEY=your_key_here
RAPIDAPI_HOST=instagram-reels-stories-downloader-api.p.rapidapi.com
```

Copy `.env.example` to `.env.local` and fill in your real key;
`.env.local` is gitignored. Without `RAPIDAPI_KEY` set, `/api/resolve`
returns a `CONFIG_ERROR` (HTTP 500) rather than attempting a request —
there is no fallback scraper anymore.

## Production build

```bash
npm run build
npm start
```

## Deploying to Vercel

1. Push this project to a GitHub repo.
2. In Vercel, "Add New Project" → import the repo. Framework preset
   (Next.js) is auto-detected.
3. Set `RAPIDAPI_KEY` and `RAPIDAPI_HOST` under Project Settings →
   Environment Variables (required — the app will 500 on every lookup
   without them).
4. Deploy.

### Large video downloads

The `/api/download` route streams the video through the function without
buffering it in memory, so memory isn't the constraint — Vercel's 4.5MB
response size limit doesn't apply to streamed responses. The real
constraint is Vercel's function execution duration limit: as of Vercel's
docs at the time of the first review (vercel.com/docs/functions/limitations,
checked 2026-12-10), Hobby's default and maximum with Fluid compute is
300 seconds, Pro/Enterprise up to 800s. **Verify current limits yourself
at deploy time** — Vercel's defaults have changed before and could again,
and this hasn't been re-checked since.

If you ever see a timeout on an unusually large file, the fallback is to
hand the client Instagram's direct CDN URL instead of proxying it through
this route (trading reliable same-origin filenames for no server-side
time limit at all) — a small, localized change to `app/page.js` and
`app/api/download/route.js`, not a rewrite.

### Rate limiter caveat on Vercel specifically

Because the rate limiter's state lives in function memory (see "Abuse
protection"), it resets on cold starts and isn't shared across
concurrently-running instances on Vercel's platform. Treat it as a
deterrent against casual abuse, not a hard cap, unless you move it to an
external store.
