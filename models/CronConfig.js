const mongoose = require('mongoose');

const CronConfigSchema = new mongoose.Schema({
  key: { type: String, default: 'GLOBAL', unique: true },

  // true = Calendario Diciembre (23–27 pausa -> 28–30 envía -> 31–3 ene pausa -> 4 ene Lun–Vie)
  // false = Lunes a Viernes normal
  holidayMode: { type: Boolean, default: true },

  // Pausa independiente del Supervisor (Admin sigue corriendo normal)
  supervisorPaused: { type: Boolean, default: false },
  supervisorPauseReason: { type: String, default: '' }, // 'NO_SENT_ACTIVITY' | 'MANUAL' | 'SCHEDULED_RESUME' | ''
  supervisorPausedAt: { type: Date, default: null },
  supervisorResumeFrom: { type: String, default: null }, // 'YYYY-MM-DD' en hora VET

  lastSupervisorReleaseAt: { type: Date, default: null },
  lastRunAt: { type: Date, default: null },
  lastRunDateKey: { type: String, default: '' },
  lastRunNote: { type: String, default: '' }
}, { timestamps: true });

module.exports = mongoose.model('CronConfig', CronConfigSchema);
