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

  // Listen for requests from popup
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
  });

})();
