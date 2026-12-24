const crypto = require('crypto');
const dns = require('dns').promises;
const net = require('net');
const seryx = require('seryx');
const Tenant = require('../models/Tenant');
const LeadOutreach = require('../models/LeadOutreach');
const Incident = require('../models/Incident');
const cheerio = require('cheerio');
const { enviarLinkSeguimiento } = require('../services/mailer');
const { enviarPushARol, obtenerEstadoCron, configurarCron } = require('../services/cron');
const { validarStaff, strictLimiter, safeEqual } = require('../middleware/security');

module.exports = function mountSeryxBackend(app, webpush) {
  const BASE_URL = (process.env.BASE_URL || '').replace(/\/+$/, '');
  const FRONTEND_URL = (process.env.FRONTEND_URL || BASE_URL).replace(/\/+$/, '');
  if (!process.env.FRONTEND_URL || (BASE_URL && FRONTEND_URL === BASE_URL)) {
    console.warn('[SERYX] Configura FRONTEND_URL en Render con el dominio del frontend (distinto a BASE_URL).');
  }

  const ACTIVE_FOLLOWUP_STATUSES = ['LINK_SENT', 'AUDIT_READY', 'POSITIVE'];
  const PRECIOS_OFICIALES = {
    CONSULTORIA_450: 450,
    SERYX_RESTANTE: 1050,
    SERYX_1500: 1500,
    SERYX_2750: 2750
  };

  function normalizarHost(rawUrl) {
    try {
      const clean = String(rawUrl || '').trim();
      if (!clean) return '';
      const parsed = new URL(/^https?:\/\//i.test(clean) ? clean : `https://${clean}`);
      return parsed.hostname.replace(/^www\./i, '').toLowerCase();
    } catch {
      return String(rawUrl || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/[/?#].*$/, '');
    }
  }

  function regexHostExacto(host) {
    if (!host) return null;
    const escaped = host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`^\\s*(?:https?://)?(?:www\\.)?${escaped}(?:[:/?#\\s]|$)`, 'i');
  }

  function construirUrlFrontendLead(lead) {
    const leadId = String(lead?.leadId || '').trim();
    const tipo = String(lead?.type || 'CONSULTORIA').toUpperCase() === 'PRODUCTO' ? 'PRODUCTO' : 'CONSULTORIA';
    const esAuditoria = Boolean(lead?.auditSummary || lead?.outreachChannel);
    const destino = esAuditoria ? 'calculadora.html' : 'flujo.html';
    if (!leadId) return `${FRONTEND_URL}/${destino}`;
    return `${FRONTEND_URL}/${destino}?leadId=${encodeURIComponent(leadId)}&type=${encodeURIComponent(tipo)}`;
  }

  function conLeadUrlFrontend(lead) {
    if (!lead) return lead;
    const raw = String(lead.leadUrl || '').trim();
    const esDeBackend =
      !raw ||
      (BASE_URL && raw.startsWith(BASE_URL)) ||
      /^\/v\//i.test(raw) ||
      /onrender\.com\/v\//i.test(raw);
    return esDeBackend ? { ...lead, leadUrl: construirUrlFrontendLead(lead) } : lead;
  }

  function generarLeadId(owner) {
    const prefix = owner === 'SUPERVISOR' ? 'SUP' : 'ADM';
    const stamp = Date.now().toString(36).slice(-5).toUpperCase();
    const rand = crypto.randomBytes(2).toString('hex').toUpperCase();
    return `${prefix}-${stamp}${rand}`;
  }

  async function generarSiguienteClientId() {
    const existentes = await Tenant.find({ clientId: /^CLI-\d+$/ }, { clientId: 1 }).lean();
    let maxNum = 0;
    for (const row of existentes) {
      const m = /^CLI-(\d+)$/.exec(String(row.clientId || ''));
      if (m) maxNum = Math.max(maxNum, parseInt(m[1], 10));
    }
    return `CLI-${String(maxNum + 1).padStart(2, '0')}`;
  }

  function linkRespaldoValido(plan) {
    const BACKUP_PAY_LINKS = {
      CONSULTORIA_450: (process.env.BACKUP_PAY_450_URL || '').trim(),
      SERYX_RESTANTE: (process.env.BACKUP_PAY_1050_URL || '').trim(),
      SERYX_1500: (process.env.BACKUP_PAY_1500_URL || '').trim(),
      SERYX_2750: (process.env.BACKUP_PAY_2750_URL || '').trim()
    };
    const url = BACKUP_PAY_LINKS[plan] || '';
    return /^https:\/\//i.test(url) ? url : '';
  }

  function enriquecerSeguimiento(lead, tier) {
    const refDate = lead.linkSentAt || lead.lastProgressAt || lead.releasedAt || lead.createdAt;
    const hoursElapsed = refDate ? Math.floor((Date.now() - new Date(refDate).getTime()) / 3600000) : 0;
    const thresholdHours = tier === '7d' ? 168 : 72;
    const notified = tier === '7d' ? Boolean(lead.followUp7dNotified) : Boolean(lead.followUp72hNotified);
    return {
      ...lead,
      targetTier: tier,
      hoursElapsed,
      cronDue: notified || hoursElapsed >= thresholdHours
    };
  }

  // 1. SERVIR EL SDK PRIVADO SERYX PARA CUALQUIER WEB
  app.get('/seryx.js', (req, res) => {
    res.sendFile(seryx.sdkPath);
  });

  // MIDDLEWARE DE AISLAMIENTO MULTI-CLIENTE POR API KEY
  async function validarTenant(req, res, next) {
    try {
      const apiKey = req.headers['x-api-key'] || req.body?.apiKey;
      if (typeof apiKey !== 'string' || !apiKey.startsWith('srx_')) {
        return res.status(401).json({ ok: false, error: 'API Key inválida o ausente' });
      }
      const tenant = await Tenant.findOne({ apiKey, active: true });
      if (!tenant) return res.status(401).json({ ok: false, error: 'API Key inválida' });
      req.tenant = tenant;
      next();
    } catch (err) {
      console.error('[SERYX TENANT AUTH]', err);
      res.status(500).json({ ok: false, error: 'Error interno de autenticación' });
    }
  }

  // 2. GENERAR CLIENT_ID Y API_KEY (SOLO STAFF)
  app.post('/api/admin/create-client', validarStaff, strictLimiter, async (req, res) => {
    try {
      const name = String(req.body.name || 'Nuevo Cliente').slice(0, 120);
      const rawPlan = String(req.body.plan || 'SERYX_1500').slice(0, 40);
      const plan = Object.prototype.hasOwnProperty.call(PRECIOS_OFICIALES, rawPlan) ? rawPlan : 'SERYX_1500';
      const supportEmail = String(req.body.supportEmail || '').slice(0, 150);

      const clientId = await generarSiguienteClientId();
      const apiKey = `srx_live_${crypto.randomBytes(24).toString('hex')}`;

      const tenant = await Tenant.create({ clientId, apiKey, name, plan, supportEmail });
      res.json({ ok: true, clientId: tenant.clientId, apiKey: tenant.apiKey, plan: tenant.plan });
    } catch (err) {
      console.error('[SERYX CREATE CLIENT]', err);
      res.status(500).json({ ok: false, error: 'Error creando cliente' });
    }
  });

  // 3. CONFIGURACIÓN DEL CLIENTE (AISLADO POR API KEY)
  app.post('/api/client/config', validarTenant, async (req, res) => {
    try {
      const { slackWebhook, supportEmail, allowedDomain } = req.body;
      if (typeof slackWebhook === 'string') {
        if (slackWebhook && !slackWebhook.startsWith('https://hooks.slack.com/')) {
          return res.status(400).json({ ok: false, error: 'Webhook de Slack inválido' });
        }
        req.tenant.slackWebhook = slackWebhook;
      }
      if (typeof supportEmail === 'string') req.tenant.supportEmail = supportEmail.slice(0, 150);
      if (typeof allowedDomain === 'string') req.tenant.allowedDomain = allowedDomain.slice(0, 150);
      await req.tenant.save();
      res.json({ ok: true, clientId: req.tenant.clientId });
    } catch (err) {
      console.error('[SERYX CLIENT CONFIG]', err);
      res.status(500).json({ ok: false, error: 'Error guardando configuración' });
    }
  });

  // 4. SUSCRIPCIÓN PUSH UNIFICADA (STAFF PROTEGIDO + CLIENTE + VISITANTE)
  app.post('/api/push/subscribe', async (req, res) => {
    try {
      const { role, apiKey, leadId, subscription } = req.body;
      if (!subscription || typeof subscription.endpoint !== 'string') {
        return res.status(400).json({ ok: false, error: 'Falta subscription válida' });
      }

      if (role === 'VISITOR' && leadId) {
        await Incident.updateMany({ leadId: String(leadId), resolved: false }, { visitorPushSub: subscription });
        return res.json({ ok: true, savedFor: String(leadId) });
      }

      if (!apiKey) {
        const staffSecret = process.env.STAFF_API_SECRET;
        const incoming = req.headers['x-staff-key'];
        if (!staffSecret || !incoming || !safeEqual(String(incoming), staffSecret)) {
          return res.status(401).json({ ok: false, error: 'Acceso Staff requerido para Push interno' });
        }
      }

      const safeRole = role === 'SUPERVISOR' ? 'SUPERVISOR' : 'ADMIN';
      const query = typeof apiKey === 'string' ? { apiKey, active: true } : { clientId: safeRole };
      let tenant = await Tenant.findOne(query);

      if (!tenant && !apiKey) {
        tenant = await Tenant.create({
          clientId: safeRole,
          apiKey: `srx_internal_${safeRole.toLowerCase()}_${crypto.randomBytes(8).toString('hex')}`,
          plan: safeRole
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
      console.error('[SERYX PUSH SUB]', err);
      res.status(500).json({ ok: false, error: 'Error guardando suscripción Push' });
    }
  });

  // 5. CARGA MASIVA SIN COLISIÓN DE IDs + DEDUPLICACIÓN (SOLO STAFF, 50/50)
  app.post('/api/outreach/upload', validarStaff, strictLimiter, async (req, res) => {
    try {
      const { contacts = [] } = req.body;
      if (!Array.isArray(contacts) || !contacts.length) {
        return res.status(400).json({ ok: false, error: 'Lista vacía' });
      }

      const existentes = await LeadOutreach.find({}, { leadId: 1, email: 1, website: 1 }).lean();
      let maxAdmin = 0;
      let maxSup = 0;
      const seenEmails = new Set();
      const seenHosts = new Set();

      for (const row of existentes) {
        const mAdm = /^ADM-(\d+)$/.exec(String(row.leadId || ''));
        if (mAdm) maxAdmin = Math.max(maxAdmin, parseInt(mAdm[1], 10));
        const mSup = /^SUP-(\d+)$/.exec(String(row.leadId || ''));
        if (mSup) maxSup = Math.max(maxSup, parseInt(mSup[1], 10));

        const em = String(row.email || '').trim().toLowerCase();
        if (em) seenEmails.add(em);
        const host = normalizarHost(row.website);
        if (host) seenHosts.add(host);
      }

      const nextAdminStart = maxAdmin + 1;
      const nextSupStart = maxSup + 1;
      const nuevos = [];
      let skippedDuplicates = 0;

      for (const c of contacts) {
        const email = String(c.email || '').trim().toLowerCase().slice(0, 150);
        const website = String(c.website || '').trim().slice(0, 250);
        const host = normalizarHost(website);

        if ((email && seenEmails.has(email)) || (host && seenHosts.has(host))) {
          skippedDuplicates++;
          continue;
        }
        if (email) seenEmails.add(email);
        if (host) seenHosts.add(host);

        nuevos.push({
          name: String(c.name || '').slice(0, 120),
          company: String(c.company || '').slice(0, 120),
          email,
          linkedin: String(c.linkedin || '').slice(0, 250),
          instagram: String(c.instagram || '').slice(0, 150),
          website,
          type: c.type === 'PRODUCTO' ? 'PRODUCTO' : 'CONSULTORIA'
        });
      }

      if (!nuevos.length) {
        return res.json({
          ok: true,
          total: contacts.length,
          inserted: 0,
          skippedDuplicates,
          adminCount: 0,
          supervisorCount: 0,
          nextAdminStart,
          nextSupStart
        });
      }

      const mitad = Math.ceil(nuevos.length / 2);
      const docs = nuevos.map((c, idx) => {
        const isAdmin = idx < mitad;
        const seq = isAdmin ? (nextAdminStart + idx) : (nextSupStart + (idx - mitad));
        const num = String(seq).padStart(4, '0');
        return {
          leadId: `${isAdmin ? 'ADM' : 'SUP'}-${num}`,
          owner: isAdmin ? 'ADMIN' : 'SUPERVISOR',
          ...c
        };
      });

      let inserted = 0;
      try {
        const resInsert = await LeadOutreach.insertMany(docs, { ordered: false });
        inserted = resInsert.length;
      } catch (bulkErr) {
        if (Array.isArray(bulkErr.insertedDocs)) inserted = bulkErr.insertedDocs.length;
        else if (typeof bulkErr.result?.nInserted === 'number') inserted = bulkErr.result.nInserted;
        else throw bulkErr;
        skippedDuplicates += Math.max(0, docs.length - inserted);
      }

      res.json({
        ok: true,
        total: contacts.length,
        inserted,
        skippedDuplicates,
        adminCount: mitad,
        supervisorCount: nuevos.length - mitad,
        nextAdminStart,
        nextSupStart
      });
    } catch (err) {
      console.error('[SERYX UPLOAD]', err);
      res.status(500).json({ ok: false, error: 'Error cargando contactos' });
    }
  });

  // 5B. GUARDAR WEB FALLIDA AUTOMÁTICAMENTE DESDE CALCULADORA
  app.post('/api/outreach/audit-fail', validarStaff, async (req, res) => {
    try {
      const safeOwner = String(req.body.owner || 'SUPERVISOR').toUpperCase() === 'ADMIN' ? 'ADMIN' : 'SUPERVISOR';
      const website = String(req.body.website || '').trim().slice(0, 300);
      if (!website) {
        return res.status(400).json({ ok: false, error: 'Falta website' });
      }

      const host = normalizarHost(website);
      const rxHost = regexHostExacto(host);
      const incomingId = String(req.body.leadId || '').trim().slice(0, 40);

      let existing = null;
      if (rxHost) {
        existing = await LeadOutreach.findOne({
          owner: safeOwner,
          status: 'AUDIT_PENDING',
          website: rxHost
        }).sort({ updatedAt: -1 });
      }

      const updateFields = {
        website,
        company: host || website,
        auditSummary: String(req.body.auditSummary || '').slice(0, 500),
        auditDetails: req.body.auditDetails || null,
        progressPct: Number.isFinite(Number(req.body.progressPct)) ? Number(req.body.progressPct) : null,
        exitPct: Number.isFinite(Number(req.body.exitPct)) ? Number(req.body.exitPct) : null,
        monthlyLoss: Number.isFinite(Number(req.body.monthlyLoss)) ? Number(req.body.monthlyLoss) : 0,
        type: 'CONSULTORIA',
        status: 'AUDIT_PENDING'
      };

      if (existing) {
        Object.assign(existing, updateFields);
        await existing.save();
        return res.json({ ok: true, leadId: existing.leadId, lead: existing });
      }

      let finalId = incomingId && !incomingId.startsWith('TMP-') ? incomingId : generarLeadId(safeOwner);
      if (incomingId && !incomingId.startsWith('TMP-')) {
        const byId = await LeadOutreach.findOne({ leadId: incomingId }, { status: 1 }).lean();
        if (byId && byId.status !== 'AUDIT_PENDING') {
          finalId = generarLeadId(safeOwner);
        }
      }

      const created = await LeadOutreach.findOneAndUpdate(
        { leadId: finalId },
        { $set: { owner: safeOwner, ...updateFields }, $setOnInsert: { leadId: finalId } },
        { upsert: true, new: true }
      );

      res.json({ ok: true, leadId: created.leadId, lead: created });
    } catch (err) {
      console.error('[SERYX AUDIT FAIL]', err);
      res.status(500).json({ ok: false, error: 'Error guardando fallo de calculadora' });
    }
  });

  // 5C. RECIBIR TABLA EDITADA -> COLA CRON 8:00 AM (PROMUEVE PENDING + LIMPIA DUPLICADOS)
  app.post('/api/outreach/audit-batch', validarStaff, async (req, res) => {
    try {
      const safeOwner = String(req.body.owner || 'SUPERVISOR').toUpperCase() === 'ADMIN' ? 'ADMIN' : 'SUPERVISOR';
      const rawChannel = String(req.body.channel || '').toLowerCase();
      const channel = safeOwner === 'ADMIN'
        ? 'gmail'
        : (rawChannel === 'instagram_linkedin' ? 'instagram_linkedin' : 'instagram');

      const items = Array.isArray(req.body.items) ? req.body.items : [];
      if (!items.length) {
        return res.status(400).json({ ok: false, error: 'No hay filas para programar' });
      }

      const saved = [];
      const queuedIds = [];

      for (const item of items.slice(0, 100)) {
        const website = String(item.website || '').trim().slice(0, 300);
        if (!website) continue;

        const host = normalizarHost(website);
        const rxHost = regexHostExacto(host);
        const incomingId = String(item.leadId || '').trim().slice(0, 40);

        let existing = null;
        if (incomingId && !incomingId.startsWith('TMP-')) {
          const byId = await LeadOutreach.findOne({ leadId: incomingId });
          if (byId && byId.owner === safeOwner && ['AUDIT_PENDING', 'AUDIT_QUEUED', 'DISCARDED'].includes(byId.status)) {
            existing = byId;
          }
        }
        if (!existing && rxHost) {
          existing = await LeadOutreach.findOne({
            owner: safeOwner,
            status: 'AUDIT_PENDING',
            website: rxHost
          }).sort({ updatedAt: -1 });
        }

        const leadId = existing ? existing.leadId : generarLeadId(safeOwner);
        const itemChannel = safeOwner === 'ADMIN'
          ? 'gmail'
          : (item.outreachChannel === 'instagram_linkedin' || item.channel === 'instagram_linkedin'
            ? 'instagram_linkedin'
            : channel);

        const auditSummary = String(item.auditSummary || '').slice(0, 500);
        const leadUrl = construirUrlFrontendLead({
          leadId,
          type: 'CONSULTORIA',
          auditSummary,
          outreachChannel: itemChannel
        });

        const doc = await LeadOutreach.findOneAndUpdate(
          { leadId },
          {
            $set: {
              owner: safeOwner,
              website,
              company: host || website,
              email: safeOwner === 'ADMIN' ? String(item.email || '').trim().slice(0, 150) : '',
              instagram: safeOwner === 'SUPERVISOR' ? String(item.instagram || '').trim().slice(0, 150) : '',
              niche: String(item.niche || '').trim().slice(0, 100),
              country: String(item.country || '').trim().slice(0, 80),
              city: String(item.city || '').trim().slice(0, 80),
              outreachChannel: itemChannel,
              auditSummary,
              auditDetails: item.auditDetails || null,
              progressPct: Number.isFinite(Number(item.progressPct)) ? Number(item.progressPct) : null,
              exitPct: Number.isFinite(Number(item.exitPct)) ? Number(item.exitPct) : null,
              leadUrl,
              status: 'AUDIT_QUEUED',
              queuedAt: new Date(),
              type: 'CONSULTORIA'
            },
            $setOnInsert: { leadId }
          },
          { upsert: true, new: true }
        );

        // Elimina cualquier AUDIT_PENDING duplicado de la misma web que haya quedado sin IG/correo
        if (rxHost) {
          await LeadOutreach.deleteMany({
            owner: safeOwner,
            status: 'AUDIT_PENDING',
            leadId: { $ne: leadId },
            website: rxHost
          });
        }

        saved.push(doc);
        queuedIds.push(doc.leadId);
      }

      res.json({ ok: true, count: saved.length, channel, queuedIds, items: saved });
    } catch (err) {
      console.error('[SERYX AUDIT BATCH]', err);
      res.status(500).json({ ok: false, error: 'Error programando lote para CRON' });
    }
  });

  // 5D. GUARDAR ESTADO "ENVIADO" EN MONGODB (ADMIN Y SUPERVISOR)
  app.post('/api/outreach/mark-sent', validarStaff, async (req, res) => {
    try {
      const leadId = String(req.body.leadId || '').trim().slice(0, 40);
      const sent = req.body.sent !== false;
      const rawChannel = String(req.body.channel || '').toLowerCase();

      const lead = await LeadOutreach.findOne({ leadId });
      if (!lead) return res.status(404).json({ ok: false, error: 'Lead no encontrado' });

      lead.sentByStaff = sent;
      lead.auditSentAt = sent ? new Date() : null;
      if (sent) {
        const allowed = lead.owner === 'ADMIN'
          ? ['gmail']
          : ['instagram', 'instagram_linkedin', 'linkedin'];
        if (allowed.includes(rawChannel)) lead.sentChannel = rawChannel;
        else if (lead.outreachChannel) lead.sentChannel = lead.outreachChannel;
        if (!lead.emailSentAt) lead.emailSentAt = new Date();
      } else {
        lead.sentChannel = '';
      }

      await lead.save();
      res.json({ ok: true, leadId: lead.leadId, sentByStaff: lead.sentByStaff, auditSentAt: lead.auditSentAt });
    } catch (err) {
      console.error('[SERYX MARK SENT]', err);
      res.status(500).json({ ok: false, error: 'Error guardando estado enviado' });
    }
  });

  // 5E. GUARDAR ESTADO "SEGUIMIENTO LISTO" EN MONGODB (72h o Día 7)
  app.post('/api/outreach/followup-done', validarStaff, async (req, res) => {
    try {
      const leadId = String(req.body.leadId || '').trim().slice(0, 40);
      const tier = String(req.body.tier || '72h').toLowerCase() === '7d' ? '7d' : '72h';
      const done = req.body.done !== false;

      const lead = await LeadOutreach.findOne({ leadId });
      if (!lead) return res.status(404).json({ ok: false, error: 'Lead no encontrado' });

      if (tier === '7d') {
        lead.followUp7dDone = done;
        lead.followUp7dDoneAt = done ? new Date() : null;
        lead.followUpStage = done ? '7D_DONE' : (lead.followUp7dNotified ? '7D_DUE' : 'TRACKING_80');
      } else {
        lead.followUp72hDone = done;
        lead.followUp72hDoneAt = done ? new Date() : null;
        lead.followUpStage = done ? '72H_DONE' : (lead.followUp72hNotified ? '72H_DUE' : 'TRACKING_70');
      }

      await lead.save();
      res.json({ ok: true, leadId: lead.leadId, tier, done, followUpStage: lead.followUpStage });
    } catch (err) {
      console.error('[SERYX FOLLOWUP DONE]', err);
      res.status(500).json({ ok: false, error: 'Error guardando seguimiento' });
    }
  });

  // 5F. CONSULTAR ESTADO DEL CRON (PAUSA SUPERVISOR + MODO DICIEMBRE)
  app.get('/api/cron/status', validarStaff, async (req, res) => {
    try {
      const status = await obtenerEstadoCron();
      res.json(status);
    } catch (err) {
      console.error('[SERYX CRON STATUS]', err);
      res.status(500).json({ ok: false, error: 'Error consultando estado del CRON' });
    }
  });

  // 5G. CONTROLAR CRON ('resume_tomorrow' | 'pause_now' + toggle holidayMode)
  app.post('/api/cron/control', validarStaff, strictLimiter, async (req, res) => {
    try {
      const rawAction = String(req.body.action || '').trim();
      const action = ['resume_tomorrow', 'pause_now'].includes(rawAction) ? rawAction : '';
      const holidayMode = typeof req.body.holidayMode === 'boolean' ? req.body.holidayMode : undefined;

      if (!action && typeof holidayMode !== 'boolean') {
        return res.status(400).json({ ok: false, error: 'Acción inválida' });
      }

      const status = await configurarCron({ action, holidayMode });
      res.json(status);
    } catch (err) {
      console.error('[SERYX CRON CONTROL]', err);
      res.status(500).json({ ok: false, error: 'Error actualizando CRON' });
    }
  });

  // 6. OBTENER PANEL DE LEADS (SOLO STAFF)
  app.get('/api/outreach/leads', validarStaff, async (req, res) => {
    try {
      const rawOwner = String(req.query.owner || 'ADMIN').toUpperCase();
      const allowedOwners = ['ADMIN', 'SUPERVISOR', 'ALL'];
      const owner = allowedOwners.includes(rawOwner) ? rawOwner : 'ADMIN';
      const filter = owner === 'ALL' ? {} : { owner };

      const [
        auditPending,
        auditQueued,
        auditReady,
        dailyManual,
        rawFollowUp72h,
        rawFollowUp7d,
        activeLeads,
        discardedLeads,
        clientsCount,
        errorsCount,
        cronControl
      ] = await Promise.all([
        LeadOutreach.find({ ...filter, status: 'AUDIT_PENDING' }).sort({ updatedAt: -1 }).limit(50).lean(),
        LeadOutreach.find({ ...filter, status: 'AUDIT_QUEUED' }).sort({ queuedAt: -1 }).limit(100).lean(),
        LeadOutreach.find({ ...filter, status: 'AUDIT_READY' }).sort({ releasedAt: -1 }).limit(50).lean(),
        LeadOutreach.find({ ...filter, status: { $in: ['PENDING', 'EMAIL_SENT'] } }).limit(20).lean(),
        LeadOutreach.find({
          ...filter,
          status: { $in: ACTIVE_FOLLOWUP_STATUSES },
          progress: { $gte: 70, $lte: 80 },
          followUp72hDone: { $ne: true }
        }).sort({ progress: -1, lastProgressAt: -1 }).lean(),
        LeadOutreach.find({
          ...filter,
          status: { $in: ACTIVE_FOLLOWUP_STATUSES },
          progress: { $gt: 80 },
          followUp7dDone: { $ne: true }
        }).sort({ progress: -1, lastProgressAt: -1 }).lean(),
        LeadOutreach.find({
          ...filter,
          $or: [
            { status: { $in: ['POSITIVE', 'LINK_SENT'] } },
            { status: 'AUDIT_READY', loomViewed: true },
            { status: 'AUDIT_READY', progress: { $gt: 0 } }
          ]
        }).sort({ lastProgressAt: -1, lastViewedAt: -1 }).limit(50).lean(),
        LeadOutreach.find({ ...filter, status: 'DISCARDED' }).sort({ updatedAt: -1 }).limit(50).lean(),
        Tenant.countDocuments({ active: true, clientId: { $nin: ['ADMIN', 'SUPERVISOR'] } }),
        Incident.countDocuments({ resolved: false }),
        obtenerEstadoCron().catch(() => null)
      ]);

      const queuedHostTimes = new Map();
      for (const q of auditQueued) {
        const h = normalizarHost(q.website);
        if (!h) continue;
        const qt = q.queuedAt ? new Date(q.queuedAt).getTime() : 0;
        const prev = queuedHostTimes.get(h) ?? -1;
        if (qt > prev) queuedHostTimes.set(h, qt);
      }
      const queuedIds = new Set(auditQueued.map((q) => String(q.leadId || '').trim()).filter(Boolean));
      const cleanAuditPending = auditPending.filter((p) => {
        const pid = String(p.leadId || '').trim();
        if (pid && queuedIds.has(pid)) return false;
        const h = normalizarHost(p.website);
        if (h && queuedHostTimes.has(h)) {
          const qt = queuedHostTimes.get(h);
          const pt = p.updatedAt ? new Date(p.updatedAt).getTime() : 0;
          if (!pt || !qt || pt <= qt + 10000) return false;
        }
        return true;
      });

      const followUp72h = rawFollowUp72h.map((l) => conLeadUrlFrontend(enriquecerSeguimiento(l, '72h')));
      const followUp7d = rawFollowUp7d.map((l) => conLeadUrlFrontend(enriquecerSeguimiento(l, '7d')));

      res.json({
        ok: true,
        auditPending: cleanAuditPending,
        auditQueued: auditQueued.map(conLeadUrlFrontend),
        auditReady: auditReady.map(conLeadUrlFrontend),
        dailyManual: dailyManual.map(conLeadUrlFrontend),
        followUp72h,
        followUp7d,
        activeLeads: activeLeads.map(conLeadUrlFrontend),
        discardedLeads,
        stats: { clients: clientsCount, errors: errorsCount },
        cronControl
      });
    } catch (err) {
      console.error('[SERYX LEADS]', err);
      res.status(500).json({ ok: false, error: 'Error consultando leads' });
    }
  });

  // 7. MARCAR "RESPONDIÓ" (APUNTA A FRONTEND_URL + PROTEGE CONVERTIDOS)
  app.post('/api/outreach/positive', validarStaff, async (req, res) => {
    try {
      const leadId = String(req.body.leadId || '');
      const lead = await LeadOutreach.findOne({ leadId });
      if (!lead) return res.status(404).json({ ok: false, error: 'Lead no encontrado' });
      if (lead.status === 'CONVERTED') {
        return res.status(409).json({ ok: false, error: 'El lead ya está convertido.' });
      }

      const trackingUrl = construirUrlFrontendLead(lead);

      if (lead.email) {
        await enviarLinkSeguimiento(lead, trackingUrl).catch(() => {});
      }

      const now = new Date();
      lead.status = 'LINK_SENT';
      lead.leadUrl = trackingUrl;
      lead.linkSentAt = lead.linkSentAt || now;
      lead.sentByStaff = true;
      lead.auditSentAt = lead.auditSentAt || now;
      if (!lead.emailSentAt) lead.emailSentAt = now;
      await lead.save();

      res.json({ ok: true, leadId: lead.leadId, trackingUrl, progress: lead.progress || 0 });
    } catch (err) {
      console.error('[SERYX POSITIVE]', err);
      res.status(500).json({ ok: false, error: 'Error actualizando lead' });
    }
  });

  // 8. DESCARTAR LEAD (SOLO STAFF)
  app.post('/api/outreach/discard', validarStaff, async (req, res) => {
    try {
      const leadId = String(req.body.leadId || '');
      await LeadOutreach.updateOne({ leadId }, { status: 'DISCARDED' });
      res.json({ ok: true, leadId });
    } catch (err) {
      console.error('[SERYX DISCARD]', err);
      res.status(500).json({ ok: false, error: 'Error descartando lead' });
    }
  });

    // 8B. ELIMINAR AUDIT_PENDING (INDIVIDUAL O TODOS) - SOLO STAFF
  app.post('/api/outreach/audit-pending/clear', validarStaff, async (req, res) => {
    try {
      const safeOwner = String(req.body.owner || 'SUPERVISOR').toUpperCase() === 'ADMIN' ? 'ADMIN' : 'SUPERVISOR';
      const leadId = String(req.body.leadId || '').trim().slice(0, 40);

      const query = { owner: safeOwner, status: 'AUDIT_PENDING' };
      if (leadId) query.leadId = leadId;

      const result = await LeadOutreach.deleteMany(query);
      res.json({ ok: true, deleted: result.deletedCount || 0 });
    } catch (err) {
      console.error('[SERYX CLEAR PENDING]', err);
      res.status(500).json({ ok: false, error: 'Error eliminando pendientes' });
    }
  });

  // 9. LINK CORTO /v/:leadId (COMPATIBILIDAD CON ENLACES ANTIGUOS)
  app.get('/v/:leadId', async (req, res) => {
    try {
      const leadId = String(req.params.leadId || '').slice(0, 40);
      const lead = await LeadOutreach.findOneAndUpdate(
        { leadId },
        {
          $set: { loomViewed: true, lastViewedAt: new Date() },
          $inc: { viewsCount: 1 },
          $max: { progress: 25 }
        },
        { new: true }
      );

      if (lead && (!lead.linkSentAt || !lead.lastStep)) {
        if (!lead.linkSentAt) lead.linkSentAt = new Date();
        if (!lead.lastStep) lead.lastStep = 'LINK_OPENED';
        if (!lead.lastProgressAt) lead.lastProgressAt = new Date();
        await lead.save();
      }

      res.redirect(302, construirUrlFrontendLead(lead || { leadId }));
    } catch {
      res.redirect(302, `${FRONTEND_URL}/flujo.html`);
    }
  });

  // 10. RECIBIR % DE AVANCE Y CLICS (countView) DESDE LA WEB (MONOTÓNICO, TOPE PÚBLICO 99%)
  app.post('/api/outreach/progress', async (req, res) => {
    try {
      const leadId = String(req.body.leadId || '').trim().slice(0, 40);
      const hasProgress = req.body.progress !== undefined && req.body.progress !== null && req.body.progress !== '';
      const countView = req.body.countView === true;
      const rawProgress = hasProgress ? Number(req.body.progress) : 0;
      const step = String(req.body.step || '').trim().slice(0, 40);

      if (!leadId || (!hasProgress && !countView) || Number.isNaN(rawProgress) || rawProgress < 0 || rawProgress > 100) {
        return res.status(400).json({ ok: false });
      }

      const lead = await LeadOutreach.findOne({ leadId });
      if (!lead) return res.json({ ok: true, ignored: true });
      if (lead.status === 'CONVERTED' || lead.status === 'DISCARDED') {
        return res.json({ ok: true, leadId: lead.leadId, progress: lead.progress, ignored: true });
      }

      const safeProgress = Math.max(0, Math.min(99, Math.round(rawProgress)));
      const now = new Date();
      let changed = false;

      if (!lead.linkSentAt) {
        lead.linkSentAt = now;
        changed = true;
      }

      if (countView) {
        lead.loomViewed = true;
        lead.lastViewedAt = now;
        lead.viewsCount = (lead.viewsCount || 0) + 1;
        changed = true;
      }

      if (hasProgress && safeProgress > (lead.progress || 0)) {
        lead.progress = safeProgress;
        lead.lastProgressAt = now;
        changed = true;
      }

      const esPasoInicial = step === 'FLOW_OPENED' || step === 'LINK_OPENED';
      if (step && step !== lead.lastStep && !(esPasoInicial && (lead.progress || 0) > safeProgress)) {
        lead.lastStep = step;
        changed = true;
      }

      if (lead.progress > 80 && !lead.followUp7dDone && !['7D_DUE', '7D_DONE'].includes(lead.followUpStage)) {
        if (lead.followUpStage !== 'TRACKING_80') {
          lead.followUpStage = 'TRACKING_80';
          changed = true;
        }
      } else if (lead.progress >= 70 && lead.progress <= 80 && !lead.followUp72hDone && lead.followUpStage === 'NONE') {
        lead.followUpStage = 'TRACKING_70';
        changed = true;
      }

      if (changed) await lead.save();

      res.json({
        ok: true,
        leadId: lead.leadId,
        progress: lead.progress,
        followUpStage: lead.followUpStage,
        viewsCount: lead.viewsCount || 0
      });
    } catch (err) {
      console.error('[SERYX PROGRESS]', err);
      res.status(500).json({ ok: false });
    }
  });

  // 11. RECIBIR ERROR DE CLIENTE -> AISLADO POR API KEY
  app.post('/api/tracker/exit', validarTenant, async (req, res) => {
    try {
      const leadId = String(req.body.leadId || '').slice(0, 80);
      const reason = String(req.body.reason || '').slice(0, 40);
      const detail = String(req.body.detail || '').slice(0, 300);
      const url = String(req.body.url || '').slice(0, 300);
      const device = String(req.body.device || '').slice(0, 80);
      const lang = String(req.body.lang || '').slice(0, 20);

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
    } catch (err) {
      console.error('[SERYX TRACKER EXIT]', err);
      res.status(500).json({ ok: false, error: 'Error registrando evento' });
    }
  });

  // 12. RESOLVER ERROR -> RECUPERAR AL VISITANTE POR PUSH
  app.post('/api/tracker/resolve-lead', validarTenant, async (req, res) => {
    try {
      const leadId = String(req.body.leadId || '');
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
    } catch (err) {
      console.error('[SERYX RESOLVE]', err);
      res.status(500).json({ ok: false, error: 'Error resolviendo incidente' });
    }
  });

  // 13. BOTÓN DE TEST COMPLETO (SOLO STAFF)
  app.post('/api/test/full-flow', validarStaff, strictLimiter, async (req, res) => {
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

  // 14. KUNFUPAY + FALLBACK AUTOMÁTICO A 3 LINKS DE PAGO DE RESPALDO
  app.post('/api/pay/kunfupay/create', strictLimiter, async (req, res) => {
    try {
      const plan = String(req.body.plan || 'CONSULTORIA_450');
      const amount = PRECIOS_OFICIALES[plan];
      if (!amount) {
        return res.status(400).json({ ok: false, error: 'Plan inválido' });
      }

      const country = String(req.body.country || 'US').slice(0, 10);
      const email = String(req.body.email || '').trim().slice(0, 150);
      const leadId = String(req.body.leadId || '').slice(0, 40);
      const leadQuery = leadId ? `&leadId=${encodeURIComponent(leadId)}` : '';

      const apiKey = process.env.KUNFUPAY_API_KEY;
      const apiUrl = process.env.KUNFUPAY_API_URL;
      const backupUrl = linkRespaldoValido(plan);

      async function responderConRespaldo(motivo) {
        if (!backupUrl) {
          return res.status(503).json({ ok: false, error: motivo || 'Pasarela en configuración.' });
        }

        enviarPushARol(
          webpush, 'ADMIN',
          `Checkout Respaldo (${plan})`,
          `${email || 'Prospecto'} (${leadId || 'Sin LeadID'}) fue enviado al link de respaldo ($${amount}). Verifica pago manualmente.`,
          '/admin.html'
        ).catch(() => {});

        return res.json({
          ok: true,
          checkoutUrl: backupUrl,
          provider: 'backup',
          fallback: true,
          manualVerify: true,
          plan,
          amount
        });
      }

      if (!apiKey || !apiUrl) {
        return await responderConRespaldo('KunfuPay aún no está configurado.');
      }

      try {
        const kfRes = await fetch(apiUrl, {
          method: 'POST',
          signal: AbortSignal.timeout(8000),
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`
          },
          body: JSON.stringify({
            amount,
            currency: 'USD',
            country,
            customer_email: email,
            description: `SERYX - ${plan}`,
            metadata: { plan, email, leadId, country },
            success_url: plan === 'CONSULTORIA_450'
              ? `${FRONTEND_URL}/calculadora.html?paid=audit${leadQuery}`
              : `${FRONTEND_URL}/client.html?paid=true${leadQuery}`,
            cancel_url: leadId
              ? `${FRONTEND_URL}/flujo.html?leadId=${encodeURIComponent(leadId)}`
              : `${FRONTEND_URL}/flujo.html`,
            webhook_url: `${BASE_URL}/api/pay/kunfupay/webhook`
          })
        });

        const data = await kfRes.json().catch(() => ({}));
        const checkoutUrl = data.checkout_url || data.payment_url || data.url || data.data?.checkout_url;

        if (!kfRes.ok || !checkoutUrl) {
          return await responderConRespaldo('KunfuPay no devolvió enlace de pago.');
        }

        return res.json({ ok: true, checkoutUrl, provider: 'kunfupay', fallback: false });
      } catch (kfErr) {
        console.warn('[SERYX KUNFUPAY FALLBACK]', kfErr.message);
        return await responderConRespaldo('KunfuPay tardó demasiado en responder.');
      }
    } catch (err) {
      console.error('[SERYX KUNFUPAY CREATE]', err);
      res.status(500).json({ ok: false, error: 'Error iniciando pasarela' });
    }
  });

  // 15. KUNFUPAY WEBHOOK (FAIL-CLOSED: RECHAZA SI FALTA FIRMA)
  app.post('/api/pay/kunfupay/webhook', async (req, res) => {
    try {
      const secret = process.env.KUNFUPAY_WEBHOOK_SECRET;
      const incomingSecret = req.headers['x-webhook-secret'] || req.headers['x-kunfupay-signature'];

      if (!secret || !incomingSecret || !safeEqual(String(incomingSecret), secret)) {
        return res.status(401).json({ ok: false, error: 'Firma de webhook inválida' });
      }

      const body = req.body || {};
      const status = String(body.status || body.data?.status || '').toLowerCase();
      const aprobado = ['paid', 'approved', 'completed', 'succeeded', 'finished'].includes(status);

      if (!aprobado) return res.json({ ok: true, ignored: true });

      const meta = body.metadata || body.data?.metadata || {};
      const rawPlan = String(meta.plan || 'CONSULTORIA_450');
      const plan = Object.prototype.hasOwnProperty.call(PRECIOS_OFICIALES, rawPlan) ? rawPlan : 'CONSULTORIA_450';
      const email = String(meta.email || body.customer_email || '').slice(0, 150);
      const leadId = String(meta.leadId || '').slice(0, 40);

      const clientId = await generarSiguienteClientId();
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
        await LeadOutreach.updateOne(
          { leadId },
          {
            $set: {
              status: 'CONVERTED',
              progress: 100,
              lastStep: 'PAID',
              lastProgressAt: new Date(),
              followUp72hDone: true,
              followUp7dDone: true,
              followUpStage: '7D_DONE'
            }
          }
        );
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
      console.error('[SERYX KUNFUPAY WEBHOOK]', err);
      res.status(500).json({ ok: false, error: 'Error procesando webhook' });
    }
  });

  // 16. ESCÁNER REAL DETALLADO (SIN PUPPETEER / BAJO CONSUMO DE RAM)
  function esIpPrivada(ip) {
    let addr = String(ip || '').toLowerCase();
    if (addr.startsWith('::ffff:')) addr = addr.slice(7);
    if (addr === '::1' || addr === '::') return true;
    if (addr.includes(':') && net.isIPv6(addr)) {
      return /^f[cd]|^fe[89ab]/i.test(addr);
    }
    const parts = addr.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return false;
    const [a, b] = parts;
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    );
  }

  async function validarUrlPublicaAsync(rawUrl) {
    try {
      const clean = String(rawUrl || '').trim();
      if (!clean) return { ok: false, code: 'INVALID' };
      const parsed = new URL(/^https?:\/\//i.test(clean) ? clean : `https://${clean}`);
      if (!['http:', 'https:'].includes(parsed.protocol)) return { ok: false, code: 'INVALID' };

      const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
      if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
        return { ok: false, code: 'PRIVATE' };
      }

      if (net.isIP(host)) {
        return esIpPrivada(host) ? { ok: false, code: 'PRIVATE' } : { ok: true, url: parsed.toString() };
      }

      let records = [];
      try {
        records = await dns.lookup(host, { all: true });
      } catch {
        return { ok: false, code: 'DNS_FAIL', url: parsed.toString() };
      }
      if (!records.length) return { ok: false, code: 'DNS_FAIL', url: parsed.toString() };
      if (records.some((r) => esIpPrivada(r.address))) return { ok: false, code: 'PRIVATE' };

      return { ok: true, url: parsed.toString() };
    } catch {
      return { ok: false, code: 'INVALID' };
    }
  }

  async function fetchConRedirectsSeguros(initialUrl, maxHops = 4, totalBudgetMs = 7000) {
    const deadline = Date.now() + totalBudgetMs;
    let currentUrl = initialUrl;

    for (let hop = 0; hop <= maxHops; hop++) {
      const remaining = Math.max(500, deadline - Date.now());
      const response = await fetch(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(remaining),
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; SERYX-Diagnostic/1.0)',
          'Accept': 'text/html,application/xhtml+xml'
        }
      });

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        await response.body?.cancel?.().catch(() => {});
        if (!location || hop === maxHops) {
          const err = new Error('Demasiadas redirecciones');
          err.code = 'TOO_MANY_REDIRECTS';
          throw err;
        }
        const nextCandidate = new URL(location, currentUrl).toString();
        const checkNext = await validarUrlPublicaAsync(nextCandidate);
        if (!checkNext.ok) {
          const err = new Error('Redirección bloqueada por seguridad o DNS');
          err.code = checkNext.code === 'DNS_FAIL' ? 'DNS_FAIL' : 'BLOCKED_REDIRECT';
          throw err;
        }
        currentUrl = checkNext.url;
        continue;
      }

      return { response, finalUrl: currentUrl };
    }
  }

  async function leerHtmlLimitado(response, maxBytes = 1_500_000) {
    const contentLen = Number(response.headers.get('content-length') || 0);
    if (contentLen > maxBytes) {
      await response.body?.cancel?.().catch(() => {});
      const err = new Error('Documento HTML demasiado pesado (>1.5 MB)');
      err.code = 'HTML_TOO_LARGE';
      throw err;
    }
    if (!response.body?.getReader) {
      const text = await response.text();
      const bytes = Buffer.byteLength(text, 'utf8');
      return { html: text.slice(0, maxBytes), bytes, truncated: bytes > maxBytes };
    }

    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    let truncated = false;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        const allowed = value.byteLength - (total - maxBytes);
        if (allowed > 0) chunks.push(value.subarray(0, allowed));
        truncated = true;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
    }

    const merged = new Uint8Array(Math.min(total, maxBytes));
    let offset = 0;
    for (const c of chunks) {
      merged.set(c, offset);
      offset += c.byteLength;
    }
    return {
      html: new TextDecoder('utf-8', { fatal: false }).decode(merged),
      bytes: total,
      truncated
    };
  }

  function nombreCortoRecurso(src, baseUrl) {
    try {
      const u = new URL(src, baseUrl);
      const file = u.pathname.split('/').filter(Boolean).pop() || u.hostname;
      return `${u.hostname}/${file}`.slice(0, 65);
    } catch {
      return String(src || '').slice(0, 65);
    }
  }

  app.post('/api/audit/scan', async (req, res) => {
    const check = await validarUrlPublicaAsync(req.body?.url);
    if (!check.ok && check.code !== 'DNS_FAIL') {
      return res.status(400).json({ ok: false, error: 'URL inválida o no permitida.' });
    }

    if (check.code === 'DNS_FAIL') {
      return res.json({
        ok: true,
        scannedUrl: check.url || String(req.body?.url || '').trim(),
        blockedByFirewall: true,
        metrics: {
          brokenButtons: 0,
          formFields: 0,
          mobileIssues: 0,
          ttfbMs: 0,
          totalLoadMs: 0,
          leakRate: 0.24,
          progressPct: 10,
          exitPct: 24
        },
        details: {
          brokenButtonsList: [],
          formIssuesList: [],
          mobileIssuesList: [],
          slowResourcesList: [{
            label: 'Dominio no resuelto (DNS)',
            reason: 'Verifica que el enlace esté bien escrito y activo.'
          }]
        },
        findings: ['No se pudo resolver el dominio (DNS). Verifica que la URL exista y esté publicada.']
      });
    }

    const targetUrl = check.url;
    const start = Date.now();

    try {
      const { response, finalUrl } = await fetchConRedirectsSeguros(targetUrl, 4, 7000);
      const ttfbMs = Date.now() - start;

      if (!response.ok) {
        await response.body?.cancel?.().catch(() => {});
        const msg = `El servidor respondió HTTP ${response.status} (firewall o bloqueo anti-bot activo).`;
        return res.json({
          ok: true,
          scannedUrl: finalUrl,
          blockedByFirewall: true,
          metrics: {
            brokenButtons: 0,
            formFields: 0,
            mobileIssues: 0,
            ttfbMs,
            totalLoadMs: ttfbMs,
            leakRate: 0.24,
            progressPct: 15,
            exitPct: 24
          },
          details: {
            brokenButtonsList: [],
            formIssuesList: [],
            mobileIssuesList: [],
            slowResourcesList: [{
              label: `Acceso bloqueado (HTTP ${response.status})`,
              reason: 'No permitió leer botones ni formularios desde fuera; requiere auditoría de 24h.',
              durationMs: ttfbMs
            }]
          },
          findings: [msg]
        });
      }

      const contentType = String(response.headers.get('content-type') || '').toLowerCase();
      if (contentType && !contentType.includes('text/html') && !contentType.includes('application/xhtml+xml')) {
        await response.body?.cancel?.().catch(() => {});
        return res.json({
          ok: true,
          scannedUrl: finalUrl,
          blockedByFirewall: true,
          metrics: {
            brokenButtons: 0,
            formFields: 0,
            mobileIssues: 0,
            ttfbMs,
            totalLoadMs: ttfbMs,
            leakRate: 0.18,
            progressPct: 15,
            exitPct: 18
          },
          details: {
            brokenButtonsList: [],
            formIssuesList: [],
            mobileIssuesList: [],
            slowResourcesList: [{
              label: `Recurso no HTML (${contentType.split(';')[0]})`,
              reason: 'La URL no apunta a una página web HTML analizable.',
              durationMs: ttfbMs
            }]
          },
          findings: ['La URL devolvió un archivo no HTML (PDF, imagen, JSON, etc.).']
        });
      }

      const { html, bytes, truncated } = await leerHtmlLimitado(response, 1_500_000);
      const totalLoadMs = Date.now() - start;
      const htmlKb = Math.round(bytes / 1024);
      const $ = cheerio.load(html);

      // 1) Botones y enlaces (siempre acompañados de aviso de verificación manual en JS)
      const brokenButtonsList = [];
      let brokenButtons = 0;

      $('a').each((_, el) => {
        const href = ($(el).attr('href') || '').trim();
        const isDead = !href || href === '#' || href.toLowerCase().startsWith('javascript:');
        if (!isDead) return;
        brokenButtons++;
        if (brokenButtonsList.length < 20) {
          const rawTxt = ($(el).text() || $(el).attr('aria-label') || $(el).attr('title') || '').replace(/\s+/g, ' ').trim();
          const label = rawTxt ? `Enlace "${rawTxt.slice(0, 48)}"` : 'Enlace sin texto visible';
          brokenButtonsList.push({
            label,
            href: href || '(sin href)',
            reason: !href
              ? 'No tiene atributo href (no redirige a ningún lado).'
              : href === '#'
                ? 'Apunta a "#" sin destino real.'
                : 'Usa javascript: sin URL de respaldo.'
          });
        }
      });

      $('button').each((_, el) => {
        const type = ($(el).attr('type') || '').toLowerCase();
        const onclick = $(el).attr('onclick');
        const insideForm = $(el).closest('form').length > 0;
        const isDisabled = $(el).is('[disabled]');
        const sinAccion = !insideForm && !onclick && type !== 'button' && type !== 'submit' && type !== 'reset';
        if (!sinAccion && !isDisabled) return;
        brokenButtons++;
        if (brokenButtonsList.length < 20) {
          const rawTxt = ($(el).text() || $(el).attr('aria-label') || $(el).attr('title') || '').replace(/\s+/g, ' ').trim();
          const label = rawTxt ? `Botón "${rawTxt.slice(0, 48)}"` : 'Botón sin texto visible';
          brokenButtonsList.push({
            label,
            reason: isDisabled
              ? 'Botón deshabilitado en el HTML inicial.'
              : 'Fuera de formulario y sin tipo o acción explícita en el HTML.'
          });
        }
      });

      // 2) Formularios (sin crash por selector CSS en id)
      const formIssuesList = [];
      let maxFormFields = 0;

      $('form').each((idx, form) => {
        const $form = $(form);
        const fields = $form.find('input:not([type="hidden"]), select, textarea');
        const count = fields.length;
        if (count > maxFormFields) maxFormFields = count;

        const formNameRaw = (
          $form.attr('aria-label') ||
          $form.attr('name') ||
          $form.attr('id') ||
          $form.find('h1, h2, h3, legend').first().text() ||
          ''
        ).replace(/\s+/g, ' ').trim();
        const formLabel = formNameRaw ? `Formulario "${formNameRaw.slice(0, 42)}"` : `Formulario #${idx + 1}`;
        const action = ($form.attr('action') || '').trim();

        if (count >= 5) {
          formIssuesList.push({
            label: `${formLabel} (${count} campos)`,
            reason: 'Demasiados campos para móvil; eleva la tasa de abandono antes de enviar.'
          });
        }
        if (!action || action === '#') {
          formIssuesList.push({
            label: `${formLabel} (sin action)`,
            reason: 'Sin ruta de envío HTML definida; si un script falla, el lead se pierde sin aviso.'
          });
        }

        const labelFors = new Set();
        $form.find('label[for]').each((__, lbl) => {
          const f = $(lbl).attr('for');
          if (f) labelFors.add(f);
        });

        let sinEtiqueta = 0;
        fields.each((__, inp) => {
          const $inp = $(inp);
          const id = $inp.attr('id');
          const hasLabel = (id && labelFors.has(id)) ||
            Boolean($inp.attr('aria-label') || $inp.attr('placeholder') || $inp.closest('label').length);
          if (!hasLabel) sinEtiqueta++;
        });
        if (sinEtiqueta > 0) {
          formIssuesList.push({
            label: `${formLabel} (${sinEtiqueta} campo(s) sin etiqueta)`,
            reason: 'Campos sin label/placeholder claro dificultan completar en móvil.'
          });
        }
      });

      const standaloneInputs = $('form').length === 0
        ? $('input:not([type="hidden"]), select, textarea').length
        : 0;
      const formFields = Math.max(maxFormFields, standaloneInputs);

      if ($('form').length === 0 && standaloneInputs > 0) {
        formIssuesList.push({
          label: `${standaloneInputs} campo(s) fuera de <form>`,
          reason: 'Inputs sueltos sin formulario padre; mayor riesgo de fallos al pulsar Enviar.'
        });
      } else if ($('form').length === 0 && standaloneInputs === 0) {
        formIssuesList.push({
          label: 'Sin formulario en HTML inicial',
          reason: 'Posible carga tardía por JavaScript o falta de captura directa en primera vista.'
        });
      }

      // 3) Alertas exclusivas de Web Móvil (separadas de rendimiento)
      const mobileIssuesList = [];
      const viewportEl = $('meta[name="viewport"]');
      const vpContent = String(viewportEl.attr('content') || '');

      if (!viewportEl.length) {
        mobileIssuesList.push({
          label: 'Falta etiqueta <meta name="viewport">',
          reason: 'La página puede verse alejada o cortada en pantallas de teléfono.'
        });
      } else {
        if (!/width\s*=\s*device-width/i.test(vpContent)) {
          mobileIssuesList.push({
            label: 'Viewport sin width=device-width',
            reason: `El meta viewport actual ("${vpContent.slice(0, 60)}") no adapta el ancho al dispositivo.`
          });
        }
        if (/user-scalable\s*=\s*(?:no|0)/i.test(vpContent) || /maximum-scale\s*=\s*1(?:\.0)?(?:\s|,|$)/i.test(vpContent)) {
          mobileIssuesList.push({
            label: 'Zoom bloqueado en móvil',
            reason: 'Impide ampliar texto pequeño o campos con los dedos en teléfonos.'
          });
        }
      }

      const fixedWidthHits = [];
      $('[style]').not('svg, script, style, meta, link').each((_, el) => {
        if (fixedWidthHits.length >= 4) return;
        const style = String($(el).attr('style') || '');
        if (/max-width\s*:\s*100%/i.test(style)) return;
        const match = style.match(/(?:^|;)\s*(?:min-)?width\s*:\s*(\d{3,5})\s*px/i);
        if (!match) return;
        const px = Number(match[1]);
        if (px >= 420) {
          const tag = el.tagName?.toLowerCase() || 'elemento';
          const cls = String($(el).attr('class') || '').trim().split(/\s+/)[0] || '';
          fixedWidthHits.push(`<${tag}${cls ? '.' + cls.slice(0, 24) : ''}> (${px}px)`);
        }
      });
      if (fixedWidthHits.length) {
        mobileIssuesList.push({
          label: `Ancho fijo en estilo inline: ${fixedWidthHits.join(', ')}`,
          reason: 'Puede provocar scroll horizontal o contenido cortado en pantallas menores a 420px.'
        });
      }

      const wideTagHits = [];
      $('table[width], iframe[width], img[width]').each((_, el) => {
        if (wideTagHits.length >= 4) return;
        const wAttr = String($(el).attr('width') || '').trim();
        if (!/^\d+(?:px)?$/i.test(wAttr)) return;
        const px = parseInt(wAttr, 10);
        const style = String($(el).attr('style') || '');
        if (px >= 420 && !/max-width\s*:\s*100%/i.test(style)) {
          wideTagHits.push(`<${el.tagName.toLowerCase()} width="${px}">`);
        }
      });
      if (wideTagHits.length) {
        mobileIssuesList.push({
          label: `Elementos con ancho HTML ≥420px: ${wideTagHits.join(', ')}`,
          reason: 'Si el CSS externo no aplica max-width: 100%, se desbordan en móvil.'
        });
      }

      const mobileIssues = mobileIssuesList.length;

      // 4) Rendimiento y carga
      const slowResourcesList = [];

      if (truncated) {
        slowResourcesList.push({
          label: 'HTML muy pesado (>1.5 MB analizado)',
          reason: 'Supera el umbral de análisis rápido; ralentiza carga e hidratación en móvil.'
        });
      }
      if (ttfbMs > 1500) {
        slowResourcesList.push({
          label: 'Respuesta inicial lenta (TTFB)',
          reason: 'Supera el umbral recomendado de 1.5s antes de empezar a pintar la web.',
          durationMs: ttfbMs
        });
      }
      if (totalLoadMs > 2500 && totalLoadMs - ttfbMs > 600) {
        slowResourcesList.push({
          label: `Descarga HTML lenta (${htmlKb} KB)`,
          reason: 'El documento principal tarda en bajar en conexiones móviles.',
          durationMs: totalLoadMs
        });
      }

      const blockingHeadScripts = $('head script[src]:not([defer]):not([async])');
      if (blockingHeadScripts.length > 0) {
        blockingHeadScripts.slice(0, 5).each((_, el) => {
          const src = $(el).attr('src') || '';
          slowResourcesList.push({
            label: `Script bloqueante: ${nombreCortoRecurso(src, finalUrl)}`,
            reason: 'Cargado en <head> sin defer/async; detiene el renderizado inicial.'
          });
        });
      }

      const heavyScripts = $('script[src]').length;
      if (heavyScripts > 12) {
        slowResourcesList.push({
          label: `${heavyScripts} scripts externos`,
          reason: 'Muchos archivos JS en paralelo ralentizan clics y carga móvil.'
        });
      }

      const hasRealIssues =
        brokenButtons > 0 ||
        formIssuesList.length > 0 ||
        mobileIssues > 0 ||
        slowResourcesList.length > 0;

      const slowLoad = ttfbMs > 1500 || blockingHeadScripts.length > 0 || heavyScripts > 12 || truncated;

      const rawScore =
        0.16 +
        Math.min(brokenButtons, 6) * 0.025 +
        (formFields >= 5 ? (formFields - 4) * 0.02 : 0.03) +
        mobileIssues * 0.035 +
        (ttfbMs > 1800 ? 0.04 : 0);

      const leakRate = hasRealIssues
        ? Number(Math.min(0.48, Math.max(0.18, rawScore)).toFixed(2))
        : 0.08;
      const exitPct = Math.round(leakRate * 100);

      let progressPct = 92;
      if (hasRealIssues) {
        if (slowLoad && brokenButtons === 0 && formIssuesList.length === 0 && mobileIssues === 0) progressPct = 28;
        else if (brokenButtons > 0 && formIssuesList.length === 0) progressPct = 55;
        else if (formIssuesList.length > 0) progressPct = slowLoad ? 58 : 74;
        else progressPct = 65;
      }

      const findings = [];
      if (brokenButtons > 0) {
        findings.push(`${brokenButtons} botón(es) o enlace(s) sin destino o con fallo cortando el recorrido.`);
      }
      if (formFields >= 5) {
        findings.push(`Formulario con ${formFields} campos detectados (alta tasa de abandono en móvil).`);
      } else if (formFields === 0) {
        findings.push('Sin formulario de captura directo en el HTML inicial (posible carga tardía o fuga).');
      }
      mobileIssuesList.forEach((mItem) => findings.push(`[Móvil] ${mItem.label}.`));
      if (ttfbMs > 1500) findings.push(`Respuesta inicial lenta del servidor (${(ttfbMs / 1000).toFixed(1)}s).`);
      if (blockingHeadScripts.length > 0) {
        findings.push(`${blockingHeadScripts.length} script(s) bloqueantes en <head> retrasan el renderizado.`);
      }
      if (heavyScripts > 12) findings.push(`${heavyScripts} scripts externos cargando en paralelo.`);
      if (!findings.length) {
        findings.push('Estructura base operativa, pero sin rastreo de abandono >70% ni alertas en vivo.');
      }

      return res.json({
        ok: true,
        scannedUrl: finalUrl,
        blockedByFirewall: false,
        metrics: {
          brokenButtons,
          formFields,
          mobileIssues,
          ttfbMs,
          totalLoadMs,
          htmlKb,
          heavyScripts,
          blockingScripts: blockingHeadScripts.length,
          leakRate,
          progressPct,
          exitPct
        },
        details: {
          brokenButtonsList,
          formIssuesList,
          mobileIssuesList,
          slowResourcesList
        },
        findings
      });
    } catch (err) {
      const elapsedMs = Date.now() - start;
      const isTimeout = err?.name === 'TimeoutError' || err?.name === 'AbortError';
      const label = err?.code === 'HTML_TOO_LARGE'
        ? 'HTML demasiado pesado (>1.5 MB)'
        : err?.code === 'TOO_MANY_REDIRECTS'
          ? 'Bucle de redirecciones'
          : err?.code === 'BLOCKED_REDIRECT'
            ? 'Redirección bloqueada por seguridad'
            : err?.code === 'DNS_FAIL'
              ? 'Dominio no resuelto tras redirección'
              : isTimeout
                ? `Tiempo de espera agotado (${(elapsedMs / 1000).toFixed(1)}s)`
                : 'Error de red o bloqueo anti-bot';

      return res.json({
        ok: true,
        scannedUrl: targetUrl,
        blockedByFirewall: true,
        metrics: {
          brokenButtons: 0,
          formFields: 0,
          mobileIssues: 0,
          ttfbMs: elapsedMs,
          totalLoadMs: elapsedMs,
          leakRate: 0.28,
          progressPct: 12,
          exitPct: 28
        },
        details: {
          brokenButtonsList: [],
          formIssuesList: [],
          mobileIssuesList: [],
          slowResourcesList: [{
            label,
            reason: isTimeout
              ? 'Posible protección anti-bot o latencia muy alta en la carga inicial.'
              : 'No se pudo completar la lectura HTML externa; requiere auditoría de 24h.',
            durationMs: elapsedMs
          }]
        },
        findings: [
          `${label}.`,
          'Requiere auditoría de 24h con script instalado para medir botones, formularios y móvil reales.'
        ]
      });
    }
  });
};
