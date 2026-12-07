import {
  getVideoExtension,
  parseVideoEntry,
  sanitizeFilename,
  stripAccents,
} from './parser.js';
import { searchSpanishMetadata } from './cinemeta.js';

const MOVIES_FOLDER_NAME = 'Películas';
const SERIES_FOLDER_NAME = 'Series';

function normKey(str) {
  return stripAccents(str).toLowerCase().trim();
}

function titleCaseFallback(raw) {
  const cleaned = sanitizeFilename(raw);
  if (!cleaned) return '';
  // Only re-capitalize if the string is all lowercase or all uppercase
  if (cleaned === cleaned.toLowerCase() || cleaned === cleaned.toUpperCase()) {
    const small = new Set(['de', 'del', 'la', 'las', 'el', 'los', 'y', 'e', 'en', 'a', 'con', 'por', 'para', 'un', 'una']);
    return cleaned
      .toLowerCase()
      .split(/\s+/)
      .map((w, idx) => (idx > 0 && small.has(w) ? w : w.charAt(0).toUpperCase() + w.slice(1)))
      .join(' ');
  }
  return cleaned;
}

/**
 * Computes the desired organized folder path and Spanish filename for a parsed video entry.
 */
export async function planVideoOrganization(parsed, metaCache, options = {}) {
  const ext = getVideoExtension(parsed.name);
  const language = options.language || 'es-MX';
  const lookupOpts = {
    language,
    tmdbApiKey: options.tmdbApiKey || '',
  };

  const meta = await searchSpanishMetadata(
    parsed.title,
    parsed.mediaType,
    parsed.year,
    metaCache,
    lookupOpts
  );

  const rawTitle = meta?.spanishTitle || titleCaseFallback(parsed.title) || sanitizeFilename(parsed.name.replace(ext, ''));
  const cleanTitle = sanitizeFilename(rawTitle) || 'Sin Título';

  if (parsed.mediaType === 'series') {
    const season = Math.max(1, Number(parsed.season) || 1);
    const episode = Math.max(1, Number(parsed.episode) || 1);
    const sPad = String(season).padStart(2, '0');
    const ePad = String(episode).padStart(2, '0');

    const rawEpTitle = meta?.episodes?.[`${season}:${episode}`] || '';
    const cleanEpTitle = sanitizeFilename(rawEpTitle);
    const baseName = cleanEpTitle
      ? `${cleanTitle} - S${sPad}E${ePad} - ${cleanEpTitle}`
      : `${cleanTitle} - S${sPad}E${ePad}`;

    return {
      folderParts: [SERIES_FOLDER_NAME, cleanTitle, `Temporada ${season}`],
      fileName: `${baseName}${ext}`,
      baseName,
      ext,
      resolvedTitle: cleanTitle,
      resolvedYear: meta?.year || parsed.year || null,
      imdbId: meta?.imdbId || null,
      matchedMetadata: Boolean(meta),
    };
  }

  const year = meta?.year || parsed.year || null;
  const baseName = year ? `${cleanTitle} (${year})` : cleanTitle;

  return {
    folderParts: [MOVIES_FOLDER_NAME],
    fileName: `${baseName}${ext}`,
    baseName,
    ext,
    resolvedTitle: cleanTitle,
    resolvedYear: year,
    imdbId: meta?.imdbId || null,
    matchedMetadata: Boolean(meta),
  };
}

/**
 * Ensures a nested folder path exists inside rootFolderId, reusing existing folders case/accent-insensitively.
 */
async function ensureFolderPath(drive, rootFolderId, folderParts, folderChildrenMap) {
  let parentId = rootFolderId;
  const actualParts = [];

  for (const desiredName of folderParts) {
    let children = folderChildrenMap.get(parentId);
    if (!children) {
      children = new Map();
      folderChildrenMap.set(parentId, children);
    }

    const key = normKey(desiredName);
    let folder = children.get(key);
    if (!folder) {
      folder = await drive._createFolder(parentId, desiredName);
      children.set(key, folder);
    }

    parentId = folder.id;
    actualParts.push(folder.name);
  }

  return { folderId: parentId, actualParts };
}

/**
 * Organizes and renames video files inside the Google Drive root folder automatically.
 * Mutates `entries` in-place with updated names/paths when files are moved or renamed.
 */
export async function organizeDriveEntries({
  drive,
  rootFolderId,
  rawEntries,
  folderChildrenMap,
  previousById,
  metaCache,
  config,
}) {
  const summary = {
    enabled: Boolean(config.autoOrganize),
    hasWriteScope: null,
    needsWriteScope: false,
    lastRunAt: new Date().toISOString(),
    checkedCount: 0,
    organizedCount: 0,
    renamedCount: 0,
    movedCount: 0,
    skippedReason: null,
    recentActions: [],
  };

  if (!config.autoOrganize) {
    summary.skippedReason = 'Auto-organización desactivada (AUTO_ORGANIZE=false)';
    return summary;
  }

  const hasWrite = await drive.checkWriteScope();
  summary.hasWriteScope = hasWrite;

  if (!hasWrite) {
    summary.needsWriteScope = true;
    summary.skippedReason =
      'El token OAuth2 actual solo tiene permisos de lectura (drive.readonly). Actualiza GDRIVE_REFRESH_TOKEN con el scope https://www.googleapis.com/auth/drive para activar el renombrado y organización automática.';
    if (!drive._warnedReadOnly) {
      drive._warnedReadOnly = true;
      console.warn(`[Nuvync Organizer] ${summary.skippedReason}`);
    }
    return summary;
  }

  // Track filenames already occupying each target folder to prevent collisions
  const occupiedNamesByFolder = new Map();
  const trackName = (folderId, fileId, name) => {
    let m = occupiedNamesByFolder.get(folderId);
    if (!m) {
      m = new Map();
      occupiedNamesByFolder.set(folderId, m);
    }
    m.set(normKey(name), fileId);
  };
  for (const entry of rawEntries) {
    trackName(entry.parentId, entry.item.id, entry.item.name);
  }

  const language = config.organizeLanguage || 'es-MX';
  const tmdbApiKey = config.tmdbApiKey || '';

  for (const entry of rawEntries) {
    const { item, pathParts, parentId, parsed } = entry;
    const prev = previousById.get(item.id);
    const sig = `${parentId}|${item.name}|${language}`;

    // Skip already-organized files unless renamed/moved externally
    if (prev?.organizedSig === sig) {
      entry.organizedSig = sig;
      continue;
    }

    summary.checkedCount++;

    try {
      const plan = await planVideoOrganization(parsed, metaCache, { language, tmdbApiKey });
      const { folderId: targetFolderId, actualParts } = await ensureFolderPath(
        drive,
        rootFolderId,
        plan.folderParts,
        folderChildrenMap
      );

      // Resolve filename collisions cleanly (e.g., two quality copies of the same movie)
      let targetFileName = plan.fileName;
      const folderOccupancy = occupiedNamesByFolder.get(targetFolderId);
      const existingOccupant = folderOccupancy?.get(normKey(targetFileName));
      if (existingOccupant && existingOccupant !== item.id) {
        const qualityTag = parsed.quality ? ` [${parsed.quality}]` : '';
        const candidate = `${plan.baseName}${qualityTag}${plan.ext}`;
        const occ2 = folderOccupancy.get(normKey(candidate));
        if (!occ2 || occ2 === item.id) {
          targetFileName = candidate;
        } else {
          let n = 2;
          while (folderOccupancy.get(normKey(`${plan.baseName} (${n})${plan.ext}`)) && n < 20) {
            n++;
          }
          targetFileName = `${plan.baseName} (${n})${plan.ext}`;
        }
      }

      const needsMove = targetFolderId !== parentId;
      const needsRename = item.name !== targetFileName;

      if (needsMove || needsRename) {
        await drive._moveAndRenameFile(item.id, targetFileName, parentId, targetFolderId);

        // Update occupancy maps
        const oldMap = occupiedNamesByFolder.get(parentId);
        if (oldMap && oldMap.get(normKey(item.name)) === item.id) {
          oldMap.delete(normKey(item.name));
        }
        trackName(targetFolderId, item.id, targetFileName);

        const oldLocation = pathParts.length ? `${pathParts.join('/')}/${item.name}` : item.name;
        const newLocation = `${actualParts.join('/')}/${targetFileName}`;
        console.log(`[Nuvync Organizer] ${oldLocation}  ==>  ${newLocation}`);

        item.name = targetFileName;
        item.parents = [targetFolderId];
        entry.parentId = targetFolderId;
        entry.pathParts = actualParts;
        entry.parsed = parseVideoEntry(item, actualParts);

        summary.organizedCount++;
        if (needsRename) summary.renamedCount++;
        if (needsMove) summary.movedCount++;
        summary.recentActions.push({
          from: oldLocation,
          to: newLocation,
          mediaType: entry.parsed.mediaType,
        });
      }

      entry.organizedSig = `${targetFolderId}|${targetFileName}|${language}`;
    } catch (err) {
      if (err?.code === 'INSUFFICIENT_PERMISSIONS') {
        summary.hasWriteScope = false;
        summary.needsWriteScope = true;
        summary.skippedReason =
          'Permisos insuficientes en Google Drive (403). Actualiza GDRIVE_REFRESH_TOKEN con el scope https://www.googleapis.com/auth/drive.';
        console.warn(`[Nuvync Organizer] ${summary.skippedReason}`);
        break;
      }
      console.error(`[Nuvync Organizer] Could not organize "${item.name}":`, err.message);
    }
  }

  return summary;
}
