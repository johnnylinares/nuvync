export const VIDEO_EXT_RE = /\.(mkv|mp4|avi|mov|webm|m4v)$/i;

const GENERIC_FILENAMES = new Set([
  'pelicula', 'movie', 'video', 'film', 'file', 'archivo',
  'capitulo', 'episodio', 'episode', 'part', 'parte',
]);

const GENERIC_CATEGORY_FOLDERS = new Set([
  'peliculas', 'pelicula', 'movies', 'movie', 'cine', 'series', 'serie', 'tv', 'tv shows',
  'anime', 'animes', '4k', '1080p', 'hd', 'latino', 'espanol', 'ingles', 'subtituladas',
  'accion', 'comedia', 'drama', 'terror', 'ciencia ficcion', 'animacion', 'documentales',
]);

const RELEASE_NOISE_RE = /\b(2160p|1080p|720p|480p|360p|4k|uhd|fhd|hd|hdr10\+?|hdr|dv|dolby\s*vision|remux|bluray|blu-ray|bdrip|brrip|web-dl|webdl|webrip|web|hdrip|dvdrip|cam|hdcam|ts|telesync|x264|x265|h\.?264|h\.?265|hevc|av1|xvid|divx|10bit|8bit|aac|ac3|eac3|ddp\d*(?:\.\d)?|dd5\.1|dts(?:-hd)?|truehd|atmos|flac|mp3|latino|lat|castellano|espanol|esp|spanish|dual(?:\s*audio)?|multi|subtitulado|sub|subs|eng|english|ingles|vose|proper|repack|extended|unrated|directors?\s*cut|yify|yts|rarbg|amzn|nf|netflix|dsnp|hmax|atvp)\b/gi;

export function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n <= 0) return '';
  const gb = n / (1024 ** 3);
  if (gb >= 1) return `${gb.toFixed(gb >= 10 ? 1 : 2)} GB`;
  const mb = n / (1024 ** 2);
  if (mb >= 1) return `${Math.round(mb)} MB`;
  return `${Math.round(n / 1024)} KB`;
}

export function stripAccents(str) {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

export function normalizeTitle(raw) {
  if (!raw) return '';
  let s = stripAccents(raw).toLowerCase();
  s = s.replace(VIDEO_EXT_RE, '');
  s = s.replace(/\[[^\]]*\]|\{[^}]*\}/g, ' ');
  s = s.replace(/\((?:19|20)\d{2}\)/g, ' ');
  s = s.replace(/\bs\d{1,2}[\s._-]*e\d{1,3}\b.*$/i, ' ');
  s = s.replace(/\b\d{1,2}x\d{1,3}\b.*$/i, ' ');
  s = s.replace(/\b(?:temporada|season)\s*\d{1,2}\b.*$/i, ' ');
  s = s.replace(/[._:/\\|–—-]+/g, ' ');
  s = s.replace(RELEASE_NOISE_RE, ' ');
  s = s.replace(/\b(?:19\d{2}|20[0-3]\d)\b/g, ' ');
  s = s.replace(/[^a-z0-9\s]/g, ' ');
  return s.replace(/\s+/g, ' ').trim();
}

export function slugify(str) {
  return normalizeTitle(str).replace(/\s+/g, '-').slice(0, 64) || 'series';
}

function cleanDisplayTitle(raw) {
  if (!raw) return '';
  let s = String(raw).replace(VIDEO_EXT_RE, '');
  s = s.replace(/\[[^\]]*\]|\{[^}]*\}/g, ' ');
  s = s.replace(/\((?:19|20)\d{2}\)/g, ' ');
  s = s.replace(/\bs\d{1,2}[\s._-]*e\d{1,3}\b.*$/i, ' ');
  s = s.replace(/\b\d{1,2}x\d{1,3}\b.*$/i, ' ');
  s = s.replace(/[._]+/g, ' ');
  s = s.replace(RELEASE_NOISE_RE, ' ');
  s = s.replace(/\b(?:19\d{2}|20[0-3]\d)\b/g, ' ');
  s = s.replace(/\s*[-–—|:]\s*$/, '');
  return s.replace(/\s+/g, ' ').trim();
}

function extractYear(text) {
  if (!text) return null;
  const paren = text.match(/\(((?:19|20)\d{2})\)/);
  if (paren) {
    const y = Number(paren[1]);
    if (y >= 1920 && y <= 2035) return y;
  }
  const matches = [...text.matchAll(/\b((?:19\d{2}|20[0-3]\d))\b/g)];
  for (let i = matches.length - 1; i >= 0; i--) {
    const y = Number(matches[i][1]);
    if (y >= 1920 && y <= 2035) return y;
  }
  return null;
}

function detectQuality(text, videoMeta) {
  const lower = String(text || '').toLowerCase();
  const tags = [];
  if (/\b(2160p|4k|uhd)\b/.test(lower) || (videoMeta?.height && videoMeta.height >= 2000)) {
    tags.push('4K');
  } else if (/\b1080p\b/.test(lower) || (videoMeta?.height && videoMeta.height >= 1000)) {
    tags.push('1080p');
  } else if (/\b720p\b/.test(lower) || (videoMeta?.height && videoMeta.height >= 680)) {
    tags.push('720p');
  } else if (/\b480p\b/.test(lower) || (videoMeta?.height && videoMeta.height >= 400)) {
    tags.push('480p');
  }
  if (/\b(dv|dolby\s*vision)\b/.test(lower)) tags.push('DV');
  else if (/\bhdr10\+?\b|\bhdr\b/.test(lower)) tags.push('HDR');
  if (/\bremux\b/.test(lower)) tags.push('REMUX');
  return tags.join(' ');
}

function detectLanguageHints(text) {
  const lower = stripAccents(text).toLowerCase();
  const hints = [];
  if (/\b(latino|lat)\b/.test(lower)) hints.push('LAT');
  if (/\b(castellano|esp|espanol)\b/.test(lower)) hints.push('ESP');
  if (/\bdual\b/.test(lower)) hints.push('DUAL');
  if (/\bmulti\b/.test(lower)) hints.push('MULTI');
  if (/\b(sub|subs|subtitulado|vose)\b/.test(lower)) hints.push('SUB');
  if (/\b(eng|english|ingles)\b/.test(lower)) hints.push('EN');
  return [...new Set(hints)];
}

function isSeasonFolder(name) {
  return /^(?:temporada|season|temp|t|s)[\s._-]*\d{1,2}\b/i.test(String(name || '').trim());
}

function isGenericCategoryFolder(name) {
  return GENERIC_CATEGORY_FOLDERS.has(stripAccents(name).toLowerCase().trim());
}

function detectSeasonEpisode(fileName, pathParts) {
  const baseName = fileName.replace(VIDEO_EXT_RE, '');

  let m = /\bS(\d{1,2})[\s._-]*E(\d{1,3})\b/i.exec(baseName);
  if (m) return { season: Number(m[1]), episode: Number(m[2]) };

  m = /\b(\d{1,2})x(\d{1,3})\b/i.exec(baseName);
  if (m) return { season: Number(m[1]), episode: Number(m[2]) };

  m = /(?:temporada|season)[\s._-]*(\d{1,2}).*?(?:episodio|episode|cap(?:itulo)?|ep)[\s._-]*(\d{1,3})/i.exec(baseName);
  if (m) return { season: Number(m[1]), episode: Number(m[2]) };

  let folderSeason = null;
  for (let i = pathParts.length - 1; i >= 0; i--) {
    const sm = /^(?:temporada|season|temp|t|s)[\s._-]*(\d{1,2})\b/i.exec(pathParts[i].trim());
    if (sm) {
      folderSeason = Number(sm[1]);
      break;
    }
  }
  if (folderSeason !== null) {
    const em =
      /(?:^|[\s._-])(?:e|ep|episodio|episode|cap(?:itulo)?)[\s._-]*(\d{1,3})(?:\b|[\s._-])/i.exec(baseName) ||
      /^(\d{1,3})(?:\b|[\s._-])/.exec(baseName.trim());
    if (em) return { season: folderSeason, episode: Number(em[1]) };
  }

  return null;
}

/**
 * Extracts normalized movie/series metadata from a Google Drive video file
 * and its parent folder hierarchy inside the root folder.
 */
export function parseVideoEntry(file, pathParts = []) {
  const se = detectSeasonEpisode(file.name, pathParts);
  const mediaType = se ? 'series' : 'movie';

  const fileNorm = normalizeTitle(file.name);
  const fileDisplay = cleanDisplayTitle(file.name);

  const relevantFolders = pathParts.filter((p) => !isSeasonFolder(p) && !isGenericCategoryFolder(p));
  const bestFolderRaw = relevantFolders.length > 0 ? relevantFolders[relevantFolders.length - 1] : null;
  const folderNorm = bestFolderRaw ? normalizeTitle(bestFolderRaw) : '';
  const folderDisplay = bestFolderRaw ? cleanDisplayTitle(bestFolderRaw) : '';

  const isGenericFile = !fileNorm || fileNorm.length < 3 || GENERIC_FILENAMES.has(fileNorm);

  let title;
  if (mediaType === 'series') {
    title = isGenericFile && folderDisplay ? folderDisplay : fileDisplay || folderDisplay || file.name;
    if (folderDisplay && (!fileNorm || /^(?:e|ep|episodio|episode|cap)\d+$/i.test(fileNorm))) {
      title = folderDisplay;
    }
  } else {
    title = isGenericFile && folderDisplay ? folderDisplay : fileDisplay || folderDisplay || file.name;
  }

  const normalizedTitles = [];
  const addNorm = (n) => {
    if (n && n.length >= 2 && !GENERIC_FILENAMES.has(n) && !normalizedTitles.includes(n)) {
      normalizedTitles.push(n);
    }
  };
  addNorm(normalizeTitle(title));
  addNorm(fileNorm);
  addNorm(folderNorm);
  for (const fp of relevantFolders) addNorm(normalizeTitle(fp));

  const year = extractYear(file.name) || (bestFolderRaw ? extractYear(bestFolderRaw) : null);
  const combinedText = `${file.name} ${pathParts.join(' ')}`;
  const quality = detectQuality(combinedText, file.videoMediaMetadata);
  const languageHints = detectLanguageHints(combinedText);
  const size = Number(file.size) || 0;

  return {
    id: file.id,
    name: file.name,
    mimeType: file.mimeType || 'video/mp4',
    size,
    sizeLabel: formatBytes(size),
    modifiedTime: file.modifiedTime || null,
    thumbnailLink: file.thumbnailLink || null,
    folderPath: pathParts.join(' / '),
    mediaType,
    title: title || file.name,
    normalizedTitles,
    year,
    season: se ? se.season : null,
    episode: se ? se.episode : null,
    quality,
    languageHints,
  };
}
