// Instagram media resolver backed by a third-party RapidAPI provider
// ("Instagram Reels & Stories Downloader API"), replacing the earlier
// embed-page-scraping resolver. This file is server-only: it reads
// RAPIDAPI_KEY/RAPIDAPI_HOST from process.env and never sends them to the
// browser, and the only thing it ever returns to the caller is the
// normalized {type, items, thumbnail} shape the frontend already expects
// -- no raw provider response, headers, or credentials ever leak out.
//
// HONEST LIMITATION, stated plainly: this sandbox has no RapidAPI key (the
// user adds their own real key to .env.local) and could not reach either
// the live endpoint or the provider's own RapidAPI documentation page to
// confirm its exact JSON response shape. The normalizer below is written
// defensively, against the handful of field-name conventions this class
// of "Instagram downloader" RapidAPI listing commonly uses -- it is NOT
// confirmed against one real response. See README "RapidAPI integration"
// for exactly what to check the first time this runs against a real post,
// and what to adjust in `normalizeItem` / `pickContainer` below if the
// real shape differs.

import { safeFetch, SafeFetchError } from './safeFetch.js';
import { isAllowedMediaHost } from './mediaHost.js';

const RAPIDAPI_TIMEOUT_MS = 10_000;

function requireConfig() {
  // .trim() defensively: a trailing space or newline pasted into an env
  // var UI (Vercel's dashboard, a copy-pasted .env file, etc.) would
  // otherwise silently corrupt the host-match check below and the
  // request header, producing a confusing "can't reach the provider"
  // error that has nothing to do with the key/host actually being wrong.
  const key = process.env.RAPIDAPI_KEY?.trim();
  const host = process.env.RAPIDAPI_HOST?.trim();
  if (!key || !host) {
    const err = new Error('The server is not configured for media lookups right now.');
    err.code = 'CONFIG_ERROR';
    throw err;
  }
  return { key, host };
}

function isHttpsUrl(u) {
  try {
    return new URL(u).protocol === 'https:';
  } catch {
    return false;
  }
}

function firstNonEmptyString(...vals) {
  for (const v of vals) {
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return null;
}

// Finds the array of media entries inside the provider's JSON body,
// trying the handful of top-level shapes this kind of API commonly uses.
// Never assumes one specific key -- see the HONEST LIMITATION note above.
function pickContainer(body) {
  if (Array.isArray(body)) return body;
  if (!body || typeof body !== 'object') return [];

  for (const key of ['data', 'media', 'medias', 'items', 'result', 'results']) {
    const v = body[key];
    if (Array.isArray(v)) return v;
    if (v && typeof v === 'object') return [v];
  }

  // No known container key -- if the body itself looks like a single
  // media entry (has some url-ish field directly on it), treat it as one.
  return [body];
}

// Normalizes one raw entry from the provider into { type, url, thumbnail }
// or returns null if nothing usable was found. Deliberately does NOT
// default to "video" when the type is ambiguous (the exact mistake this
// migration was asked not to make) -- it only ever calls something a
// video when a video-specific field or an explicit type says so.
function normalizeItem(raw) {
  if (!raw || typeof raw !== 'object') return null;

  const videoUrl = firstNonEmptyString(
    raw.video_url,
    raw.videoUrl,
    raw.video,
    raw.download_url_video,
    raw.hd_video_url
  );
  const imageUrl = firstNonEmptyString(
    raw.image_url,
    raw.imageUrl,
    raw.display_url,
    raw.photo_url,
    raw.image
  );
  const genericUrl = firstNonEmptyString(
    raw.url,
    raw.download_url,
    raw.downloadUrl,
    raw.media_url,
    raw.mediaUrl,
    raw.link,
    raw.src
  );

  const thumbnail = firstNonEmptyString(
    raw.thumbnail,
    raw.thumbnail_url,
    raw.thumbnailUrl,
    raw.thumb,
    raw.cover,
    raw.preview,
    raw.display_url
  );

  const declaredType = firstNonEmptyString(raw.type, raw.media_type, raw.mediaType)?.toLowerCase();

  let type = null;
  let url = null;

  if (declaredType === 'video' || declaredType === 'reel') {
    url = videoUrl || genericUrl;
    type = 'video';
  } else if (declaredType === 'image' || declaredType === 'photo') {
    url = imageUrl || genericUrl;
    type = 'image';
  } else if (videoUrl) {
    url = videoUrl;
    type = 'video';
  } else if (imageUrl) {
    url = imageUrl;
    type = 'image';
  } else if (genericUrl) {
    // No explicit type and no dedicated video/image field -- the only
    // remaining signal is the URL itself. Infer from its extension;
    // default to "image" (not "video") when even that's inconclusive,
    // since a wrongly-labeled image is far less confusing to a user than
    // a "video" that's actually a still photo.
    url = genericUrl;
    type = /\.mp4(\?|$)/i.test(genericUrl) ? 'video' : 'image';
  }

  if (!url || !isHttpsUrl(url)) return null;

  return {
    type,
    url,
    thumbnail: thumbnail && isHttpsUrl(thumbnail) ? thumbnail : null,
  };
}

export async function resolveViaRapidApi(rawInstagramUrl) {
  let parsedInput;
  try {
    parsedInput = new URL(String(rawInstagramUrl).trim());
  } catch {
    const err = new Error('That doesn’t look like a valid URL.');
    err.code = 'INVALID_URL';
    throw err;
  }

  const inputHost = parsedInput.hostname.toLowerCase();
  if (inputHost !== 'instagram.com' && inputHost !== 'www.instagram.com') {
    const err = new Error(
      'That doesn’t look like a public Instagram post, reel or video link.'
    );
    err.code = 'INVALID_URL';
    throw err;
  }

  const { key, host: apiHost } = requireConfig();
  // Confirmed against this provider's own RapidAPI "Code Snippets" panel
  // (2026-12-13): the endpoint is GET /convert?url=<instagram url>, not
  // /media -- an earlier guess that produced a live 404. The query param
  // name (`url`) and header names were correct.
  const endpoint = `https://${apiHost}/convert?url=${encodeURIComponent(parsedInput.toString())}`;

  let res;
  try {
    // safeFetch gives us the same protections already reviewed for the
    // embed-page fetch: HTTPS-only, host-allowlisted (here, pinned to
    // exactly the configured RapidAPI host), a connect/header timeout,
    // and a body-idle timeout that doesn't falsely fire on downstream
    // backpressure.
    res = await safeFetch(endpoint, {
      isAllowedHost: (hostname) => hostname === apiHost.toLowerCase(),
      headers: {
        'X-RapidAPI-Key': key,
        'X-RapidAPI-Host': apiHost,
        Accept: 'application/json',
      },
      timeoutMs: RAPIDAPI_TIMEOUT_MS,
      maxRedirects: 0,
    });
  } catch (e) {
    const timedOut = e instanceof SafeFetchError && e.code === 'TIMEOUT';
    const err = new Error(
      timedOut
        ? 'The media lookup took too long. Please try again.'
        : 'Could not reach the media provider right now.'
    );
    err.code = timedOut ? 'TIMEOUT' : 'FETCH_FAILED';
    throw err;
  }

  if (res.status === 401 || res.status === 403) {
    // Deliberately generic to the client/browser; the specific reason
    // (bad/missing key, wrong host) goes to the server log only, and even
    // there the key itself is never logged.
    console.error(
      'RapidAPI request rejected with status',
      res.status,
      '-- check RAPIDAPI_KEY and RAPIDAPI_HOST.'
    );
    const err = new Error('The media provider rejected this request. Please try again later.');
    err.code = 'FETCH_FAILED';
    throw err;
  }

  if (res.status === 429) {
    const err = new Error(
      'The media provider is rate-limiting requests right now. Please try again shortly.'
    );
    err.code = 'UPSTREAM_RATE_LIMITED';
    throw err;
  }

  if (!res.ok) {
    console.error('RapidAPI request failed with status', res.status);
    const err = new Error('The media provider returned an error. Please try again.');
    err.code = 'FETCH_FAILED';
    throw err;
  }

  let rawText;
  try {
    rawText = await res.text();
  } catch {
    const err = new Error('The media provider’s response was interrupted. Please try again.');
    err.code = 'FETCH_FAILED';
    throw err;
  }

  let body;
  try {
    body = JSON.parse(rawText);
  } catch {
    console.error('RapidAPI response was not valid JSON.');
    const err = new Error('The media provider returned an unexpected response.');
    err.code = 'FETCH_FAILED';
    throw err;
  }

  const container = pickContainer(body);
  const normalized = container.map(normalizeItem).filter(Boolean);

  // Re-validate every URL against our own CDN allowlist before it's ever
  // shown to the client or passed to /api/download -- the same
  // never-report-fake-success principle the embed-scraper resolver used.
  // A URL dropped here is logged by HOSTNAME ONLY (never the full URL,
  // which may carry a signed/expiring token) so this is debuggable
  // without leaking credentials into logs.
  const items = [];
  for (const item of normalized) {
    if (isAllowedMediaHost(item.url)) {
      items.push({
        ...item,
        thumbnail: item.thumbnail && isAllowedMediaHost(item.thumbnail) ? item.thumbnail : null,
      });
    } else {
      let rejectedHost = 'unparseable';
      try {
        rejectedHost = new URL(item.url).hostname;
      } catch {
        // leave as 'unparseable'
      }
      console.warn(
        `RapidAPI returned a media URL on a host not in the allowlist (${rejectedHost}); dropping it. If this provider legitimately serves from this host, add it to lib/mediaHost.js.`
      );
    }
  }

  if (items.length === 0) {
    const err = new Error(
      'This post’s media couldn’t be found. It may be private, deleted, or not supported by this provider.'
    );
    err.code = 'NOT_FOUND';
    throw err;
  }

  return {
    type: items.length > 1 ? 'carousel' : items[0].type,
    items,
    thumbnail: items[0].thumbnail || null,
  };
}