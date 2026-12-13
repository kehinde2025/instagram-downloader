// Practical, infra-free rate limiting for a small Vercel deployment.
//
// HONEST LIMITATION: this is an in-memory sliding-window counter, keyed by
// client IP, held in each serverless function instance's own memory.
// Vercel can and will run multiple instances of a function concurrently,
// and any cold start wipes this state. That means this does NOT provide a
// hard, globally-accurate limit — a determined abuser spread across many
// instances could exceed it. What it DOES do, with zero added
// infrastructure: meaningfully raise the cost of casual scripted abuse
// hitting a warm instance repeatedly (the common case for a small public
// tool), and give you a clear 429 response to build on.
//
// If you need a real global guarantee, swap this module's two functions
// for calls to Vercel KV / Upstash Redis (same signature) — that's an
// infrastructure decision this project intentionally doesn't make for you,
// per "no database, no unnecessary infrastructure."

const buckets = new Map(); // ip -> array of request timestamps (ms)
const MAX_TRACKED_IPS = 5000;

// CLIENT IP TRUST, on Vercel specifically (checked against Vercel's own
// docs at vercel.com/docs/headers/request-headers during this review):
//
// - `x-vercel-forwarded-for` is Vercel's own header, set by its edge
//   network to the true client IP. Vercel's docs call this out as the
//   more robust choice because it is NOT touched even if you put your own
//   reverse proxy in front of your Vercel deployment — `x-forwarded-for`
//   could be overwritten by such a proxy before reaching the function.
//   This project doesn't run such a proxy, but there's no reason to rely
//   on the weaker guarantee when the stronger one is free.
// - `x-forwarded-for` is also set/overwritten by Vercel's edge network
//   with the true client IP by default ("we currently overwrite the
//   X-Forwarded-For header and do not forward external IPs... to prevent
//   IP spoofing" — Vercel's own docs). It is NOT client-controlled on a
//   normal Vercel deployment, so it's a reasonable fallback, not a
//   reintroduction of the spoofing gap this fix is for.
// - `x-real-ip` is documented by Vercel as identical to `x-forwarded-for`,
//   so it's the last fallback before giving up.
//
// IMPORTANT CAVEAT: this trust chain holds specifically on Vercel's own
// edge network. If this app is ever deployed somewhere else (a different
// host, or Vercel behind someone else's CDN/proxy with Vercel's Enterprise
// "Trusted Proxy" feature enabled for a custom X-Forwarded-For), these
// headers may no longer be guaranteed non-spoofable, and this function
// would need to be revisited for that environment.
function trustedClientIpFromHeaders(headers) {
  const vercelForwarded = headers.get('x-vercel-forwarded-for');
  if (vercelForwarded) {
    const first = vercelForwarded.split(',')[0]?.trim();
    if (first) return first;
  }

  const forwarded = headers.get('x-forwarded-for');
  if (forwarded) {
    const first = forwarded.split(',')[0]?.trim();
    if (first) return first;
  }

  const real = headers.get('x-real-ip');
  if (real && real.trim()) return real.trim();

  return null;
}

export function getClientIp(request) {
  const trusted = trustedClientIpFromHeaders(request.headers);
  if (trusted) return trusted;

  // Local development (`next dev`) has no Vercel edge in front of it, so
  // none of the headers above are present — there's nothing to spoof
  // against a single local developer, so a fixed, documented placeholder
  // is used rather than falling back to trusting any other
  // client-supplied header.
  return 'local-dev';
}

/**
 * @param {string} ip
 * @param {{ windowMs?: number, max?: number }} [opts]
 * @returns {{ allowed: boolean, retryAfterMs?: number }}
 */
export function checkRateLimit(ip, opts = {}) {
  const { windowMs = 60_000, max = 20 } = opts;
  const now = Date.now();

  const existing = buckets.get(ip) || [];
  const recent = existing.filter((t) => now - t < windowMs);

  if (recent.length >= max) {
    const oldest = recent[0];
    const retryAfterMs = Math.max(windowMs - (now - oldest), 0);
    buckets.set(ip, recent);
    return { allowed: false, retryAfterMs };
  }

  recent.push(now);
  buckets.set(ip, recent);

  // Cheap, occasional cleanup so a long-running warm instance doesn't
  // accumulate an unbounded number of distinct-IP entries.
  if (buckets.size > MAX_TRACKED_IPS) {
    for (const [key, timestamps] of buckets) {
      if (timestamps.every((t) => now - t >= windowMs)) {
        buckets.delete(key);
      }
    }
  }

  return { allowed: true };
}
