// HLS Playlist Parser and Handler

/**
 * Parse an HLS playlist and extract segment information
 */
export function parseHlsPlaylist(content, baseUrl) {
  // Normalize newlines and trim trailing CR characters
  const lines = content
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0);

  if (!lines[0].includes('#EXTM3U')) {
    throw new Error('Invalid HLS playlist');
  }

  const playlist = {
    type: 'unknown',
    version: null,
    targetDuration: null,
    mediaSequence: 0,
    variants: [],
    segments: [],
    encryption: null,
    isLive: false
  };

  // Determine if this is a master or media playlist
  const isMaster = lines.some(line =>
    line.includes('#EXT-X-STREAM-INF') ||
    line.includes('#EXT-X-MEDIA')
  );

  playlist.type = isMaster ? 'master' : 'media';

  if (isMaster) {
    parseMasterPlaylist(playlist, lines, baseUrl);
  } else {
    parseMediaPlaylist(playlist, lines, baseUrl);
  }

  return playlist;
}

function parseMasterPlaylist(playlist, lines, baseUrl) {
  let currentVariant = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      currentVariant = parseStreamInfo(line);
    } else if (line.startsWith('#EXT-X-MEDIA:')) {
      const media = parseMediaTag(line);
      if (media.type === 'AUDIO' && media.uri) {
        playlist.variants.push({
          type: 'audio-only',
          uri: makeAbsoluteUrl(media.uri, baseUrl),
          groupId: media.groupId,
          name: media.name,
          language: media.language
        });
      }
    } else if (currentVariant && !line.startsWith('#')) {
      currentVariant.uri = makeAbsoluteUrl(line, baseUrl);
      playlist.variants.push(currentVariant);
      currentVariant = null;
    }
  }
}

function parseMediaPlaylist(playlist, lines, baseUrl) {
  let currentSegment = null;
  let currentKey = null;
  let lastExtInf = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (line.startsWith('#EXT-X-VERSION:')) {
      playlist.version = parseInt(line.split(':')[1]);
    } else if (line.startsWith('#EXT-X-TARGETDURATION:')) {
      playlist.targetDuration = parseInt(line.split(':')[1]);
    } else if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      playlist.mediaSequence = parseInt(line.split(':')[1]);
    } else if (line.startsWith('#EXT-X-KEY:')) {
      currentKey = parseKeyTag(line);
      if (currentKey.method !== 'NONE') {
        // Make key URI absolute
        if (currentKey.uri) {
          currentKey.uri = makeAbsoluteUrl(currentKey.uri, baseUrl);
        }
        playlist.encryption = currentKey;
      }
    } else if (line.startsWith('#EXT-X-PART:')) {
      // Low-Latency HLS partial segment
      const attrs = parseAttributes(line.replace('#EXT-X-PART:', ''));
      const partUri = attrs.URI ? attrs.URI.replace(/"/g, '') : null;
      const duration = attrs.DURATION ? parseFloat(attrs.DURATION) : (playlist.targetDuration || 1);
      if (partUri) {
        playlist.segments.push({
          duration,
          uri: makeAbsoluteUrl(partUri, baseUrl),
          key: currentKey
        });
      }
    } else if (line.startsWith('#EXT-X-PRELOAD-HINT:')) {
      // Ignore for now; hint to next part
    } else if (line.startsWith('#EXTINF:')) {
      const duration = parseFloat(line.split(':')[1].split(',')[0]);
      lastExtInf = duration;
      currentSegment = { duration, key: currentKey };
    } else if (line.startsWith('#EXT-X-ENDLIST')) {
      playlist.isLive = false;
    } else if (!line.startsWith('#')) {
      // URI line for current segment or stray URI; accept both .ts and .m4s
      const abs = makeAbsoluteUrl(line, baseUrl);
      if (currentSegment) {
        currentSegment.uri = abs;
        playlist.segments.push(currentSegment);
        currentSegment = null;
      } else if (/(\.ts|\.m4s)(\?|$)/i.test(abs)) {
        // Sometimes playlists omit EXTINF (LL-HLS edge cases). Fallback with targetDuration or 1s
        const duration = lastExtInf || playlist.targetDuration || 1;
        playlist.segments.push({ duration, uri: abs, key: currentKey });
      }
    }
  }

  // If no ENDLIST tag, it might be a live stream
  if (playlist.segments.length > 0 && !lines.some(l => l.includes('#EXT-X-ENDLIST'))) {
    playlist.isLive = true;
  }

  // Final fallback: if still no segments, scan for any URLs ending with .ts/.m4s
  if (playlist.segments.length === 0) {
    for (const line of lines) {
      if (!line.startsWith('#') && (/(\.ts|\.m4s)(\?|$)/i.test(line))) {
        playlist.segments.push({
          duration: playlist.targetDuration || 1,
          uri: makeAbsoluteUrl(line, baseUrl),
          key: currentKey
        });
      }
    }
  }
}

function parseStreamInfo(line) {
  const attrs = parseAttributes(line.replace('#EXT-X-STREAM-INF:', ''));

  return {
    type: 'video',
    bandwidth: parseInt(attrs.BANDWIDTH) || 0,
    resolution: attrs.RESOLUTION || null,
    codecs: attrs.CODECS || null,
    audio: attrs.AUDIO || null,
    uri: null
  };
}

function parseMediaTag(line) {
  const attrs = parseAttributes(line.replace('#EXT-X-MEDIA:', ''));

  return {
    type: attrs.TYPE,
    uri: attrs.URI ? attrs.URI.replace(/"/g, '') : null,
    groupId: attrs['GROUP-ID']?.replace(/"/g, ''),
    name: attrs.NAME?.replace(/"/g, ''),
    language: attrs.LANGUAGE?.replace(/"/g, ''),
    isDefault: attrs.DEFAULT === 'YES'
  };
}

function parseKeyTag(line) {
  const attrs = parseAttributes(line.replace('#EXT-X-KEY:', ''));

  return {
    method: attrs.METHOD || 'NONE',
    uri: attrs.URI?.replace(/"/g, ''),
    iv: attrs.IV || null
  };
}

function parseAttributes(str) {
  const attrs = {};
  const regex = /([A-Z-]+)=("[^"]*"|[^,]*)/g;
  let match;

  while ((match = regex.exec(str)) !== null) {
    attrs[match[1]] = match[2].replace(/"/g, '');
  }

  return attrs;
}

function makeAbsoluteUrl(url, baseUrl) {
  if (url.startsWith('http://') || url.startsWith('https://')) {
    return url;
  }

  if (url.startsWith('//')) {
    return 'https:' + url;
  }

  try {
    return new URL(url, baseUrl).href;
  } catch (e) {
    return url;
  }
}

/**
 * Select the best variant for audio extraction
 * Prefers audio-only, then lowest resolution
 */
export function selectBestVariant(playlist) {
  if (!playlist.variants || playlist.variants.length === 0) {
    return null;
  }

  // First, look for audio-only variants
  const audioOnly = playlist.variants.filter(v => v.type === 'audio-only');
  if (audioOnly.length > 0) {
    return audioOnly[0];
  }

  // Otherwise, select lowest bandwidth video variant
  const sorted = [...playlist.variants]
    .filter(v => v.type === 'video')
    .sort((a, b) => a.bandwidth - b.bandwidth);

  return sorted[0] || playlist.variants[0];
}

/**
 * Check if playlist segments are encrypted with DRM
 */
export function isDrmEncrypted(playlist) {
  if (!playlist.encryption) {
    return false;
  }

  const drmMethods = ['SAMPLE-AES', 'SAMPLE-AES-CTR', 'SAMPLE-AES-CENC'];
  return drmMethods.includes(playlist.encryption.method);
}

/**
 * Check if playlist uses AES-128 encryption (potentially decryptable)
 */
export function isAes128Encrypted(playlist) {
  return playlist.encryption?.method === 'AES-128';
}
