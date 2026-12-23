// Zix Music — "שירים בוט" server. Runs in Termux on Noam's phone (~/music-bot).
// Legal sources only: Audius (full songs) + Apple iTunes previews (30s).
// No YouTube extraction/download, no quota circumvention. The bot only
// searches and returns official stream URLs; the app plays them in its
// existing background playback service.
//
// Auth: every request must carry header  x-bot-token: <MUSIC_BOT_TOKEN>
// The token lives in ~/music-bot/.env on the phone and as a GitHub Secret
// embedded in the app at build time. It is a rate-limit gate, not a real
// secret (it can be extracted from the APK), so rate limiting matters too.
'use strict';
const http = require('http');
const https = require('https');
const net = require('net');
const dns = require('dns');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// --- load .env next to this file (no dependencies) ---
try {
  const envText = fs.readFileSync(path.join(__dirname, '.env'), 'utf8');
  for (const line of envText.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^"|"$/g, '');
  }
} catch (_) { /* env may come from the shell instead */ }

const PORT = parseInt(process.env.PORT || '8787', 10);
const TOKEN = process.env.MUSIC_BOT_TOKEN || '';
if (!TOKEN) {
  console.error('חסר MUSIC_BOT_TOKEN בקובץ .env — הבוט לא עולה בלי טוקן.');
  process.exit(1);
}

// --- DoH DNS patch ---
// On Noam's phone, system DNS is broken under Tailscale (ENOTFOUND), the
// same issue the WhatsApp bot already works around. Resolve via
// Cloudflare DoH (1.1.1.1 is an IP literal, so it needs no DNS itself).
const dohCache = new Map();
const origLookup = dns.lookup;
function dohLookup(hostname, options, callback) {
  if (typeof options === 'function') { callback = options; options = {}; }
  const wantAll = !!(options && options.all);
  if (net.isIP(hostname)) {
    const fam = net.isIP(hostname);
    return process.nextTick(() => wantAll
      ? callback(null, [{ address: hostname, family: fam }])
      : callback(null, hostname, fam));
  }
  const cached = dohCache.get(hostname);
  if (cached && cached.exp > Date.now()) {
    return process.nextTick(() => wantAll
      ? callback(null, cached.addrs)
      : callback(null, cached.addrs[0].address, 4));
  }
  const url = 'https://1.1.1.1/dns-query?name=' + encodeURIComponent(hostname) + '&type=A';
  // Use https directly with the original lookup disabled for the IP literal.
  https.get(url, { headers: { accept: 'application/dns-json' }, timeout: 8000 }, (res) => {
    let body = '';
    res.on('data', (c) => { body += c; });
    res.on('end', () => {
      try {
        const answers = (JSON.parse(body).Answer || []).filter((a) => a.type === 1);
        if (!answers.length) throw new Error('no A record');
        const addrs = answers.map((a) => ({ address: a.data, family: 4 }));
        dohCache.set(hostname, { addrs, exp: Date.now() + 5 * 60 * 1000 });
        return wantAll ? callback(null, addrs) : callback(null, addrs[0].address, 4);
      } catch (e) { origLookup(hostname, options, callback); }
    });
  }).on('error', () => origLookup(hostname, options, callback));
}
if (process.env.USE_DOH !== '0') dns.lookup = dohLookup;

// --- rate limit: 60 req/min per IP (30 searches/min) ---
const buckets = new Map();
function rateLimited(ip, isSearch) {
  const now = Date.now();
  let b = buckets.get(ip);
  if (!b || now - b.start > 60000) { b = { start: now, all: 0, search: 0 }; buckets.set(ip, b); }
  b.all++; if (isSearch) b.search++;
  return b.all > 60 || b.search > 30;
}

function tokenOk(req) {
  const given = String(req.headers['x-bot-token'] || '');
  if (given.length !== TOKEN.length) return false;
  return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(TOKEN));
}

async function fetchJson(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: { 'User-Agent': 'ZixMusicBot/2.0' },
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return await res.json();
  } finally { clearTimeout(timer); }
}

async function audiusSearch(q) {
  const url = q
    ? 'https://api.audius.co/v1/tracks/search?query=' + encodeURIComponent(q) + '&app_name=ZixMusic&limit=25'
    : 'https://api.audius.co/v1/tracks/trending?app_name=ZixMusic&limit=25';
  const data = (await fetchJson(url)).data || [];
  return data.map((o) => ({
    id: 'audius:' + o.id,
    title: o.title || '',
    artist: (o.user && o.user.name) || '',
    artwork: (o.artwork && (o.artwork['480x480'] || o.artwork['150x150'])) || '',
    duration: o.duration || 0,
    kind: 'audius',
    // Official Audius stream endpoint — full song, legal.
    stream: 'https://api.audius.co/v1/tracks/' + o.id + '/stream?app_name=ZixMusic',
  }));
}

async function appleSearch(q) {
  if (!q) return [];
  const url = 'https://itunes.apple.com/search?term=' + encodeURIComponent(q) +
    '&media=music&entity=song&limit=25&country=IL';
  const data = (await fetchJson(url)).results || [];
  return data.filter((o) => o.previewUrl).map((o) => ({
    id: 'apple:' + o.trackId,
    title: o.trackName || '',
    artist: o.artistName || '',
    artwork: (o.artworkUrl100 || '').replace('100x100', '600x600'),
    duration: 30,
    kind: 'apple',
    // Official Apple 30-second preview — not full playback.
    stream: o.previewUrl,
  }));
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    // No CORS headers on purpose: only the native app (with token) calls this.
  });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  const ip = req.socket.remoteAddress || 'unknown';
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch (_) { return sendJson(res, 400, { error: 'bad request' }); }
  const isSearch = url.pathname === '/search';
  if (rateLimited(ip, isSearch)) return sendJson(res, 429, { error: 'rate limited' });
  if (!tokenOk(req)) return sendJson(res, 401, { error: 'unauthorized' });

  if (req.method === 'GET' && url.pathname === '/health') {
    return sendJson(res, 200, { ok: true, service: 'zix-music-bot', version: '2.0' });
  }
  if (req.method === 'GET' && isSearch) {
    const q = (url.searchParams.get('q') || '').trim().slice(0, 120);
    try {
      const [audius, apple] = await Promise.allSettled([audiusSearch(q), appleSearch(q)]);
      if (audius.status === 'rejected') console.error('audius search failed:', audius.reason && audius.reason.message);
      if (apple.status === 'rejected') console.error('apple search failed:', apple.reason && apple.reason.message);
      const a = audius.status === 'fulfilled' ? audius.value : [];
      const b = apple.status === 'fulfilled' ? apple.value : [];
      // Interleave so Hebrew Apple results are not buried under Audius.
      const tracks = [];
      for (let i = 0; i < Math.max(a.length, b.length); i++) {
        if (b[i]) tracks.push(b[i]);
        if (a[i]) tracks.push(a[i]);
      }
      return sendJson(res, 200, { ok: true, query: q, tracks: tracks.slice(0, 40) });
    } catch (e) {
      return sendJson(res, 502, { error: 'search failed' });
    }
  }
  return sendJson(res, 404, { error: 'not found' });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('שירים בוט מוכן על פורט ' + PORT);
});
