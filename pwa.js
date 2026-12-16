// Registra el service worker que deja la web disponible sin conexión.
// Solo funciona servida por HTTPS (o localhost); abierta como archivo local no hace nada.
if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  window.addEventListener('load', function () {
    navigator.serviceWorker.register('sw.js').catch(function () { /* sin modo offline */ });
  });
}
