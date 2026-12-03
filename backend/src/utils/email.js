/**
 * Email Service
 *
 * Sending strategy:
 *  - If BREVO_API_KEY is set  -> send via Brevo's HTTP API (port 443/HTTPS).
 *    This works from hosts that block outbound SMTP (e.g. Render), which is
 *    why SMTP (port 587/465) times out there.
 *  - Else if SMTP_* is set     -> send via nodemailer SMTP (for local Gmail testing).
 *  - Else (dev, no creds)       -> log the email to the console.
 *
 * Handles sending verification and notification emails.
 */

const nodemailer = require('nodemailer');
const logger = require('./logger');

/* ------------------------------------------------------------------ */
/* SMTP fallback (local testing)                                       */
/* ------------------------------------------------------------------ */
const createTransporter = () => {
  if (process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS) {
    return nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: parseInt(process.env.SMTP_PORT || '587'),
      secure: process.env.SMTP_SECURE === 'true',
      auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS,
      },
      connectionTimeout: 10000,
      greetingTimeout: 10000,
      socketTimeout: 15000,
    });
  }

  if (process.env.NODE_ENV !== 'production') {
    logger.warn('SMTP not configured. Emails will be logged but not sent.');
    return null;
  }

  throw new Error('SMTP configuration is required in production');
};

let transporter = null;
const getTransporter = () => {
  if (!transporter) {
    transporter = createTransporter();
  }
  return transporter;
};

/* ------------------------------------------------------------------ */
/* Brevo HTTP API (works from Render — uses HTTPS, not SMTP)           */
/* ------------------------------------------------------------------ */
const parseSender = (from) => {
  // Handles: 'Name' <email@x.com>  | "Name" <email@x.com> | email@x.com
  const m = String(from || '').match(/^"?([^"<]*?)"?\s*<([^>]+)>$/);
  if (m) return { name: (m[1] || '').trim() || 'InovitaZ', email: m[2].trim() };
  return { name: 'InovitaZ', email: String(from || '').trim() };
};

const sendViaBrevoApi = async ({ to, subject, html, replyTo }) => {
  const sender = parseSender(process.env.SMTP_FROM || process.env.BREVO_SENDER || 'InovitaZ <noreply@inovitaz.com>');

  const response = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      'api-key': process.env.BREVO_API_KEY,
    },
    body: JSON.stringify({
      sender: { name: sender.name, email: sender.email },
      to: [{ email: to }],
      subject,
      htmlContent: html,
      ...(replyTo ? { replyTo: { email: replyTo.address || replyTo, name: replyTo.name || 'InovitaZ Support' } } : {}),
    }),
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new Error(`Brevo API ${response.status}: ${detail}`);
  }

  const data = await response.json().catch(() => ({}));
  return { messageId: data.messageId || `brevo-${Date.now()}` };
};

/* ------------------------------------------------------------------ */
/* Core send: picks API vs SMTP vs log                                 */
/* ------------------------------------------------------------------ */
const sendEmail = async ({ to, subject, html, replyTo, devLogLabel, devLogLink }) => {
  // Every outbound mail invites a reply to a HUMAN, not a void.
  const effectiveReplyTo = replyTo || process.env.REPLY_TO_EMAIL || 'support@inovitaz.in';
  // 1) Brevo HTTP API (preferred — works from Render)
  if (process.env.BREVO_API_KEY) {
    const info = await sendViaBrevoApi({ to, subject, html, replyTo: effectiveReplyTo });
    logger.info('✅ Email sent (Brevo API)', { to, messageId: info.messageId });
    return info;
  }

  // 2) nodemailer SMTP (local testing)
  const transport = getTransporter();
  if (transport) {
    const info = await transport.sendMail({
      from: process.env.SMTP_FROM || '"Inovitaz" <noreply@inovitaz.com>',
      to,
      subject,
      html,
      headers: { 'Reply-To': (effectiveReplyTo.address || effectiveReplyTo) },
    });
    logger.info('✅ Email sent (SMTP)', { to, messageId: info.messageId });
    if (process.env.NODE_ENV !== 'production') {
      const previewUrl = nodemailer.getTestMessageUrl(info);
      if (previewUrl) logger.info('📧 Email preview URL', { previewUrl });
    }
    return { messageId: info.messageId };
  }

  // 3) Dev fallback: log only
  logger.info(devLogLabel, { to, link: devLogLink });
  return { preview: devLogLink };
};


/* ------------------------------------------------------------------ */
/* Brand header for every transactional mail: hosted primary logo      */
/* (full wordmark) on a white strip. Email clients can only load       */
/* hosted absolute URLs — relative paths and base64 are blocked.       */
/* ------------------------------------------------------------------ */
const EMAIL_ASSET_BASE = (process.env.EMAIL_ASSET_BASE || 'https://www.inovitaz.in').replace(/\/+$/, '');

const BRAND_HEADER_HTML = `
          <tr>
            <td style="background-color:#ffffff;padding:24px 32px 18px 32px;text-align:center;border-bottom:3px solid #1d4ed8;">
              <img src="${EMAIL_ASSET_BASE}/inovitaz-primary-logo.png" alt="InovitaZ" width="112" height="56" style="height:56px;width:112px;display:inline-block;border:0;outline:none;text-decoration:none;" />
              <div style="margin-top:10px;font-size:11px;color:#64748b;font-weight:600;letter-spacing:1.8px;text-transform:uppercase;">Premium IoT Project Marketplace</div>
            </td>
          </tr>`;

/* ------------------------------------------------------------------ */
/* HTML shell                                                          */
/* ------------------------------------------------------------------ */
const buildEmailHtml = ({ heading, name, intro = [], ctaText, ctaLink, fallbackAnchorText, note, highlights = [] }) => {
  const year = new Date().getFullYear();
  const introHtml = intro
    .map((p) => `<p style="margin:0 0 16px 0;font-size:15px;line-height:1.65;color:#475569;">${p}</p>`)
    .join('');
  const FONT = "font-family:-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;";
  // Optional "what you unlock" list — mirrors the benefit-led copy of the site
  // (plain words, honest products: source code, schematic, build guide).
  const highlightsHtml = highlights.length
    ? `
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:22px 0 6px 0;background-color:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;">
                <tr>
                  <td style="padding:16px 20px;">
                    <p style="margin:0 0 10px 0;font-size:11px;font-weight:700;letter-spacing:1.6px;text-transform:uppercase;color:#94a3b8;">After verification you can</p>
                    ${highlights.map((h) => `<p style="margin:0 0 7px 0;font-size:14px;line-height:1.55;color:#475569;"><span style="color:#16a34a;font-weight:700;">&#10003;</span>&nbsp;&nbsp;${h}</p>`).join('')}
                  </td>
                </tr>
              </table>`
    : '';

  return `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="x-apple-disable-message-reformatting" />
  <meta name="color-scheme" content="light" />
  <meta name="supported-color-schemes" content="light" />
  <title>${heading}</title>
</head>
<body style="margin:0;padding:0;background-color:#f1f5f9;${FONT}-webkit-text-size-adjust:100%;-ms-text-size-adjust:100%;">
  <!-- Preheader: the preview line seen in the inbox list (envelope rule) -->
  <div style="display:none;overflow:hidden;line-height:1px;opacity:0;max-height:0;max-width:0;">${heading} — it takes ten seconds.</div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f1f5f9;padding:32px 12px;${FONT}">
    <tr>
      <td align="center">
        <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background-color:#ffffff;border:1px solid #e2e8f0;border-radius:16px;overflow:hidden;${FONT}">
${BRAND_HEADER_HTML}
          <tr>
            <td style="padding:36px 32px 28px 32px;background-color:#ffffff;">
              <h1 style="margin:0 0 18px 0;font-size:22px;line-height:1.35;font-weight:700;color:#0f172a;">${heading}</h1>
              <p style="margin:0 0 16px 0;font-size:15px;line-height:1.65;color:#475569;">Hi ${name},</p>
              ${introHtml}
              ${highlightsHtml}
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:26px 0 10px 0;">
                <tr>
                  <td align="center">
                    <a href="${ctaLink}" target="_blank" rel="noopener noreferrer" style="display:inline-block;background-color:#2563eb;background-image:linear-gradient(135deg,#2563eb 0%,#1d4ed8 100%);color:#ffffff;text-decoration:none;font-weight:600;font-size:16px;padding:16px 44px;border-radius:12px;">${ctaText}</a>
                  </td>
                </tr>
              </table>
              <p style="margin:14px 0 0 0;font-size:14px;line-height:1.6;color:#64748b;text-align:center;">
                Button not working? <a href="${ctaLink}" target="_blank" rel="noopener noreferrer" style="color:#2563eb;font-weight:600;text-decoration:none;">${fallbackAnchorText}</a>.
              </p>
              ${note ? `<p style="margin:24px 0 0 0;padding-top:20px;border-top:1px solid #e2e8f0;font-size:13px;line-height:1.55;color:#94a3b8;text-align:center;">${note}</p>` : ''}
            </td>
          </tr>
          <tr>
            <td style="padding:20px 32px;background-color:#f8fafc;text-align:center;border-top:1px solid #e2e8f0;">
              <p style="margin:0 0 6px 0;font-size:12px;line-height:1.5;color:#94a3b8;">Questions? Just reply to this email — we read every message.</p>
              <p style="margin:0;font-size:12px;line-height:1.5;color:#b6c2d1;">&copy; ${year} InovitaZ &middot; All rights reserved</p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>
  `.trim();
};

/* ------------------------------------------------------------------ */
/* Public API                                                          */
/* ------------------------------------------------------------------ */
const sendVerificationEmail = async (email, name, token, { isResend = false } = {}) => {
  const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:5173';
  const verificationLink = `${frontendUrl}/verify-email?token=${token}`;

  const subject = isResend ? 'Reminder: verify your InovitaZ email' : 'Verify your InovitaZ account';
  const html = buildEmailHtml({
    heading: 'Verify your email address',
    name,
    intro: isResend
      ? ["Still not verified? One click below confirms this email address and unlocks the whole premium catalog — source code, schematic, and build guide included with every premium project."]
      : ['Welcome to <strong style="color:#0f172a;">InovitaZ</strong>. One quick step: confirm this is your email address and your account is active. It takes ten seconds — then the full premium catalog is yours.'],
    ctaText: 'Verify email address',
    ctaLink: verificationLink,
    fallbackAnchorText: 'open the verification link instead',
    note: "This link expires in 24 hours. If you didn't create an account, you can safely ignore this email.",
    highlights: [
      'Download the full source code, schematic, and build guide of any premium project.',
      'Save projects to your cart and check out securely with Razorpay — digital delivery, nothing ships.',
      'Re-download your purchased projects anytime from your dashboard.',
    ],
  });

  try {
    return await sendEmail({
      to: email,
      subject,
      html,
      devLogLabel: '📧 VERIFICATION EMAIL (not sent - SMTP/API not configured)',
      devLogLink: verificationLink,
    });
  } catch (error) {
    logger.error('❌ Failed to send verification email', { to: email, error: error.message });
    throw error;
  }
};

const sendPasswordResetEmail = async (email, name, token) => {
  const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:5173';
  const resetLink = `${frontendUrl}/reset-password/${token}`;

  const subject = 'Reset your InovitaZ password';
  const html = buildEmailHtml({
    heading: 'Reset your password',
    name,
    intro: ['We got your request to reset the password for your InovitaZ account. Choose a new one below and you will be back in your dashboard in under a minute.'],
    ctaText: 'Reset password',
    ctaLink: resetLink,
    fallbackAnchorText: 'open the reset link instead',
    note: "This link expires in 1 hour. If this wasn't you, ignore this email — your password stays exactly as it was.",
  });

  try {
    return await sendEmail({
      to: email,
      subject,
      html,
      devLogLabel: '📧 PASSWORD RESET EMAIL (not sent - SMTP/API not configured)',
      devLogLink: resetLink,
    });
  } catch (error) {
    logger.error('❌ Failed to send password reset email', { to: email, error: error.message });
    throw error;
  }
};

module.exports = {
  sendVerificationEmail,
  sendPasswordResetEmail,
  sendEmail,
  BRAND_HEADER_HTML,
};
