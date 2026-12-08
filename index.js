const express = require('express');
const cors = require('cors');
const mongoose = require('mongoose');
const webpush = require('web-push');

const createPayRouter = require('./paySimulacion');
const mountSeryxBackend = require('./routes/seryxBackend');
const { iniciarCrons, enviarPushARol } = require('./services/cron');
const { securityHeaders, sanitizeNoSQL, apiLimiter } = require('./middleware/security');

app.set('trust proxy', 1); // Obligatorio en Render para leer la IP real
app.use(securityHeaders);
app.use(express.json({ limit: '5mb' })); // Permite subir tus CSV de +4,000 leads sin saturar RAM
app.use(sanitizeNoSQL);
app.use('/api/', apiLimiter);

const app = express();
app.use(cors());
app.use(express.json({ limit: '5mb' }));

// 1. Conexión a MongoDB
if (process.env.MONGO_URI) {
  mongoose.connect(process.env.MONGO_URI)
    .then(() => console.log('✅ MongoDB conectado correctamente'))
    .catch((err) => console.error('❌ Error conectando MongoDB:', err.message));
} else {
  console.warn('⚠️ Falta MONGO_URI en las Variables de Entorno de Render');
}

// 2. Llaves VAPID para Web Push
const vapidKeys = (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY)
  ? { publicKey: process.env.VAPID_PUBLIC_KEY, privateKey: process.env.VAPID_PRIVATE_KEY }
  : webpush.generateVAPIDKeys();

webpush.setVapidDetails(
  'mailto:socredi18@gmail.com',
  vapidKeys.publicKey,
  vapidKeys.privateKey
);

// Compatibilidad con paySimulacion y estado base
const subscriptions = { ADMIN: null, SUPERVISOR: null };
const systemStatus = {
  buttonState: 'ACTIVATE',
  lastError: null,
  clientId: 'SUP-#01',
  updatedAt: null
};

app.use('/api/pay', createPayRouter(webpush, subscriptions));

// 3. Llave pública VAPID
app.get('/api/push/public-key', (req, res) => {
  res.json({ publicKey: vapidKeys.publicKey });
});

// 4. Prueba de Push real con 5s de delay para bloquear la pantalla
app.post('/api/push/test-admin', async (req, res) => {
  res.json({ ok: true });
  setTimeout(async () => {
    const sentDb = await enviarPushARol(
      webpush,
      'ADMIN',
      'Prueba SERYX Exitosa',
      'Tu banner Push funciona incluso con pantalla bloqueada.',
      '/admin.html'
    ).catch(() => false);

    if (!sentDb && subscriptions.ADMIN) {
      webpush.sendNotification(subscriptions.ADMIN, JSON.stringify({
        title: 'Prueba SERYX Exitosa',
        body: 'Tu banner Push funciona incluso con pantalla bloqueada.',
        url: '/admin.html'
      })).catch((err) => console.error('Error Push test:', err.message));
    }
  }, 5000);
});

// 5. Estado general del botón
app.get('/api/support/status', (req, res) => {
  res.json({ ok: true, ...systemStatus });
});

// 6. Montar rutas de SERYX (SDK, Tenants/API Keys, Carga Masiva, Loom, Tracker y Test 10s)
mountSeryxBackend(app, webpush);

// 7. Iniciar CRON Lunes a Viernes (40 correos/día + Seguimientos 72h y Día 7)
iniciarCrons(webpush);

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`🚀 Backend SERYX activo en puerto ${PORT}`));
