// routes/mailroutes.js  (CommonJS)
// Registered in routes/Index.js as router.use("/mail", mailRoutes) -> /api/mail/*

const express = require('express');
const User = require('../models/users');
const { protect } = require('../middleware/authMiddleware');
const { encrypt, decrypt } = require('../utils/crypto');
const {
  verifyMailbox, listFolders, listMessages, getMessage,
  deleteMessage, getContacts, sendMessage,
} = require('../services/mailservice');

const router = express.Router();

// ── error classification ────────────────────────────────────────────
// Previously every IMAP failure (bad password, blocked port, DNS, timeout)
// came back as the same "Check the email and password" text, which made a
// network problem look like a credential problem. This maps imapflow /
// Node socket errors to a specific, user-readable reason.
//
// Status codes: auth problems use 400 (NOT 401 — a 401 makes the frontend's
// axios interceptor treat it as an expired app session). Network problems
// use 502/504 because the fault is between our server and Hostinger.
function classifyMailError(e) {
  const code = (e && e.code) || null;
  const serverCode = (e && e.serverResponseCode) || null;
  const responseText = (e && e.responseText) || '';

  if (e && e.authenticationFailed) {
    return {
      status: 400,
      reason: 'AUTH_FAILED',
      message:
        'Hostinger rejected the email/password. Use the mailbox password set in hPanel → Emails ' +
        '(not your Hostinger account login). If it was recently changed or reset, enter the new one.' +
        (responseText ? ` [server: ${responseText}]` : ''),
    };
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return { status: 502, reason: 'DNS', message: `Server could not resolve the Hostinger mail host (${code}).` };
  }
  if (code === 'ECONNREFUSED') {
    return {
      status: 502, reason: 'REFUSED',
      message: 'Hostinger refused the IMAP connection (port 993). The server IP may be temporarily blocked after repeated failed logins — wait ~30 min and retry once.',
    };
  }
  if (['ETIMEDOUT', 'ETIMEOUT', 'CONNECT_TIMEOUT', 'GREETING_TIMEOUT', 'ENETUNREACH', 'EHOSTUNREACH'].includes(code)) {
    return {
      status: 504, reason: 'TIMEOUT',
      message: `Could not reach imap.hostinger.com:993 from the server (${code}). Check the VPS firewall / outbound port 993, or a temporary IP block by Hostinger.`,
    };
  }
  if (code === 'ECONNRESET' || (code && code.startsWith('ClosedAfterConnect'))) {
    return {
      status: 502, reason: 'RESET',
      message: 'Hostinger closed the connection right after connecting — usually a temporary IP block after too many failed logins. Wait and retry once.',
    };
  }
  if (code === 'ETHROTTLE') {
    return { status: 429, reason: 'THROTTLED', message: 'Hostinger is rate-limiting this mailbox. Try again in a few minutes.' };
  }
  return {
    status: 502, reason: 'UNKNOWN',
    message: `Mail server error${code ? ` (${code})` : ''}${serverCode ? ` [${serverCode}]` : ''}: ${(e && e.message) || 'unknown error'}`,
  };
}

function logMailError(tag, e) {
  console.error(`[mail] ${tag} failed:`, {
    code: e && e.code,
    authenticationFailed: !!(e && e.authenticationFailed),
    serverResponseCode: e && e.serverResponseCode,
    responseText: e && e.responseText,
    message: e && e.message,
  });
}

// For data routes (folders/messages/...). If the SAVED password is rejected,
// clear it so we stop re-trying it on every page load — each load opens
// several IMAP logins, and repeated failures trip Hostinger's brute-force
// protection, which then blocks the server IP for everyone.
async function handleDataError(req, res, tag, fallback, e) {
  logMailError(tag, e);
  const info = classifyMailError(e);
  if (info.reason === 'AUTH_FAILED') {
    await User.findByIdAndUpdate(req.user._id, { $unset: { mail_config: 1 } }).catch(() => {});
    return res.status(400).json({
      message: 'Saved mailbox password was rejected by Hostinger. Please reconnect your mailbox.',
      reason: info.reason,
      reconnect: true,
    });
  }
  return res.status(info.status).json({ message: `${fallback}: ${info.message}`, reason: info.reason, code: e.code || null, error: e.message });
}

async function credsFor(userId) {
  const user = await User.findById(userId).select('+mail_config.password_enc');
  if (!user || !user.mail_config || !user.mail_config.email || !user.mail_config.password_enc) return null;
  try {
    return { email: user.mail_config.email, password: decrypt(user.mail_config.password_enc) };
  } catch (e) {
    // MAIL_ENC_KEY changed (or missing) since the password was saved.
    console.error('[mail] decrypt failed — MAIL_ENC_KEY changed? User must reconnect.', e.message);
    await User.findByIdAndUpdate(userId, { $unset: { mail_config: 1 } }).catch(() => {});
    return null;
  }
}

// Connect / update mailbox credentials (verifies before saving)
router.post('/connect', protect, async (req, res) => {
  const email = String((req.body && req.body.email) || '').trim().toLowerCase();
  const password = String((req.body && req.body.password) || '');
  if (!email || !password) return res.status(400).json({ message: 'Email and password are required' });
  try {
    await verifyMailbox({ email, password });
  } catch (e) {
    logMailError('connect', e);
    const info = classifyMailError(e);
    return res.status(info.status).json({ message: info.message, reason: info.reason, code: e.code || null });
  }
  await User.findByIdAndUpdate(req.user._id, {
    mail_config: { email, password_enc: encrypt(password) },
  });
  res.json({ connected: true, email });
});

// Status
router.get('/status', protect, async (req, res) => {
  const creds = await credsFor(req.user._id);
  res.json({ connected: !!creds, email: creds ? creds.email : null });
});

// Disconnect
router.delete('/disconnect', protect, async (req, res) => {
  await User.findByIdAndUpdate(req.user._id, { $unset: { mail_config: 1 } });
  res.json({ connected: false });
});

// Folders
router.get('/folders', protect, async (req, res) => {
  const creds = await credsFor(req.user._id);
  if (!creds) return res.status(400).json({ message: 'Mailbox not connected', reconnect: true });
  try {
    const data = await listFolders(creds);
    res.json({ data });
  } catch (e) {
    return handleDataError(req, res, 'folders', 'Failed to load folders', e);
  }
});

// Contacts (derived from mail participants)
router.get('/contacts', protect, async (req, res) => {
  const creds = await credsFor(req.user._id);
  if (!creds) return res.status(400).json({ message: 'Mailbox not connected', reconnect: true });
  try {
    const data = await getContacts(creds);
    res.json({ data });
  } catch (e) {
    return handleDataError(req, res, 'contacts', 'Failed to load contacts', e);
  }
});

// List / search messages   ?box=INBOX&limit=40&search=term
router.get('/messages', protect, async (req, res) => {
  const creds = await credsFor(req.user._id);
  if (!creds) return res.status(400).json({ message: 'Mailbox not connected', reconnect: true });
  try {
    const data = await listMessages(creds, {
      box: req.query.box || 'INBOX',
      limit: Number(req.query.limit) || 40,
      search: req.query.search || '',
    });
    res.json({ data });
  } catch (e) {
    return handleDataError(req, res, 'list', 'Failed to fetch mail', e);
  }
});

// Read one message
router.get('/messages/:uid', protect, async (req, res) => {
  const creds = await credsFor(req.user._id);
  if (!creds) return res.status(400).json({ message: 'Mailbox not connected', reconnect: true });
  try {
    const data = await getMessage(creds, Number(req.params.uid), req.query.box || 'INBOX');
    res.json({ data });
  } catch (e) {
    return handleDataError(req, res, 'read', 'Failed to open message', e);
  }
});

// Delete (move to Trash if available)
router.delete('/messages/:uid', protect, async (req, res) => {
  const creds = await credsFor(req.user._id);
  if (!creds) return res.status(400).json({ message: 'Mailbox not connected', reconnect: true });
  try {
    await deleteMessage(creds, Number(req.params.uid), req.query.box || 'INBOX');
    res.json({ deleted: true });
  } catch (e) {
    return handleDataError(req, res, 'delete', 'Failed to delete message', e);
  }
});

// Send / reply / forward
router.post('/send', protect, async (req, res) => {
  const creds = await credsFor(req.user._id);
  if (!creds) return res.status(400).json({ message: 'Mailbox not connected', reconnect: true });
  try {
    const data = await sendMessage(creds, { ...(req.body || {}), fromName: req.user.name });
    res.json({ data });
  } catch (e) {
    // SMTP errors (nodemailer) — keep full detail in the logs.
    console.error('[mail] send failed:', e.code, e.responseCode, e.message);
    const authFail = e.code === 'EAUTH' || e.responseCode === 535;
    res.status(authFail ? 400 : 502).json({
      message: authFail
        ? 'Hostinger SMTP rejected the mailbox password. Please reconnect your mailbox.'
        : 'Failed to send message',
      code: e.code || null,
      error: e.message,
    });
  }
});

module.exports = router;