// Service worker do PiT: guarda o site e o Python no aparelho para
// funcionar sem internet. So funciona em HTTPS (ou localhost).
const VERSION = "pit-20261129225728";
const PYTHON = "pit-python-v2";  // v2: a v1 podia guardar respostas "opacas" que quebram o Python
const CORE = ["./", "index.html", "pit-host.js", "manifest.webmanifest",
              "icon-192.png", "icon-512.png", "pit_bundle.zip"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(CORE)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k !== VERSION && k !== PYTHON &&
                                             k.startsWith("pit-")).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin === self.location.origin) {
    // arquivos do PiT: tenta a rede (pega atualizacoes), senao usa o guardado
    e.respondWith(fetch(req).then((res) => {
      if (res.ok) caches.open(VERSION).then((c) => c.put(req, res.clone()));
      return res;
    }).catch(() => caches.match(req, { ignoreSearch: true })));
  } else if (url.hostname === "cdn.jsdelivr.net") {
    // Python (Pyodide) e numpy: nao mudam, usa o guardado primeiro.
    // Busca sempre com CORS e so guarda respostas completas: uma resposta
    // "opaca" nao pode ser carregada como modulo e quebraria o Python.
    e.respondWith(caches.open(PYTHON).then((c) => c.match(req.url).then((hit) => {
      if (hit) return hit;
      return fetch(req.url, { mode: "cors", credentials: "omit" }).then((res) => {
        if (res.ok && res.type !== "opaque") c.put(req.url, res.clone());
        return res;
      }).catch(() => fetch(req));
    })));
  }
});
