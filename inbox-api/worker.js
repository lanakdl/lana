/* Lana Inbox: one place for LINE OA, Facebook Messenger, Instagram DM and WhatsApp chats of the shop.
   Cloudflare Worker + D1 (binding DB). Secrets (Cloudflare → Worker → Settings → Variables, type Secret):
   INBOX_KEY          password the Inbox app uses
   REVIEW_KEY         optional: a separate code for Meta's app reviewers (sees only recent Facebook / Instagram chats)
   LINE_SECRET, LINE_TOKEN          LINE OA Messaging API (channel secret, long-lived token)      — optional
   META_APP_SECRET, META_VERIFY     Meta app secret, and any word used when setting the webhook     — for FB / IG / WhatsApp
   META_PAGE_TOKEN                  Page access token of the shop's Facebook Page (also sends Instagram DMs)
   WA_TOKEN, WA_PHONE_ID            WhatsApp Cloud API token and phone number id                    — optional
   Only the pages / numbers connected to THIS Meta app reach here, so the clinic's chats never mix in. */

const GRAPH = 'https://graph.facebook.com/v20.0';
const DAY = 24 * 3600 * 1000;
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' };
const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, CORS) });

async function hmac(key, body, enc) {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(body)));
  if (enc === 'hex') return Array.from(sig).map(b => b.toString(16).padStart(2, '0')).join('');
  let s = ''; sig.forEach(b => { s += String.fromCharCode(b); }); return btoa(s);
}
function same(a, b) { a = String(a || ''); b = String(b || ''); if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; }

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS contacts (id TEXT PRIMARY KEY, channel TEXT, name TEXT, pic TEXT, last_in_at INTEGER DEFAULT 0, last_at INTEGER DEFAULT 0, last_text TEXT, unread INTEGER DEFAULT 0, tag TEXT DEFAULT '', reply_token TEXT, reply_at INTEGER DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS msgs (id INTEGER PRIMARY KEY AUTOINCREMENT, c TEXT, dir TEXT, kind TEXT, text TEXT, media TEXT, by TEXT, at INTEGER, ext TEXT)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS msgs_ext ON msgs (ext)`,
  `CREATE INDEX IF NOT EXISTS msgs_c ON msgs (c, id)`,
  `CREATE TABLE IF NOT EXISTS replies (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, text TEXT, ord INTEGER DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS files (id TEXT PRIMARY KEY, mime TEXT, data BLOB, at INTEGER)`,
  `CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)`,
  `CREATE TABLE IF NOT EXISTS push_subs (endpoint TEXT PRIMARY KEY, sub TEXT, by TEXT, at INTEGER)`
];
let ready = false;   /* new tables appear by themselves after an update, no need to open /setup again */
async function ensure(env) { if (!ready) { await setup(env); ready = true; } }
async function setup(env) { for (const s of SCHEMA) await env.DB.prepare(s).run(); }
/* a version stamp that changes whenever any chat changes: apps that poll ask "anything new since v?" and get a
   one-row answer when nothing moved, instead of re-reading every chat every few seconds */
async function bump(env) { await env.DB.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('ver', ?)").bind(Date.now() + '.' + Math.random().toString(36).slice(2, 7)).run(); }
async function ver(env) { const r = await env.DB.prepare("SELECT v FROM meta WHERE k = 'ver'").first(); return r ? String(r.v) : '0'; }

/* ---------- WhatsApp health, every hour (cron) ----------
   WhatsApp has no way to fetch missed messages later: they only come by webhook. So once an hour check that the
   WhatsApp account still sends its webhooks to this app, re-subscribe it if not, and keep the result for the alert */
async function waHealth(env) {
  if (!env.WA_TOKEN || !env.WA_PHONE_ID) return null;
  const h = { Authorization: 'Bearer ' + env.WA_TOKEN }, out = { at: Date.now(), ok: true, fixed: false, problem: '' };
  try {
    let waba = env.WA_WABA_ID || '';
    if (!waba) {
      const sc = await (await fetch(GRAPH + '/debug_token?input_token=' + env.WA_TOKEN, { headers: h })).json();
      const g = ((sc.data || {}).granular_scopes || []).find(x => x.scope === 'whatsapp_business_management') || {};
      waba = String((g.target_ids || [])[0] || '1779245583165229');   /* the token's scopes may not list the WhatsApp account: its id is kept here */
      if (sc.data && sc.data.is_valid === false) { out.ok = false; out.problem = 'token'; }
    }
    if (waba) {
      const mine = String(env.META_APP_ID || '1864502508332686');
      const subs = await (await fetch(GRAPH + '/' + waba + '/subscribed_apps', { headers: h })).json();
      const on = (subs.data || []).some(a => String((a.whatsapp_business_api_data || a).id || '') === mine);
      if (subs.error) { out.ok = false; out.problem = 'token'; }
      else if (!on) {
        const r = await (await fetch(GRAPH + '/' + waba + '/subscribed_apps', { method: 'POST', headers: h })).json();
        out.fixed = !!(r && r.success); if (!out.fixed) { out.ok = false; out.problem = 'subscribe'; }
      }
    }
    const ph = await (await fetch(GRAPH + '/' + env.WA_PHONE_ID + '?fields=status,quality_rating', { headers: h })).json();
    if (ph.error) { out.ok = false; out.problem = out.problem || 'token'; }
    else if (ph.status && !/CONNECTED/i.test(ph.status)) { out.ok = false; out.problem = 'phone_' + String(ph.status).toLowerCase(); }
  } catch (e) { out.ok = false; out.problem = 'net'; }
  await env.DB.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('wa_health', ?)").bind(JSON.stringify(out)).run();
  return out;
}
async function metaJSON(env, k) { const r = await env.DB.prepare('SELECT v FROM meta WHERE k = ?').bind(k).first(); try { return r ? JSON.parse(r.v) : null; } catch (e) { return null; } }

/* ---------- store ---------- */
async function contact(env, id) { return env.DB.prepare('SELECT * FROM contacts WHERE id = ?').bind(id).first(); }
/* ---------- phone alerts (Web Push: iPhone added to Home Screen, Android Chrome, computers) ----------
   The push carries no text: the phone wakes up, asks /api/alert what is new (with the staff key it keeps), and shows it.
   The signing key (VAPID) is made here once and kept in D1, so no secret has to be typed anywhere. */
let PUSH_CTX = null;
const b64u = b => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
async function vapid(env) {
  let v = await metaJSON(env, 'vapid');
  if (!v) {
    const k = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    v = { priv: await crypto.subtle.exportKey('jwk', k.privateKey), pub: b64u(await crypto.subtle.exportKey('raw', k.publicKey)) };
    await env.DB.prepare("INSERT OR IGNORE INTO meta (k, v) VALUES ('vapid', ?)").bind(JSON.stringify(v)).run();
    v = await metaJSON(env, 'vapid');
  }
  return v;
}
async function pushOne(env, v, key, sub) {
  const aud = new URL(sub.endpoint).origin, enc = o => b64u(new TextEncoder().encode(JSON.stringify(o)));
  const head = enc({ typ: 'JWT', alg: 'ES256' }) + '.' + enc({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: 'mailto:kandarlinclinic@gmail.com' });
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(head));
  const r = await fetch(sub.endpoint, { method: 'POST', headers: { Authorization: 'vapid t=' + head + '.' + b64u(sig) + ', k=' + v.pub, TTL: '3600', Urgency: 'high', 'Content-Length': '0' } });
  if (r.status === 404 || r.status === 410) await env.DB.prepare('DELETE FROM push_subs WHERE endpoint = ?').bind(sub.endpoint).run();
  return r.status;
}
async function pushAll(env, kind) {
  const subs = (await env.DB.prepare('SELECT sub FROM push_subs').all()).results || [];
  await env.DB.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('alert', ?)").bind(JSON.stringify({ kind, at: Date.now() })).run();
  if (!subs.length) return 0;
  const v = await vapid(env), key = await crypto.subtle.importKey('jwk', v.priv, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const out = await Promise.all(subs.map(x => { try { return pushOne(env, v, key, JSON.parse(x.sub)).catch(() => 0); } catch (e) { return 0; } }));
  return out.filter(s => s >= 200 && s < 300).length;
}
function alertNew(env) {   /* a customer wrote: wake the phones (at most once every 10 s, so a burst of messages is one alert) */
  const job = (async () => {
    const last = await metaJSON(env, 'alert');
    if (last && last.kind === 'new' && Date.now() - last.at < 10000) return;
    await pushAll(env, 'new');
  })().catch(() => {});
  if (PUSH_CTX) PUSH_CTX.waitUntil(job);
  return job;
}
async function hourlyNag(env) {   /* every hour 09:00–21:59 Thai time: chats nobody has opened yet */
  const h = new Date(Date.now() + 7 * 3600e3).getUTCHours();
  if (h < 9 || h > 21) return;
  const r = await env.DB.prepare('SELECT COUNT(CASE WHEN unread > 0 THEN 1 END) AS t FROM contacts').first();
  if (r && r.t > 0) await pushAll(env, 'remind');
}
async function saveIn(env, c, ch, m, profile) {
  /* returns false when this message was already stored (webhook retries) */
  if (m.ext && await env.DB.prepare('SELECT id FROM msgs WHERE ext = ?').bind(m.ext).first()) return false;
  const old = await contact(env, c);
  /* two webhooks for a brand-new sender can land at the same moment: the second insert then fails, so it updates instead
     (a failed webhook made Meta resend it hours or days later). A message that arrives late never moves the chat back in time */
  const upd = () => env.DB.prepare('UPDATE contacts SET last_in_at = MAX(last_in_at, ?), last_at = MAX(last_at, ?), last_text = CASE WHEN ? >= last_at THEN ? ELSE last_text END, unread = unread + 1, reply_token = COALESCE(?, reply_token), reply_at = CASE WHEN ? IS NULL THEN reply_at ELSE ? END WHERE id = ?')
    .bind(m.at, m.at, m.at, preview(m), m.reply || null, m.reply || null, m.at, c).run();
  if (!old) {
    const p = profile ? await profile().catch(() => ({})) : {};
    try {
      await env.DB.prepare('INSERT INTO contacts (id, channel, name, pic, last_in_at, last_at, last_text, unread, reply_token, reply_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)')
        .bind(c, ch, p.name || c.split(':')[1].slice(-6), p.pic || '', m.at, m.at, preview(m), m.reply || null, m.reply ? m.at : 0).run();
    } catch (e) { if (!/UNIQUE|constraint/i.test(String(e && e.message))) throw e; await upd(); }
  } else await upd();
  await env.DB.prepare('INSERT INTO msgs (c, dir, kind, text, media, by, at, ext) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(c, 'in', m.kind, m.text || '', m.media || '', '', m.at, m.ext || null).run();
  await bump(env);
  /* the platform handed this message over late (WhatsApp once took 3 days): note it so the owner's LINE alert says so */
  const lateMin = Math.round((Date.now() - (+m.at || Date.now())) / 60000);
  if (lateMin > 60) await env.DB.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('late', ?)").bind(JSON.stringify({ at: Date.now(), ch, min: lateMin })).run();
  if (lateMin < 30) alertNew(env);   /* old messages handed over late don't ring the phones */
  return true;
}
function preview(m) { return m.kind === 'text' ? String(m.text || '').slice(0, 80) : m.kind === 'image' ? '📷 รูปภาพ' : m.kind === 'sticker' ? '😊 สติกเกอร์' : '📎 ' + m.kind; }
async function saveOut(env, c, text, by, ext, kind, media) {
  const at = Date.now();
  kind = kind || 'text';
  await env.DB.prepare('INSERT INTO msgs (c, dir, kind, text, media, by, at, ext) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(c, 'out', kind, text || '', media || '', by || '', at, ext || null).run();
  await env.DB.prepare('UPDATE contacts SET last_at = ?, last_text = ?, unread = 0 WHERE id = ?').bind(at, kind === 'image' ? '📷 รูปภาพ' : text.slice(0, 80), c).run();
  await bump(env);
}

/* ---------- LINE ---------- */
async function lineHook(req, env, ctx) {
  const body = await req.text();
  if (!env.LINE_SECRET || !same(req.headers.get('x-line-signature'), await hmac(env.LINE_SECRET, body))) return new Response('bad signature', { status: 401 });
  const evs = (JSON.parse(body || '{}').events || []).filter(e => e.type === 'message' && e.source && e.source.userId);
  await (async () => {   /* stored before answering: LINE waits a few seconds, and D1 is quick */
    for (const e of evs) {
      const u = e.source.userId, msg = e.message || {}, kind = msg.type === 'text' ? 'text' : msg.type;
      await saveIn(env, 'line:' + u, 'line', { kind, text: msg.text || '', media: kind === 'image' || kind === 'video' || kind === 'audio' || kind === 'file' ? 'line:' + msg.id : '', at: e.timestamp || Date.now(), ext: 'line:' + msg.id, reply: e.replyToken },
        async () => { const r = await fetch('https://api.line.me/v2/bot/profile/' + u, { headers: { Authorization: 'Bearer ' + env.LINE_TOKEN } }); const p = await r.json(); return { name: p.displayName, pic: p.pictureUrl }; });
    }
  })();
  return new Response('ok');
}
async function lineSend(env, k, text, img, msg, allowPaid) {
  /* free: the reply token LINE gives with each guest message (good for 1 min for sure, up to ~20 min, once).
     After that a push costs one of the monthly 300 messages, so we only push when staff choose to (allowPaid);
     otherwise staff reply by hand in LINE OA chat, which is free */
  const messages = msg ? [msg] : img ? [{ type: 'image', originalContentUrl: img, previewImageUrl: img }] : [{ type: 'text', text }];
  const H = { Authorization: 'Bearer ' + env.LINE_TOKEN, 'Content-Type': 'application/json' };
  if (k.reply_token && Date.now() - (+k.reply_at || 0) < 20 * 60 * 1000) {
    const r = await fetch('https://api.line.me/v2/bot/message/reply', { method: 'POST', headers: H, body: JSON.stringify({ replyToken: k.reply_token, messages }) });
    await env.DB.prepare('UPDATE contacts SET reply_token = NULL WHERE id = ?').bind(k.id).run();
    if (r.ok) return { paid: false };
  }
  if (!allowPaid) throw new Error('LINE_MANUAL');
  const r = await fetch('https://api.line.me/v2/bot/message/push', { method: 'POST', headers: H, body: JSON.stringify({ to: k.id.slice(5), messages }) });
  if (!r.ok) { const t = await r.text(); throw new Error(/limit/i.test(t) ? 'LINE_QUOTA' : 'SEND_FAILED'); }
  return { paid: true };
}
/* link to this guest's chat in LINE OA Manager (chat.line.biz), where typing a reply by hand is free */
async function lineChatUrl(env, k) {
  let bot = await metaJSON(env, 'linebot');
  if (!bot) { try { const b = await (await fetch('https://api.line.me/v2/bot/info', { headers: { Authorization: 'Bearer ' + env.LINE_TOKEN } })).json(); if (b.userId) { bot = { id: b.userId }; await env.DB.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('linebot', ?)").bind(JSON.stringify(bot)).run(); } } catch (e) {} }
  return bot && bot.id ? 'https://chat.line.biz/' + bot.id + '/chat/' + k.id.slice(5) : 'https://chat.line.biz/';
}

/* ---------- Meta: Messenger, Instagram, WhatsApp ---------- */
async function metaHook(req, env, ctx) {
  const url = new URL(req.url);
  if (req.method === 'GET') {
    if (url.searchParams.get('hub.mode') === 'subscribe' && env.META_VERIFY && url.searchParams.get('hub.verify_token') === env.META_VERIFY) return new Response(url.searchParams.get('hub.challenge') || '');
    return new Response('forbidden', { status: 403 });
  }
  const body = await req.text();
  if (!env.META_APP_SECRET || !same(req.headers.get('x-hub-signature-256'), 'sha256=' + await hmac(env.META_APP_SECRET, body, 'hex'))) return new Response('bad signature', { status: 401 });
  const o = JSON.parse(body || '{}');
  ctx.waitUntil((async () => {
    if (o.object === 'whatsapp_business_account') {
      for (const en of o.entry || []) for (const ch of en.changes || []) {
        /* customers who set a WhatsApp username hide their phone number: then only their business-scoped ID (user_id, e.g. "TH.123…") comes */
        const v = ch.value || {}, names = {}, uids = {}; (v.contacts || []).forEach(x => { const nm = (x.profile && (x.profile.name || x.profile.username)) || x.username; if (x.wa_id) names[x.wa_id] = nm; if (x.user_id) { names[x.user_id] = nm; if (x.wa_id) uids[x.wa_id] = x.user_id; } });
        for (const m of v.messages || []) {
          const kind = m.type === 'text' ? 'text' : m.type;
          const who = m.from || m.from_user_id || m.user_id || ((v.contacts || [])[0] || {}).user_id || ((v.contacts || [])[0] || {}).wa_id;
          if (!who) continue;
          m.from = who;
          await saveIn(env, 'wa:' + m.from, 'wa', { kind, text: m.text ? m.text.body : (m[m.type] && m[m.type].caption) || '', media: m[m.type] && m[m.type].id ? 'wa:' + m[m.type].id : '', at: (+m.timestamp || Date.now() / 1000) * 1000, ext: 'wa:' + m.id }, async () => ({ name: names[m.from] || '+' + m.from }));
        }
      }
      return;
    }
    const ch = o.object === 'instagram' ? 'ig' : 'fb';
    for (const en of o.entry || []) for (const e of en.messaging || []) {
      const m = e.message; if (!m) continue;
      if (m.is_echo) {
        /* a reply the shop sent: from this app it is already stored; from the Page inbox / Business Suite / Instagram app
           it is stored here too, and the chat counts as answered (no more unread badge or LINE reminder) */
        if (String(m.app_id || '') === String(env.META_APP_ID || '1864502508332686')) continue;
        const c = ch + ':' + (e.recipient && e.recipient.id), ext = ch + ':' + m.mid;
        if (!await contact(env, c) || await env.DB.prepare('SELECT id FROM msgs WHERE ext = ?').bind(ext).first()) continue;
        const att = (m.attachments || [])[0], isImg = !m.text && att && att.type === 'image';
        await saveOut(env, c, m.text || (isImg ? '' : '📎 ไฟล์'), ch === 'ig' ? 'ตอบจาก Instagram' : 'ตอบจากเพจ', ext, isImg ? 'image' : 'text', isImg ? att.payload.url : '');
        continue;
      }
      const who = e.sender.id, att = (m.attachments || [])[0], kind = m.text ? 'text' : att ? (att.type === 'image' ? 'image' : att.type || 'file') : 'text';
      await saveIn(env, ch + ':' + who, ch, { kind, text: m.text || '', media: att && att.payload && att.payload.url || '', at: e.timestamp || Date.now(), ext: ch + ':' + m.mid },
        () => metaProfile(env, ch, who));
      /* a chat saved before we could read the guest's name (only digits): try again now */
      const kk = await contact(env, ch + ':' + who);
      if (kk && /^\d+$/.test(String(kk.name || ''))) { const p = await metaProfile(env, ch, who).catch(() => ({})); if (p.name) await env.DB.prepare('UPDATE contacts SET name = ?, pic = CASE WHEN ? != \'\' THEN ? ELSE pic END WHERE id = ?').bind(p.name, p.pic || '', p.pic || '', kk.id).run(); }
    }
  })());
  return new Response('EVENT_RECEIVED');
}
/* the guest's name: the profile call first; if Meta won't give it (needs extra approval), the name on the conversation itself */
async function metaProfile(env, ch, who) {
  const tok = encodeURIComponent(env.META_PAGE_TOKEN || ''), out = { name: '', pic: '', err: '' };
  try {
    const f = ch === 'ig' ? 'name,username,profile_pic' : 'first_name,last_name,profile_pic';
    const p = await (await fetch(GRAPH + '/' + who + '?fields=' + f + '&access_token=' + tok)).json();
    out.name = ch === 'ig' ? (p.name || p.username || '') : ([p.first_name, p.last_name].filter(Boolean).join(' ') || p.name || ''); out.pic = p.profile_pic || '';
    if (p.error) out.err = 'profile: ' + String(p.error.message || '').slice(0, 90);
  } catch (e) { out.err = 'profile: ' + e.message; }
  if (!out.name) try {
    const c = await (await fetch(GRAPH + '/me/conversations?user_id=' + encodeURIComponent(who) + (ch === 'ig' ? '&platform=instagram' : '') + '&fields=participants&access_token=' + tok)).json();
    const ps = (((c.data || [])[0] || {}).participants || {}).data || [];
    const g = ps.filter(x => String(x.id) === String(who))[0] || ps.filter(x => x.name || x.username)[0];
    if (g) out.name = g.name || g.username || '';
    if (c.error) out.err += ' | conv: ' + String(c.error.message || '').slice(0, 90);
  } catch (e) { out.err += ' | conv: ' + e.message; }
  return out;
}
async function metaSend(env, k, text, img) {
  /* Meta lets a business answer freely for 24 h after the guest's last message */
  if (Date.now() - (+k.last_in_at || 0) > DAY) throw new Error('WINDOW_24H');
  const id = k.id.split(':')[1];
  if (k.channel === 'wa') {
    if (!id || id === 'undefined') throw new Error('WA_NO_ID');   /* chat saved before usernames were handled: no address to reply to */
    const r = await fetch(GRAPH + '/' + env.WA_PHONE_ID + '/messages', { method: 'POST', headers: { Authorization: 'Bearer ' + env.WA_TOKEN, 'Content-Type': 'application/json' }, body: JSON.stringify(Object.assign({ messaging_product: 'whatsapp' }, /^\d+$/.test(id) ? { to: id } : { recipient: id }, img ? { type: 'image', image: { link: img } } : { type: 'text', text: { body: text } })) });   /* digits = phone number; "TH.123…" = username customer (send to "recipient") */
    if (!r.ok) { let d = ''; try { d = ((await r.json()).error || {}).message || ''; } catch (e) {} throw new Error('WA_SEND ' + d.slice(0, 80)); } const j = await r.json(); return { ext: 'wa:' + ((j.messages || [])[0] || {}).id };
  }
  const r = await fetch(GRAPH + '/me/messages?access_token=' + encodeURIComponent(env.META_PAGE_TOKEN || ''), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ recipient: { id }, messaging_type: 'RESPONSE', message: img ? { attachment: { type: 'image', payload: { url: img, is_reusable: true } } } : { text } }) });
  if (!r.ok) throw new Error('SEND_FAILED'); const j = await r.json(); return { ext: k.channel + ':' + j.message_id };
}

/* ---------- the app's API ---------- */
async function api(req, env, url) {
  /* the app sends the password URL-encoded, so a Thai password fits in the header */
  let key = (req.headers.get('Authorization') || '').replace(/^Bearer /, '');
  try { key = decodeURIComponent(key); } catch (e) {}
  key = key || url.searchParams.get('k') || '';
  /* REVIEW_KEY: a separate code for Meta's app reviewers. It sees only Facebook / Instagram chats with a message
     in the last 7 days (their own test chats), never LINE or WhatsApp customers, and can't change settings */
  /* The public review page (/inbox/?review) sends the key 'review' and needs no code. It sees only Facebook / Instagram
     chats whose sender typed "META REVIEW" (the reviewer's own test chat), never a real customer */
  const staff = !!env.INBOX_KEY && same(key, env.INBOX_KEY), open = !staff && key === 'review',
    review = open || (!staff && !!env.REVIEW_KEY && same(key, env.REVIEW_KEY));
  if (!staff && !review) return json({ ok: false, error: 'BAD_KEY' }, 401);
  const p = url.pathname, body = req.method === 'POST' ? await req.json().catch(() => ({})) : {};
  const REVIEW_SQL = open ? "channel IN ('fb','ig') AND id IN (SELECT c FROM msgs WHERE dir = 'in' AND UPPER(text) LIKE '%META REVIEW%')"
    : "channel IN ('fb','ig') AND last_in_at > " + (Date.now() - 7 * DAY);
  if (review) {
    if (!/^\/api\/(threads|msgs|unread|read|send|sendimg|replies)$/.test(p) || (p === '/api/replies' && req.method === 'POST')) return json({ ok: false, error: 'NOT_FOR_REVIEW' }, 403);
    const c = String(body.c || url.searchParams.get('c') || '');
    if (c && !await env.DB.prepare('SELECT id FROM contacts WHERE id = ? AND ' + REVIEW_SQL).bind(c).first()) return json({ ok: false, error: 'NOT_FOUND' }, 404);
  }
  if (p === '/api/threads') {
    const v = await ver(env), was = url.searchParams.get('v');
    if (was && was === v) return json({ ok: true, same: true, v, now: Date.now() });
    const r = await env.DB.prepare('SELECT id, channel, name, pic, last_at, last_in_at, last_text, unread, tag FROM contacts' + (review ? ' WHERE ' + REVIEW_SQL : '') + ' ORDER BY last_at DESC LIMIT 300').all();
    return json({ ok: true, threads: r.results, v, now: Date.now() });
  }
  if (p === '/api/msgs') {
    const c = url.searchParams.get('c') || '', after = +url.searchParams.get('after') || 0;
    const r = await env.DB.prepare('SELECT id, dir, kind, text, media, by, at FROM msgs WHERE c = ? AND id > ? ORDER BY id DESC LIMIT 200').bind(c, after).all();
    return json({ ok: true, msgs: r.results.reverse() });
  }
  if (p === '/api/unread') {   /* the kiosk's chat badge */
    const v = await ver(env), was = url.searchParams.get('v');
    if (was && was === v) return json({ ok: true, same: true, v });
    const r = await env.DB.prepare('SELECT COALESCE(SUM(unread), 0) AS n, COUNT(CASE WHEN unread > 0 THEN 1 END) AS t FROM contacts' + (review ? ' WHERE ' + REVIEW_SQL : '')).first();
    return json({ ok: true, unread: r.n, threads: r.t, v });
  }
  if (p === '/api/alert') {   /* what the phone shows when a push (or the Android app's check) wakes it */
    const last = (await metaJSON(env, 'alert')) || {};
    const c = await env.DB.prepare('SELECT COUNT(CASE WHEN unread > 0 THEN 1 END) AS t FROM contacts' + (review ? ' WHERE ' + REVIEW_SQL : '')).first();
    const top = await env.DB.prepare('SELECT id, channel, name, last_text, last_in_at FROM contacts WHERE unread > 0' + (review ? ' AND ' + REVIEW_SQL : '') + ' ORDER BY last_in_at DESC LIMIT 1').first();
    return json({ ok: true, kind: last.kind || 'new', at: last.at || 0, threads: c.t, top: top || null });
  }
  if (p === '/api/push-key') return json({ ok: true, key: (await vapid(env)).pub });
  if (p === '/api/push-sub') {
    const sub = body.sub || {};
    if (!/^https:\/\//.test(String(sub.endpoint || ''))) return json({ ok: false, error: 'BAD_SUB' });
    await env.DB.prepare('INSERT OR REPLACE INTO push_subs (endpoint, sub, by, at) VALUES (?, ?, ?, ?)').bind(sub.endpoint, JSON.stringify(sub), String(body.by || '').slice(0, 40), Date.now()).run();
    return json({ ok: true });
  }
  if (p === '/api/push-test') return json({ ok: true, sent: await pushAll(env, 'test') });
  if (p === '/api/replies') {   /* saved replies, shared by every device */
    if (req.method === 'POST') {
      if (Array.isArray(body.seed)) {   /* first-time defaults from the app, only once */
        const done = await env.DB.prepare("SELECT v FROM meta WHERE k = 'seeded'").first();
        if (!done) {
          let i = 0; for (const x of body.seed.slice(0, 20)) await env.DB.prepare('INSERT INTO replies (title, text, ord) VALUES (?, ?, ?)').bind(String(x.title || '').slice(0, 30), String(x.text || '').slice(0, 2000), i++).run();
          await env.DB.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('seeded', '1')").run();
        }
      } else if (body.del) await env.DB.prepare('DELETE FROM replies WHERE id = ?').bind(+body.del).run();
      else if (body.move) {   /* {move: id, dir: -1 | 1} */
        const all = (await env.DB.prepare('SELECT id FROM replies ORDER BY ord, id').all()).results.map(x => x.id);
        const i = all.indexOf(+body.move), j = i + (+body.dir || 0);
        if (i >= 0 && j >= 0 && j < all.length) { [all[i], all[j]] = [all[j], all[i]]; for (let n = 0; n < all.length; n++) await env.DB.prepare('UPDATE replies SET ord = ? WHERE id = ?').bind(n, all[n]).run(); }
      } else {
        const title = String(body.title || '').trim().slice(0, 30), text = String(body.text || '').trim().slice(0, 2000);
        if (!title || !text) return json({ ok: false, error: 'BAD_FORM' });
        if (body.id) await env.DB.prepare('UPDATE replies SET title = ?, text = ? WHERE id = ?').bind(title, text, +body.id).run();
        else { const m = await env.DB.prepare('SELECT COALESCE(MAX(ord), -1) + 1 AS o FROM replies').first(); await env.DB.prepare('INSERT INTO replies (title, text, ord) VALUES (?, ?, ?)').bind(title, text, m.o).run(); }
      }
    }
    const r = await env.DB.prepare('SELECT id, title, text FROM replies ORDER BY ord, id').all();
    const seeded = !!(await env.DB.prepare("SELECT v FROM meta WHERE k = 'seeded'").first());
    return json({ ok: true, replies: r.results, seeded });
  }
  if (p === '/api/sendimg') {   /* a picture from the shop: kept here so LINE / Meta can fetch it by link */
    const k = await contact(env, String(body.c || ''));
    const mime = /^image\/(jpeg|png)$/.test(body.mime) ? body.mime : '';
    let bytes = null; try { bytes = Uint8Array.from(atob(String(body.data || '')), ch => ch.charCodeAt(0)); } catch (e) {}
    if (!k || !mime || !bytes || !bytes.length) return json({ ok: false, error: 'BAD_FORM' });
    if (bytes.length > 1900000) return json({ ok: false, error: 'IMG_BIG' });
    const id = Array.from(crypto.getRandomValues(new Uint8Array(16))).map(b => b.toString(16).padStart(2, '0')).join('');
    await env.DB.prepare('INSERT INTO files (id, mime, data, at) VALUES (?, ?, ?, ?)').bind(id, mime, bytes, Date.now()).run();
    const link = url.origin + '/f/' + id + (mime === 'image/png' ? '.png' : '.jpg');
    try {
      const r = k.channel === 'line' ? await lineSend(env, k, '', link, null, !!body.paid) : await metaSend(env, k, '', link);
      await saveOut(env, k.id, '', String(body.by || '').slice(0, 30), r.ext, 'image', link);
      return json({ ok: true, paid: !!r.paid });
    } catch (e) { return json(e.message === 'LINE_MANUAL' ? { ok: false, error: e.message, chat: await lineChatUrl(env, k) } : { ok: false, error: e.message }); }
  }
  if (p === '/api/coupons') {   /* the LINE OA's coupons (made in LINE OA Manager), to send one in a LINE chat */
    if (!env.LINE_TOKEN) return json({ ok: false, error: 'NO_LINE' });
    const r = await fetch('https://api.line.me/v2/bot/coupon?limit=100', { headers: { Authorization: 'Bearer ' + env.LINE_TOKEN } });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) return json({ ok: false, error: 'LINE_COUPON', detail: String(j.message || r.status).slice(0, 120) });
    const items = (j.items || []).filter(x => !x.status || /RUNNING|ACTIVE|PUBLISH|VALID/i.test(String(x.status)));
    return json({ ok: true, coupons: items.map(x => ({ id: x.couponId, title: x.title || '', status: x.status || '' })) });
  }
  if (p === '/api/sendcoupon') {
    const k = await contact(env, String(body.c || '')), id = String(body.couponId || '').slice(0, 80), title = String(body.title || '').slice(0, 100);
    if (!k || k.channel !== 'line' || !id) return json({ ok: false, error: 'BAD_FORM' });
    try {
      const r = await lineSend(env, k, '', '', { type: 'coupon', couponId: id }, !!body.paid);
      await saveOut(env, k.id, '🎟️ คูปอง: ' + (title || id), String(body.by || '').slice(0, 30), r.ext, 'text', '');
      return json({ ok: true, paid: !!r.paid });
    } catch (e) { return json(e.message === 'LINE_MANUAL' ? { ok: false, error: e.message, chat: await lineChatUrl(env, k) } : { ok: false, error: e.message }); }
  }
  if (p === '/api/meta-names') {   /* fill in Facebook / IG names that were saved as digits; also tells whether Meta answers */
    const rs = (await env.DB.prepare("SELECT id, channel, name FROM contacts WHERE channel IN ('fb','ig') ORDER BY last_at DESC LIMIT 60").all()).results || [];
    const out = [];
    for (const k of rs) {
      if (!/^\d+$/.test(String(k.name || ''))) continue;
      const pr = await metaProfile(env, k.channel, k.id.split(':')[1]);
      if (pr.name) await env.DB.prepare('UPDATE contacts SET name = ?, pic = CASE WHEN ? != \'\' THEN ? ELSE pic END WHERE id = ?').bind(pr.name, pr.pic || '', pr.pic || '', k.id).run();
      out.push({ c: k.channel + ':' + k.name, got: pr.name ? 'yes' : 'no', err: pr.err });
    }
    if (out.some(x => x.got === 'yes')) await bump(env);
    return json({ ok: true, fixed: out.filter(x => x.got === 'yes').length, tried: out.length, list: out.slice(0, 15) });
  }
  if (p === '/api/wa-check') {   /* is the WhatsApp account still sending its messages to this app? body.fix re-subscribes it */
    if (!env.WA_TOKEN) return json({ ok: false, error: 'NO_WA' });
    const scopes = await (await fetch(GRAPH + '/debug_token?input_token=' + env.WA_TOKEN, { headers: { Authorization: 'Bearer ' + env.WA_TOKEN } })).json().catch(() => ({}));
    const g = ((scopes.data || {}).granular_scopes || []).find(x => x.scope === 'whatsapp_business_management') || {};
    const waba = String(body.waba || env.WA_WABA_ID || (g.target_ids || [])[0] || '1779245583165229'), h = { Authorization: 'Bearer ' + env.WA_TOKEN };
    let fixed = null;
    if (body.page_sub) {   /* the Page also sends the replies typed in the Page inbox (message_echoes), so they count as answered here */
      const pr = await (await fetch(GRAPH + '/me/subscribed_apps?subscribed_fields=messages,messaging_postbacks,message_echoes&access_token=' + encodeURIComponent(env.META_PAGE_TOKEN || ''), { method: 'POST' })).json();
      const pg = await (await fetch(GRAPH + '/me/subscribed_apps?access_token=' + encodeURIComponent(env.META_PAGE_TOKEN || ''))).json();
      const ig = await (await fetch(GRAPH + '/' + (env.IG_ID || '17841427334208718') + '?fields=username,name&access_token=' + encodeURIComponent(env.META_PAGE_TOKEN || ''))).json();
      return json({ ok: true, page: pr, now: pg, ig });
    }
    if (body.fix)fixed = await (await fetch(GRAPH + '/' + waba + '/subscribed_apps', { method: 'POST', headers: h })).json();
    const subs = await (await fetch(GRAPH + '/' + waba + '/subscribed_apps', { headers: h })).json();
    const phone = await (await fetch(GRAPH + '/' + env.WA_PHONE_ID + '?fields=display_phone_number,verified_name,name_status,status,platform_type,code_verification_status,quality_rating', { headers: h })).json();
    return json({ ok: true, waba, wabas: g.target_ids || null, fixed, subs, phone });
  }
  if (p === '/api/read') { await env.DB.prepare('UPDATE contacts SET unread = 0 WHERE id = ?').bind(String(body.c || '')).run(); await bump(env); return json({ ok: true }); }
  if (p === '/api/tag') { await env.DB.prepare('UPDATE contacts SET tag = ? WHERE id = ?').bind(String(body.tag || '').slice(0, 30), String(body.c || '')).run(); await bump(env); return json({ ok: true }); }
  if (p === '/api/send') {
    const k = await contact(env, String(body.c || '')), text = String(body.text || '').trim().slice(0, 2000);
    if (!k || !text) return json({ ok: false, error: 'BAD_FORM' });
    /* the same text to the same chat within 60 s is a double tap: don't send it twice */
    const dup = await env.DB.prepare("SELECT id FROM msgs WHERE c = ? AND dir = 'out' AND text = ? AND at > ? LIMIT 1").bind(k.id, text, Date.now() - 60000).first().catch(() => null);
    if (dup) return json({ ok: true, dup: true });
    try {
      const r = k.channel === 'line' ? await lineSend(env, k, text, '', null, !!body.paid) : await metaSend(env, k, text);
      await saveOut(env, k.id, text, String(body.by || '').slice(0, 30), r.ext);
      return json({ ok: true, paid: !!r.paid });
    } catch (e) { return json(e.message === 'LINE_MANUAL' ? { ok: false, error: e.message, chat: await lineChatUrl(env, k) } : { ok: false, error: e.message }); }
  }
  if (p === '/api/media') {   /* LINE and WhatsApp keep pictures behind the token: pass them through */
    const m = url.searchParams.get('m') || '';
    let r = null;
    if (m.startsWith('line:')) r = await fetch('https://api-data.line.me/v2/bot/message/' + m.slice(5) + '/content', { headers: { Authorization: 'Bearer ' + env.LINE_TOKEN } });
    else if (m.startsWith('wa:')) { const meta = await (await fetch(GRAPH + '/' + m.slice(3), { headers: { Authorization: 'Bearer ' + env.WA_TOKEN } })).json(); if (meta.url) r = await fetch(meta.url, { headers: { Authorization: 'Bearer ' + env.WA_TOKEN } }); }
    if (!r || !r.ok) return new Response('not found', { status: 404, headers: CORS });
    return new Response(r.body, { headers: Object.assign({ 'Content-Type': r.headers.get('Content-Type') || 'application/octet-stream', 'Cache-Control': 'private, max-age=86400' }, CORS) });
  }
  return json({ ok: false, error: 'NOT_FOUND' }, 404);
}

export default {
  async fetch(req, env, ctx) {
    PUSH_CTX = ctx;
    const url = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
    /* the shop's own address lana.kandarlin789.com: / = link page, /inbox = staff Inbox, /privacy = privacy policy */
    if (/(^|\.)kandarlin789\.com$/.test(url.hostname) && !/^\/(api|line|meta|f|count)(\/|$)/.test(url.pathname)) {
      const page = (url.pathname.replace(/^\/+|\/+$/g, '') || 'links');   /* the root is the shop's link page (book, LINE, WhatsApp, IG, FB) */
      return Response.redirect('https://lanakdl.github.io/lana/' + (['inbox', 'privacy', 'links'].indexOf(page) >= 0 ? page : 'links') + '/', 302);
    }
    try {
      if (url.pathname === '/setup') { await setup(env); return new Response('Lana Inbox ready'); }
      if (url.pathname === '/line') return await lineHook(req, env, ctx);
      if (url.pathname === '/meta') return await metaHook(req, env, ctx);
      if (url.pathname.startsWith('/f/')) {   /* pictures the shop sent, public by an unguessable link (LINE / Meta fetch them) */
        const f = await env.DB.prepare('SELECT mime, data FROM files WHERE id = ?').bind(url.pathname.slice(3).replace(/\.\w+$/, '')).first();
        if (!f) return new Response('not found', { status: 404 });
        return new Response(new Uint8Array(f.data), { headers: { 'Content-Type': f.mime, 'Cache-Control': 'public, max-age=31536000, immutable' } });
      }
      if (url.pathname === '/count') {   /* only how many chats wait for an answer (no names, no text): the shop's LINE reminder reads it */
        await ensure(env);
        const r = await env.DB.prepare('SELECT COUNT(CASE WHEN unread > 0 THEN 1 END) AS t FROM contacts').first();
        const hl = await metaJSON(env, 'wa_health'), lt = await metaJSON(env, 'late');
        const warn = { wa: hl && !hl.ok ? hl.problem : '', waFixed: hl && hl.fixed ? hl.at : 0, late: lt && Date.now() - lt.at < 2 * 3600e3 ? lt : null };
        return json({ ok: true, threads: r.t, warn });
      }
      if (url.pathname.startsWith('/api/')) { await ensure(env); return await api(req, env, url); }
      return json({ ok: true, msg: 'Lana Inbox is running', channels: { line: !!env.LINE_TOKEN, facebook_instagram: !!env.META_PAGE_TOKEN, whatsapp: !!env.WA_TOKEN } });
    } catch (e) { return json({ ok: false, error: String(e.message || e) }, 500); }
  },
  async scheduled(ev, env, ctx) { ctx.waitUntil(ensure(env).then(() => Promise.all([waHealth(env).catch(() => {}), hourlyNag(env).catch(() => {})])).catch(() => {})); }
};
