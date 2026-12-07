import { normalizeTitle } from './parser.js';

const CINEMETA_BASE = 'https://v3-cinemeta.strem.io/meta';

/**
 * Resolves original, English, and localized Spanish titles + year for an IMDb ID.
 * Uses Cinemeta + TMDB public localized page titles (no TMDB API key required) with LRU cache.
 */
export async function resolveMetadataByImdb(stremioType, imdbId, cache) {
  const cacheKey = `meta:${stremioType}:${imdbId}`;
  const cached = cache?.get(cacheKey);
  if (cached) return cached;

  const cinemetaType = stremioType === 'movie' ? 'movie' : 'series';
  const res = await fetch(`${CINEMETA_BASE}/${cinemetaType}/${encodeURIComponent(imdbId)}.json`, {
    headers: { Accept: 'application/json', 'User-Agent': 'Nuvync/1.0' },
    signal: AbortSignal.timeout(3500),
  });
  if (!res.ok) return null;

  const json = await res.json().catch(() => null);
  const meta = json?.meta;
  if (!meta?.name) return null;

  const titles = new Set([meta.name]);
  if (Array.isArray(meta.aliases)) {
    for (const alias of meta.aliases) {
      if (typeof alias === 'string' && alias.trim()) titles.add(alias.trim());
    }
  }

  const yearMatch = String(meta.releaseInfo || meta.year || '').match(/(19|20)\d{2}/);
  const year = yearMatch ? Number(yearMatch[0]) : null;

  // Fetch Spanish (es-MX and es-ES) localized titles in parallel for bilingual library matching
  if (meta.moviedb_id) {
    const tmdbType = stremioType === 'movie' ? 'movie' : 'tv';
    await Promise.allSettled(
      ['es-MX', 'es-ES'].map(async (lang) => {
        const tRes = await fetch(
          `https://www.themoviedb.org/${tmdbType}/${encodeURIComponent(meta.moviedb_id)}?language=${lang}`,
          {
            headers: { 'Accept-Language': `${lang},es;q=0.9` },
            signal: AbortSignal.timeout(2500),
          }
        );
        if (!tRes.ok) return;
        const html = await tRes.text();
        const match = /<title>([^<]+)<\/title>/i.exec(html);
        if (!match) return;
        const cleaned = match[1]
          .replace(/\s*[—–-]\s*The Movie Database.*$/i, '')
          .replace(/\s*\(\d{4}(?:-\d{4})?\)\s*$/, '')
          .trim();
        if (cleaned) titles.add(cleaned);
      })
    );
  }

  const result = {
    imdbId,
    tmdbId: meta.moviedb_id ? String(meta.moviedb_id) : null,
    titles: [...titles],
    normalizedTitles: [...new Set([...titles].map(normalizeTitle).filter(Boolean))],
    year,
  };

  cache?.set(cacheKey, result, 24 * 3600);
  return result;
}
