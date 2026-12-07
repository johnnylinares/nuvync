import { normalizeTitle } from './parser.js';
import { titleSimilarity } from './matcher.js';

const CINEMETA_BASE = 'https://v3-cinemeta.strem.io/meta';
const TMDB_ADDON_BASE = 'https://tmdb.elfhosted.com';
const IMDB_SUGGEST_BASE = 'https://v3.sg.media-imdb.com/suggestion/x';
const JUSTWATCH_GRAPHQL = 'https://apis.justwatch.com/graphql';

function extractYearFromString(val) {
  const m = String(val || '').match(/(19|20)\d{2}/);
  return m ? Number(m[0]) : null;
}

async function fetchTmdbAddonMeta(stremioType, imdbId, language) {
  const cfg = encodeURIComponent(JSON.stringify({ language }));
  const url = `${TMDB_ADDON_BASE}/${cfg}/meta/${stremioType}/${encodeURIComponent(imdbId)}.json`;
  const res = await fetch(url, {
    headers: { Accept: 'application/json', 'User-Agent': 'Nuvync/1.1' },
    signal: AbortSignal.timeout(4500),
  });
  if (!res.ok) return null;
  const json = await res.json().catch(() => null);
  return json?.meta || null;
}

async function fetchTmdbOfficialMeta(stremioType, tmdbId, language, apiKey) {
  if (!apiKey || !tmdbId) return null;
  const tmdbType = stremioType === 'movie' ? 'movie' : 'tv';
  const url = `https://api.themoviedb.org/3/${tmdbType}/${encodeURIComponent(tmdbId)}?api_key=${encodeURIComponent(apiKey)}&language=${encodeURIComponent(language)}`;
  const res = await fetch(url, {
    headers: { Accept: 'application/json', 'User-Agent': 'Nuvync/1.1' },
    signal: AbortSignal.timeout(3500),
  });
  if (!res.ok) return null;
  const json = await res.json().catch(() => null);
  if (!json) return null;
  return {
    name: json.title || json.name || null,
    releaseInfo: json.release_date || json.first_air_date || null,
  };
}

/**
 * Resolves original, English, and localized Spanish titles + year (+ Spanish episode names for series)
 * for an IMDb ID. Uses Cinemeta + public TMDB metadata (and optional TMDB_API_KEY) with LRU cache.
 */
export async function resolveMetadataByImdb(stremioType, imdbId, cache, options = {}) {
  const preferredLang = options.language || 'es-MX';
  const secondaryLang = preferredLang === 'es-ES' ? 'es-MX' : 'es-ES';
  const tmdbApiKey = options.tmdbApiKey || '';

  const cacheKey = `meta:${stremioType}:${imdbId}:${preferredLang}`;
  const cached = cache?.get(cacheKey);
  if (cached) return cached;

  const cinemetaType = stremioType === 'movie' ? 'movie' : 'series';

  const [cmRes, prefAddon, secAddon] = await Promise.allSettled([
    fetch(`${CINEMETA_BASE}/${cinemetaType}/${encodeURIComponent(imdbId)}.json`, {
      headers: { Accept: 'application/json', 'User-Agent': 'Nuvync/1.1' },
      signal: AbortSignal.timeout(4000),
    }).then((r) => (r.ok ? r.json() : null)),
    fetchTmdbAddonMeta(cinemetaType, imdbId, preferredLang),
    fetchTmdbAddonMeta(cinemetaType, imdbId, secondaryLang),
  ]);

  const cmMeta = cmRes.status === 'fulfilled' ? cmRes.value?.meta || null : null;
  const prefMeta = prefAddon.status === 'fulfilled' ? prefAddon.value : null;
  const secMeta = secAddon.status === 'fulfilled' ? secAddon.value : null;

  if (!cmMeta?.name && !prefMeta?.name && !secMeta?.name) return null;

  // Optional direct TMDB API lookup if user configured TMDB_API_KEY
  let officialPref = null;
  let officialSec = null;
  const tmdbId = cmMeta?.moviedb_id ? String(cmMeta.moviedb_id) : null;
  if (tmdbApiKey && tmdbId) {
    const [o1, o2] = await Promise.allSettled([
      fetchTmdbOfficialMeta(cinemetaType, tmdbId, preferredLang, tmdbApiKey),
      fetchTmdbOfficialMeta(cinemetaType, tmdbId, secondaryLang, tmdbApiKey),
    ]);
    officialPref = o1.status === 'fulfilled' ? o1.value : null;
    officialSec = o2.status === 'fulfilled' ? o2.value : null;
  }

  const titles = new Set();
  const addTitle = (t) => {
    if (typeof t === 'string' && t.trim()) titles.add(t.trim());
  };

  const preferredTitle = officialPref?.name || prefMeta?.name || null;
  const secondaryTitle = officialSec?.name || secMeta?.name || null;
  const englishTitle = cmMeta?.name || null;

  addTitle(preferredTitle);
  addTitle(secondaryTitle);
  addTitle(englishTitle);

  if (Array.isArray(cmMeta?.aliases)) {
    for (const alias of cmMeta.aliases) addTitle(alias);
  }

  const year =
    extractYearFromString(officialPref?.releaseInfo) ||
    extractYearFromString(prefMeta?.releaseInfo || prefMeta?.year) ||
    extractYearFromString(cmMeta?.releaseInfo || cmMeta?.year) ||
    extractYearFromString(secMeta?.releaseInfo || secMeta?.year) ||
    null;

  // Map Spanish episode titles for series: "season:episode" -> Spanish episode name
  const episodes = {};
  if (cinemetaType === 'series') {
    const sources = [cmMeta?.videos, secMeta?.videos, prefMeta?.videos];
    for (const list of sources) {
      if (!Array.isArray(list)) continue;
      for (const v of list) {
        const s = Number(v.season);
        const e = Number(v.episode);
        const epName = String(v.name || v.title || '').trim();
        if (s > 0 && e > 0 && epName && !/^episode\s+\d+$/i.test(epName)) {
          episodes[`${s}:${e}`] = epName;
        }
      }
    }
  }

  const result = {
    imdbId,
    tmdbId,
    englishTitle: englishTitle || preferredTitle || secondaryTitle,
    spanishTitle: preferredTitle || secondaryTitle || englishTitle,
    preferredTitle,
    secondaryTitle,
    titles: [...titles],
    normalizedTitles: [...new Set([...titles].map(normalizeTitle).filter(Boolean))],
    year,
    episodes,
  };

  cache?.set(cacheKey, result, 24 * 3600);
  return result;
}

async function searchImdbSuggestions(query, mediaType) {
  const cleaned = String(query || '').trim();
  if (!cleaned) return [];

  const res = await fetch(`${IMDB_SUGGEST_BASE}/${encodeURIComponent(cleaned)}.json`, {
    headers: { Accept: 'application/json', 'User-Agent': 'Nuvync/1.1' },
    signal: AbortSignal.timeout(4000),
  }).catch(() => null);
  if (!res || !res.ok) return [];

  const json = await res.json().catch(() => null);
  const items = Array.isArray(json?.d) ? json.d : [];
  const allowedQids =
    mediaType === 'series'
      ? new Set(['tvSeries', 'tvMiniSeries'])
      : new Set(['movie', 'tvMovie']);

  return items
    .filter((x) => /^tt\d+$/.test(String(x?.id || '')) && allowedQids.has(x?.qid))
    .slice(0, 5)
    .map((x) => ({
      imdbId: x.id,
      title: x.l || '',
      year: Number(x.y) || null,
      source: 'imdb',
    }));
}

async function searchJustWatchSpanish(query, mediaType, language = 'es-MX') {
  const country = language === 'es-ES' ? 'ES' : 'MX';
  const objectTypes = mediaType === 'series' ? ['SHOW'] : ['MOVIE'];
  const body = {
    operationName: 'GetSearchTitles',
    variables: {
      searchTitlesFilter: { searchQuery: query, objectTypes },
      country,
      language: 'es',
      first: 5,
    },
    query:
      'query GetSearchTitles($searchTitlesFilter: TitleFilter, $country: Country!, $language: Language!, $first: Int!) { popularTitles(country: $country, filter: $searchTitlesFilter, first: $first) { edges { node { objectType content(country: $country, language: $language) { title originalReleaseYear externalIds { imdbId tmdbId } } } } } }',
  };

  const res = await fetch(JUSTWATCH_GRAPHQL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': 'Nuvync/1.1' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(4000),
  }).catch(() => null);
  if (!res || !res.ok) return [];

  const json = await res.json().catch(() => null);
  const edges = json?.data?.popularTitles?.edges || [];
  return edges
    .map((e) => e?.node?.content)
    .filter((c) => c?.title && /^tt\d+$/.test(String(c?.externalIds?.imdbId || '')))
    .map((c) => ({
      imdbId: c.externalIds.imdbId,
      title: c.title,
      year: Number(c.originalReleaseYear) || null,
      source: 'justwatch',
    }));
}

/**
 * Resolves a raw movie/series query (in English OR Spanish) into verified official Spanish metadata.
 * Compares the query against bilingual (EN + es-MX + es-ES) titles of top candidates to avoid mismatches.
 */
export async function searchSpanishMetadata(rawQuery, mediaType, year = null, cache = null, options = {}) {
  const queryNorm = normalizeTitle(rawQuery);
  if (!queryNorm || queryNorm.length < 2) return null;

  const language = options.language || 'es-MX';
  const cacheKey = `search:${mediaType}:${queryNorm}:${year || ''}:${language}`;
  const cached = cache?.get(cacheKey);
  if (cached !== null && cached !== undefined) return cached || null;

  // Query IMDb + JustWatch (Spanish) in parallel for maximum bilingual recall
  const [imdbCandidates, jwCandidates] = await Promise.all([
    searchImdbSuggestions(rawQuery, mediaType),
    searchJustWatchSpanish(rawQuery, mediaType, language),
  ]);

  // Deduplicate candidate IMDb IDs, preserving top order
  const candidateMap = new Map();
  for (const c of [...jwCandidates, ...imdbCandidates]) {
    if (!candidateMap.has(c.imdbId)) {
      candidateMap.set(c.imdbId, c);
    }
  }
  const topCandidates = [...candidateMap.values()].slice(0, 4);
  if (topCandidates.length === 0) {
    cache?.set(cacheKey, false, 6 * 3600);
    return null;
  }

  // Fetch full bilingual metadata for each candidate in parallel so Spanish queries match Spanish titles
  const resolvedList = await Promise.all(
    topCandidates.map(async (c) => {
      const meta = await resolveMetadataByImdb(mediaType, c.imdbId, cache, options);
      if (!meta) return null;
      const allNorms = new Set(meta.normalizedTitles);
      const candNorm = normalizeTitle(c.title);
      if (candNorm) allNorms.add(candNorm);

      let bestSim = 0;
      for (const norm of allNorms) {
        const sim = titleSimilarity(queryNorm, norm);
        if (sim > bestSim) bestSim = sim;
      }

      // Year check
      const metaYear = meta.year || c.year || null;
      if (year && metaYear && Math.abs(year - metaYear) > 1) {
        return null;
      }
      const yearBonus = year && metaYear && Math.abs(year - metaYear) <= 1 ? 10 : 0;

      // Slight boost when JustWatch Spanish title matches directly
      const jwBonus = c.source === 'justwatch' && titleSimilarity(queryNorm, candNorm) >= 90 ? 4 : 0;

      return {
        meta,
        score: bestSim + yearBonus + jwBonus,
        bestSim,
      };
    })
  );

  const valid = resolvedList.filter(Boolean).sort((a, b) => b.score - a.score);
  const winner = valid[0];

  // Require high confidence so personal / unrecognized videos are never falsely renamed
  if (!winner || winner.bestSim < 75) {
    cache?.set(cacheKey, false, 6 * 3600);
    return null;
  }

  cache?.set(cacheKey, winner.meta, 24 * 3600);
  return winner.meta;
}
