import { isAllowedMediaHostname } from '../../../lib/mediaHost';
import { safeFetch, SafeFetchError } from '../../../lib/safeFetch';
import { getClientIp, checkRateLimit } from '../../../lib/rateLimit';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36';

// Streams the actual media file through our server so the browser gets a
// same-origin download with a proper filename (cross-origin anchors with
// the `download` attribute are ignored by several browsers, which would
// otherwise just open the Instagram CDN link in a new tab instead of
// saving it). We stream the upstream response body straight through
// without buffering it in memory, so this doesn't blow up on large videos.
// Vercel's response body size limit (4.5MB) does not apply to streamed
// responses like this one — only Function execution duration does
// (300s by default on Hobby and Pro with Fluid compute as of the current
// Vercel docs; verify this hasn't changed before relying on it for very
// long videos).
export async function GET(request) {
  const ip = getClientIp(request);
  const rl = checkRateLimit(ip, { windowMs: 60_000, max: 30 });
  if (!rl.allowed) {
    return new Response('Too many requests. Please slow down.', {
      status: 429,
      headers: { 'Retry-After': String(Math.ceil(rl.retryAfterMs / 1000)) },
    });
  }

  const { searchParams } = new URL(request.url);
  const mediaUrl = searchParams.get('url');
  const filename = searchParams.get('filename') || 'instagram-media';

  if (!mediaUrl) {
    return new Response('Missing media URL.', { status: 400 });
  }

  let upstream;
  try {
    // safeFetch validates HTTPS + the CDN allowlist on every hop —
    // including redirects — before any request is made, and enforces a
    // request timeout so a hung upstream can't hang this function.
    upstream = await safeFetch(mediaUrl, {
      isAllowedHost: isAllowedMediaHostname,
      headers: { 'User-Agent': UA },
      timeoutMs: 15_000,
      maxRedirects: 5,
    });
  } catch (e) {
    if (e instanceof SafeFetchError) {
      const status = e.code === 'TIMEOUT' ? 504 : 400;
      return new Response(`Could not fetch the media: ${e.message}`, { status });
    }
    return new Response('Could not fetch the media from Instagram.', { status: 502 });
  }

  if (!upstream.ok || !upstream.body) {
    return new Response('Instagram did not return the media.', { status: 502 });
  }

  const contentType = upstream.headers.get('content-type') || 'application/octet-stream';
  const safeName = filename.replace(/[^a-zA-Z0-9_.-]/g, '_');

  return new Response(upstream.body, {
    status: 200,
    headers: {
      'Content-Type': contentType,
      'Content-Disposition': `attachment; filename="${safeName}"`,
      'Cache-Control': 'no-store',
    },
  });
}
