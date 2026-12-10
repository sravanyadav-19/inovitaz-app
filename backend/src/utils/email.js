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
 * Design system (approved showcase — 7 mails, one shell):
 *  - White page, white card, navy banner (white lockup + fan rays) on top.
 *  - Optional hero illustration per mail, Palatino Linotype typography.
 *  - Footer: navy lockup + support link + social chips + copyright.
 *  - All imagery is hosted WebP (tiny + fast). Email clients can only load
 *    hosted absolute URLs — relative paths and base64 are blocked. WebP
 *    renders everywhere modern (Gmail web/mobile); ancient Outlook desktop
 *    shows the alt text instead — acceptable for our audience.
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
/* Design system constants                                             */
/* ------------------------------------------------------------------ */
const EMAIL_ASSET_BASE = (process.env.EMAIL_ASSET_BASE || 'https://www.inovitaz.in').replace(/\/+$/, '');

/* Palatino Linotype ships with Windows/Office; Palatino covers macOS —
 * phones fall back to Georgia/serif. Elegant either way. */
const MAIL_FONT = "font-family:'Palatino Linotype',Palatino,'Book Antiqua',Georgia,'Times New Roman',serif;";

/* ?v=N cache-bust: Gmail's image proxy caches aggressively per URL —
 * bump N whenever an asset is replaced so clients re-fetch instead of
 * serving a stale (or previously-failed) cached copy. */
const mailAsset = (name) => `${EMAIL_ASSET_BASE}/mail/${name}.webp?v=3`;

/* ------------------------------------------------------------------ */
/* Shared shell — every transactional mail wears this.                 */
/*                                                                     */
/* mailShell({ preheader, hero, heading, bodyHtml, cta })              */
/*   hero: asset name without extension (verify|reset|receipt|build|   */
/*         delivered|support|query) — optional                         */
/*   cta:  { text, link } — optional                                   */
/* ------------------------------------------------------------------ */
const mailShell = ({ preheader, hero, heading, bodyHtml, cta }) => {
  const year = new Date().getFullYear();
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
<body style="margin:0;padding:0;background-color:#ffffff;${MAIL_FONT}-webkit-text-size-adjust:100%;-ms-text-size-adjust:100%;">
  <!-- Preheader: the preview line seen in the inbox list -->
  <div style="display:none;overflow:hidden;line-height:1px;opacity:0;max-height:0;max-width:0;">${preheader}</div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#ffffff;padding:32px 12px;${MAIL_FONT}">
    <tr>
      <td align="center">
        <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background-color:#ffffff;border:1px solid #e8edf5;border-radius:18px;overflow:hidden;${MAIL_FONT}">

          <!-- Navy banner: white lockup + fan rays (baked image) -->
          <tr>
            <td style="padding:0;">
              <img src="${mailAsset('banner')}" alt="INOVITAZ — Since 2025" width="600" style="width:100%;display:block;border:0;outline:none;text-decoration:none;" />
            </td>
          </tr>

          ${hero ? `
          <tr>
            <td align="center" style="padding:32px 40px 0 40px;">
              <img src="${mailAsset(hero)}" alt="" width="240" style="width:240px;display:block;border:0;outline:none;text-decoration:none;" />
            </td>
          </tr>` : ''}

          <tr>
            <td align="center" style="padding:24px 48px 0 48px;">
              <h1 style="margin:0;font-size:27px;line-height:1.25;color:#0b1b3f;font-weight:bold;letter-spacing:-0.3px;${MAIL_FONT}">${heading}</h1>
            </td>
          </tr>

          <tr>
            <td style="padding:22px 56px 10px 56px;background-color:#ffffff;${MAIL_FONT}">
              ${bodyHtml}
              ${cta ? `
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:28px 0 12px 0;">
                <tr>
                  <td align="center">
                    <a href="${cta.link}" target="_blank" rel="noopener noreferrer" style="display:inline-block;background-color:#1e6fff;color:#ffffff;text-decoration:none;font-weight:bold;font-size:16px;letter-spacing:0.4px;padding:15px 44px;border-radius:12px;${MAIL_FONT}">${cta.text}&nbsp;&nbsp;&rarr;</a>
                  </td>
                </tr>
              </table>` : ''}
            </td>
          </tr>

          <!-- Footer -->
          <tr><td style="padding:10px 40px 0 40px;"><div style="border-top:1px solid #e8edf5;"></div></td></tr>
          <tr>
            <td style="padding:20px 40px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
                <tr>
                  <td width="140">
                    <img src="${mailAsset('lockup-navy')}" alt="INOVITAZ" width="130" style="width:130px;display:block;border:0;outline:none;text-decoration:none;" />
                  </td>
                  <td align="center" style="border-left:1px solid #e8edf5;padding-left:16px;${MAIL_FONT}">
                    <div style="font-size:12px;color:#64748b;">Need help?</div>
                    <a href="mailto:support@inovitaz.in" style="font-size:13px;color:#1e6fff;font-weight:bold;text-decoration:none;">support@inovitaz.in</a>
                  </td>
                  <td align="right" style="border-left:1px solid #e8edf5;padding-left:16px;">
                    <table role="presentation" cellpadding="0" cellspacing="0">
                      <tr>
                        <td><a href="https://www.youtube.com/@inovitaz/" target="_blank" rel="noopener noreferrer"><img src="${mailAsset('social-youtube')}" alt="YouTube" width="32" height="32" style="width:32px;height:32px;display:block;border:0;border-radius:9px;" /></a></td>
                        <td style="padding-left:7px;"><a href="https://www.instagram.com/inovitaz/" target="_blank" rel="noopener noreferrer"><img src="${mailAsset('social-instagram')}" alt="Instagram" width="32" height="32" style="width:32px;height:32px;display:block;border:0;border-radius:9px;" /></a></td>
                      </tr>
                    </table>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td align="center" style="border-top:1px solid #e8edf5;padding:14px 40px 18px 40px;">
              <div style="font-size:11px;color:#8a94a8;${MAIL_FONT}">&copy; ${year} InovitaZ &middot; All rights reserved.</div>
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

/* Shared inline blocks (same design language, reused by controllers) */
const mailBlocks = {
  /* light project/info card */
  infoCard: (inner) => `
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:22px 0 6px 0;background-color:#f7f9fd;border:1px solid #e5ebf5;border-radius:12px;">
                <tr>
                  <td style="padding:14px 18px;${MAIL_FONT}">${inner}</td>
                </tr>
              </table>`,
  /* centered soft note under the content */
  note: (text) => `
              <p style="margin:20px 0 0 0;font-size:13px;line-height:1.65;color:#64748b;text-align:center;${MAIL_FONT}">${text}</p>`,
  /* fallback link pill under a CTA */
  fallbackLink: (url) => `
              <p style="margin:24px 0 0 0;font-size:13px;color:#64748b;text-align:center;${MAIL_FONT}">Or copy and paste this link into your browser:</p>
              <div style="margin:10px auto 0;background:#eaf2ff;border-radius:8px;padding:10px 20px;font-size:12px;color:#1e6fff;word-break:break-all;text-align:center;max-width:440px;${MAIL_FONT}">${url}</div>`,
  /* paragraph */
  p: (inner) => `<p style="margin:0 0 14px 0;font-size:15px;line-height:1.8;color:#55617a;${MAIL_FONT}">${inner}</p>`,
};

/* ------------------------------------------------------------------ */
/* Mail 01 — Verify Email (fires on signup)                            */
/* ------------------------------------------------------------------ */
const sendVerificationEmail = async (email, name, token, { isResend = false } = {}) => {
  const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:5173';
  const verificationLink = `${frontendUrl}/verify-email?token=${token}`;

  const subject = isResend ? 'Reminder: verify your InovitaZ email' : 'Verify your InovitaZ account';
  const html = mailShell({
    preheader: 'One quick step — confirm your email and your account is active.',
    hero: 'verify',
    heading: 'Verify Your Email Address',
    bodyHtml: `
              ${mailBlocks.p(`<strong style="color:#1e293b;">Hello${name ? ` ${name}` : ''},</strong>`)}
              ${mailBlocks.p(
                isResend
                  ? 'Still not verified? One click below confirms this email address and unlocks your InovitaZ account.'
                  : 'Thank you for registering with InovitaZ. To complete your account setup, please verify your email address by clicking the button below:'
              )}
              ${mailBlocks.fallbackLink(verificationLink)}
              ${mailBlocks.note('This link stays valid for 24 hours. If you didn&rsquo;t create an account, you can safely ignore this email.')}`,
    cta: { text: 'Verify Email Address', link: verificationLink },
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

/* ------------------------------------------------------------------ */
/* Mail 02 — Password Reset (fires on forgot-password)                 */
/* ------------------------------------------------------------------ */
const sendPasswordResetEmail = async (email, name, token) => {
  const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:5173';
  const resetLink = `${frontendUrl}/reset-password/${token}`;

  const subject = 'Reset your InovitaZ password';
  const html = mailShell({
    preheader: 'Reset your password — the link is valid for 1 hour.',
    hero: 'reset',
    heading: 'Reset Your Password',
    bodyHtml: `
              ${mailBlocks.p(`<strong style="color:#1e293b;">Hello${name ? ` ${name}` : ''},</strong>`)}
              ${mailBlocks.p('We received a request to reset the password for your InovitaZ account. Click the button below to choose a new one:')}
              ${mailBlocks.fallbackLink(resetLink)}
              ${mailBlocks.note('This link expires in 1 hour. If this wasn&rsquo;t you, ignore this email &mdash; your password stays exactly as it was.')}`,
    cta: { text: 'Reset Password', link: resetLink },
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
  mailShell,
  mailBlocks,
  MAIL_FONT,
};
