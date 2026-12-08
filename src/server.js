import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

import { loadConfig } from './config.js';
import { LruCache } from './cache.js';
import { GoogleDriveIndex } from './drive.js';
import { resolveMetadataByImdb } from './cinemeta.js';
import { matchIndexedVideos } from './matcher.js';
import { buildManifest } from './manifest.js';

const config = loadConfig();
const metaCache = new LruCache(config.cacheMaxEntries);
const drive = new GoogleDriveIndex(config, metaCache);

function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Access-Control-Max-Age', '86400');
}

function sendJson(res, status, data, extraHeaders = {}) {
  const body = typeof data === 'string' ? data : JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function safeDecode(seg) {
  try {
    return decodeURIComponent(seg);
  } catch {
    return seg;
  }
}

const TUNNEL_URL_FILE = path.join(config.dataDir, 'tunnel-url.txt');

function readTunnelUrl() {
  if (config.publicUrl) return config.publicUrl;
  try {
    if (fs.existsSync(TUNNEL_URL_FILE)) {
      const u = fs.readFileSync(TUNNEL_URL_FILE, 'utf8').trim().replace(/\/+$/, '');
      if (/^https:\/\/[a-z0-9.-]+$/i.test(u)) return u;
    }
  } catch {}
  return null;
}

function inferBaseUrl(req) {
  const tunnelUrl = readTunnelUrl();
  if (tunnelUrl) return tunnelUrl;
  const proto =
    String(req.headers['x-forwarded-proto'] || '').toLowerCase() === 'https' || req.socket?.encrypted
      ? 'https'
      : 'http';
  const host = req.headers.host || `127.0.0.1:${config.port}`;
  return `${proto}://${host}`;
}

function isRescanAuthorized(req, parsedUrl) {
  if (!config.rescanToken) return true;
  const candidate =
    String(req.headers['x-rescan-token'] || '').trim() ||
    String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim() ||
    String(parsedUrl.searchParams.get('token') || '').trim();
  if (!candidate) return false;
  const a = crypto.createHash('sha256').update(candidate).digest();
  const b = crypto.createHash('sha256').update(config.rescanToken).digest();
  return crypto.timingSafeEqual(a, b);
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderStatusPage(req) {
  const summary = drive.getSafeSummary();
  const baseUrl = inferBaseUrl(req);
  const manifestUrl = `${baseUrl}/manifest.json`;
  const badgeColor = !summary.configured
    ? '#94a3b8'
    : summary.connected && !summary.lastError
      ? '#22c55e'
      : '#ef4444';
  const badgeLabel = !summary.configured
    ? 'Not configured'
    : summary.scanning
      ? 'Scanning...'
      : summary.connected && !summary.lastError
        ? 'Connected'
        : 'Error';

  const org = summary.organizer || {};
  const orgPill = !summary.autoOrganize
    ? 'Auto-organize: OFF'
    : org.needsWriteScope
      ? 'Auto-organize: Read-Only Token'
      : `Auto-organize: ON (${summary.organizeLanguage})`;

  const rows = summary.files
    .map((f) => {
      const tag =
        f.mediaType === 'series'
          ? `S${String(f.season || 1).padStart(2, '0')}E${String(f.episode || 1).padStart(2, '0')}`
          : f.year || 'Película';
      const qualityChip = `<span class="chip qual">${escapeHtml(f.quality || 'HD')}</span>`;
      const sizeChip = f.sizeLabel ? `<span class="chip size">${escapeHtml(f.sizeLabel)}</span>` : '';
      return `<li><strong>${escapeHtml(f.title)}</strong> <span class="chip">${escapeHtml(tag)}</span> ${qualityChip} ${sizeChip}<div class="sub">${escapeHtml(f.folderPath ? `${f.folderPath} / ${f.name}` : f.name)}</div></li>`;
    })
    .join('');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Nuvync — Google Drive Addon</title>
<style>
  :root { color-scheme: dark; }
  body { margin:0; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; background:#070d19; color:#e6eefc; padding:24px 16px; }
  .wrap { max-width:760px; margin:0 auto; display:flex; flex-direction:column; gap:16px; }
  .card { background:#101c33; border:1px solid #1e3154; border-radius:14px; padding:18px; }
  h1 { margin:0 0 4px; font-size:1.35rem; display:flex; align-items:center; gap:10px; }
  .badge { font-size:.75rem; padding:3px 9px; border-radius:999px; background:rgba(255,255,255,.08); border:1px solid ${badgeColor}; color:${badgeColor}; }
  .muted { color:#8ea4cc; font-size:.86rem; }
  .row { display:flex; gap:10px; align-items:center; flex-wrap:wrap; margin-top:12px; }
  code { background:#0a1222; border:1px solid #1e3154; padding:8px 10px; border-radius:8px; color:#38bdf8; flex:1; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  button { background:linear-gradient(135deg,#38bdf8,#2563eb); color:#041022; border:0; border-radius:8px; padding:8px 14px; font-weight:650; cursor:pointer; }
  button.sec { background:#172a4d; color:#e6eefc; border:1px solid #2c4778; }
  button:disabled { opacity:.55; cursor:wait; }
  .stats { display:flex; gap:8px; flex-wrap:wrap; margin-top:12px; }
  .pill { background:#0d1629; border:1px solid #1e3154; border-radius:999px; padding:4px 10px; font-size:.8rem; color:#a9c1ea; }
  ul { list-style:none; padding:0; margin:12px 0 0; display:flex; flex-direction:column; gap:8px; max-height:380px; overflow:auto; }
  li { background:#0d1629; border:1px solid #1e3154; border-radius:9px; padding:9px 11px; }
  .chip { font-size:.73rem; background:rgba(56,189,248,.16); color:#38bdf8; padding:1px 7px; border-radius:6px; margin-left:3px; }
  .chip.qual { background:rgba(34,197,94,.16); color:#4ade80; }
  .chip.size { background:rgba(168,85,247,.16); color:#c084fc; }
  .sub { font-size:.77rem; color:#8ea4cc; margin-top:3px; word-break:break-word; }
  .err { color:#fca5a5; margin-top:10px; font-size:.85rem; }
  .warn { background:rgba(245,158,11,.12); border:1px solid rgba(245,158,11,.4); color:#fcd34d; border-radius:9px; padding:10px 12px; margin-top:12px; font-size:.84rem; line-height:1.4; }
</style>
</head>
<body>
<div class="wrap">
  <section class="card">
    <h1>Nuvync <span class="badge">${badgeLabel}</span></h1>
    <div class="muted">Personal Google Drive addon for Nuvio &amp; Stremio · Folder: <strong>${escapeHtml(summary.rootFolderName)}</strong> · Mode: <strong>${escapeHtml(summary.streamMode)}</strong></div>
    <div class="row">
      <code id="murl">${escapeHtml(manifestUrl)}</code>
      <button onclick="navigator.clipboard.writeText(document.getElementById('murl').textContent)">Copy Manifest URL</button>
      <button class="sec" id="rescan-btn" onclick="rescan()">Rescan &amp; Organize Now</button>
    </div>
    <div class="stats">
      <span class="pill">${summary.counts.total} videos</span>
      <span class="pill">${summary.counts.movies} movies</span>
      <span class="pill">${summary.counts.episodes} episodes (${summary.counts.series} series)</span>
      <span class="pill">${escapeHtml(summary.counts.totalSizeLabel)}</span>
      <span class="pill">Auto-scan: every ${summary.scanIntervalMin} min</span>
      <span class="pill">${escapeHtml(orgPill)}</span>
    </div>
    ${org.needsWriteScope ? `<div class="warn">⚠️ ${escapeHtml(org.skippedReason)}</div>` : ''}
    ${summary.lastError ? `<div class="err">${escapeHtml(summary.lastError)}</div>` : ''}
  </section>

  <section class="card">
    <strong>Indexed Videos (${summary.counts.total})</strong>
    ${rows ? `<ul>${rows}</ul>` : '<p class="muted">No videos indexed yet.</p>'}
  </section>
</div>
<script>
async function rescan() {
  const btn = document.getElementById('rescan-btn');
  btn.disabled = true;
  btn.textContent = 'Scanning...';
  try {
    const r = await fetch('/rescan', { method: 'POST' });
    if (!r.ok) alert('Rescan failed (' + r.status + ')');
    else location.reload();
  } finally {
    btn.disabled = false;
    btn.textContent = 'Rescan & Organize Now';
  }
}
</script>
</body>
</html>`;
}

async function resolveStreamsForRequest(req, type, rawId) {
  await drive.ensureReady();
  const baseUrl = inferBaseUrl(req);

  // Direct catalog movie lookup: nuvync:<fileId>
  if (rawId.startsWith('nuvync:')) {
    const file = drive.getFileById(rawId.slice('nuvync:'.length));
    return file ? drive.buildStreams([file], baseUrl) : [];
  }

  // Direct catalog series episode lookup: nuvync_s:<slug>:<S>:<E>
  if (rawId.startsWith('nuvync_s:')) {
    const [slug, sStr, eStr] = rawId.slice('nuvync_s:'.length).split(':');
    const group = drive.getSeriesBySlug(slug);
    if (!group) return [];
    const season = Number(sStr);
    const episode = Number(eStr);
    const matched = group.episodes.filter((ep) => ep.season === season && ep.episode === episode);
    return drive.buildStreams(matched, baseUrl);
  }

  // Standard IMDb ID lookup: tt1981115 or tt0903747:1:1
  const parts = String(rawId || '').split(':');
  const imdbId = parts[0];
  if (!/^tt\d+$/.test(imdbId)) return [];

  const season = parts[1] ? Number(parts[1]) : null;
  const episode = parts[2] ? Number(parts[2]) : null;

  const meta = await resolveMetadataByImdb(type, imdbId, metaCache, {
    language: config.organizeLanguage,
    tmdbApiKey: config.tmdbApiKey,
  });
  if (!meta) return [];

  const matched = matchIndexedVideos(drive.files, {
    mediaType: type === 'series' ? 'series' : 'movie',
    normalizedTitles: meta.normalizedTitles,
    year: meta.year,
    season,
    episode,
  });

  return drive.buildStreams(matched, baseUrl);
}

const server = http.createServer(async (req, res) => {
  try {
    const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = parsedUrl.pathname;

    // 1. Health endpoint
    if (pathname === '/health' && (req.method === 'GET' || req.method === 'HEAD')) {
      setCors(res);
      return sendJson(res, 200, {
        ok: true,
        service: 'Nuvync',
        id: 'org.nuvync.gdrive',
        version: '1.1.0',
        connected: drive.status.connected,
        indexed: drive.files.length,
        streamMode: config.streamMode,
        autoOrganize: config.autoOrganize,
        hasWriteScope: drive.status.organizer?.hasWriteScope ?? null,
      });
    }

    // 2. Range streaming proxy: /stream/proxy/:fileId
    const proxyMatch = /^\/stream\/proxy\/([^/]+)$/.exec(pathname);
    if (proxyMatch && (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS')) {
      req.setTimeout(0);
      res.setTimeout(0);
      return await drive.proxyStream(req, res, safeDecode(proxyMatch[1]));
    }

    // 3. Stremio / Nuvio protocol endpoints (open CORS)
    if (
      pathname === '/manifest.json' ||
      pathname.startsWith('/catalog/') ||
      pathname.startsWith('/meta/') ||
      pathname.startsWith('/stream/')
    ) {
      setCors(res);
      if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return sendJson(res, 405, { error: 'Method Not Allowed' });
      }

      if (pathname === '/manifest.json') {
        const body = JSON.stringify(buildManifest(drive));
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'public, max-age=60',
          'Content-Length': Buffer.byteLength(body),
        });
        res.end(req.method === 'HEAD' ? undefined : body);
        return;
      }

      // /catalog/:type/:id.json or /catalog/:type/:id/:extra.json
      let m = /^\/catalog\/([^/]+)\/([^/]+)(?:\/(.+))?\.json$/.exec(pathname);
      if (m) {
        await drive.ensureReady();
        const type = safeDecode(m[1]);
        const catalogId = safeDecode(m[2]);
        const extra = m[3] || null;
        const payload =
          catalogId === 'nuvync_movies' || catalogId === 'nuvync_series'
            ? drive.getCatalog(type, extra)
            : { metas: [] };
        const body = JSON.stringify(payload);
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'public, max-age=60',
          'Content-Length': Buffer.byteLength(body),
        });
        res.end(req.method === 'HEAD' ? undefined : body);
        return;
      }

      // /meta/:type/:id.json
      m = /^\/meta\/([^/]+)\/([^/]+)\.json$/.exec(pathname);
      if (m) {
        await drive.ensureReady();
        const type = safeDecode(m[1]);
        const id = safeDecode(m[2]);
        const body = JSON.stringify(drive.getMeta(type, id));
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'public, max-age=120',
          'Content-Length': Buffer.byteLength(body),
        });
        res.end(req.method === 'HEAD' ? undefined : body);
        return;
      }

      // /stream/:type/:id.json
      m = /^\/stream\/([^/]+)\/([^/]+)\.json$/.exec(pathname);
      if (m) {
        const type = safeDecode(m[1]);
        const id = safeDecode(m[2]);
        const streams = await resolveStreamsForRequest(req, type, id);
        const body = JSON.stringify({ streams });
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'private, no-store',
          'Content-Length': Buffer.byteLength(body),
        });
        res.end(req.method === 'HEAD' ? undefined : body);
        return;
      }
    }

    // 4. Manual rescan + organize endpoint (POST /rescan or POST /api/rescan)
    if ((pathname === '/rescan' || pathname === '/api/rescan') && req.method === 'POST') {
      if (!isRescanAuthorized(req, parsedUrl)) {
        return sendJson(res, 401, { error: 'Unauthorized' });
      }
      const result = await drive.scan();
      return sendJson(res, result.ok ? 200 : 400, {
        ...result,
        summary: drive.getSafeSummary(),
      });
    }

    // 5. Status JSON endpoint
    if (pathname === '/status' && req.method === 'GET') {
      return sendJson(res, 200, drive.getSafeSummary(), { 'Cache-Control': 'no-store' });
    }

    // 6. Lightweight status & rescan HTML page
    if ((pathname === '/' || pathname === '/index.html') && (req.method === 'GET' || req.method === 'HEAD')) {
      const html = renderStatusPage(req);
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': Buffer.byteLength(html),
      });
      res.end(req.method === 'HEAD' ? undefined : html);
      return;
    }

    sendJson(res, 404, { error: 'Not Found' });
  } catch (err) {
    console.error('[Nuvync] Unhandled request error:', err.message);
    if (!res.headersSent) {
      sendJson(res, 500, { error: 'Internal Server Error' });
    }
  }
});

server.headersTimeout = 100_000;
server.requestTimeout = 0; // Video Range proxy streams can remain open for hours
server.keepAliveTimeout = 95_000; // Stay above cloudflared's 90s idle pool timeout

server.listen(config.port, config.host, () => {
  console.log(`[Nuvync] Listening on http://${config.host}:${config.port}`);
  console.log(`[Nuvync] Manifest: http://127.0.0.1:${config.port}/manifest.json`);
  console.log(
    `[Nuvync] Root folder: "${config.gdrive.rootFolderName}" | Stream mode: ${config.streamMode} | Auto-organize: ${config.autoOrganize ? `ON (${config.organizeLanguage})` : 'OFF'}`
  );

  if (drive.isConfigured()) {
    drive.startScheduler();
    drive
      .scan()
      .then((res) => {
        if (res.ok) {
          const orgMsg = res.organizer?.organizedCount
            ? ` (${res.organizer.organizedCount} organized)`
            : '';
          console.log(`[Nuvync] Initial scan complete: ${res.count} video(s) in ${res.durationMs}ms${orgMsg}`);
        } else {
          console.warn(`[Nuvync] Initial scan warning: ${res.error}`);
        }
      })
      .catch((err) => console.error('[Nuvync] Initial scan failed:', err.message));
  } else {
    console.warn('[Nuvync] Google Drive credentials not configured in .env yet.');
  }
});

function shutdown(signal) {
  console.log(`[Nuvync] Received ${signal}, shutting down...`);
  drive.destroy();
  metaCache.destroy();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
