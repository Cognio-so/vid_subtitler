// Media Downloader - Handles downloading MP4, HLS, and DASH content

import { parseHlsPlaylist, selectBestVariant, isDrmEncrypted, isAes128Encrypted } from './hls-parser.js';

// Get cookies for a domain to include in requests
async function getCookiesForDomain(url) {
  try {
    const urlObj = new URL(url);
    const cookies = await chrome.cookies.getAll({ domain: urlObj.hostname });
    // Also get cookies for parent domain
    const parts = urlObj.hostname.split('.');
    if (parts.length > 2) {
      const parentDomain = parts.slice(-2).join('.');
      const parentCookies = await chrome.cookies.getAll({ domain: parentDomain });
      cookies.push(...parentCookies);
    }
    return cookies.map(c => `${c.name}=${c.value}`).join('; ');
  } catch (e) {
    console.warn('Could not get cookies:', e);
    return '';
  }
}

/**
 * Download media from the discovered URL
 * @param {Object} mediaInfo - Media info with url and type
 * @param {Function} onProgress - Progress callback (0-1)
 * @returns {Blob} - Downloaded media as a Blob
 */
// opts: { referer?: string, preloadedPlaylistContent?: string, frameFetchText?: (url: string) => Promise<string>, frameFetchArrayBuffer?: (url: string) => Promise<ArrayBuffer>, candidatePlaylists?: string[] }
export async function downloadMedia(mediaInfo, onProgress = () => {}, opts = {}) {
  console.log('Downloading media:', mediaInfo);

  switch (mediaInfo.type) {
    case 'mp4':
    case 'webm':
    case 'm4v':
    case 'mp3':
    case 'm4a':
      return downloadDirectFile(mediaInfo.url, onProgress);

    case 'hls':
      return downloadHls(mediaInfo.url, onProgress, opts);

    case 'dash':
      return downloadDash(mediaInfo.url, onProgress);

    default:
      // Try as direct file
      return downloadDirectFile(mediaInfo.url, onProgress);
  }
}

async function downloadDirectFile(url, onProgress) {
  console.log('Downloading direct file:', url);

  const response = await fetch(url, {
    credentials: 'include',
    headers: {
      'Accept': '*/*'
    }
  });

  if (!response.ok) {
    throw new Error(`Failed to download: ${response.status} ${response.statusText}`);
  }

  const contentLength = parseInt(response.headers.get('content-length')) || 0;

  if (!response.body) {
    // Fallback for non-streaming response
    const blob = await response.blob();
    onProgress(1);
    return blob;
  }

  // Stream the response with progress tracking
  const reader = response.body.getReader();
  const chunks = [];
  let inferredAudioType = null; // e.g., 'audio/aac'
  let receivedLength = 0;

  while (true) {
    const { done, value } = await reader.read();

    if (done) break;

    chunks.push(value);
    receivedLength += value.length;

    if (contentLength > 0) {
      onProgress(receivedLength / contentLength);
    }
  }

  // Combine chunks into a single Blob
  const blob = new Blob(chunks, {
    type: response.headers.get('content-type') || 'video/mp4'
  });

  onProgress(1);
  return blob;
}

async function downloadHls(playlistUrl, onProgress, opts = {}) {
  console.log('Downloading HLS:', playlistUrl);

  // Extract base URL for Referer header
  const urlObj = new URL(playlistUrl);
  // Prefer parent page referer if provided, else use playlist origin root
  const referer = (opts.referer && typeof opts.referer === 'string') ? opts.referer : `${urlObj.protocol}//${urlObj.host}/`;

  // Fetch the playlist content (prefer frame fetch to bypass 403)
  let playlistContent = null;
  if (opts.preloadedPlaylistContent) {
    playlistContent = opts.preloadedPlaylistContent;
  } else if (typeof opts.frameFetchText === 'function') {
    try {
      playlistContent = await opts.frameFetchText(playlistUrl);
    } catch (e) {
      console.warn('frameFetchText failed for master playlist, falling back to fetch:', e);
    }
  }

  const tryFetchPlaylistText = async (url) => {
    if (typeof opts.frameFetchText === 'function') {
      try {
        return await opts.frameFetchText(url);
      } catch (e) {
        console.warn('frameFetchText failed:', e.message);
      }
    }
    const playlistResponse = await fetch(url, {
      credentials: 'include',
      headers: {
        'Accept': '*/*',
        'Accept-Language': 'en-US,en;q=0.9',
        'User-Agent': navigator.userAgent,
        'Sec-Fetch-Dest': 'empty',
        'Sec-Fetch-Mode': 'cors',
        'Sec-Fetch-Site': 'cross-site'
      }
    });

    console.log('HLS fetch response status:', playlistResponse.status, 'for', url);

    if (!playlistResponse.ok) {
      // If 403, the token may have expired - need fresh URL
      if (playlistResponse.status === 403) {
        throw new Error('HLS playlist access denied (403). The video URL may have expired. Please play the video again and retry.');
      }
      throw new Error(`Failed to fetch HLS playlist: ${playlistResponse.status}`);
    }

    return await playlistResponse.text();
  };

  if (!playlistContent) {
    // Try primary URL
    try {
      playlistContent = await tryFetchPlaylistText(playlistUrl);
    } catch (e) {
      // Try candidate playlists if provided
      if (Array.isArray(opts.candidatePlaylists)) {
        for (const cand of opts.candidatePlaylists) {
          try {
            playlistContent = await tryFetchPlaylistText(cand);
            if (playlistContent) {
              console.log('Loaded playlist from candidate:', cand);
              playlistUrl = cand;
              break;
            }
          } catch (e2) {
            console.warn('Candidate failed:', cand, e2.message);
          }
        }
      }
      if (!playlistContent) throw e;
    }
  }
  const playlist = parseHlsPlaylist(playlistContent, playlistUrl);

  // Check for DRM
  if (isDrmEncrypted(playlist)) {
    throw new Error('This HLS stream is DRM-protected and cannot be downloaded without playback.');
  }

  // Handle master playlist - select best variant
  if (playlist.type === 'master') {
    const variant = selectBestVariant(playlist);
    if (!variant) {
      throw new Error('No suitable variant found in HLS playlist');
    }

    console.log('Selected variant:', variant);

    // Fetch the variant playlist (prefer frame fetch)
    let variantContent = null;
    if (typeof opts.frameFetchText === 'function') {
      try {
        variantContent = await opts.frameFetchText(variant.uri);
      } catch (e) {
        console.warn('frameFetchText failed for variant playlist, falling back to fetch:', e);
      }
    }

    if (!variantContent) {
      const variantResponse = await fetch(variant.uri, {
        credentials: 'include',
        headers: {
          'Accept': '*/*',
          'Accept-Language': 'en-US,en;q=0.9',
          'User-Agent': navigator.userAgent
        }
      });

      if (!variantResponse.ok) {
        if (variantResponse.status === 403) {
          throw new Error('HLS variant playlist access denied (403). The video URL may have expired.');
        }
        throw new Error(`Failed to fetch variant playlist: ${variantResponse.status}`);
      }

      variantContent = await variantResponse.text();
    }
    // Resolve nested variant playlists if needed
    let currentUrl = variant.uri;
    let currentText = variantContent;
    let resolvedPlaylist = parseHlsPlaylist(currentText, currentUrl);

    const findFirstM3u8 = (text) => {
      const match = text.match(/[^#\n]*\.m3u8[^\n]*/i);
      return match ? match[0].trim() : null;
    };

    let depth = 0;
    while ((resolvedPlaylist.type === 'master' || resolvedPlaylist.segments.length === 0) && depth < 4) {
      const nextCandidate = resolvedPlaylist.type === 'master'
        ? (selectBestVariant(resolvedPlaylist)?.uri || findFirstM3u8(currentText))
        : findFirstM3u8(currentText);
      if (!nextCandidate) break;
      currentUrl = new URL(nextCandidate, currentUrl).href;
      try {
        currentText = await tryFetchPlaylistText(currentUrl);
      } catch (e) {
        console.warn('Nested playlist fetch failed:', e.message);
        break;
      }
      resolvedPlaylist = parseHlsPlaylist(currentText, currentUrl);
      depth++;
    }

    return downloadHlsSegments(resolvedPlaylist, currentUrl, onProgress, { referer: opts.referer, frameFetchArrayBuffer: opts.frameFetchArrayBuffer });
  }

  // Handle media playlist directly
  return downloadHlsSegments(playlist, playlistUrl, onProgress, { referer: opts.referer, frameFetchArrayBuffer: opts.frameFetchArrayBuffer });
}

async function downloadHlsSegments(playlist, baseUrl, onProgress, opts = {}) {
  if (playlist.segments.length === 0) {
    throw new Error('No segments found in HLS playlist');
  }

  // Extract origin for headers
  const urlObj = new URL(baseUrl);
  const referer = (opts.referer && typeof opts.referer === 'string') ? opts.referer : `${urlObj.protocol}//${urlObj.host}/`;
  const origin = opts.referer ? (new URL(opts.referer)).origin : urlObj.origin;

  // Handle AES-128 encryption
  let cryptoKey = null;
  if (isAes128Encrypted(playlist) && playlist.encryption?.uri) {
    console.log('HLS uses AES-128 encryption, fetching key...');
    cryptoKey = await fetchEncryptionKey(playlist.encryption.uri, referer, origin);
    if (cryptoKey) {
      console.log('Encryption key fetched successfully');
    } else {
      console.warn('Failed to fetch encryption key, segments may be corrupted');
    }
  }

  const totalSegments = playlist.segments.length;
  const chunks = [];

  for (let i = 0; i < totalSegments; i++) {
    const segment = playlist.segments[i];

    try {
      let data;
      if (typeof opts.frameFetchArrayBuffer === 'function') {
        // Fetch inside iframe context to bypass 403
        data = await opts.frameFetchArrayBuffer(segment.uri);
      } else {
        const response = await fetch(segment.uri, {
          credentials: 'include',
          headers: {
            'Accept': '*/*',
            'X-IMC-REF': referer
          }
        });
        if (!response.ok) {
          console.warn(`Failed to fetch segment ${i}: ${response.status}`);
          continue;
        }
        data = await response.arrayBuffer();
      }

      // Try to infer audio type from headers or URL
      const ct = (response.headers.get('content-type') || '').toLowerCase();
      const urlLower = (segment.uri || '').toLowerCase();
      if (ct.includes('audio/aac') || urlLower.endsWith('.aac')) {
        inferredAudioType = 'audio/aac';
      } else if (ct.includes('audio/mp4') || urlLower.endsWith('.m4a')) {
        inferredAudioType = 'audio/mp4';
      }

      // Decrypt if we have a key
      if (cryptoKey && segment.key?.method === 'AES-128') {
        try {
          // IV is either specified or derived from media sequence number
          let iv;
          if (segment.key.iv) {
            // Parse hex IV
            iv = hexToBytes(segment.key.iv.replace('0x', ''));
          } else {
            // Use segment sequence number as IV (big-endian 128-bit)
            iv = new Uint8Array(16);
            const seqNum = playlist.mediaSequence + i;
            const view = new DataView(iv.buffer);
            view.setUint32(12, seqNum, false); // Last 4 bytes, big-endian
          }

          data = await decryptAes128(data, cryptoKey, iv);
          console.log(`Decrypted segment ${i}`);
        } catch (decryptError) {
          console.warn(`Failed to decrypt segment ${i}:`, decryptError);
        }
      }

      chunks.push(new Uint8Array(data));
      onProgress((i + 1) / totalSegments);
    } catch (error) {
      console.warn(`Error fetching segment ${i}:`, error);
    }
  }

  if (chunks.length === 0) {
    throw new Error('Failed to download any HLS segments');
  }

  // Concatenate all segments
  const totalLength = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const combined = new Uint8Array(totalLength);
  let offset = 0;

  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.length;
  }

  // Prefer an audio mime if we inferred a consistent audio stream
  const mimeType = inferredAudioType || 'video/mp2t';
  return new Blob([combined], { type: mimeType });
}

// Fetch AES-128 encryption key
async function fetchEncryptionKey(keyUri, referer, origin) {
  try {
    const response = await fetch(keyUri, {
      credentials: 'include',
      headers: {
        'Accept': '*/*',
        'Referer': referer || '',
        'Origin': origin || ''
      }
    });

    if (!response.ok) {
      console.warn(`Failed to fetch encryption key: ${response.status}`);
      return null;
    }

    const keyData = await response.arrayBuffer();

    // Import key for AES-CBC decryption
    const cryptoKey = await crypto.subtle.importKey(
      'raw',
      keyData,
      { name: 'AES-CBC', length: 128 },
      false,
      ['decrypt']
    );

    return cryptoKey;
  } catch (error) {
    console.error('Error fetching encryption key:', error);
    return null;
  }
}

// Decrypt data using AES-128-CBC
async function decryptAes128(encryptedData, key, iv) {
  const decrypted = await crypto.subtle.decrypt(
    { name: 'AES-CBC', iv: iv },
    key,
    encryptedData
  );
  return decrypted;
}

// Convert hex string to byte array
function hexToBytes(hex) {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2) {
    bytes[i / 2] = parseInt(hex.substr(i, 2), 16);
  }
  return bytes;
}

async function downloadDash(mpdUrl, onProgress) {
  console.log('Downloading DASH:', mpdUrl);

  // Fetch the MPD manifest
  const mpdResponse = await fetch(mpdUrl, {
    credentials: 'include'
  });

  if (!mpdResponse.ok) {
    throw new Error(`Failed to fetch DASH manifest: ${mpdResponse.status}`);
  }

  const mpdContent = await mpdResponse.text();

  // Parse MPD (simplified - full DASH parsing is complex)
  const parser = new DOMParser();
  const mpd = parser.parseFromString(mpdContent, 'text/xml');

  // Check for DRM
  const contentProtection = mpd.querySelectorAll('ContentProtection');
  if (contentProtection.length > 0) {
    const schemes = Array.from(contentProtection).map(cp =>
      cp.getAttribute('schemeIdUri') || ''
    );

    const drmSchemes = [
      'urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed', // Widevine
      'urn:uuid:9a04f079-9840-4286-ab92-e65be0885f95', // PlayReady
      'urn:uuid:94ce86fb-07ff-4f43-adb8-93d2fa968ca2'  // FairPlay
    ];

    if (schemes.some(s => drmSchemes.some(drm => s.includes(drm)))) {
      throw new Error('This DASH stream is DRM-protected and cannot be downloaded without playback.');
    }
  }

  // Find audio adaptation set (prefer audio-only)
  let adaptationSet = mpd.querySelector('AdaptationSet[contentType="audio"]') ||
                      mpd.querySelector('AdaptationSet[mimeType^="audio"]');

  // If no audio-only, use video
  if (!adaptationSet) {
    adaptationSet = mpd.querySelector('AdaptationSet[contentType="video"]') ||
                    mpd.querySelector('AdaptationSet');
  }

  if (!adaptationSet) {
    throw new Error('No suitable adaptation set found in DASH manifest');
  }

  // Get representations (sorted by bandwidth, prefer lowest)
  const representations = Array.from(adaptationSet.querySelectorAll('Representation'));
  representations.sort((a, b) =>
    (parseInt(a.getAttribute('bandwidth')) || 0) -
    (parseInt(b.getAttribute('bandwidth')) || 0)
  );

  const representation = representations[0];
  if (!representation) {
    throw new Error('No representation found in DASH manifest');
  }

  // Get segment template or base URL
  const segmentTemplate = adaptationSet.querySelector('SegmentTemplate') ||
                          representation.querySelector('SegmentTemplate');
  const baseUrl = representation.querySelector('BaseURL')?.textContent;

  if (baseUrl) {
    // Single file representation
    const fullUrl = new URL(baseUrl, mpdUrl).href;
    return downloadDirectFile(fullUrl, onProgress);
  }

  if (!segmentTemplate) {
    throw new Error('Unsupported DASH format: no segment template or base URL');
  }

  // Download segments based on template
  return downloadDashSegments(segmentTemplate, representation, mpdUrl, onProgress);
}

async function downloadDashSegments(template, representation, mpdUrl, onProgress) {
  const media = template.getAttribute('media');
  const init = template.getAttribute('initialization');
  const startNumber = parseInt(template.getAttribute('startNumber')) || 1;
  const duration = parseInt(template.getAttribute('duration'));
  const timescale = parseInt(template.getAttribute('timescale')) || 1;

  const repId = representation.getAttribute('id');
  const bandwidth = representation.getAttribute('bandwidth');

  const baseUrl = new URL(mpdUrl);
  const chunks = [];

  // Download initialization segment
  if (init) {
    const initUrl = new URL(
      init.replace('$RepresentationID$', repId).replace('$Bandwidth$', bandwidth),
      baseUrl
    ).href;

    const response = await fetch(initUrl, { credentials: 'include' });
    if (response.ok) {
      chunks.push(new Uint8Array(await response.arrayBuffer()));
    }
  }

  // Calculate approximate number of segments
  const totalDuration = representation.closest('Period')?.getAttribute('duration') ||
                       template.closest('MPD')?.getAttribute('mediaPresentationDuration');

  let numSegments = 100; // Default guess
  if (totalDuration && duration) {
    // Parse ISO 8601 duration (simplified)
    const match = totalDuration.match(/PT(\d+)M?(\d*)S?/);
    if (match) {
      const seconds = (parseInt(match[1]) || 0) * 60 + (parseInt(match[2]) || 0);
      numSegments = Math.ceil(seconds * timescale / duration);
    }
  }

  // Download segments
  for (let i = startNumber; i < startNumber + numSegments; i++) {
    const segmentUrl = new URL(
      media
        .replace('$RepresentationID$', repId)
        .replace('$Bandwidth$', bandwidth)
        .replace('$Number$', i.toString())
        .replace(/\$Number%(\d+)d\$/, (_, width) => i.toString().padStart(parseInt(width), '0')),
      baseUrl
    ).href;

    try {
      const response = await fetch(segmentUrl, { credentials: 'include' });

      if (!response.ok) {
        // Assume we've reached the end
        if (response.status === 404) break;
        continue;
      }

      chunks.push(new Uint8Array(await response.arrayBuffer()));
      onProgress(i / numSegments);
    } catch (error) {
      console.warn(`Error fetching segment ${i}:`, error);
      break;
    }
  }

  if (chunks.length === 0) {
    throw new Error('Failed to download any DASH segments');
  }

  // Concatenate
  const totalLength = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const combined = new Uint8Array(totalLength);
  let offset = 0;

  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.length;
  }

  return new Blob([combined], { type: 'video/mp4' });
}
