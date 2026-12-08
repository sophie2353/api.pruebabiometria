const crypto = require('crypto');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');

// Comparación resistente a timing attacks
function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

// 1. Cabeceras seguras (permite cargar /seryx.js desde webs de clientes)
const securityHeaders = helmet({
  crossOriginResourcePolicy: { policy: 'cross-origin' },
  contentSecurityPolicy: false
});

// 2. Anti-inyección NoSQL (limpia operadores $ y puntos en req.body)
function limpiarObjeto(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map(limpiarObjeto);
  const clean = {};
  for (const [k, v] of Object.entries(obj)) {
    if (k.startsWith('$') || k.includes('.')) continue;
    clean[k] = typeof v === 'object' ? limpiarObjeto(v) : v;
  }
  return clean;
}

function sanitizeNoSQL(req, res, next) {
  if (req.body && typeof req.body === 'object') {
    req.body = limpiarObjeto(req.body);
  }
  next();
}

// 3. Rate limiters (anti-bots y anti-saturación de Render/Mongo)
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 min
  max: 150,
  standardHeaders: true,
  legacyHeaders: false,
  message: { ok: false, error: 'Demasiadas peticiones. Intenta más tarde.' }
});

const strictLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { ok: false, error: 'Límite de seguridad alcanzado.' }
});

// 4. Middleware para rutas privadas de ADMIN y SUPERVISOR (Fail-Closed)
function validarStaff(req, res, next) {
  const secret = process.env.STAFF_API_SECRET;
  if (!secret) {
    return res.status(503).json({ ok: false, error: 'STAFF_API_SECRET no configurado en el servidor.' });
  }
  const incoming = req.headers['x-staff-key'];
  if (!incoming || !safeEqual(String(incoming), secret)) {
    return res.status(401).json({ ok: false, error: 'Acceso Staff denegado.' });
  }
  next();
}

module.exports = {
  safeEqual,
  securityHeaders,
  sanitizeNoSQL,
  apiLimiter,
  strictLimiter,
  validarStaff
};
