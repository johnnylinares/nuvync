import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { VIDEO_EXT_RE, formatBytes, normalizeTitle, parseVideoEntry, slugify } from './parser.js';

export class GoogleDriveIndex {
  constructor(config) {
    this.config = config;
    this.rootFolderName = config.gdrive.rootFolderName;
    this.indexFilePath = config.indexFilePath;

    this.files = [];
    this.fileById = new Map();
    this.seriesGroups = new Map();

    this._accessToken = null;
    this._tokenExpiresAt = 0;
    this._refreshPromise = null;
    this._scanning = false;
    this._scanTimer = null;

    this.status = {
      configured: this.isConfigured(),
      connected: false,
      rootFolderId: null,
      lastScannedAt: null,
      lastScanDurationMs: null,
      lastError: null,
    };

    this._loadBackup();
  }

  isConfigured() {
    const g = this.config.gdrive;
    return Boolean(g.clientId && g.clientSecret && g.refreshToken);
  }

  _loadBackup() {
    if (!fs.existsSync(this.indexFilePath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.indexFilePath, 'utf8'));
      if (Array.isArray(raw.files)) {
        this._setIndex(raw.files);
        this.status.rootFolderId = raw.rootFolderId || null;
        this.status.lastScannedAt = raw.lastScannedAt || null;
      }
    } catch (err) {
      console.error('[Nuvync] Could not load backup index:', err.message);
    }
  }

  _saveBackup() {
    try {
      fs.mkdirSync(path.dirname(this.indexFilePath), { recursive: true });
      const tmp = `${this.indexFilePath}.tmp`;
      fs.writeFileSync(
        tmp,
        JSON.stringify(
          {
            rootFolderName: this.rootFolderName,
            rootFolderId: this.status.rootFolderId,
            lastScannedAt: this.status.lastScannedAt,
            files: this.files,
          },
          null,
          2
        ),
        { mode: 0o600 }
      );
      fs.renameSync(tmp, this.indexFilePath);
    } catch (err) {
      console.error('[Nuvync] Could not save backup index:', err.message);
    }
  }

  _setIndex(files) {
    this.files = files;
    this.fileById.clear();
    this.seriesGroups.clear();

    for (const f of files) {
      this.fileById.set(f.id, f);
      if (f.mediaType === 'series') {
        const slug = slugify(f.title);
        let group = this.seriesGroups.get(slug);
        if (!group) {
          group = {
            slug,
            name: f.title,
            year: f.year || null,
            poster: f.thumbnailLink || null,
            episodes: [],
          };
          this.seriesGroups.set(slug, group);
        }
        if (!group.poster && f.thumbnailLink) group.poster = f.thumbnailLink;
        if (!group.year && f.year) group.year = f.year;
        group.episodes.push(f);
      }
    }

    for (const group of this.seriesGroups.values()) {
      group.episodes.sort(
        (a, b) => (a.season || 0) - (b.season || 0) || (a.episode || 0) - (b.episode || 0)
      );
    }
  }

  startScheduler() {
    this.stopScheduler();
    if (!this.isConfigured()) return;
    const ms = Math.max(2, this.config.scanIntervalMin || 15) * 60_000;
    this._scanTimer = setInterval(() => {
      this.scan().catch((err) => console.error('[Nuvync] Scheduled scan error:', err.message));
    }, ms);
    if (this._scanTimer.unref) this._scanTimer.unref();
  }

  stopScheduler() {
    if (this._scanTimer) {
      clearInterval(this._scanTimer);
      this._scanTimer = null;
    }
  }

  /**
   * Returns a fresh Google OAuth2 access_token, refreshing 5 minutes before expiry.
   */
  async getAccessToken(forceRefresh = false) {
    if (!this.isConfigured()) {
      throw new Error('Google Drive OAuth2 credentials are missing in .env');
    }

    if (!forceRefresh && this._accessToken && Date.now() < this._tokenExpiresAt - 300_000) {
      return this._accessToken;
    }

    if (this._refreshPromise) {
      return this._refreshPromise;
    }

    this._refreshPromise = (async () => {
      try {
        const body = new URLSearchParams({
          client_id: this.config.gdrive.clientId,
          client_secret: this.config.gdrive.clientSecret,
          refresh_token: this.config.gdrive.refreshToken,
          grant_type: 'refresh_token',
        });

        const res = await fetch('https://oauth2.googleapis.com/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: body.toString(),
          signal: AbortSignal.timeout(10_000),
        });

        const json = await res.json().catch(() => ({}));
        if (!res.ok || !json.access_token) {
          const msg = json.error_description || json.error || `OAuth HTTP ${res.status}`;
          this.status.connected = false;
          this.status.lastError = `OAuth2 error: ${msg}`;
          throw new Error(this.status.lastError);
        }

        const expiresInSec = Number(json.expires_in) || 3600;
        this._accessToken = json.access_token;
        this._tokenExpiresAt = Date.now() + expiresInSec * 1000;
        this.status.connected = true;
        this.status.lastError = null;
        return this._accessToken;
      } finally {
        this._refreshPromise = null;
      }
    })();

    return this._refreshPromise;
  }

  async _apiJson(apiPath, params = {}) {
    const token = await this.getAccessToken(false);
    const url = new URL(`https://www.googleapis.com/drive/v3/${apiPath}`);
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    }

    let res = await fetch(url.href, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(12_000),
    });

    if (res.status === 401) {
      const freshToken = await this.getAccessToken(true);
      res = await fetch(url.href, {
        headers: { Authorization: `Bearer ${freshToken}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(12_000),
      });
    }

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data?.error?.message || `Google Drive API HTTP ${res.status}`);
    }
    return data;
  }

  async _findRootFolder() {
    const targetLower = this.rootFolderName.toLowerCase();
    let pageToken = null;
    do {
      const data = await this._apiJson('files', {
        q: "'root' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false",
        fields: 'nextPageToken,files(id,name)',
        pageSize: 200,
        pageToken,
      });
      const found = (data.files || []).find(
        (f) => String(f.name || '').trim().toLowerCase() === targetLower
      );
      if (found) return found;
      pageToken = data.nextPageToken || null;
    } while (pageToken);

    return null;
  }

  /**
   * Exclusively scans the configured root folder (e.g. "nuvio") and all its subfolders.
   */
  async scan() {
    if (!this.isConfigured()) {
      this.status.configured = false;
      this.status.connected = false;
      this.status.lastError = 'Missing Google Drive credentials in .env';
      return { ok: false, error: this.status.lastError };
    }
    if (this._scanning) {
      return { ok: true, skipped: true, count: this.files.length };
    }

    this._scanning = true;
    const start = Date.now();

    try {
      const rootFolder = await this._findRootFolder();
      if (!rootFolder) {
        this.status.connected = true;
        this.status.rootFolderId = null;
        this.status.lastError = `Folder "${this.rootFolderName}" not found in My Drive root`;
        this._setIndex([]);
        this._saveBackup();
        return { ok: false, error: this.status.lastError };
      }

      this.status.rootFolderId = rootFolder.id;

      const queue = [{ id: rootFolder.id, pathParts: [], depth: 0 }];
      const visited = new Set([rootFolder.id]);
      const indexed = [];

      while (queue.length > 0) {
        const current = queue.shift();
        if (current.depth > 20) continue;

        let pageToken = null;
        do {
          const data = await this._apiJson('files', {
            q: `'${current.id}' in parents and trashed = false`,
            fields:
              'nextPageToken,files(id,name,mimeType,size,modifiedTime,videoMediaMetadata,thumbnailLink)',
            pageSize: 200,
            pageToken,
          });

          for (const item of data.files || []) {
            if (item.mimeType === 'application/vnd.google-apps.folder') {
              if (!visited.has(item.id)) {
                visited.add(item.id);
                queue.push({
                  id: item.id,
                  pathParts: [...current.pathParts, item.name],
                  depth: current.depth + 1,
                });
              }
              continue;
            }

            const isVideo =
              (typeof item.mimeType === 'string' && item.mimeType.startsWith('video/')) ||
              VIDEO_EXT_RE.test(item.name || '');
            if (!isVideo) continue;

            indexed.push(parseVideoEntry(item, current.pathParts));
          }

          pageToken = data.nextPageToken || null;
        } while (pageToken);
      }

      indexed.sort((a, b) => a.title.localeCompare(b.title));
      this._setIndex(indexed);
      this.status.connected = true;
      this.status.lastError = null;
      this.status.lastScannedAt = new Date().toISOString();
      this.status.lastScanDurationMs = Date.now() - start;
      this._saveBackup();

      return {
        ok: true,
        count: indexed.length,
        durationMs: this.status.lastScanDurationMs,
      };
    } catch (err) {
      this.status.lastError = err.message;
      return { ok: false, error: err.message };
    } finally {
      this._scanning = false;
    }
  }

  getFileById(fileId) {
    return this.fileById.get(fileId) || null;
  }

  getSeriesBySlug(slug) {
    return this.seriesGroups.get(slug) || null;
  }

  getCounts() {
    const movies = this.files.filter((f) => f.mediaType === 'movie').length;
    const episodes = this.files.filter((f) => f.mediaType === 'series').length;
    const totalBytes = this.files.reduce((sum, f) => sum + (f.size || 0), 0);
    return {
      total: this.files.length,
      movies,
      series: this.seriesGroups.size,
      episodes,
      totalSizeLabel: formatBytes(totalBytes) || '0 MB',
    };
  }

  /**
   * Builds Stremio / Nuvio stream objects in either 'direct' (with Bearer proxyHeaders)
   * or 'proxy' (/stream/proxy/:fileId) mode.
   */
  async buildStreams(matchedFiles, baseUrl) {
    if (!matchedFiles || matchedFiles.length === 0) return [];
    const mode = this.config.streamMode;
    const token = mode === 'direct' ? await this.getAccessToken(false) : null;

    return matchedFiles.map((file) => {
      const tags = [file.quality, file.sizeLabel, ...(file.languageHints || [])]
        .filter(Boolean)
        .join(' · ');
      const shortName = tags ? `⭐ Nuvync\n${tags}` : '⭐ Nuvync';
      const titleLine = tags
        ? `⭐ [GDrive] ${file.name} · ${tags}`
        : `⭐ [GDrive] ${file.name}`;
      const folderLine = file.folderPath ? `\n📁 ${file.folderPath}` : '';

      if (mode === 'proxy' && baseUrl) {
        return {
          name: shortName,
          title: `${titleLine}${folderLine}`,
          url: `${baseUrl.replace(/\/+$/, '')}/stream/proxy/${encodeURIComponent(file.id)}`,
          behaviorHints: {
            notWebReady: false,
            filename: file.name,
            ...(file.size ? { videoSize: file.size } : {}),
            bingeGroup: `nuvync-${file.mediaType}`,
          },
        };
      }

      return {
        name: shortName,
        title: `${titleLine}${folderLine}`,
        url: `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(file.id)}?alt=media`,
        behaviorHints: {
          notWebReady: true,
          proxyHeaders: {
            request: {
              Authorization: `Bearer ${token}`,
            },
          },
          filename: file.name,
          ...(file.size ? { videoSize: file.size } : {}),
          bingeGroup: `nuvync-${file.mediaType}`,
        },
      };
    });
  }

  /**
   * Builds catalog payloads for Nuvync Movies / Nuvync Series.
   */
  getCatalog(type, extra = null) {
    let search = '';
    if (extra) {
      const m = /(?:^|&)search=([^&]+)/i.exec(extra);
      if (m) {
        try {
          search = normalizeTitle(decodeURIComponent(m[1]));
        } catch {
          search = normalizeTitle(m[1]);
        }
      }
    }

    if (type === 'movie') {
      const movies = this.files.filter((f) => f.mediaType === 'movie');
      const filtered = search
        ? movies.filter(
            (f) =>
              f.normalizedTitles.some((t) => t.includes(search)) ||
              normalizeTitle(f.folderPath).includes(search)
          )
        : movies;

      return {
        metas: filtered.map((f) => ({
          id: `nuvync:${f.id}`,
          type: 'movie',
          name: f.year ? `${f.title} (${f.year})` : f.title,
          ...(f.year ? { releaseInfo: String(f.year) } : {}),
          ...(f.thumbnailLink ? { poster: f.thumbnailLink } : {}),
          description: [
            f.folderPath ? `📁 ${f.folderPath}` : null,
            f.quality || null,
            f.sizeLabel || null,
            f.languageHints.length ? f.languageHints.join(', ') : null,
          ]
            .filter(Boolean)
            .join(' · '),
        })),
      };
    }

    if (type === 'series') {
      const groups = [...this.seriesGroups.values()];
      const filtered = search
        ? groups.filter((g) => normalizeTitle(g.name).includes(search))
        : groups;

      return {
        metas: filtered.map((g) => ({
          id: `nuvync_s:${g.slug}`,
          type: 'series',
          name: g.name,
          ...(g.year ? { releaseInfo: String(g.year) } : {}),
          ...(g.poster ? { poster: g.poster } : {}),
          description: `${g.episodes.length} episode${g.episodes.length === 1 ? '' : 's'} in Google Drive`,
        })),
      };
    }

    return { metas: [] };
  }

  /**
   * Builds /meta payloads for items opened from Nuvync catalogs.
   */
  getMeta(type, rawId) {
    if (type === 'movie' && rawId.startsWith('nuvync:')) {
      const file = this.fileById.get(rawId.slice('nuvync:'.length));
      if (!file) return { meta: null };
      return {
        meta: {
          id: rawId,
          type: 'movie',
          name: file.title,
          ...(file.year ? { releaseInfo: String(file.year) } : {}),
          ...(file.thumbnailLink
            ? { poster: file.thumbnailLink, background: file.thumbnailLink }
            : {}),
          description: `Google Drive (${this.rootFolderName}${file.folderPath ? '/' + file.folderPath : ''})\n${file.name}${file.sizeLabel ? ` · ${file.sizeLabel}` : ''}${file.quality ? ` · ${file.quality}` : ''}`,
        },
      };
    }

    if (type === 'series' && rawId.startsWith('nuvync_s:')) {
      const slug = rawId.slice('nuvync_s:'.length);
      const group = this.seriesGroups.get(slug);
      if (!group) return { meta: null };
      return {
        meta: {
          id: rawId,
          type: 'series',
          name: group.name,
          ...(group.year ? { releaseInfo: String(group.year) } : {}),
          ...(group.poster ? { poster: group.poster, background: group.poster } : {}),
          description: `${group.episodes.length} episode${group.episodes.length === 1 ? '' : 's'} indexed from Google Drive`,
          videos: group.episodes.map((ep) => ({
            id: `nuvync_s:${slug}:${ep.season || 1}:${ep.episode || 1}`,
            title: ep.name.replace(VIDEO_EXT_RE, ''),
            season: ep.season || 1,
            episode: ep.episode || 1,
            released: ep.modifiedTime || new Date().toISOString(),
            ...(ep.thumbnailLink ? { thumbnail: ep.thumbnailLink } : {}),
          })),
        },
      };
    }

    return { meta: null };
  }

  /**
   * Streams a file from Google Drive with full HTTP Range (206 Partial Content) support.
   * Strictly restricted to fileIds indexed inside the configured root folder.
   */
  async proxyStream(req, res, fileId) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Range, Content-Type, Accept');
    res.setHeader(
      'Access-Control-Expose-Headers',
      'Content-Range, Content-Length, Accept-Ranges, Content-Type'
    );

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const file = this.fileById.get(fileId);
    if (!file) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'File not found in indexed Google Drive folder' }));
      return;
    }

    const controller = new AbortController();
    req.on('close', () => controller.abort());

    const upstreamUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`;
    const fetchRange = async (token) => {
      const headers = { Authorization: `Bearer ${token}` };
      if (req.headers.range) headers.Range = req.headers.range;
      return fetch(upstreamUrl, {
        method: req.method === 'HEAD' ? 'HEAD' : 'GET',
        headers,
        signal: controller.signal,
      });
    };

    try {
      let token = await this.getAccessToken(false);
      let upstream = await fetchRange(token);
      if (upstream.status === 401) {
        token = await this.getAccessToken(true);
        upstream = await fetchRange(token);
      }

      const headers = {
        'Content-Type': upstream.headers.get('content-type') || file.mimeType || 'video/mp4',
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'private, no-store',
      };
      const cl = upstream.headers.get('content-length');
      const cr = upstream.headers.get('content-range');
      if (cl) headers['Content-Length'] = cl;
      if (cr) headers['Content-Range'] = cr;

      res.writeHead(upstream.status, headers);

      if (req.method === 'HEAD' || !upstream.body) {
        res.end();
        return;
      }

      const stream = Readable.fromWeb(upstream.body);
      stream.on('error', () => {
        if (!res.writableEnded) res.end();
      });
      stream.pipe(res);
    } catch (err) {
      if (err?.name === 'AbortError') return;
      console.error('[Nuvync Proxy] Error:', err.message);
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Upstream Google Drive stream error' }));
      }
    }
  }

  getSafeSummary() {
    return {
      configured: this.isConfigured(),
      connected: this.status.connected,
      scanning: this._scanning,
      rootFolderName: this.rootFolderName,
      streamMode: this.config.streamMode,
      scanIntervalMin: this.config.scanIntervalMin,
      lastScannedAt: this.status.lastScannedAt,
      lastScanDurationMs: this.status.lastScanDurationMs,
      lastError: this.status.lastError,
      counts: this.getCounts(),
      files: this.files.map((f) => ({
        id: f.id,
        name: f.name,
        title: f.title,
        mediaType: f.mediaType,
        year: f.year,
        season: f.season,
        episode: f.episode,
        quality: f.quality,
        sizeLabel: f.sizeLabel,
        folderPath: f.folderPath,
      })),
    };
  }

  destroy() {
    this.stopScheduler();
  }
}
