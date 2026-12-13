// A fetch wrapper that never silently follows a redirect to an
// unapproved host. Node's `fetch` with `redirect: 'manual'` returns the
// actual 3xx response (status + headers) rather than an opaque result —
// confirmed against a local test server, since this differs from browser
// behavior and the whole point of this module is to not get that wrong
// again.
//
// Every hop — including the first request — is checked against
// `isAllowedHost` and required to be HTTPS before it's made.
//
// TIMEOUT COVERAGE: the timeout protects the connection/headers phase
// (via AbortController, same as before) AND the body-streaming phase
// (via the idle-timeout wrapper below) — fixed in this revision after
// review found the original code cleared the timer the moment headers
// arrived, leaving a slow/hung body completely unprotected.

const DEFAULT_TIMEOUT_MS = 8000;
const DEFAULT_MAX_REDIRECTS = 5;

export class SafeFetchError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'SafeFetchError';
    this.code = code;
  }
}

// Confirmed empirically (see tests/safeFetch.test.mjs and the probe script
// used during review): calling reader.cancel() while a read() is pending
// makes that read() RESOLVE as { done: true }, not reject. That's why the
// timeout below rejects the wrapped read directly from its own timer
// callback, rather than relying on how the cancelled read() eventually
// settles.
//
// DESIGN CHOICE, stated plainly: this is an IDLE (stall) timeout, not a
// fixed total-duration cap. A flat total-duration cap (the whole response
// must finish within timeoutMs) would break large video downloads on
// anything slower than a very fast connection — this project intentionally
// streams multi-hundred-MB videos over however long that legitimately
// takes, up to Vercel's function duration limit (see README).
//
// SCOPE OF THE TIMER — this is the part a prior revision got wrong, fixed
// here: the timer must measure time spent waiting for the UPSTREAM
// reader.read() call to resolve, and nothing else. It must NOT measure
// time spent waiting for the downstream consumer (e.g. a slow client's
// TCP socket, via the Response body plumbing) to ask for the next chunk —
// that's ordinary backpressure, not an upstream stall, and the two must
// not be conflated. Concretely: the timer is created fresh inside
// readUpstreamWithIdleTimeout(), only for the duration of one upstream
// reader.read() call, and is cleared the instant that call resolves —
// never left running across the gap between one pull() and the next.
// Whether and when pull() itself gets invoked again is governed entirely
// by the stream's own backpressure/queue mechanics (how fast the consumer
// drains it), which this function has no visibility into and must not try
// to time.
function guardResponseBody(res, { timeoutMs, hostname }) {
  if (!res.body) {
    // No body to guard — nothing further to protect.
    return res;
  }

  const reader = res.body.getReader();

  // Reads from the upstream reader with a timeout armed ONLY while this
  // specific read() call is in flight. Resolves/rejects exactly once;
  // a timeout that fires after the real read() already settled (or vice
  // versa) is a no-op on the side that lost the race, via `settled`.
  function readUpstreamWithIdleTimeout() {
    return new Promise((resolve, reject) => {
      let settled = false;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        // Stops the actual upstream read/connection. Per the empirical
        // note above, this resolves the real pending read() as
        // { done: true } rather than rejecting it — harmless here since
        // we've already rejected this wrapped promise ourselves and that
        // late resolution has nowhere left to go.
        reader.cancel(new SafeFetchError('idle timeout', 'TIMEOUT')).catch(() => {});
        reject(
          new SafeFetchError(
            `Response body from ${hostname} stalled (no data for ${timeoutMs}ms)`,
            'TIMEOUT'
          )
        );
      }, timeoutMs);

      reader.read().then(
        (result) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(result);
        },
        (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      );
    });
  }

  const guardedStream = new ReadableStream({
    async pull(controller) {
      let result;
      try {
        result = await readUpstreamWithIdleTimeout();
      } catch (err) {
        controller.error(err);
        return;
      }

      if (result.done) {
        controller.close();
        return;
      }

      controller.enqueue(result.value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });

  async function readGuardedToCompletion() {
    const chunks = [];
    const r = guardedStream.getReader();
    while (true) {
      const { done, value } = await r.read();
      if (done) break;
      chunks.push(value);
    }
    return Buffer.concat(chunks.map((c) => Buffer.from(c)));
  }

  // A small, explicit wrapper exposing exactly the surface this project's
  // callers use (`ok`, `status`, `url`, `headers`, `body`, `text()`) rather
  // than a Proxy over the native Response — easier to audit, and the two
  // call sites in this codebase (lib/instagram.js, app/api/download/route.js)
  // only ever touch these fields.
  return {
    ok: res.ok,
    status: res.status,
    url: res.url,
    headers: res.headers,
    body: guardedStream,
    async text() {
      const buf = await readGuardedToCompletion();
      return buf.toString('utf-8');
    },
  };
}

/**
 * @param {string} initialUrl
 * @param {object} opts
 * @param {(hostname: string) => boolean} opts.isAllowedHost - required. Called with the
 *   lowercased hostname of every URL about to be requested (including redirect targets).
 * @param {Record<string,string>} [opts.headers]
 * @param {number} [opts.timeoutMs] - applies to connection/headers AND, separately armed,
 *   to body streaming (see guardResponseBody above).
 * @param {number} [opts.maxRedirects]
 */
export async function safeFetch(initialUrl, opts) {
  const {
    isAllowedHost,
    headers,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxRedirects = DEFAULT_MAX_REDIRECTS,
  } = opts || {};

  if (typeof isAllowedHost !== 'function') {
    throw new Error('safeFetch requires an isAllowedHost function');
  }

  let currentUrl = initialUrl;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    let parsed;
    try {
      parsed = new URL(currentUrl);
    } catch {
      throw new SafeFetchError(`Malformed URL: ${currentUrl}`, 'MALFORMED_URL');
    }

    if (parsed.protocol !== 'https:') {
      throw new SafeFetchError(
        `Refusing non-HTTPS request to ${parsed.hostname}`,
        'DISALLOWED_PROTOCOL'
      );
    }

    if (!isAllowedHost(parsed.hostname.toLowerCase())) {
      throw new SafeFetchError(
        `Refusing request to disallowed host: ${parsed.hostname}`,
        'DISALLOWED_HOST'
      );
    }

    const controller = new AbortController();
    const connectTimer = setTimeout(() => controller.abort(), timeoutMs);

    let res;
    try {
      res = await fetch(currentUrl, {
        headers,
        redirect: 'manual',
        signal: controller.signal,
      });
    } catch (e) {
      if (e.name === 'AbortError') {
        throw new SafeFetchError(`Request to ${parsed.hostname} timed out`, 'TIMEOUT');
      }
      throw new SafeFetchError(
        `Request to ${parsed.hostname} failed: ${e.message}`,
        'NETWORK_ERROR'
      );
    } finally {
      // This timer only ever covered reaching a response (connection +
      // headers). It's safe to clear now — body protection is a separate
      // timer armed below, inside guardResponseBody, which is what was
      // missing before this fix.
      clearTimeout(connectTimer);
    }

    const isRedirect = res.status >= 300 && res.status < 400;
    if (!isRedirect) {
      return guardResponseBody(res, { timeoutMs, hostname: parsed.hostname });
    }

    // We're not returning this response to the caller, so drain/cancel its
    // body to release the connection rather than leaking it.
    if (res.body) {
      res.body.cancel().catch(() => {});
    }

    const location = res.headers.get('location');
    if (!location || !location.trim()) {
      throw new SafeFetchError(
        `Redirect from ${parsed.hostname} had no Location header`,
        'BAD_REDIRECT'
      );
    }

    let nextUrl;
    try {
      // Location may be relative; resolve it against the current URL.
      nextUrl = new URL(location, currentUrl).toString();
    } catch {
      throw new SafeFetchError(
        `Redirect from ${parsed.hostname} had a malformed Location header`,
        'BAD_REDIRECT'
      );
    }

    currentUrl = nextUrl;
    // loop continues; the top of the next iteration re-validates
    // protocol + host for this new URL before it is ever requested.
  }

  throw new SafeFetchError('Too many redirects', 'TOO_MANY_REDIRECTS');
}
