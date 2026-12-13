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
const path = require('path');
const fs = require('fs');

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

// ---------------------------------------------------------------------------
// Welcome email, sent once after a new account is created.
// Attaches the user guide PDF; the logos are embedded inline (cid:) so they show
// without the mail app having to download images.
// ---------------------------------------------------------------------------
const ASSET_DIR = path.join(__dirname, '..', '..', 'assets', 'email');
const GUIDE_PDF = path.join(ASSET_DIR, 'How_to_use_Lawyer_Diary.pdf');
const APP_ICON = path.join(ASSET_DIR, 'lawyer-diary-icon.png');
const COMPANY_LOGO = path.join(ASSET_DIR, 'lindux-logo.png');
const APP_URL = 'https://app.lawyer.linduxbd.com';
const TUTORIAL_URL = 'https://youtu.be/YSzeUx-fX8M';
const SUPPORT_PHONE = '+880 1619-998088';
const COMPANY_ADDRESS = ['Suite-505, 4th Floor, Plot-21, Road-7/D', 'Sector-09, Uttara, Dhaka'];

const buildWelcomeHtml = (name) => `<!doctype html>
<html>
<body style="margin:0;padding:24px 0;background:#f1f5f9;font-family:'Segoe UI',Arial,Helvetica,sans-serif;color:#1e293b;">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr><td align="center" style="padding:0 12px;">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;background:#ffffff;border-radius:12px;overflow:hidden;border:1px solid #e2e8f0;">
  <tr><td style="background:#0a1a4f;padding:22px 28px;">
    <table role="presentation" cellspacing="0" cellpadding="0"><tr>
      <td><img src="cid:ld-icon" width="52" height="52" alt="Lawyer Diary" style="display:block;border-radius:12px;"></td>
      <td style="padding-left:14px;">
        <div style="font-size:20px;font-weight:bold;letter-spacing:1px;color:#fde68a;">LAWYER DIARY</div>
        <div style="font-size:13px;color:#dbeafe;">Your chamber's digital assistant</div>
      </td>
    </tr></table>
  </td></tr>
  <tr><td style="padding:28px 28px 8px;font-size:15px;line-height:1.65;">
    <p style="margin:0 0 14px;">Dear <b>${escapeHtml(name || 'Advocate')}</b>,</p>
    <p style="margin:0 0 14px;">Greetings from <b>Lindux Soft Tech</b>!</p>
    <p style="margin:0 0 14px;">Congratulations &mdash; your <b>Lawyer Diary</b> account has been created successfully. You can now sign in at <a href="${APP_URL}" style="color:#1d4ed8;font-weight:bold;">app.lawyer.linduxbd.com</a> using your registered mobile number and password.</p>
    <p style="margin:0 0 14px;">To help you get started, we have attached the <b>Lawyer Diary User Guide (PDF)</b> to this email. You can also watch our step-by-step video tutorial:</p>
    <p style="margin:0 0 20px;text-align:center;"><a href="${TUTORIAL_URL}" style="display:inline-block;background:#dc2626;color:#ffffff;text-decoration:none;font-weight:bold;padding:11px 26px;border-radius:8px;">&#9654;&nbsp; Watch the Video Tutorial</a></p>
    <div style="background:#fef3c7;border-left:4px solid #f59e0b;padding:10px 14px;border-radius:6px;font-size:14px;margin:0 0 18px;"><b>For your security:</b> please keep your password confidential and do not share it with anyone. Lawyer Diary will never ask for your password by phone, SMS or email. If you have juniors or clerks, create separate Staff IDs for them from your profile menu.</div>
    <p style="margin:0 0 14px;">If you need any help, please call us at <b>${SUPPORT_PHONE}</b>. We are always happy to assist you.</p>
    <p style="margin:0 0 4px;">Warm regards,</p>
    <p style="margin:0 0 22px;"><b>Lawyer Diary Team</b></p>
  </td></tr>
  <tr><td style="border-top:1px solid #e2e8f0;padding:20px 28px;background:#f8fafc;">
    <table role="presentation" cellspacing="0" cellpadding="0"><tr>
      <td style="vertical-align:middle;"><img src="cid:lindux-logo" width="110" alt="Lindux Soft Tech" style="display:block;"></td>
      <td style="padding-left:18px;font-size:12.5px;line-height:1.6;color:#475569;">
        <b style="color:#1e293b;">Lindux Soft Tech</b><br>${COMPANY_ADDRESS.join('<br>')}<br>Phone: ${SUPPORT_PHONE}
      </td>
    </tr></table>
  </td></tr>
</table>
<p style="text-align:center;font-size:11px;color:#94a3b8;margin:14px 0 0;">You received this email because you registered at app.lawyer.linduxbd.com.</p>
</td></tr></table>
</body>
</html>`;

const buildWelcomeText = (name) => [
    `Dear ${name || 'Advocate'},`,
    '',
    'Greetings from Lindux Soft Tech!',
    '',
    `Congratulations - your Lawyer Diary account has been created successfully. You can now sign in at ${APP_URL} using your registered mobile number and password.`,
    '',
    'To help you get started, we have attached the Lawyer Diary User Guide (PDF) to this email. You can also watch our step-by-step video tutorial:',
    TUTORIAL_URL,
    '',
    'For your security: please keep your password confidential and do not share it with anyone. Lawyer Diary will never ask for your password by phone, SMS or email.',
    '',
    `If you need any help, please call us at ${SUPPORT_PHONE}.`,
    '',
    'Warm regards,',
    'Lawyer Diary Team',
    '',
    'Lindux Soft Tech',
    ...COMPANY_ADDRESS,
    `Phone: ${SUPPORT_PHONE}`,
].join('\n');

/**
 * Welcome email with the user guide attached. Never includes the password.
 * Failures are logged and never thrown, so they cannot break registration.
 * @returns {Promise<boolean>}
 */
const sendWelcomeEmail = async ({ to, name }) => {
    if (!to) return false;

    if (!isConfigured) {
        console.log(`\n=== WELCOME EMAIL (SMTP not configured) ===\nTo: ${to} | Name: ${name}\n===========================================\n`);
        return true;
    }

    const attachments = [];
    const addIfExists = (file, extra) => {
        if (fs.existsSync(file)) attachments.push({ path: file, ...extra });
        else console.warn(`[EMAIL] Welcome email asset missing: ${file}`);
    };
    addIfExists(GUIDE_PDF, { filename: 'How_to_use_Lawyer_Diary.pdf', contentType: 'application/pdf' });
    addIfExists(APP_ICON, { filename: 'lawyer-diary-icon.png', cid: 'ld-icon' });
    addIfExists(COMPANY_LOGO, { filename: 'lindux-logo.png', cid: 'lindux-logo' });

    try {
        await transporter.sendMail({
            from: MAIL_FROM,
            to,
            subject: 'Welcome to Lawyer Diary – Your Account Is Ready',
            text: buildWelcomeText(name),
            html: buildWelcomeHtml(name),
            attachments,
        });
        console.log(`[EMAIL] Welcome email sent to ${to}`);
        return true;
    } catch (err) {
        console.error('[EMAIL] Failed to send welcome email:', err.message);
        return false;
    }
};

module.exports = { sendOtpEmail, sendAccountExistsEmail, sendWelcomeEmail, buildWelcomeHtml };
