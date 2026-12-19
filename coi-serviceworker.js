/**
 * coi-serviceworker.js
 * 自動為靜態網站（GitHub Pages / Netlify / localhost）注入 COOP & COEP 標頭，
 * 以啟用 SharedArrayBuffer 多核心零複製記憶體共享。
 */
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.cache === "only-if-cached" && req.mode !== "same-origin") return;

  // 只改寫同源回應（HTML / JS / CSS），外部 CDN (jsDelivr) 原本就帶 CORP: cross-origin
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res.status === 0) return res;
        const headers = new Headers(res.headers);
        headers.set("Cross-Origin-Embedder-Policy", "require-corp");
        headers.set("Cross-Origin-Opener-Policy", "same-origin");
        headers.set("Cross-Origin-Resource-Policy", "cross-origin");
        return new Response(res.body, {
          status: res.status,
          statusText: res.statusText,
          headers,
        });
      })
      .catch((err) => {
        throw err;
      })
  );
});
