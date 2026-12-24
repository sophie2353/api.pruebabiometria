const cron = require('node-cron');
const LeadOutreach = require('../models/LeadOutreach');
const Tenant = require('../models/Tenant');
const CronConfig = require('../models/CronConfig');
const { enviarLoteDiario40 } = require('./mailer');

const ACTIVE_FOLLOWUP_STATUSES = ['LINK_SENT', 'AUDIT_READY', 'POSITIVE'];
const MESES = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
const DIAS = ['dom', 'lun', 'mar', 'mié', 'jue', 'vie', 'sáb'];

// ---------- Utilidades de fecha en hora Venezuela (UTC-4, sin DST) ----------
function getVetDateParts(date = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Caracas',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short'
  });
  const parts = Object.fromEntries(fmt.formatToParts(date).map((p) => [p.type, p.value]));
  const year = Number(parts.year);
  const month = Number(parts.month);
  const day = Number(parts.day);
  const weekdayMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  const dow = weekdayMap[parts.weekday] ?? 0;
  const dateKey = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  return { year, month, day, dow, dateKey };
}

function sumarDiasVet(dateKey, dias = 1) {
  const base = new Date(`${dateKey}T12:00:00-04:00`);
  return getVetDateParts(new Date(base.getTime() + dias * 86400000)).dateKey;
}

function formatearFechaVet(parts) {
  if (!parts) return '';
  return `${DIAS[parts.dow]} ${parts.day} ${MESES[parts.month - 1]} ${parts.year}`;
}

function evaluarDiaCron(parts, holidayMode = true) {
  const { month, day, dow } = parts;

  if (dow === 0 || dow === 6) {
    return { allowed: false, reason: 'WEEKEND', label: 'Fin de semana (Lun–Vie)' };
  }

  if (holidayMode) {
    // Opción Diciembre 1: del 23 al 27 pausa -> se envía del 28 al 30
    if (month === 12 && day >= 23 && day <= 27) {
      return {
        allowed: false,
        reason: 'DEC_BREAK_1',
        label: 'Pausa navideña (23–27 dic • envía 28–30 dic)'
      };
    }

    // Opción Diciembre 2: del 31 dic al 3 ene pausa -> regresa el 4 ene (Lun–Vie)
    if ((month === 12 && day === 31) || (month === 1 && day >= 1 && day <= 3)) {
      return {
        allowed: false,
        reason: 'NEW_YEAR_BREAK',
        label: 'Pausa fin de año (31 dic–3 ene • regresa 4 ene)'
      };
    }
  }

  return { allowed: true, reason: 'ACTIVE_DAY', label: 'Día hábil activo' };
}

function calcularSiguienteDiaActivo(startDateKey, holidayMode = true) {
  let cursor = startDateKey;
  for (let i = 0; i < 30; i++) {
    const parts = getVetDateParts(new Date(`${cursor}T12:00:00-04:00`));
    if (evaluarDiaCron(parts, holidayMode).allowed) return parts;
    cursor = sumarDiasVet(cursor, 1);
  }
  return getVetDateParts(new Date(`${cursor}T12:00:00-04:00`));
}

// ---------- Utilidades de dominio y URL ----------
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

function resolverFrontendUrl() {
  const rawFront = (process.env.FRONTEND_URL || '').trim().replace(/\/+$/, '');
  const rawBase = (process.env.BASE_URL || '').trim().replace(/\/+$/, '');

  if (rawFront && (!rawBase || rawFront !== rawBase)) return rawFront;

  console.warn(
    !rawFront
      ? '[CRON] Falta FRONTEND_URL en Render. Configúrala con tu dominio de frontend para no usar BASE_URL en los links.'
      : '[CRON] FRONTEND_URL coincide con BASE_URL; revisa tu variable FRONTEND_URL en Render.'
  );
  return rawFront || rawBase;
}

// ---------- Configuración persistida en MongoDB ----------
async function getOrCreateCronConfig() {
  let cfg = await CronConfig.findOne({ key: 'GLOBAL' });
  if (!cfg) {
    cfg = await CronConfig.create({ key: 'GLOBAL', holidayMode: true });
  }
  return cfg;
}

async function obtenerEstadoCron() {
  const cfg = await getOrCreateCronConfig();
  const today = getVetDateParts();
  const todayEval = evaluarDiaCron(today, cfg.holidayMode);
  const tomorrowKey = sumarDiasVet(today.dateKey, 1);

  const [queuedAdmin, queuedSupervisor, unworkedSupervisor] = await Promise.all([
    LeadOutreach.countDocuments({ owner: 'ADMIN', status: 'AUDIT_QUEUED' }),
    LeadOutreach.countDocuments({ owner: 'SUPERVISOR', status: 'AUDIT_QUEUED' }),
    LeadOutreach.countDocuments({
      owner: 'SUPERVISOR',
      status: 'AUDIT_READY',
      sentByStaff: { $ne: true }
    })
  ]);

  let nextActiveRun = null;
  if (!cfg.supervisorPaused) {
    const nextParts = calcularSiguienteDiaActivo(tomorrowKey, cfg.holidayMode);
    nextActiveRun = { dateKey: nextParts.dateKey, label: formatearFechaVet(nextParts) };
  } else if (cfg.supervisorResumeFrom) {
    const baseKey = cfg.supervisorResumeFrom > tomorrowKey ? cfg.supervisorResumeFrom : tomorrowKey;
    const nextParts = calcularSiguienteDiaActivo(baseKey, cfg.holidayMode);
    nextActiveRun = { dateKey: nextParts.dateKey, label: formatearFechaVet(nextParts) };
  }

  return {
    ok: true,
    holidayMode: Boolean(cfg.holidayMode),
    todayKey: today.dateKey,
    todayLabel: formatearFechaVet(today),
    todayEval,
    supervisorPaused: Boolean(cfg.supervisorPaused),
    supervisorPauseReason: cfg.supervisorPauseReason || '',
    supervisorResumeFrom: cfg.supervisorResumeFrom || null,
    supervisorResumeLabel: cfg.supervisorResumeFrom
      ? formatearFechaVet(getVetDateParts(new Date(`${cfg.supervisorResumeFrom}T12:00:00-04:00`)))
      : '',
    nextActiveRun,
    queuedAdmin,
    queuedSupervisor,
    unworkedSupervisor,
    lastSupervisorReleaseAt: cfg.lastSupervisorReleaseAt,
    lastRunAt: cfg.lastRunAt,
    lastRunNote: cfg.lastRunNote || ''
  };
}

async function configurarCron({ action, holidayMode }) {
  const cfg = await getOrCreateCronConfig();
  const today = getVetDateParts();
  const tomorrowKey = sumarDiasVet(today.dateKey, 1);

  if (typeof holidayMode === 'boolean') {
    cfg.holidayMode = holidayMode;
    // Recalcula la reactivación programada según la nueva Opción Diciembre
    if (cfg.supervisorPaused && cfg.supervisorResumeFrom) {
      const base = cfg.supervisorPauseReason === 'SCHEDULED_RESUME'
        ? tomorrowKey
        : (cfg.supervisorResumeFrom > tomorrowKey ? cfg.supervisorResumeFrom : tomorrowKey);
      cfg.supervisorResumeFrom = calcularSiguienteDiaActivo(base, cfg.holidayMode).dateKey;
    }
  }

  if (action === 'resume_tomorrow') {
    const nextRun = calcularSiguienteDiaActivo(tomorrowKey, cfg.holidayMode);
    cfg.supervisorPaused = true;
    cfg.supervisorPauseReason = 'SCHEDULED_RESUME';
    cfg.supervisorResumeFrom = nextRun.dateKey;
    cfg.supervisorPausedAt = cfg.supervisorPausedAt || new Date();
  } else if (action === 'pause_now') {
    cfg.supervisorPaused = true;
    cfg.supervisorPauseReason = 'MANUAL';
    cfg.supervisorResumeFrom = null;
    cfg.supervisorPausedAt = new Date();
  }

  await cfg.save();
  return obtenerEstadoCron();
}

// ---------- Push & Mensajes ----------
async function enviarPushARol(webpush, role, title, body, url = '/admin.html') {
  const tenant = await Tenant.findOne({ clientId: role });
  if (!tenant || !tenant.pushSubscriptions.length) return false;

  const payload = JSON.stringify({ title, body, url });
  for (const sub of tenant.pushSubscriptions) {
    await webpush.sendNotification(sub, payload).catch(() => {});
  }
  return true;
}

function limpiarNotaInterna(txt) {
  return String(txt || '')
    .replace(/\(?\s*puede ser por falta de an[aá]lisis en js\.?\s*verificar manualmente\.?\s*\)?/gi, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]+(\n|$)/g, '$1')
    .replace(/[.,;:]+$/, '')
    .trim();
}

function textoDeItem(item) {
  if (typeof item === 'string') return item.trim();
  return String(item?.label || item?.text || item?.name || item?.selector || '').trim();
}

function resumirFallo(lead) {
  const cleanSummary = limpiarNotaInterna(lead.auditSummary || '');
  if (cleanSummary) return cleanSummary;

  const parts = [];
  if (lead.auditDetails?.brokenButtons?.length) {
    parts.push(`${lead.auditDetails.brokenButtons.length} botón(es)/enlace(s) sin destino`);
  }
  if (lead.auditDetails?.formIssues?.length) {
    parts.push(`${lead.auditDetails.formIssues.length} fallo(s) en formulario`);
  }
  if (lead.auditDetails?.mobileIssues?.length) {
    const mobTxt = lead.auditDetails.mobileIssues
      .slice(0, 2)
      .map(textoDeItem)
      .filter(Boolean)
      .join(', ');
    parts.push(mobTxt ? `fallos en móvil (${mobTxt})` : `${lead.auditDetails.mobileIssues.length} alerta(s) en móvil`);
  }
  if (lead.auditDetails?.slowLoad) {
    parts.push('carga lenta en móvil');
  }

  return parts.length
    ? limpiarNotaInterna(parts.join(', '))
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

// ---------- Liberar cola apuntando directo a FRONTEND_URL ----------
async function procesarColaAuditoria({ ownerFilter = 'ALL' } = {}) {
  const FRONTEND_URL = resolverFrontendUrl();
  if (!FRONTEND_URL) {
    console.error('[CRON] Abortando liberación de cola: falta FRONTEND_URL y BASE_URL en Render.');
    return { total: 0, releasedAdmin: 0, releasedSup: 0 };
  }

  const query = { status: 'AUDIT_QUEUED' };
  if (ownerFilter === 'ADMIN' || ownerFilter === 'SUPERVISOR') {
    query.owner = ownerFilter;
  }

  const enCola = await LeadOutreach.find(query);
  let releasedAdmin = 0;
  let releasedSup = 0;

  for (const lead of enCola) {
    const leadUrl = `${FRONTEND_URL}/calculadora.html?leadId=${encodeURIComponent(lead.leadId)}&type=CONSULTORIA`;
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

    // Limpia cualquier AUDIT_PENDING huérfano de la misma web para que no reaparezca en la tabla
    const rxHost = regexHostExacto(normalizarHost(lead.website));
    if (rxHost) {
      await LeadOutreach.deleteMany({
        owner: lead.owner,
        status: 'AUDIT_PENDING',
        leadId: { $ne: lead.leadId },
        website: rxHost
      });
    }

    if (isAdmin) releasedAdmin++;
    else releasedSup++;
  }

  return { total: releasedAdmin + releasedSup, releasedAdmin, releasedSup };
}

// ---------- Validación de envíos del Supervisor ----------
async function supervisorSinEnvios(cfg) {
  if (!cfg.lastSupervisorReleaseAt) {
    return { shouldPause: false, unworkedCount: 0 };
  }

  const unworkedCount = await LeadOutreach.countDocuments({
    owner: 'SUPERVISOR',
    status: 'AUDIT_READY',
    sentByStaff: { $ne: true }
  });

  if (unworkedCount === 0) {
    return { shouldPause: false, unworkedCount: 0 };
  }

  const activityCount = await LeadOutreach.countDocuments({
    owner: 'SUPERVISOR',
    $or: [
      { sentByStaff: true, auditSentAt: { $gte: cfg.lastSupervisorReleaseAt } },
      { followUp72hDone: true, followUp72hDoneAt: { $gte: cfg.lastSupervisorReleaseAt } },
      { followUp7dDone: true, followUp7dDoneAt: { $gte: cfg.lastSupervisorReleaseAt } }
    ]
  });

  return { shouldPause: activityCount === 0, unworkedCount };
}

function iniciarCrons(webpush) {
  cron.schedule('0 8 * * 1-5', async () => {
    const now = new Date();
    const today = getVetDateParts(now);
    console.log(`⏰ [CRON 08:00 VET | ${today.dateKey}] Evaluando ciclo diario...`);

    try {
      const cfg = await getOrCreateCronConfig();

      // Evita doble ejecución el mismo día si el servicio reinicia justo a las 08:00
      if (cfg.lastRunDateKey === today.dateKey) {
        console.log(`ℹ️ [CRON] Ya se ejecutó hoy (${today.dateKey}). Omitiendo duplicado.`);
        return;
      }

      const dayEval = evaluarDiaCron(today, cfg.holidayMode);

      // 1. Verificar calendario de Diciembre / Enero (23–27 pausa | 28–30 activo | 31–3 pausa | 4 ene+)
      if (!dayEval.allowed) {
        const nextParts = calcularSiguienteDiaActivo(sumarDiasVet(today.dateKey, 1), cfg.holidayMode);
        cfg.lastRunAt = now;
        cfg.lastRunDateKey = today.dateKey;
        cfg.lastRunNote = `${dayEval.label}. Próxima corrida: ${formatearFechaVet(nextParts)}.`;
        await cfg.save();
        console.log(`🎄 [CRON] Saltado hoy (${today.dateKey}): ${cfg.lastRunNote}`);
        return;
      }

      // 2. Verificar si el Supervisor está en pausa o programó "Empezar CRON mañana"
      let runSupervisor = true;
      let notifySupPausedNow = false;
      let unworkedCount = 0;

      if (cfg.supervisorPaused) {
        if (cfg.supervisorResumeFrom && today.dateKey >= cfg.supervisorResumeFrom) {
          cfg.supervisorPaused = false;
          cfg.supervisorPauseReason = '';
          cfg.supervisorResumeFrom = null;
          cfg.supervisorPausedAt = null;
          console.log(`▶️ [CRON] Supervisor reactivado automáticamente hoy (${today.dateKey}).`);
        } else {
          runSupervisor = false;
          console.log(
            `⏸️ [CRON] Supervisor sigue en pausa` +
            (cfg.supervisorResumeFrom ? ` hasta ${cfg.supervisorResumeFrom}.` : ' (esperando "Empezar CRON mañana").')
          );
        }
      } else {
        const check = await supervisorSinEnvios(cfg);
        if (check.shouldPause) {
          runSupervisor = false;
          notifySupPausedNow = true;
          unworkedCount = check.unworkedCount;
          cfg.supervisorPaused = true;
          cfg.supervisorPauseReason = 'NO_SENT_ACTIVITY';
          cfg.supervisorResumeFrom = null;
          cfg.supervisorPausedAt = now;
          console.log(`⏸️ [CRON] Supervisor pausado automáticamente: ${unworkedCount} lead(s) sin marcar enviado.`);
        }
      }

      // 3. Liberar cola (Admin siempre; Supervisor solo si runSupervisor === true)
      const auditStats = await procesarColaAuditoria({
        ownerFilter: runSupervisor ? 'ALL' : 'ADMIN'
      });

      if (runSupervisor && auditStats.releasedSup > 0) {
        cfg.lastSupervisorReleaseAt = now;
      }

      // 4. Correo masivo antiguo (aislado)
      let enviados = 0;
      try {
        enviados = await enviarLoteDiario40();
      } catch (mailErr) {
        console.warn('⚠️ [CRON] Correo masivo omitido:', mailErr.message);
      }

      // 5. Seguimientos 72h (70–80%) y Día 7 (>80%)
      const ownersActivos = runSupervisor ? ['ADMIN', 'SUPERVISOR'] : ['ADMIN'];
      const hace72h = new Date(Date.now() - 72 * 3600 * 1000);
      const base72 = {
        owner: { $in: ownersActivos },
        status: { $in: ACTIVE_FOLLOWUP_STATUSES },
        progress: { $gte: 70, $lte: 80 },
        followUp72hDone: { $ne: true },
        followUp72hNotified: { $ne: true },
        $or: [
          { linkSentAt: { $ne: null, $lte: hace72h } },
          { linkSentAt: null, lastProgressAt: { $ne: null, $lte: hace72h } }
        ]
      };

      const hace7d = new Date(Date.now() - 7 * 24 * 3600 * 1000);
      const base7d = {
        owner: { $in: ownersActivos },
        status: { $in: ACTIVE_FOLLOWUP_STATUSES },
        progress: { $gt: 80 },
        followUp7dDone: { $ne: true },
        followUp7dNotified: { $ne: true },
        $or: [
          { linkSentAt: { $ne: null, $lte: hace7d } },
          { linkSentAt: null, lastProgressAt: { $ne: null, $lte: hace7d } }
        ]
      };

      const [seg72, seg7d] = await Promise.all([
        LeadOutreach.find(base72),
        LeadOutreach.find(base7d)
      ]);

      const seg72Admin = seg72.filter((l) => l.owner === 'ADMIN');
      const seg72Sup = seg72.filter((l) => l.owner === 'SUPERVISOR');
      const seg7dAdmin = seg7d.filter((l) => l.owner === 'ADMIN');
      const seg7dSup = seg7d.filter((l) => l.owner === 'SUPERVISOR');

      if (seg72.length) {
        await LeadOutreach.updateMany(
          { _id: { $in: seg72.map((l) => l._id) } },
          { $set: { followUp72hNotified: true, followUp72hDueAt: now, followUpStage: '72H_DUE' } }
        );
      }
      if (seg7d.length) {
        await LeadOutreach.updateMany(
          { _id: { $in: seg7d.map((l) => l._id) } },
          { $set: { followUp7dNotified: true, followUp7dDueAt: now, followUpStage: '7D_DUE' } }
        );
      }

      const [activos70Admin, activos70Sup] = await Promise.all([
        LeadOutreach.countDocuments({
          owner: 'ADMIN',
          status: { $in: ACTIVE_FOLLOWUP_STATUSES },
          progress: { $gte: 70 },
          $or: [
            { progress: { $lte: 80 }, followUp72hDone: { $ne: true } },
            { progress: { $gt: 80 }, followUp7dDone: { $ne: true } }
          ]
        }),
        LeadOutreach.countDocuments({
          owner: 'SUPERVISOR',
          status: { $in: ACTIVE_FOLLOWUP_STATUSES },
          progress: { $gte: 70 },
          $or: [
            { progress: { $lte: 80 }, followUp72hDone: { $ne: true } },
            { progress: { $gt: 80 }, followUp7dDone: { $ne: true } }
          ]
        })
      ]);

      // 6. Push Admin (siempre corre)
      const supAvisoAdmin = notifySupPausedNow
        ? ' | Supervisor en pausa por falta de envíos'
        : (!runSupervisor ? ' | Supervisor pausado' : '');

      await enviarPushARol(
        webpush, 'ADMIN',
        'Agenda Diaria SERYX (8:00 AM)',
        `Gmail listos: ${auditStats.releasedAdmin} | Auto-mail: ${enviados} | Vencen: ${seg72Admin.length} (72h) y ${seg7dAdmin.length} (Día 7) | +70%: ${activos70Admin}${supAvisoAdmin}.`,
        '/admin.html'
      );

      // 7. Push Supervisor (normal o aviso único de pausa)
      if (runSupervisor) {
        await enviarPushARol(
          webpush, 'SUPERVISOR',
          'Agenda Diaria SERYX (8:00 AM)',
          `IG/LinkedIn listos: ${auditStats.releasedSup} | Vencen hoy: ${seg72Sup.length} (72h) y ${seg7dSup.length} (Día 7) | Activos +70%: ${activos70Sup}.`,
          '/supervisor.html'
        );
      } else if (notifySupPausedNow) {
        await enviarPushARol(
          webpush, 'SUPERVISOR',
          'CRON Supervisor en pausa',
          `No se registraron envíos en ${unworkedCount} lead(s) del lote anterior. Cuando estés listo pulsa "Empezar CRON mañana".`,
          '/supervisor.html'
        );
      }

      cfg.lastRunAt = now;
      cfg.lastRunDateKey = today.dateKey;
      cfg.lastRunNote = `Admin liberados: ${auditStats.releasedAdmin} | Sup: ${runSupervisor ? auditStats.releasedSup : 'PAUSADO'}`;
      await cfg.save();

      console.log(`✅ [CRON] ${cfg.lastRunNote} | Vencidos 72h: ${seg72.length} | 7d: ${seg7d.length}`);
    } catch (err) {
      console.error('❌ Error en CRON diario:', err.message);
    }
  }, { timezone: 'America/Caracas' });

  console.log('✅ [CRON] Programado Lun–Vie 08:00 VET (con control Supervisor + Calendario Diciembre).');
}

module.exports = {
  iniciarCrons,
  enviarPushARol,
  procesarColaAuditoria,
  obtenerEstadoCron,
  configurarCron,
  evaluarDiaCron,
  calcularSiguienteDiaActivo,
  getVetDateParts,
  sumarDiasVet,
  formatearFechaVet
};
