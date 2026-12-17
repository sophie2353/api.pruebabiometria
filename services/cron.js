const cron = require('node-cron');
const LeadOutreach = require('../models/LeadOutreach');
const Tenant = require('../models/Tenant');
const { enviarLoteDiario40 } = require('./mailer');

async function enviarPushARol(webpush, role, title, body, url = '/admin.html') {
  const tenant = await Tenant.findOne({ clientId: role });
  if (!tenant || !tenant.pushSubscriptions.length) return false;

  const payload = JSON.stringify({ title, body, url });
  for (const sub of tenant.pushSubscriptions) {
    await webpush.sendNotification(sub, payload).catch(() => {});
  }
  return true;
}

function resumirFallo(lead) {
  if (lead.auditSummary) return lead.auditSummary;
  const parts = [];
  if (lead.auditDetails?.brokenButtons?.length) {
    parts.push(`${lead.auditDetails.brokenButtons.length} botón(es)/enlace(s) sin destino`);
  }
  if (lead.auditDetails?.formIssues?.length) {
    parts.push(`${lead.auditDetails.formIssues.length} fallo(s) en formulario`);
  }
  if (lead.auditDetails?.slowLoad) {
    parts.push('carga lenta en móvil');
  }
  return parts.length
    ? parts.join(', ')
    : 'fricción técnica en botones, formularios y carga móvil que corta el recorrido de compra';
}

function construirMensajesLead(lead, leadUrl) {
  const web = lead.website || lead.company || 'tu web';
  const emp = lead.company || web;
  const fallo = resumirFallo(lead);

  const impactoLinea = Number.isFinite(Number(lead.exitPct)) && Number(lead.exitPct) > 0
    ? ` (salida estimada ~${lead.exitPct}%)`
    : '';

  const coldGmail = `Hola,\n\nAl revisar ${web} hoy detectamos un problema activo en el recorrido de compra: ${fallo}${impactoLinea}.\n\nNormalmente Analytics no avisa esto a tiempo y se escapan ventas en los últimos clics. Armé un diagnóstico con el impacto mensual estimado para ${emp} y cómo frenarlo en 24h:\n\n${leadUrl}\n\nUn saludo,\nSERYX`;

  const coldIg = `Hola, estuve revisando ${web} y noté un fallo técnico que les está haciendo perder clientes antes de cerrar (${fallo}${impactoLinea}).\n\nArmé un diagnóstico con el cálculo mensual estimado de esa fuga para ${emp}: ${leadUrl}`;

  const coldLi = `Hola, revisé el embudo web de ${emp} (${web}) y detectamos un fallo técnico silencioso: ${fallo}${impactoLinea}.\n\nCuando esto pasa, una parte importante del tráfico listo para cerrar se va sin avisar. Te dejo el diagnóstico con los números estimados y cómo detectarlo en vivo en 24h: ${leadUrl}`;

  return { coldGmail, coldIg, coldLi };
}

async function procesarColaAuditoria() {
  const BASE_URL = (process.env.BASE_URL || 'https://apisimulacion-3re4.onrender.com').replace(/\/$/, '');
  const FRONTEND_URL = (process.env.FRONTEND_URL || BASE_URL).replace(/\/$/, '');

  const enCola = await LeadOutreach.find({ status: 'AUDIT_QUEUED' });
  let releasedAdmin = 0;
  let releasedSup = 0;

  for (const lead of enCola) {
    const leadUrl = `${FRONTEND_URL}/calculadora.html?leadId=${encodeURIComponent(lead.leadId)}`;
    const { coldGmail, coldIg, coldLi } = construirMensajesLead(lead, leadUrl);

    const isAdmin = lead.owner === 'ADMIN';
    const canal = isAdmin
      ? 'gmail'
      : (lead.outreachChannel === 'instagram_linkedin' ? 'instagram_linkedin' : 'instagram');

    lead.outreachChannel = canal;
    lead.leadUrl = leadUrl;
    lead.coldMessage = isAdmin ? coldGmail : coldIg;
    lead.coldMessageIg = isAdmin ? '' : coldIg;
    lead.coldMessageLinkedin = (!isAdmin && canal === 'instagram_linkedin') ? coldLi : '';
    lead.status = 'AUDIT_READY';
    lead.releasedAt = new Date();
    await lead.save();

    if (isAdmin) releasedAdmin++;
    else releasedSup++;
  }

  return { total: releasedAdmin + releasedSup, releasedAdmin, releasedSup };
}

function iniciarCrons(webpush) {
  // LUNES A VIERNES A LAS 8:00 AM (Hora Venezuela -04)
  // Si también quieres sábados y domingos, cambia '0 8 * * 1-5' por '0 8 * * *'
  cron.schedule('0 8 * * 1-5', async () => {
    console.log('⏰ [CRON Lun-Vie 08:00 VET] Iniciando ciclo diario...');
    try {
      // 1. Liberar tabla de auditoría (8am -> 8am) con link + mensajes en frío
      const auditStats = await procesarColaAuditoria();

      // 2. Disparar correos automáticos antiguos sin tumbar el resto si mailer aún no está listo
      let enviados = 0;
      try {
        enviados = await enviarLoteDiario40();
      } catch (mailErr) {
        console.warn('⚠️ [CRON] Correo masivo omitido:', mailErr.message);
      }

      // 3. Filtrar seguimientos 72h (>= 70%)
      const hace72h = new Date(Date.now() - 72 * 3600 * 1000);
      const seg72Admin = await LeadOutreach.find({
        owner: 'ADMIN', status: 'LINK_SENT', progress: { $gte: 70 },
        linkSentAt: { $lte: hace72h }, followUp72hNotified: false
      });
      const seg72Sup = await LeadOutreach.find({
        owner: 'SUPERVISOR', status: 'LINK_SENT', progress: { $gte: 70 },
        linkSentAt: { $lte: hace72h }, followUp72hNotified: false
      });

      // 4. Filtrar seguimientos Día 7 (> 80%)
      const hace7d = new Date(Date.now() - 7 * 24 * 3600 * 1000);
      const seg7dAdmin = await LeadOutreach.find({
        owner: 'ADMIN', status: 'LINK_SENT', progress: { $gt: 80 },
        linkSentAt: { $lte: hace7d }, followUp7dNotified: false
      });
      const seg7dSup = await LeadOutreach.find({
        owner: 'SUPERVISOR', status: 'LINK_SENT', progress: { $gt: 80 },
        linkSentAt: { $lte: hace7d }, followUp7dNotified: false
      });

      // 5. Notificaciones Push separadas por rol
      await enviarPushARol(
        webpush, 'ADMIN',
        'Agenda Diaria SERYX (8:00 AM)',
        `Gmail listos: ${auditStats.releasedAdmin} | Auto-mail: ${enviados} | Seguimientos: ${seg72Admin.length} (72h) y ${seg7dAdmin.length} (Día 7).`,
        '/admin.html'
      );

      await enviarPushARol(
        webpush, 'SUPERVISOR',
        'Agenda Diaria SERYX (8:00 AM)',
        `IG/LinkedIn listos: ${auditStats.releasedSup} | Seguimientos: ${seg72Sup.length} (72h) y ${seg7dSup.length} (Día 7).`,
        '/supervisor.html'
      );

      // Marcar notificados
      const ids72 = [...seg72Admin, ...seg72Sup].map((l) => l._id);
      const ids7d = [...seg7dAdmin, ...seg7dSup].map((l) => l._id);
      if (ids72.length) await LeadOutreach.updateMany({ _id: { $in: ids72 } }, { followUp72hNotified: true });
      if (ids7d.length) await LeadOutreach.updateMany({ _id: { $in: ids7d } }, { followUp7dNotified: true });

      console.log(`✅ [CRON] Liberados -> Admin: ${auditStats.releasedAdmin} | Supervisor: ${auditStats.releasedSup}`);
    } catch (err) {
      console.error('❌ Error en CRON diario:', err.message);
    }
  }, { timezone: 'America/Caracas' });

  console.log('✅ [CRON] Programado de Lunes a Viernes (08:00 VET).');
}

module.exports = { iniciarCrons, enviarPushARol, procesarColaAuditoria };
