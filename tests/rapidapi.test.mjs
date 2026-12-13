import { test, afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { resolveViaRapidApi } from '../lib/rapidapi.js';

const ORIGINAL_FETCH = global.fetch;
const ORIGINAL_KEY = process.env.RAPIDAPI_KEY;
const ORIGINAL_HOST = process.env.RAPIDAPI_HOST;

beforeEach(() => {
  process.env.RAPIDAPI_KEY = 'test-key';
  process.env.RAPIDAPI_HOST = 'instagram-reels-stories-downloader-api.p.rapidapi.com';
});

afterEach(() => {
  global.fetch = ORIGINAL_FETCH;
  if (ORIGINAL_KEY === undefined) delete process.env.RAPIDAPI_KEY;
  else process.env.RAPIDAPI_KEY = ORIGINAL_KEY;
  if (ORIGINAL_HOST === undefined) delete process.env.RAPIDAPI_HOST;
  else process.env.RAPIDAPI_HOST = ORIGINAL_HOST;
});

function jsonResponse(bodyObj, { status = 200 } = {}) {
  return {
    status,
    ok: status >= 200 && status < 300,
    url: '',
    headers: { get: () => null },
    text: async () => JSON.stringify(bodyObj),
  };
}

// ---- input validation (never spends a call on a bad input) ----------------

test('rejects a non-Instagram URL before making any request', async () => {
  let called = false;
  global.fetch = async () => {
    called = true;
    throw new Error('should not be called');
  };

  await assert.rejects(
    () => resolveViaRapidApi('https://example.com/not-instagram'),
    (err) => {
      assert.equal(err.code, 'INVALID_URL');
      return true;
    }
  );
  assert.equal(called, false);
});

test('rejects when the server has no RapidAPI credentials configured', async () => {
  delete process.env.RAPIDAPI_KEY;
  let called = false;
  global.fetch = async () => {
    called = true;
    throw new Error('should not be called');
  };

  await assert.rejects(
    () => resolveViaRapidApi('https://www.instagram.com/p/TEST123/'),
    (err) => {
      assert.equal(err.code, 'CONFIG_ERROR');
      return true;
    }
  );
  assert.equal(called, false);
});

// ---- request shape ----------------------------------------------------

test('sends the RapidAPI key/host headers and the instagram url as a query param, never to the browser', async () => {
  let seenUrl, seenHeaders;
  global.fetch = async (url, init) => {
    seenUrl = url;
    seenHeaders = init.headers;
    return jsonResponse({
      data: [{ type: 'image', url: 'https://scontent.cdninstagram.com/photo.jpg' }],
    });
  };

  const result = await resolveViaRapidApi('https://www.instagram.com/p/TEST123/');

  assert.equal(
    seenUrl,
    'https://instagram-reels-stories-downloader-api.p.rapidapi.com/convert?url=' +
      encodeURIComponent('https://www.instagram.com/p/TEST123/')
  );
  assert.equal(seenHeaders['X-RapidAPI-Key'], 'test-key');
  assert.equal(
    seenHeaders['X-RapidAPI-Host'],
    'instagram-reels-stories-downloader-api.p.rapidapi.com'
  );
  assert.equal(result.type, 'image');
});

test('tolerates trailing whitespace/newlines in RAPIDAPI_KEY/RAPIDAPI_HOST (a common env-var paste mistake)', async () => {
  process.env.RAPIDAPI_KEY = 'test-key\n';
  process.env.RAPIDAPI_HOST = ' instagram-reels-stories-downloader-api.p.rapidapi.com \n';

  let seenUrl, seenHeaders;
  global.fetch = async (url, init) => {
    seenUrl = url;
    seenHeaders = init.headers;
    return jsonResponse({
      data: [{ type: 'image', url: 'https://scontent.cdninstagram.com/photo.jpg' }],
    });
  };

  const result = await resolveViaRapidApi('https://www.instagram.com/p/TEST123/');
  assert.equal(result.type, 'image');
  assert.ok(
    seenUrl.startsWith('https://instagram-reels-stories-downloader-api.p.rapidapi.com/convert?'),
    `unexpected URL: ${seenUrl}`
  );
  assert.equal(seenHeaders['X-RapidAPI-Key'], 'test-key');
});

// ---- media type handling -- never assumes "video" by default --------------

test('a single image item (declared type) resolves as type "image"', async () => {
  global.fetch = async () =>
    jsonResponse({
      data: [{ type: 'image', url: 'https://scontent.cdninstagram.com/photo.jpg', thumbnail: null }],
    });

  const result = await resolveViaRapidApi('https://www.instagram.com/p/TEST123/');
  assert.equal(result.type, 'image');
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].type, 'image');
  assert.equal(result.items[0].url, 'https://scontent.cdninstagram.com/photo.jpg');
});

test('a single video item is recognized via a video_url field with no declared type', async () => {
  global.fetch = async () =>
    jsonResponse({
      result: {
        video_url: 'https://scontent.cdninstagram.com/clip.mp4',
        thumbnail: 'https://scontent.cdninstagram.com/clip-thumb.jpg',
      },
    });

  const result = await resolveViaRapidApi('https://www.instagram.com/reel/TEST123/');
  assert.equal(result.type, 'video');
  assert.equal(result.items[0].url, 'https://scontent.cdninstagram.com/clip.mp4');
  assert.equal(result.items[0].thumbnail, 'https://scontent.cdninstagram.com/clip-thumb.jpg');
});

test('a bare generic url ending in .mp4 is inferred as video, not assumed by default', async () => {
  global.fetch = async () =>
    jsonResponse({ media: [{ url: 'https://scontent.cdninstagram.com/x.mp4' }] });

  const result = await resolveViaRapidApi('https://www.instagram.com/reel/TEST123/');
  assert.equal(result.items[0].type, 'video');
});

test('a bare generic url with no video signal at all defaults to image, never video', async () => {
  global.fetch = async () =>
    jsonResponse({ media: [{ url: 'https://scontent.cdninstagram.com/x.jpg' }] });

  const result = await resolveViaRapidApi('https://www.instagram.com/p/TEST123/');
  assert.equal(result.items[0].type, 'image');
});

test('a carousel (multiple items) is reported as type "carousel" with each item correctly typed', async () => {
  global.fetch = async () =>
    jsonResponse({
      data: [
        { type: 'image', url: 'https://scontent.cdninstagram.com/1.jpg' },
        { type: 'video', url: 'https://scontent.cdninstagram.com/2.mp4' },
      ],
    });

  const result = await resolveViaRapidApi('https://www.instagram.com/p/TEST123/');
  assert.equal(result.type, 'carousel');
  assert.equal(result.items.length, 2);
  assert.equal(result.items[0].type, 'image');
  assert.equal(result.items[1].type, 'video');
});

// ---- never reports fake success --------------------------------------

test('drops an item whose media host is not on the allowlist, and still succeeds if another item is valid', async () => {
  global.fetch = async () =>
    jsonResponse({
      data: [
        { type: 'image', url: 'https://attacker.example/not-really-cdn.jpg' },
        { type: 'image', url: 'https://scontent.cdninstagram.com/good.jpg' },
      ],
    });

  const result = await resolveViaRapidApi('https://www.instagram.com/p/TEST123/');
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].url, 'https://scontent.cdninstagram.com/good.jpg');
});

test('throws NOT_FOUND rather than fake success when every item is off-allowlist or unusable', async () => {
  global.fetch = async () =>
    jsonResponse({ data: [{ type: 'image', url: 'https://attacker.example/x.jpg' }] });

  await assert.rejects(
    () => resolveViaRapidApi('https://www.instagram.com/p/TEST123/'),
    (err) => {
      assert.equal(err.code, 'NOT_FOUND');
      return true;
    }
  );
});

test('throws NOT_FOUND when the response has no recognizable media at all', async () => {
  global.fetch = async () => jsonResponse({ status: 'ok', data: [] });

  await assert.rejects(
    () => resolveViaRapidApi('https://www.instagram.com/p/TEST123/'),
    (err) => {
      assert.equal(err.code, 'NOT_FOUND');
      return true;
    }
  );
});

test('a thumbnail on a disallowed host is dropped (set to null) rather than passed through', async () => {
  global.fetch = async () =>
    jsonResponse({
      data: [
        {
          type: 'image',
          url: 'https://scontent.cdninstagram.com/good.jpg',
          thumbnail: 'https://attacker.example/fake-thumb.jpg',
        },
      ],
    });

  const result = await resolveViaRapidApi('https://www.instagram.com/p/TEST123/');
  assert.equal(result.items[0].thumbnail, null);
});

// ---- upstream error handling -------------------------------------------

test('maps a 401/403 from the provider to FETCH_FAILED without leaking details to the client', async () => {
  global.fetch = async () => jsonResponse({ message: 'Invalid API key' }, { status: 403 });

  await assert.rejects(
    () => resolveViaRapidApi('https://www.instagram.com/p/TEST123/'),
    (err) => {
      assert.equal(err.code, 'FETCH_FAILED');
      assert.ok(!err.message.toLowerCase().includes('key'));
      return true;
    }
  );
});

test('maps a 429 from the provider to UPSTREAM_RATE_LIMITED', async () => {
  global.fetch = async () => jsonResponse({ message: 'Too many requests' }, { status: 429 });

  await assert.rejects(
    () => resolveViaRapidApi('https://www.instagram.com/p/TEST123/'),
    (err) => {
      assert.equal(err.code, 'UPSTREAM_RATE_LIMITED');
      return true;
    }
  );
});

test('maps any other non-2xx status to FETCH_FAILED', async () => {
  global.fetch = async () => jsonResponse({}, { status: 500 });

  await assert.rejects(
    () => resolveViaRapidApi('https://www.instagram.com/p/TEST123/'),
    (err) => {
      assert.equal(err.code, 'FETCH_FAILED');
      return true;
    }
  );
});

test('maps malformed (non-JSON) response bodies to FETCH_FAILED instead of throwing an unhandled error', async () => {
  global.fetch = async () => ({
    status: 200,
    ok: true,
    url: '',
    headers: { get: () => null },
    text: async () => 'this is not json{{{',
  });

  await assert.rejects(
    () => resolveViaRapidApi('https://www.instagram.com/p/TEST123/'),
    (err) => {
      assert.equal(err.code, 'FETCH_FAILED');
      return true;
    }
  );
});

test('maps an aborted/timed-out request to TIMEOUT', async () => {
  global.fetch = async () => {
    const e = new Error('The operation was aborted');
    e.name = 'AbortError';
    throw e;
  };

  await assert.rejects(
    () => resolveViaRapidApi('https://www.instagram.com/p/TEST123/'),
    (err) => {
      assert.equal(err.code, 'TIMEOUT');
      return true;
    }
  );
});

test('maps a generic network failure to FETCH_FAILED', async () => {
  global.fetch = async () => {
    throw new Error('getaddrinfo ENOTFOUND');
  };

  await assert.rejects(
    () => resolveViaRapidApi('https://www.instagram.com/p/TEST123/'),
    (err) => {
      assert.equal(err.code, 'FETCH_FAILED');
      return true;
    }
  );
});
