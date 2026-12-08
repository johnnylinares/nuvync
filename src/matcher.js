const STOPWORDS = new Set([
  'the', 'a', 'an', 'of', 'and', 'in', 'on', 'to', 'for', 'at', 'by',
  'el', 'la', 'los', 'las', 'un', 'una', 'unos', 'unas', 'de', 'del', 'y', 'e', 'en', 'con', 'por', 'para',
]);

function significantTokens(norm) {
  const all = norm.split(' ').filter(Boolean);
  const filtered = all.filter((t) => !STOPWORDS.has(t));
  return filtered.length > 0 ? filtered : all;
}

/**
 * Computes flexible similarity score (0..100) between two normalized titles.
 * Handles word order variations, articles/stopwords, and minor spelling differences.
 */
export function titleSimilarity(normA, normB) {
  if (!normA || !normB) return 0;
  if (normA === normB) return 100;

  // Handle compound word spacing variations (e.g. "avengers end game" vs "avengers endgame", "spider man" vs "spiderman")
  const compactA = normA.replace(/\s+/g, '');
  const compactB = normB.replace(/\s+/g, '');
  if (compactA.length >= 4 && compactA === compactB) return 98;

  if (normA.length >= 4 && normB.length >= 4) {
    if (normA.includes(normB) || normB.includes(normA)) {
      const ratio = Math.min(normA.length, normB.length) / Math.max(normA.length, normB.length);
      if (ratio >= 0.55) return Math.round(84 + ratio * 14);
    }
  }

  const tokA = significantTokens(normA);
  const tokB = significantTokens(normB);
  if (tokA.length === 0 || tokB.length === 0) return 0;

  const setA = new Set(tokA);
  const setB = new Set(tokB);
  let overlap = 0;

  for (const t of setA) {
    if (setB.has(t)) {
      overlap += 1;
    } else if (t.length >= 4) {
      for (const b of setB) {
        if (b.length >= 4 && (b.startsWith(t.slice(0, -1)) || t.startsWith(b.slice(0, -1)))) {
          overlap += 0.8;
          break;
        }
      }
    }
  }

  if (overlap === 0) return 0;
  const dice = (2 * overlap) / (setA.size + setB.size);
  return Math.round(dice * 92);
}

/**
 * Matches indexed Google Drive videos against resolved multilingual metadata.
 */
export function matchIndexedVideos(files, { mediaType, normalizedTitles, year, season = null, episode = null }) {
  if (!Array.isArray(files) || files.length === 0) return [];
  if (!Array.isArray(normalizedTitles) || normalizedTitles.length === 0) return [];

  const wantSeries = mediaType === 'series' || (season !== null && episode !== null);
  const scored = [];

  for (const file of files) {
    if (wantSeries) {
      if (file.mediaType !== 'series') continue;
      if (season !== null && file.season !== season) continue;
      if (episode !== null && file.episode !== episode) continue;
    } else {
      if (file.mediaType !== 'movie') continue;
    }

    // Reject explicit year mismatch (> 1 year apart) on movies
    if (!wantSeries && year && file.year && Math.abs(year - file.year) > 1) {
      continue;
    }

    let bestSim = 0;
    for (const qNorm of normalizedTitles) {
      for (const fNorm of file.normalizedTitles || []) {
        const sim = titleSimilarity(qNorm, fNorm);
        if (sim > bestSim) bestSim = sim;
      }
    }

    const yearBonus = !wantSeries && year && file.year && Math.abs(year - file.year) <= 1 ? 8 : 0;
    const totalScore = bestSim + yearBonus;
    const minScore = yearBonus > 0 ? 72 : 80;

    if (totalScore >= minScore) {
      scored.push({ file, score: totalScore });
    }
  }

  scored.sort((a, b) => b.score - a.score || (b.file.size || 0) - (a.file.size || 0));
  return scored.map((s) => s.file);
}
