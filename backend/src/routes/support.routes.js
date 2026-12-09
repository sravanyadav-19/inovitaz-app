/**
 * Support Routes — visitor contact form.
 *
 * POST /api/support/contact  { name, email, subject, message }
 *   -> Brevo-emails the team inbox AND auto-replies to the visitor.
 *   Replaces the old `mailto:` buttons, which were silently forced into
 *   the OS default mail app (Outlook) and lost us half the enquiries.
 *
 * Rate-limited upstream by strictLimiter (mounted in server.js).
 */
const express = require('express');
const { body, validationResult } = require('express-validator');
const { sendEmail, mailShell, mailBlocks, MAIL_FONT } = require('../utils/email');
const logger = require('../utils/logger');

const router = express.Router();

const SUPPORT_INBOX = process.env.SUPPORT_INBOX || 'support@inovitaz.in';

// Contact-form payloads are user-authored markup — escape before embedding in HTML emails.
const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

router.post(
  '/contact',
  [
    body('name').trim().isLength({ min: 2, max: 80 }).withMessage('Please tell us your name.'),
    body('email').isEmail().normalizeEmail().withMessage('Please use a valid email address.'),
    body('subject').trim().isLength({ min: 3, max: 150 }).withMessage('Please give the message a subject.'),
    body('message').trim().isLength({ min: 10, max: 2000 }).withMessage('The message needs at least 10 characters.'),
  ],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ success: false, message: errors.array()[0].msg });
    }

    const { name, email, subject, message } = req.body;
    logger.info('📬 Support message received', { from: email, subject });

    try {
      await sendEmail({
        to: SUPPORT_INBOX,
        replyTo: { address: email, name },   // admin Reply answers the visitor directly
        devLogLabel: '📬 [SUPPORT] new contact message',
        devLogLink: `${email} — ${subject}`,
        subject: `[Site support] ${subject}`,
        html: mailShell({
          preheader: `New support query from ${name} — reply directly to this mail.`,
          hero: 'query',
          heading: 'New Support Query',
          bodyHtml: `
              ${mailBlocks.p('A visitor just sent a message from the site contact form.')}
              ${mailBlocks.infoCard(`
                    <div style="font-size:13px;color:#1e293b;${MAIL_FONT}"><strong>From:</strong> ${esc(name)} &lt;${esc(email)}&gt;</div>
                    <div style="font-size:13px;color:#1e293b;margin-top:6px;${MAIL_FONT}"><strong>Subject:</strong> ${esc(subject)}</div>`)}
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:16px 0 6px 0;background-color:#eaf2ff;border-radius:12px;">
                <tr>
                  <td style="padding:16px 18px;">
                    <p style="margin:0;font-size:14px;line-height:1.7;color:#334155;white-space:pre-wrap;${MAIL_FONT}">${esc(message)}</p>
                  </td>
                </tr>
              </table>
              ${mailBlocks.note('<strong style="color:#475569;">How this works:</strong> just hit <strong style="color:#475569;">Reply</strong> in your mail app — the reply-to is already set to the visitor&rsquo;s address, so your answer lands directly in their inbox.')}`,
          cta: { text: 'Reply to Visitor', link: `mailto:${email}` },
        }),
      });

      // Auto-reply to the visitor (never fails the request if this leg errors)
      try {
        await sendEmail({
          to: email,
          devLogLabel: '📬 [SUPPORT] auto-reply',
          devLogLink: `${email} — ${subject}`,
          subject: 'We got your message — InovitaZ support',
          html: mailShell({
            preheader: 'Your message reached the InovitaZ team — a human replies within 24 hours.',
            hero: 'support',
            heading: 'We&rsquo;ve Got Your Message 🙌',
            bodyHtml: `
              ${mailBlocks.p(`Hi <strong style="color:#1e293b;">${esc(name)}</strong>, thank you for reaching out. Your message is with the InovitaZ team:`)}
              ${mailBlocks.infoCard(`
                    <div style="font-size:10px;color:#64748b;text-transform:uppercase;letter-spacing:1.4px;font-weight:bold;${MAIL_FONT}">Your message</div>
                    <div style="font-size:14px;color:#334155;font-style:italic;margin-top:4px;${MAIL_FONT}">&ldquo;${esc(subject)}&rdquo;</div>`)}
              ${mailBlocks.p('A human reads and replies to every message — usually within <strong style="color:#1e293b;">24 hours</strong>.')}
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:18px 0 6px 0;background-color:#f0fdf4;border:1px solid #bbf7d0;border-radius:12px;">
                <tr>
                  <td style="padding:14px 18px;text-align:center;${MAIL_FONT}">
                    <div style="font-size:13px;color:#166534;font-weight:bold;">&#128241; Urgent? (payment / download issues)</div>
                    <div style="font-size:13px;color:#166534;margin-top:3px;">WhatsApp is fastest: <strong>+91 97055 94777</strong></div>
                  </td>
                </tr>
              </table>`,
          }),
        });
      } catch (replyErr) {
        logger.warn('Support auto-reply failed (inbox mail succeeded)', { error: replyErr.message });
      }

      return res.json({
        success: true,
        message: 'Message sent — a human replies within 24 hours.',
      });
    } catch (err) {
      logger.error('Support contact failed', { error: err.message });
      return res.status(500).json({
        success: false,
        message: 'Could not send right now — try WhatsApp or email us directly.',
      });
    }
  }
);

module.exports = router;
