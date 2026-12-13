'use client';

import { useState } from 'react';

function guessExtension(type, url) {
  if (type === 'video') return 'mp4';
  const m = /\.(\w{3,4})(?:\?|$)/.exec(url || '');
  return m ? m[1] : 'jpg';
}

export default function Home() {
  const [url, setUrl] = useState('');
  const [status, setStatus] = useState('idle'); // idle | loading | success | error
  const [error, setError] = useState('');
  const [result, setResult] = useState(null);

  async function handleSubmit(e) {
    e.preventDefault();
    if (!url.trim()) return;

    setStatus('loading');
    setError('');
    setResult(null);

    try {
      const res = await fetch('/api/resolve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: url.trim() }),
      });
      const data = await res.json();

      if (!res.ok || !data.ok) {
        setError(data.error || 'Something went wrong. Please try again.');
        setStatus('error');
        return;
      }

      setResult(data);
      setStatus('success');
    } catch {
      setError('Network error. Please check your connection and try again.');
      setStatus('error');
    }
  }

  function downloadHref(item, index) {
    const ext = guessExtension(item.type, item.url);
    const filename = `instadownload-${index + 1}.${ext}`;
    return `/api/download?url=${encodeURIComponent(item.url)}&filename=${encodeURIComponent(
      filename
    )}`;
  }

  return (
    <main className="mx-auto flex min-h-screen max-w-xl flex-col items-center px-6 py-16">
      <div className="mb-10 flex items-center gap-2">
        <div className="flex h-8 w-8 items-center justify-center rounded-lg border border-neutral-200 text-sm font-semibold">
          ID
        </div>
        <span className="text-lg font-semibold tracking-tight">InstaDownload</span>
      </div>

      <h1 className="text-center text-3xl font-bold tracking-tight sm:text-4xl">
        Download Instagram Photos &amp; Videos
      </h1>
      <p className="mt-3 max-w-md text-center text-neutral-500">
        Paste a link to a public Instagram post, Reel, or video to save it in its
        original quality.
      </p>

      <form onSubmit={handleSubmit} className="mt-10 w-full">
        <div className="flex flex-col gap-3 sm:flex-row">
          <input
            type="text"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="https://www.instagram.com/p/..."
            className="w-full flex-1 rounded-xl border border-neutral-200 px-4 py-3 text-sm outline-none placeholder:text-neutral-400 focus:border-neutral-400"
            inputMode="url"
            autoComplete="off"
            spellCheck={false}
          />
          <button
            type="submit"
            disabled={status === 'loading' || !url.trim()}
            className="rounded-xl bg-black px-6 py-3 text-sm font-medium text-white transition hover:bg-neutral-800 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {status === 'loading' ? 'Working…' : 'Download'}
          </button>
        </div>
      </form>

      {status === 'loading' && (
        <div className="mt-8 flex items-center gap-2 text-sm text-neutral-500">
          <span className="h-4 w-4 animate-spin rounded-full border-2 border-neutral-300 border-t-black" />
          Fetching media…
        </div>
      )}

      {status === 'error' && (
        <div className="mt-8 w-full rounded-xl border border-neutral-200 bg-neutral-50 px-4 py-3 text-sm text-neutral-700">
          {error}
        </div>
      )}

      {status === 'success' && result && (
        <div className="mt-10 w-full">
          <p className="mb-4 text-sm text-neutral-500">
            {result.type === 'carousel'
              ? `Found ${result.items.length} items in this carousel.`
              : 'Media found.'}
          </p>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            {result.items.map((item, i) => (
              <div
                key={i}
                className="overflow-hidden rounded-xl border border-neutral-200"
              >
                {item.type === 'video' ? (
                  <video
                    src={item.url}
                    poster={item.thumbnail || undefined}
                    controls
                    className="aspect-square w-full bg-neutral-100 object-cover"
                  />
                ) : (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    src={item.url}
                    alt={`Media item ${i + 1}`}
                    className="aspect-square w-full bg-neutral-100 object-cover"
                  />
                )}
                <a
                  href={downloadHref(item, i)}
                  className="block border-t border-neutral-200 px-4 py-3 text-center text-sm font-medium hover:bg-neutral-50"
                >
                  Download {item.type === 'video' ? 'video' : 'image'}
                </a>
              </div>
            ))}
          </div>
        </div>
      )}

      <footer className="mt-16 text-center text-xs text-neutral-400">
        For public posts only. Not affiliated with Instagram.
      </footer>
    </main>
  );
}
