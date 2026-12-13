import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { safeFetch, SafeFetchError } from '../lib/safeFetch.js';

const ORIGINAL_FETCH = global.fetch;

afterEach(() => {
  global.fetch = ORIGINAL_FETCH;
});

function fakeResponse({ status = 200, location, body = 'ok' } = {}) {
  const headers = new Map();
  if (location) headers.set('location', location);
  return {
    status,
    ok: status >= 200 && status < 300,
    url: '', // not used by safeFetch
    headers: {
      get: (key) => headers.get(key.toLowerCase()) ?? null,
    },
    text: async () => body,
  };
}

test('rejects a non-HTTPS initial URL without making a request', async () => {
  let called = false;
  global.fetch = async () => {
    called = true;
    return fakeResponse();
  };

  await assert.rejects(
    () => safeFetch('http://scontent.cdninstagram.com/x.jpg', { isAllowedHost: () => true }),
    (err) => {
      assert.ok(err instanceof SafeFetchError);
      assert.equal(err.code, 'DISALLOWED_PROTOCOL');
      return true;
    }
  );
  assert.equal(called, false, 'fetch must not be called for a rejected protocol');
});

test('rejects an initial URL whose host is not allowed', async () => {
  let called = false;
  global.fetch = async () => {
    called = true;
    return fakeResponse();
  };

  await assert.rejects(
    () => safeFetch('https://evil.example/x.jpg', { isAllowedHost: (h) => h === 'cdninstagram.com' }),
    (err) => {
      assert.ok(err instanceof SafeFetchError);
      assert.equal(err.code, 'DISALLOWED_HOST');
      return true;
    }
  );
  assert.equal(called, false);
});

test('follows a redirect chain that stays within allowed hosts', async () => {
  const allowed = new Set(['a.cdninstagram.com', 'b.cdninstagram.com']);
  let calls = 0;
  global.fetch = async (url) => {
    calls += 1;
    if (url === 'https://a.cdninstagram.com/start.jpg') {
      return fakeResponse({ status: 302, location: 'https://b.cdninstagram.com/final.jpg' });
    }
    if (url === 'https://b.cdninstagram.com/final.jpg') {
      return fakeResponse({ status: 200, body: 'final-body' });
    }
    throw new Error(`unexpected url in test: ${url}`);
  };

  const res = await safeFetch('https://a.cdninstagram.com/start.jpg', {
    isAllowedHost: (h) => allowed.has(h),
  });
  assert.equal(await res.text(), 'final-body');
  assert.equal(calls, 2);
});

test('rejects a redirect that targets a disallowed host (core SSRF case)', async () => {
  global.fetch = async (url) => {
    if (url === 'https://cdn.cdninstagram.com/start.jpg') {
      return fakeResponse({ status: 302, location: 'https://attacker.example/steal' });
    }
    throw new Error(`should not have been requested: ${url}`);
  };

  await assert.rejects(
    () =>
      safeFetch('https://cdn.cdninstagram.com/start.jpg', {
        isAllowedHost: (h) => h.endsWith('cdninstagram.com'),
      }),
    (err) => {
      assert.ok(err instanceof SafeFetchError);
      assert.equal(err.code, 'DISALLOWED_HOST');
      return true;
    }
  );
});

test('rejects a redirect with a missing Location header', async () => {
  global.fetch = async () => fakeResponse({ status: 302 }); // no location

  await assert.rejects(
    () => safeFetch('https://cdninstagram.com/x.jpg', { isAllowedHost: () => true }),
    (err) => {
      assert.equal(err.code, 'BAD_REDIRECT');
      return true;
    }
  );
});

test('rejects a redirect with a malformed Location header', async () => {
  // 'http://' fails to parse both as absolute and as relative-to-base —
  // confirmed directly against the URL constructor before writing this
  // assertion, rather than assumed.
  global.fetch = async () => fakeResponse({ status: 302, location: 'http://' });

  await assert.rejects(
    () => safeFetch('https://cdninstagram.com/x.jpg', { isAllowedHost: () => true }),
    (err) => {
      assert.equal(err.code, 'BAD_REDIRECT');
      return true;
    }
  );
});

test('enforces a redirect limit instead of looping forever', async () => {
  let hops = 0;
  global.fetch = async () => {
    hops += 1;
    return fakeResponse({ status: 302, location: 'https://cdninstagram.com/next' });
  };

  await assert.rejects(
    () =>
      safeFetch('https://cdninstagram.com/start', {
        isAllowedHost: () => true,
        maxRedirects: 3,
      }),
    (err) => {
      assert.equal(err.code, 'TOO_MANY_REDIRECTS');
      return true;
    }
  );
  // initial request + 3 allowed redirect hops = 4 calls, the 4th response
  // is itself a redirect which pushes it over the limit.
  assert.equal(hops, 4);
});

test('aborts and reports TIMEOUT when the request hangs before headers arrive', async () => {
  global.fetch = (url, { signal } = {}) =>
    new Promise((resolve, reject) => {
      signal?.addEventListener('abort', () => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
      });
      // never resolves on its own
    });

  await assert.rejects(
    () =>
      safeFetch('https://cdninstagram.com/slow.mp4', {
        isAllowedHost: () => true,
        timeoutMs: 20,
      }),
    (err) => {
      assert.equal(err.code, 'TIMEOUT');
      return true;
    }
  );
});

// ---- body-streaming timeout coverage ---------------------------------
//
// These two tests are the ones requested by review: a response whose
// HEADERS arrive immediately (so the connect/header-phase timer is not
// what's being tested) but whose BODY either completes normally or hangs
// indefinitely. Before this fix, the timer was cleared the instant
// fetch() resolved with headers, so a hung body was completely
// unprotected; these tests fail against that old code and pass against
// the current guardResponseBody() implementation.

function streamResponseFakeResponse(streamBody) {
  return {
    status: 200,
    ok: true,
    url: '',
    headers: { get: () => null },
    body: streamBody,
  };
}

test('completes normally when the body streams multiple chunks within the timeout', async () => {
  const chunks = ['chunk-one-', 'chunk-two-', 'chunk-three'];
  const stream = new ReadableStream({
    async start(controller) {
      for (const chunk of chunks) {
        // small delay between chunks, well under the timeout, simulating
        // a real but not-hung transfer
        await new Promise((r) => setTimeout(r, 5));
        controller.enqueue(new TextEncoder().encode(chunk));
      }
      controller.close();
    },
  });

  global.fetch = async () => streamResponseFakeResponse(stream);

  const res = await safeFetch('https://cdninstagram.com/video.mp4', {
    isAllowedHost: () => true,
    timeoutMs: 200, // comfortably more than the ~15ms total chunk delay
  });

  const text = await res.text();
  assert.equal(text, chunks.join(''));
});

test('rejects with TIMEOUT when headers arrive immediately but the body then hangs indefinitely', async () => {
  let streamWasCancelled = false;
  const stream = new ReadableStream({
    start(controller) {
      // headers are "immediate" in this scenario -- fetch() itself
      // resolves right away with this response. The body then sends one
      // chunk and hangs forever: no close(), no error(), no further
      // enqueue. Only guardResponseBody's idle timer should end this.
      controller.enqueue(new TextEncoder().encode('first-chunk-then-silence'));
      // deliberately never call controller.close()
    },
    cancel() {
      streamWasCancelled = true;
    },
  });

  global.fetch = async () => streamResponseFakeResponse(stream);

  const res = await safeFetch('https://cdninstagram.com/hangs-forever.mp4', {
    isAllowedHost: () => true,
    timeoutMs: 30,
  });

  // fetch() itself resolved immediately (headers "arrived"); the timeout
  // must still fire during body consumption.
  await assert.rejects(
    () => res.text(),
    (err) => {
      assert.equal(err.code, 'TIMEOUT');
      return true;
    }
  );
  assert.equal(streamWasCancelled, true, 'the underlying stream should be cancelled, not left dangling');
});

test('body idle timer resets on each chunk, so a slow-but-steady stream is not killed early', async () => {
  // Five chunks, each arriving just under the idle timeout apart. Total
  // time (~80ms) comfortably exceeds a single timeoutMs window (25ms),
  // which would fail if this were a flat total-duration timeout instead
  // of a per-chunk idle timeout.
  const stream = new ReadableStream({
    async start(controller) {
      for (let i = 0; i < 5; i++) {
        await new Promise((r) => setTimeout(r, 16));
        controller.enqueue(new TextEncoder().encode(`c${i}`));
      }
      controller.close();
    },
  });

  global.fetch = async () => streamResponseFakeResponse(stream);

  const res = await safeFetch('https://cdninstagram.com/slow-steady.mp4', {
    isAllowedHost: () => true,
    timeoutMs: 25,
  });

  const text = await res.text();
  assert.equal(text, 'c0c1c2c3c4');
});

test('a slow downstream consumer (backpressure) does not trigger a false upstream timeout', async () => {
  // The upstream itself is healthy and fast -- each chunk is available
  // immediately on request. What's slow here is the DOWNSTREAM consumer:
  // it waits much longer than timeoutMs between calls to read(). This must
  // never be reported as an upstream stall -- the timer is only allowed to
  // measure time spent waiting for the upstream reader.read() call itself,
  // not time spent waiting for us (downstream) to ask for more.
  let upstreamPullCount = 0;
  const stream = new ReadableStream({
    pull(controller) {
      upstreamPullCount += 1;
      if (upstreamPullCount === 1) {
        controller.enqueue(new TextEncoder().encode('chunk-one'));
      } else if (upstreamPullCount === 2) {
        controller.enqueue(new TextEncoder().encode('chunk-two'));
      } else {
        controller.close();
      }
    },
  });

  global.fetch = async () => streamResponseFakeResponse(stream);

  const timeoutMs = 25;
  const res = await safeFetch('https://cdninstagram.com/slow-downstream.mp4', {
    isAllowedHost: () => true,
    timeoutMs,
  });

  const reader = res.body.getReader();

  const first = await reader.read();
  assert.equal(first.done, false);
  assert.equal(new TextDecoder().decode(first.value), 'chunk-one');

  // Simulate a slow/paused downstream consumer (e.g. a client on a slow
  // connection whose socket isn't ready for more data yet) -- much longer
  // than timeoutMs, with no read() call in flight during the pause.
  await new Promise((r) => setTimeout(r, timeoutMs * 4));

  const second = await reader.read();
  assert.equal(second.done, false, 'must not have been timed out by the downstream pause');
  assert.equal(new TextDecoder().decode(second.value), 'chunk-two');

  // Pause again before reading the final (closing) result, for good measure.
  await new Promise((r) => setTimeout(r, timeoutMs * 4));

  const third = await reader.read();
  assert.equal(third.done, true);
});
