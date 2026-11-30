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

// Cloudflare Turnstile. The browser sends a token; only this server checks it
// with Cloudflare. Any failure (missing secret, timeout, wrong action or
// hostname) rejects the submission.
const TURNSTILE_ACTION = 'quote';

async function verifyTurnstile(token, ip, env) {
  if (!env.TURNSTILE_SECRET) {
    console.error('TURNSTILE_SECRET is not set; rejecting quote submissions.');
    return false;
  }
  const hostnames = new Set(String(env.TURNSTILE_HOSTNAMES || '').split(',').map((h) => h.trim()).filter(Boolean));
  if (hostnames.size === 0) return false;
  if (typeof token !== 'string' || token.length === 0 || token.length > 2048) return false;

  let result;
  try {
    const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      signal: AbortSignal.timeout(10000),
      body: new URLSearchParams({ secret: env.TURNSTILE_SECRET, response: token, remoteip: ip }),
    });
    if (!res.ok) return false;
    result = await res.json();
  } catch {
    return false;
  }
  return result.success === true && result.action === TURNSTILE_ACTION && hostnames.has(result.hostname);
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

  // 4. Cloudflare Turnstile (required).
  const token = form.get('cf-turnstile-response');
  if (!(await verifyTurnstile(token, ip, env))) {
    return json({ ok: false, error: 'Spam check failed. Please complete the check above the Send button and try again.' }, 403);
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
