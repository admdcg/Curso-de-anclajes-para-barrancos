// Servidor de la Ficha del Barranco.
//
// Sirve la herramienta (carpeta ficha/) y una API JSON bajo /api con:
//   - cuentas (correo + contraseña) y sesiones por cookie,
//   - fichas guardadas por usuario (datos, croquis y fotos),
//   - galería pública con las fichas que cada usuario decide publicar,
//   - denuncias y retirada de fichas por el administrador.
//
// Variables de entorno:
//   DATABASE_URL  conexión a Postgres (obligatoria)
//   PORT          puerto de escucha (por defecto 3000)
//   ADMIN_EMAIL   correo de la cuenta con permisos de administración (opcional)
//
// Recuperación de contraseña por correo (opcional; sin estas variables se desactiva):
//   BREVO_API_KEY o RESEND_API_KEY   clave del servicio de envío de correos
//   CORREO_REMITENTE                 dirección desde la que se envía (verificada en ese servicio)
//   URL_PUBLICA                      dirección pública de la web; en Railway se deduce sola
'use strict';

const path = require('path');
const crypto = require('crypto');
const express = require('express');
const { Pool } = require('pg');

const PORT = Number(process.env.PORT) || 3000;
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
const DIR_FICHA = path.join(__dirname, '..', 'ficha');

const BREVO_API_KEY = (process.env.BREVO_API_KEY || '').trim();
const RESEND_API_KEY = (process.env.RESEND_API_KEY || '').trim();
const CORREO_REMITENTE = (process.env.CORREO_REMITENTE || '').trim();
const URL_PUBLICA = (process.env.URL_PUBLICA ||
  (process.env.RAILWAY_PUBLIC_DOMAIN ? 'https://' + process.env.RAILWAY_PUBLIC_DOMAIN : '')).trim().replace(/\/+$/, '');
const RECUPERACION_ACTIVA = !!((BREVO_API_KEY || RESEND_API_KEY) && CORREO_REMITENTE && URL_PUBLICA);

if (!process.env.DATABASE_URL) {
  console.error('Falta la variable DATABASE_URL');
  process.exit(1);
}
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 10 });

// ─── Límites ─────────────────────────────────────────────────────────────────
const SESION_DIAS = 30;
const RECUPERAR_MINUTOS = 60;         // validez del enlace de recuperación
const MAX_FICHAS_USUARIO = 200;
const MAX_FOTOS = 24;
const MAX_FOTO_CHARS = 1_200_000;       // ~900 KB de imagen en base64
const MAX_MINIATURA_CHARS = 120_000;
const MAX_DATOS_CHARS = 800_000;        // campos + rápeles + croquis
const POR_PAGINA = 24;
const RE_JPEG = /^data:image\/jpeg;base64,[A-Za-z0-9+/]+=*$/;
const RE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const RE_EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;

// ─── Base de datos ───────────────────────────────────────────────────────────
async function prepararBD() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS usuarios (
      id      BIGSERIAL PRIMARY KEY,
      email   TEXT NOT NULL UNIQUE,
      nombre  TEXT NOT NULL,
      clave   TEXT NOT NULL,
      creado  TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS sesiones (
      token_hash  TEXT PRIMARY KEY,
      usuario_id  BIGINT NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
      caduca      TIMESTAMPTZ NOT NULL
    );
    CREATE TABLE IF NOT EXISTS fichas (
      id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      usuario_id   BIGINT NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
      nombre       TEXT NOT NULL,
      localidad    TEXT NOT NULL DEFAULT '',
      municipio    TEXT NOT NULL DEFAULT '',
      graduacion   TEXT NOT NULL DEFAULT '',
      n_rapeles    INT  NOT NULL DEFAULT 0,
      datos        JSONB NOT NULL,
      miniatura    TEXT,
      publica      BOOLEAN NOT NULL DEFAULT false,
      publicada    TIMESTAMPTZ,
      creada       TIMESTAMPTZ NOT NULL DEFAULT now(),
      actualizada  TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS fichas_usuario ON fichas (usuario_id, actualizada DESC);
    CREATE INDEX IF NOT EXISTS fichas_publicas ON fichas (publicada DESC) WHERE publica;
    CREATE TABLE IF NOT EXISTS fotos (
      id        BIGSERIAL PRIMARY KEY,
      ficha_id  UUID NOT NULL REFERENCES fichas(id) ON DELETE CASCADE,
      orden     INT  NOT NULL,
      nombre    TEXT NOT NULL,
      w         INT  NOT NULL,
      h         INT  NOT NULL,
      datos     TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS fotos_ficha ON fotos (ficha_id, orden);
    CREATE TABLE IF NOT EXISTS denuncias (
      id          BIGSERIAL PRIMARY KEY,
      ficha_id    UUID NOT NULL REFERENCES fichas(id) ON DELETE CASCADE,
      usuario_id  BIGINT REFERENCES usuarios(id) ON DELETE SET NULL,
      motivo      TEXT NOT NULL,
      resuelta    BOOLEAN NOT NULL DEFAULT false,
      creada      TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS recuperaciones (
      token_hash  TEXT PRIMARY KEY,
      usuario_id  BIGINT NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
      caduca      TIMESTAMPTZ NOT NULL,
      creada      TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
}

// ─── Utilidades ──────────────────────────────────────────────────────────────
class ErrorHTTP extends Error {
  constructor(estado, mensaje) { super(mensaje); this.estado = estado; }
}
const envolver = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const texto = (v, max) => (typeof v === 'string' ? v : '').trim().slice(0, max);

function hashClave(clave) {
  const sal = crypto.randomBytes(16);
  return new Promise((ok, mal) => crypto.scrypt(clave, sal, 64, (e, h) => e ? mal(e) : ok('scrypt$' + sal.toString('hex') + '$' + h.toString('hex'))));
}
function comprobarClave(clave, guardada) {
  const [tipo, salHex, hashHex] = String(guardada).split('$');
  if (tipo !== 'scrypt' || !salHex || !hashHex) return Promise.resolve(false);
  const esperado = Buffer.from(hashHex, 'hex');
  return new Promise((ok, mal) => crypto.scrypt(clave, Buffer.from(salHex, 'hex'), esperado.length,
    (e, h) => e ? mal(e) : ok(crypto.timingSafeEqual(h, esperado))));
}
const hashToken = t => crypto.createHash('sha256').update(t).digest('hex');

function leerCookie(req, nombre) {
  const cab = req.headers.cookie || '';
  for (const parte of cab.split(';')) {
    const i = parte.indexOf('=');
    if (i > 0 && parte.slice(0, i).trim() === nombre) return decodeURIComponent(parte.slice(i + 1).trim());
  }
  return null;
}
function ponerCookie(req, res, token, segundos) {
  const partes = ['sesion=' + encodeURIComponent(token), 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=' + segundos];
  if (req.secure) partes.push('Secure');
  res.setHeader('Set-Cookie', partes.join('; '));
}

async function abrirSesion(req, res, usuarioId) {
  const token = crypto.randomBytes(32).toString('base64url');
  await pool.query(`INSERT INTO sesiones (token_hash, usuario_id, caduca) VALUES ($1, $2, now() + $3 * interval '1 day')`,
    [hashToken(token), usuarioId, SESION_DIAS]);
  ponerCookie(req, res, token, SESION_DIAS * 86400);
}

// Envía un correo con el servicio configurado (Brevo o Resend) por su API HTTPS.
async function enviarCorreo(para, asunto, textoPlano, html) {
  let url, cabeceras, cuerpo;
  if (BREVO_API_KEY) {
    url = process.env.CORREO_API_URL || 'https://api.brevo.com/v3/smtp/email';
    cabeceras = { 'api-key': BREVO_API_KEY };
    cuerpo = { sender: { name: 'Ficha del Barranco', email: CORREO_REMITENTE }, to: [{ email: para }],
               subject: asunto, textContent: textoPlano, htmlContent: html };
  } else {
    url = process.env.CORREO_API_URL || 'https://api.resend.com/emails';
    cabeceras = { Authorization: 'Bearer ' + RESEND_API_KEY };
    cuerpo = { from: 'Ficha del Barranco <' + CORREO_REMITENTE + '>', to: [para], subject: asunto, text: textoPlano, html };
  }
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...cabeceras },
    body: JSON.stringify(cuerpo),
    signal: AbortSignal.timeout(15_000),
  });
  if (!r.ok) throw new Error('El servicio de correo respondió ' + r.status + ': ' + (await r.text()).slice(0, 300));
}

const esAdmin = u => !!u && !!ADMIN_EMAIL && u.email === ADMIN_EMAIL;
const vistaUsuario = u => ({ id: String(u.id), nombre: u.nombre, email: u.email, admin: esAdmin(u) });

// Limitador sencillo en memoria: máx. `max` peticiones por `ventanaMs` y clave.
function limitador(max, ventanaMs) {
  const cubos = new Map();
  setInterval(() => { const t = Date.now(); for (const [k, v] of cubos) if (v.fin < t) cubos.delete(k); }, 60_000).unref();
  return (req, res, next) => {
    const clave = req.ip || 'x';
    const t = Date.now();
    let c = cubos.get(clave);
    if (!c || c.fin < t) { c = { n: 0, fin: t + ventanaMs }; cubos.set(clave, c); }
    if (++c.n > max) return next(new ErrorHTTP(429, 'Demasiados intentos. Espera unos minutos y vuelve a probar.'));
    next();
  };
}

// ─── Validación de una ficha recibida ────────────────────────────────────────
function validarFicha(body) {
  const d = body && body.datos;
  if (!d || typeof d !== 'object' || !d.campos || typeof d.campos !== 'object' || !Array.isArray(d.rapeles)) {
    throw new ErrorHTTP(400, 'La ficha no tiene el formato esperado.');
  }
  const campos = {};
  for (const [k, v] of Object.entries(d.campos)) {
    if (/^[a-z_]{1,30}$/.test(k) && typeof v === 'string') campos[k] = v.slice(0, 5000);
  }
  const nombre = texto(campos.nombre, 120);
  if (!nombre) throw new ErrorHTTP(400, 'Pon un nombre al barranco antes de guardarlo.');
  if (d.rapeles.length > 100) throw new ErrorHTTP(400, 'Demasiados rápeles.');
  const rapeles = d.rapeles.map(r => {
    const o = {};
    if (r && typeof r === 'object') for (const [k, v] of Object.entries(r)) {
      if (/^[a-z]{1,20}$/.test(k) && typeof v === 'string') o[k] = v.slice(0, 1000);
    }
    return o;
  });
  const croquis = Array.isArray(d.croquis) ? d.croquis.slice(0, 5000) : [];
  const wgs = { inicio: texto(d.wgs && d.wgs.inicio, 200), fin: texto(d.wgs && d.wgs.fin, 200) };
  const datos = { v: 1, campos, rapeles, wgs, croquis };
  if (JSON.stringify(datos).length > MAX_DATOS_CHARS) throw new ErrorHTTP(413, 'La ficha es demasiado grande (croquis muy cargado).');

  const fotosIn = Array.isArray(body.fotos) ? body.fotos : [];
  if (fotosIn.length > MAX_FOTOS) throw new ErrorHTTP(400, 'Máximo ' + MAX_FOTOS + ' fotos por ficha.');
  const fotos = fotosIn.map(f => {
    if (!f || typeof f.data !== 'string' || f.data.length > MAX_FOTO_CHARS || !RE_JPEG.test(f.data)) {
      throw new ErrorHTTP(400, 'Hay una foto con un formato no admitido o demasiado grande.');
    }
    const w = Math.round(Number(f.w)), h = Math.round(Number(f.h));
    return { nombre: texto(f.name, 120) || 'foto', w: w > 0 && w < 20000 ? w : 4, h: h > 0 && h < 20000 ? h : 3, datos: f.data };
  });

  let miniatura = null;
  if (typeof body.miniatura === 'string' && body.miniatura.length <= MAX_MINIATURA_CHARS && RE_JPEG.test(body.miniatura)) {
    miniatura = body.miniatura;
  }
  return {
    nombre, datos, fotos, miniatura,
    localidad: texto(campos.localidad, 120), municipio: texto(campos.municipio, 120),
    graduacion: texto(campos.graduacion, 60),
    nRapeles: rapeles.filter(r => (r.alt || r.sit || '').trim()).length,
  };
}

async function guardarFotos(cliente, fichaId, fotos) {
  await cliente.query('DELETE FROM fotos WHERE ficha_id = $1', [fichaId]);
  for (let i = 0; i < fotos.length; i++) {
    const f = fotos[i];
    await cliente.query('INSERT INTO fotos (ficha_id, orden, nombre, w, h, datos) VALUES ($1,$2,$3,$4,$5,$6)',
      [fichaId, i, f.nombre, f.w, f.h, f.datos]);
  }
}
async function enTransaccion(fn) {
  const cliente = await pool.connect();
  try {
    await cliente.query('BEGIN');
    const r = await fn(cliente);
    await cliente.query('COMMIT');
    return r;
  } catch (e) {
    await cliente.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { cliente.release(); }
}

// ─── Aplicación ──────────────────────────────────────────────────────────────
const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Content-Security-Policy',
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; " +
    "img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; worker-src 'self'; manifest-src 'self'; " +
    "object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'");
  next();
});

const api = express.Router();
api.use((req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });

// Las peticiones que cambian algo deben venir de la propia web: cabecera propia
// (un formulario de otro sitio no puede enviarla) y, si hay Origin, el mismo host.
api.use((req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD') return next();
  if (req.get('X-Requested-With') !== 'ficha') return next(new ErrorHTTP(403, 'Petición no permitida.'));
  const origen = req.get('Origin');
  if (origen) {
    let host = null;
    try { host = new URL(origen).host; } catch (e) {}
    if (host !== req.get('Host')) return next(new ErrorHTTP(403, 'Petición no permitida.'));
  }
  next();
});
api.use(limitador(240, 60_000));
api.use(express.json({ limit: '32mb' }));

// Carga el usuario de la sesión, si la hay.
api.use(envolver(async (req, res, next) => {
  req.usuario = null;
  const token = leerCookie(req, 'sesion');
  if (token) {
    const r = await pool.query(
      `SELECT u.id, u.email, u.nombre FROM sesiones s JOIN usuarios u ON u.id = s.usuario_id
       WHERE s.token_hash = $1 AND s.caduca > now()`, [hashToken(token)]);
    if (r.rows[0]) req.usuario = r.rows[0];
  }
  next();
}));
const conSesion = (req, res, next) => req.usuario ? next() : next(new ErrorHTTP(401, 'Inicia sesión para continuar.'));
const soloAdmin = (req, res, next) => esAdmin(req.usuario) ? next() : next(new ErrorHTTP(403, 'No tienes permiso.'));
const idFicha = req => { if (!RE_UUID.test(req.params.id)) throw new ErrorHTTP(404, 'Ficha no encontrada.'); return req.params.id; };

api.get('/salud', envolver(async (req, res) => { await pool.query('SELECT 1'); res.json({ ok: true }); }));

// ── Cuentas ──
const limiteAcceso = limitador(15, 10 * 60_000);

api.post('/registro', limiteAcceso, envolver(async (req, res) => {
  const email = texto(req.body.email, 255).toLowerCase();
  const nombre = texto(req.body.nombre, 40);
  const clave = typeof req.body.clave === 'string' ? req.body.clave : '';
  if (!RE_EMAIL.test(email)) throw new ErrorHTTP(400, 'Escribe un correo válido.');
  if (nombre.length < 2) throw new ErrorHTTP(400, 'El nombre público debe tener al menos 2 caracteres.');
  if (clave.length < 8 || clave.length > 200) throw new ErrorHTTP(400, 'La contraseña debe tener al menos 8 caracteres.');
  if (req.body.aceptaPrivacidad !== true) throw new ErrorHTTP(400, 'Tienes que aceptar el aviso de privacidad.');
  let fila;
  try {
    fila = (await pool.query('INSERT INTO usuarios (email, nombre, clave) VALUES ($1,$2,$3) RETURNING id, email, nombre',
      [email, nombre, await hashClave(clave)])).rows[0];
  } catch (e) {
    if (e.code === '23505') throw new ErrorHTTP(409, 'Ya existe una cuenta con ese correo.');
    throw e;
  }
  await abrirSesion(req, res, fila.id);
  res.status(201).json({ usuario: vistaUsuario(fila) });
}));

api.post('/entrar', limiteAcceso, envolver(async (req, res) => {
  const email = texto(req.body.email, 255).toLowerCase();
  const clave = typeof req.body.clave === 'string' ? req.body.clave.slice(0, 200) : '';
  const u = (await pool.query('SELECT id, email, nombre, clave FROM usuarios WHERE email = $1', [email])).rows[0];
  // Se calcula siempre un hash para no delatar por el tiempo si el correo existe.
  const ok = u ? await comprobarClave(clave, u.clave) : (await hashClave(clave), false);
  if (!ok) throw new ErrorHTTP(401, 'Correo o contraseña incorrectos.');
  await abrirSesion(req, res, u.id);
  res.json({ usuario: vistaUsuario(u) });
}));

api.post('/salir', envolver(async (req, res) => {
  const token = leerCookie(req, 'sesion');
  if (token) await pool.query('DELETE FROM sesiones WHERE token_hash = $1', [hashToken(token)]);
  ponerCookie(req, res, '', 0);
  res.json({ ok: true });
}));

api.get('/yo', (req, res) => res.json({ usuario: req.usuario ? vistaUsuario(req.usuario) : null, recuperacion: RECUPERACION_ACTIVA }));

// ── Recuperación de contraseña ──
// Se responde siempre lo mismo, exista o no la cuenta, para no revelar qué correos están registrados.
const limiteRecuperar = limitador(5, 60 * 60_000);

api.post('/recuperar', limiteRecuperar, envolver(async (req, res) => {
  if (!RECUPERACION_ACTIVA) throw new ErrorHTTP(503, 'La recuperación por correo no está disponible.');
  const email = texto(req.body.email, 255).toLowerCase();
  if (!RE_EMAIL.test(email)) throw new ErrorHTTP(400, 'Escribe un correo válido.');
  res.json({ ok: true });

  // El resto ocurre después de responder: así el tiempo de respuesta no delata si la cuenta existe.
  try {
    const u = (await pool.query('SELECT id, nombre FROM usuarios WHERE email = $1', [email])).rows[0];
    if (!u) return;
    // Como mucho un correo cada 2 minutos por cuenta.
    const reciente = await pool.query(
      `SELECT 1 FROM recuperaciones WHERE usuario_id = $1 AND creada > now() - interval '2 minutes'`, [u.id]);
    if (reciente.rows.length) return;
    const token = crypto.randomBytes(32).toString('base64url');
    await pool.query('DELETE FROM recuperaciones WHERE usuario_id = $1 OR caduca < now()', [u.id]);
    await pool.query(`INSERT INTO recuperaciones (token_hash, usuario_id, caduca) VALUES ($1, $2, now() + $3 * interval '1 minute')`,
      [hashToken(token), u.id, RECUPERAR_MINUTOS]);
    // El token va en el fragmento (#): no llega a los registros del servidor.
    const enlace = URL_PUBLICA + '/restablecer.html#t=' + token;
    const plano = 'Hola:\n\nAlguien ha pedido cambiar la contraseña de tu cuenta en la Ficha del Barranco.\n' +
      'Para elegir una contraseña nueva abre este enlace (vale ' + RECUPERAR_MINUTOS + ' minutos y un solo uso):\n\n' + enlace +
      '\n\nSi no has sido tú, ignora este correo: tu contraseña no cambia.\n';
    const html = '<p>Hola:</p><p>Alguien ha pedido cambiar la contraseña de tu cuenta en la <strong>Ficha del Barranco</strong>.</p>' +
      '<p><a href="' + enlace + '">Elegir una contraseña nueva</a> (el enlace vale ' + RECUPERAR_MINUTOS + ' minutos y un solo uso).</p>' +
      '<p>Si no has sido tú, ignora este correo: tu contraseña no cambia.</p>';
    await enviarCorreo(email, 'Cambiar tu contraseña · Ficha del Barranco', plano, html);
  } catch (e) { console.error('No se pudo enviar el correo de recuperación:', e.message); }
}));

api.post('/restablecer', limiteAcceso, envolver(async (req, res) => {
  const token = typeof req.body.token === 'string' ? req.body.token.slice(0, 200) : '';
  const clave = typeof req.body.clave === 'string' ? req.body.clave : '';
  if (clave.length < 8 || clave.length > 200) throw new ErrorHTTP(400, 'La contraseña debe tener al menos 8 caracteres.');
  const nueva = await hashClave(clave);
  await enTransaccion(async c => {
    const r = await c.query('DELETE FROM recuperaciones WHERE token_hash = $1 AND caduca > now() RETURNING usuario_id', [hashToken(token)]);
    if (!token || !r.rows[0]) throw new ErrorHTTP(400, 'El enlace no es válido o ha caducado. Pide uno nuevo.');
    const id = r.rows[0].usuario_id;
    await c.query('UPDATE usuarios SET clave = $2 WHERE id = $1', [id, nueva]);
    await c.query('DELETE FROM recuperaciones WHERE usuario_id = $1', [id]);
    await c.query('DELETE FROM sesiones WHERE usuario_id = $1', [id]);   // cierra las sesiones abiertas en otros dispositivos
  });
  ponerCookie(req, res, '', 0);
  res.json({ ok: true });
}));

api.delete('/cuenta', conSesion, limiteAcceso, envolver(async (req, res) => {
  const clave = typeof req.body.clave === 'string' ? req.body.clave.slice(0, 200) : '';
  const u = (await pool.query('SELECT clave FROM usuarios WHERE id = $1', [req.usuario.id])).rows[0];
  if (!u || !(await comprobarClave(clave, u.clave))) throw new ErrorHTTP(401, 'Contraseña incorrecta.');
  await pool.query('DELETE FROM usuarios WHERE id = $1', [req.usuario.id]);   // borra en cascada fichas, fotos y sesiones
  ponerCookie(req, res, '', 0);
  res.json({ ok: true });
}));

// ── Fichas del usuario ──
api.get('/fichas', conSesion, envolver(async (req, res) => {
  const r = await pool.query(
    `SELECT id, nombre, municipio, localidad, graduacion, n_rapeles, publica, actualizada, miniatura
     FROM fichas WHERE usuario_id = $1 ORDER BY actualizada DESC`, [req.usuario.id]);
  res.json({ fichas: r.rows });
}));

api.post('/fichas', conSesion, envolver(async (req, res) => {
  const f = validarFicha(req.body);
  const n = (await pool.query('SELECT count(*)::int AS n FROM fichas WHERE usuario_id = $1', [req.usuario.id])).rows[0].n;
  if (n >= MAX_FICHAS_USUARIO) throw new ErrorHTTP(400, 'Has llegado al máximo de fichas guardadas.');
  const fila = await enTransaccion(async c => {
    const r = await c.query(
      `INSERT INTO fichas (usuario_id, nombre, localidad, municipio, graduacion, n_rapeles, datos, miniatura)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id, publica, actualizada`,
      [req.usuario.id, f.nombre, f.localidad, f.municipio, f.graduacion, f.nRapeles, JSON.stringify(f.datos), f.miniatura]);
    await guardarFotos(c, r.rows[0].id, f.fotos);
    return r.rows[0];
  });
  res.status(201).json(fila);
}));

api.put('/fichas/:id', conSesion, envolver(async (req, res) => {
  const id = idFicha(req);
  const f = validarFicha(req.body);
  const fila = await enTransaccion(async c => {
    const r = await c.query(
      `UPDATE fichas SET nombre=$3, localidad=$4, municipio=$5, graduacion=$6, n_rapeles=$7, datos=$8, miniatura=$9, actualizada=now()
       WHERE id = $1 AND usuario_id = $2 RETURNING id, publica, actualizada`,
      [id, req.usuario.id, f.nombre, f.localidad, f.municipio, f.graduacion, f.nRapeles, JSON.stringify(f.datos), f.miniatura]);
    if (!r.rows[0]) throw new ErrorHTTP(404, 'Ficha no encontrada.');
    await guardarFotos(c, id, f.fotos);
    return r.rows[0];
  });
  res.json(fila);
}));

// Ficha completa: la ve su autor, el administrador o cualquiera si es pública.
api.get('/fichas/:id', envolver(async (req, res) => {
  const id = idFicha(req);
  const f = (await pool.query(
    `SELECT f.id, f.usuario_id, f.datos, f.publica, f.actualizada, u.nombre AS autor
     FROM fichas f JOIN usuarios u ON u.id = f.usuario_id WHERE f.id = $1`, [id])).rows[0];
  const propia = !!f && !!req.usuario && String(f.usuario_id) === String(req.usuario.id);
  if (!f || !(f.publica || propia || esAdmin(req.usuario))) throw new ErrorHTTP(404, 'Ficha no encontrada.');
  const fotos = (await pool.query('SELECT nombre AS name, w, h, datos AS data FROM fotos WHERE ficha_id = $1 ORDER BY orden', [id])).rows;
  res.json({ id: f.id, datos: f.datos, fotos, publica: f.publica, actualizada: f.actualizada, autor: f.autor, propia });
}));

api.post('/fichas/:id/publicar', conSesion, envolver(async (req, res) => {
  const id = idFicha(req);
  const publica = req.body.publica === true;
  // El administrador solo puede retirar fichas ajenas, no publicarlas.
  const r = await pool.query(
    `UPDATE fichas SET publica = $2, publicada = CASE WHEN $2 THEN COALESCE(publicada, now()) ELSE NULL END
     WHERE id = $1 AND (usuario_id = $3 OR ($4 AND NOT $2)) RETURNING id, publica`,
    [id, publica, req.usuario.id, esAdmin(req.usuario)]);
  if (!r.rows[0]) throw new ErrorHTTP(404, 'Ficha no encontrada.');
  res.json(r.rows[0]);
}));

api.delete('/fichas/:id', conSesion, envolver(async (req, res) => {
  const id = idFicha(req);
  const r = await pool.query('DELETE FROM fichas WHERE id = $1 AND (usuario_id = $2 OR $3) RETURNING id',
    [id, req.usuario.id, esAdmin(req.usuario)]);
  if (!r.rows[0]) throw new ErrorHTTP(404, 'Ficha no encontrada.');
  res.json({ ok: true });
}));

// ── Galería pública ──
api.get('/publicas', envolver(async (req, res) => {
  const q = texto(req.query.q, 80);
  const pagina = Math.max(1, Math.min(500, parseInt(req.query.pagina, 10) || 1));
  const patron = '%' + q.replace(/[\\%_]/g, '\\$&') + '%';
  const filtro = `f.publica AND ($1 = '%%' OR f.nombre ILIKE $1 OR f.municipio ILIKE $1 OR f.localidad ILIKE $1)`;
  const total = (await pool.query(`SELECT count(*)::int AS n FROM fichas f WHERE ${filtro}`, [patron])).rows[0].n;
  const r = await pool.query(
    `SELECT f.id, f.nombre, f.municipio, f.localidad, f.graduacion, f.n_rapeles, f.publicada, f.miniatura, u.nombre AS autor
     FROM fichas f JOIN usuarios u ON u.id = f.usuario_id
     WHERE ${filtro} ORDER BY f.publicada DESC, f.id LIMIT $2 OFFSET $3`,
    [patron, POR_PAGINA, (pagina - 1) * POR_PAGINA]);
  res.json({ fichas: r.rows, total, pagina, porPagina: POR_PAGINA });
}));

api.post('/fichas/:id/denunciar', limitador(10, 60 * 60_000), envolver(async (req, res) => {
  const id = idFicha(req);
  const motivo = texto(req.body.motivo, 1000);
  if (motivo.length < 5) throw new ErrorHTTP(400, 'Explica brevemente el motivo.');
  const f = (await pool.query('SELECT id FROM fichas WHERE id = $1 AND publica', [id])).rows[0];
  if (!f) throw new ErrorHTTP(404, 'Ficha no encontrada.');
  await pool.query('INSERT INTO denuncias (ficha_id, usuario_id, motivo) VALUES ($1,$2,$3)', [id, req.usuario ? req.usuario.id : null, motivo]);
  res.status(201).json({ ok: true });
}));

// ── Administración ──
api.get('/admin/denuncias', conSesion, soloAdmin, envolver(async (req, res) => {
  const r = await pool.query(
    `SELECT d.id, d.motivo, d.creada, f.id AS ficha_id, f.nombre AS ficha, f.publica, u.nombre AS autor
     FROM denuncias d JOIN fichas f ON f.id = d.ficha_id JOIN usuarios u ON u.id = f.usuario_id
     WHERE NOT d.resuelta ORDER BY d.creada DESC LIMIT 200`);
  res.json({ denuncias: r.rows });
}));
api.post('/admin/denuncias/:n/resolver', conSesion, soloAdmin, envolver(async (req, res) => {
  const n = parseInt(req.params.n, 10);
  if (!(n > 0)) throw new ErrorHTTP(404, 'Denuncia no encontrada.');
  await pool.query('UPDATE denuncias SET resuelta = true WHERE id = $1', [n]);
  res.json({ ok: true });
}));

api.use((req, res, next) => next(new ErrorHTTP(404, 'No existe.')));
api.use((err, req, res, next) => {            // eslint-disable-line no-unused-vars
  let estado = err.estado || err.status || 500;
  let mensaje = err.estado ? err.message : 'Error del servidor.';
  if (err.type === 'entity.too.large') { estado = 413; mensaje = 'La ficha es demasiado grande (demasiadas fotos).'; }
  else if (err.type === 'entity.parse.failed') { estado = 400; mensaje = 'Petición mal formada.'; }
  if (estado >= 500) console.error(err);
  res.status(estado).json({ error: mensaje });
});

app.use('/api', api);

// ── Archivos de la herramienta ──
app.use(express.static(DIR_FICHA, {
  extensions: ['html'],
  setHeaders(res, ruta) {
    // Páginas, scripts propios y service worker: siempre revalidar para recibir las actualizaciones.
    if (/\.(html|js|webmanifest|css)$/.test(ruta) && !ruta.includes(path.sep + 'vendor' + path.sep) || ruta.endsWith('fonts.css')) res.setHeader('Cache-Control', 'no-cache');
    else res.setHeader('Cache-Control', 'public, max-age=604800');
  },
}));
app.use((req, res) => res.status(404).type('text/plain; charset=utf-8').send('No encontrado'));

prepararBD()
  .then(() => app.listen(PORT, () => console.log('Ficha del Barranco escuchando en el puerto ' + PORT)))
  .catch(e => { console.error('No se pudo preparar la base de datos:', e); process.exit(1); });
