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

// Patterns that mark season/episode metadata inside filenames (Spanish + English, either order)
const EPISODE_STRIP_PATTERNS = [
  /\b[st]\d{1,2}[\s._-]*[ec]\d{1,3}\b.*$/i,
  /\b[st]\d{1,2}[\s._-]*(?:cap(?:[ií]tulo)?|ep(?:isodio)?)\.?[\s._-]*\d{1,3}\b.*$/i,
  /\b\d{1,2}x\d{1,3}\b.*$/i,
  /\b(?:temporada|season|temp\.?|t)[\s._-]*\d{1,2}[\s._,-]*(?:(?:[-–—]\s*)?(?:episodio|episode|cap(?:[ií]tulo)?\.?|ep\.?|e)[\s._-]*\d{1,3})?.*$/i,
  /\b(?:episodio|episode|cap(?:[ií]tulo)?\.?|ep\.?)[\s._-]*\d{1,3}(?:[\s._,-]*(?:de\s+(?:la\s+)?)?(?:temporada|season|temp\.?|t)[\s._-]*\d{1,2})?.*$/i,
  /\be[\s._-]*\d{1,3}[\s._,-]*(?:temporada|season|temp\.?|s|t)[\s._-]*\d{1,2}\b.*$/i,
];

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

export function sanitizeFilename(raw) {
  return String(raw || '')
    .replace(/\s*:\s*/g, ' - ')
    .replace(/[/\\*?"<>|]/g, '')
    .replace(/\.{2,}/g, '.')
    .replace(/\s+/g, ' ')
    .replace(/^[\s.-]+|[\s.-]+$/g, '')
    .trim();
}

export function getVideoExtension(fileName) {
  const m = VIDEO_EXT_RE.exec(String(fileName || ''));
  return m ? m[0].toLowerCase() : '.mp4';
}

export function normalizeTitle(raw) {
  if (!raw) return '';
  let s = stripAccents(raw).toLowerCase();
  s = s.replace(VIDEO_EXT_RE, '');
  s = s.replace(/\[[^\]]*\]|\{[^}]*\}/g, ' ');
  s = s.replace(/\((?:19|20)\d{2}\)/g, ' ');
  for (const re of EPISODE_STRIP_PATTERNS) {
    s = s.replace(re, ' ');
  }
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
  for (const re of EPISODE_STRIP_PATTERNS) {
    s = s.replace(re, ' ');
  }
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

/**
 * Classifies video resolution from width & height (supports cinema aspect ratios like 1920x804 = 1080p, 1280x534 = 720p).
 */
export function resolutionFromDimensions(width, height) {
  const w = Number(width) || 0;
  const h = Number(height) || 0;
  if (w <= 0 && h <= 0) return '';
  if (w >= 3500 || h >= 2000) return '4K';
  if (w >= 1800 || h >= 1000) return '1080p';
  if (w >= 1200 || h >= 680) return '720p';
  if (w >= 640 || h >= 400) return '480p';
  if (w >= 420 || h >= 300) return '360p';
  return 'SD';
}

export function detectQuality(text, videoMeta, { size = 0, mediaType = 'movie' } = {}) {
  const lower = String(text || '').toLowerCase();
  const tags = [];

  // Prefer actual video pixel dimensions when available (handles cinemascope accurately)
  let res = resolutionFromDimensions(videoMeta?.width, videoMeta?.height);

  if (!res) {
    if (/\b(2160p|4k|uhd)\b/.test(lower)) res = '4K';
    else if (/\b(1080p|fhd)\b/.test(lower)) res = '1080p';
    else if (/\b720p\b/.test(lower)) res = '720p';
    else if (/\b480p\b/.test(lower)) res = '480p';
    else if (/\b360p\b/.test(lower)) res = '360p';
  }

  // Guaranteed fallback so Nuvync always shows a quality tag alongside file size
  if (!res) {
    const bytes = Number(size) || 0;
    const hdThreshold = mediaType === 'series' ? 300 * 1024 ** 2 : 1.1 * 1024 ** 3;
    res = bytes >= hdThreshold ? 'HD' : bytes > 0 ? 'SD' : 'HD';
  }

  tags.push(res);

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

export function isSeasonFolder(name) {
  return /^(?:temporada|season|temp\.?|t|s)[\s._-]*\d{1,2}\b/i.test(stripAccents(name).trim());
}

export function isGenericCategoryFolder(name) {
  return GENERIC_CATEGORY_FOLDERS.has(stripAccents(name).toLowerCase().trim());
}

export function detectSeasonEpisode(fileName, pathParts = []) {
  const baseName = stripAccents(String(fileName || '').replace(VIDEO_EXT_RE, ''));

  // 1. S01E02 / T01E02 / T01C02 / S1 E2
  let m = /\b[st](\d{1,2})[\s._-]*[ec](\d{1,3})\b/i.exec(baseName);
  if (m) return { season: Number(m[1]), episode: Number(m[2]) };

  // 2. 1x02 / 1x2
  m = /\b(\d{1,2})x(\d{1,3})\b/i.exec(baseName);
  if (m) return { season: Number(m[1]), episode: Number(m[2]) };

  // 3. Season-first Spanish/English: "temp1 cap2", "temporada 1 capitulo 2", "t1 ep 2", "season 1 episode 2"
  m = /\b(?:temporada|season|temp\.?|t|s)[\s._-]*(\d{1,2})[\s._,-]*(?:[-–—]\s*)?(?:episodio|episode|capitulo|cap\.?|ep\.?|e)[\s._-]*(\d{1,3})\b/i.exec(baseName);
  if (m) return { season: Number(m[1]), episode: Number(m[2]) };

  // 4. Episode-first Spanish/English: "loki cap2 temp1", "capitulo 2 temporada 1", "ep 2 t1", "e02 s01"
  m = /\b(?:episodio|episode|capitulo|cap\.?|ep\.?|e)[\s._-]*(\d{1,3})[\s._,-]*(?:(?:de\s+(?:la\s+)?)?(?:temporada|season|temp\.?|t|s))[\s._-]*(\d{1,2})\b/i.exec(baseName);
  if (m) return { season: Number(m[2]), episode: Number(m[1]) };

  // 5. Season from parent folder + episode in filename
  let folderSeason = null;
  for (let i = pathParts.length - 1; i >= 0; i--) {
    const sm = /^(?:temporada|season|temp\.?|t|s)[\s._-]*(\d{1,2})\b/i.exec(stripAccents(pathParts[i]).trim());
    if (sm) {
      folderSeason = Number(sm[1]);
      break;
    }
  }
  if (folderSeason !== null) {
    const em =
      /(?:^|[\s._-])(?:e|ep\.?|episodio|episode|capitulo|cap\.?)[\s._-]*(\d{1,3})(?:\b|[\s._-])/i.exec(baseName) ||
      /^(\d{1,3})(?:\b|[\s._-])/.exec(baseName.trim());
    if (em) return { season: folderSeason, episode: Number(em[1]) };
  }

  // 6. Explicit episode marker without explicit season ("loki cap 2", "loki capitulo 3", "loki ep2") -> Season 1
  m = /\b(?:episodio|episode|capitulo|cap\.?|ep\.?)[\s._-]*(\d{1,3})\b/i.exec(baseName);
  if (m) return { season: 1, episode: Number(m[1]) };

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
  const size = Number(file.size) || 0;
  const videoMeta = file.videoMediaMetadata || null;
  const quality = detectQuality(combinedText, videoMeta, { size, mediaType });
  const languageHints = detectLanguageHints(combinedText);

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
    videoWidth: Number(videoMeta?.width) || null,
    videoHeight: Number(videoMeta?.height) || null,
    quality,
    languageHints,
  };
}
