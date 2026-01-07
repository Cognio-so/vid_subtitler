// Media Downloader - Handles downloading MP4, HLS, and DASH content

import { parseHlsPlaylist, selectBestVariant, isDrmEncrypted, isAes128Encrypted } from './hls-parser.js';

/**
 * Download media from the discovered URL
 * @param {Object} mediaInfo - Media info with url and type
 * @param {Function} onProgress - Progress callback (0-1)
 * @returns {Blob} - Downloaded media as a Blob
 */
export async function downloadMedia(mediaInfo, onProgress = () => {}) {
  console.log('Downloading media:', mediaInfo);

  switch (mediaInfo.type) {
    case 'mp4':
    case 'webm':
    case 'm4v':
    case 'mp3':
    case 'm4a':
      return downloadDirectFile(mediaInfo.url, onProgress);

    case 'hls':
      return downloadHls(mediaInfo.url, onProgress);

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

async function downloadHls(playlistUrl, onProgress) {
  console.log('Downloading HLS:', playlistUrl);

  // Fetch the playlist
  const playlistResponse = await fetch(playlistUrl, {
    credentials: 'include'
  });

  if (!playlistResponse.ok) {
    throw new Error(`Failed to fetch HLS playlist: ${playlistResponse.status}`);
  }

  const playlistContent = await playlistResponse.text();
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

    // Fetch the variant playlist
    const variantResponse = await fetch(variant.uri, {
      credentials: 'include'
    });

    if (!variantResponse.ok) {
      throw new Error(`Failed to fetch variant playlist: ${variantResponse.status}`);
    }

    const variantContent = await variantResponse.text();
    const variantPlaylist = parseHlsPlaylist(variantContent, variant.uri);

    return downloadHlsSegments(variantPlaylist, onProgress);
  }

  // Handle media playlist directly
  return downloadHlsSegments(playlist, onProgress);
}

async function downloadHlsSegments(playlist, onProgress) {
  if (playlist.segments.length === 0) {
    throw new Error('No segments found in HLS playlist');
  }

  // Check for encryption
  if (isAes128Encrypted(playlist)) {
    // Could potentially decrypt AES-128 if we have the key
    // For now, we'll try to fetch segments anyway as some players
    // handle encryption client-side
    console.warn('HLS uses AES-128 encryption, attempting to fetch anyway');
  }

  const totalSegments = playlist.segments.length;
  const chunks = [];

  for (let i = 0; i < totalSegments; i++) {
    const segment = playlist.segments[i];

    try {
      const response = await fetch(segment.uri, {
        credentials: 'include'
      });

      if (!response.ok) {
        console.warn(`Failed to fetch segment ${i}: ${response.status}`);
        continue;
      }

      const data = await response.arrayBuffer();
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

  return new Blob([combined], { type: 'video/mp2t' });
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
