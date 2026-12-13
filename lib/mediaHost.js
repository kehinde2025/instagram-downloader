// CDN host allowlist for actual media files (images/videos), as opposed to
// instagram.com itself. Used by:
//  - lib/rapidapi.js, to re-validate every URL the third-party API hands
//    back before it's ever shown to the client (never trust a dependency's
//    response blindly, even a paid one).
//  - app/api/download/route.js, as the `isAllowedHost` passed into
//    safeFetch for the actual file download -- this is the real SSRF
//    control: our server will only ever fetch a media URL whose host is on
//    this list, regardless of what URL a client asks for.
//
// Instagram serves media from Meta's own CDN hosts. Third-party downloader
// APIs (including the RapidAPI provider this project uses) typically
// resolve and hand back Instagram's own signed CDN URL rather than
// proxying it through their own domain -- so this allowlist is expected to
// keep working unchanged after the RapidAPI migration. If it turns out the
// provider returns media from a different host, app/api/resolve's server
// logs will show which hostname got filtered out (see lib/rapidapi.js) --
// add it here, deliberately, rather than widening this to "any HTTPS host".
const ALLOWED_MEDIA_HOST_RE = /(^|\.)(cdninstagram\.com|fbcdn\.net)$/i;

export function isAllowedMediaHostname(hostname) {
  return ALLOWED_MEDIA_HOST_RE.test(hostname);
}

export function isAllowedMediaHost(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:') return false;
    return isAllowedMediaHostname(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}
