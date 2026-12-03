const express = require('express');
const router = express.Router();
const db = require('../config/db');
const crypto = require('crypto');
const authenticateToken = require('../middleware/authenticateToken');

// Constant-time comparison so the secret can't be guessed by timing
const secretMatches = (provided) => {
    const expected = process.env.SMS_WEBHOOK_SECRET;
    if (!expected || expected.length < 16 || typeof provided !== 'string') return false;
    const a = Buffer.from(provided);
    const b = Buffer.from(expected);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
};

// 0. FETCH PAYMENT GATEWAYS FOR LAWYER TOP UP
router.get('/gateways', authenticateToken, async (req, res) => {
    // ... (Keep your existing gateways code here)
    try {
        const result = await db.query("SELECT setting_value FROM system_settings WHERE setting_key = 'payment_gateways'");
        let gateways = [];
        if (result.rows.length > 0 && result.rows[0].setting_value) gateways = JSON.parse(result.rows[0].setting_value);
        res.json({ success: true, gateways });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Failed to load payment gateways.' });
    }
});

// ✨ NEW: POST /sync-sms (Webhook from Android SMS Reader)
router.post('/sync-sms', async (req, res) => {
    try {
        const { secret_key, senderNumber, trxId, amount, gateway } = req.body;

        if (!process.env.SMS_WEBHOOK_SECRET || process.env.SMS_WEBHOOK_SECRET.length < 16) {
            console.error('[SYNC-SMS] SMS_WEBHOOK_SECRET is not set (min 16 characters). Rejecting all webhook calls.');
            return res.status(503).json({ success: false, message: 'Webhook is not configured' });
        }
        if (!secretMatches(secret_key)) {
            return res.status(403).json({ success: false, message: 'Invalid secret key' });
        }

        if (!trxId || !amount || !senderNumber) {
            return res.status(400).json({ success: false, message: 'Missing parameters' });
        }

        const cleanPhone = String(senderNumber).replace(/[^0-9]/g, '').slice(-11);
        const cleanTrx = String(trxId).trim().toUpperCase();
        const numAmount = Math.round(parseFloat(amount) * 100) / 100;
        if (!Number.isFinite(numAmount) || numAmount <= 0) {
            return res.status(400).json({ success: false, message: 'Invalid amount' });
        }

        // Insert log with initial 'WAITING FOR REQ' status
        await db.query(
            `INSERT INTO payment_webhooks (sender_number, transaction_id, gateway, amount, status)
             VALUES ($1, $2, $3, $4, 'WAITING FOR REQ')
             ON CONFLICT (transaction_id) DO NOTHING`,
            [cleanPhone, cleanTrx, gateway || 'bKash', numAmount]
        );

        return res.json({ success: true, message: 'SMS received and stored in queue' });
    } catch (err) {
        console.error('sync-sms error:', err);
        return res.status(500).json({ success: false, message: 'Server error' });
    }
});



module.exports = router;