const express = require('express');
const router = express.Router();
const db = require('../config/db');
const { authenticateToken, requireAdmin, requireOwner } = require('../middleware/authenticateToken');
const pricing = require('../utils/pricing');

// GET /api/wallet - balance, validity, recent transactions and plans
router.get('/', authenticateToken, async (req, res) => {
    try {
        const userId = req.user.id;

        const userResult = await db.query('SELECT wallet_balance, trial_ends_at FROM users WHERE id = $1', [userId]);
        if (userResult.rows.length === 0) {
            return res.status(404).json({ success: false, message: 'User not found' });
        }

        let historyResult = { rows: [] };
        try {
            historyResult = await db.query(
                'SELECT amount, transaction_type, description, created_at FROM wallet_transactions WHERE user_id = $1 ORDER BY created_at DESC LIMIT 10',
                [String(userId)]
            );
        } catch (historyErr) {
            console.warn("History fetch warning:", historyErr.message);
        }

        const subscriptionTiers = await pricing.getTiers();

        res.json({
            success: true,
            balance: userResult.rows[0].wallet_balance || 0,
            trial_ends_at: userResult.rows[0].trial_ends_at,
            transactions: historyResult.rows,
            subscription_tiers: subscriptionTiers
        });
    } catch (error) {
        console.error('[WALLET API] Crash details:', error);
        res.status(500).json({ success: false, message: 'An unexpected server error occurred. Please try again later.' });
    }
});

// GET /api/wallet/referral-stats
router.get('/referral-stats', authenticateToken, async (req, res) => {
    try {
        const userId = req.user.id;

        let referralCode = '';
        let totalReferred = 0;

        try {
            const userRes = await db.query('SELECT referral_code FROM users WHERE id = $1', [userId]);
            if (userRes.rows.length > 0) referralCode = userRes.rows[0].referral_code;

            const countRes = await db.query('SELECT COUNT(*) as total_referred FROM users WHERE referred_by::text = $1', [String(userId)]);
            totalReferred = parseInt(countRes.rows[0].total_referred || 0, 10);
        } catch (dbErr) {
            console.warn("Referral DB Error:", dbErr.message);
        }

        res.json({
            success: true,
            referral_code: referralCode,
            total_referred: totalReferred,
            shareable_link: `https://app.lawyer.linduxbd.com/register?ref=${referralCode}`
        });

    } catch (error) {
        console.error('[REFERRAL API] Error:', error);
        res.status(500).json({ success: false, message: 'An unexpected error occurred. Please try again later.' });
    }
});

// NOTE: POST /api/wallet/topup was removed. It added any amount to the wallet
// without a payment. Money only comes in through /verify-manual (a real bKash/Nagad
// payment matched against the SMS webhook) or an admin's manual recharge.

// POST /api/wallet/verify-manual - claim a bKash/Nagad payment received by the SMS webhook
router.post('/verify-manual', authenticateToken, async (req, res) => {
    try {
        const userId = req.user.id;
        const { senderNumber, amount, trxId, gateway } = req.body;

        if (!senderNumber || !amount || !trxId) {
            return res.status(400).json({ success: false, message: 'Please fill in all 3 fields.' });
        }

        const lawyerPhone = String(senderNumber).replace(/[^0-9]/g, '').slice(-11);
        const lawyerTrx = String(trxId).trim().toUpperCase();
        const lawyerAmount = Math.round(parseFloat(amount) * 100) / 100;

        if (!Number.isFinite(lawyerAmount) || lawyerAmount <= 0) {
            return res.status(400).json({ success: false, message: 'Please enter the exact amount you sent.' });
        }

        // Claim the payment in ONE statement so the same TrxID can never be used twice,
        // even if two requests arrive at the same moment.
        const claim = await db.query(`
            UPDATE payment_webhooks
            SET status = 'SUCCESS', claimed_by_user_id = $4, claimed_at = CURRENT_TIMESTAMP
            WHERE transaction_id = $1
              AND amount = $2
              AND RIGHT(sender_number, 11) = $3
              AND status = 'WAITING FOR REQ'
            RETURNING id, gateway
        `, [lawyerTrx, lawyerAmount, lawyerPhone, String(userId)]);

        if (claim.rows.length === 0) {
            return res.status(400).json({
                success: false,
                message: 'No matching unverified payment found. Verify the TrxID, sending number, and exact amount, or wait a minute if your payment was just completed.'
            });
        }

        await db.query(`UPDATE users SET wallet_balance = COALESCE(wallet_balance, 0) + $1 WHERE id = $2`, [lawyerAmount, userId]);

        await db.query(
            `INSERT INTO wallet_transactions (user_id, amount, transaction_type, description) VALUES ($1, $2, 'TOP_UP', $3)`,
            [String(userId), lawyerAmount, `${claim.rows[0].gateway || gateway || 'bKash'} Top-Up (TrxID: ${lawyerTrx})`]
        );

        // If the account had expired, renew it now from the new balance
        let renewMessage = '';
        try {
            const renewal = await renewIfExpired(userId, 'Account Auto-Recovery');
            if (renewal) renewMessage = ` ${renewal}`;
        } catch (renewErr) {
            console.error('[VERIFY-MANUAL] Auto-renew failed (payment was still credited):', renewErr);
        }

        return res.json({ success: true, message: `৳${lawyerAmount} credited successfully to your wallet balance.${renewMessage}` });

    } catch (err) {
        console.error('verify-manual error:', err);
        return res.status(500).json({ success: false, message: 'Transaction failed due to a server error.' });
    }
});

/**
 * Renews an expired account for 1 month using the plan that matches its
 * active client count. Free plans renew at no cost. Returns a short message
 * when something changed, or null.
 */
async function renewIfExpired(userId, reason) {
    const userRes = await db.query(`SELECT trial_ends_at FROM users WHERE id = $1`, [userId]);
    const user = userRes.rows[0];
    if (!user || (user.trial_ends_at && new Date(user.trial_ends_at) > new Date())) return null;

    const tiers = await pricing.getTiers();
    const clientCount = await pricing.countActiveClients(userId);
    const tier = pricing.tierForClientCount(tiers, clientCount);
    const amountDue = pricing.monthlyPrice(tier);
    const name = pricing.tierName(tier);

    if (amountDue === 0) {
        await db.query(`UPDATE users SET trial_ends_at = NOW() + INTERVAL '1 month' WHERE id = $1`, [userId]);
        return `Your account is active again (${name}, free).`;
    }

    // Deduct only if the balance is enough, in one statement (no double charge)
    const charged = await db.query(`
        UPDATE users
        SET wallet_balance = wallet_balance - $1,
            trial_ends_at = NOW() + INTERVAL '1 month'
        WHERE id = $2 AND COALESCE(wallet_balance, 0) >= $1
          AND (trial_ends_at IS NULL OR trial_ends_at <= NOW())
        RETURNING wallet_balance
    `, [amountDue, userId]);

    if (charged.rows.length === 0) return null;

    await db.query(`
        INSERT INTO wallet_transactions (user_id, amount, transaction_type, description)
        VALUES ($1, $2, 'SUBSCRIPTION_FEE', $3)
    `, [String(userId), -amountDue, `${reason}: ${name}`]);

    return `৳${amountDue} was used to renew your ${name} plan for 1 month.`;
}

// Admin-only maintenance: rename old 'TOPUP' ledger rows to 'TOP_UP'
router.get('/fix-ledger', authenticateToken, requireAdmin, async (req, res) => {
    try {
        await db.query(`UPDATE wallet_transactions SET transaction_type = 'TOP_UP' WHERE transaction_type = 'TOPUP'`);
        res.json({ success: true, message: "Old records fixed! You can now refresh your Admin Dashboard." });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Error fixing ledger.' });
    }
});

// Admin-only maintenance: give every expired account 30 days
router.get('/fix-all-trials', authenticateToken, requireAdmin, async (req, res) => {
    try {
        await db.query(`UPDATE users SET trial_ends_at = NOW() + INTERVAL '30 days' WHERE trial_ends_at <= NOW()`);
        res.json({ success: true, message: "All locked accounts have been granted 30 days!" });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Error fixing trials.' });
    }
});

// POST /api/wallet/purchase-plan  { tierName, planType: 'month' | 'year', amount? }
// The price always comes from the server's plan list; the browser's amount is only
// used to make sure the user saw the current price.
router.post('/purchase-plan', authenticateToken, requireOwner, async (req, res) => {
    try {
        const userId = req.user.id;
        const { tierName, planType, amount } = req.body;

        const type = String(planType || '').toLowerCase();
        const isYear = ['year', 'annual', 'yearly'].includes(type);
        const isMonth = ['month', 'monthly'].includes(type);
        if (!isYear && !isMonth) {
            return res.status(400).json({ success: false, message: 'Please choose a monthly or yearly plan.' });
        }

        const tiers = await pricing.getTiers();
        const tier = tiers.find(t => pricing.tierName(t).trim().toLowerCase() === String(tierName || '').trim().toLowerCase());
        if (!tier) {
            return res.status(400).json({ success: false, message: 'This plan no longer exists. Please refresh and try again.' });
        }

        const cost = isYear ? pricing.annualPrice(tier) : pricing.monthlyPrice(tier);
        if (cost <= 0) {
            return res.status(400).json({ success: false, message: 'This plan is not available for purchase.' });
        }

        if (amount !== undefined && Math.abs(parseFloat(amount) - cost) > 0.001) {
            return res.status(409).json({ success: false, message: `The price of this plan is now ৳${cost}. Please refresh and try again.` });
        }

        // A plan must cover the chamber's current number of active clients
        const range = pricing.tierRange(tier);
        const clientCount = await pricing.countActiveClients(userId);
        if (range && clientCount > range.max) {
            const needed = pricing.tierName(pricing.tierForClientCount(tiers, clientCount));
            return res.status(400).json({
                success: false,
                message: `You have ${clientCount} active clients. Please choose the "${needed}" plan or higher.`
            });
        }

        const months = isYear ? 12 : 1;
        const name = pricing.tierName(tier);

        // Check balance and charge in ONE statement so two clicks can't overspend
        const result = await db.query(`
            UPDATE users
            SET wallet_balance = wallet_balance - $1,
                trial_ends_at = CASE
                    WHEN trial_ends_at IS NULL OR trial_ends_at < NOW() THEN NOW() + make_interval(months => $3)
                    ELSE trial_ends_at + make_interval(months => $3)
                END
            WHERE id = $2 AND COALESCE(wallet_balance, 0) >= $1
            RETURNING wallet_balance, trial_ends_at
        `, [cost, userId, months]);

        if (result.rows.length === 0) {
            return res.status(400).json({ success: false, message: "You don't have enough balance for it, please recharge." });
        }

        await db.query(`
            INSERT INTO wallet_transactions (user_id, amount, transaction_type, description)
            VALUES ($1, $2, 'SUBSCRIPTION_FEE', $3)
        `, [String(userId), -cost, `Purchased ${name} (${isYear ? 'yearly' : 'monthly'})`]);

        res.json({
            success: true,
            message: `Successfully subscribed to the ${name} plan for ${isYear ? '1 year' : '1 month'}! ৳${cost} was charged.`,
            balance: result.rows[0].wallet_balance,
            trial_ends_at: result.rows[0].trial_ends_at
        });
    } catch (err) {
        console.error('[PURCHASE API] Error:', err);
        res.status(500).json({ success: false, message: 'Server error processing purchase.' });
    }
});

module.exports = router;
module.exports.renewIfExpired = renewIfExpired;
