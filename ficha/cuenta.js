// Cuentas, fichas en la nube y modo «ver ficha publicada».
// Se carga después del script principal de index.html y usa sus funciones
// (recogerFicha, aplicarEstado, fotos, cqItems, guardarFicha, showToast…).
// La herramienta sigue funcionando sin cuenta y sin conexión: todo esto es opcional.
'use strict';

const REMOTA_KEY = 'ficha_barranco_remota';   // qué ficha de la nube se está editando
let ctaUsuario = null;
let ctaDisponible = false;      // ¿hay servidor con API?
let ctaRecuperacion = false;    // ¿el servidor puede enviar el correo de recuperación?
let ctaRegistro = false;        // formulario en modo registro o entrada
let ctaRemota = null;           // {id, publica, guardada}

async function api(metodo, ruta, cuerpo) {
  let r;
  try {
    r = await fetch('api' + ruta, {
      method: metodo,
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'ficha' },
      credentials: 'same-origin',
      body: cuerpo === undefined ? undefined : JSON.stringify(cuerpo),
    });
  } catch (e) { throw new Error('Sin conexión con el servidor.'); }
  let j = null;
  try { j = await r.json(); } catch (e) {}
  if (!r.ok) {
    const err = new Error((j && j.error) || 'Error del servidor (' + r.status + ').');
    err.estado = r.status;
    throw err;
  }
  return j || {};
}

const $c = id => document.getElementById(id);
function ctaFecha(iso) {
  const d = new Date(iso);
  return isNaN(d) ? '' : d.toLocaleDateString('es-ES', { day: '2-digit', month: '2-digit', year: 'numeric' }) +
    ' ' + d.toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' });
}

function ctaLeerRemota() {
  try {
    const r = JSON.parse(localStorage.getItem(REMOTA_KEY));
    return (r && typeof r.id === 'string') ? r : null;
  } catch (e) { return null; }
}
function ctaFijarRemota(r) {
  ctaRemota = r;
  try { r ? localStorage.setItem(REMOTA_KEY, JSON.stringify(r)) : localStorage.removeItem(REMOTA_KEY); } catch (e) {}
  ctaPintar();
}
// La ficha en pantalla deja de corresponder a una ficha de la nube (ejemplo, importación…).
function cuentaDesvincular() { if (!modoVer) ctaFijarRemota(null); }

// ─── Pintado del panel ───────────────────────────────────────────────────────
function ctaPintar() {
  if (!$c('panel-cuenta')) return;
  $c('cta-sin-servidor').hidden = ctaDisponible;
  $c('cta-acceso').hidden = !ctaDisponible || !!ctaUsuario;
  $c('cta-dentro').hidden = !ctaDisponible || !ctaUsuario;
  $c('tab-cuenta').textContent = ctaUsuario ? '👤 ' + ctaUsuario.nombre.split(' ')[0].slice(0, 10) : '👤 Cuenta';

  document.querySelectorAll('.cta-solo-registro').forEach(el => { el.hidden = !ctaRegistro; });
  $c('cta-enviar').textContent = ctaRegistro ? 'Crear cuenta' : 'Entrar';
  $c('cta-cambiar').textContent = ctaRegistro ? '¿Ya tienes cuenta? Entra' : '¿No tienes cuenta? Regístrate';
  $c('cta-clave').autocomplete = ctaRegistro ? 'new-password' : 'current-password';
  $c('cta-olvido-p').hidden = ctaRegistro || !ctaRecuperacion;

  if (!ctaUsuario) return;
  $c('cta-saludo').textContent = 'Has entrado como ' + ctaUsuario.nombre + ' (' + ctaUsuario.email + ').';
  const est = $c('cta-estado');
  if (!ctaRemota) est.textContent = 'La ficha que tienes abierta solo está en este dispositivo.';
  else est.textContent = 'Ficha guardada en tu cuenta' + (ctaRemota.guardada ? ' el ' + ctaFecha(ctaRemota.guardada) : '') +
    (ctaRemota.publica ? ' · 🌍 publicada en la galería.' : ' · 🔒 privada.');
  $c('cta-guardar').textContent = ctaRemota ? '☁️ Guardar cambios' : '☁️ Guardar en mi cuenta';
  $c('cta-publicar').hidden = !ctaRemota;
  $c('cta-publicar').textContent = ctaRemota && ctaRemota.publica ? '🔒 Retirar de la galería' : '🌍 Publicar en la galería';
  $c('cta-admin').hidden = !ctaUsuario.admin;
}

function ctaBoton(textoBtn, alPulsar, clase) {
  const b = document.createElement('button');
  b.type = 'button'; b.className = clase || 'cq-btn'; b.textContent = textoBtn; b.onclick = alPulsar;
  return b;
}

async function ctaCargarLista() {
  if (!ctaUsuario) return;
  const cont = $c('cta-lista');
  let datos;
  try { datos = await api('GET', '/fichas'); }
  catch (e) { cont.textContent = e.message; return; }
  cont.textContent = '';
  if (!datos.fichas.length) { cont.textContent = 'Todavía no has guardado ninguna ficha.'; }
  datos.fichas.forEach(f => {
    const fila = document.createElement('div');
    fila.className = 'cta-fila' + (ctaRemota && ctaRemota.id === f.id ? ' actual' : '');
    const info = document.createElement('div');
    info.className = 'cta-fila-info';
    const t = document.createElement('strong');
    t.textContent = (f.publica ? '🌍 ' : '🔒 ') + f.nombre;
    const s = document.createElement('span');
    s.textContent = [f.municipio, f.n_rapeles + ' rápeles', ctaFecha(f.actualizada)].filter(Boolean).join(' · ');
    info.appendChild(t); info.appendChild(s);
    const acc = document.createElement('div');
    acc.className = 'cta-fila-acc';
    acc.appendChild(ctaBoton('Abrir', () => ctaAbrir(f.id)));
    acc.appendChild(ctaBoton('Borrar', () => ctaBorrar(f.id, f.nombre)));
    fila.appendChild(info); fila.appendChild(acc);
    cont.appendChild(fila);
  });
  if (ctaUsuario.admin) ctaCargarDenuncias();
}

async function ctaCargarDenuncias() {
  const cont = $c('cta-denuncias');
  let datos;
  try { datos = await api('GET', '/admin/denuncias'); }
  catch (e) { cont.textContent = e.message; return; }
  cont.textContent = '';
  if (!datos.denuncias.length) { cont.textContent = 'No hay denuncias pendientes.'; return; }
  datos.denuncias.forEach(d => {
    const fila = document.createElement('div');
    fila.className = 'cta-fila';
    const info = document.createElement('div');
    info.className = 'cta-fila-info';
    const t = document.createElement('strong');
    t.textContent = d.ficha + ' (de ' + d.autor + ')' + (d.publica ? '' : ' · ya retirada');
    const s = document.createElement('span');
    s.textContent = ctaFecha(d.creada) + ' · ' + d.motivo;
    info.appendChild(t); info.appendChild(s);
    const acc = document.createElement('div');
    acc.className = 'cta-fila-acc';
    const ver = document.createElement('a');
    ver.className = 'cq-btn'; ver.textContent = 'Ver'; ver.href = './?ver=' + encodeURIComponent(d.ficha_id); ver.target = '_blank'; ver.rel = 'noopener';
    acc.appendChild(ver);
    if (d.publica) acc.appendChild(ctaBoton('Retirar', async () => {
      if (!confirm('¿Retirar «' + d.ficha + '» de la galería?')) return;
      try { await api('POST', '/fichas/' + d.ficha_id + '/publicar', { publica: false }); ctaCargarDenuncias(); }
      catch (e) { showToast('⚠️ ' + e.message); }
    }));
    acc.appendChild(ctaBoton('Resuelta', async () => {
      try { await api('POST', '/admin/denuncias/' + d.id + '/resolver'); ctaCargarDenuncias(); }
      catch (e) { showToast('⚠️ ' + e.message); }
    }));
    fila.appendChild(info); fila.appendChild(acc);
    cont.appendChild(fila);
  });
}

// ─── Entrar, registrarse, salir ──────────────────────────────────────────────
function ctaCambiarModo(ev) { if (ev) ev.preventDefault(); ctaRegistro = !ctaRegistro; ctaPintar(); }

async function ctaEnviar(ev) {
  ev.preventDefault();
  const cuerpo = { email: $c('cta-email').value, clave: $c('cta-clave').value };
  if (ctaRegistro) { cuerpo.nombre = $c('cta-nombre').value; cuerpo.aceptaPrivacidad = $c('cta-priv').checked; }
  $c('cta-enviar').disabled = true;
  try {
    const r = await api('POST', ctaRegistro ? '/registro' : '/entrar', cuerpo);
    ctaUsuario = r.usuario;
    $c('cta-clave').value = '';
    showToast(ctaRegistro ? '👤 Cuenta creada' : '👤 Sesión iniciada');
    ctaPintar(); ctaCargarLista();
  } catch (e) { showToast('⚠️ ' + e.message); }
  $c('cta-enviar').disabled = false;
}

// Pide el correo con el enlace para elegir una contraseña nueva.
async function ctaOlvido(ev) {
  ev.preventDefault();
  const email = $c('cta-email').value.trim();
  if (!email) { showToast('✉️ Escribe tu correo arriba y vuelve a pulsar'); $c('cta-email').focus(); return; }
  try {
    await api('POST', '/recuperar', { email });
    alert('Si hay una cuenta con ese correo, te hemos enviado un enlace para elegir una contraseña nueva.\n\nVale 60 minutos. Mira también en la carpeta de correo no deseado.');
  } catch (e) { showToast('⚠️ ' + e.message); }
}

async function ctaSalir() {
  try { await api('POST', '/salir'); } catch (e) { showToast('⚠️ ' + e.message); return; }
  ctaUsuario = null;
  ctaPintar();
  showToast('Sesión cerrada');
}

async function ctaBorrarCuenta() {
  if (!confirm('Se borrará tu cuenta con todas tus fichas guardadas y publicadas. No se puede deshacer. ¿Continuar?')) return;
  const clave = prompt('Escribe tu contraseña para confirmar:');
  if (!clave) return;
  try { await api('DELETE', '/cuenta', { clave }); }
  catch (e) { showToast('⚠️ ' + e.message); return; }
  ctaUsuario = null; ctaFijarRemota(null);
  showToast('Cuenta borrada');
}

// ─── Guardar, abrir, publicar, borrar ────────────────────────────────────────
function ctaMiniatura() {
  if (!cqItems.length) return null;
  const c = document.createElement('canvas');
  c.width = 300; c.height = 420;
  const enCurso = cqEnCurso; cqEnCurso = null;
  cqPintar(c.getContext('2d'), 300 / CQ_W, false);
  cqEnCurso = enCurso;
  return c.toDataURL('image/jpeg', 0.7);
}

function ctaCuerpoFicha() {
  const e = recogerFicha();
  return {
    datos: { campos: e.campos, rapeles: e.rapeles, wgs: e.wgs, croquis: e.croquis },
    fotos: fotos.map(f => ({ name: f.name, data: f.data, w: f.w, h: f.h })),
    miniatura: ctaMiniatura(),
  };
}

async function ctaGuardar() {
  if (!ctaUsuario) { switchTab('cuenta'); return false; }
  if (fotos.some(f => !f.data.startsWith('data:image/jpeg'))) {
    showToast('⚠️ Hay una foto en un formato que no se puede subir; quítala y vuelve a añadirla'); return false;
  }
  $c('cta-guardar').disabled = true;
  let ok = false;
  try {
    const cuerpo = ctaCuerpoFicha();
    let r;
    if (ctaRemota) {
      try { r = await api('PUT', '/fichas/' + ctaRemota.id, cuerpo); }
      catch (e) { if (e.estado !== 404) throw e; }          // se borró en otro dispositivo: se crea de nuevo
    }
    if (!r) r = await api('POST', '/fichas', cuerpo);
    ctaFijarRemota({ id: r.id, publica: r.publica, guardada: r.actualizada });
    showToast('☁️ Ficha guardada en tu cuenta');
    ctaCargarLista();
    ok = true;
  } catch (e) { showToast('⚠️ ' + e.message); }
  $c('cta-guardar').disabled = false;
  return ok;
}

async function ctaPublicar() {
  if (!ctaRemota) return;
  const publicar = !ctaRemota.publica;
  if (publicar) {
    if (!confirm('La ficha (datos, croquis y fotos) será visible para cualquiera en la galería, con tu nombre público. Se publicará tal como está ahora. ¿Publicar?')) return;
    if (!(await ctaGuardar())) return;       // se publica lo que hay en pantalla
  }
  try {
    const r = await api('POST', '/fichas/' + ctaRemota.id + '/publicar', { publica: publicar });
    ctaFijarRemota({ ...ctaRemota, publica: r.publica });
    showToast(r.publica ? '🌍 Publicada en la galería' : '🔒 Retirada de la galería');
    ctaCargarLista();
  } catch (e) { showToast('⚠️ ' + e.message); }
}

function ctaCargarEnPantalla(ficha) {
  aplicarEstado(ficha.datos);
  fotos = fotosSanear(ficha.fotos);
  fotosPintar();
}

async function ctaAbrir(id) {
  if (!(ctaRemota && ctaRemota.id === id) && hayDatos() &&
      !confirm('Se sustituirá la ficha que tienes en pantalla por la guardada en tu cuenta. ¿Continuar?')) return;
  try {
    const f = await api('GET', '/fichas/' + id);
    if (!estadoValido(f.datos)) throw new Error('La ficha guardada está dañada.');
    stopRecording();
    ctaCargarEnPantalla(f);
    fotosPersistir(); guardarFicha();
    ctaFijarRemota({ id: f.id, publica: f.publica, guardada: f.actualizada });
    ctaCargarLista();
    switchTab('general');
    showToast('☁️ Ficha abierta');
  } catch (e) { showToast('⚠️ ' + e.message); }
}

async function ctaBorrar(id, nombre) {
  if (!confirm('¿Borrar «' + nombre + '» de tu cuenta? Si está publicada desaparecerá de la galería.')) return;
  try {
    await api('DELETE', '/fichas/' + id);
    if (ctaRemota && ctaRemota.id === id) ctaFijarRemota(null);
    ctaCargarLista();
    showToast('🗑️ Ficha borrada de tu cuenta');
  } catch (e) { showToast('⚠️ ' + e.message); }
}

function ctaNueva() {
  if (hayDatos() && !confirm('Se vaciará la ficha de este dispositivo para empezar una nueva. Lo guardado en tu cuenta no se toca. ¿Continuar?')) return;
  stopRecording();
  aplicarEstado({ campos: {}, rapeles: [{}, {}, {}, {}, {}, {}], croquis: [] });
  fotos = []; fotosPintar(); fotosPersistir();
  $c('archivosNombres').textContent = '';
  guardarFicha();
  ctaFijarRemota(null);
  switchTab('general');
  showToast('📄 Ficha nueva');
}

// ─── Modo «ver ficha publicada» (./?ver=ID) ──────────────────────────────────
// Reutiliza la propia herramienta en solo lectura: mismos datos, croquis y PDF.
let verFicha = null;

async function verIniciar() {
  document.body.classList.add('solo-lectura');
  const barra = $c('ver-barra');
  barra.hidden = false;
  try {
    verFicha = await api('GET', '/fichas/' + encodeURIComponent(VER_ID));
    if (!estadoValido(verFicha.datos)) throw new Error('La ficha está dañada.');
  } catch (e) {
    $c('ver-titulo').textContent = e.estado === 404 ? 'Esta ficha no existe o ya no está publicada.' : e.message;
    $c('ver-acciones').hidden = true;
    return;
  }
  ctaCargarEnPantalla(verFicha);
  $c('ver-titulo').textContent = '📖 Ficha ' + (verFicha.publica ? 'publicada' : 'privada') + ' por ' + verFicha.autor +
    ' · actualizada el ' + ctaFecha(verFicha.actualizada);
  document.title = (verFicha.datos.campos.nombre || 'Ficha') + ' · Ficha del Barranco';
  // Solo lectura: nada editable.
  document.querySelectorAll('main input, main textarea, main select').forEach(el => { el.readOnly = true; if (el.type === 'file') el.disabled = true; });
  cqElegirTool('mover');
}

function verCopiar() {
  if (!verFicha) return;
  let hayLocal = false;
  try { hayLocal = !!localStorage.getItem(STORAGE_KEY); } catch (e) {}
  if (hayLocal && !confirm('Se sustituirá la ficha que tienes en este dispositivo por una copia de esta. ¿Continuar?')) return;
  modoVer = false;                       // vuelve a permitir guardar en el dispositivo
  guardarFicha();
  ctaFijarRemota(null);
  fotosPersistir().then(() => { location.href = './'; });
}

async function verDenunciar() {
  if (!verFicha) return;
  const motivo = (prompt('¿Por qué crees que esta ficha debe revisarse? (datos erróneos o peligrosos, contenido inapropiado…)') || '').trim();
  if (!motivo) return;
  try { await api('POST', '/fichas/' + verFicha.id + '/denunciar', { motivo }); showToast('🚩 Gracias, la revisaremos'); }
  catch (e) { showToast('⚠️ ' + e.message); }
}

// ─── Arranque ────────────────────────────────────────────────────────────────
(async function ctaIniciar() {
  ctaRemota = ctaLeerRemota();
  try {
    const r = await api('GET', '/yo');
    if (!('usuario' in r)) throw new Error('sin API');
    ctaDisponible = true;
    ctaUsuario = r.usuario;
    ctaRecuperacion = !!r.recuperacion;
  } catch (e) { ctaDisponible = false; }
  ctaPintar();
  if (modoVer) {
    if (ctaDisponible) verIniciar();
    else { $c('ver-barra').hidden = false; $c('ver-titulo').textContent = 'Para ver fichas publicadas hace falta conexión.'; $c('ver-acciones').hidden = true; }
    return;
  }
  if (ctaUsuario) ctaCargarLista();
})();
