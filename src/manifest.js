/**
 * Builds the Stremio / Nuvio protocol manifest for Nuvync.
 */
export function buildManifest(drive) {
  const counts = drive.getCounts();
  return {
    id: 'org.nuvync.gdrive',
    version: '1.0.0',
    name: 'Nuvync',
    description:
      counts.total > 0
        ? `Personal Google Drive streaming addon (${counts.movies} movies · ${counts.episodes} episodes in "${drive.rootFolderName}")`
        : `Personal Google Drive streaming addon for Nuvio & Stremio (folder: "${drive.rootFolderName}")`,
    types: ['movie', 'series'],
    resources: ['catalog', 'meta', 'stream'],
    idPrefixes: ['tt', 'nuvync:', 'nuvync_s:'],
    catalogs: [
      {
        type: 'movie',
        id: 'nuvync_movies',
        name: 'Nuvync Movies',
        extra: [{ name: 'search', isRequired: false }],
      },
      {
        type: 'series',
        id: 'nuvync_series',
        name: 'Nuvync Series',
        extra: [{ name: 'search', isRequired: false }],
      },
    ],
    behaviorHints: {
      configurable: false,
      configurationRequired: false,
    },
  };
}
