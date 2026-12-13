const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const db = require('../config/db');
const rateLimit = require('express-rate-limit');
const { sendOtpEmail, sendAccountExistsEmail, sendWelcomeEmail } = require('../utils/email');
const { authenticateToken, requireOwner } = require('../middleware/authenticateToken');

const JWT_SECRET = process.env.JWT_SECRET;

// ---------- OTP / validation helpers ----------
const OTP_TTL_MINUTES = 10;
const MAX_OTP_ATTEMPTS = 5;
const MIN_PASSWORD_LENGTH = 6;

// Email-sending limits (protect inboxes and the Gmail ~500/day quota)
const RESEND_WAIT_SECONDS = 60;     // one code per address per minute
const MAX_CODES_PER_HOUR = 5;       // per email address

// Per-IP limit on the two routes that send email
const otpEmailLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 5,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, message: 'Too many code requests from this network. Please wait 15 minutes and try again.' }
});

/**
 * Per-address throttle. Applied the same way whether or not an account exists,
 * so it reveals nothing. Returns an error message, or null if sending is allowed.
 */
const checkEmailThrottle = async (email) => {
    const result = await db.query(`
        SELECT
            COUNT(*) FILTER (WHERE sent_at > NOW() - make_interval(secs => $2))::int AS last_minute,
            COUNT(*) FILTER (WHERE sent_at > NOW() - INTERVAL '1 hour')::int AS last_hour
        FROM otp_email_log
        WHERE recipient = $1 AND sent_at > NOW() - INTERVAL '1 hour'
    `, [email, RESEND_WAIT_SECONDS]);
    const { last_minute, last_hour } = result.rows[0];
    if (last_minute > 0) return `Please wait ${RESEND_WAIT_SECONDS} seconds before requesting another code.`;
    if (last_hour >= MAX_CODES_PER_HOUR) return 'Too many codes were requested for this email. Please try again in an hour.';
    return null;
};

const logEmailSent = (email) =>
    db.query('INSERT INTO otp_email_log (recipient) VALUES ($1)', [email]).catch(err =>
        console.warn('[OTP] Could not log email send:', err.message));

// Same reply for new and existing accounts (no account enumeration)
const SIGNUP_SENT_MESSAGE = (email) => `We have sent a message to ${email}. Please check your inbox and spam folder.`;
const RESET_SENT_MESSAGE = (email) => `If an account exists for ${email}, a reset code has been sent. Please check your inbox and spam folder.`;

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const normalizeEmail = (email) => String(email || '').trim().toLowerCase();
const isValidEmail = (email) => EMAIL_REGEX.test(email) && email.length <= 255;

// Cryptographically secure 6-digit code
const generateOtp = () => crypto.randomInt(100000, 1000000).toString();

const safeEqual = (a, b) => {
    const bufA = Buffer.from(String(a));
    const bufB = Buffer.from(String(b));
    return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
};

const saveOtpSession = (phone, otpCode, purpose, payload) => db.query(`
    INSERT INTO otp_sessions (phone_number, otp_code, purpose, payload, expires_at, attempts)
    VALUES ($1, $2, $3, $4, NOW() + make_interval(mins => $5), 0)
    ON CONFLICT (phone_number) DO UPDATE
        SET otp_code = EXCLUDED.otp_code,
            purpose = EXCLUDED.purpose,
            payload = EXCLUDED.payload,
            expires_at = EXCLUDED.expires_at,
            attempts = 0;
`, [phone, otpCode, purpose, payload, OTP_TTL_MINUTES]);

/**
 * Checks a submitted OTP. Wrong guesses are counted; after MAX_OTP_ATTEMPTS
 * the code stops working and the user must request a new one.
 * Returns { ok: true, session } or { ok: false, message }.
 */
const checkOtp = async (phone, purpose, submittedCode) => {
    const result = await db.query(
        `SELECT * FROM otp_sessions WHERE phone_number = $1 AND purpose = $2 AND expires_at > NOW()`,
        [phone, purpose]
    );
    const session = result.rows[0];
    if (!session) {
        return { ok: false, message: 'This code has expired. Please request a new one.' };
    }
    if ((session.attempts || 0) >= MAX_OTP_ATTEMPTS) {
        return { ok: false, message: 'Too many wrong attempts. Please request a new code.' };
    }
    if (!safeEqual(String(submittedCode || '').trim(), session.otp_code)) {
        await db.query('UPDATE otp_sessions SET attempts = COALESCE(attempts, 0) + 1 WHERE phone_number = $1', [phone]);
        const left = MAX_OTP_ATTEMPTS - (session.attempts || 0) - 1;
        return {
            ok: false,
            message: left > 0 ? `Incorrect code. ${left} attempt(s) left.` : 'Too many wrong attempts. Please request a new code.'
        };
    }
    return { ok: true, session };
};

const findUserByEmail = async (email) => {
    const result = await db.query(
        'SELECT id, full_name, phone_number, email FROM users WHERE LOWER(email) = $1 LIMIT 1',
        [email]
    );
    return result.rows[0] || null;
};

// SIGN IN (LOGIN) ROUTE
router.post('/login', async (req, res) => {
    const { phone, password } = req.body;

    try {
        if (!phone || !password) return res.status(400).json({ success: false, message: 'Please enter your phone number and password.' });

        const userRes = await db.query('SELECT * FROM users WHERE phone_number = $1', [String(phone).trim()]);
        if (userRes.rows.length === 0) return res.status(400).json({ success: false, message: 'Invalid phone number or password.' });

        const user = userRes.rows[0];
        const isMatch = await bcrypt.compare(password, user.password);
        if (!isMatch) return res.status(400).json({ success: false, message: 'Invalid phone number or password.' });

        if (user.is_active === false) {
            return res.status(403).json({ success: false, message: 'Your account has been deactivated. Please contact support.' });
        }

        await db.query('UPDATE users SET last_login_at = CURRENT_TIMESTAMP WHERE id = $1', [user.id]);
        try {
            await db.query('INSERT INTO activity_logs (user_id, action_type, description) VALUES ($1, $2, $3)', [user.id, 'LOGIN', `${user.role === 'staff' ? 'Staff' : 'Lawyer'} signed into the platform`]);
        } catch (logErr) {
            console.warn('[LOGIN] Could not write activity log:', logErr.message);
        }

        // CRITICAL FIX: If it's a staff member, they use their lawyer's ID to fetch cases!
        const effectiveId = user.role === 'staff' ? user.lawyer_id : user.id;

        const token = jwt.sign({
            id: effectiveId, // Staff acts on behalf of the Lawyer
            actual_user_id: user.id, // Keep their real ID just in case
            role: user.role,
            phone: user.phone_number,
            is_admin: user.is_admin || false
        }, JWT_SECRET, { expiresIn: '7d' });

        res.json({
            success: true,
            message: 'Login successful!',
            token,
            user: {
                id: effectiveId,
                full_name: user.full_name,
                phone: user.phone_number,
                role: user.role,
                is_admin: user.is_admin
            }
        });
    } catch (error) {
        console.error('[LOGIN ERROR]', error);
        res.status(500).json({ success: false, message: 'Server error during login.' });
    }
});

// 1. REGISTER - STEP 1: Validate details and email an OTP
router.post('/register-request', otpEmailLimiter, async (req, res) => {
    const { full_name, password, address, auto_sms_enabled, referred_by_code } = req.body;
    const phone = String(req.body.phone || '').trim();
    const email = normalizeEmail(req.body.email);

    try {
        if (!full_name || !String(full_name).trim() || !phone || !email || !password) {
            return res.status(400).json({ success: false, message: 'Please fill in your name, phone number, email and password.' });
        }
        if (!isValidEmail(email)) {
            return res.status(400).json({ success: false, message: 'Please enter a valid email address.' });
        }
        if (String(password).length < MIN_PASSWORD_LENGTH) {
            return res.status(400).json({ success: false, message: `Password must be at least ${MIN_PASSWORD_LENGTH} characters.` });
        }

        const throttle = await checkEmailThrottle(email);
        if (throttle) return res.status(429).json({ success: false, message: throttle });

        // If the phone or email is already registered, email a notice instead of a code.
        // The reply is identical either way, so this can't be used to check who is registered.
        const phoneExists = await db.query('SELECT 1 FROM users WHERE phone_number = $1', [phone]);
        if (phoneExists.rows.length > 0 || await findUserByEmail(email)) {
            await sendAccountExistsEmail({ to: email });
            await logEmailSent(email);
            return res.json({ success: true, message: SIGNUP_SENT_MESSAGE(email) });
        }

        // Hash now so the plain password is never stored, even temporarily
        const passwordHash = await bcrypt.hash(password, await bcrypt.genSalt(10));
        const otpCode = generateOtp();
        const payload = {
            full_name: String(full_name).trim(),
            email,
            password_hash: passwordHash,
            address,
            auto_sms_enabled,
            referred_by_code
        };

        await saveOtpSession(phone, otpCode, 'REGISTER', payload);

        const sent = await sendOtpEmail({ to: email, code: otpCode, purpose: 'REGISTER', name: payload.full_name, minutes: OTP_TTL_MINUTES });
        if (!sent) {
            return res.status(502).json({ success: false, message: 'Could not send the verification email. Please check the address and try again.' });
        }
        await logEmailSent(email);

        res.json({ success: true, message: SIGNUP_SENT_MESSAGE(email) });
    } catch (error) {
        console.error('[REGISTER REQUEST ERROR]', error);
        res.status(500).json({ success: false, message: 'Server error requesting registration.' });
    }
});

// 2. REGISTER - STEP 2: Verify OTP and create the account
router.post('/register-verify', async (req, res) => {
    const phone = String(req.body.phone || '').trim();
    const { otp_code } = req.body;

    try {
        const check = await checkOtp(phone, 'REGISTER', otp_code);
        if (!check.ok) return res.status(400).json({ success: false, message: check.message });

        const pendingUser = check.session.payload || {};
        const email = normalizeEmail(pendingUser.email);

        // Someone may have registered the same phone/email while this code was pending
        const phoneExists = await db.query('SELECT 1 FROM users WHERE phone_number = $1', [phone]);
        if (phoneExists.rows.length > 0) return res.status(400).json({ success: false, message: 'Phone number already registered.' });
        if (email && await findUserByEmail(email)) return res.status(400).json({ success: false, message: 'This email is already registered.' });

        const settingsRes = await db.query(`SELECT setting_key, setting_value FROM system_settings WHERE setting_key IN ('default_free_trial_months', 'referral_bonus_months')`);
        let defaultTrialMonths = 1;
        let referralBonusMonths = 1;
        settingsRes.rows.forEach(row => {
            const value = parseInt(row.setting_value, 10);
            if (Number.isNaN(value)) return;
            if (row.setting_key === 'default_free_trial_months') defaultTrialMonths = value;
            if (row.setting_key === 'referral_bonus_months') referralBonusMonths = value;
        });

        let referrerId = null;
        let totalTrialMonths = defaultTrialMonths;

        if (pendingUser.referred_by_code) {
            const codeToTry = String(pendingUser.referred_by_code).trim().toUpperCase();
            const promoRes = await db.query('SELECT free_months FROM promotional_codes WHERE code = $1 AND is_active = true AND valid_until >= CURRENT_DATE', [codeToTry]);
            if (promoRes.rows.length > 0) {
                totalTrialMonths += parseInt(promoRes.rows[0].free_months, 10) || 0;
            } else {
                const referrerRes = await db.query('SELECT id FROM users WHERE referral_code = $1', [codeToTry]);
                if (referrerRes.rows.length > 0) {
                    referrerId = referrerRes.rows[0].id;
                    totalTrialMonths += referralBonusMonths;
                }
            }
        }

        // Sessions created before this update stored the plain password; hash it here
        const hashedPassword = pendingUser.password_hash
            || await bcrypt.hash(String(pendingUser.password || ''), await bcrypt.genSalt(10));
        const newReferralCode = crypto.randomBytes(3).toString('hex').toUpperCase();

        const insertQuery = `
            INSERT INTO users (full_name, email, password, phone_number, address, referral_code, referred_by, trial_ends_at, auto_sms_enabled, last_login_at)
            VALUES ($1, $2, $3, $4, $5, $6, $7, CURRENT_TIMESTAMP + make_interval(months => $8), $9, CURRENT_TIMESTAMP)
                RETURNING id, full_name, phone_number, email, trial_ends_at;
        `;
        const newUser = await db.query(insertQuery, [
            pendingUser.full_name,
            email || `${phone}@lawyerdiary.com`,
            hashedPassword,
            phone,
            pendingUser.address,
            newReferralCode,
            referrerId,
            totalTrialMonths,
            (pendingUser.auto_sms_enabled === true)
        ]);

        if (referrerId) {
            await db.query(`UPDATE users SET trial_ends_at = trial_ends_at + make_interval(months => $2) WHERE id = $1`, [referrerId, referralBonusMonths]);
        }

        await db.query('DELETE FROM otp_sessions WHERE phone_number = $1', [phone]);
        res.status(201).json({ success: true, message: 'Registration successful!', user: newUser.rows[0] });

        // Welcome email with the user guide. Sent in the background so a slow or
        // failing mail server never delays or breaks the sign-up itself.
        if (email) {
            sendWelcomeEmail({ to: email, name: newUser.rows[0].full_name })
                .catch((err) => console.error('[EMAIL] Welcome email error:', err.message));
        }
    } catch (error) {
        if (error.code === '23505') {
            return res.status(400).json({ success: false, message: 'This phone number or email is already registered.' });
        }
        console.error('[REGISTER VERIFY ERROR]', error);
        res.status(500).json({ success: false, message: 'Server error during registration verification.' });
    }
});

// FORGOT PASSWORD - STEP 1: Email a reset OTP
router.post('/forgot-password-request', otpEmailLimiter, async (req, res) => {
    try {
        const email = normalizeEmail(req.body.email);
        if (!isValidEmail(email)) return res.status(400).json({ success: false, message: 'Please enter a valid email address.' });

        const throttle = await checkEmailThrottle(email);
        if (throttle) return res.status(429).json({ success: false, message: throttle });

        // Same reply whether or not the account exists (no account enumeration)
        const user = await findUserByEmail(email);
        if (user) {
            const otpCode = generateOtp();
            await saveOtpSession(user.phone_number, otpCode, 'RESET', { email });

            const sent = await sendOtpEmail({ to: user.email, code: otpCode, purpose: 'RESET', name: user.full_name, minutes: OTP_TTL_MINUTES });
            if (sent) await logEmailSent(email);
            else console.error(`[FORGOT REQUEST] Reset email to ${email} could not be sent. Check SMTP settings.`);
        } else {
            await logEmailSent(email); // count it anyway so the limits behave the same
        }

        res.json({ success: true, message: RESET_SENT_MESSAGE(email) });
    } catch (err) {
        console.error('[FORGOT REQUEST ERROR]', err);
        res.status(500).json({ success: false, message: 'Server error requesting password reset.' });
    }
});

// FORGOT PASSWORD - STEP 2: Check the OTP (the code is checked again on reset)
router.post('/forgot-password-verify', async (req, res) => {
    try {
        const email = normalizeEmail(req.body.email);
        const user = await findUserByEmail(email);
        if (!user) return res.status(400).json({ success: false, message: 'This code has expired. Please request a new one.' });

        const check = await checkOtp(user.phone_number, 'RESET', req.body.otp_code);
        if (!check.ok) return res.status(400).json({ success: false, message: check.message });

        res.json({ success: true, message: 'Code verified successfully.' });
    } catch (err) {
        console.error('[FORGOT VERIFY ERROR]', err);
        res.status(500).json({ success: false, message: 'Server error verifying code.' });
    }
});

// FORGOT PASSWORD - STEP 3: Set the new password (requires a valid OTP)
router.post('/reset-password', async (req, res) => {
    try {
        const email = normalizeEmail(req.body.email);
        const { otp_code, new_password } = req.body;

        if (!new_password || String(new_password).length < MIN_PASSWORD_LENGTH) {
            return res.status(400).json({ success: false, message: `Password must be at least ${MIN_PASSWORD_LENGTH} characters.` });
        }

        const user = await findUserByEmail(email);
        if (!user) return res.status(400).json({ success: false, message: 'This code has expired. Please request a new one.' });

        const check = await checkOtp(user.phone_number, 'RESET', otp_code);
        if (!check.ok) return res.status(400).json({ success: false, message: check.message });

        const hashedPassword = await bcrypt.hash(new_password, await bcrypt.genSalt(10));
        await db.query('UPDATE users SET password = $1 WHERE id = $2', [hashedPassword, user.id]);
        await db.query('DELETE FROM otp_sessions WHERE phone_number = $1', [user.phone_number]);

        res.json({ success: true, message: 'Password updated successfully.' });
    } catch (err) {
        console.error('[RESET PASSWORD ERROR]', err);
        res.status(500).json({ success: false, message: 'Server error resetting password.' });
    }
});

// PROFILE: the signed-in person's own details (staff see their own, not the lawyer's)
const PLACEHOLDER_EMAIL = /@lawyerdiary\.com$/i;

router.get('/profile', authenticateToken, async (req, res) => {
    try {
        const result = await db.query(
            'SELECT full_name, email, phone_number, address, role FROM users WHERE id = $1',
            [req.user.actual_user_id]
        );
        const user = result.rows[0];
        if (!user) return res.status(404).json({ success: false, message: 'User not found.' });

        res.json({
            success: true,
            profile: {
                full_name: user.full_name || '',
                // Old accounts got a made-up "<phone>@lawyerdiary.com" address; show it as empty
                email: user.email && !PLACEHOLDER_EMAIL.test(user.email) ? user.email : '',
                phone: user.phone_number,
                address: user.address || '',
                role: user.role || 'lawyer'
            }
        });
    } catch (err) {
        console.error('[PROFILE GET ERROR]', err);
        res.status(500).json({ success: false, message: 'Server error loading profile.' });
    }
});

router.put('/profile', authenticateToken, async (req, res) => {
    try {
        if (req.user.is_mirror) {
            return res.status(403).json({ success: false, message: 'Profile changes are not allowed while mirroring an account.' });
        }

        const userId = req.user.actual_user_id;
        const fullName = String(req.body.full_name || '').trim();
        const address = req.body.address === undefined ? undefined : String(req.body.address || '').trim();
        const email = normalizeEmail(req.body.email);
        const newPassword = req.body.new_password ? String(req.body.new_password) : '';
        const currentPassword = req.body.current_password ? String(req.body.current_password) : '';

        if (!fullName) return res.status(400).json({ success: false, message: 'Full name is required.' });

        const userRes = await db.query('SELECT email, password FROM users WHERE id = $1', [userId]);
        const user = userRes.rows[0];
        if (!user) return res.status(404).json({ success: false, message: 'User not found.' });

        const currentEmail = user.email && !PLACEHOLDER_EMAIL.test(user.email) ? user.email.toLowerCase() : '';
        const emailChanged = email !== '' && email !== currentEmail;

        if (email && !isValidEmail(email)) {
            return res.status(400).json({ success: false, message: 'Please enter a valid email address.' });
        }
        if (newPassword && newPassword.length < MIN_PASSWORD_LENGTH) {
            return res.status(400).json({ success: false, message: `New password must be at least ${MIN_PASSWORD_LENGTH} characters.` });
        }

        // Changing the email (used for password resets) or the password needs the current password
        if (emailChanged || newPassword) {
            if (!currentPassword || !(await bcrypt.compare(currentPassword, user.password))) {
                return res.status(400).json({ success: false, message: 'Please enter your current password correctly to change your email or password.' });
            }
        }

        if (emailChanged) {
            const taken = await db.query('SELECT 1 FROM users WHERE LOWER(email) = $1 AND id <> $2', [email, userId]);
            if (taken.rows.length > 0) {
                return res.status(400).json({ success: false, message: 'This email is already used by another account.' });
            }
        }

        const hashed = newPassword ? await bcrypt.hash(newPassword, await bcrypt.genSalt(10)) : null;

        await db.query(`
            UPDATE users
            SET full_name = $1,
                address = COALESCE($2, address),
                email = CASE WHEN $3::boolean THEN $4 ELSE email END,
                password = COALESCE($5, password)
            WHERE id = $6
        `, [fullName, address === undefined ? null : address, emailChanged, email, hashed, userId]);

        if (newPassword) {
            // A password change cancels any pending reset code
            await db.query("DELETE FROM otp_sessions WHERE phone_number = (SELECT phone_number FROM users WHERE id = $1) AND purpose = 'RESET'", [userId]);
        }

        res.json({ success: true, message: 'Profile updated successfully!', full_name: fullName });
    } catch (err) {
        if (err.code === '23505') {
            return res.status(400).json({ success: false, message: 'This email is already used by another account.' });
        }
        console.error('[PROFILE UPDATE ERROR]', err);
        res.status(500).json({ success: false, message: 'Server error updating profile.' });
    }
});

// POST: Add a new Staff Member/Clerk (Only a Lawyer can do this)
router.post('/add-staff', authenticateToken, requireOwner, async (req, res) => {
    const lawyerId = req.user.id;
    const { staff_name, staff_phone, staff_password } = req.body;

    if (!staff_name || !staff_phone || !staff_password || String(staff_password).length < MIN_PASSWORD_LENGTH) {
        return res.status(400).json({ success: false, message: `Please provide name, phone, and a password (min ${MIN_PASSWORD_LENGTH} chars).` });
    }

    try {
        // Ensure the phone number isn't already used by another lawyer or staff
        const userExists = await db.query('SELECT * FROM users WHERE phone_number = $1', [staff_phone]);
        if (userExists.rows.length > 0) {
            return res.status(400).json({ success: false, message: 'This phone number is already registered.' });
        }

        const salt = await bcrypt.genSalt(10);
        const hashedPassword = await bcrypt.hash(staff_password, salt);

        // Insert the staff member, linking them to the lawyer
        await db.query(`
            INSERT INTO users (full_name, phone_number, password, role, lawyer_id, trial_ends_at)
            VALUES ($1, $2, $3, 'staff', $4, CURRENT_TIMESTAMP + INTERVAL '10 years')
        `, [staff_name, staff_phone, hashedPassword, lawyerId]);

        res.json({ success: true, message: 'Staff ID created successfully. They can now log in.' });
    } catch (error) {
        console.error('Add Staff Error:', error);
        res.status(500).json({ success: false, message: 'Server error creating staff ID.' });
    }
});

module.exports = router;