const express = require('express');
const cors = require('cors');
const webpush = require('web-push');

const app = express();
app.use(cors());
app.use(express.json());

// Genera llaves VAPID automáticas si no las pones en Variables de Entorno de Render
const vapidKeys = (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY)
  ? { publicKey: process.env.VAPID_PUBLIC_KEY, privateKey: process.env.VAPID_PRIVATE_KEY }
  : webpush.generateVAPIDKeys();

webpush.setVapidDetails(
  'mailto:socredi18@gamil.com',
  vapidKeys.publicKey,
  vapidKeys.privateKey
);

// Memoria temporal para la prueba
const subscriptions = { ADMIN: null, SUPERVISOR: null };
let systemStatus = {
  buttonState: 'ACTIVATE', // 'ACTIVATE' | 'ERROR'
  lastError: null,
  clientId: 'SUP-#01',
  updatedAt: null
};

const createPayRouter = require('./paySimulacion');
app.use('/api/pay', createPayRouter(webpush, subscriptions));

// 1. Obtener llave pública VAPID para suscribir el navegador
app.get('/api/push/public-key', (req, res) => {
  res.json({ publicKey: vapidKeys.publicKey });
});

// Prueba de Push real con 5s de delay para bloquear la pantalla
app.post('/api/push/test-admin', (req, res) => {
  if (!subscriptions.ADMIN) {
    return res.json({ ok: false, error: 'ADMIN no suscrito' });
  }
  res.json({ ok: true });
  setTimeout(() => {
    webpush.sendNotification(subscriptions.ADMIN, JSON.stringify({
      title: 'Prueba S#1 Exitosa',
      body: 'Tu banner Push funciona incluso con pantalla bloqueada.',
      url: '/panel.html'
    })).catch((err) => console.error('Error Push test:', err.message));
  }, 5000);
});


// 2. Guardar suscripción Push por rol (ADMIN o SUPERVISOR)
app.post('/api/push/subscribe', (req, res) => {
  const { role, subscription } = req.body;
  if (!role || !subscription) return res.status(400).json({ ok: false });
  subscriptions[role.toUpperCase()] = subscription;
  res.json({ ok: true, role: role.toUpperCase() });
});

// 3. Consultar estado actual del botón
app.get('/api/support/status', (req, res) => {
  res.json({ ok: true, ...systemStatus });
});

// 4. SUPERVISOR/CLIENTE reporta error -> Push directo a ADMIN
app.post('/api/support/incident', async (req, res) => {
  const { clientId = 'SUP-#01', moduleName = 'Botón Activar Campaña', detail = 'Error 500 simulado' } = req.body;

  systemStatus = {
    buttonState: 'ERROR',
    lastError: `${moduleName}: ${detail}`,
    clientId,
    updatedAt: new Date().toLocaleTimeString()
  };

  let adminNotified = false;
  if (subscriptions.ADMIN) {
    try {
      await webpush.sendNotification(subscriptions.ADMIN, JSON.stringify({
        title: `⚠️ FALLO EN ${clientId}`,
        body: `Le está fallando: ${moduleName} (${detail})`,
        url: '/panel.html'
      }));
      adminNotified = true;
    } catch (err) {
      console.error('Error enviando Push a ADMIN:', err.message);
    }
  }

  res.json({ ok: true, adminNotified, status: systemStatus });
});

// 5. ADMIN marca resuelto -> Botón pasa a ACTIVATE + Push directo a SUPERVISOR
app.post('/api/support/resolve', async (req, res) => {
  systemStatus = {
    ...systemStatus,
    buttonState: 'ACTIVATE',
    lastError: null,
    updatedAt: new Date().toLocaleTimeString()
  };

  let supNotified = false;
  if (subscriptions.SUPERVISOR) {
    try {
      await webpush.sendNotification(subscriptions.SUPERVISOR, JSON.stringify({
        title: '✅ ACTIVO',
        body: 'Ya está el botón resuelto. Toca aquí para continuar.',
        url: '/flujo.html'
      }));
      supNotified = true;
    } catch (err) {
      console.error('Error enviando Push a SUPERVISOR:', err.message);
    }
  }

  res.json({ ok: true, supNotified, status: systemStatus });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Backend de prueba activo en puerto ${PORT}`));
