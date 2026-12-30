/*
 * Kundali Masi — Razorpay backend v13, Cloudflare Workers + D1 (free plan).
 * Port of v12/server/app.js (Express/SQLite/SMTP) to Workers primitives:
 *   Express        -> fetch handler          node:sqlite -> D1 binding (env.DB)
 *   razorpay SDK   -> fetch + Basic auth     nodemailer  -> Resend/Brevo HTTP API
 *   node:crypto    -> WebCrypto (HMAC-SHA256, AES-256-GCM, SHA-256)
 *   pdfkit         -> minimal hand-built text PDF (EN only; HI stays UTF-8 .txt)
 * Behaviour/endpoints/states are identical to v12. Secrets ONLY from env
 * (wrangler secret put / .dev.vars). Never hard-code a real secret here.
 *
 * Flow: POST /order (server creates Razorpay order, catalog amount only)
 *       browser opens Razorpay Checkout with {id, amount, key}
 *       POST /collect  signature verify + captured amount/product/refund check
 *       POST /cancel   checkout dismissed (only if nothing captured)
 *       POST /redownload same token check, refund/expiry re-checked
 *       POST /email    opt-in only + email provider configured
 *       POST /recover  email fresh token (generic response, old token rotated)
 *       POST /auth/request|verify|logout  email OTP + magic-link account (no password)
 *       POST /account/reports|report     My Reports, re-download paid reports
 *       POST /webhook  Razorpay events, raw-body signature, event-id dedupe
 *       GET  /health   flags only, no secrets    GET /products  public catalog
 */
/* ---- inlined: src/reports.js ---- */
const items={
 'personal-mulank':['Personal Mulank Report',49,'व्यक्तिगत मूलांक रिपोर्ट'],
 bhagyank:['Bhagyank (Life Path) Report',49,'भाग्यांक रिपोर्ट'],
 lucky:['Lucky Number, Colour and Day Report',49,'शुभ अंक, रंग और दिन रिपोर्ट'],
 love:['Love Compatibility Report',99,'प्रेम अनुकूलता रिपोर्ट'],
 marriage:['Marriage Compatibility Report',149,'विवाह अनुकूलता रिपोर्ट'],
 name:['Name Numerology Report',149,'नाम अंक ज्योतिष रिपोर्ट'],
 'detailed-kundli':['Detailed Kundli Report',199,'विस्तृत कुंडली रिपोर्ट',true,'astronomical_validation_pending'],
 'kundli-matching':['Kundli Matching (36 Guna) Report',199,'कुंडली मिलान (36 गुण) रिपोर्ट',true,'astronomical_validation_pending'],
 career:['Career and Profession Report',199,'करियर और व्यवसाय रिपोर्ट'],
 money:['Money and Wealth Habits Report',149,'धन और संपत्ति आदतें रिपोर्ट'],
 mobile:['Mobile Number Numerology Report',99,'मोबाइल नंबर अंक ज्योतिष रिपोर्ट'],
 vehicle:['Vehicle Number Numerology Report',99,'वाहन नंबर अंक ज्योतिष रिपोर्ट'],
 house:['House / Flat Number Report',99,'घर / फ्लैट नंबर रिपोर्ट'],
 loshu:['Lo Shu Grid Report',149,'लो शू ग्रिड रिपोर्ट'],
 'baby-name':['Baby Name Report',199,'शिशु नाम रिपोर्ट'],
 'business-name':['Business Name Numerology Report',299,'व्यवसाय नाम अंक ज्योतिष रिपोर्ट'],
 annual:['Annual (Year Ahead) Report',199,'वार्षिक (आगामी वर्ष) रिपोर्ट'],
 'complete-life':['Complete Life Report',499,'संपूर्ण जीवन रिपोर्ट'],
 'couple-family':['Couple and Family Report',699,'जोड़ी और परिवार रिपोर्ट']
};
/* 19/19 catalog. detailed-kundli + kundli-matching stay listed with
 * checkoutBlocked=true until astronomical validation passes (no fake
 * chart/guna score is ever generated or sold). Legacy ids from the
 * 4-product catalog keep working as aliases, never listed twice. */
const aliases={mulank:'personal-mulank',destiny:'bhagyank'};
const coupleProducts=['love','marriage','kundli-matching','couple-family'];
const normalizeProduct=(p)=>aliases[p]||p;
const checkoutBlocked=(p)=>Boolean(items[normalizeProduct(p)]?.[3]);
const themes=[
 ['leadership','Ask the other person to set one priority before you decide.','नेतृत्व','निर्णय से पहले दूसरे व्यक्ति की प्राथमिकता पूछें।'],
 ['cooperation','Say what you need before agreeing to a plan.','सहयोग','योजना पर सहमति से पहले अपनी ज़रूरत बताएं।'],
 ['expression','Turn a good idea into one clear commitment.','अभिव्यक्ति','एक अच्छे विचार को स्पष्ट संकल्प में बदलें।'],
 ['structure','Leave room in your routine for unexpected changes.','व्यवस्था','दिनचर्या में बदलाव की गुंजाइश रखें।'],
 ['curiosity','Finish a small task before starting a new one.','जिज्ञासा','नया काम शुरू करने से पहले एक छोटा काम पूरा करें।'],
 ['care','Ask what kind of help would actually be useful.','देखभाल','पूछें कि किस तरह की मदद उपयोगी होगी।'],
 ['reflection','Set a time to return to a conversation after a break.','चिंतन','बातचीत में विराम के बाद दोबारा मिलने का समय तय करें।'],
 ['discipline','Make time to notice progress as well as results.','अनुशासन','परिणाम के साथ अपनी प्रगति पर भी ध्यान दें।'],
 ['generosity','Agree on a limit for your time and energy.','उदारता','अपने समय और ऊर्जा की सीमा तय करें।']
];
function validDate(d){return typeof d==='string'&&/^\d{4}-\d\d-\d\d$/.test(d)&&Number.isFinite(Date.parse(d))&&new Date(d).toISOString().slice(0,10)===d&&d>='1900-01-01'&&Date.parse(d)<=Date.now()}
function build(input,hi=false){
 const product=normalizeProduct(input.product),{dob,partner}=input;
 if(!Object.hasOwn(items,product)||!validDate(dob))throw Error('Invalid birth date or product');
 const couple=coupleProducts.includes(product);
 if(couple&&!validDate(partner))throw Error('Invalid second birth date');
 const t=(a,b)=>hi?b:a, lines=[items[product][hi?2:0]];
 function person(d,who){
 const m=1+(Number(d.slice(-2))-1)%9,b=1+([...d.replaceAll('-','')].reduce((a,c)=>a+Number(c),0)-1)%9;
 const f=themes[m-1],g=themes[b-1],p=hi?2:0;
 lines.push(who+' | '+d,t('Birth number','मूलांक')+' '+m+' · '+f[p],f[p+1],t('Life path number','भाग्यांक')+' '+b+' · '+g[p],g[p+1]);
 if(!couple)lines.push(t('How it is calculated','गणना की विधि'),product==='personal-mulank'?t('Reduce the day of birth to one digit.','जन्म के दिन के अंकों को एक अंक तक जोड़ें।')+' '+d.slice(-2)+' → '+m:t('Add all digits of the complete date and reduce to one digit.','पूरी जन्मतिथि के सभी अंक एक अंक तक जोड़ें।')+' '+d+' → '+b);
 return [m,b]
 }
 const a=person(dob,t('Your profile','आपकी जानकारी'));
 if(couple){
 const b=person(partner,t('Second profile','दूसरी जानकारी'));
 lines.push(t('Your shared exercise','साथ में अभ्यास'),a[0]===b[0]?t('Your numbers share a theme. Take turns leading a discussion.','मूलांक एक है। बारी बारी से बातचीत का नेतृत्व करें।'):t('Compare your two suggestions above. Choose one habit from each.','ऊपर दिए सुझावों की तुलना करके दोनों में से एक एक आदत चुनें।'));
 lines.push(product==='love'?t('Each of you can describe a moment you felt appreciated. Plan one small way to recreate it this week.','अपनी सराहना का एक अनुभव साझा करें। इस सप्ताह उसे दोहराने का एक छोटा तरीका चुनें।'):t('Discuss household responsibilities, family expectations and how you will resolve disagreements. Revisit the plan together next month. This is a numerology report, not a birth chart or a 36-point match.','घर की जिम्मेदारियों, पारिवारिक अपेक्षाओं और मतभेद सुलझाने पर बात करें। अगले महीने योजना पर फिर विचार करें। यह अंक ज्योतिष है, कुंडली या गुण मिलान नहीं।'))
 }else lines.push(t('This week','इस सप्ताह'),product==='personal-mulank'?t('Try the birth number suggestion for three days. Write down what felt natural and what took effort.','तीन दिन मूलांक का सुझाव अपनाएँ। लिखें कि क्या सहज लगा और कहाँ प्रयास करना पड़ा।'):t('Use the life path suggestion to set a small goal. Review it after seven days.','भाग्यांक के सुझाव से छोटा लक्ष्य चुनें और सात दिन बाद समीक्षा करें।'));
 lines.push(t('Traditional numerology for reflection only. No outcome is guaranteed.','यह पारंपरिक अंक ज्योतिष है। किसी परिणाम की गारंटी नहीं है।'));
 return lines.join('\n\n')
}



const enc = new TextEncoder();
const dec = new TextDecoder();
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const b64 = (bytes) => {
  const u8 = new Uint8Array(bytes); let s = '';
  for (let i = 0; i < u8.length; i += 8192) s += String.fromCharCode(...u8.subarray(i, i + 8192));
  return btoa(s);
};
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const randomHex = (n) => hex(crypto.getRandomValues(new Uint8Array(n)));
function timingEqHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length || !/^[0-9a-f]+$/i.test(a)) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
async function sha256Hex(s) { return hex(await crypto.subtle.digest('SHA-256', enc.encode(String(s)))); }
async function hmacHex(secret, data) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const bytes = typeof data === 'string' ? enc.encode(data) : data;
  return hex(await crypto.subtle.sign('HMAC', key, bytes));
}

/* ---------- encryption at rest (buyer info + token replay copy) ---------- */
async function cipherFor(env) {
  const raw = await crypto.subtle.digest('SHA-256', enc.encode(env.DATA_ENCRYPTION_KEY || env.RAZORPAY_KEY_SECRET || ''));
  const aes = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
  const hmac = await crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return {
    async enc(plain) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aes, enc.encode(String(plain)));
      return `${b64(iv)}.${b64(ct)}`; // WebCrypto appends the GCM tag to ct
    },
    async dec(blob) {
      const [iv, ct] = String(blob).split('.');
      return dec.decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(iv) }, aes, unb64(ct)));
    },
    async hash(data) { return hex(await crypto.subtle.sign('HMAC', hmac, enc.encode(String(data)))); },
  };
}

/* ---------- email: Resend or Brevo HTTP API, env only ---------- */
export function emailProvider(env) {
  if (!env.MAIL_FROM) return null;
  const want = String(env.EMAIL_PROVIDER || '').toLowerCase();
  if (want === 'brevo') return env.BREVO_API_KEY ? 'brevo' : null;
  if (want === 'resend') return env.RESEND_API_KEY ? 'resend' : null;
  if (env.RESEND_API_KEY) return 'resend';
  if (env.BREVO_API_KEY) return 'brevo';
  return null;
}
function parseFrom(s) {
  const m = String(s).match(/^\s*(.*?)\s*<([^>]+)>\s*$/);
  return m ? { name: m[1] || 'Kundali Masi', email: m[2] } : { name: 'Kundali Masi', email: String(s).trim() };
}
async function sendEmail(env, fetchImpl, { to, subject, text, attachments = [] }) {
  const provider = emailProvider(env);
  if (!provider) throw new Error('email_not_configured');
  let r;
  if (provider === 'resend') {
    r = await fetchImpl('https://api.resend.com/emails', {
      method: 'POST',
      headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        from: env.MAIL_FROM, to: [to], subject, text,
        attachments: attachments.map((a) => ({ filename: a.filename, content: b64(a.content) })),
      }),
    });
  } else {
    r = await fetchImpl('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: { 'api-key': env.BREVO_API_KEY, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        sender: parseFrom(env.MAIL_FROM), to: [{ email: to }], subject, textContent: text,
        attachment: attachments.map((a) => ({ name: a.filename, content: b64(a.content) })),
      }),
    });
  }
  if (!r.ok) throw new Error(`email_provider_${r.status}`);
  return provider;
}

/* ---------- minimal text PDF (EN report; no font bundle needed) ---------- */
export function pdfBytes(title, text) {
  const wrap = (line) => {
    const out = [];
    let s = line.replace(/[^\x20-\x7E]/g, '-');
    while (s.length > 88) { let i = s.lastIndexOf(' ', 88); if (i < 40) i = 88; out.push(s.slice(0, i)); s = s.slice(i).trimStart(); }
    out.push(s); return out;
  };
  const lines = [title, '', ...text.split('\n').flatMap(wrap)];
  const pages = [];
  for (let i = 0; i < lines.length; i += 44) pages.push(lines.slice(i, i + 44));
  const esc = (s) => s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
  const objs = [];
  const pageIds = pages.map((_, i) => 4 + i * 2);
  objs[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objs[2] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`;
  objs[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';
  pages.forEach((page, i) => {
    const stream = ['BT /F1 12 Tf 48 760 Td 16 TL', ...page.map((l) => `(${esc(l)}) Tj T*`), 'ET'].join('\n');
    objs[pageIds[i]] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${pageIds[i] + 1} 0 R >>`;
    objs[pageIds[i] + 1] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
  });
  let pdf = '%PDF-1.4\n';
  const offsets = [];
  for (let id = 1; id < objs.length; id++) { offsets[id] = pdf.length; pdf += `${id} 0 obj\n${objs[id]}\nendobj\n`; }
  const xref = pdf.length;
  pdf += `xref\n0 ${objs.length}\n0000000000 65535 f \n`;
  for (let id = 1; id < objs.length; id++) pdf += `${String(offsets[id]).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objs.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return enc.encode(pdf);
}

/* ---------- Razorpay REST (Basic auth, amounts in paise) ---------- */
function razorpay(env, fetchImpl) {
  const base = env.RAZORPAY_API_BASE || 'https://api.razorpay.com/v1';
  const auth = 'Basic ' + btoa(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`);
  async function call(method, path, bodyObj) {
    const r = await fetchImpl(`${base}${path}`, {
      method,
      headers: { authorization: auth, 'content-type': 'application/json' },
      body: bodyObj ? JSON.stringify(bodyObj) : undefined,
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`razorpay_${r.status}`);
    return data;
  }
  return {
    createOrder: (data) => call('POST', '/orders', data),
    fetchOrder: (id) => call('GET', `/orders/${encodeURIComponent(id)}`),
    fetchPayments: (id) => call('GET', `/orders/${encodeURIComponent(id)}/payments`),
  };
}

const json = (obj, status = 200, headers = {}) =>
  new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers } });

export async function handle(request, env, deps = {}) {
  const fetchImpl = deps.fetch || fetch;
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const db = env.DB;
  const cipher = await cipherFor(env);
  const gateway = razorpay(env, fetchImpl);
  const origin = env.SITE_ORIGIN;
  const downloadTtlMs = Number(env.DOWNLOAD_TTL_DAYS || 30) * 864e5;
  const unpaidTtlMs = Number(env.UNPAID_TOKEN_TTL_DAYS || 7) * 864e5;
  const log = (event, row, extra) =>
    console.log(JSON.stringify({ event, orderId: row && row.id, status: row && row.status, ...extra }));

  const first = (sql, ...args) => db.prepare(sql).bind(...args).first();
  const run = (sql, ...args) => db.prepare(sql).bind(...args).run();
  const byId = (id) => first('SELECT * FROM sales WHERE id=?', id);
  async function byToken(token) {
    if (typeof token !== 'string' || token.length < 32) return null;
    return first('SELECT * FROM sales WHERE token_hash=?', await sha256Hex(token));
  }
  const infoOf = async (row) => JSON.parse(await cipher.dec(row.info_enc));
  async function setStatus(row, status, extra = {}) {
    const cols = Object.keys(extra);
    await run(`UPDATE sales SET status=?, updated=?${cols.map((c) => `, ${c}=?`).join('')} WHERE id=?`,
      status, Date.now(), ...cols.map((c) => extra[c]), row.id);
    row.status = status; Object.assign(row, extra);
  }
  const expired = (row) => row.expires_at && Date.now() > row.expires_at;

  /* Best-effort per-isolate rate limit (Workers isolates are ephemeral;
   * hard limits belong in Cloudflare WAF rate-limiting rules if needed). */
  const buckets = handle._buckets || (handle._buckets = new Map());
  function rateOk(key, limit, windowMs) {
    const now = Date.now();
    const arr = (buckets.get(key) || []).filter((t) => now - t < windowMs);
    if (arr.length >= limit) { buckets.set(key, arr); return false; }
    arr.push(now); buckets.set(key, arr); return true;
  }
  const ip = request.headers.get('cf-connecting-ip') || 'unknown';

  /* Core verification — never trusts the browser (same as v12 settle()). */
  async function settle(row) {
    const [order, list] = await Promise.all([gateway.fetchOrder(row.id), gateway.fetchPayments(row.id)]);
    const payments = (list && list.items) || [];
    if (order.id !== row.id || order.amount !== row.amount || order.currency !== 'INR' ||
        (order.notes && order.notes.product && order.notes.product !== row.product)) {
      return { state: 'mismatch' };
    }
    const mine = payments.filter((p) => p.order_id === row.id);
    const refunded = mine.find((p) => p.status === 'captured' && Number(p.amount_refunded || 0) > 0);
    const valid = mine.find((p) => p.status === 'captured' && p.amount === row.amount &&
      p.currency === 'INR' && !Number(p.amount_refunded || 0));
    const wrongAmount = mine.find((p) => p.status === 'captured' && p.amount !== row.amount);

    if (row.paid) {
      const paidPayment = mine.find((p) => p.id === row.paid);
      if ((paidPayment && Number(paidPayment.amount_refunded || 0) > 0) ||
          (refunded && refunded.id === row.paid) || row.status === 'refunded') {
        if (row.status !== 'refunded') { await setStatus(row, 'refunded'); log('refunded', row); }
        return { state: 'refunded' };
      }
      /* paid was recorded only after capture or a verified checkout
       * signature; API lag (payment not listed yet / still authorized)
       * must not revoke delivery. Refund evidence above still revokes. */
      return { state: 'paid', payment: paidPayment || { id: row.paid } };
    }
    if (valid) {
      const other = await first('SELECT id FROM sales WHERE paid=? AND id<>?', valid.id, row.id);
      if (other) return { state: 'reused' };
      const now = Date.now();
      const r = await run(
        `UPDATE sales SET paid=?, status='paid', paid_at=?, expires_at=?, updated=?
         WHERE id=? AND paid IS NULL`, valid.id, now, now + downloadTtlMs, now, row.id);
      if (!r.meta || !r.meta.changes) { const fresh = await byId(row.id); return settle(fresh); }
      Object.assign(row, { paid: valid.id, status: 'paid', paid_at: now, expires_at: now + downloadTtlMs });
      log('paid', row);
      return { state: 'paid', payment: valid };
    }
    if (refunded) { await setStatus(row, 'refunded'); return { state: 'refunded' }; }
    if (wrongAmount) return { state: 'mismatch' };
    if (mine.some((p) => p.status === 'authorized' || p.status === 'created')) {
      if (row.status === 'created') await setStatus(row, 'pending');
      return { state: 'pending' };
    }
    if (mine.length && mine.every((p) => p.status === 'failed')) {
      if (row.status !== 'cancelled') await setStatus(row, 'failed');
      return { state: 'failed' };
    }
    if (row.status === 'cancelled') return { state: 'cancelled' };
    if (row.status === 'failed') return { state: 'failed' };
    return { state: 'pending' };
  }

  try {
    /* ---------- webhook: raw body, no Origin (Razorpay is not a browser) ---------- */
    if (path === '/webhook' && request.method === 'POST') {
      if (!env.RAZORPAY_WEBHOOK_SECRET) return json({ error: 'webhook_not_configured' }, 503);
      const raw = new Uint8Array(await request.arrayBuffer());
      if (raw.length > 65536) return new Response(null, { status: 413 });
      const sig = request.headers.get('x-razorpay-signature') || '';
      if (!timingEqHex(await hmacHex(env.RAZORPAY_WEBHOOK_SECRET, raw), sig)) {
        return new Response(null, { status: 400 });
      }
      let evt; try { evt = JSON.parse(dec.decode(raw)); } catch { return new Response(null, { status: 400 }); }
      const eventId = request.headers.get('x-razorpay-event-id');
      if (eventId && await first('SELECT id FROM webhook_events WHERE id=?', eventId)) {
        return json({ ok: true, duplicate: true });
      }
      try {
        const pay = evt.payload && evt.payload.payment && evt.payload.payment.entity;
        const refund = evt.payload && evt.payload.refund && evt.payload.refund.entity;
        const orderId = (pay && pay.order_id) || null;
        if (orderId) { const row = await byId(orderId); if (row) await settle(row); }
        if (refund && refund.payment_id) {
          const row = await first('SELECT * FROM sales WHERE paid=?', refund.payment_id);
          if (row) { await setStatus(row, 'refunded'); log('refunded_webhook', row); }
        }
        if (eventId) {
          await run('INSERT OR IGNORE INTO webhook_events VALUES(?,?,?)', eventId, String(evt.event || ''), Date.now());
        }
        return json({ ok: true });
      } catch (e) {
        return json({ error: 'retry' }, 500); // Razorpay retries; settle is idempotent
      }
    }

    /* ---------- public, secret-free ---------- */
    if (path === '/health' && request.method === 'GET') {
      return json({
        ok: true,
        emailConfigured: Boolean(emailProvider(env)),
        emailProvider: emailProvider(env),
        webhookConfigured: Boolean(env.RAZORPAY_WEBHOOK_SECRET),
        live: String(env.RAZORPAY_KEY_ID || '').startsWith('rzp_live_'), account: true,
      });
    }
    if (path === '/products' && request.method === 'GET') {
      return json({
        products: Object.entries(items).map(([id, [name, price, nameHi, blocked, blockReason]]) =>
          ({ id, name, nameHi, priceINR: price, amountPaise: price * 100, currency: 'INR',
             checkoutBlocked: Boolean(blocked), checkoutAllowed: !blocked,
             ...(blocked ? { blockReason } : {}) })),
      });
    }

    /* ---------- browser API: exact Origin only ---------- */
    const cors = {
      'access-control-allow-origin': origin || '',
      'access-control-allow-headers': 'Content-Type, Idempotency-Key',
      'access-control-allow-methods': 'POST, OPTIONS',
      vary: 'Origin',
    };
    if (request.headers.get('origin') !== origin) return new Response(null, { status: 403, headers: cors });
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: cors });
    if (!String(request.headers.get('content-type') || '').includes('application/json')) {
      return new Response(null, { status: 415, headers: cors });
    }
    if (!rateOk(`ip:${ip}`, Number(env.RATE_LIMIT_PER_MIN || 300), 60000)) {
      return json({ error: 'rate_limited' }, 429, cors);
    }
    const rawBody = await request.text();
    if (rawBody.length > 4096) return new Response(null, { status: 413, headers: cors });
    let b; try { b = JSON.parse(rawBody); } catch { return new Response(null, { status: 400, headers: cors }); }
    if (!b || typeof b !== 'object' || Array.isArray(b)) return new Response(null, { status: 400, headers: cors });
    const reply = (obj, status = 200) => json(obj, status, cors);
    const bare = (status) => new Response(null, { status, headers: cors });

    if (path === '/order') {
      const { dob, partner, email, phone, send } = b;
      const product = typeof b.product === 'string' ? normalizeProduct(b.product) : b.product;
      if (typeof email !== 'string' || email.length > 200 ||
          !/^\S+@[^@\s]+\.[^@\s]+$/.test(email) || /[<>,;:"\\]/.test(email) ||
          typeof phone !== 'string' || !/^\d{10}$/.test(phone) ||
          typeof product !== 'string' || !Object.hasOwn(items, product)) return bare(400);
      if (checkoutBlocked(product)) return reply({ error: 'checkout_blocked', product,
        reason: items[product][4] || 'sale_blocked' }, 403);
      const info = {
        product, dob,
        partner: coupleProducts.includes(product) ? partner : undefined,
        email, sendEmail: send === true, // email = account identity; sendEmail = delivery opt-in
      };
      try { build(info); } catch { return bare(400); }

      const idem = request.headers.get('idempotency-key');
      if (idem !== null && !/^[\w-]{8,128}$/.test(idem)) return bare(400);
      const payloadHash = await cipher.hash(JSON.stringify([info, phone]));
      if (idem) {
        const prev = await first('SELECT * FROM sales WHERE idem_key=?', idem);
        if (prev) {
          if (prev.payload_hash !== payloadHash) return reply({ error: 'idempotency_conflict' }, 409);
          return reply({
            id: prev.id, amount: prev.amount, currency: 'INR',
            key: env.RAZORPAY_KEY_ID, token: await cipher.dec(prev.token_enc), replayed: true,
          });
        }
      }

      const amount = items[product][1] * 100; // catalog only; client amount ignored
      const token = randomHex(32);
      const order = await gateway.createOrder({
        amount, currency: 'INR', receipt: randomHex(16), notes: { product },
      });
      const now = Date.now();
      try {
        await run(`INSERT INTO sales(id,token_hash,token_enc,idem_key,payload_hash,info_enc,
          email_hash,product,amount,currency,status,paid,email_sent_at,created,paid_at,expires_at,updated)
          VALUES(?,?,?,?,?,?,?,?,?,?,'created',NULL,NULL,?,NULL,?,?)`,
          order.id, await sha256Hex(token), await cipher.enc(token), idem || null, payloadHash,
          await cipher.enc(JSON.stringify(info)),
          await cipher.hash(info.email.toLowerCase()),
          product, amount, 'INR', now, now + unpaidTtlMs, now);
      } catch (e) {
        if (idem) { // concurrent replay won the insert; return its response
          const prev = await first('SELECT * FROM sales WHERE idem_key=?', idem);
          if (prev && prev.payload_hash === payloadHash) {
            return reply({ id: prev.id, amount: prev.amount, currency: 'INR',
              key: env.RAZORPAY_KEY_ID, token: await cipher.dec(prev.token_enc), replayed: true });
          }
        }
        throw e;
      }
      log('order_created', { id: order.id, status: 'created' });
      return reply({ id: order.id, amount, currency: 'INR', key: env.RAZORPAY_KEY_ID, token });
    }

    async function deliver() {
      const row = await byToken(b.token);
      if (!row) return bare(403);
      if (expired(row) && row.status !== 'refunded') return reply({ status: 'expired' }, 410);
      const pid = b.razorpay_payment_id;
      let signatureVerified = false;
      if (pid) { // checkout callback: signature must verify (also on retry)
        const sig = b.razorpay_signature;
        if (b.razorpay_order_id !== row.id || typeof pid !== 'string' || typeof sig !== 'string' ||
            !timingEqHex(await hmacHex(env.RAZORPAY_KEY_SECRET, `${row.id}|${pid}`), sig)) {
          return bare(403);
        }
        signatureVerified = true;
      }
      /* Razorpay's checkout signature (HMAC of order_id|payment_id with the
       * key secret) is itself proof Razorpay completed this payment for this
       * server-priced order. The REST fetch is a second check (amount/refund);
       * if it fails or lags (order still 'attempted', payment not yet listed)
       * we must not strand a paying customer on 202 forever. Fallback only
       * when signature verified, or payment was already recorded paid; a
       * settle() verdict of failed/refunded/mismatch still blocks delivery,
       * and later settle() calls re-check refunds once API is back. */
      async function markPaidBySignature() {
        if (row.paid) return row.paid === pid || !pid;
        const other = await first('SELECT id FROM sales WHERE paid=? AND id<>?', pid, row.id);
        if (other) return false;
        const now = Date.now();
        const r = await run(
          `UPDATE sales SET paid=?, status='paid', paid_at=?, expires_at=?, updated=?
           WHERE id=? AND paid IS NULL`, pid, now, now + downloadTtlMs, now, row.id);
        if (!r.meta || !r.meta.changes) {
          const fresh = await byId(row.id);
          if (!fresh || fresh.paid !== pid) return false;
          Object.assign(row, fresh); return true;
        }
        Object.assign(row, { paid: pid, status: 'paid', paid_at: now, expires_at: now + downloadTtlMs });
        log('paid_signature_fallback', row);
        return true;
      }
      let state;
      try {
        ({ state } = await settle(row));
        if (state === 'pending' && signatureVerified) {
          state = (await markPaidBySignature()) ? 'paid' : 'reused';
        }
      } catch (e) {
        if (signatureVerified && await markPaidBySignature()) state = 'paid';
        else if (row.paid && row.status === 'paid') state = 'paid'; // already verified once
        else throw e;
      }
      if (state === 'paid') {
        const info = await infoOf(row);
        return reply({
          status: 'paid', product: row.product, orderId: row.id,
          en: build(info), hi: build(info, true),
          canEmail: Boolean(info.sendEmail && emailProvider(env)),
          emailConfigured: Boolean(emailProvider(env)),
          expiresAt: row.expires_at,
        });
      }
      if (state === 'pending') return reply({ status: 'pending', retryAfterSeconds: 5 }, 202);
      if (state === 'refunded') return reply({ status: 'refunded' }, 410);
      return reply({ status: state }, 409);
    }
    if (path === '/collect' || path === '/redownload') return await deliver();

    if (path === '/cancel') {
      const row = await byToken(b.token);
      if (!row) return bare(403);
      if (row.status === 'cancelled' && !row.paid) return reply({ status: 'cancelled' });
      const { state } = await settle(row);
      if (state === 'paid') return reply({ status: 'paid' }, 409);
      if (state === 'pending' && row.status === 'pending') return reply({ status: 'pending' }, 202);
      if (state === 'refunded') return reply({ status: 'refunded' }, 410);
      await setStatus(row, 'cancelled'); log('cancelled', row);
      return reply({ status: 'cancelled' });
    }

    if (path === '/email') {
      const key = typeof b.token === 'string' ? await sha256Hex(b.token) : ip;
      if (!rateOk(`email:${key}`, 5, 3600000)) return reply({ error: 'rate_limited' }, 429);
      const row = await byToken(b.token);
      if (!row) return bare(403);
      if (!emailProvider(env)) return reply({ error: 'email_not_configured' }, 503);
      const { state } = await settle(row);
      if (state !== 'paid') {
        return reply({ status: state }, state === 'pending' ? 202 : state === 'refunded' ? 410 : 409);
      }
      const info = await infoOf(row);
      if (!info.sendEmail) return reply({ error: 'email_not_opted_in' }, 400);
      if (row.email_sent_at && b.resend !== true) return reply({ sent: true, duplicate: true });
      const en = build(info), hi = build(info, true);
      const link = env.REDOWNLOAD_URL && env.REDOWNLOAD_URL.includes('{token}')
        ? `\nRe-download (keep private, expires): ${env.REDOWNLOAD_URL.replace('{token}', b.token)}\n` : '';
      try {
        await sendEmail(env, fetchImpl, {
          to: info.email,
          subject: `Your Kundali Masi report — ${items[row.product][0]}`,
          text: `${en}\n\n---\n\n${hi}\n\nOrder: ${row.id}${link}` +
            'Traditional numerology for reflection only. No outcome is guaranteed.',
          attachments: [
            { filename: `kundali-masi-${row.product}-en.pdf`, content: pdfBytes(items[row.product][0], en) },
            // No Devanagari font bundled: Hindi ships as UTF-8 text, never garbled PDF.
            { filename: `kundali-masi-${row.product}-hi.txt`, content: enc.encode(hi) },
          ],
        });
      } catch (e) {
        log('email_failed', row);
        return reply({ error: 'email_send_failed' }, 502);
      }
      await run('UPDATE sales SET email_sent_at=?, updated=? WHERE id=?', Date.now(), Date.now(), row.id);
      log('email_sent', row);
      return reply({ sent: true });
    }

    if (path === '/recover') {
      if (!rateOk(`recover:${ip}`, 5, 3600000)) return reply({ error: 'rate_limited' }, 429);
      if (!emailProvider(env)) return reply({ error: 'email_not_configured' }, 503);
      // Generic response either way: never reveal whether an email has an order.
      if (typeof b.email === 'string') {
        const row = await first(
          `SELECT * FROM sales WHERE email_hash=? AND status='paid'
           ORDER BY paid_at DESC LIMIT 1`, await cipher.hash(b.email.toLowerCase()));
        if (row && !expired(row)) {
          const token = randomHex(32); // rotate: old token dies
          await run('UPDATE sales SET token_hash=?, token_enc=?, updated=? WHERE id=?',
            await sha256Hex(token), await cipher.enc(token), Date.now(), row.id);
          const link = env.REDOWNLOAD_URL && env.REDOWNLOAD_URL.includes('{token}')
            ? env.REDOWNLOAD_URL.replace('{token}', token) : `Your re-download token: ${token}`;
          try {
            await sendEmail(env, fetchImpl, {
              to: b.email,
              subject: 'Your Kundali Masi report — re-download link',
              text: `Order: ${row.id}\n${link}\nKeep this private. It expires and replaces any older link.`,
            });
          } catch (e) { log('recover_email_failed', row); }
        }
      }
      return reply({ accepted: true }, 202);
    }


    /* ---------- account: email OTP + magic link, no password ---------- */
    const validEmail = (e) => typeof e === 'string' && e.length <= 200 &&
      /^\S+@[^@\s]+\.[^@\s]+$/.test(e) && !/[<>,;:"\\]/.test(e);
    async function sessionAuth() {
      if (typeof b.session !== 'string' || b.session.length < 32) return null;
      const row = await first('SELECT * FROM sessions WHERE token_hash=?', await sha256Hex(b.session));
      if (!row || Date.now() > row.expires_at) return null;
      await run('UPDATE sessions SET last_seen=? WHERE token_hash=?', Date.now(), row.token_hash);
      return row;
    }
    if (path === '/auth/request') {
      if (!validEmail(b.email)) return bare(400);
      if (!rateOk(`auth:${ip}`, 5, 3600000) || !rateOk(`authmail:${b.email.toLowerCase()}`, 3, 3600000))
        return reply({ error: 'rate_limited' }, 429);
      if (!emailProvider(env)) return reply({ error: 'email_not_configured' }, 503);
      const email = b.email.toLowerCase();
      const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, '0');
      const magic = randomHex(32);
      const emailHash = await cipher.hash(email);
      await run(`INSERT INTO auth_codes(email_hash,code_hash,token_hash,attempts,expires_at,created)
        VALUES(?,?,?,0,?,?) ON CONFLICT(email_hash) DO UPDATE SET code_hash=excluded.code_hash,
        token_hash=excluded.token_hash, attempts=0, expires_at=excluded.expires_at, created=excluded.created`,
        emailHash, await cipher.hash(`${email}:${code}`), await sha256Hex(magic),
        Date.now() + 10 * 60000, Date.now());
      const link = `${origin}/?km_login=${magic}`;
      try {
        await sendEmail(env, fetchImpl, { to: email,
          subject: 'Kundali Masi login code',
          text: `Your login code is ${code} (valid 10 minutes).\n\nOr tap this one-time login link:\n${link}\n\nIf you did not ask, ignore this email.` });
      } catch (e) { log('auth_email_failed', null); return reply({ error: 'email_send_failed' }, 502); }
      return reply({ accepted: true }, 202);
    }
    if (path === '/auth/verify') {
      let emailHash = null, email = null;
      if (typeof b.token === 'string' && b.token.length >= 32) {
        const row = await first('SELECT * FROM auth_codes WHERE token_hash=?', await sha256Hex(b.token));
        if (!row || Date.now() > row.expires_at) return bare(403);
        emailHash = row.email_hash;
        await run('DELETE FROM auth_codes WHERE email_hash=?', emailHash);
        // email plaintext is not stored in auth_codes; recover from a paid sale if any,
        // otherwise session still works for reports bought later with same email_hash.
        const sale = await first('SELECT info_enc FROM sales WHERE email_hash=? ORDER BY created DESC LIMIT 1', emailHash);
        if (sale) { try { email = (await infoOf(sale)).email || null; } catch {} }
      } else if (validEmail(b.email) && typeof b.code === 'string' && /^\d{6}$/.test(b.code)) {
        email = b.email.toLowerCase();
        emailHash = await cipher.hash(email);
        const row = await first('SELECT * FROM auth_codes WHERE email_hash=?', emailHash);
        if (!row || Date.now() > row.expires_at || row.attempts >= 5) return bare(403);
        if (!timingEqHex(await cipher.hash(`${email}:${b.code}`), row.code_hash)) {
          await run('UPDATE auth_codes SET attempts=attempts+1 WHERE email_hash=?', emailHash);
          return bare(403);
        }
        await run('DELETE FROM auth_codes WHERE email_hash=?', emailHash);
      } else return bare(400);
      const session = randomHex(32);
      const expires = Date.now() + 90 * 864e5;
      await run('INSERT INTO sessions(token_hash,email_hash,email_enc,expires_at,created,last_seen) VALUES(?,?,?,?,?,?)',
        await sha256Hex(session), emailHash, email ? await cipher.enc(email) : null, expires, Date.now(), Date.now());
      return reply({ session, email, expiresAt: expires });
    }
    if (path === '/auth/logout') {
      if (typeof b.session === 'string')
        await run('DELETE FROM sessions WHERE token_hash=?', await sha256Hex(b.session));
      return reply({ ok: true });
    }
    if (path === '/account/reports') {
      const sess = await sessionAuth();
      if (!sess) return bare(403);
      const { results } = await db.prepare(
        `SELECT id,product,amount,status,paid_at,created FROM sales
         WHERE email_hash=? AND paid IS NOT NULL ORDER BY paid_at DESC LIMIT 100`)
        .bind(sess.email_hash).all();
      return reply({ reports: (results || []).map((r) => ({
        orderId: r.id, product: r.product,
        name: (items[r.product] || [r.product])[0],
        amountINR: r.amount / 100, status: r.status,
        paidAt: r.paid_at, created: r.created })) });
    }
    if (path === '/account/report') {
      const sess = await sessionAuth();
      if (!sess || typeof b.orderId !== 'string') return bare(403);
      const row = await first('SELECT * FROM sales WHERE id=? AND email_hash=?', b.orderId, sess.email_hash);
      if (!row || !row.paid) return bare(403);
      const { state } = await settle(row); // refund re-checked, no download expiry for account
      if (state === 'paid') {
        const info = await infoOf(row);
        return reply({ status: 'paid', product: row.product, orderId: row.id,
          name: (items[row.product] || [row.product])[0],
          en: build(info), hi: build(info, true) });
      }
      if (state === 'pending') return reply({ status: 'pending', retryAfterSeconds: 5 }, 202);
      if (state === 'refunded') return reply({ status: 'refunded' }, 410);
      return reply({ status: state }, 409);
    }

    return bare(404);
  } catch (e) {
    console.error(JSON.stringify({ event: 'error', path, message: String((e && e.message) || e) }));
    return json({ error: 'Please retry. Do not pay again.' }, 503,
      { 'access-control-allow-origin': origin || '', vary: 'Origin' });
  }
}

function configError(env) {
  const wantLive = env.ALLOW_LIVE === 'yes';
  if (!env.DB) return 'D1 binding DB missing';
  if (!env.RAZORPAY_KEY_SECRET || !/^https:\/\//.test(env.SITE_ORIGIN || '') ||
      !(env.RAZORPAY_KEY_ID || '').startsWith(wantLive ? 'rzp_live_' : 'rzp_test_')) {
    return 'Check SITE_ORIGIN (https), RAZORPAY_KEY_ID/SECRET, ALLOW_LIVE';
  }
  if (wantLive && (!env.DATA_ENCRYPTION_KEY || !env.RAZORPAY_WEBHOOK_SECRET)) {
    return 'Live mode requires DATA_ENCRYPTION_KEY and RAZORPAY_WEBHOOK_SECRET';
  }
  return null;
}

export default {
  async fetch(request, env) {
    const err = configError(env);
    if (err) {
      console.error(JSON.stringify({ event: 'config_error', message: err }));
      return json({ error: 'server_not_configured' }, 503);
    }
    return handle(request, env);
  },
};
