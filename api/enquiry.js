/**
 * POST /api/enquiry
 *
 * Receives website enquiries and emails them to the office.
 *
 * Environment variables (set in Vercel → Project → Settings → Environment Variables):
 * Set EITHER provider — whichever is present wins (Resend takes priority):
 *   RESEND_API_KEY  API key from https://resend.com (needs a verified domain)
 *   WEB3FORMS_KEY   access key from https://web3forms.com (no domain setup)
 *   MAIL_TO         optional — defaults to info@taesolar.net
 *   MAIL_FROM       optional — defaults to "TAE Solar Website <website@send.taesolar.net>"
 *                   MUST be an address on a domain verified in Resend.
 *
 * If neither key is set the function returns 503 with reason
 * "not_configured". The front-end treats that as a signal to fall back to
 * opening the visitor's email client, so enquiries are never silently lost.
 */

const MAX = { name: 100, email: 200, phone: 60, short: 120, message: 4000 };

const clean = (v, limit) =>
  typeof v === 'string' ? v.trim().slice(0, limit) : '';

const looksLikeEmail = (v) =>
  /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v);

const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])
  );

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ ok: false, reason: 'method_not_allowed' });
  }

  // Vercel parses JSON bodies automatically, but be tolerant.
  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch { body = {}; }
  }
  if (!body || typeof body !== 'object') body = {};

  // Honeypot: real users never see or fill this field.
  // Accept the request so bots think they succeeded, then drop it.
  if (clean(body.company_website, 100)) {
    return res.status(200).json({ ok: true });
  }

  const data = {
    first:   clean(body.first, MAX.name),
    last:    clean(body.last, MAX.name),
    email:   clean(body.email, MAX.email),
    phone:   clean(body.phone, MAX.phone),
    location: clean(body.location, MAX.short),
    ptype:   clean(body.ptype, MAX.short),
    service: clean(body.service, MAX.short),
    bill:    clean(body.bill, MAX.short),
    company: clean(body.company, MAX.short),
    sector:  clean(body.sector, MAX.short),
    message: clean(body.message, MAX.message),
    calc:    clean(body.calccontext, MAX.short),
    page:    clean(body.page, MAX.short),
    lang:    clean(body.lang, 8)
  };

  if (!data.first || !looksLikeEmail(data.email)) {
    return res.status(400).json({ ok: false, reason: 'invalid_input' });
  }

  const resendKey = process.env.RESEND_API_KEY;
  const web3Key   = process.env.WEB3FORMS_KEY;

  if (!resendKey && !web3Key) {
    // Neither provider set up — tell the client so it can fall back to mailto.
    return res.status(503).json({ ok: false, reason: 'not_configured' });
  }

  const to = process.env.MAIL_TO || 'info@taesolar.net';
  const fullName = [data.first, data.last].filter(Boolean).join(' ');
  const subject = `Solar enquiry — ${fullName}`;

  const rows = [
    ['Name', fullName],
    ['Email', data.email],
    ['Phone / LINE', data.phone],
    ['Area', data.location],
    ['Business', data.company],
    ['Sector', data.sector],
    ['Property type', data.ptype],
    ['Service needed', data.service],
    ['Monthly bill', data.bill],
    ['Calculator estimate', data.calc],
    ['Language', data.lang],
    ['Submitted from', data.page]
  ].filter(([, v]) => v);

  const text =
    `New enquiry from taesolar.net\n\n` +
    rows.map(([k, v]) => `${k}: ${v}`).join('\n') +
    `\n\nMessage:\n${data.message || '—'}\n`;

  try {
    if (resendKey) {
      // --- Resend: proper branded sending, needs a verified domain ---
      const from = process.env.MAIL_FROM || 'TAE Solar Website <website@send.taesolar.net>';
      const html =
        `<h2 style="font-family:system-ui,sans-serif;margin:0 0 16px">New enquiry from taesolar.net</h2>` +
        `<table style="font-family:system-ui,sans-serif;font-size:14px;border-collapse:collapse">` +
        rows.map(([k, v]) =>
          `<tr><td style="padding:4px 14px 4px 0;color:#555;vertical-align:top"><b>${esc(k)}</b></td>` +
          `<td style="padding:4px 0">${esc(v)}</td></tr>`).join('') +
        `</table><p style="font-family:system-ui,sans-serif;font-size:14px;margin-top:18px"><b>Message</b><br>` +
        `${esc(data.message || '—').replace(/\n/g, '<br>')}</p>`;

      const r = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: `Bearer ${resendKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from, to: [to], reply_to: data.email, subject, text, html })
      });
      if (!r.ok) {
        const detail = await r.text().catch(() => '');
        console.error('Resend rejected the message:', r.status, detail.slice(0, 500));
        return res.status(502).json({ ok: false, reason: 'send_failed' });
      }
      return res.status(200).json({ ok: true, via: 'resend' });
    }

    // --- Web3Forms: no domain verification, no DNS ---
    const payload = { access_key: web3Key, subject, from_name: 'TAE Solar Website', email: data.email, message: text };
    for (const [k, v] of rows) payload[k] = v;

    const r = await fetch('https://api.web3forms.com/submit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(payload)
    });
    const out = await r.json().catch(() => ({}));
    if (!r.ok || out.success === false) {
      console.error('Web3Forms rejected the message:', r.status, JSON.stringify(out).slice(0, 500));
      return res.status(502).json({ ok: false, reason: 'send_failed' });
    }
    return res.status(200).json({ ok: true, via: 'web3forms' });

  } catch (err) {
    console.error('Enquiry send error:', err && err.message);
    return res.status(502).json({ ok: false, reason: 'send_failed' });
  }
}
