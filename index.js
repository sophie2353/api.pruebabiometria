const express = require('express');
const cors = require('cors');
const webpush = require('web-push');
const seryx = require('seryx');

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

// Almacenamiento en memoria para pruebas (luego pasa a MongoDB)
const leadSubscriptions = {}; // { 'LEAD-XXX': subscription }
const activeIncidents = {};   // { 'LEAD-XXX': { reason, detail, url } }

// 1. RECIBIR ABANDONO / ERROR -> ENVIAR A SLACK + PUSH DE SOPORTE
app.post('/api/tracker/exit', async (req, res) => {
  const { leadId, reason, detail, url, device, lang, slackWebhook } = req.body;
  if (!leadId || !reason) return res.status(400).json({ ok: false });

  activeIncidents[leadId] = { reason, detail, url, device, lang, timestamp: new Date().toISOString() };

  // A) Enviar alerta al Slack del cliente si configuró Webhook
  if (slackWebhook && slackWebhook.startsWith('https://hooks.slack.com/')) {
    fetch(slackWebhook, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: `🚨 *Fuga de Lead Detectada (${leadId})*\n• *Motivo:* ${reason}\n• *Detalle:* ${detail}\n• *Dispositivo:* ${device} (${lang})\n• *URL:* ${url}`
      })
    }).catch((err) => console.error('Error Slack Webhook:', err.message));
  }

  // B) Enviar Push al Admin / Soporte si está suscrito
  if (subscriptions.ADMIN) {
    webpush.sendNotification(subscriptions.ADMIN, JSON.stringify({
      title: `⚠️ Lead salió por ${reason}`,
      body: `${leadId}: ${detail}`,
      url: '/panel.html'
    })).catch(() => {});
  }

  res.json({ ok: true, leadId });
});

// 2. EQUIPO MARCA RESUELTO -> ENVÍA ALERTA DE RECUPERACIÓN AL VISITANTE
app.post('/api/tracker/resolve-lead', async (req, res) => {
  const { leadId } = req.body;
  const incident = activeIncidents[leadId];
  const sub = leadSubscriptions[leadId];

  if (!incident) return res.json({ ok: false, error: 'Incidente no encontrado' });

  const mensajesPorMotivo = {
    BOTON_ERROR: 'un fallo en un botón',
    DISPOSITIVO: 'un ajuste visual en tu dispositivo',
    FORMULARIO_EXTENSO: 'el formulario',
    CHATBOT: 'una pausa en el chat',
    IDIOMA: 'el idioma de la página'
  };

  const motivoTexto = mensajesPorMotivo[incident.reason] || 'un inconveniente técnico';

  if (sub) {
    await webpush.sendNotification(sub, JSON.stringify({
      title: '✨ Ya lo solucionamos para ti',
      body: `Saliste de la web por ${motivoTexto}. Ya está todo listo, ¿quieres regresar?`,
      url: incident.url
    })).catch(() => {});
  }

  delete activeIncidents[leadId];
  res.json({ ok: true, leadNotified: Boolean(sub) });
});

// Sirve el script del SDK para cualquier cliente o tu propio frontend
app.get('/seryx.js', (req, res) => {
  res.sendFile(seryx.sdkPath);
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Backend de prueba activo en puerto ${PORT}`));
