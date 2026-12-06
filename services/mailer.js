const nodemailer = require('nodemailer');
const LeadOutreach = require('../models/LeadOutreach');

function crearTransporter(user, pass) {
  if (!user || !pass) return null;
  return nodemailer.createTransport({
    host: process.env.SMTP_HOST || 'smtp.gmail.com',
    port: Number(process.env.SMTP_PORT || 465),
    secure: true,
    auth: { user, pass }
  });
}

const mailer1 = crearTransporter(process.env.MAIL_1_USER, process.env.MAIL_1_PASS);
const mailer2 = crearTransporter(process.env.MAIL_2_USER, process.env.MAIL_2_PASS);

const esperar = (ms) => new Promise((res) => setTimeout(res, ms));

// 1. ENVÍO DIARIO AUTOMÁTICO: 20 CON BUZÓN 1 + 20 CON BUZÓN 2 (40/DÍA)
async function enviarLoteDiario40() {
  const leads = await LeadOutreach.find({ status: 'PENDING', email: { $ne: '' } })
    .sort({ createdAt: 1 })
    .limit(40);

  let enviados = 0;

  for (let i = 0; i < leads.length; i++) {
    const lead = leads[i];
    const usarBuzon1 = i < 20;
    const transporter = usarBuzon1 ? mailer1 : mailer2;
    const fromUser = usarBuzon1 ? process.env.MAIL_1_USER : process.env.MAIL_2_USER;

    if (!transporter) continue;

    try {
      await transporter.sendMail({
        from: `"SERYX" <${fromUser}>`,
        to: lead.email,
        subject: `Fuga silenciosa en ${lead.company || 'tu web'}`,
        text: `Hola ${lead.name || ''},\n\nRevisé la web de ${lead.company || 'tu agencia'} y noté un par de puntos donde suelen perderse leads por fricción en botones/formularios.\n\nGrabé un video corto de 2 minutos explicando cómo detectarlo en 24h sin llamadas. ¿Te lo paso?\n\nSaludos.`
      });

      lead.status = 'EMAIL_SENT';
      lead.emailSentAt = new Date();
      await lead.save();
      enviados++;

      // Delay aleatorio de 15 a 25 segundos para cuidar los buzones
      const pausa = 15000 + Math.floor(Math.random() * 10000);
      await esperar(pausa);
    } catch (err) {
      console.error(`❌ Error enviando a ${lead.email}:`, err.message);
    }
  }

  return enviados;
}

// 2. CUANDO RESPONDE POSITIVO -> ENVÍA AUTOMÁTICAMENTE EL LINK CON SU LEAD_ID
async function enviarLinkSeguimiento(lead, trackingUrl) {
  const transporter = mailer1 || mailer2;
  const fromUser = process.env.MAIL_1_USER || process.env.MAIL_2_USER;
  if (!transporter || !lead.email) return false;

  await transporter.sendMail({
    from: `"SERYX" <${fromUser}>`,
    to: lead.email,
    subject: `Aquí tienes el acceso para ${lead.company || 'tu web'}`,
    text: `Hola ${lead.name || ''},\n\nAquí tienes el enlace directo con la demo y el cálculo en vivo:\n${trackingUrl}\n\nCualquier duda técnica, el agente en vivo dentro de la página te responde al instante.`
  });
  return true;
}

module.exports = { enviarLoteDiario40, enviarLinkSeguimiento };
