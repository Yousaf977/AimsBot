// Connects a WhatsApp number for real (Admin Settings -> WhatsApp Numbers).
//
// Saving a Phone Number ID and token in our database does nothing by itself:
// Meta only delivers a number's messages to us once the number is REGISTERED
// on the Cloud API and our app is SUBSCRIBED to its WhatsApp Business Account
// (WABA). The old screen only did the saving part and still said "Connected",
// so new numbers looked fine and stayed silent. This runs every step against
// Meta, in order, and reports each one in plain words.
//
// Nothing is saved until the number is confirmed working, so a typo can never
// knock an office's current, working number offline.

const { db } = require('../db');
const whatsapp = require('./whatsapp');

const REQUIRED_SCOPES = ['whatsapp_business_messaging', 'whatsapp_business_management'];
const WEBHOOK_PATH = '/api/webhook/whatsapp';
const TIMEOUT_MS = 20000;

// Never throws: { ok, data } or { ok: false, code, subcode, message }.
async function graph(path, token, { method = 'GET', body } = {}) {
  try {
    const res = await fetch(`${whatsapp.GRAPH_BASE}/${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const json = await res.json().catch(() => ({}));
    if (res.ok && !json.error) return { ok: true, data: json };
    const e = json.error || {};
    return { ok: false, code: e.code, subcode: e.error_subcode, message: e.error_user_msg || e.message || `HTTP ${res.status}` };
  } catch (err) {
    return { ok: false, code: 'NETWORK', message: `The server couldn't reach Meta (${err.message}). Try again in a minute.` };
  }
}

// Values copied out of Meta's pages often carry spaces, line breaks or quotes.
const cleanId = (v) => String(v ?? '').replace(/[\s"']/g, '');
const cleanToken = (v) => String(v ?? '').replace(/^\s*Bearer\s+/i, '').replace(/[\s"']/g, '');

class ConnectError extends Error {}

const REGISTER_ERRORS = {
  133005: 'The PIN is wrong. This number already has a two-step verification PIN: enter that one, or reset it in WhatsApp Manager > Phone numbers > the number > Two-step verification.',
  133006: 'Meta has not verified this phone number yet. In WhatsApp Manager > Phone numbers, verify it with the SMS/call code, then connect again.',
  133008: 'Too many wrong PIN attempts. Meta has locked PIN entry for this number for a while; try again later.',
  133009: 'PIN entered too quickly after the last attempt. Wait a few minutes and try again.',
  133015: 'This number was deleted from WhatsApp recently. Meta asks to wait about 5 minutes before connecting it again.',
  133016: 'This number has been registered too many times in the last 72 hours. Meta will allow it again after that.',
};

// A number may belong to one office only: inbound messages are matched to an
// office purely by this ID, so a duplicate would silently go to the wrong one.
function assertNotUsedElsewhere(phoneNumberId, city, target) {
  const primary = db.prepare('SELECT city FROM offices WHERE phone_number_id = ?').all(phoneNumberId).map((r) => r.city);
  const clash = primary.find((c) => !(target === 'primary' && c === city));
  if (clash) throw new ConnectError(`This number is already the main number of ${clash}. Each number can be used once.`);
  const extra = whatsapp.getSecondaryNumber(phoneNumberId);
  if (extra && !(target === 'secondary' && extra.office === city)) {
    throw new ConnectError(`This number is already added as an extra number of ${extra.office}. Remove it there first.`);
  }
}

// `siteUrl`: the address the dashboard is open at - where Meta should be
// sending messages. Returns { ok, saved, displayName, steps: [{ label, status, detail }] }
// with status 'ok' | 'warn' | 'fail'.
async function connectNumber({ city, target = 'primary', phoneNumberId, accessToken, wabaId, label, pin, siteUrl }) {
  const steps = [];
  const step = (name, status, detail) => steps.push({ label: name, status, detail });
  const office = whatsapp.getOfficeByCity(city);
  const phoneId = cleanId(phoneNumberId);
  const waba = cleanId(wabaId);

  try {
    // Blank token = keep the saved one (the form never shows it).
    const saved = target === 'secondary' ? whatsapp.getSecondaryNumber(phoneId) : office;
    const token = cleanToken(accessToken) || saved?.access_token || '';
    if (!/^\d{6,}$/.test(phoneId)) throw new ConnectError('Phone Number ID must be the long number from Meta (digits only), not the phone number itself.');
    if (!token) throw new ConnectError('Paste the access token.');
    if (!/^\d{6,}$/.test(waba)) {
      throw new ConnectError('WhatsApp Business Account ID is needed: without it Meta never sends us this number\'s messages. It is on the same Meta page, under the Phone Number ID.');
    }
    if (phoneId === waba) throw new ConnectError('Phone Number ID and WhatsApp Business Account ID are the same. They are two different numbers in Meta.');
    assertNotUsedElsewhere(phoneId, city, target);

    // 1. Token
    const dbg = await graph(`debug_token?input_token=${encodeURIComponent(token)}`, token);
    if (!dbg.ok) {
      throw new ConnectError(dbg.code === 'NETWORK' ? dbg.message : `Meta doesn't accept this access token (${dbg.message}). Copy it again, or create a new one.`);
    }
    const info = dbg.data.data || {};
    if (info.is_valid === false) throw new ConnectError(`This access token no longer works: ${info.error?.message || 'it has expired'}. Create a new one in Meta.`);
    const missing = REQUIRED_SCOPES.filter((s) => Array.isArray(info.scopes) && !info.scopes.includes(s));
    if (missing.length) throw new ConnectError(`The access token is missing this permission: ${missing.join(', ')}. Create it again in Meta with both WhatsApp permissions ticked.`);
    if (info.expires_at) {
      const hours = Math.round((info.expires_at * 1000 - Date.now()) / 3600000);
      step(
        'Access token',
        'warn',
        `Works, but it is temporary and stops in about ${hours < 48 ? `${Math.max(1, hours)} hours` : `${Math.round(hours / 24)} days`}. Use a permanent System User token (Business Settings > System users) or the number will go silent.`
      );
    } else {
      step('Access token', 'ok', 'Valid and permanent.');
    }

    // 2. The number itself. display_phone_number exists only on real phone
    // numbers: other IDs (e.g. the WABA ID) also answer 200, without it.
    const readPhone = () =>
      graph(`${phoneId}?fields=display_phone_number,verified_name,status,platform_type,code_verification_status,is_on_biz_app,webhook_configuration`, token);
    let phone = await readPhone();
    if (phone.ok && !phone.data.display_phone_number) {
      throw new ConnectError('The Phone Number ID box has a different ID in it (probably the WhatsApp Business Account ID). Copy the one labelled "Phone number ID".');
    }
    if (!phone.ok) {
      throw new ConnectError(
        phone.code === 'NETWORK'
          ? phone.message
          : `Meta can't find this Phone Number ID with this token. Either the ID is wrong, or the token's System User has no access to this WhatsApp account: in Business Settings > System users > Assign assets, add the WhatsApp account with full control. (Meta: ${phone.message})`
      );
    }
    const displayName = phone.data.verified_name || phone.data.display_phone_number;
    step('Phone number', 'ok', `${phone.data.display_phone_number}, "${displayName}".`);

    // 3. The WABA, and that the number is really inside it.
    const inWaba = await graph(`${waba}/phone_numbers?fields=id&limit=200`, token);
    if (!inWaba.ok) {
      throw new ConnectError(
        inWaba.code === 'NETWORK'
          ? inWaba.message
          : `Meta can't open this WhatsApp Business Account ID with this token. Check the ID, and that the token's System User is assigned to that account. (Meta: ${inWaba.message})`
      );
    }
    if (!(inWaba.data.data || []).some((n) => n.id === phoneId)) {
      throw new ConnectError('This phone number is not in that WhatsApp Business Account. Copy both IDs from the same Meta page.');
    }
    step('WhatsApp Business Account', 'ok', 'Contains this number.');

    // 4. Register on the Cloud API, only when it isn't already. Numbers also
    // used in the WhatsApp Business phone app are registered by Meta's QR flow.
    const { status, platform_type: platform, is_on_biz_app: onPhoneApp } = phone.data;
    const registered = platform === 'CLOUD_API' && !['PENDING', 'OFFLINE', 'UNVERIFIED', 'DISCONNECTED'].includes(status);
    if (registered || onPhoneApp) {
      step('Registered with WhatsApp', 'ok', onPhoneApp ? 'Shared with the WhatsApp Business app.' : 'Already registered.');
    } else {
      const cleanPin = cleanId(pin);
      if (!/^\d{6}$/.test(cleanPin)) {
        const err = new ConnectError(
          'This number is not registered yet. Enter a 6-digit PIN and connect again. New number: choose any 6 digits and write them down. If it already has a two-step verification PIN, use that one.'
        );
        err.needsPin = true;
        throw err;
      }
      const reg = await graph(`${phoneId}/register`, token, { method: 'POST', body: { messaging_product: 'whatsapp', pin: cleanPin } });
      if (!reg.ok) {
        const err = new ConnectError(REGISTER_ERRORS[reg.code] || `Meta refused to register the number: ${reg.message}`);
        err.needsPin = true;
        throw err;
      }
      step('Registered with WhatsApp', 'ok', 'Registered now. Keep the PIN safe.');
      const again = await readPhone();
      if (again.ok) phone = again;
    }

    // 5. Subscribe our app to the WABA (safe to repeat).
    const sub = await graph(`${waba}/subscribed_apps`, token, { method: 'POST' });
    if (!sub.ok) throw new ConnectError(`Meta refused to send this account's messages to our app: ${sub.message}`);
    step('Messages switched on', 'ok', 'Our app is subscribed to this account.');

    // Everything Meta-side works: save it.
    if (target === 'secondary') {
      whatsapp.addSecondaryNumber(city, { phoneNumberId: phoneId, accessToken: token, label: String(label || '').trim() || displayName, wabaId: waba });
    } else {
      whatsapp.upsertOfficeCredentials(city, { phone_number_id: phoneId, access_token: token });
      whatsapp.setOfficeWabaId(city, waba);
      db.prepare('UPDATE offices SET display_name = ?, verified = 1, last_verified_at = ? WHERE city = ?').run(displayName, Date.now(), city);
    }
    step('Saved', 'ok', `Messages to this number now go to ${city}.`);

    // 6. Where Meta delivers the messages - warnings only, since fixing these
    // happens in Meta or on the server, not in this form.
    await checkDelivery({ phone: phone.data, appId: info.app_id, siteUrl, step });
    if (office && !office.bot_enabled) step('Bot', 'warn', `The bot is turned off for ${city}, so nobody gets an automatic reply. Turn it on from the office card.`);

    return { ok: true, saved: true, displayName, steps };
  } catch (err) {
    if (!(err instanceof ConnectError)) throw err;
    step('Stopped', 'fail', err.message);
    return { ok: false, saved: false, needsPin: !!err.needsPin, error: err.message, steps };
  }
}

async function checkDelivery({ phone, appId, siteUrl, step }) {
  const cfg = phone.webhook_configuration || {};
  const target = cfg.phone_number || cfg.whatsapp_business_account || cfg.application || '';
  let site = null;
  try {
    site = new URL(siteUrl);
  } catch {
    /* unknown - skip the comparison */
  }
  const expected = site ? `${site.origin}${WEBHOOK_PATH}` : WEBHOOK_PATH;
  const where = 'Meta App Dashboard > WhatsApp > Configuration';

  if (!target) {
    step('Webhook', 'warn', `Meta has no webhook address for this number's app. In ${where}, set it to ${expected} with the Verify Token from Webhook Settings.`);
  } else if (site && target.replace(/\/+$/, '') !== expected) {
    step('Webhook', 'warn', `Meta sends this number's messages to ${target}, not to this site (${expected}). If that is wrong, change it in ${where}.`);
  } else {
    step('Webhook', 'ok', 'Meta delivers messages to this site.');
  }

  // webhook.js rejects every message whose signature doesn't match our App
  // Secret - which is what happens if the number is under a different Meta app.
  const secret = process.env.META_APP_SECRET;
  if (!secret || !appId) return;
  const subs = await graph(`${appId}/subscriptions`, `${appId}|${secret}`);
  if (!subs.ok) {
    if (subs.code === 190) {
      step('App Secret', 'warn', `This number belongs to Meta app ${appId}, but META_APP_SECRET in the server's .env is for another app, so its messages would be rejected. Connect the number under the same Meta app as the other offices.`);
    }
    return;
  }
  const wa = (subs.data.data || []).find((s) => s.object === 'whatsapp_business_account');
  if (wa && !(wa.fields || []).some((f) => f.name === 'messages')) {
    step('Webhook fields', 'warn', `"messages" is not ticked under Webhook fields in ${where}, so Meta sends no candidate messages at all.`);
  }
}

// WhatsApp's QR sign-up doesn't always hand back the phone number's ID; when
// the account holds exactly one candidate there's no doubt which one it is.
async function findPhoneNumberId(wabaId, token) {
  const res = await graph(`${cleanId(wabaId)}/phone_numbers?fields=id,is_on_biz_app&limit=200`, token);
  if (!res.ok) return null;
  const all = res.data.data || [];
  const onApp = all.filter((n) => n.is_on_biz_app);
  if (onApp.length === 1) return onApp[0].id;
  return all.length === 1 ? all[0].id : null;
}

module.exports = { connectNumber, findPhoneNumberId };
