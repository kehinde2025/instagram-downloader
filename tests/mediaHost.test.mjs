import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isAllowedMediaHost, isAllowedMediaHostname } from '../lib/mediaHost.js';

test('isAllowedMediaHost accepts real Instagram/Meta CDN hosts', () => {
  assert.equal(
    isAllowedMediaHost('https://scontent-lax3-1.cdninstagram.com/v/t50/video.mp4'),
    true
  );
  assert.equal(isAllowedMediaHost('https://video.xx.fbcdn.net/v/t50/video.mp4'), true);
});

test('isAllowedMediaHost rejects a valid-looking media URL that is incorrectly similar', () => {
  assert.equal(isAllowedMediaHost('https://notcdninstagram.com/x.mp4'), false);
  assert.equal(isAllowedMediaHost('https://cdninstagram.com.evil.com/x.mp4'), false);
  assert.equal(isAllowedMediaHost('https://evilcdninstagram.com/x.mp4'), false);
});

test('isAllowedMediaHost rejects non-HTTPS even on an otherwise-valid host', () => {
  assert.equal(isAllowedMediaHost('http://scontent.cdninstagram.com/x.mp4'), false);
});

test('isAllowedMediaHost rejects garbage input without throwing', () => {
  assert.equal(isAllowedMediaHost('not a url'), false);
  assert.equal(isAllowedMediaHost(''), false);
});

test('isAllowedMediaHostname matches bare hostnames the same way', () => {
  assert.equal(isAllowedMediaHostname('scontent.cdninstagram.com'), true);
  assert.equal(isAllowedMediaHostname('video.fbcdn.net'), true);
  assert.equal(isAllowedMediaHostname('evil.com'), false);
});
