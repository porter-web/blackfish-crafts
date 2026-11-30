// Blackfish Crafts site worker.
// Static files in /public are served by Cloudflare automatically.
// This script only handles the quote form: POST /api/quote.

const MAX_FILE_BYTES = 10 * 1024 * 1024;
const ALLOWED_EXT = ['svg', 'ai', 'pdf', 'eps', 'dxf', 'png', 'jpg', 'jpeg'];
const MIME_BY_EXT = {
  svg: 'image/svg+xml', ai: 'application/postscript', pdf: 'application/pdf',
  eps: 'application/postscript', dxf: 'application/dxf', png: 'image/png',
  jpg: 'image/jpeg', jpeg: 'image/jpeg',
};

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

function field(form, name, max = 500) {
  const v = form.get(name);
  return typeof v === 'string' ? v.trim().slice(0, max) : '';
}

// Checks the Cloudflare Turnstile token sent with the form.
async function turnstileOk(token, ip, secret) {
  if (!token) return false;
  const body = new FormData();
  body.append('secret', secret);
  body.append('response', token);
  if (ip) body.append('remoteip', ip);
  try {
    const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body });
    const data = await res.json();
    return data.success === true;
  } catch {
    return false;
  }
}

function countLinks(text) {
  return (text.match(/https?:\/\/|www\.|\[url|<a\s/gi) || []).length;
}

async function handleQuote(request, env) {
  const ip = request.headers.get('CF-Connecting-IP') || '';

  // 1. Rate limit: a few submissions per minute per visitor address.
  if (env.QUOTE_LIMITER) {
    const { success } = await env.QUOTE_LIMITER.limit({ key: ip || 'unknown' });
    if (!success) return json({ ok: false, error: 'Too many requests. Please wait a minute and try again.' }, 429);
  }

  // Only accept submissions sent from this site's own page.
  const origin = request.headers.get('Origin') || '';
  if (origin && !/^https:\/\/(www\.)?blackfishcrafts\.com$/.test(origin) && !origin.endsWith('.workers.dev')) {
    return json({ ok: false, error: 'Bad origin' }, 403);
  }

  let form;
  try {
    form = await request.formData();
  } catch {
    return json({ ok: false, error: 'Bad form data' }, 400);
  }

  // 2. Hidden field real visitors never fill in. Answer "ok" so bots don't adjust.
  if (field(form, 'website')) return json({ ok: true });

  // 3. Timing check: the page records when it loaded. A form sent in under
  //    4 seconds, or from a page older than 2 days, is almost always a bot.
  const started = Number(field(form, 'started', 20));
  const elapsed = Date.now() - started;
  if (!started || elapsed < 4000 || elapsed > 2 * 24 * 3600 * 1000) return json({ ok: true });

  // 4. Cloudflare Turnstile. Turns on automatically once TURNSTILE_SECRET is set.
  if (env.TURNSTILE_SECRET) {
    const ok = await turnstileOk(field(form, 'cf-turnstile-response', 4096), ip, env.TURNSTILE_SECRET);
    if (!ok) return json({ ok: false, error: 'Spam check failed. Please reload the page and try again.' }, 403);
  }

  const q = {
    projectType: field(form, 'project_type', 100),
    name: field(form, 'name', 200),
    email: field(form, 'email', 200),
    organization: field(form, 'organization', 200),
    phone: field(form, 'phone', 50),
    quantity: field(form, 'quantity', 20),
    neededBy: field(form, 'needed_by', 20),
    material: field(form, 'material', 100),
    description: field(form, 'description', 5000),
  };

  if (!q.name || !q.description || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(q.email)) {
    return json({ ok: false, error: 'Missing name, email or description' }, 400);
  }

  // 5. Content check: spam usually carries links. Real requests rarely need more than one.
  if (countLinks(q.name) || countLinks(q.organization) || countLinks(q.description) > 1) {
    return json({ ok: false, error: 'Please remove the web links from your message and try again.' }, 400);
  }

  const attachments = [];
  const file = form.get('artwork');
  if (file && typeof file === 'object' && file.size > 0) {
    if (file.size > MAX_FILE_BYTES) return json({ ok: false, error: 'File too large' }, 400);
    const ext = (file.name.split('.').pop() || '').toLowerCase();
    if (!ALLOWED_EXT.includes(ext)) return json({ ok: false, error: 'File type not accepted' }, 400);
    attachments.push({
      content: await file.arrayBuffer(),
      filename: file.name.replace(/[^\w.\- ]/g, '_').slice(0, 120),
      type: MIME_BY_EXT[ext],
      disposition: 'attachment',
    });
  }

  const text = [
    'New quote request from blackfishcrafts website',
    '',
    `Project type: ${q.projectType}`,
    `Name: ${q.name}`,
    `Email: ${q.email}`,
    `Organization/event: ${q.organization || '-'}`,
    `Phone: ${q.phone || '-'}`,
    `Quantity: ${q.quantity || '-'}`,
    `Needed by: ${q.neededBy || '-'}`,
    `Material: ${q.material}`,
    '',
    'Description:',
    q.description,
    '',
    attachments.length ? `Attachment: ${attachments[0].filename}` : 'No attachment.',
    '',
    'Reply to this email to answer the customer directly.',
  ].join('\n');

  try {
    await env.EMAIL.send({
      to: env.QUOTE_TO,
      from: { email: env.QUOTE_FROM, name: 'Blackfish Crafts website' },
      replyTo: { email: q.email, name: q.name },
      subject: `Quote request: ${q.projectType} — ${q.name}`,
      text,
      attachments: attachments.length ? attachments : undefined,
    });
  } catch (err) {
    console.error('Quote email failed', err && err.code, err && err.message);
    return json({ ok: false, error: 'Could not send' }, 500);
  }

  return json({ ok: true });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/api/quote') {
      if (request.method !== 'POST') return json({ ok: false, error: 'Method not allowed' }, 405);
      return handleQuote(request, env);
    }
    // Anything else that isn't a file in /public.
    return env.ASSETS.fetch(request);
  },
};
