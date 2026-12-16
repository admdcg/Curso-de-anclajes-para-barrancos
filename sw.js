// Service worker: guarda toda la web en el dispositivo para usarla sin cobertura.
//
// - Al instalarse descarga todas las páginas, jsPDF, tipografías e iconos.
// - Páginas HTML: primero la red (para recibir siempre la última versión) y,
//   si no hay conexión o tarda más de 4 s, la copia guardada.
// - Resto de archivos: primero la copia guardada.
//
// Al publicar cambios hay que cambiar VERSION (y añadir a ARCHIVOS cualquier
// archivo nuevo) para que los dispositivos renueven la copia.
const VERSION = '202612160900';
const CACHE = 'barrancos-' + VERSION;
const ARCHIVOS = [
  './',
  'autoevaluacion_serie_X.html',
  'eval_mix_01.html',
  'eval_mix_02.html',
  'eval_mix_03.html',
  'eval_mix_04.html',
  'eval_mix_05.html',
  'eval_mix_06.html',
  'eval_mix_07.html',
  'eval_mix_08.html',
  'eval_mix_09.html',
  'eval_mix_10.html',
  'eval_t1.html',
  'eval_t2.html',
  'eval_t3.html',
  'eval_t4.html',
  'eval_t5.html',
  'eval_t6.html',
  'ficha_barranco.html',
  'index.html',
  'pwa.js',
  'manifest.webmanifest',
  'vendor/jspdf.umd.min.js',
  'vendor/fonts/fonts.css',
  'vendor/fonts/barlow-condensed-latin-400-normal.woff2',
  'vendor/fonts/barlow-condensed-latin-600-normal.woff2',
  'vendor/fonts/barlow-condensed-latin-700-normal.woff2',
  'vendor/fonts/barlow-condensed-latin-900-normal.woff2',
  'vendor/fonts/barlow-latin-400-normal.woff2',
  'vendor/fonts/barlow-latin-500-normal.woff2',
  'vendor/fonts/ibm-plex-mono-latin-400-normal.woff2',
  'vendor/fonts/ibm-plex-mono-latin-500-normal.woff2',
  'vendor/fonts/ibm-plex-sans-latin-300-normal.woff2',
  'vendor/fonts/ibm-plex-sans-latin-400-normal.woff2',
  'vendor/fonts/ibm-plex-sans-latin-500-normal.woff2',
  'vendor/fonts/jetbrains-mono-latin-400-normal.woff2',
  'vendor/fonts/jetbrains-mono-latin-500-normal.woff2',
  'vendor/fonts/outfit-latin-300-normal.woff2',
  'vendor/fonts/outfit-latin-400-normal.woff2',
  'vendor/fonts/outfit-latin-600-normal.woff2',
  'vendor/fonts/outfit-latin-700-normal.woff2',
  'vendor/fonts/share-tech-mono-latin-400-normal.woff2',
  'vendor/fonts/syne-latin-700-normal.woff2',
  'vendor/fonts/syne-latin-800-normal.woff2',
  'icons/icon.svg',
  'icons/icon-180.png',
  'icons/icon-192.png',
  'icons/icon-512.png'
];
const ESPERA_RED_MS = 4000;

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE)
      .then(cache => cache.addAll(ARCHIVOS.map(url => new Request(url, { cache: 'reload' }))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(claves => Promise.all(claves
        .filter(c => c.startsWith('barrancos-') && c !== CACHE)
        .map(c => caches.delete(c))))
      .then(() => self.clients.claim())
  );
});

// Los enlaces llevan ?v=...; la copia guardada se busca sin ese parámetro.
function enCache(request) {
  return caches.match(request, { ignoreSearch: true });
}

function guardar(request, response) {
  if (response && response.ok) {
    const copia = response.clone();
    const url = new URL(request.url);
    url.search = '';
    caches.open(CACHE).then(cache => cache.put(url.href, copia));
  }
  return response;
}

function redPrimero(request) {
  return new Promise(resolve => {
    let resuelto = false;
    const responder = r => { if (!resuelto) { resuelto = true; resolve(r); } };
    const usarCopia = () => enCache(request).then(r => r || enCache('index.html')).then(r => { if (r) responder(r); return r; });
    const temporizador = setTimeout(usarCopia, ESPERA_RED_MS);
    fetch(request)
      .then(response => { clearTimeout(temporizador); guardar(request, response); responder(response); })
      .catch(() => {
        clearTimeout(temporizador);
        usarCopia().then(r => { if (!r) responder(Response.error()); });
      });
  });
}

function copiaPrimero(request) {
  return enCache(request).then(r => r || fetch(request).then(response => guardar(request, response)));
}

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  const esPagina = request.mode === 'navigate' || url.pathname.endsWith('.html') || url.pathname.endsWith('/');
  event.respondWith(esPagina ? redPrimero(request) : copiaPrimero(request));
});
