// Injected into all frames when needed. It listens for FRAME_FETCH_* messages
// and performs fetch() in the frame context (with credentials), returning
// text or ArrayBuffer bytes to the service worker.

(function() {
  const isReady = true;

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || !message.type) return;

    const { type, url, requestId } = message;

    if (type === 'FRAME_FETCH_TEXT' && url && requestId) {
      (async () => {
        try {
          const res = await fetch(url, { credentials: 'include' });
          const text = await res.text();
          chrome.runtime.sendMessage({
            type: 'FRAME_FETCH_TEXT_RESULT',
            requestId,
            ok: res.ok,
            status: res.status,
            url,
            text
          });
        } catch (e) {
          chrome.runtime.sendMessage({
            type: 'FRAME_FETCH_TEXT_RESULT',
            requestId,
            ok: false,
            status: 0,
            url,
            error: e.message
          });
        }
      })();
      return true;
    }

    if (type === 'FRAME_FETCH_ARRAYBUFFER' && url && requestId) {
      (async () => {
        try {
          const res = await fetch(url, { credentials: 'include' });
          const buf = await res.arrayBuffer();
          chrome.runtime.sendMessage({
            type: 'FRAME_FETCH_ARRAYBUFFER_RESULT',
            requestId,
            ok: res.ok,
            status: res.status,
            url,
            data: Array.from(new Uint8Array(buf))
          });
        } catch (e) {
          chrome.runtime.sendMessage({
            type: 'FRAME_FETCH_ARRAYBUFFER_RESULT',
            requestId,
            ok: false,
            status: 0,
            url,
            error: e.message
          });
        }
      })();
      return true;
    }
  });
})();

