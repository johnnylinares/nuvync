/**
 * Lightweight, zero-dependency video dimension prober using Google Drive HTTP Range requests.
 * Used only when Google Drive has not yet populated `videoMediaMetadata` (e.g. freshly uploaded files).
 * Supports MP4 / M4V / MOV (ISO BMFF `moov` -> `tkhd`) and MKV / WebM (EBML `PixelWidth` / `PixelHeight`).
 */

function isValidDims(w, h) {
  return Number.isFinite(w) && Number.isFinite(h) && w >= 160 && w <= 8192 && h >= 90 && h <= 4320;
}

/**
 * Parses `tkhd` (Track Header) boxes inside an MP4 `moov` chunk.
 * Picks the largest valid video track dimensions (audio tracks have width=0, height=0).
 */
export function parseMp4DimensionsFromBuffer(buf) {
  let best = null;
  let offset = 0;

  while (offset >= 0 && offset < buf.length - 92) {
    const idx = buf.indexOf('tkhd', offset, 'ascii');
    if (idx < 0) break;
    offset = idx + 4;

    if (idx + 5 >= buf.length) break;
    const version = buf[idx + 4];
    const dimOff = version === 1 ? idx + 92 : version === 0 ? idx + 80 : -1;
    if (dimOff < 0 || dimOff + 8 > buf.length) continue;

    const w = buf.readUInt32BE(dimOff) >>> 16;
    const h = buf.readUInt32BE(dimOff + 4) >>> 16;
    if (isValidDims(w, h)) {
      if (!best || w * h > best.width * best.height) {
        best = { width: w, height: h };
      }
    }
  }

  return best;
}

/**
 * Parses Matroska/WebM EBML `PixelWidth` (0xB0) and `PixelHeight` (0xBA) inside a `Video` (0xE0) element.
 */
export function parseMkvDimensionsFromBuffer(buf) {
  const readVintLength = (pos) => {
    if (pos >= buf.length) return null;
    const first = buf[pos];
    if (first === 0) return null;
    let mask = 0x80;
    let len = 1;
    while (len <= 8 && (first & mask) === 0) {
      mask >>= 1;
      len++;
    }
    if (len > 8 || pos + len > buf.length) return null;
    let val = first & (mask - 1);
    for (let i = 1; i < len; i++) {
      val = val * 256 + buf[pos + i];
    }
    return { val, bytes: len };
  };

  const readUint = (pos, size) => {
    if (size < 1 || size > 4 || pos + size > buf.length) return 0;
    let v = 0;
    for (let i = 0; i < size; i++) v = (v << 8) | buf[pos + i];
    return v >>> 0;
  };

  // Search for Video element (0xE0) followed by a valid VINT size containing 0xB0 and 0xBA
  for (let i = 0; i < buf.length - 12; i++) {
    if (buf[i] !== 0xe0) continue;
    const sizeInfo = readVintLength(i + 1);
    if (!sizeInfo || sizeInfo.val < 6 || sizeInfo.val > 512) continue;
    const end = Math.min(buf.length, i + 1 + sizeInfo.bytes + sizeInfo.val);
    let p = i + 1 + sizeInfo.bytes;
    let width = 0;
    let height = 0;

    while (p < end - 2) {
      const id = buf[p];
      if (id === 0xb0 || id === 0xba) {
        const s = readVintLength(p + 1);
        if (!s || s.val < 1 || s.val > 4) break;
        const num = readUint(p + 1 + s.bytes, s.val);
        if (id === 0xb0) width = num;
        if (id === 0xba) height = num;
        p += 1 + s.bytes + s.val;
      } else {
        // Advance past unknown EBML sub-element inside Video
        let idBytes = 1;
        if ((id & 0x80) === 0) {
          if ((id & 0x40) !== 0) idBytes = 2;
          else if ((id & 0x20) !== 0) idBytes = 3;
          else if ((id & 0x10) !== 0) idBytes = 4;
          else break;
        }
        const s = readVintLength(p + idBytes);
        if (!s) break;
        p += idBytes + s.bytes + s.val;
      }
    }

    if (isValidDims(width, height)) {
      return { width, height };
    }
  }

  return null;
}

async function fetchDriveRange(fileId, start, end, getAccessToken) {
  const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`;
  const doFetch = async (token) =>
    fetch(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        Range: `bytes=${start}-${end}`,
      },
      signal: AbortSignal.timeout(8000),
    });

  let token = await getAccessToken(false);
  let res = await doFetch(token);
  if (res.status === 401) {
    token = await getAccessToken(true);
    res = await doFetch(token);
  }
  if (!res.ok && res.status !== 206) return null;
  return Buffer.from(await res.arrayBuffer());
}

/**
 * Probes exact video dimensions (width, height) from a Google Drive file via minimal Range reads.
 */
export async function probeDriveVideoDimensions(file, getAccessToken) {
  const size = Number(file?.size) || 0;
  if (!file?.id || size < 1024) return null;

  const lowerName = String(file.name || '').toLowerCase();
  const mime = String(file.mimeType || '').toLowerCase();
  const isMkv = /\.(mkv|webm)$/.test(lowerName) || mime.includes('matroska') || mime.includes('webm');
  const isMp4 = /\.(mp4|m4v|mov)$/.test(lowerName) || mime.includes('mp4') || mime.includes('quicktime');

  try {
    if (isMkv) {
      const head = await fetchDriveRange(file.id, 0, Math.min(size - 1, 65535), getAccessToken);
      if (!head) return null;
      return parseMkvDimensionsFromBuffer(head);
    }

    if (isMp4) {
      // Walk top-level ISO BMFF boxes to jump straight to `moov` (whether at start or end of file)
      let pos = 0;
      for (let step = 0; step < 10 && pos < size - 8; step++) {
        const header = await fetchDriveRange(file.id, pos, Math.min(size - 1, pos + 15), getAccessToken);
        if (!header || header.length < 8) break;

        let boxSize = header.readUInt32BE(0);
        const type = header.slice(4, 8).toString('ascii');
        if (boxSize === 1 && header.length >= 16) {
          boxSize = Number(header.readBigUInt64BE(8));
        } else if (boxSize === 0) {
          boxSize = size - pos;
        }

        if (type === 'moov') {
          const chunkEnd = Math.min(size - 1, pos + Math.min(boxSize, 131072) - 1);
          const moovBuf = await fetchDriveRange(file.id, pos, chunkEnd, getAccessToken);
          if (!moovBuf) return null;
          return parseMp4DimensionsFromBuffer(moovBuf);
        }

        if (!Number.isFinite(boxSize) || boxSize < 8) break;
        pos += boxSize;
      }
    }
  } catch {
    return null;
  }

  return null;
}
