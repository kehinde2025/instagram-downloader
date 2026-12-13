import { NextResponse } from 'next/server';
import { resolveViaRapidApi } from '../../../lib/rapidapi';
import { getClientIp, checkRateLimit } from '../../../lib/rateLimit';

export async function POST(request) {
  const ip = getClientIp(request);
  const rl = checkRateLimit(ip, { windowMs: 60_000, max: 20 });
  if (!rl.allowed) {
    return NextResponse.json(
      { ok: false, error: 'Too many requests. Please wait a bit and try again.' },
      { status: 429, headers: { 'Retry-After': String(Math.ceil(rl.retryAfterMs / 1000)) } }
    );
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid request body.' }, { status: 400 });
  }

  const url = body?.url;
  if (!url || typeof url !== 'string') {
    return NextResponse.json({ error: 'Please provide an Instagram URL.' }, { status: 400 });
  }

  try {
    const result = await resolveViaRapidApi(url);
    return NextResponse.json({ ok: true, ...result });
  } catch (e) {
    const statusByCode = {
      INVALID_URL: 400,
      TIMEOUT: 504,
      CONFIG_ERROR: 500,
      UPSTREAM_RATE_LIMITED: 503,
    };
    const status = statusByCode[e.code] || 502;
    return NextResponse.json(
      { ok: false, error: e.message || 'Something went wrong.' },
      { status }
    );
  }
}
