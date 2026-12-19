// Bizora server. One file that handles: plan, pay, webhook (Paystack) and advice (AI Advisor).
// The app calls it as /.netlify/functions/api?fn=plan  (or pay, advice). Paystack calls ?fn=webhook.
const crypto = require('crypto');
const admin = require('firebase-admin');

// Plan prices in kobo (1 naira = 100 kobo). The server decides prices; the app cannot change them.
const PLANS = { essential: { name: 'Essential', amount: 200000 }, business: { name: 'Business', amount: 400000 } };
const CAP = { trial: 3, essential: 10, business: 40 };

function init() {
  if (!admin.apps.length) {
    admin.initializeApp({ credential: admin.credential.cert({
      projectId: process.env.FIREBASE_PROJECT_ID,
      clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
      privateKey: (process.env.FIREBASE_PRIVATE_KEY || '').replace(/\\n/g, '\n')
    }) });
  }
  return admin;
}
async function user(e) {
  const h = (e.headers && (e.headers.authorization || e.headers.Authorization)) || '';
  const t = h.replace(/^Bearer /, '');
  if (!t) return null;
  try { return await L.init().auth().verifyIdToken(t); } catch (x) { return null; }
}
const L = { init, user };
const json = (c, o) => ({ statusCode: c, headers: { 'content-type': 'application/json' }, body: JSON.stringify(o) });

// Returns the owner's plan. Creates the free-trial record the first time (server time, so it cannot be reset).
async function plan(e) {
  const u = await L.user(e);
  if (!u) return json(401, { error: 'Please sign in.' });
  const db = L.init().firestore(), ref = db.collection('plans').doc(u.uid);
  let s = await ref.get();
  if (!s.exists) { await ref.set({ plan: 'trial', trialStart: Date.now(), planUntil: 0, email: u.email || '' }); s = await ref.get(); }
  const p = s.data(), now = Date.now();
  return json(200, { plan: (p.planUntil || 0) > now ? p.plan : 'trial', planUntil: p.planUntil || 0, trialStart: p.trialStart, now });
}

// Starts a Paystack payment for the chosen plan and returns the payment page address.
async function pay(e) {
  if (e.httpMethod !== 'POST') return json(405, { error: 'Use POST.' });
  const u = await L.user(e);
  if (!u) return json(401, { error: 'Please sign in.' });
  let b; try { b = JSON.parse(e.body || '{}'); } catch { return json(400, { error: 'Bad request.' }); }
  const P = PLANS[b.plan];
  if (!P) return json(400, { error: 'Unknown plan.' });
  if (!u.email) return json(400, { error: 'Your account needs an email address.' });
  try {
    const r = await fetch('https://api.paystack.co/transaction/initialize', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + process.env.PAYSTACK_SECRET_KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ email: u.email, amount: P.amount, currency: 'NGN', callback_url: (process.env.URL || '') + '/?paid=1', metadata: { uid: u.uid, plan: b.plan } })
    });
    const d = await r.json();
    if (!d.status) return json(502, { error: d.message || 'Could not start the payment.' });
    return json(200, { url: d.data.authorization_url, reference: d.data.reference });
  } catch (x) { return json(502, { error: 'The payment service could not be reached.' }); }
}

// Paystack calls this after a payment. We check the signature, confirm with Paystack, then switch the plan on.
async function webhook(e) {
  if (e.httpMethod !== 'POST') return { statusCode: 405 };
  const raw = e.isBase64Encoded ? Buffer.from(e.body, 'base64').toString() : (e.body || '');
  const sig = (e.headers && (e.headers['x-paystack-signature'] || e.headers['X-Paystack-Signature'])) || '';
  const hash = crypto.createHmac('sha512', process.env.PAYSTACK_SECRET_KEY || '').update(raw).digest('hex');
  if (hash !== sig) return { statusCode: 401 };
  let ev; try { ev = JSON.parse(raw); } catch { return { statusCode: 400 }; }
  if (ev.event !== 'charge.success') return { statusCode: 200 };
  const ref = ev.data && ev.data.reference;
  if (!ref) return { statusCode: 200 };
  const v = await (await fetch('https://api.paystack.co/transaction/verify/' + encodeURIComponent(ref), { headers: { Authorization: 'Bearer ' + process.env.PAYSTACK_SECRET_KEY } })).json();
  if (!v.status || !v.data || v.data.status !== 'success') return { statusCode: 200 };
  const md = v.data.metadata || {}, P = PLANS[md.plan];
  if (!md.uid || !P || v.data.amount < P.amount || v.data.currency !== 'NGN') return { statusCode: 200 };
  const db = L.init().firestore(), pr = db.collection('plans').doc(md.uid), done = db.collection('payments').doc(ref);
  await db.runTransaction(async (t) => {
    const d = await t.get(done);
    if (d.exists) return; // already processed: never extend twice for one payment
    const s = await t.get(pr), cur = s.exists ? s.data() : {};
    const base = Math.max(Date.now(), cur.planUntil || 0);
    t.set(pr, { ...cur, plan: md.plan, planUntil: base + 30 * 864e5, trialStart: cur.trialStart || Date.now() }, { merge: true });
    t.set(done, { uid: md.uid, plan: md.plan, amount: v.data.amount, at: Date.now() });
  });
  return { statusCode: 200 };
}

// AI Advisor. Works with any AI service that uses the common "chat completions" format. Questions are counted here.
async function advice(e) {
  if (e.httpMethod !== 'POST') return json(405, { reply: 'Use POST.' });
  if ((e.body || '').length > 8000) return json(413, { reply: 'Request too large.' });
  const u = await L.user(e);
  if (!u) return json(401, { reply: 'Please sign in to use the online Advisor.' });
  let b; try { b = JSON.parse(e.body); } catch { return json(400, { reply: 'Bad request.' }); }
  const key = process.env.AI_API_KEY, base = (process.env.AI_BASE_URL || '').replace(/\/+$/, ''), model = process.env.AI_MODEL;
  if (!key || !base || !model) return json(500, { reply: 'The Advisor is not available right now.' });
  const db = L.init().firestore(), now = Date.now(), mk = new Date().toISOString().slice(0, 7);
  const pr = db.collection('plans').doc(u.uid), ur = db.collection('usage').doc(u.uid);
  const ok = await db.runTransaction(async (t) => {
    const ps = await t.get(pr), us = await t.get(ur);
    const p = ps.exists ? ps.data() : {}, eff = (p.planUntil || 0) > now ? p.plan : 'trial';
    const x = us.exists ? us.data() : {}, month = x.month === mk ? (x.n || 0) : 0, total = x.total || 0;
    if ((eff === 'trial' ? total : month) >= CAP[eff]) return false;
    t.set(ur, { month: mk, n: month + 1, total: total + 1 }, { merge: true });
    return true;
  });
  if (!ok) return json(429, { reply: 'You have used all your Advisor questions for now. Choose a bigger plan, or try again next month.' });
  const q = String(b.question || 'Give me advice on how my business is doing.').slice(0, 500);
  try {
    const r = await fetch(base + '/chat/completions', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + key, 'content-type': 'application/json' },
      body: JSON.stringify({ model, max_tokens: 600, messages: [
        { role: 'system', content: 'You are Bizora Advisor for small businesses in Nigeria. Use simple, friendly English. Give 3 to 5 short, practical steps based only on the numbers given. Never invent figures. If the data is too small to conclude, say so.' },
        { role: 'user', content: 'My business totals: ' + JSON.stringify(b.summary || {}) + '\nMy question: ' + q } ] })
    });
    const d = await r.json();
    const text = d.choices && d.choices[0] && d.choices[0].message && d.choices[0].message.content;
    return json(text ? 200 : 502, { reply: text || 'The Advisor could not answer right now. Try again soon.' });
  } catch (x) { return json(502, { reply: 'The Advisor could not be reached.' }); }
}

const ROUTES = { plan, pay, webhook, advice };
exports.handler = async (e) => {
  const f = ROUTES[(e.queryStringParameters || {}).fn];
  if (!f) return json(404, { error: 'Not found.' });
  try { return await f(e); } catch (err) { console.error(err); return json(500, { error: 'Server error.' }); }
};
exports._L = L; // used only for testing
