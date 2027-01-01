const crypto = require('crypto');

function safeCompare(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Cầu nối Telegram Webhook -> Google Apps Script.
 * Trả về 200 OK cho Telegram sau khi forward (follow redirect 302 của GAS).
 */
module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'Method Not Allowed' });
  }

  const webhookSecret = (process.env.TELEGRAM_WEBHOOK_SECRET || '').trim();
  const gasUrl = (process.env.GAS_URL || '').trim();
  const gasSecret = (process.env.GAS_SECRET || '').trim();

  if (!webhookSecret || !gasUrl || !gasSecret) {
    return res.status(500).json({ ok: false, error: 'Server environment variables not configured' });
  }

  const incomingToken = req.headers['x-telegram-bot-api-secret-token'];
  if (!safeCompare(incomingToken, webhookSecret)) {
    return res.status(401).json({ ok: false, error: 'Unauthorized webhook caller' });
  }

  try {
    const update = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;

    const response = await fetch(gasUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({
        _source: 'telegram_webhook',
        _gasSecret: gasSecret,
        update: update
      }),
      redirect: 'follow'
    });

    if (!response.ok) {
      console.error('GAS forward non-OK status:', response.status);
    }
  } catch (err) {
    console.error('Webhook forward error:', err.message);
  }

  // Luôn trả 200 OK để Telegram không retry liên tục gây lặp tin nhắn
  return res.status(200).json({ ok: true });
};
