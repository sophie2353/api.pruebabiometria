const crypto = require('crypto');
const seryx = require('seryx');
const Tenant = require('../models/Tenant');
const LeadOutreach = require('../models/LeadOutreach');
const Incident = require('../models/Incident');
const { enviarLinkSeguimiento } = require('../services/mailer');
const { enviarPushARol } = require('../services/cron');

module.exports = function mountSeryxBackend(app, webpush) {
  const BASE_URL = (process.env.BASE_URL || 'https://apisimulacion-3re4.onrender.com').replace(/\/$/, '');
  const FRONTEND_URL = (process.env.FRONTEND_URL || BASE_URL).replace(/\/$/, '');

  // 1. SERVIR EL SDK PRIVADO SERYX PARA CUALQUIER WEB
  app.get('/seryx.js', (req, res) => {
    res.sendFile(seryx.sdkPath);
  });

  // MIDDLEWARE DE AISLAMIENTO MULTI-CLIENTE POR API KEY
  async function validarTenant(req, res, next) {
    const apiKey = req.headers['x-api-key'] || req.body?.apiKey;
    if (!apiKey) return res.status(401).json({ ok: false, error: 'Falta API Key' });
    const tenant = await Tenant.findOne({ apiKey, active: true });
    if (!tenant) return res.status(401).json({ ok: false, error: 'API Key inválida' });
    req.tenant = tenant;
    next();
  }

  // 2. GENERAR CLIENT_ID Y API_KEY (TRAS PAGO O DESDE ADMIN)
  app.post('/api/admin/create-client', async (req, res) => {
    try {
      const { name, plan = 'SERYX_1500', supportEmail = '' } = req.body;
      const count = await Tenant.countDocuments({ plan: { $nin: ['ADMIN', 'SUPERVISOR'] } });
      const clientId = `CLI-${String(count + 1).padStart(2, '0')}`;
      const apiKey = `srx_live_${crypto.randomBytes(24).toString('hex')}`;

      const tenant = await Tenant.create({ clientId, apiKey, name, plan, supportEmail });
      res.json({ ok: true, clientId: tenant.clientId, apiKey: tenant.apiKey, plan: tenant.plan });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // 3. CONFIGURACIÓN DEL CLIENTE (GUARDAR SLACK / DOMINIO / CORREO)
  app.post('/api/client/config', validarTenant, async (req, res) => {
    const { slackWebhook, supportEmail, allowedDomain } = req.body;
    if (slackWebhook !== undefined) req.tenant.slackWebhook = slackWebhook;
    if (supportEmail !== undefined) req.tenant.supportEmail = supportEmail;
    if (allowedDomain !== undefined) req.tenant.allowedDomain = allowedDomain;
    await req.tenant.save();
    res.json({ ok: true, clientId: req.tenant.clientId });
  });

  // 4. SUSCRIPCIÓN PUSH UNIFICADA (ADMIN, SUPERVISOR, CLIENTE O VISITANTE)
  app.post('/api/push/subscribe', async (req, res) => {
    try {
      const { role, apiKey, leadId, subscription } = req.body;
      if (!subscription) return res.status(400).json({ ok: false, error: 'Falta subscription' });

      if (role === 'VISITOR' && leadId) {
        await Incident.updateMany({ leadId, resolved: false }, { visitorPushSub: subscription });
        return res.json({ ok: true, savedFor: leadId });
      }

      const query = apiKey ? { apiKey } : { clientId: role || 'ADMIN' };
      let tenant = await Tenant.findOne(query);
      if (!tenant && (role === 'ADMIN' || role === 'SUPERVISOR')) {
        tenant = await Tenant.create({
          clientId: role,
          apiKey: `srx_internal_${role.toLowerCase()}`,
          plan: role
        });
      }
      if (!tenant) return res.status(404).json({ ok: false, error: 'Tenant no encontrado' });

      const existe = tenant.pushSubscriptions.some((s) => s.endpoint === subscription.endpoint);
      if (!existe) {
        tenant.pushSubscriptions.push(subscription);
        await tenant.save();
      }
      res.json({ ok: true, clientId: tenant.clientId });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // 5. CARGA MASIVA DESDE FRONTEND (DIVIDE 50/50 ENTRE ADMIN Y SUPERVISOR)
  app.post('/api/outreach/upload', async (req, res) => {
    try {
      const { contacts = [] } = req.body;
      if (!Array.isArray(contacts) || !contacts.length) {
        return res.status(400).json({ ok: false, error: 'Lista vacía' });
      }

      const mitad = Math.ceil(contacts.length / 2);
      const docs = contacts.map((c, idx) => {
        const isAdmin = idx < mitad;
        const num = String(isAdmin ? idx + 1 : idx - mitad + 1).padStart(3, '0');
        return {
          leadId: `${isAdmin ? 'ADM' : 'SUP'}-${num}`,
          owner: isAdmin ? 'ADMIN' : 'SUPERVISOR',
          name: c.name || '',
          company: c.company || '',
          email: c.email || '',
          linkedin: c.linkedin || '',
          instagram: c.instagram || '',
          website: c.website || '',
          type: c.type === 'PRODUCTO' ? 'PRODUCTO' : 'CONSULTORIA'
        };
      });

      await LeadOutreach.insertMany(docs, { ordered: false }).catch(() => {});
      res.json({ ok: true, total: docs.length, adminCount: mitad, supervisorCount: docs.length - mitad });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // 6. OBTENER PANEL DE LEADS PARA ADMIN O SUPERVISOR
  app.get('/api/outreach/leads', async (req, res) => {
    const owner = (req.query.owner || 'ADMIN').toUpperCase();
    const filter = owner === 'ALL' ? {} : { owner };

    const [dailyManual, followUp72h, followUp7d, activeLeads] = await Promise.all([
      LeadOutreach.find({ ...filter, status: { $in: ['PENDING', 'EMAIL_SENT'] } }).limit(20),
      LeadOutreach.find({ ...filter, status: 'LINK_SENT', progress: { $gte: 70, $lte: 80 } }),
      LeadOutreach.find({ ...filter, status: 'LINK_SENT', progress: { $gt: 80 } }),
      LeadOutreach.find({ ...filter, status: { $in: ['POSITIVE', 'LINK_SENT'] } }).sort({ lastViewedAt: -1 }).limit(50)
    ]);

    res.json({ ok: true, dailyManual, followUp72h, followUp7d, activeLeads });
  });

  // 7. MARCAR RESPUESTA POSITIVA -> ENVÍA LINK CON LEAD_ID Y ACTIVA SEGUIMIENTO
  app.post('/api/outreach/positive', async (req, res) => {
    const { leadId } = req.body;
    const lead = await LeadOutreach.findOne({ leadId });
    if (!lead) return res.status(404).json({ ok: false, error: 'Lead no encontrado' });

    const trackingUrl = seryx.crearLinkLead(BASE_URL, lead.leadId);
    await enviarLinkSeguimiento(lead, trackingUrl).catch(() => {});

    lead.status = 'LINK_SENT';
    lead.linkSentAt = new Date();
    await lead.save();

    res.json({ ok: true, leadId: lead.leadId, trackingUrl });
  });

  // 8. DESCARTAR LEAD (NO COMPRÓ)
  app.post('/api/outreach/discard', async (req, res) => {
    const { leadId } = req.body;
    await LeadOutreach.updateOne({ leadId }, { status: 'DISCARDED' });
    res.json({ ok: true, leadId });
  });

  // 9. LINK CORTO /v/:leadId -> REGISTRA APERTURA Y REDIRIGE AL VIDEO EN FLUJO
  app.get('/v/:leadId', async (req, res) => {
    const { leadId } = req.params;
    const lead = await LeadOutreach.findOneAndUpdate(
      { leadId },
      { loomViewed: true, $inc: { viewsCount: 1 }, lastViewedAt: new Date() },
      { new: true }
    );
    const tipo = lead?.type || 'CONSULTORIA';
    res.redirect(302, `${FRONTEND_URL}/index.html?leadId=${encodeURIComponent(leadId)}&type=${tipo}`);
  });

  // 10. RECIBIR % DE AVANCE (50%, 70%, 80%) DESDE SERYX SDK
  app.post('/api/outreach/progress', async (req, res) => {
    const { leadId, progress } = req.body;
    if (!leadId || typeof progress !== 'number') return res.status(400).json({ ok: false });

    const lead = await LeadOutreach.findOne({ leadId });
    if (lead && progress > lead.progress) {
      lead.progress = progress;
      await lead.save();
    }
    res.json({ ok: true });
  });

  // 11. RECIBIR ERROR DE CLIENTE -> AISLADO POR API KEY (SLACK + PUSH DEL CLIENTE)
  app.post('/api/tracker/exit', validarTenant, async (req, res) => {
    const { leadId, reason, detail, url, device, lang } = req.body;
    if (!leadId || !reason) return res.status(400).json({ ok: false });

    await Incident.create({ clientId: req.tenant.clientId, leadId, reason, detail, url, device, lang });

    if (req.tenant.slackWebhook) {
      await seryx.notificarSlack(req.tenant.slackWebhook, { leadId, reason, detail, device, lang, url });
    }

    const payload = JSON.stringify({
      title: `⚠️ Fuga por ${reason}`,
      body: `${leadId}: ${detail}`,
      url: '/client.html'
    });
    for (const sub of req.tenant.pushSubscriptions) {
      await webpush.sendNotification(sub, payload).catch(() => {});
    }

    res.json({ ok: true, isolatedTo: req.tenant.clientId });
  });

  // 12. RESOLVER ERROR -> RECUPERAR AL VISITANTE POR PUSH
  app.post('/api/tracker/resolve-lead', validarTenant, async (req, res) => {
    const { leadId } = req.body;
    const incident = await Incident.findOneAndUpdate(
      { clientId: req.tenant.clientId, leadId, resolved: false },
      { resolved: true, resolvedAt: new Date() },
      { new: true }
    );
    if (!incident) return res.json({ ok: false, error: 'Incidente no encontrado' });

    const textos = {
      BOTON_ERROR: 'un fallo en un botón',
      DISPOSITIVO: 'un ajuste visual en tu dispositivo',
      FORMULARIO_EXTENSO: 'el formulario',
      CHATBOT: 'una pausa en el chat',
      IDIOMA: 'el idioma de la página'
    };

    let notified = false;
    if (incident.visitorPushSub) {
      await webpush.sendNotification(incident.visitorPushSub, JSON.stringify({
        title: '✨ Ya lo solucionamos',
        body: `Ey, saliste de la web por ${textos[incident.reason] || 'un detalle técnico'}. Ya está listo, ¿quieres regresar?`,
        url: incident.url
      })).catch(() => {});
      notified = true;
    }

    res.json({ ok: true, leadNotified: notified });
  });

  // 13. BOTÓN DE TEST COMPLETO (PUSH CON 10 SEGUNDOS DE DIFERENCIA ANDROID / IPHONE)
  app.post('/api/test/full-flow', async (req, res) => {
    res.json({ ok: true, message: 'Test iniciado: Push a ADMIN ahora y a SUPERVISOR en 10 segundos.' });

    await enviarPushARol(
      webpush, 'ADMIN',
      'TEST SERYX (Android/Admin)',
      'Flujo OK: Base de datos, CRON y LeadID operativos.',
      '/admin.html'
    );

    setTimeout(async () => {
      await enviarPushARol(
        webpush, 'SUPERVISOR',
        'TEST SERYX (iPhone/Supervisor)',
        'Notificación recibida 10s después. Seguimientos sincronizados.',
        '/supervisor.html'
      );
    }, 10000);
  });

  // 14. KUNFUPAY: CREAR CHECKOUT POR PAÍS (DESDE FLUJO.HTML)
  app.post('/api/pay/kunfupay/create', async (req, res) => {
    try {
      const { plan = 'CONSULTORIA_450', amount = 450, country = 'US', email, leadId = '' } = req.body;
      const apiKey = process.env.KUNFUPAY_API_KEY;
      const apiUrl = process.env.KUNFUPAY_API_URL;

      if (!apiKey || !apiUrl) {
        return res.status(503).json({ ok: false, error: 'Faltan KUNFUPAY_API_KEY / KUNFUPAY_API_URL en Render.' });
      }

      const kfRes = await fetch(apiUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`
        },
        body: JSON.stringify({
          amount: Number(amount),
          currency: 'USD',
          country,
          customer_email: email,
          description: `SERYX - ${plan}`,
          metadata: { plan, email, leadId, country },
          success_url: `${FRONTEND_URL}/client.html?paid=true`,
          cancel_url: `${FRONTEND_URL}/flujo.html?leadId=${encodeURIComponent(leadId)}`,
          webhook_url: `${BASE_URL}/api/pay/kunfupay/webhook`
        })
      });

      const data = await kfRes.json();
      const checkoutUrl = data.checkout_url || data.payment_url || data.url || data.data?.checkout_url;

      if (!kfRes.ok || !checkoutUrl) {
        return res.status(400).json({ ok: false, error: data.message || 'KunfuPay no devolvió enlace de pago.' });
      }

      res.json({ ok: true, checkoutUrl });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // 15. KUNFUPAY WEBHOOK: PAGO APROBADO -> CREA API KEY + AVISA POR PUSH
  app.post('/api/pay/kunfupay/webhook', async (req, res) => {
    try {
      const secret = process.env.KUNFUPAY_WEBHOOK_SECRET;
      const incomingSecret = req.headers['x-webhook-secret'] || req.headers['x-kunfupay-signature'];
      if (secret && incomingSecret && incomingSecret !== secret) {
        return res.status(401).json({ ok: false, error: 'Firma inválida' });
      }

      const body = req.body || {};
      const status = String(body.status || body.data?.status || '').toLowerCase();
      const aprobado = ['paid', 'approved', 'completed', 'succeeded', 'finished'].includes(status);

      if (!aprobado) return res.json({ ok: true, ignored: true });

      const meta = body.metadata || body.data?.metadata || {};
      const plan = meta.plan || 'CONSULTORIA_450';
      const email = meta.email || body.customer_email || '';
      const leadId = meta.leadId || '';

      const count = await Tenant.countDocuments({ plan: { $nin: ['ADMIN', 'SUPERVISOR'] } });
      const clientId = `CLI-${String(count + 1).padStart(2, '0')}`;
      const apiKey = `srx_live_${crypto.randomBytes(24).toString('hex')}`;

      await Tenant.create({
        clientId,
        apiKey,
        name: email || clientId,
        plan,
        supportEmail: email,
        active: true
      });

      if (leadId) {
        await LeadOutreach.updateOne({ leadId }, { status: 'CONVERTED' });
      }

      await enviarPushARol(
        webpush, 'ADMIN',
        `Nuevo Pago KunfuPay (${plan})`,
        `Cliente ${clientId} creado automáticamente (${email || 'Sin correo'}).`,
        '/admin.html'
      );

      await enviarPushARol(
        webpush, 'SUPERVISOR',
        `Pago Confirmado (${plan})`,
        `${clientId} listo para instalación de SERYX.`,
        '/supervisor.html'
      );

      res.json({ ok: true, clientId });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });
};
