// src/utils/email.js
// Sends OTP emails through any SMTP provider (Gmail, Brevo, Resend, ...).
//
// Environment variables (set them in Coolify, never commit them).
// Gmail example:
//   SMTP_HOST=smtp.gmail.com
//   SMTP_PORT=587
//   SMTP_USER=yourapp@gmail.com
//   SMTP_PASS=<16-character Google App Password>
//   MAIL_FROM="Lawyer Diary <yourapp@gmail.com>"   (optional, defaults to SMTP_USER)
//
// If SMTP is not configured, the OTP is printed to the server log instead,
// so the flow can still be tested locally.
const nodemailer = require('nodemailer');

const { SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS } = process.env;
// Gmail only allows sending as the logged-in address, so default to SMTP_USER
const MAIL_FROM = process.env.MAIL_FROM || (SMTP_USER ? `Lawyer Diary <${SMTP_USER}>` : 'Lawyer Diary <no-reply@linduxbd.com>');
const isConfigured = Boolean(SMTP_HOST && SMTP_USER && SMTP_PASS);

const transporter = isConfigured
    ? nodemailer.createTransport({
        host: SMTP_HOST,
        port: Number(SMTP_PORT) || 587,
        secure: Number(SMTP_PORT) === 465, // 587 uses STARTTLS
        // Google shows App Passwords with spaces; strip them in case they were pasted
        auth: { user: SMTP_USER, pass: SMTP_PASS.replace(/\s+/g, '') },
    })
    : null;

if (!isConfigured) {
    console.warn('[EMAIL] SMTP is not configured. OTP codes will be printed to the server log only.');
}

const PURPOSE_TEXT = {
    REGISTER: {
        subject: 'Your Lawyer Diary verification code',
        heading: 'Verify your email',
        line: 'Use this code to finish creating your Lawyer Diary account.',
    },
    RESET: {
        subject: 'Your Lawyer Diary password reset code',
        heading: 'Reset your password',
        line: 'Use this code to reset your Lawyer Diary password. If you did not ask for this, you can ignore this email.',
    },
};

const escapeHtml = (s) => String(s || '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
));

const buildHtml = ({ name, code, heading, line, minutes }) => `
<!doctype html>
<html>
  <body style="margin:0;padding:24px;background:#f1f5f9;font-family:Arial,Helvetica,sans-serif;color:#0f172a;">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0">
      <tr><td align="center">
        <table role="presentation" width="100%" style="max-width:480px;background:#ffffff;border-radius:12px;padding:32px;" cellspacing="0" cellpadding="0">
          <tr><td style="font-size:20px;font-weight:bold;color:#011036;padding-bottom:8px;">Lawyer Diary</td></tr>
          <tr><td style="font-size:16px;font-weight:bold;padding-bottom:12px;">${escapeHtml(heading)}</td></tr>
          <tr><td style="font-size:14px;line-height:1.5;padding-bottom:20px;">
            ${name ? `Hello ${escapeHtml(name)},<br>` : ''}${escapeHtml(line)}
          </td></tr>
          <tr><td align="center" style="padding-bottom:20px;">
            <div style="display:inline-block;font-size:32px;letter-spacing:8px;font-weight:bold;background:#eff6ff;color:#1d4ed8;padding:12px 20px;border-radius:8px;">${escapeHtml(code)}</div>
          </td></tr>
          <tr><td style="font-size:13px;color:#475569;line-height:1.5;">
            This code expires in ${minutes} minutes. Never share it with anyone, including Lawyer Diary staff.
          </td></tr>
        </table>
      </td></tr>
    </table>
  </body>
</html>`;

/**
 * Send a one-time code by email.
 * @param {object} opts
 * @param {string} opts.to       recipient email
 * @param {string} opts.code     6-digit OTP
 * @param {'REGISTER'|'RESET'} opts.purpose
 * @param {string} [opts.name]   recipient name for the greeting
 * @param {number} [opts.minutes] validity shown in the email
 * @returns {Promise<boolean>} true when sent (or logged in dev mode)
 */
const sendOtpEmail = async ({ to, code, purpose, name, minutes = 10 }) => {
    const text = PURPOSE_TEXT[purpose] || PURPOSE_TEXT.REGISTER;

    if (!isConfigured) {
        console.log(`\n=== EMAIL OTP (SMTP not configured) ===\nTo: ${to} | Purpose: ${purpose} | Code: ${code}\n=======================================\n`);
        return true;
    }

    try {
        await transporter.sendMail({
            from: MAIL_FROM,
            to,
            subject: text.subject,
            text: `${text.heading}\n\n${text.line}\n\nYour code: ${code}\n\nThis code expires in ${minutes} minutes. Never share it with anyone.`,
            html: buildHtml({ name, code, heading: text.heading, line: text.line, minutes }),
        });
        console.log(`[EMAIL] ${purpose} OTP sent to ${to}`);
        return true;
    } catch (err) {
        console.error('[EMAIL] Failed to send OTP email:', err.message);
        return false;
    }
};

/**
 * Sent instead of a code when someone signs up with a phone or email that already
 * has an account. The app shows the same "check your email" screen either way,
 * so nobody can find out which phones/emails are registered.
 */
const sendAccountExistsEmail = async ({ to }) => {
    const subject = 'About your Lawyer Diary sign-up';
    const heading = 'You may already have an account';
    const line = 'Someone (hopefully you) tried to create a Lawyer Diary account with this email address, '
        + 'but an account with these details already exists, so no new account was created. '
        + 'You can sign in, or use "Forget Password?" on the sign-in screen to reset your password. '
        + 'If this was not you, you can ignore this email.';

    if (!isConfigured) {
        console.log(`\n=== EMAIL NOTICE (SMTP not configured) ===\nTo: ${to} | ${heading}\n==========================================\n`);
        return true;
    }

    try {
        await transporter.sendMail({
            from: MAIL_FROM,
            to,
            subject,
            text: `${heading}\n\n${line}`,
            html: `<!doctype html><html><body style="margin:0;padding:24px;background:#f1f5f9;font-family:Arial,Helvetica,sans-serif;color:#0f172a;">
<div style="max-width:480px;margin:0 auto;background:#ffffff;border-radius:12px;padding:32px;">
<div style="font-size:20px;font-weight:bold;color:#011036;padding-bottom:8px;">Lawyer Diary</div>
<div style="font-size:16px;font-weight:bold;padding-bottom:12px;">${escapeHtml(heading)}</div>
<div style="font-size:14px;line-height:1.5;">${escapeHtml(line)}</div>
</div></body></html>`,
        });
        console.log(`[EMAIL] Account-exists notice sent to ${to}`);
        return true;
    } catch (err) {
        console.error('[EMAIL] Failed to send notice email:', err.message);
        return false;
    }
};

module.exports = { sendOtpEmail, sendAccountExistsEmail };
