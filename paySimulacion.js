const express = require('express');

module.exports = function createPayRouter(webpush, subscriptions) {
  const router = express.Router();

  // Memoria temporal del servidor de prueba
  const payments = [];
  let supervisorState = null;

  // 1. POST /api/pay/superviser -> Registra pago y te envía Push a ADMIN
  router.post('/superviser', async (req, res) => {
    const {
      clientId = 'SUP-#01',
      amount = '$50,000 USDC',
      wallet = 'VaultX Corporate',
      name = 'Supervisor'
    } = req.body;

    const payment = {
      clientId,
      amount,
      wallet,
      time: new Date().toLocaleTimeString()
    };

    payments.unshift(payment);
    if (payments.length > 20) payments.pop();

    supervisorState = {
      ...(supervisorState || {}),
      clientId,
      wallet,
      name,
      updatedAt: payment.time
    };

    let adminNotified = false;
    if (subscriptions.ADMIN) {
      try {
        await webpush.sendNotification(subscriptions.ADMIN, JSON.stringify({
          title: 'Pago de Supervisor',
          body: `Supervisor hizo un pago de ${amount} vía ${wallet} (${clientId})`,
          url: '/panel.html'
        }));
        adminNotified = true;
      } catch (err) {
        console.error('Error enviando Push de pago a ADMIN:', err.message);
      }
    }

    res.json({ ok: true, adminNotified, payment, supervisorState });
  });

  // 2. POST /api/pay/metrics -> Actualiza audiencia y métricas del supervisor en vivo
  router.post('/metrics', (req, res) => {
    supervisorState = {
      ...(supervisorState || {}),
      ...req.body,
      updatedAt: new Date().toLocaleTimeString()
    };
    res.json({ ok: true, supervisorState });
  });

  // 3. GET /api/pay/admin-data -> Devuelve pagos y métricas para panel.html
  router.get('/admin-data', (req, res) => {
    res.json({ ok: true, payments, supervisorState });
  });

  return router;
};
