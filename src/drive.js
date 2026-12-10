import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import {
  VIDEO_EXT_RE,
  formatBytes,
  normalizeTitle,
  parseVideoEntry,
  slugify,
  stripAccents,
} from './parser.js';
import { probeDriveVideoDimensions } from './probe.js';
import { organizeDriveEntries } from './organizer.js';

export class GoogleDriveIndex {
  constructor(config, metaCache = null) {
    this.config = config;
    this.metaCache = metaCache;
    this.rootFolderName = config.gdrive.rootFolderName;
    this.indexFilePath = config.indexFilePath;

    this.files = [];
    this.fileById = new Map();
    this.seriesGroups = new Map();

    this._accessToken = null;
    this._tokenExpiresAt = 0;
    this._refreshPromise = null;
    this._hasWriteScope = null;
    this._warnedReadOnly = false;
    this._scanning = false;
    this._scanPromise = null;
    this._scanTimer = null;

    this.status = {
      configured: this.isConfigured(),
      connected: false,
      rootFolderId: null,
      lastScannedAt: null,
      lastScanDurationMs: null,
      lastError: null,
      organizer: {
        enabled: Boolean(config.autoOrganize),
        hasWriteScope: null,
        needsWriteScope: false,
        lastRunAt: null,
        checkedCount: 0,
        organizedCount: 0,
        renamedCount: 0,
        movedCount: 0,
        skippedReason: null,
        recentActions: [],
      },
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

  /**
   * Checks whether the active OAuth2 token grants full Drive write access (`.../auth/drive`).
   */
  async checkWriteScope(force = false) {
    if (!force && this._hasWriteScope !== null) return this._hasWriteScope;
    try {
      const token = await this.getAccessToken(false);
      const res = await fetch(
        `https://www.googleapis.com/oauth2/v3/tokeninfo?access_token=${encodeURIComponent(token)}`,
        { signal: AbortSignal.timeout(8_000) }
      );
      if (!res.ok) return false;
      const info = await res.json().catch(() => ({}));
      const scopes = String(info.scope || '')
        .split(/\s+/)
        .filter(Boolean);
      this._hasWriteScope = scopes.includes('https://www.googleapis.com/auth/drive');
      return this._hasWriteScope;
    } catch {
      return false;
    }
  }

  async _apiRequest(method, apiPath, params = {}, bodyObj = null) {
    const token = await this.getAccessToken(false);
    const url = new URL(`https://www.googleapis.com/drive/v3/${apiPath}`);
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    }

    const doFetch = (tok) => {
      const headers = { Authorization: `Bearer ${tok}`, Accept: 'application/json' };
      const init = { method, headers, signal: AbortSignal.timeout(12_000) };
      if (bodyObj !== null) {
        headers['Content-Type'] = 'application/json; charset=utf-8';
        init.body = JSON.stringify(bodyObj);
      }
      return fetch(url.href, init);
    };

    let res = await doFetch(token);
    if (res.status === 401) {
      const freshToken = await this.getAccessToken(true);
      res = await doFetch(freshToken);
    }

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = data?.error?.message || `Google Drive API HTTP ${res.status}`;
      const err = new Error(msg);
      if (
        res.status === 403 &&
        /insufficient|permission|scope/i.test(msg)
      ) {
        err.code = 'INSUFFICIENT_PERMISSIONS';
        this._hasWriteScope = false;
      }
      throw err;
    }
    return data;
  }

  async _apiJson(apiPath, params = {}) {
    return this._apiRequest('GET', apiPath, params, null);
  }

  async _createFolder(parentId, name) {
    return this._apiRequest(
      'POST',
      'files',
      { fields: 'id,name,parents' },
      {
        name,
        mimeType: 'application/vnd.google-apps.folder',
        parents: [parentId],
      }
    );
  }

  async _moveAndRenameFile(fileId, newName, currentParentId, targetParentId) {
    const params = { fields: 'id,name,parents' };
    if (targetParentId && currentParentId && targetParentId !== currentParentId) {
      params.addParents = targetParentId;
      params.removeParents = currentParentId;
    }
    return this._apiRequest('PATCH', `files/${encodeURIComponent(fileId)}`, params, {
      name: newName,
    });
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
   * Waits for an in-flight initial scan when the index is still empty (e.g. cold start on Render).
   */
  async ensureReady(timeoutMs = 15_000) {
    if (this.files.length > 0 || !this.isConfigured()) return;
    const p = this._scanPromise || this.scan();
    await Promise.race([
      p.catch(() => null),
      new Promise((resolve) => setTimeout(resolve, timeoutMs)),
    ]);
  }

  /**
   * Exclusively scans the configured root folder (e.g. "nuvio") and all its subfolders.
   * Probes video dimensions when missing and runs automatic Spanish organization if enabled.
   */
  async scan() {
    if (!this.isConfigured()) {
      this.status.configured = false;
      this.status.connected = false;
      this.status.lastError = 'Missing Google Drive credentials in .env';
      return { ok: false, error: this.status.lastError };
    }
    if (this._scanPromise) {
      return this._scanPromise;
    }

    this._scanning = true;
    const runScan = async () => {
    const start = Date.now();
    const previousById = new Map(this.files.map((f) => [f.id, f]));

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
      const folderChildrenMap = new Map();
      const rawEntries = [];

      while (queue.length > 0) {
        const current = queue.shift();
        if (current.depth > 20) continue;

        let childrenMap = folderChildrenMap.get(current.id);
        if (!childrenMap) {
          childrenMap = new Map();
          folderChildrenMap.set(current.id, childrenMap);
        }

        let pageToken = null;
        do {
          const data = await this._apiJson('files', {
            q: `'${current.id}' in parents and trashed = false`,
            fields:
              'nextPageToken,files(id,name,mimeType,size,modifiedTime,videoMediaMetadata,thumbnailLink,parents)',
            pageSize: 200,
            pageToken,
          });

          for (const item of data.files || []) {
            if (item.mimeType === 'application/vnd.google-apps.folder') {
              const normFolder = stripAccents(item.name).toLowerCase().trim();
              if (!childrenMap.has(normFolder)) {
                childrenMap.set(normFolder, { id: item.id, name: item.name });
              }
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

            // Fill missing video dimensions from cached probe or tiny binary Range probe
            const hasMetaDims =
              Number(item.videoMediaMetadata?.width) > 0 &&
              Number(item.videoMediaMetadata?.height) > 0;
            if (!hasMetaDims) {
              const prev = previousById.get(item.id);
              if (
                prev?.videoWidth &&
                prev?.videoHeight &&
                prev?.modifiedTime === (item.modifiedTime || null)
              ) {
                item.videoMediaMetadata = { width: prev.videoWidth, height: prev.videoHeight };
              } else {
                const probed = await probeDriveVideoDimensions(item, (force) =>
                  this.getAccessToken(force)
                );
                if (probed) {
                  item.videoMediaMetadata = probed;
                }
              }
            }

            const parentId = Array.isArray(item.parents) && item.parents[0] ? item.parents[0] : current.id;
            rawEntries.push({
              item,
              parentId,
              pathParts: current.pathParts,
              parsed: parseVideoEntry(item, current.pathParts),
              organizedSig: null,
            });
          }

          pageToken = data.nextPageToken || null;
        } while (pageToken);
      }

      // Run automatic Spanish renamer & folder organizer
      this.status.organizer = await organizeDriveEntries({
        drive: this,
        rootFolderId: rootFolder.id,
        rawEntries,
        folderChildrenMap,
        previousById,
        metaCache: this.metaCache,
        config: this.config,
      });

      const indexed = rawEntries.map((e) => ({
        ...e.parsed,
        ...(e.organizedSig ? { organizedSig: e.organizedSig } : {}),
      }));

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
        organizer: this.status.organizer,
      };
    } catch (err) {
      this.status.lastError = err.message;
      return { ok: false, error: err.message };
    } finally {
      this._scanning = false;
      this._scanPromise = null;
    }
    };

    this._scanPromise = runScan();
    return this._scanPromise;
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
   * Always displays BOTH quality and file size tags prominently.
   */
  async buildStreams(matchedFiles, baseUrl) {
    if (!matchedFiles || matchedFiles.length === 0) return [];
    const mode = this.config.streamMode;
    const token = mode === 'direct' ? await this.getAccessToken(false) : null;

    return matchedFiles.map((file) => {
      const quality = file.quality || 'HD';
      const sizeLabel = file.sizeLabel || formatBytes(file.size) || '';
      const langHints = Array.isArray(file.languageHints) ? file.languageHints : [];

      const badgeParts = [quality, sizeLabel, ...langHints].filter(Boolean);
      const shortName = `⭐ Nuvync\n${badgeParts.join(' · ')}`;

      const detailParts = [
        `🎬 ${quality}`,
        sizeLabel ? `💾 ${sizeLabel}` : null,
        ...langHints.map((l) => `🌐 ${l}`),
      ].filter(Boolean);
      const folderLine = file.folderPath ? `\n📁 ${file.folderPath}` : '';
      const title = `⭐ [GDrive] ${file.name}\n${detailParts.join(' · ')}${folderLine}`;

      const safeFilename = VIDEO_EXT_RE.test(file.name || '')
        ? file.name
        : `${file.name || 'video'}.mp4`;

      if (mode === 'proxy' && baseUrl) {
        return {
          name: shortName,
          title,
          url: `${baseUrl.replace(/\/+$/, '')}/stream/proxy/${encodeURIComponent(file.id)}`,
          behaviorHints: {
            notWebReady: false,
            filename: safeFilename,
            ...(file.size ? { videoSize: file.size } : {}),
            bingeGroup: `nuvync-${file.mediaType}`,
          },
        };
      }

      return {
        name: shortName,
        title,
        url: `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(file.id)}?alt=media`,
        behaviorHints: {
          notWebReady: true,
          proxyHeaders: {
            request: {
              Authorization: `Bearer ${token}`,
            },
          },
          filename: safeFilename,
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
            `🎬 ${f.quality || 'HD'}`,
            f.sizeLabel ? `💾 ${f.sizeLabel}` : null,
            f.languageHints?.length ? f.languageHints.join(', ') : null,
            f.folderPath ? `📁 ${f.folderPath}` : null,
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
      const quality = file.quality || 'HD';
      return {
        meta: {
          id: rawId,
          type: 'movie',
          name: file.title,
          ...(file.year ? { releaseInfo: String(file.year) } : {}),
          ...(file.thumbnailLink
            ? { poster: file.thumbnailLink, background: file.thumbnailLink }
            : {}),
          description: `Google Drive (${this.rootFolderName}${file.folderPath ? '/' + file.folderPath : ''})\n${file.name}\n🎬 ${quality}${file.sizeLabel ? ` · 💾 ${file.sizeLabel}` : ''}`,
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
   * Sends the full requested Content-Length to the player (100% compatible with ExoPlayer/VLC/MPV
   * and MP4 files whose `moov` atom is at the end), while internally fetching from Google Drive
   * in seamless 32 MB upstream chunks so OAuth2 tokens auto-refresh mid-movie and transient
   * upstream hiccups recover transparently without ever cutting playback.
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

    await this.ensureReady();
    const file = this.fileById.get(fileId);
    if (!file) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'File not found in indexed Google Drive folder' }));
      return;
    }

    const totalSize = Number(file.size) || 0;
    const contentType = file.mimeType || 'video/mp4';

    // Parse client Range header (RFC 7233)
    let isPartial = false;
    let start = 0;
    let end = totalSize > 0 ? totalSize - 1 : -1;

    if (req.headers.range && totalSize > 0) {
      const m = /^bytes=(\d*)-(\d*)$/i.exec(String(req.headers.range).trim());
      if (!m || (!m[1] && !m[2])) {
        res.writeHead(416, { 'Content-Range': `bytes */${totalSize}` });
        res.end();
        return;
      }
      if (m[1] === '') {
        // Suffix range: bytes=-N
        const suffix = Number(m[2]);
        start = Math.max(0, totalSize - suffix);
        end = totalSize - 1;
      } else {
        start = Number(m[1]);
        end = m[2] ? Math.min(Number(m[2]), totalSize - 1) : totalSize - 1;
      }
      if (start >= totalSize || start > end) {
        res.writeHead(416, { 'Content-Range': `bytes */${totalSize}` });
        res.end();
        return;
      }
      isPartial = true;
    }

    // Fast path for HEAD when file size is known
    if (req.method === 'HEAD' && totalSize > 0) {
      const headers = {
        'Content-Type': contentType,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'private, no-store',
        'Content-Length': String(end - start + 1),
      };
      if (isPartial) {
        headers['Content-Range'] = `bytes ${start}-${end}/${totalSize}`;
      }
      res.writeHead(isPartial ? 206 : 200, headers);
      res.end();
      return;
    }

    let aborted = false;
    let activeController = null;
    res.on('close', () => {
      if (!res.writableEnded) {
        aborted = true;
        if (activeController) activeController.abort();
      }
    });

    const upstreamUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`;
    const UPSTREAM_CHUNK_BYTES = 32 * 1024 * 1024; // 32 MB per internal Drive request

    const fetchChunk = async (chunkStart, chunkEnd) => {
      const doFetch = async (forceRefresh) => {
        const token = await this.getAccessToken(forceRefresh);
        activeController = new AbortController();
        const headers = { Authorization: `Bearer ${token}` };
        if (chunkEnd >= chunkStart) {
          headers.Range = `bytes=${chunkStart}-${chunkEnd}`;
        }
        return fetch(upstreamUrl, {
          method: req.method === 'HEAD' ? 'HEAD' : 'GET',
          headers,
          signal: activeController.signal,
        });
      };

      let upstream = await doFetch(false);
      if (upstream.status === 401) {
        upstream = await doFetch(true);
      } else if (upstream.status >= 500 && upstream.status < 600) {
        await new Promise((r) => setTimeout(r, 400));
        if (aborted) return null;
        upstream = await doFetch(false);
      }
      return upstream;
    };

    try {
      // Unknown total size fallback: direct single passthrough
      if (totalSize <= 0) {
        const upstream = await fetchChunk(0, -1);
        if (!upstream || aborted) return;
        const headers = {
          'Content-Type': upstream.headers.get('content-type') || contentType,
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
        return;
      }

      // Stream internally in 32 MB Drive chunks while presenting ONE continuous response to the player
      let cursor = start;
      let headersSentToClient = false;

      while (cursor <= end && !aborted) {
        const chunkEnd = Math.min(end, cursor + UPSTREAM_CHUNK_BYTES - 1);
        let upstream = null;
        let retries = 0;

        while (retries < 2 && !aborted) {
          try {
            upstream = await fetchChunk(cursor, chunkEnd);
            break;
          } catch (err) {
            if (aborted || err?.name === 'AbortError') return;
            retries++;
            if (retries >= 2) throw err;
            await new Promise((r) => setTimeout(r, 400));
          }
        }

        if (!upstream || aborted) return;

        if (upstream.status >= 400) {
          const errBody = await upstream.text().catch(() => '');
          console.error(
            `[Nuvync Proxy] Upstream HTTP ${upstream.status} for "${file.name}" (${fileId}) at ${cursor}-${chunkEnd}: ${errBody.slice(0, 200)}`
          );
          if (!headersSentToClient && !res.headersSent) {
            res.writeHead(upstream.status, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ error: `Google Drive HTTP ${upstream.status}` }));
          } else if (!res.writableEnded) {
            res.end();
          }
          return;
        }

        if (!headersSentToClient) {
          const headers = {
            'Content-Type': upstream.headers.get('content-type') || contentType,
            'Accept-Ranges': 'bytes',
            'Cache-Control': 'private, no-store',
            'Content-Length': String(end - start + 1),
          };
          if (isPartial) {
            headers['Content-Range'] = `bytes ${start}-${end}/${totalSize}`;
          }
          res.writeHead(isPartial ? 206 : 200, headers);
          headersSentToClient = true;
        }

        if (!upstream.body) break;

        const reader = upstream.body.getReader();
        try {
          while (!aborted) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value || value.byteLength === 0) continue;

            // Never exceed requested `end`
            const remaining = end - cursor + 1;
            const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
            cursor += slice.byteLength;

            if (!res.write(slice)) {
              await new Promise((resolve) => {
                const onDone = () => {
                  res.off('drain', onDone);
                  res.off('close', onDone);
                  resolve();
                };
                res.once('drain', onDone);
                res.once('close', onDone);
              });
            }
            if (cursor > end) break;
          }
        } finally {
          reader.releaseLock();
        }
      }

      if (!aborted && !res.writableEnded) {
        res.end();
      }
    } catch (err) {
      if (aborted || err?.name === 'AbortError') return;
      console.error(`[Nuvync Proxy] Error for "${file.name}":`, err.message);
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Upstream Google Drive stream error' }));
      } else if (!res.writableEnded) {
        res.end();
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
      autoOrganize: this.config.autoOrganize,
      organizeLanguage: this.config.organizeLanguage,
      organizer: this.status.organizer,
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
        quality: f.quality || 'HD',
        videoWidth: f.videoWidth || null,
        videoHeight: f.videoHeight || null,
        sizeLabel: f.sizeLabel,
        folderPath: f.folderPath,
      })),
    };
  }

  destroy() {
    this.stopScheduler();
  }
}
