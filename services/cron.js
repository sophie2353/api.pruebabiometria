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

function iniciarCrons(webpush) {
  // LUNES A VIERNES A LAS 9:00 AM (Hora Venezuela -04)
  cron.schedule('0 9 * * 1-5', async () => {
    console.log('⏰ [CRON Lun-Vie] Iniciando ciclo diario...');
    try {
      // 1. Disparar 40 correos automáticos (20 + 20)
      const enviados = await enviarLoteDiario40();

      // 2. Filtrar seguimientos 72h (>= 70%)
      const hace72h = new Date(Date.now() - 72 * 3600 * 1000);
      const seg72Admin = await LeadOutreach.find({
        owner: 'ADMIN', status: 'LINK_SENT', progress: { $gte: 70 },
        linkSentAt: { $lte: hace72h }, followUp72hNotified: false
      });
      const seg72Sup = await LeadOutreach.find({
        owner: 'SUPERVISOR', status: 'LINK_SENT', progress: { $gte: 70 },
        linkSentAt: { $lte: hace72h }, followUp72hNotified: false
      });

      // 3. Filtrar seguimientos Día 7 (> 80%)
      const hace7d = new Date(Date.now() - 7 * 24 * 3600 * 1000);
      const seg7dAdmin = await LeadOutreach.find({
        owner: 'ADMIN', status: 'LINK_SENT', progress: { $gt: 80 },
        linkSentAt: { $lte: hace7d }, followUp7dNotified: false
      });
      const seg7dSup = await LeadOutreach.find({
        owner: 'SUPERVISOR', status: 'LINK_SENT', progress: { $gt: 80 },
        linkSentAt: { $lte: hace7d }, followUp7dNotified: false
      });

      // 4. Notificaciones Push a ADMIN y SUPERVISOR
      await enviarPushARol(
        webpush, 'ADMIN',
        'Agenda Diaria SERYX',
        `Correos: ${enviados} | 20 contactos IG/LI listos | Seguimientos: ${seg72Admin.length} (72h) y ${seg7dAdmin.length} (Día 7).`,
        '/admin.html'
      );

      await enviarPushARol(
        webpush, 'SUPERVISOR',
        'Agenda Diaria SERYX',
        `20 contactos IG/LI listos | Seguimientos: ${seg72Sup.length} (72h) y ${seg7dSup.length} (Día 7).`,
        '/supervisor.html'
      );

      // Marcar notificados
      const ids72 = [...seg72Admin, ...seg72Sup].map((l) => l._id);
      const ids7d = [...seg7dAdmin, ...seg7dSup].map((l) => l._id);
      if (ids72.length) await LeadOutreach.updateMany({ _id: { $in: ids72 } }, { followUp72hNotified: true });
      if (ids7d.length) await LeadOutreach.updateMany({ _id: { $in: ids7d } }, { followUp7dNotified: true });
    } catch (err) {
      console.error('❌ Error en CRON diario:', err.message);
    }
  }, { timezone: 'America/Caracas' });

  console.log('✅ [CRON] Programado de Lunes a Viernes (09:00 VET).');
}

module.exports = { iniciarCrons, enviarPushARol };
