// Content script for detecting video iframes on lesson pages

(function() {
  'use strict';

  const VIDEO_IFRAME_PATTERNS = [
    /imcvideo\.com\/e\/([a-zA-Z0-9]+)/,
    /imcvideo\.com\/embed\/([a-zA-Z0-9]+)/,
    /vimeo\.com\/video\/(\d+)/,
    /youtube\.com\/embed\/([a-zA-Z0-9_-]+)/,
    /player\.vimeo\.com\/video\/(\d+)/
  ];

  function extractVideoId(src) {
    for (const pattern of VIDEO_IFRAME_PATTERNS) {
      const match = src.match(pattern);
      if (match) {
        return {
          id: match[1],
          platform: src.includes('imcvideo') ? 'imcvideo' :
                    src.includes('vimeo') ? 'vimeo' :
                    src.includes('youtube') ? 'youtube' : 'unknown'
        };
      }
    }
    return null;
  }

  function findNearestHeading(element) {
    let current = element;

    // Walk backwards through siblings and parent's previous siblings
    while (current) {
      // Check previous siblings
      let sibling = current.previousElementSibling;
      while (sibling) {
        // Check if sibling is a heading
        if (sibling.matches('h1, h2, h3, h4, h5, h6')) {
          return sibling.textContent.trim();
        }
        // Check for headings inside the sibling
        const headings = sibling.querySelectorAll('h1, h2, h3, h4, h5, h6');
        if (headings.length > 0) {
          return headings[headings.length - 1].textContent.trim();
        }
        sibling = sibling.previousElementSibling;
      }

      // Move to parent
      current = current.parentElement;

      // Check if parent itself is a heading
      if (current && current.matches('h1, h2, h3, h4, h5, h6')) {
        return current.textContent.trim();
      }
    }

    return null;
  }

  function detectVideoIframes() {
    const iframes = document.querySelectorAll('iframe');
    const videos = [];

    iframes.forEach((iframe, index) => {
      const src = iframe.src || iframe.getAttribute('data-src') || '';
      const videoInfo = extractVideoId(src);

      if (videoInfo) {
        const title = findNearestHeading(iframe) ||
                      findNearestHeading(iframe.parentElement) ||
                      `Video ${index + 1}`;

        videos.push({
          index,
          id: videoInfo.id,
          platform: videoInfo.platform,
          src: src,
          title: title,
          width: iframe.width || iframe.offsetWidth,
          height: iframe.height || iframe.offsetHeight
        });
      }
    });

    return videos;
  }

  function sendVideoList() {
    const videos = detectVideoIframes();
    chrome.runtime.sendMessage({
      type: 'VIDEOS_DETECTED',
      videos: videos,
      pageUrl: window.location.href,
      pageTitle: document.title
    });
  }

  // Initial detection
  if (document.readyState === 'complete') {
    sendVideoList();
  } else {
    window.addEventListener('load', sendVideoList);
  }

  // Watch for dynamic content changes
  const observer = new MutationObserver((mutations) => {
    let hasNewIframes = false;
    for (const mutation of mutations) {
      if (mutation.type === 'childList') {
        for (const node of mutation.addedNodes) {
          if (node.nodeType === Node.ELEMENT_NODE) {
            if (node.tagName === 'IFRAME' || node.querySelector?.('iframe')) {
              hasNewIframes = true;
              break;
            }
          }
        }
      }
      if (hasNewIframes) break;
    }

    if (hasNewIframes) {
      // Debounce the update
      clearTimeout(window._videoDetectTimeout);
      window._videoDetectTimeout = setTimeout(sendVideoList, 500);
    }
  });

  observer.observe(document.body, {
    childList: true,
    subtree: true
  });

  // Listen for requests from popup and service worker
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.type === 'GET_VIDEOS') {
      const videos = detectVideoIframes();
      sendResponse({
        videos: videos,
        pageUrl: window.location.href,
        pageTitle: document.title
      });
      return true;
    }

    // Fetch embed page from content script context (has proper referer/cookies)
    if (message.type === 'FETCH_EMBED_PAGE') {
      fetchEmbedPage(message.url)
        .then(result => sendResponse(result))
        .catch(err => sendResponse({ error: err.message }));
      return true; // Keep channel open for async response
    }

    // Discover media URL from content script context
    if (message.type === 'DISCOVER_MEDIA') {
      discoverMediaFromPage(message.video)
        .then(result => sendResponse(result))
        .catch(err => sendResponse({ error: err.message }));
      return true;
    }
  });

  // Fetch embed page with page context (proper referer)
  async function fetchEmbedPage(url) {
    try {
      console.log('[Content] Fetching embed page:', url);
      const response = await fetch(url, {
        credentials: 'include',
        headers: {
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
        }
      });

      if (!response.ok) {
        return { error: `HTTP ${response.status}` };
      }

      const html = await response.text();
      console.log('[Content] Embed page fetched, length:', html.length);
      return { html };
    } catch (err) {
      console.error('[Content] Fetch error:', err);
      return { error: err.message };
    }
  }

  // Discover media URL by analyzing embed page and trying API calls
  async function discoverMediaFromPage(video) {
    console.log('[Content] Discovering media for:', video);

    // First, fetch the embed page
    const embedResult = await fetchEmbedPage(video.src);
    if (embedResult.error) {
      console.log('[Content] Embed fetch failed:', embedResult.error);
    }

    if (embedResult.html) {
      // Try to extract video URL from HTML
      const mediaUrl = extractMediaFromHtml(embedResult.html, video);
      if (mediaUrl) {
        return mediaUrl;
      }
    }

    // Try known API patterns with page context
    const apiResult = await tryApiPatterns(video);
    if (apiResult) {
      return apiResult;
    }

    return { error: 'Could not discover media URL' };
  }

  function extractMediaFromHtml(html, video) {
    console.log('[Content] Analyzing HTML for video sources...');
    console.log('[Content] HTML preview:', html.substring(0, 1000));

    // Pattern 1: Look for direct video/source tags
    const sourceMatch = html.match(/<source[^>]+src=["']([^"']+\.(?:mp4|m3u8|webm)[^"']*)["']/i);
    if (sourceMatch) {
      console.log('[Content] Found source tag:', sourceMatch[1]);
      return { url: sourceMatch[1], type: getMediaType(sourceMatch[1]) };
    }

    // Pattern 2: Look for file/src in JavaScript
    const patterns = [
      /file\s*[:=]\s*["']([^"']+\.(?:mp4|m3u8|webm)[^"']*)["']/gi,
      /src\s*[:=]\s*["']([^"']+\.(?:mp4|m3u8|webm)[^"']*)["']/gi,
      /source\s*[:=]\s*["']([^"']+\.(?:mp4|m3u8|webm)[^"']*)["']/gi,
      /video_url\s*[:=]\s*["']([^"']+)["']/gi,
      /["'](https?:\/\/[^"']+\.(?:mp4|m3u8|webm)[^"']*)["']/gi,
      /sources\s*:\s*\[\s*\{[^}]*["']?(?:file|src)["']?\s*:\s*["']([^"']+)["']/gi
    ];

    for (const pattern of patterns) {
      pattern.lastIndex = 0;
      const match = pattern.exec(html);
      if (match && match[1] && !match[1].includes('blob:')) {
        console.log('[Content] Found media URL:', match[1]);
        return { url: match[1], type: getMediaType(match[1]) };
      }
    }

    // Pattern 3: Look for packed/encoded JavaScript that might contain URLs
    const packedMatch = html.match(/eval\(function\(p,a,c,k,e,[dr]\).*?\)\)/);
    if (packedMatch) {
      console.log('[Content] Found packed JavaScript, attempting to decode...');
      try {
        const unpacked = unpackJs(packedMatch[0]);
        if (unpacked) {
          const urlMatch = unpacked.match(/["'](https?:\/\/[^"']+\.(?:mp4|m3u8)[^"']*)["']/);
          if (urlMatch) {
            console.log('[Content] Found URL in packed JS:', urlMatch[1]);
            return { url: urlMatch[1], type: getMediaType(urlMatch[1]) };
          }
        }
      } catch (e) {
        console.log('[Content] Failed to unpack JS:', e);
      }
    }

    console.log('[Content] No media URL found in HTML');
    return null;
  }

  async function tryApiPatterns(video) {
    const videoId = video.id;
    console.log('[Content] Trying API patterns for ID:', videoId);

    // Try POST request to api/source (common pattern for this type of player)
    try {
      const response = await fetch('https://imcvideo.com/api/source/' + videoId, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'X-Requested-With': 'XMLHttpRequest'
        },
        body: 'r=' + encodeURIComponent(window.location.origin) + '&d=imcvideo.com'
      });

      if (response.ok) {
        const data = await response.json();
        console.log('[Content] API response:', data);
        if (data.data && Array.isArray(data.data)) {
          // Usually returns array of sources with different qualities
          const source = data.data[0];
          if (source && source.file) {
            return { url: source.file, type: getMediaType(source.file) };
          }
        }
      }
    } catch (e) {
      console.log('[Content] API call failed:', e);
    }

    return null;
  }

  function getMediaType(url) {
    const lower = url.toLowerCase();
    if (lower.includes('.m3u8')) return 'hls';
    if (lower.includes('.mpd')) return 'dash';
    if (lower.includes('.mp4')) return 'mp4';
    if (lower.includes('.webm')) return 'webm';
    return 'unknown';
  }

  // Simple JavaScript unpacker for common obfuscation
  function unpackJs(packed) {
    // This is a simplified unpacker - may not work for all cases
    try {
      // Try to evaluate in a sandboxed way
      const match = packed.match(/}\('(.+)',(\d+),(\d+),'([^']+)'\.split/);
      if (match) {
        const [, p, a, c, k] = match;
        const keywords = k.split('|');
        let unpacked = p;
        for (let i = 0; i < keywords.length; i++) {
          if (keywords[i]) {
            const regex = new RegExp('\\b' + i.toString(36) + '\\b', 'g');
            unpacked = unpacked.replace(regex, keywords[i]);
          }
        }
        return unpacked;
      }
    } catch (e) {
      console.log('[Content] Unpack error:', e);
    }
    return null;
  }

})();
