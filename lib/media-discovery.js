// Media URL Discovery - Finds video sources without requiring playback

import { parseHlsPlaylist } from './hls-parser.js';

// Known patterns for imcvideo.com and similar players
const PLAYER_PATTERNS = {
  imcvideo: {
    // Pattern to extract video config from embed page
    configPatterns: [
      /sources\s*:\s*\[([^\]]+)\]/,
      /file\s*:\s*["']([^"']+)["']/,
      /src\s*:\s*["']([^"']+\.(?:mp4|m3u8|mpd))["']/,
      /"source"\s*:\s*["']([^"']+)["']/,
      /video_url\s*=\s*["']([^"']+)["']/,
      /jwplayer\([^)]*\)\.setup\(\{[^}]*file\s*:\s*["']([^"']+)["']/,
      /videojs\([^)]*,\s*\{[^}]*sources\s*:\s*\[([^\]]+)\]/
    ],
    // Known endpoint patterns to try
    apiEndpoints: [
      '/api/video/{id}',
      '/v/{id}.json',
      '/embed/{id}/config',
      '/api/v1/video/{id}/sources'
    ]
  }
};

/**
 * Discover the media URL for a video embed
 * @param {Object} video - Video info from content script
 * @returns {Object|null} - Media info with url, type, and isDrm flag
 */
export async function discoverMediaUrl(video) {
  console.log('Discovering media for:', video);

  // Strategy 1: Fetch and parse the iframe embed page
  const embedResult = await parseEmbedPage(video);
  if (embedResult) {
    return embedResult;
  }

  // Strategy 2: Try known API endpoints
  const apiResult = await tryApiEndpoints(video);
  if (apiResult) {
    return apiResult;
  }

  // Strategy 3: Use Chrome Debugger API to capture network requests
  // This requires user interaction (the embed page loading triggers requests)
  const debuggerResult = await tryDebuggerDiscovery(video);
  if (debuggerResult) {
    return debuggerResult;
  }

  return null;
}

async function parseEmbedPage(video) {
  try {
    const response = await fetch(video.src, {
      credentials: 'include',
      headers: {
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'User-Agent': navigator.userAgent
      }
    });

    if (!response.ok) {
      console.log('Failed to fetch embed page:', response.status);
      return null;
    }

    const html = await response.text();

    // Check for DRM indicators
    if (isDrmProtected(html)) {
      return { isDrm: true };
    }

    // Try to find video source in the HTML
    const mediaUrl = extractMediaUrl(html, video);
    if (mediaUrl) {
      return mediaUrl;
    }

    // Look for JSON configuration in script tags
    const configResult = await extractPlayerConfig(html, video);
    if (configResult) {
      return configResult;
    }

  } catch (error) {
    console.error('Error parsing embed page:', error);
  }

  return null;
}

function isDrmProtected(html) {
  const drmIndicators = [
    'encrypted-media',
    'com.widevine.alpha',
    'com.apple.fairplay',
    'com.microsoft.playready',
    'eme-encryption',
    'drm-encryption',
    'LICENSE_REQUEST',
    'MediaKeySession',
    'requestMediaKeySystemAccess'
  ];

  const lowerHtml = html.toLowerCase();
  return drmIndicators.some(indicator =>
    lowerHtml.includes(indicator.toLowerCase())
  );
}

function extractMediaUrl(html, video) {
  // Look for direct video sources
  const patterns = [
    // Direct video tags
    /<source[^>]+src=["']([^"']+\.(?:mp4|webm|m4v))["'][^>]*>/gi,
    /<video[^>]+src=["']([^"']+\.(?:mp4|webm|m4v))["'][^>]*>/gi,

    // HLS playlists
    /["']([^"']+\.m3u8(?:\?[^"']*)?)["']/gi,

    // DASH manifests
    /["']([^"']+\.mpd(?:\?[^"']*)?)["']/gi,

    // Common player config patterns
    /file\s*[:=]\s*["']([^"']+\.(?:mp4|m3u8|mpd)[^"']*)["']/gi,
    /src\s*[:=]\s*["']([^"']+\.(?:mp4|m3u8|mpd)[^"']*)["']/gi,
    /source\s*[:=]\s*["']([^"']+\.(?:mp4|m3u8|mpd)[^"']*)["']/gi,
    /video_url\s*[:=]\s*["']([^"']+)["']/gi,
    /stream_url\s*[:=]\s*["']([^"']+)["']/gi
  ];

  for (const pattern of patterns) {
    pattern.lastIndex = 0; // Reset regex state
    let match;
    while ((match = pattern.exec(html)) !== null) {
      let url = match[1];

      // Skip data URIs and blob URLs
      if (url.startsWith('data:') || url.startsWith('blob:')) {
        continue;
      }

      // Make URL absolute if needed
      url = makeAbsoluteUrl(url, video.src);

      // Validate it looks like a media URL
      if (isValidMediaUrl(url)) {
        const type = getMediaType(url);
        return { url, type, isDrm: false };
      }
    }
  }

  return null;
}

async function extractPlayerConfig(html, video) {
  // Look for JSON configs in script tags
  const scriptPattern = /<script[^>]*>([\s\S]*?)<\/script>/gi;
  let match;

  while ((match = scriptPattern.exec(html)) !== null) {
    const scriptContent = match[1];

    // Skip external scripts and very short scripts
    if (scriptContent.length < 50) continue;

    // Try to find player configuration objects
    for (const pattern of PLAYER_PATTERNS.imcvideo.configPatterns) {
      const configMatch = scriptContent.match(pattern);
      if (configMatch) {
        let url = configMatch[1];

        // If it's a sources array, try to parse it
        if (url.includes('{') || url.includes('[')) {
          try {
            // Clean up the JSON-like string
            const cleaned = url
              .replace(/'/g, '"')
              .replace(/(\w+):/g, '"$1":');
            const parsed = JSON.parse(`[${cleaned}]`);

            if (Array.isArray(parsed)) {
              for (const source of parsed) {
                const srcUrl = source.file || source.src || source.url;
                if (srcUrl && isValidMediaUrl(srcUrl)) {
                  return {
                    url: makeAbsoluteUrl(srcUrl, video.src),
                    type: getMediaType(srcUrl),
                    isDrm: false
                  };
                }
              }
            }
          } catch (e) {
            // Not valid JSON, continue
          }
        } else if (isValidMediaUrl(url)) {
          return {
            url: makeAbsoluteUrl(url, video.src),
            type: getMediaType(url),
            isDrm: false
          };
        }
      }
    }
  }

  return null;
}

async function tryApiEndpoints(video) {
  const baseUrl = new URL(video.src);
  const endpoints = PLAYER_PATTERNS.imcvideo.apiEndpoints;

  for (const endpoint of endpoints) {
    const url = endpoint.replace('{id}', video.id);
    const fullUrl = `${baseUrl.origin}${url}`;

    try {
      const response = await fetch(fullUrl, {
        credentials: 'include',
        headers: {
          'Accept': 'application/json'
        }
      });

      if (response.ok) {
        const data = await response.json();
        const mediaUrl = findMediaInConfig(data);
        if (mediaUrl) {
          return {
            url: makeAbsoluteUrl(mediaUrl, video.src),
            type: getMediaType(mediaUrl),
            isDrm: false
          };
        }
      }
    } catch (error) {
      // Endpoint doesn't exist or returned error
    }
  }

  return null;
}

function findMediaInConfig(config, depth = 0) {
  if (depth > 5) return null; // Prevent infinite recursion

  if (typeof config === 'string') {
    if (isValidMediaUrl(config)) {
      return config;
    }
    return null;
  }

  if (Array.isArray(config)) {
    for (const item of config) {
      const result = findMediaInConfig(item, depth + 1);
      if (result) return result;
    }
    return null;
  }

  if (typeof config === 'object' && config !== null) {
    // Check common property names first
    const priorityKeys = ['file', 'src', 'url', 'source', 'stream', 'video_url', 'hls', 'mp4'];
    for (const key of priorityKeys) {
      if (config[key]) {
        const result = findMediaInConfig(config[key], depth + 1);
        if (result) return result;
      }
    }

    // Check all other keys
    for (const key of Object.keys(config)) {
      if (!priorityKeys.includes(key)) {
        const result = findMediaInConfig(config[key], depth + 1);
        if (result) return result;
      }
    }
  }

  return null;
}

async function tryDebuggerDiscovery(video) {
  // This would use Chrome Debugger API to capture network requests
  // when the embed page loads its resources
  // For now, we'll skip this as it requires tab attachment

  // The implementation would:
  // 1. Attach debugger to the tab
  // 2. Enable Network domain
  // 3. Trigger a reload of the iframe (or wait for existing requests)
  // 4. Capture .mp4, .m3u8, .mpd requests
  // 5. Detach debugger

  // This is a fallback mechanism and adds complexity
  // Will implement if the simpler methods don't work for the target site

  return null;
}

function makeAbsoluteUrl(url, baseUrl) {
  if (url.startsWith('http://') || url.startsWith('https://') || url.startsWith('//')) {
    if (url.startsWith('//')) {
      return 'https:' + url;
    }
    return url;
  }

  try {
    return new URL(url, baseUrl).href;
  } catch (e) {
    return url;
  }
}

function isValidMediaUrl(url) {
  if (!url || typeof url !== 'string') return false;

  // Check for media extensions
  const mediaExtensions = ['.mp4', '.m4v', '.webm', '.m3u8', '.mpd', '.mp3', '.m4a', '.wav'];
  const lowerUrl = url.toLowerCase().split('?')[0];

  return mediaExtensions.some(ext => lowerUrl.endsWith(ext)) ||
         url.includes('video') ||
         url.includes('stream') ||
         url.includes('media');
}

function getMediaType(url) {
  const lowerUrl = url.toLowerCase();

  if (lowerUrl.includes('.m3u8')) return 'hls';
  if (lowerUrl.includes('.mpd')) return 'dash';
  if (lowerUrl.includes('.mp4') || lowerUrl.includes('.m4v')) return 'mp4';
  if (lowerUrl.includes('.webm')) return 'webm';
  if (lowerUrl.includes('.mp3')) return 'mp3';
  if (lowerUrl.includes('.m4a')) return 'm4a';

  return 'unknown';
}
