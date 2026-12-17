const mongoose = require('mongoose');

const LeadOutreachSchema = new mongoose.Schema({
  leadId: { type: String, required: true, unique: true }, // ADM-... | SUP-...
  owner: { type: String, enum: ['ADMIN', 'SUPERVISOR'], required: true },
  name: { type: String, default: '' },
  company: { type: String, default: '' },
  email: { type: String, default: '' },
  linkedin: { type: String, default: '' },
  instagram: { type: String, default: '' },
  website: { type: String, default: '' },

  // Clasificación de auditoría (Admin: solo gmail | Supervisor: instagram o instagram_linkedin)
  niche: { type: String, default: '' },
  country: { type: String, default: '' },
  city: { type: String, default: '' },
  outreachChannel: {
    type: String,
    enum: ['gmail', 'instagram', 'instagram_linkedin', ''],
    default: ''
  },

  // Datos técnicos guardados desde calculadora / scan
  auditSummary: { type: String, default: '' },
  auditDetails: { type: mongoose.Schema.Types.Mixed, default: null },
  progressPct: { type: Number, default: null }, // Punto de fallo estimado en la web del prospecto
  exitPct: { type: Number, default: null },
  monthlyLoss: { type: Number, default: 0 },

  // Generados por el CRON al liberar el lote (8:00 AM)
  leadUrl: { type: String, default: '' },
  coldMessage: { type: String, default: '' },
  coldMessageIg: { type: String, default: '' },
  coldMessageLinkedin: { type: String, default: '' },

  // Estado "Enviado" persistido en MongoDB (reemplaza depender solo de localStorage)
  sentByStaff: { type: Boolean, default: false },
  auditSentAt: { type: Date, default: null },
  sentChannel: {
    type: String,
    enum: ['gmail', 'instagram', 'instagram_linkedin', 'linkedin', ''],
    default: ''
  },

  type: { type: String, enum: ['PRODUCTO', 'CONSULTORIA'], default: 'CONSULTORIA' },
  status: {
    type: String,
    enum: [
      'PENDING',
      'EMAIL_SENT',
      'POSITIVE',
      'LINK_SENT',
      'CONVERTED',
      'DISCARDED',
      'AUDIT_PENDING',
      'AUDIT_QUEUED',
      'AUDIT_READY'
    ],
    default: 'PENDING'
  },

  // Progreso real del prospecto dentro del embudo SERYX (lo reporta la web automáticamente)
  progress: { type: Number, default: 0 }, // 0..100
  lastStep: { type: String, default: '' },
  lastProgressAt: { type: Date, default: null },

  loomViewed: { type: Boolean, default: false },
  viewsCount: { type: Number, default: 0 },
  lastViewedAt: { type: Date, default: null },
  emailSentAt: { type: Date, default: null },
  linkSentAt: { type: Date, default: null },
  queuedAt: { type: Date, default: null },
  releasedAt: { type: Date, default: null },

  // Seguimiento automático (+70% -> 72h | >80% -> Día 7) persistido por CRON y Staff
  followUpStage: {
    type: String,
    enum: ['NONE', 'TRACKING_70', 'TRACKING_80', '72H_DUE', '7D_DUE', '72H_DONE', '7D_DONE'],
    default: 'NONE'
  },
  followUp72hNotified: { type: Boolean, default: false },
  followUp72hDueAt: { type: Date, default: null },
  followUp72hDone: { type: Boolean, default: false },
  followUp72hDoneAt: { type: Date, default: null },
  followUp7dNotified: { type: Boolean, default: false },
  followUp7dDueAt: { type: Date, default: null },
  followUp7dDone: { type: Boolean, default: false },
  followUp7dDoneAt: { type: Date, default: null }
}, { timestamps: true });

LeadOutreachSchema.index({ owner: 1, status: 1 });
LeadOutreachSchema.index({ owner: 1, progress: -1 });
LeadOutreachSchema.index({ status: 1, followUpStage: 1 });

module.exports = mongoose.model('LeadOutreach', LeadOutreachSchema);
