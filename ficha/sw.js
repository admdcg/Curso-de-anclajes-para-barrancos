// Service worker de la Ficha del Barranco: la guarda en el dispositivo para usarla sin cobertura.
//
// - Al instalarse descarga todos los archivos de la lista ARCHIVOS.
// - Páginas HTML: primero la red (para recibir siempre la última versión) y,
//   si no hay conexión o tarda más de 4 s, la copia guardada.
// - Resto de archivos: primero la copia guardada.
//
// Al publicar cambios hay que cambiar VERSION (y añadir a ARCHIVOS cualquier
// archivo nuevo) para que los dispositivos renueven la copia.
const VERSION = '202612161800';
const PREFIJO = 'ficha-barranco-';
const CACHE = PREFIJO + VERSION;
const ARCHIVOS = [
  './',
  'index.html',
  'galeria.html',
  'restablecer.html',
  'privacidad.html',
  'cuenta.js',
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
  'vendor/fonts/share-tech-mono-latin-400-normal.woff2',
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
        .filter(c => c.startsWith(PREFIJO) && c !== CACHE)
        .map(c => caches.delete(c))))
      .then(() => self.clients.claim())
  );
});

// Los enlaces pueden llevar ?v=...; la copia guardada se busca sin ese parámetro.
function enCache(request) {
  return caches.open(CACHE).then(cache => cache.match(request, { ignoreSearch: true }));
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
  // La API (cuentas, fichas en la nube, galería) va siempre a la red, sin copia.
  if (url.pathname.startsWith(new URL('api/', self.registration.scope).pathname)) return;
  const esPagina = request.mode === 'navigate' || url.pathname.endsWith('.html') || url.pathname.endsWith('/');
  event.respondWith(esPagina ? redPrimero(request) : copiaPrimero(request));
});
