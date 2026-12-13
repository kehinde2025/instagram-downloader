import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkRateLimit, getClientIp } from '../lib/rateLimit.js';

// Minimal fake Request with a Headers-like `.headers.get()`, matching what
// getClientIp actually calls — no need to pull in a real Request/Headers
// implementation for this.
function fakeRequest(headerMap) {
  const lower = new Map(Object.entries(headerMap).map(([k, v]) => [k.toLowerCase(), v]));
  return { headers: { get: (key) => lower.get(key.toLowerCase()) ?? null } };
}

test('allows requests under the limit and blocks the one that exceeds it', () => {
  const ip = `test-ip-${Math.random()}`;
  for (let i = 0; i < 5; i++) {
    const res = checkRateLimit(ip, { windowMs: 60_000, max: 5 });
    assert.equal(res.allowed, true, `request ${i + 1} of 5 should be allowed`);
  }
  const sixth = checkRateLimit(ip, { windowMs: 60_000, max: 5 });
  assert.equal(sixth.allowed, false);
  assert.ok(sixth.retryAfterMs > 0);
});

test('tracks different IPs independently', () => {
  const ipA = `test-ip-a-${Math.random()}`;
  const ipB = `test-ip-b-${Math.random()}`;
  for (let i = 0; i < 3; i++) {
    assert.equal(checkRateLimit(ipA, { windowMs: 60_000, max: 3 }).allowed, true);
  }
  assert.equal(checkRateLimit(ipA, { windowMs: 60_000, max: 3 }).allowed, false);
  // ipB has made no requests yet, so it must not be affected by ipA's limit.
  assert.equal(checkRateLimit(ipB, { windowMs: 60_000, max: 3 }).allowed, true);
});

test('allows requests again once the window has passed', () => {
  const ip = `test-ip-window-${Math.random()}`;
  assert.equal(checkRateLimit(ip, { windowMs: 10, max: 1 }).allowed, true);
  assert.equal(checkRateLimit(ip, { windowMs: 10, max: 1 }).allowed, false);
  return new Promise((resolve) => {
    setTimeout(() => {
      assert.equal(checkRateLimit(ip, { windowMs: 10, max: 1 }).allowed, true);
      resolve();
    }, 20);
  });
});

// ---- getClientIp: trusted-header selection and spoofing resistance ----

test('prefers x-vercel-forwarded-for over x-forwarded-for when both are present', () => {
  const req = fakeRequest({
    'x-vercel-forwarded-for': '203.0.113.9',
    'x-forwarded-for': '198.51.100.1',
  });
  assert.equal(getClientIp(req), '203.0.113.9');
});

test('falls back to x-forwarded-for when x-vercel-forwarded-for is absent', () => {
  const req = fakeRequest({ 'x-forwarded-for': '198.51.100.1, 10.0.0.1' });
  assert.equal(getClientIp(req), '198.51.100.1');
});

test('falls back to x-real-ip when neither forwarded header is present', () => {
  const req = fakeRequest({ 'x-real-ip': '192.0.2.77' });
  assert.equal(getClientIp(req), '192.0.2.77');
});

test('falls back to a documented local-dev placeholder when no IP header is present at all', () => {
  const req = fakeRequest({});
  assert.equal(getClientIp(req), 'local-dev');
});

test('a spoofed x-forwarded-for cannot override the trusted x-vercel-forwarded-for value', () => {
  // Simulates an attacker-controlled request trying to make the rate
  // limiter key off a different (attacker-chosen) IP than the one
  // Vercel's edge actually assigned. On a real Vercel deployment,
  // x-forwarded-for itself is also overwritten by the edge and so isn't
  // attacker-controlled either -- but this test pins down that *our
  // code's* preference order can't be defeated by a second conflicting
  // header value, regardless of which one happens to be spoofable in a
  // given deployment environment.
  const req = fakeRequest({
    'x-vercel-forwarded-for': '203.0.113.9', // the real client, per Vercel's edge
    'x-forwarded-for': '6.6.6.6, 203.0.113.9', // attacker-supplied spoof attempt
  });
  assert.equal(getClientIp(req), '203.0.113.9');
});

test('takes the first entry of a comma-separated forwarded header, trimmed', () => {
  const req = fakeRequest({ 'x-vercel-forwarded-for': '  203.0.113.5 , 10.0.0.2 ,10.0.0.3' });
  assert.equal(getClientIp(req), '203.0.113.5');
});

test('ignores an empty forwarded header value and falls through to the next source', () => {
  const req = fakeRequest({ 'x-vercel-forwarded-for': '', 'x-forwarded-for': '198.51.100.2' });
  assert.equal(getClientIp(req), '198.51.100.2');
});
