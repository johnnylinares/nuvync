import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, '..');

/**
 * Zero-dependency .env loader. Existing process.env values take precedence.
 */
export function loadEnvFile(envPath = path.join(ROOT_DIR, '.env')) {
  if (!fs.existsSync(envPath)) return;
  const content = fs.readFileSync(envPath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) {
      process.env[key] = val;
    }
  }
}

export function loadConfig() {
  loadEnvFile();

  const streamMode = (process.env.STREAM_MODE || 'direct').trim().toLowerCase();
  const autoOrganizeRaw = (process.env.AUTO_ORGANIZE || 'true').trim().toLowerCase();
  const autoOrganize = !['false', '0', 'no', 'off'].includes(autoOrganizeRaw);

  return {
    port: Number(process.env.PORT || 7001),
    host: (process.env.HOST || '0.0.0.0').trim(),
    publicUrl: (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || '').trim().replace(/\/+$/, ''),
    streamMode: streamMode === 'proxy' ? 'proxy' : 'direct',
    scanIntervalMin: Math.max(2, Number(process.env.SCAN_INTERVAL_MIN || 15)),
    cacheMaxEntries: Math.max(50, Number(process.env.CACHE_MAX_ENTRIES || 500)),
    autoOrganize,
    organizeLanguage: (process.env.ORGANIZE_LANGUAGE || 'es-MX').trim() || 'es-MX',
    tmdbApiKey: (process.env.TMDB_API_KEY || '').trim(),
    dataDir: path.join(ROOT_DIR, 'data'),
    indexFilePath: path.join(ROOT_DIR, 'data', 'index.json'),
    rescanToken: (process.env.RESCAN_TOKEN || '').trim(),
    gdrive: {
      clientId: (process.env.GDRIVE_CLIENT_ID || '').trim(),
      clientSecret: (process.env.GDRIVE_CLIENT_SECRET || '').trim(),
      refreshToken: (process.env.GDRIVE_REFRESH_TOKEN || '').trim(),
      rootFolderName: (process.env.GDRIVE_ROOT_FOLDER_NAME || 'nuvio').trim() || 'nuvio',
    },
  };
}
