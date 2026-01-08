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
export async function discoverMediaUrl(video, pageInfo = null) {
  console.log('Discovering media for:', video);
  console.log('Page info:', pageInfo);

  // Strategy 1: Try known imcvideo.com API patterns first
  const apiResult = await tryImcvideoApi(video, pageInfo);
  if (apiResult) {
    console.log('Found via API:', apiResult);
    return apiResult;
  }

  // Strategy 2: Fetch and parse the iframe embed page
  const embedResult = await parseEmbedPage(video);
  if (embedResult) {
    console.log('Found via embed page:', embedResult);
    return embedResult;
  }

  // Strategy 3: Try known API endpoints
  const genericApiResult = await tryApiEndpoints(video);
  if (genericApiResult) {
    console.log('Found via generic API:', genericApiResult);
    return genericApiResult;
  }

  console.log('All discovery strategies failed');
  return null;
}

/**
 * Try imcvideo.com specific API patterns
 */
async function tryImcvideoApi(video, pageInfo = null) {
  if (video.platform !== 'imcvideo') {
    return null;
  }

  const videoId = video.id;
  const parentPageUrl = pageInfo?.url || 'https://imarketing.courses/';
  console.log('Trying imcvideo API patterns for ID:', videoId);
  console.log('Parent page URL:', parentPageUrl);

  // STRATEGY 1: Check if iframe src has video path hint in query string
  // Pattern: https://imcvideo.com/e/{id}?s1.imcvideo.com/i/XX/XXXXX/{id}
  const srcUrl = new URL(video.src);
  const queryHint = srcUrl.search.substring(1); // Remove leading ?
  if (queryHint && queryHint.includes('imcvideo.com')) {
    const hintUrl = 'https://' + queryHint;
    console.log('Found URL hint in query string:', hintUrl);

    // Try with .mp4 extension
    const mp4Url = hintUrl + '.mp4';
    console.log('Trying hinted MP4 URL:', mp4Url);
    try {
      const response = await fetch(mp4Url, { method: 'HEAD', credentials: 'include' });
      if (response.ok) {
        console.log('SUCCESS! Found video at:', mp4Url);
        return { url: mp4Url, type: 'mp4', isDrm: false };
      }
    } catch (e) {
      console.log('Hint URL failed:', e.message);
    }
  }

  // STRATEGY 2: First fetch embed page to establish Cloudflare cookies/session
  // Then POST to /dl with proper context
  console.log('>>> Step 1: Fetching embed page to establish session...');
  try {
    const embedResponse = await fetch(video.src, {
      credentials: 'include',
      headers: {
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Referer': parentPageUrl
      }
    });
    console.log('Embed page fetch status:', embedResponse.status);
    // Just read to complete the request and store any cookies
    await embedResponse.text();
  } catch (e) {
    console.log('Embed page pre-fetch failed:', e.message);
  }

  // Now POST to /dl with established session
  console.log('>>> Step 2: POST to /dl endpoint...');
  try {
    const formData = new URLSearchParams();
    formData.append('op', 'embed');
    formData.append('file_code', videoId);
    formData.append('auto', '1');
    // The referer field should be the parent page URL (where iframe is embedded)
    formData.append('referer', parentPageUrl);

    console.log('POST body:', formData.toString());

    const response = await fetch('https://imcvideo.com/dl', {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Referer': video.src  // HTTP Referer should be the embed page
      },
      body: formData.toString()
    });

    console.log('/dl response status:', response.status);

    if (response.ok) {
      const html = await response.text();
      console.log('/dl response length:', html.length);
      console.log('/dl response preview:', html.substring(0, 1000));

      // Check if still getting "Embeds disabled" error
      if (html.includes('Embeds disabled')) {
        console.log('/dl returned Embeds disabled - trying content script approach...');
        // The issue is Cloudflare/session validation - need to use content script
      } else {
        // Log full response for debugging
        console.log('=== /dl FULL RESPONSE START ===');
        for (let i = 0; i < html.length; i += 1000) {
          console.log(`/dl[${i}-${Math.min(i+1000, html.length)}]:`, html.substring(i, i + 1000));
        }
        console.log('=== /dl FULL RESPONSE END ===');

        // Look for video URL in the response
        const mediaUrl = extractMediaFromDlResponse(html);
        if (mediaUrl) {
          console.log('Found media URL from /dl:', mediaUrl);
          return {
            url: mediaUrl,
            type: getMediaType(mediaUrl),
            isDrm: false
          };
        }
      }
    } else {
      console.log('/dl returned non-OK status:', response.status);
      const text = await response.text();
      console.log('/dl error response:', text.substring(0, 500));
    }
  } catch (e) {
    console.log('/dl POST failed with error:', e.message, e);
  }

  // STRATEGY 2: Try direct URL patterns
  const apiPatterns = [
    `https://imcvideo.com/api/source/${videoId}`,
    `https://imcvideo.com/api/video/${videoId}`,
    `https://s1.imcvideo.com/v/${videoId}.mp4`,
    `https://s2.imcvideo.com/v/${videoId}.mp4`,
    `https://s1.imcvideo.com/i/${videoId}/${videoId}.mp4`,
  ];

  for (const url of apiPatterns) {
    try {
      console.log('Trying API URL:', url);
      const response = await fetch(url, {
        credentials: 'include',
        headers: {
          'Accept': 'application/json, */*',
          'Referer': video.src
        }
      });

      if (response.ok) {
        const contentType = response.headers.get('content-type') || '';

        // If it's JSON, parse and look for video URL
        if (contentType.includes('json')) {
          const data = await response.json();
          console.log('API response:', data);
          const mediaUrl = findMediaInConfig(data);
          if (mediaUrl) {
            return {
              url: makeAbsoluteUrl(mediaUrl, video.src),
              type: getMediaType(mediaUrl),
              isDrm: false
            };
          }
        }
        // If it's a direct media file
        else if (contentType.includes('video') || contentType.includes('audio')) {
          return {
            url: url,
            type: getMediaType(url),
            isDrm: false
          };
        }
      }
    } catch (e) {
      console.log('API pattern failed:', url, e.message);
    }
  }

  return null;
}

/**
 * Extract media URL from /dl response HTML
 */
function extractMediaFromDlResponse(html) {
  // Pattern 1: JW Player sources
  const jwMatch = html.match(/sources\s*:\s*\[\s*\{[^}]*file\s*:\s*["']([^"']+)["']/);
  if (jwMatch) {
    return jwMatch[1];
  }

  // Pattern 2: video.js or HTML5 source
  const sourceMatch = html.match(/<source[^>]+src=["']([^"']+)["']/i);
  if (sourceMatch) {
    return sourceMatch[1];
  }

  // Pattern 3: Direct file assignment
  const fileMatch = html.match(/file\s*[:=]\s*["']([^"']+\.(?:mp4|m3u8|webm)[^"']*)["']/i);
  if (fileMatch) {
    return fileMatch[1];
  }

  // Pattern 4: src in script
  const srcMatch = html.match(/src\s*[:=]\s*["'](https?:\/\/[^"']+\.(?:mp4|m3u8|webm)[^"']*)["']/i);
  if (srcMatch) {
    return srcMatch[1];
  }

  // Pattern 5: Any URL ending in video extension
  const urlMatch = html.match(/(https?:\/\/[^\s"'<>]+\.(?:mp4|m3u8|webm))/i);
  if (urlMatch) {
    return urlMatch[1];
  }

  // Pattern 6: Look for packed JavaScript and decode it
  const packedMatch = html.match(/eval\(function\(p,a,c,k,e,[dr]\)\{.*?\}\.split\('\|'\)\)\)/s);
  if (packedMatch) {
    console.log('Found packed JS in /dl response, decoding...');
    try {
      const unpacked = unpackDeanEdwards(packedMatch[0]);
      if (unpacked) {
        console.log('Unpacked /dl JS:', unpacked.substring(0, 500));
        const url = findUrlInText(unpacked);
        if (url) {
          return url;
        }
      }
    } catch (e) {
      console.log('Failed to unpack:', e.message);
    }
  }

  return null;
}

async function parseEmbedPage(video) {
  try {
    console.log('Fetching embed page:', video.src);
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
    console.log('Embed page HTML length:', html.length);
    console.log('Embed page first 500 chars:', html.substring(0, 500));

    // Log entire HTML for debugging (in chunks to avoid truncation)
    console.log('=== FULL HTML START ===');
    for (let i = 0; i < html.length; i += 1000) {
      console.log(`HTML[${i}-${Math.min(i+1000, html.length)}]:`, html.substring(i, i + 1000));
    }
    console.log('=== FULL HTML END ===');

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

    // Try to find and decode packed JavaScript
    const packedResult = extractFromPackedJs(html, video);
    if (packedResult) {
      return packedResult;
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

/**
 * Use Chrome Debugger API to capture video URL when user clicks play
 * This is called from service worker when other methods fail
 */
export async function captureVideoUrlViaDebugger(tabId, video) {
  return new Promise(async (resolve, reject) => {
    let detached = false;
    let capturedUrl = null;
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error('Timeout waiting for video URL. Please click play on the video.'));
    }, 30000);

    const cleanup = async () => {
      if (detached) return;
      detached = true;
      clearTimeout(timeout);
      chrome.debugger.onEvent.removeListener(eventHandler);
      try {
        await chrome.debugger.detach({ tabId });
      } catch (e) {
        // Already detached
      }
    };

    const eventHandler = async (source, method, params) => {
      if (source.tabId !== tabId) return;

      if (method === 'Network.requestWillBeSent') {
        const url = params.request.url.toLowerCase();
        // Look for video file requests
        if (url.includes('.mp4') || url.includes('.m3u8') || url.includes('.webm') ||
            url.includes('video') || url.includes('stream')) {
          console.log('[Debugger] Captured potential video URL:', params.request.url);

          // Verify it's actually a media file
          if (url.includes('.mp4') || url.includes('.m3u8') || url.includes('.webm')) {
            capturedUrl = params.request.url;
            await cleanup();
            resolve({
              url: capturedUrl,
              type: getMediaType(capturedUrl),
              isDrm: false
            });
          }
        }
      }

      // Also check response headers for content-type
      if (method === 'Network.responseReceived') {
        const contentType = params.response.headers?.['content-type'] || '';
        if (contentType.includes('video') || contentType.includes('mpegurl') ||
            contentType.includes('application/x-mpegURL')) {
          console.log('[Debugger] Found video response:', params.response.url);
          capturedUrl = params.response.url;
          await cleanup();
          resolve({
            url: capturedUrl,
            type: getMediaType(capturedUrl),
            isDrm: false
          });
        }
      }
    };

    try {
      // Attach debugger to the tab
      await chrome.debugger.attach({ tabId }, '1.3');
      console.log('[Debugger] Attached to tab', tabId);

      // Enable network monitoring
      await chrome.debugger.sendCommand({ tabId }, 'Network.enable');
      console.log('[Debugger] Network monitoring enabled');

      // Listen for network events
      chrome.debugger.onEvent.addListener(eventHandler);

      // The user needs to click play - we're just listening
      console.log('[Debugger] Waiting for user to click play...');

    } catch (error) {
      await cleanup();
      reject(new Error('Failed to attach debugger: ' + error.message));
    }
  });
}

async function tryDebuggerDiscovery(video) {
  // This is now implemented via captureVideoUrlViaDebugger
  // Called from service worker when other methods fail
  return null;
}

/**
 * Extract video URL from packed/obfuscated JavaScript
 */
function extractFromPackedJs(html, video) {
  console.log('Looking for packed JavaScript...');

  // Pattern 1: eval(function(p,a,c,k,e,d) - Dean Edwards packer
  const packedMatch = html.match(/eval\(function\(p,a,c,k,e,[dr]\)\{.*?\}\.split\('\|'\)\)\)/s);
  if (packedMatch) {
    console.log('Found packed JS (Dean Edwards style)');
    try {
      const unpacked = unpackDeanEdwards(packedMatch[0]);
      console.log('Unpacked JS:', unpacked?.substring(0, 500));
      if (unpacked) {
        const url = findUrlInText(unpacked);
        if (url) {
          console.log('Found URL in unpacked JS:', url);
          return { url: makeAbsoluteUrl(url, video.src), type: getMediaType(url), isDrm: false };
        }
      }
    } catch (e) {
      console.log('Failed to unpack Dean Edwards:', e.message);
    }
  }

  // Pattern 2: Look for base64 encoded data
  const base64Match = html.match(/atob\(['"]([A-Za-z0-9+/=]+)['"]\)/);
  if (base64Match) {
    console.log('Found base64 encoded data');
    try {
      const decoded = atob(base64Match[1]);
      console.log('Decoded base64:', decoded);
      const url = findUrlInText(decoded);
      if (url) {
        return { url: makeAbsoluteUrl(url, video.src), type: getMediaType(url), isDrm: false };
      }
    } catch (e) {
      console.log('Failed to decode base64:', e.message);
    }
  }

  // Pattern 3: Look for hex-encoded strings
  const hexMatch = html.match(/\\x[0-9a-fA-F]{2}(?:\\x[0-9a-fA-F]{2})+/g);
  if (hexMatch) {
    for (const hex of hexMatch) {
      try {
        const decoded = hex.replace(/\\x([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
        if (decoded.includes('http') || decoded.includes('.mp4') || decoded.includes('.m3u8')) {
          console.log('Found URL in hex string:', decoded);
          const url = findUrlInText(decoded);
          if (url) {
            return { url: makeAbsoluteUrl(url, video.src), type: getMediaType(url), isDrm: false };
          }
        }
      } catch (e) {}
    }
  }

  // Pattern 4: Look for unicode escapes
  const unicodePattern = /\\u[0-9a-fA-F]{4}/g;
  if (unicodePattern.test(html)) {
    try {
      const decoded = html.replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
      const url = findUrlInText(decoded);
      if (url && !html.includes(url)) {
        console.log('Found URL in unicode decoded:', url);
        return { url: makeAbsoluteUrl(url, video.src), type: getMediaType(url), isDrm: false };
      }
    } catch (e) {}
  }

  return null;
}

/**
 * Find media URL in text
 */
function findUrlInText(text) {
  const patterns = [
    /(https?:\/\/[^\s"'<>]+\.(?:mp4|m3u8|webm|m4v)[^\s"'<>]*)/gi,
    /(https?:\/\/[^\s"'<>]*(?:video|stream|media|cdn)[^\s"'<>]*)/gi,
  ];

  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match) {
      // Clean up the URL
      let url = match[0].replace(/["'\\].*$/, '').replace(/[<>].*$/, '');
      if (isValidMediaUrl(url)) {
        return url;
      }
    }
  }
  return null;
}

/**
 * Unpack Dean Edwards packed JavaScript
 */
function unpackDeanEdwards(packed) {
  // Extract the components
  const match = packed.match(/}\('(.+)',\s*(\d+),\s*(\d+),\s*'([^']+)'\.split\('\|'\)/s);
  if (!match) {
    console.log('Could not parse packed JS structure');
    return null;
  }

  let [, p, a, c, k] = match;
  a = parseInt(a);
  c = parseInt(c);
  const keywords = k.split('|');

  // Create the decoder function
  const decode = (c) => {
    return (c < a ? '' : decode(parseInt(c / a))) +
           ((c = c % a) > 35 ? String.fromCharCode(c + 29) : c.toString(36));
  };

  // Replace encoded values with keywords
  let unpacked = p;
  while (c--) {
    if (keywords[c]) {
      const pattern = new RegExp('\\b' + decode(c) + '\\b', 'g');
      unpacked = unpacked.replace(pattern, keywords[c]);
    }
  }

  return unpacked;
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
