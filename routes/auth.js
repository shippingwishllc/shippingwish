const express = require('express');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const pool = require('../db');
const { requireAuth, requireRole, requireSuperAdmin, optionalAuth, extractToken, JWT_SECRET, setAuthCookie, clearAuthCookie } = require('../middleware/auth');
const { sendBrandedEmail, getLoadsNexusSender } = require('../utils/mailer');
const { COMPANY, APP_URL, escapeHtml, buildTemplate } = require('../utils/email-templates');
const { getCarrierAccess, TRIAL_DAYS, isCarrierRole } = require('../middleware/subscription');
const { verifyTotp, generateBase32Secret, getOtpAuthUrl } = require('../utils/totp');
const {
  isRandomMixedCaseGibberish,
  isGmailDotTrickSpam
} = require('../utils/form-antispam');

const router = express.Router();

// Detect whether the auth request originated from Loads Nexus (loadsnexus.com / LoadsNexus mobile app)
// or Shipping Wish (shippingwish.com / ShippingWish mobile app) so branding + sender match 100%!
function detectEmailBrand(req) {
  const explicit = String((req && (req.headers['x-brand'] || req.body?.brand || req.query?.brand)) || '').toLowerCase();
  const host = String((req && (req.headers['x-forwarded-host'] || req.headers.host)) || '').toLowerCase();
  const origin = String((req && (req.headers.origin || req.headers.referer)) || '').toLowerCase();
  const isLoadsNexus = explicit.includes('loadsnexus') || host.includes('loadsnexus.com') || origin.includes('loadsnexus.com');

  if (isLoadsNexus) {
    return {
      key: 'loadsnexus',
      name: 'Loads Nexus',
      logoHtml: '<span style="font-size:20px;font-weight:800;letter-spacing:-0.02em;color:#0f172a;">Loads<span style="color:#059669;">Nexus</span></span>',
      accentBg: '#059669',
      linkColor: '#059669',
      from: getLoadsNexusSender('auth'),
      replyTo: 'support@loadsnexus.com',
      teamName: 'The Loads Nexus Accounts Team',
      footer: 'Loads Nexus (loadsnexus.com) &middot; Operated by Shipping Wish LLC &middot; +1 (917) 737-0021'
    };
  }

  return {
    key: 'shippingwish',
    name: 'Shipping Wish',
    logoHtml: '<span style="font-size:20px;font-weight:800;letter-spacing:-0.02em;color:#0f172a;">Shipping<span style="color:#d97706;">Wish</span></span>',
    accentBg: '#2563eb',
    linkColor: '#2563eb',
    from: NOREPLY_FROM,
    replyTo: COMPANY.operationsEmail || 'dispatch@shippingwish.com',
    teamName: 'The Shipping Wish Accounts Team',
    footer: 'Shipping Wish LLC &middot; 19266 Coastal Hwy, Rehoboth, DE 19971 &middot; +1 (917) 737-0021'
  };
}

// Clean, Google-Style Branded Light Transactional Verification Code Email (100% Brand-Isolated: Shipping Wish vs Loads Nexus)
// Zero emojis, clean white card + brand header, plain 6-digit code for iOS/Gmail/Yahoo "Copy code" auto-detection.
function buildVerificationCodeEmail({ req, recipientName, recipientEmail, otp, purposeAction = 'access', clientIp = '' }) {
  const brand = detectEmailBrand(req);
  const safeName = escapeHtml(recipientName || `${brand.name} User`);
  const safeEmail = escapeHtml(recipientEmail || '');
  const safeCode = escapeHtml(String(otp || '').trim());
  const safePurpose = escapeHtml(`${purposeAction} your ${brand.name} Account`);
  const heading = `${brand.name} Verification Code`;
  const ipLine = clientIp ? `<p style="margin:14px 0 0;color:#64748b;font-size:12px;">Request IP: ${escapeHtml(clientIp)}</p>` : '';

  const html = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:24px 12px;background:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;color:#0f172a;">
  <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:10px;overflow:hidden;">
    <tr>
      <td style="padding:18px 24px 14px;background:#ffffff;border-bottom:1px solid #f1f5f9;">
        ${brand.logoHtml}
      </td>
    </tr>
    <tr>
      <td style="padding:22px 24px;background:${brand.accentBg};color:#ffffff;">
        <div style="font-size:22px;font-weight:700;letter-spacing:-0.01em;margin:0;">${heading}</div>
      </td>
    </tr>
    <tr>
      <td style="padding:26px 24px 24px;font-size:14px;line-height:1.6;color:#1e293b;">
        <p style="margin:0 0 14px;">Dear ${safeName},</p>
        <p style="margin:0 0 18px;">
          We received a request to ${safePurpose}${safeEmail ? ` (<a href="mailto:${safeEmail}" style="color:${brand.linkColor};text-decoration:none;">${safeEmail}</a>)` : ''}. Your ${brand.name} verification code is:
        </p>
        <div style="margin:20px 0 22px;padding:16px 20px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;text-align:center;">
          <span style="font-family:'SFMono-Regular',Consolas,'Liberation Mono',Menlo,monospace;font-size:32px;font-weight:800;letter-spacing:4px;color:#0f172a;">${safeCode}</span>
        </div>
        <p style="margin:0 0 10px;color:#475569;font-size:13px;">
          This code expires in <strong>10 minutes</strong>. Do not share this code with anyone.
        </p>
        <p style="margin:0;color:#475569;font-size:13px;">
          If you did not request this code, someone else may be trying to access your account. Please secure your password immediately.
        </p>
        ${ipLine}
      </td>
    </tr>
    <tr>
      <td style="padding:16px 24px;background:#f8fafc;border-top:1px solid #e2e8f0;font-size:11.5px;color:#64748b;line-height:1.5;">
        Sincerely,<br>
        <strong>${brand.teamName}</strong><br>
        ${brand.footer}
      </td>
    </tr>
  </table>
</body>
</html>`;

  const text = [
    `Dear ${recipientName || `${brand.name} User`},`,
    '',
    `We received a request to ${purposeAction} your ${brand.name} Account${recipientEmail ? ` (${recipientEmail})` : ''}.`,
    `Your ${brand.name} verification code is: ${otp}`,
    '',
    'This code expires in 10 minutes. Do not share this code with anyone.',
    clientIp ? `Request IP: ${clientIp}` : '',
    'If you did not request this code, please secure your password immediately.',
    '',
    'Sincerely,',
    brand.teamName
  ].filter(Boolean).join('\n');

  return { html, text, subject: heading, from: brand.from, replyTo: brand.replyTo, brand };
}

// Simple in-memory rate limiter for auth endpoints
// In production, replace with Redis-backed limiter (e.g., express-rate-limit)
const rateLimitMap = new Map();
function rateLimit(maxAttempts = 10, windowMs = 60000) {
  return (req, res, next) => {
    const key = (req.headers['x-forwarded-for'] || req.ip || 'unknown').split(',')[0].trim();
    const now = Date.now();
    const entry = rateLimitMap.get(key) || { count: 0, resetAt: now + windowMs };
    if (now > entry.resetAt) {
      entry.count = 0;
      entry.resetAt = now + windowMs;
    }
    entry.count++;
    rateLimitMap.set(key, entry);
    if (entry.count > maxAttempts) {
      return res.status(429).json({ error: 'Too many attempts. Please wait a minute before trying again.' });
    }
    next();
  };
}

// -------------------------------------------------------------
// DAT-Style Concurrent Session & Seat Guard
// -------------------------------------------------------------
function getDeviceType(req) {
  const custom = req.headers['x-device-type'] || req.body?.device_type || req.query?.device_type;
  if (custom === 'mobile' || custom === 'desktop') return custom;
  const ua = req.headers['user-agent'] || '';
  if (/Mobile|Android|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(ua)) {
    return 'mobile';
  }
  return 'desktop';
}

function getPlanSeatLimit(user) {
  // Super admin / admin / dispatcher staff / free broker: high limit (50 seats)
  if (['super_admin', 'admin', 'dispatcher', 'sales_rep', 'broker'].includes(user.role)) {
    return { tier: 'unlimited', maxSeats: 50, enforcePerDevice: false };
  }

  const plan = String(user.weekly_plan || '').toLowerCase();

  // Tier 3: Fleet ($69/mo or enterprise dispatch desk) -> 5 Concurrent Seats
  if (plan === 'loadboard_fleet_pass' || plan === 'fleet_weekly' || plan === 'command_weekly') {
    return { tier: 'fleet_69', maxSeats: 5, enforcePerDevice: false };
  }

  // Tier 2: Team ($39/mo) -> 3 Concurrent Seats
  if (plan === 'loadboard_team_pass') {
    return { tier: 'team_39', maxSeats: 3, enforcePerDevice: false };
  }

  // Tier 1: Solo Carrier ($19/mo or trial) -> 1 Desktop + 1 Mobile Device Guard
  return { tier: 'solo_19', maxSeats: 2, enforcePerDevice: true };
}

async function ensureSessionTable() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS user_active_sessions (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      session_id UUID NOT NULL UNIQUE,
      device_type TEXT NOT NULL DEFAULT 'desktop',
      ip_address TEXT,
      user_agent TEXT,
      last_active_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_user_active_sessions_user_id ON user_active_sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_user_active_sessions_session_id ON user_active_sessions(session_id);
  `).catch(() => {});
}

async function registerActiveSession(user, req) {
  await ensureSessionTable();
  const deviceType = getDeviceType(req);
  const clientIp = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || req.ip || '').split(',')[0].trim();
  const userAgent = (req.headers['user-agent'] || 'Web Browser').slice(0, 500);
  const sessionId = crypto.randomUUID();
  const seatConfig = getPlanSeatLimit(user);

  try {
    if (seatConfig.enforcePerDevice) {
      // Solo Plan ($19/mo): Strict 1 Desktop + 1 Mobile guard.
      // Terminate any previous session of the SAME device type.
      await pool.query(
        `DELETE FROM user_active_sessions WHERE user_id = $1 AND device_type = $2`,
        [user.id, deviceType]
      );
    } else {
      // Multi-Seat Plan (Team=3, Fleet=5, Unlimited=50):
      // Keep total active sessions within maxSeats.
      const current = await pool.query(
        `SELECT id FROM user_active_sessions WHERE user_id = $1 ORDER BY last_active_at ASC`,
        [user.id]
      );
      if (current.rows.length >= seatConfig.maxSeats) {
        const toDeleteCount = current.rows.length - seatConfig.maxSeats + 1;
        const idsToDelete = current.rows.slice(0, toDeleteCount).map(r => r.id);
        await pool.query(
          `DELETE FROM user_active_sessions WHERE id = ANY($1::int[])`,
          [idsToDelete]
        );
      }
    }

    // Insert the new session
    await pool.query(
      `INSERT INTO user_active_sessions (user_id, session_id, device_type, ip_address, user_agent, last_active_at, created_at)
       VALUES ($1, $2, $3, $4, $5, now(), now())`,
      [user.id, sessionId, deviceType, clientIp, userAgent]
    );

    // Clean up sessions older than 30 days
    pool.query(`DELETE FROM user_active_sessions WHERE last_active_at < now() - interval '30 days'`).catch(() => {});

    return { sessionId, deviceType, ...seatConfig };
  } catch (err) {
    console.error('registerActiveSession error:', err.message);
    return { sessionId, deviceType, ...seatConfig };
  }
}

function signToken(user, sessionId = null) {
  const isSuper = user.role === 'super_admin' || user.is_super_admin === true;
  const payload = {
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
    company_name: user.company_name,
    organization_id: user.organization_id || null,
    carrier_id: user.role === 'carrier' || user.role === 'carrier_admin' ? user.id : (user.organization_id || null),
    is_super_admin: isSuper
  };
  if (sessionId) {
    payload.session_id = sessionId;
  }
  return jwt.sign(payload, JWT_SECRET, { expiresIn: '7d' });
}

async function createPortalSignupLead(user, meta) {
  const { company, phone, mcNumber, dotNumber } = meta;
  try {
    const dup = await pool.query(
      `SELECT id FROM crm_leads
       WHERE lower(email) = lower($1)
          OR ($2 != '' AND mc_number = $2)
       LIMIT 1`,
      [user.email, mcNumber || '']
    );
    if (dup.rows.length) return dup.rows[0].id;

    const notes = 'Portal signup — assign dispatcher, send onboarding packet. Stripe weekly plan not started yet unless they complete checkout.';
    let ins;
    try {
      ins = await pool.query(
        `INSERT INTO crm_leads (company_name, owner_name, phone, email, mc_number, dot_number, equipment_type, num_trucks, status, notes)
         VALUES ($1,$2,$3,$4,$5,$6,'dry_van',1,'new',$7) RETURNING id`,
        [company || user.name, user.name, phone || '', user.email, mcNumber || '', dotNumber || '', notes]
      );
    } catch (colErr) {
      ins = await pool.query(
        `INSERT INTO crm_leads (company_name, owner_name, phone, email, mc_number, dot_number, equipment_type, num_trucks, status, notes)
         VALUES ($1,$2,$3,$4,$5,$6,'53ft Dry Van',1,'new',$7) RETURNING id`,
        [company || user.name, user.name, phone || '', user.email, mcNumber || '', dotNumber || '', notes]
      );
    }
    return ins.rows[0].id;
  } catch (err) {
    console.warn('Portal signup CRM lead skipped:', err.message);
    return null;
  }
}

const OTP_TTL_MS = 10 * 60 * 1000;
const OTP_MAX_ATTEMPTS = 5;
const NOREPLY_FROM = process.env.MAIL_FROM_NOREPLY || 'Shipping Wish LLC <noreply@shippingwish.com>';

function generateOtp() {
  return String(Math.floor(100000 + Math.random() * 900000));
}

async function ensureSignupTables() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS signup_pending (
      id SERIAL PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      otp_hash TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      name TEXT NOT NULL,
      company_name TEXT,
      phone TEXT,
      mc_number TEXT,
      dot_number TEXT,
      address TEXT,
      signup_ip TEXT,
      user_agent TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      expires_at TIMESTAMPTZ NOT NULL,
      role TEXT DEFAULT 'carrier',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `).catch(() => {});
  await pool.query("ALTER TYPE user_role ADD VALUE IF NOT EXISTS 'broker'").catch(() => {});
  await pool.query("ALTER TABLE signup_pending ADD COLUMN IF NOT EXISTS company_name TEXT").catch(() => {});
  await pool.query("ALTER TABLE signup_pending ADD COLUMN IF NOT EXISTS phone TEXT").catch(() => {});
  await pool.query("ALTER TABLE signup_pending ADD COLUMN IF NOT EXISTS mc_number TEXT").catch(() => {});
  await pool.query("ALTER TABLE signup_pending ADD COLUMN IF NOT EXISTS dot_number TEXT").catch(() => {});
  await pool.query("ALTER TABLE signup_pending ADD COLUMN IF NOT EXISTS address TEXT").catch(() => {});
  await pool.query("ALTER TABLE signup_pending ADD COLUMN IF NOT EXISTS signup_ip TEXT").catch(() => {});
  await pool.query("ALTER TABLE signup_pending ADD COLUMN IF NOT EXISTS user_agent TEXT").catch(() => {});
  await pool.query("ALTER TABLE signup_pending ADD COLUMN IF NOT EXISTS role TEXT DEFAULT 'carrier'").catch(() => {});
  await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS trial_ends_at TIMESTAMPTZ').catch(() => {});
  await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified_at TIMESTAMPTZ').catch(() => {});
  await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS weekly_plan TEXT').catch(() => {});
}

// Step 1 — send OTP to email (noreply@shippingwish.com or noreply@loadsnexus.com by brand)
router.post('/signup/send-otp', rateLimit(5, 60000), async (req, res) => {
  const { name, company, phone, email, password, mcNumber, dotNumber, address, role, website_url, website } = req.body || {};

  // Anti-Bot Shield Layer 1: Invisible honeypot trap (zero email sent)
  if (String(website_url || website || '').trim().length > 0) {
    return res.json({ ok: true, message: 'Verification code sent.', expiresInMinutes: 10 });
  }

  if (!name || !email || !password) {
    return res.status(400).json({ error: 'Name, email, and password are required.' });
  }
  if (String(password).length < 8) {
    return res.status(400).json({ error: 'Password must be at least 8 characters.' });
  }

  const emailNorm = String(email).trim().toLowerCase();
  if (!/^\S+@\S+\.\S+$/.test(emailNorm)) {
    return res.status(400).json({ error: 'Please enter a valid email address.' });
  }

  // Anti-Bot Shield Layer 2: Block Gmail dot-trick spam & random mixed-case bot gibberish BEFORE sending OTP
  if (
    isGmailDotTrickSpam(emailNorm) ||
    isRandomMixedCaseGibberish(name) ||
    isRandomMixedCaseGibberish(company)
  ) {
    console.warn('[SIGNUP OTP ANTI-SPAM BLOCKED]:', emailNorm, String(name).slice(0, 40));
    return res.status(400).json({ error: 'Please enter a valid real name, company, and email address.' });
  }

  const userRole = role === 'broker' ? 'broker' : 'carrier';
  const clientIp = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || req.ip || '').split(',')[0].trim();
  const userAgent = req.headers['user-agent'] || '';

  try {
    await ensureSignupTables();
    const existing = await pool.query('SELECT id FROM users WHERE lower(email) = lower($1) AND deleted_at IS NULL', [emailNorm]);
    if (existing.rows.length) {
      return res.status(409).json({ error: 'An account with this email already exists. Sign in instead.' });
    }

    const otp = generateOtp();
    const otpHash = await bcrypt.hash(otp, 10);
    const passwordHash = await bcrypt.hash(password, 10);
    const expiresAt = new Date(Date.now() + OTP_TTL_MS);

    await pool.query(
      `INSERT INTO signup_pending (email, otp_hash, password_hash, name, company_name, phone, mc_number, dot_number, address, signup_ip, user_agent, attempts, expires_at, role)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,0,$12,$13)
       ON CONFLICT (email) DO UPDATE SET
         otp_hash = EXCLUDED.otp_hash,
         password_hash = EXCLUDED.password_hash,
         name = EXCLUDED.name,
         company_name = EXCLUDED.company_name,
         phone = EXCLUDED.phone,
         mc_number = EXCLUDED.mc_number,
         dot_number = EXCLUDED.dot_number,
         address = EXCLUDED.address,
         signup_ip = EXCLUDED.signup_ip,
         user_agent = EXCLUDED.user_agent,
         attempts = 0,
         expires_at = EXCLUDED.expires_at,
         role = EXCLUDED.role`,
      [emailNorm, otpHash, passwordHash, name, company || null, phone || null, mcNumber || null, dotNumber || null, address || null, clientIp, userAgent, expiresAt, userRole]
    );

    const signupMail = buildVerificationCodeEmail({
      req,
      recipientName: name || emailNorm,
      recipientEmail: emailNorm,
      otp,
      purposeAction: 'verify your email and activate'
    });
    await sendBrandedEmail({
      to: emailNorm,
      subject: signupMail.subject,
      html: signupMail.html,
      text: signupMail.text,
      emailType: 'signup_otp',
      templateKey: 'signup_otp',
      transactional: true,
      from: signupMail.from,
      replyTo: signupMail.replyTo
    });

    res.json({ ok: true, message: 'Verification code sent.', expiresInMinutes: 10 });
  } catch (err) {
    console.error('send-otp error:', err);
    res.status(500).json({ error: 'Could not send verification code. Try again in a minute.' });
  }
});

// Step 2 — verify OTP and create account with 7-day portal trial
router.post('/signup/verify-otp', rateLimit(10, 60000), async (req, res) => {
  const { email, otp } = req.body;
  if (!email || !otp) {
    return res.status(400).json({ error: 'Email and verification code are required.' });
  }
  const emailNorm = String(email).trim().toLowerCase();
  const otpClean = String(otp).trim().replace(/\s/g, '');

  try {
    await ensureSignupTables();
    const pendingRes = await pool.query('SELECT * FROM signup_pending WHERE lower(email) = lower($1)', [emailNorm]);
    if (!pendingRes.rows.length) {
      return res.status(400).json({ error: 'No pending signup for this email. Request a new code.' });
    }
    const pending = pendingRes.rows[0];

    if (new Date(pending.expires_at) < new Date()) {
      await pool.query('DELETE FROM signup_pending WHERE id = $1', [pending.id]);
      return res.status(400).json({ error: 'Code expired. Request a new verification code.' });
    }

    if (pending.attempts >= OTP_MAX_ATTEMPTS) {
      return res.status(429).json({ error: 'Too many wrong attempts. Request a new code.' });
    }

    const otpOk = await bcrypt.compare(otpClean, pending.otp_hash);
    if (!otpOk) {
      await pool.query('UPDATE signup_pending SET attempts = attempts + 1 WHERE id = $1', [pending.id]);
      return res.status(400).json({ error: 'Incorrect code. Check your email and try again.' });
    }

    const existing = await pool.query('SELECT id FROM users WHERE lower(email) = lower($1) AND deleted_at IS NULL', [emailNorm]);
    if (existing.rows.length) {
      await pool.query('DELETE FROM signup_pending WHERE id = $1', [pending.id]);
      return res.status(409).json({ error: 'Account already exists. Sign in instead.' });
    }

    const isBroker = pending.role === 'broker';
    const role = isBroker ? 'broker' : 'carrier';
    const customTrialDays = Number(req.body.trialDays) === 15 ? 15 : (Number(req.body.trialDays) === 7 ? 7 : TRIAL_DAYS);
    const trialEnds = isBroker ? null : new Date(Date.now() + customTrialDays * 86400000);
    // Never grant paid loadboard_* status before Stripe checkout; store selected trial tier safely
    const allowedTrialPlans = ['solo_weekly', 'fleet_weekly', 'command_weekly'];
    const requestedPlan = String(req.body.planKey || '').trim();
    const weeklyPlan = isBroker ? 'free_broker' : (allowedTrialPlans.includes(requestedPlan) ? requestedPlan : null);

    const result = await pool.query(
      `INSERT INTO users (name, email, password_hash, role, company_name, phone, mc_number, dot_number, address, signup_ip, user_agent, trial_ends_at, email_verified_at, weekly_plan)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, now(), $13)
       RETURNING id, name, email, role, company_name, phone, mc_number, dot_number, signup_ip, trial_ends_at, weekly_plan`,
      [pending.name, emailNorm, pending.password_hash, role, pending.company_name, pending.phone, pending.mc_number, pending.dot_number, pending.address, pending.signup_ip, pending.user_agent, trialEnds, weeklyPlan]
    );
    const user = result.rows[0];
    await pool.query('DELETE FROM signup_pending WHERE id = $1', [pending.id]);

    const sessionInfo = await registerActiveSession(user, req);
    const token = signToken(user, sessionInfo.sessionId);
    setAuthCookie(res, token);
    await createPortalSignupLead(user, {
      company: pending.company_name,
      phone: pending.phone,
      mcNumber: pending.mc_number,
      dotNumber: pending.dot_number
    });

    // Automatically register carrier in AI Dispatch Engine so they receive instant load matching
    if (!isBroker) {
      try {
        const { syncCarrierToAiDispatch } = require('../utils/carrier-sync');
        await syncCarrierToAiDispatch({
          userId: user.id,
          company_name: pending.company_name || pending.name,
          contact_name: pending.name,
          phone: pending.phone,
          email: emailNorm,
          mc_number: pending.mc_number,
          dot_number: pending.dot_number,
          equipment: "53' Dry Van",
          empty_zip: pending.address,
          status: 'active',
          sms_consent: true
        });
      } catch (syncErr) {
        console.warn('[Auth Signup] AI dispatch carrier sync notice:', syncErr.message);
      }
    }

    const ops = [...new Set([COMPANY.operationsEmail, process.env.ADMIN_EMAIL_1, process.env.ADMIN_EMAIL_2].filter(Boolean))];
    const subject = isBroker
      ? `Freight Broker signup (100% Free) — ${pending.company_name || pending.name}`
      : `Portal signup (verified) — ${pending.company_name || pending.name}`;
    const html = isBroker
      ? `<p>Freight Broker created free account to post live loads on LoadsNexus.</p>
         <p><strong>${escapeHtml(pending.name)}</strong><br>${escapeHtml(pending.company_name || '')}<br>${escapeHtml(emailNorm)}<br>MC: ${escapeHtml(pending.mc_number || 'N/A')}</p>`
      : `<p>Carrier verified email and created portal login.</p>
         <p><strong>${escapeHtml(pending.name)}</strong><br>${escapeHtml(pending.company_name || '')}<br>${escapeHtml(emailNorm)}</p>
         <p>${TRIAL_DAYS}-day portal trial until ${trialEnds.toISOString().slice(0, 10)}. Stripe weekly plan still required after trial unless they subscribe early.</p>`;
    Promise.all(ops.map((to) => sendBrandedEmail({
      to, subject, html, text: subject, emailType: 'internal_lead', templateKey: 'internal_signup', transactional: true
    }))).catch((err) => console.error('Signup notify:', err.message));

    const access = isBroker ? { allowed: true, is_broker: true, full_access: true } : await getCarrierAccess(user.id, user.email);
    res.json({
      ok: true,
      token,
      user,
      access,
      trialDays: isBroker ? 0 : TRIAL_DAYS,
      redirect: isBroker ? '/load-booking?broker=1&post=1' : '/onboarding'
    });
  } catch (err) {
    console.error('verify-otp error:', err);
    res.status(500).json({ error: 'Could not verify code right now.' });
  }
});

// Step 1 — send OTP to email (noreply@shippingwish.com)
async function ensurePasswordResetTable() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS password_resets_pending (
      id SERIAL PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      otp_hash TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      expires_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `).catch(() => {});
}

// Step 1: Send OTP for Password Reset
router.post(['/auth/forgot-password/send-otp', '/forgot-password/send-otp'], rateLimit(5, 60000), async (req, res) => {
  const { email } = req.body;
  if (!email) {
    return res.status(400).json({ error: 'Email address is required.' });
  }
  const emailNorm = String(email).trim().toLowerCase();

  try {
    await ensurePasswordResetTable();
    const userRes = await pool.query('SELECT id, name FROM users WHERE lower(email) = lower($1) AND deleted_at IS NULL', [emailNorm]);
    if (!userRes.rows.length) {
      return res.status(404).json({ error: 'No account found with this email address.' });
    }
    const user = userRes.rows[0];

    const otp = generateOtp();
    const otpHash = await bcrypt.hash(otp, 10);
    const expiresAt = new Date(Date.now() + OTP_TTL_MS);

    await pool.query(
      `INSERT INTO password_resets_pending (email, otp_hash, attempts, expires_at)
       VALUES ($1, $2, 0, $3)
       ON CONFLICT (email) DO UPDATE SET
         otp_hash = EXCLUDED.otp_hash,
         attempts = 0,
         expires_at = EXCLUDED.expires_at`,
      [emailNorm, otpHash, expiresAt]
    );

    const resetMail = buildVerificationCodeEmail({
      req,
      recipientName: user.name || user.email,
      recipientEmail: emailNorm,
      otp,
      purposeAction: 'reset the password for'
    });

    await sendBrandedEmail({
      to: emailNorm,
      from: resetMail.from,
      replyTo: resetMail.replyTo,
      subject: resetMail.subject,
      html: resetMail.html,
      text: resetMail.text,
      emailType: 'password_reset_otp',
      templateKey: 'password_reset',
      transactional: true
    });

    res.json({ ok: true, message: 'Verification code sent to your email.' });
  } catch (err) {
    console.error('Password reset send-otp error:', err);
    res.status(500).json({ error: 'Could not send reset code. Please try again.' });
  }
});

// Step 2: Verify OTP and Set New Password
router.post(['/auth/forgot-password/verify-otp', '/forgot-password/verify-otp'], rateLimit(10, 60000), async (req, res) => {
  const { email, otp, new_password } = req.body;
  if (!email || !otp || !new_password) {
    return res.status(400).json({ error: 'Email, code, and new password are required.' });
  }
  if (String(new_password).length < 8) {
    return res.status(400).json({ error: 'New password must be at least 8 characters long.' });
  }

  const emailNorm = String(email).trim().toLowerCase();
  const otpClean = String(otp).trim().replace(/\s/g, '');

  try {
    await ensurePasswordResetTable();
    const pendingRes = await pool.query('SELECT * FROM password_resets_pending WHERE lower(email) = lower($1)', [emailNorm]);
    if (!pendingRes.rows.length) {
      return res.status(400).json({ error: 'No active password reset request found. Request a new code.' });
    }
    const pending = pendingRes.rows[0];

    if (new Date(pending.expires_at) < new Date()) {
      await pool.query('DELETE FROM password_resets_pending WHERE id = $1', [pending.id]);
      return res.status(400).json({ error: 'Reset code expired. Request a new code.' });
    }

    if (pending.attempts >= OTP_MAX_ATTEMPTS) {
      return res.status(429).json({ error: 'Too many incorrect attempts. Request a new code.' });
    }

    const otpOk = await bcrypt.compare(otpClean, pending.otp_hash);
    if (!otpOk) {
      await pool.query('UPDATE password_resets_pending SET attempts = attempts + 1 WHERE id = $1', [pending.id]);
      return res.status(400).json({ error: 'Incorrect verification code. Please check your email.' });
    }

    const newHash = await bcrypt.hash(new_password, 10);
    await pool.query('UPDATE users SET password_hash = $1 WHERE lower(email) = lower($2)', [newHash, emailNorm]);
    await pool.query('DELETE FROM password_resets_pending WHERE id = $1', [pending.id]);

    res.json({ ok: true, message: 'Password updated successfully! You can now sign in with your new password.' });
  } catch (err) {
    console.error('Password reset verify-otp error:', err);
    res.status(500).json({ error: 'Could not reset password right now.' });
  }
});

// Legacy direct signup — disabled (OTP required)
router.post('/signup', rateLimit(5, 60000), async (req, res) => {
  return res.status(400).json({
    error: 'Email verification is required. Enter your details and use the code we email you.',
    code: 'OTP_REQUIRED'
  });
});

// Login
router.post('/login', rateLimit(20, 60000), async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) return res.status(400).json({ error: 'Email and password are required.' });
  const clientIp = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || req.ip || '').split(',')[0].trim();

  try {
    const result = await pool.query('SELECT * FROM users WHERE lower(email) = lower($1)', [email]);
    const user = result.rows[0];
    if (!user) return res.status(401).json({ error: 'Invalid email or password.' });
    
    if (user.is_suspended) {
      return res.status(403).json({ error: 'Your account has been suspended. Please contact Shipping Wish support.' });
    }
    if (user.deleted_at) {
      return res.status(403).json({ error: 'This account was removed. Contact Shipping Wish admin to restore.' });
    }

    const valid = await bcrypt.compare(password, user.password_hash).catch(() => false);
    if (!valid) return res.status(401).json({ error: 'Invalid email or password.' });

    // Two-Factor Authentication (2FA) for SuperAdmin and protected accounts
    if (user.role === 'super_admin' || user.two_factor_enabled || user.is_super_admin) {
      // Ensure admin_2fa_pending table exists before insert
      await pool.query(`
        CREATE TABLE IF NOT EXISTS admin_2fa_pending (
          id SERIAL PRIMARY KEY,
          user_id INTEGER NOT NULL,
          email TEXT NOT NULL,
          otp_hash TEXT NOT NULL,
          temp_token TEXT NOT NULL UNIQUE,
          attempts INTEGER NOT NULL DEFAULT 0,
          expires_at TIMESTAMPTZ NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        CREATE INDEX IF NOT EXISTS idx_admin_2fa_token ON admin_2fa_pending(temp_token);
      `).catch(() => {});

      const otp = Math.floor(100000 + Math.random() * 900000).toString();
      const otpHash = await bcrypt.hash(otp, 10);
      const tempToken = crypto.randomBytes(32).toString('hex');
      const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes

      await pool.query(
        `INSERT INTO admin_2fa_pending (user_id, email, otp_hash, temp_token, expires_at)
         VALUES ($1, $2, $3, $4, $5)`,
        [user.id, user.email, otpHash, tempToken, expiresAt]
      );

      try {
        const twoFaMail = buildVerificationCodeEmail({
          req,
          recipientName: user.name || user.email,
          recipientEmail: user.email,
          otp,
          purposeAction: 'sign in to',
          clientIp
        });
        await sendBrandedEmail({
          to: user.email,
          from: twoFaMail.from,
          replyTo: twoFaMail.replyTo,
          subject: twoFaMail.subject,
          html: twoFaMail.html,
          text: twoFaMail.text,
          emailType: 'admin_2fa_otp',
          templateKey: 'security_alert',
          transactional: true
        });
      } catch (mailErr) {
        console.error('[AUTH 2FA] Error sending 2FA OTP:', mailErr.message);
      }

      return res.json({
        ok: true,
        requires_2fa: true,
        temp_token: tempToken,
        email_masked: user.email.replace(/(.{2})(.*)(@.*)/, '$1***$3'),
        has_totp: !!user.two_factor_secret,
        message: `Security code sent to ${user.email}. Enter the 6-digit OTP to proceed.`
      });
    }

    // Check carrier subscription & cancellation state
    if (isCarrierRole(user.role)) {
      const access = await getCarrierAccess(user.id, user.email);
      if (!access.allowed) {
        if (access.reason === 'canceled' || user.weekly_plan === 'canceled') {
          return res.status(403).json({
            error: 'Your subscription was canceled and your portal access has ended. Contact Shipping Wish support to reactivate.'
          });
        }
        if (access.reason === 'pending_card' || user.weekly_plan === 'pending_card') {
          return res.status(403).json({
            error: 'Card capture required. Please complete signup to activate your 7-day free trial ($0 due today).',
            checkoutUrl: '/signup'
          });
        }
        if (access.reason === 'trial_expired') {
          return res.status(403).json({
            error: 'Your 7-day free trial has ended. Please restart your weekly subscription on Stripe to continue.',
            checkoutUrl: access.checkoutUrl || '/checkout?plan=solo_weekly'
          });
        }
        return res.status(403).json({
          error: access.message || 'Subscription required to access the carrier portal.',
          checkoutUrl: access.checkoutUrl || '/checkout?plan=solo_weekly'
        });
      }
    }

    // Update IP for existing users if missing or on login
    await pool.query('UPDATE users SET signup_ip = $1 WHERE id = $2', [clientIp, user.id]);

    const sessionInfo = await registerActiveSession(user, req);
    const token = signToken(user, sessionInfo.sessionId);
    setAuthCookie(res, token);
    const userOut = {
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
      company_name: user.company_name,
      phone: user.phone,
      mc_number: user.mc_number,
      signup_ip: clientIp,
      weekly_plan: user.weekly_plan
    };
    const payload = { ok: true, token, user: userOut, session: sessionInfo };
    if (isCarrierRole(user.role)) {
      payload.access = await getCarrierAccess(user.id, user.email);
    }

    // Security Alert: Dispatch email notification for account sign-in
    try {
      const userAgent = req.headers['user-agent'] || 'Web Browser';
      const loginTime = new Date().toUTCString();
      const loginBrand = detectEmailBrand(req);
      sendBrandedEmail({
        to: user.email,
        from: loginBrand.from,
        replyTo: loginBrand.replyTo,
        subject: `New sign-in to your ${loginBrand.name} Account`,
        html: `<!DOCTYPE html>
<html lang="en">
<body style="margin:0;padding:24px 12px;background:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;color:#0f172a;">
  <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:10px;overflow:hidden;">
    <tr><td style="padding:18px 24px 14px;border-bottom:1px solid #f1f5f9;">${loginBrand.logoHtml}</td></tr>
    <tr><td style="padding:20px 24px;background:${loginBrand.accentBg};color:#ffffff;font-size:20px;font-weight:700;">New Sign-in Detected</td></tr>
    <tr><td style="padding:24px;font-size:14px;line-height:1.6;color:#1e293b;">
      <p style="margin:0 0 12px;">Dear ${escapeHtml(user.name || user.email)},</p>
      <p style="margin:0 0 16px;">A new sign-in to your ${loginBrand.name} account was detected:</p>
      <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:14px;margin:0 0 16px;font-size:13px;color:#334155;">
        <strong>Time:</strong> ${loginTime}<br>
        <strong>IP Address:</strong> ${escapeHtml(clientIp)}<br>
        <strong>Device / Browser:</strong> ${escapeHtml(userAgent)}
      </div>
      <p style="margin:0;color:#475569;font-size:12.5px;">If this was you, no action is needed. If you did not authorize this sign-in, please reset your password immediately.</p>
    </td></tr>
    <tr><td style="padding:14px 24px;background:#f8fafc;border-top:1px solid #e2e8f0;font-size:11.5px;color:#64748b;">Sincerely,<br><strong>${loginBrand.teamName}</strong><br>${loginBrand.footer}</td></tr>
  </table>
</body>
</html>`,
        text: `New sign-in detected on your ${loginBrand.name} account at ${loginTime} from IP ${clientIp}.`,
        emailType: 'login_alert',
        templateKey: 'login_alert',
        transactional: true
      }).catch(err => console.warn('Login alert email notice:', err.message));
    } catch (e) {
      // Non-blocking
    }

    res.json(payload);
  } catch (err) {
    console.error('Login error:', err);
    res.status(500).json({ error: err.message || 'Could not sign in right now.' });
  }
});

// -------------------------------------------------------------
// Two-Factor Authentication (2FA) Verification & Management
// -------------------------------------------------------------
router.post('/auth/2fa/verify', rateLimit(10, 60000), async (req, res) => {
  const { temp_token, otp } = req.body;
  if (!temp_token || !otp) {
    return res.status(400).json({ error: 'Session token and 6-digit OTP code are required.' });
  }

  const cleanOtp = String(otp).trim().replace(/\s/g, '');

  try {
    const q = await pool.query(
      `SELECT p.*, u.name, u.email, u.role, u.company_name, u.phone, u.mc_number, u.weekly_plan, u.two_factor_secret, u.is_super_admin
       FROM admin_2fa_pending p
       JOIN users u ON u.id = p.user_id
       WHERE p.temp_token = $1`,
      [temp_token]
    );

    if (q.rows.length === 0) {
      return res.status(400).json({ error: 'Invalid or expired 2FA session. Please log in again.' });
    }

    const row = q.rows[0];

    if (new Date(row.expires_at) < new Date()) {
      await pool.query('DELETE FROM admin_2fa_pending WHERE id = $1', [row.id]);
      return res.status(400).json({ error: '2FA code has expired. Please log in again to receive a fresh code.' });
    }

    if (row.attempts >= 5) {
      await pool.query('DELETE FROM admin_2fa_pending WHERE id = $1', [row.id]);
      return res.status(429).json({ error: 'Too many incorrect attempts. Please log in again.' });
    }

    // Check Email OTP with bcrypt
    let otpValid = await bcrypt.compare(cleanOtp, row.otp_hash).catch(() => false);

    // If email OTP didn't match, also check if user entered Google Authenticator TOTP
    if (!otpValid && row.two_factor_secret) {
      otpValid = verifyTotp(row.two_factor_secret, cleanOtp);
    }

    if (!otpValid) {
      await pool.query('UPDATE admin_2fa_pending SET attempts = attempts + 1 WHERE id = $1', [row.id]);
      return res.status(400).json({ error: 'Incorrect 2FA code. Please check your email or authenticator app.' });
    }

    // Clean up pending row
    await pool.query('DELETE FROM admin_2fa_pending WHERE id = $1', [row.id]);

    const user = {
      id: row.user_id,
      name: row.name,
      email: row.email,
      role: row.role,
      company_name: row.company_name,
      phone: row.phone,
      mc_number: row.mc_number,
      weekly_plan: row.weekly_plan,
      is_super_admin: true
    };

    const sessionInfo = await registerActiveSession(user, req);
    const token = signToken(user, sessionInfo.sessionId);
    setAuthCookie(res, token);

    const targetRedirect = (row.role === 'admin') ? '/admin-dashboard' : ((row.role === 'dispatcher') ? '/dispatcher-dashboard' : ((row.role === 'sales_rep') ? '/sales-dashboard' : '/superadmin-command'));

    return res.json({
      ok: true,
      token,
      user,
      redirect: targetRedirect,
      message: 'Authentication successful. Access granted.'
    });
  } catch (err) {
    console.error('[AUTH 2FA verify error]:', err);
    return res.status(500).json({ error: 'Could not verify 2FA code right now.' });
  }
});

router.post('/auth/2fa/resend', rateLimit(3, 60000), async (req, res) => {
  const { temp_token } = req.body;
  if (!temp_token) return res.status(400).json({ error: 'Session token is required.' });

  try {
    const q = await pool.query(
      `SELECT p.id, p.user_id, u.email, u.name
       FROM admin_2fa_pending p
       JOIN users u ON u.id = p.user_id
       WHERE p.temp_token = $1`,
      [temp_token]
    );

    if (q.rows.length === 0) {
      return res.status(400).json({ error: 'Session not found. Please log in again.' });
    }

    const row = q.rows[0];
    const otp = Math.floor(100000 + Math.random() * 900000).toString();
    const otpHash = await bcrypt.hash(otp, 10);
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

    await pool.query(
      `UPDATE admin_2fa_pending SET otp_hash = $1, attempts = 0, expires_at = $2 WHERE id = $3`,
      [otpHash, expiresAt, row.id]
    );

    const clientIp = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || req.ip || '').split(',')[0].trim();

    const resendMail = buildVerificationCodeEmail({
      req,
      recipientName: row.name || row.email,
      recipientEmail: row.email,
      otp,
      purposeAction: 'sign in to',
      clientIp
    });

    await sendBrandedEmail({
      to: row.email,
      from: resendMail.from,
      replyTo: resendMail.replyTo,
      subject: resendMail.subject,
      html: resendMail.html,
      text: resendMail.text,
      emailType: 'admin_2fa_otp',
      templateKey: 'security_alert',
      transactional: true
    });

    res.json({ ok: true, message: `A fresh 2FA code has been sent to ${row.email}` });
  } catch (err) {
    console.error('2fa resend error:', err);
    res.status(500).json({ error: 'Could not resend 2FA code.' });
  }
});

// Setup Google Authenticator TOTP
router.get('/auth/2fa/totp-setup', requireAuth, requireSuperAdmin, async (req, res) => {
  try {
    const secret = generateBase32Secret(20);
    const otpauthUrl = getOtpAuthUrl(secret, req.user.email, 'ShippingWish Multi-Brand');
    res.json({
      ok: true,
      secret,
      otpauthUrl,
      email: req.user.email
    });
  } catch (err) {
    res.status(500).json({ error: 'Could not generate TOTP setup.' });
  }
});

// Enable Google Authenticator TOTP
router.post('/auth/2fa/totp-enable', requireAuth, requireSuperAdmin, async (req, res) => {
  const { secret, code } = req.body;
  if (!secret || !code) return res.status(400).json({ error: 'Secret and verification code are required.' });

  const isValid = verifyTotp(secret, code);
  if (!isValid) return res.status(400).json({ error: 'Invalid authenticator code. Check your app and try again.' });

  try {
    await pool.query(
      `UPDATE users SET two_factor_secret = $1, two_factor_enabled = true WHERE id = $2`,
      [secret, req.user.id]
    );
    res.json({ ok: true, message: 'Google Authenticator 2FA has been successfully enabled on your account!' });
  } catch (err) {
    res.status(500).json({ error: 'Could not save authenticator secret.' });
  }
});

// Get current user info
router.get('/me', requireAuth, async (req, res) => {
  const clientIp = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || req.ip || '').split(',')[0].trim();
  try {
    await pool.query('UPDATE users SET signup_ip = $1 WHERE id = $2 AND signup_ip IS NULL', [clientIp, req.user.id]);
    const result = await pool.query(
      `SELECT id, name, email, role, company_name, phone, mc_number, dot_number, address, is_suspended, signup_ip, created_at, trial_ends_at, email_verified_at, weekly_plan
       FROM users WHERE id = $1`,
      [req.user.id]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'User not found.' });
    const user = result.rows[0];
    if (user.deleted_at) {
      clearAuthCookie(res, req);
      return res.status(403).json({ error: 'Account removed. Contact admin if this was a mistake.' });
    }
    if (isCarrierRole(user.role) && user.weekly_plan === 'canceled') {
      clearAuthCookie(res, req);
      return res.status(403).json({ error: 'Subscription canceled. Portal access has ended.', reason: 'canceled' });
    }
    const payload = { ok: true, user };
    if (isCarrierRole(user.role)) {
      payload.access = await getCarrierAccess(user.id, user.email);
    }
    res.json(payload);
  } catch (err) {
    res.status(500).json({ error: 'Could not load account.' });
  }
});

// Logout — Terminates current active seat & clears auth cookies
router.all(['/logout', '/signout'], async (req, res) => {
  try {
    const token = extractToken(req);
    if (token) {
      const decoded = jwt.decode(token);
      if (decoded && decoded.session_id) {
        await pool.query('DELETE FROM user_active_sessions WHERE session_id = $1', [decoded.session_id]).catch(() => {});
      }
    }
  } catch {}
  clearAuthCookie(res, req);
  res.json({ ok: true, message: 'Logged out successfully.' });
});

// DAT-Style Live Session Heartbeat & Seat Watchdog
router.get(['/auth/session-heartbeat', '/session-heartbeat'], async (req, res) => {
  const token = extractToken(req);
  if (!token) {
    return res.status(401).json({ ok: false, error: 'Not authenticated', code: 'UNAUTHENTICATED' });
  }

  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    if (!decoded || !decoded.id) {
      return res.status(401).json({ ok: false, error: 'Invalid token', code: 'INVALID_TOKEN' });
    }

    if (decoded.session_id) {
      await ensureSessionTable();
      const sessRes = await pool.query(
        `SELECT id, device_type, last_active_at FROM user_active_sessions WHERE session_id = $1`,
        [decoded.session_id]
      );
      if (sessRes.rows.length === 0) {
        clearAuthCookie(res, req);
        return res.status(401).json({
          ok: false,
          code: 'CONCURRENT_SESSION_TERMINATED',
          error: 'Your session has ended because this account was logged into from another device or computer.'
        });
      }

      // Keep session fresh
      await pool.query(
        `UPDATE user_active_sessions SET last_active_at = now() WHERE session_id = $1`,
        [decoded.session_id]
      ).catch(() => {});
    }

    // Active session count for this account
    const activeCountRes = await pool.query(
      `SELECT count(*) FROM user_active_sessions WHERE user_id = $1`,
      [decoded.id]
    ).catch(() => ({ rows: [{ count: 1 }] }));

    return res.json({
      ok: true,
      active: true,
      user_id: decoded.id,
      session_id: decoded.session_id,
      active_sessions: parseInt(activeCountRes.rows[0]?.count || 1, 10)
    });
  } catch (err) {
    clearAuthCookie(res, req);
    return res.status(401).json({ ok: false, error: 'Session expired', code: 'EXPIRED' });
  }
});

// Change Password for logged in user
router.post('/change-password', requireAuth, async (req, res) => {
  try {
    const { current_password, new_password } = req.body;
    if (!new_password || String(new_password).length < 8) {
      return res.status(400).json({ error: 'New password must be at least 8 characters long.' });
    }

    const userRes = await pool.query('SELECT password_hash FROM users WHERE id = $1', [req.user.id]);
    if (!userRes.rows.length) return res.status(404).json({ error: 'User not found.' });

    // Validate current password if provided
    if (current_password) {
      const valid = await bcrypt.compare(current_password, userRes.rows[0].password_hash);
      if (!valid) return res.status(400).json({ error: 'Current password is incorrect.' });
    }

    const newHash = await bcrypt.hash(new_password, 10);
    await pool.query('UPDATE users SET password_hash = $1 WHERE id = $2', [newHash, req.user.id]);

    res.json({ ok: true, message: 'Password changed successfully!' });
  } catch (err) {
    console.error('Change password error:', err);
    res.status(500).json({ error: 'Failed to change password.' });
  }
});

// ADMIN, SUPER ADMIN & HR: List all users (with role filter)
router.get('/users', requireAuth, requireRole('admin', 'super_admin', 'hr'), async (req, res) => {
  try {
    const { role } = req.query;
    let query = `SELECT id, name, email, role, company_name, phone, mc_number, dot_number, is_suspended, signup_ip, created_at FROM users WHERE deleted_at IS NULL`;
    let params = [];
    if (role) {
      query += ` AND role = $1`;
      params.push(role);
    }
    query += ` ORDER BY created_at DESC`;
    const result = await pool.query(query, params);
    res.json({ users: result.rows });
  } catch (err) {
    res.status(500).json({ error: 'Could not load users.' });
  }
});

// ADMIN, SUPER ADMIN & HR: Create Dispatcher, Sales Rep, Admin, or Carrier account
router.post('/users', requireAuth, requireRole('admin', 'super_admin', 'hr'), async (req, res) => {
  const { name, email, password, role, company_name, phone, mc_number, dot_number, address } = req.body;
  if (!name || !email || !password || !role) {
    return res.status(400).json({ error: 'Name, email, password, and role are required.' });
  }

  if ((role === 'admin' || role === 'super_admin') && req.user.role === 'hr') {
    return res.status(403).json({ error: 'HR managers cannot create Admin or SuperAdmin accounts.' });
  }
  
  if (role === 'super_admin') {
    if (req.user.role !== 'super_admin') {
      return res.status(403).json({ error: 'Only Super Admin can create Super Admin accounts.' });
    }
    const countRes = await pool.query("SELECT COUNT(*) FROM users WHERE role = 'super_admin'");
    if (parseInt(countRes.rows[0].count, 10) >= 2) {
      return res.status(400).json({ error: 'Maximum 2 Super Admin accounts allowed.' });
    }
  }

  if (role === 'admin' && req.user.role !== 'super_admin') {
    return res.status(403).json({ error: 'Only Super Admin can create Admin accounts.' });
  }

  try {
    const existing = await pool.query('SELECT id FROM users WHERE lower(email) = lower($1) AND deleted_at IS NULL', [email]);
    if (existing.rows.length) {
      return res.status(409).json({ error: 'User email already exists.' });
    }
    const hash = await bcrypt.hash(password, 10);
    const result = await pool.query(
      `INSERT INTO users (name, email, password_hash, role, company_name, phone, mc_number, dot_number, address)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING id, name, email, role, company_name, phone`,
      [name, email, hash, role, company_name || null, phone || null, mc_number || null, dot_number || null, address || null]
    );
    res.json({ ok: true, user: result.rows[0] });
  } catch (err) {
    console.error('Create user error:', err);
    res.status(500).json({ error: 'Could not create user.' });
  }
});

// ADMIN, SUPER ADMIN & HR: Suspend/Unsuspend user
router.patch('/users/:id/suspend', requireAuth, requireRole('admin', 'super_admin', 'hr'), async (req, res) => {
  const { suspended } = req.body;
  try {
    const check = await pool.query('SELECT role FROM users WHERE id = $1 AND deleted_at IS NULL', [req.params.id]);
    if (!check.rows.length) return res.status(404).json({ error: 'User not found.' });
    if (check.rows[0].role === 'super_admin' && req.user.role !== 'super_admin') {
      return res.status(403).json({ error: 'Cannot modify a Super Admin account.' });
    }
    if (check.rows[0].role === 'admin' && req.user.role === 'hr') {
      return res.status(403).json({ error: 'HR managers cannot suspend Admin accounts.' });
    }
    await pool.query('UPDATE users SET is_suspended = $1 WHERE id = $2', [Boolean(suspended), req.params.id]);
    res.json({ ok: true, is_suspended: Boolean(suspended) });
  } catch (err) {
    res.status(500).json({ error: 'Could not update user status.' });
  }
});

// ADMIN, SUPER ADMIN & HR: Toggle suspend user
router.patch('/users/:id/toggle-suspend', requireAuth, requireRole('admin', 'super_admin', 'hr'), async (req, res) => {
  try {
    const check = await pool.query('SELECT role, is_suspended FROM users WHERE id = $1 AND deleted_at IS NULL', [req.params.id]);
    if (!check.rows.length) return res.status(404).json({ error: 'User not found.' });
    if (check.rows[0].role === 'super_admin' && req.user.role !== 'super_admin') {
      return res.status(403).json({ error: 'Cannot modify a Super Admin account.' });
    }
    if (check.rows[0].role === 'admin' && req.user.role === 'hr') {
      return res.status(403).json({ error: 'HR managers cannot suspend Admin accounts.' });
    }
    const newStatus = !check.rows[0].is_suspended;
    await pool.query('UPDATE users SET is_suspended = $1 WHERE id = $2', [newStatus, req.params.id]);
    res.json({ ok: true, is_suspended: newStatus });
  } catch (err) {
    console.error('Toggle suspend error:', err);
    res.status(500).json({ error: 'Could not update user status.' });
  }
});

// ADMIN, SUPER ADMIN & HR: Reset a user's password directly from Staff Management
router.patch('/users/:id/password', requireAuth, requireRole('admin', 'super_admin', 'hr'), async (req, res) => {
  const { new_password } = req.body;
  if (!new_password || String(new_password).length < 8) {
    return res.status(400).json({ error: 'New password must be at least 8 characters long.' });
  }
  try {
    const check = await pool.query('SELECT role FROM users WHERE id = $1 AND deleted_at IS NULL', [req.params.id]);
    if (!check.rows.length) return res.status(404).json({ error: 'User not found.' });
    if (check.rows[0].role === 'super_admin' && req.user.role !== 'super_admin') {
      return res.status(403).json({ error: 'Only Super Admin can reset a Super Admin password.' });
    }
    if (check.rows[0].role === 'admin' && req.user.role === 'hr') {
      return res.status(403).json({ error: 'HR managers cannot reset Admin passwords.' });
    }
    const hash = await bcrypt.hash(new_password, 10);
    await pool.query('UPDATE users SET password_hash = $1 WHERE id = $2', [hash, req.params.id]);
    res.json({ ok: true, message: 'Password updated successfully!' });
  } catch (err) {
    console.error('Reset user password error:', err);
    res.status(500).json({ error: 'Could not reset password.' });
  }
});

// ADMIN: Move user to trash (soft delete)
router.delete('/users/:id', requireAuth, requireSuperAdmin, async (req, res) => {
  try {
    const check = await pool.query('SELECT role FROM users WHERE id = $1 AND deleted_at IS NULL', [req.params.id]);
    if (!check.rows.length) return res.status(404).json({ error: 'User not found.' });
    if (check.rows[0].role === 'super_admin') {
      const countRes = await pool.query("SELECT COUNT(*) FROM users WHERE role = 'super_admin' AND deleted_at IS NULL");
      if (parseInt(countRes.rows[0].count, 10) <= 1) {
        return res.status(400).json({ error: 'Cannot delete the only Super Admin account.' });
      }
    }
    await pool.query(
      'UPDATE users SET deleted_at = now(), deleted_by = $2 WHERE id = $1 AND deleted_at IS NULL',
      [req.params.id, req.user.id]
    );
    res.json({ ok: true, message: 'Account moved to Trash. Restore from Trash page if needed.' });
  } catch (err) {
    res.status(500).json({ error: 'Could not move user to trash.' });
  }
});

// List carriers — dispatchers see assigned carriers (or all if admin/super_admin)
router.get('/carriers', requireAuth, requireRole('dispatcher', 'admin', 'super_admin'), async (req, res) => {
  try {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    try {
      const { ensureCarriersSyncedToUsers } = require('../utils/carrier-sync');
      await ensureCarriersSyncedToUsers();
    } catch (_) {}

    let query, params;
    const lateralAdc = `
      LEFT JOIN LATERAL (
        SELECT equipment, empty_zip, prefer_destination, min_rpm, truck_number
        FROM ai_dispatch_carriers a
        WHERE (u.mc_number IS NOT NULL AND u.mc_number <> '' AND a.mc_number = u.mc_number)
           OR (u.phone IS NOT NULL AND u.phone <> '' AND a.phone = u.phone)
           OR lower(a.company_name) = lower(COALESCE(u.company_name, u.name, ''))
        ORDER BY a.created_at DESC
        LIMIT 1
      ) adc ON true
      LEFT JOIN LATERAL (
        SELECT lp.available_date, lp.pickup_location, lp.delivery_preference,
               COALESCE(NULLIF(t.equipment_type, ''), NULLIF(d.equipment_type, '')) AS lp_equipment
        FROM load_plans lp
        JOIN drivers d ON lp.driver_id = d.id
        LEFT JOIN trucks t ON lp.truck_id = t.id
        WHERE d.carrier_id = u.id AND lp.status = 'scheduled'
        ORDER BY lp.available_date ASC, lp.created_at DESC
        LIMIT 1
      ) lplan ON true
    `;
    if (req.user.role === 'dispatcher') {
      query = `
        SELECT u.id, u.name, u.company_name, u.phone, u.email, u.mc_number, u.dot_number,
               u.dispatch_fee_percent, u.equipment_category, u.billing_notes,
               COALESCE(NULLIF(lplan.lp_equipment, ''), NULLIF(adc.equipment, ''), NULLIF(u.equipment_category, ''), '53ft Dry Van') AS equipment,
               COALESCE(NULLIF(lplan.pickup_location, ''), adc.empty_zip) AS empty_zip,
               COALESCE(NULLIF(lplan.delivery_preference, ''), adc.prefer_destination) AS prefer_destination,
               lplan.available_date,
               adc.min_rpm, adc.truck_number
        FROM users u
        LEFT JOIN dispatcher_carriers dc ON dc.carrier_id = u.id
        ${lateralAdc}
        WHERE u.role = 'carrier' AND u.deleted_at IS NULL AND (dc.dispatcher_id = $1 OR dc.dispatcher_id IS NULL)
        ORDER BY u.created_at DESC, u.name ASC`;
      params = [req.user.id];
    } else {
      query = `
        SELECT u.id, u.name, u.company_name, u.phone, u.email, u.mc_number, u.dot_number,
               u.dispatch_fee_percent, u.equipment_category, u.billing_notes,
               COALESCE(NULLIF(lplan.lp_equipment, ''), NULLIF(adc.equipment, ''), NULLIF(u.equipment_category, ''), '53ft Dry Van') AS equipment,
               COALESCE(NULLIF(lplan.pickup_location, ''), adc.empty_zip) AS empty_zip,
               COALESCE(NULLIF(lplan.delivery_preference, ''), adc.prefer_destination) AS prefer_destination,
               lplan.available_date,
               adc.min_rpm, adc.truck_number
        FROM users u
        ${lateralAdc}
        WHERE u.role = 'carrier' AND u.deleted_at IS NULL
        ORDER BY u.created_at DESC, u.name ASC`;
      params = [];
    }
    const result = await pool.query(query, params);
    res.json({ carriers: result.rows });
  } catch (err) {
    res.status(500).json({ error: 'Could not load carriers.' });
  }
});

// ADMIN: Set per-carrier dispatch commission rate
// PATCH /api/carriers/:id/commission
// Body: { dispatch_fee_percent: 5.5, equipment_category: 'box_truck', billing_notes: 'Negotiated rate' }
router.patch('/carriers/:id/commission', requireAuth, requireRole('admin', 'super_admin'), async (req, res) => {
  const { dispatch_fee_percent, equipment_category, billing_notes } = req.body;
  const carrierId = req.params.id;

  if (dispatch_fee_percent === undefined || dispatch_fee_percent === null) {
    return res.status(400).json({ error: 'dispatch_fee_percent is required.' });
  }

  const feeNum = parseFloat(dispatch_fee_percent);
  if (isNaN(feeNum) || feeNum < 0 || feeNum > 50) {
    return res.status(400).json({ error: 'dispatch_fee_percent must be a number between 0 and 50.' });
  }

  // Validate equipment_category
  const validCategories = ['box_truck', 'dry_van', 'reefer', 'flatbed', 'other'];
  const cat = equipment_category || 'dry_van';
  if (!validCategories.includes(cat)) {
    return res.status(400).json({ error: `equipment_category must be one of: ${validCategories.join(', ')}` });
  }

  try {
    const result = await pool.query(
      `UPDATE users
       SET dispatch_fee_percent = $1, equipment_category = $2, billing_notes = $3
       WHERE id = $4 AND role = 'carrier'
       RETURNING id, name, company_name, dispatch_fee_percent, equipment_category, billing_notes`,
      [feeNum, cat, billing_notes || null, carrierId]
    );

    if (!result.rows.length) {
      return res.status(404).json({ error: 'Carrier not found.' });
    }

    res.json({
      ok: true,
      message: `Commission rate updated to ${feeNum}% for ${result.rows[0].company_name || result.rows[0].name}`,
      carrier: result.rows[0]
    });
  } catch (err) {
    console.error('Update commission error:', err);
    res.status(500).json({ error: 'Could not update commission rate.' });
  }
});

// SUPER ADMIN: Assign carrier to dispatcher
router.post('/dispatcher-assignments', requireAuth, requireSuperAdmin, async (req, res) => {
  const { dispatcherId, carrierId } = req.body;
  if (!dispatcherId || !carrierId) {
    return res.status(400).json({ error: 'dispatcherId and carrierId are required.' });
  }
  try {
    await pool.query(
      `INSERT INTO dispatcher_carriers (dispatcher_id, carrier_id) VALUES ($1, $2)
       ON CONFLICT (dispatcher_id, carrier_id) DO NOTHING`,
      [dispatcherId, carrierId]
    );
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Could not assign carrier to dispatcher.' });
  }
});

// GET /api/carriers/:id/commission — Get a carrier's current commission rate
router.get('/carriers/:id/commission', requireAuth, requireRole('dispatcher', 'admin', 'super_admin'), async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, name, company_name, mc_number, dispatch_fee_percent, equipment_category, billing_notes
       FROM users WHERE id = $1 AND role = 'carrier'`,
      [req.params.id]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'Carrier not found.' });
    res.json({ carrier: result.rows[0] });
  } catch (err) {
    res.status(500).json({ error: 'Could not fetch carrier commission.' });
  }
});

// Super admin: remove fake carrier signups (keeps Muhammad Ahsan / email containing ahsan)
router.post('/admin/cleanup-fake-carriers', requireAuth, requireSuperAdmin, async (req, res) => {
  const { confirm } = req.body || {};
  if (confirm !== 'DELETE_FAKE_CARRIERS_EXCEPT_AHSAN') {
    return res.status(400).json({
      error: 'Confirmation required.',
      hint: 'POST with body { "confirm": "DELETE_FAKE_CARRIERS_EXCEPT_AHSAN" }'
    });
  }

  try {
    const keepRes = await pool.query(
      `SELECT id, email, name FROM users
       WHERE role = 'carrier'
         AND (lower(name) LIKE '%ahsan%' OR lower(email) LIKE '%ahsan%')
       ORDER BY created_at ASC`
    );
    const keepIds = keepRes.rows.map((r) => r.id);
    if (!keepIds.length) {
      return res.status(400).json({ error: 'No Ahsan carrier account found — aborting to avoid deleting everyone.' });
    }

    const victims = await pool.query(
      `SELECT id, email, name FROM users
       WHERE role = 'carrier' AND id NOT IN (${keepIds.join(',')})`
    );

    const deleted = [];
    for (const u of victims.rows) {
      const id = u.id;
      await pool.query('DELETE FROM loads WHERE carrier_id = $1', [id]).catch(() => {});
      await pool.query('DELETE FROM trucks WHERE carrier_id = $1', [id]).catch(() => {});
      await pool.query('DELETE FROM drivers WHERE carrier_id = $1', [id]).catch(() => {});
      await pool.query('DELETE FROM trailers WHERE carrier_id = $1', [id]).catch(() => {});
      await pool.query('DELETE FROM documents WHERE carrier_id = $1', [id]).catch(() => {});
      await pool.query('DELETE FROM dispatcher_carriers WHERE carrier_id = $1', [id]).catch(() => {});
      await pool.query('DELETE FROM billing_subscriptions WHERE user_id = $1', [id]).catch(() => {});
      await pool.query('DELETE FROM signup_pending WHERE lower(email) = lower($1)', [u.email]).catch(() => {});
      await pool.query('DELETE FROM users WHERE id = $1', [id]);
      deleted.push({ id: u.id, email: u.email, name: u.name });
    }

    const trialEnds = new Date();
    trialEnds.setDate(trialEnds.getDate() + TRIAL_DAYS);
    for (const k of keepRes.rows) {
      await pool.query(
        `UPDATE users SET trial_ends_at = $1, email_verified_at = COALESCE(email_verified_at, now()) WHERE id = $2`,
        [trialEnds, k.id]
      );
    }

    await pool.query(
      `DELETE FROM crm_leads WHERE status = 'new' AND lower(email) NOT IN (SELECT unnest($1::text[]))`,
      [keepRes.rows.map((r) => String(r.email).toLowerCase())]
    ).catch(() => {});

    res.json({
      ok: true,
      kept: keepRes.rows,
      deletedCount: deleted.length,
      deleted,
      trialResetUntil: trialEnds.toISOString()
    });
  } catch (err) {
    console.error('cleanup-fake-carriers:', err);
    res.status(500).json({ error: 'Cleanup failed.', detail: err.message });
  }
});

module.exports = router;
