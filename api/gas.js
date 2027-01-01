/**
 * Proxy bảo mật cho Web Tĩnh gọi Google Apps Script.
 * Giấu kín GAS_URL và GAS_SECRET khỏi trình duyệt & repo GitHub public.
 */
module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');

  const gasUrl = (process.env.GAS_URL || '').trim();
  const gasSecret = (process.env.GAS_SECRET || '').trim();

  if (!gasUrl || !gasSecret) {
    return res.status(500).json({ ok: false, error: 'Server environment variables not configured' });
  }

  const pin = String(req.headers['x-access-key'] || '').trim();
  if (!pin) {
    return res.status(401).json({ ok: false, error: 'Missing access key' });
  }

  try {
    if (req.method === 'GET') {
      const action = String((req.query && req.query.action) || 'getData');
      const target = new URL(gasUrl);
      target.searchParams.set('action', action);
      target.searchParams.set('pin', pin);
      target.searchParams.set('secret', gasSecret);

      const gasRes = await fetch(target.toString(), {
        method: 'GET',
        redirect: 'follow'
      });
      const text = await gasRes.text();
      return sendGasJson(res, text);
    }

    if (req.method === 'POST') {
      const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
      const gasRes = await fetch(gasUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({
          action: body.action,
          data: body.data || {},
          pin: pin,
          secret: gasSecret
        }),
        redirect: 'follow'
      });
      const text = await gasRes.text();
      return sendGasJson(res, text);
    }

    return res.status(405).json({ ok: false, error: 'Method Not Allowed' });
  } catch (err) {
    return res.status(502).json({ ok: false, error: 'Gateway error: ' + err.message });
  }
};

function sendGasJson(res, rawText) {
  try {
    const parsed = JSON.parse(rawText);
    return res.status(200).json(parsed);
  } catch (_) {
    return res.status(502).json({
      ok: false,
      error: 'Phản hồi không hợp lệ từ Google Apps Script (kiểm tra quyền deploy Web App).'
    });
  }
}
