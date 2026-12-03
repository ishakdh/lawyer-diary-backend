const cron = require('node-cron');
const db = require('../config/db');
const pricing = require('../utils/pricing');

/**
 * Nightly subscription processing:
 *  1. Warn users whose plan ends in 2 days
 *  2. Renew expired accounts for 1 month from their wallet, using the same
 *     plan prices the app shows (system_settings.subscription_tiers)
 * Staff accounts are skipped; they follow their lawyer's account.
 */
async function processSubscriptions() {
    console.log('[BILLING ENGINE] Starting midnight subscription processing...');

    const tiers = await pricing.getTiers();

    // TASK 1: 2-day warning
    const warningRes = await db.query(`
        SELECT id, full_name
        FROM users
        WHERE DATE(trial_ends_at) = CURRENT_DATE + INTERVAL '2 days'
          AND COALESCE(role, 'lawyer') <> 'staff'
          AND is_active IS NOT FALSE
    `);

    for (const user of warningRes.rows) {
        try {
            const clientCount = await pricing.countActiveClients(user.id);
            const tier = pricing.tierForClientCount(tiers, clientCount);
            const price = pricing.monthlyPrice(tier);
            const msg = price > 0
                ? `Your subscription plan will expire in 2 days. Please keep at least ৳${price} in your wallet so your ${pricing.tierName(tier)} plan renews automatically.`
                : 'Your free plan will renew automatically in 2 days.';
            await db.query(
                `INSERT INTO notifications (user_id, title, message, type) VALUES ($1, $2, $3, 'WARNING')`,
                [String(user.id), 'Subscription Expiring Soon', msg]
            );
        } catch (err) {
            console.warn(`[BILLING] Could not send notification to ${user.full_name}:`, err.message);
        }
    }

    // TASK 2: renew expired accounts
    const expiredUsersRes = await db.query(`
        SELECT id, full_name, wallet_balance
        FROM users
        WHERE trial_ends_at <= CURRENT_TIMESTAMP
          AND COALESCE(role, 'lawyer') <> 'staff'
          AND COALESCE(is_admin, false) = false
          AND is_active IS NOT FALSE
    `);

    for (const user of expiredUsersRes.rows) {
        try {
            const clientCount = await pricing.countActiveClients(user.id);
            const tier = pricing.tierForClientCount(tiers, clientCount);
            const amountDue = pricing.monthlyPrice(tier);
            const name = pricing.tierName(tier);

            if (amountDue === 0) {
                await db.query(`UPDATE users SET trial_ends_at = NOW() + INTERVAL '1 month' WHERE id = $1`, [user.id]);
                console.log(`[BILLING] ${user.full_name}: ${clientCount} clients (${name}, free). Extended 1 month.`);
                continue;
            }

            // Charge only if the balance covers it (single statement, no double charge)
            const charged = await db.query(`
                UPDATE users
                SET wallet_balance = wallet_balance - $1,
                    trial_ends_at = NOW() + INTERVAL '1 month'
                WHERE id = $2 AND COALESCE(wallet_balance, 0) >= $1 AND trial_ends_at <= NOW()
                RETURNING wallet_balance
            `, [amountDue, user.id]);

            if (charged.rows.length > 0) {
                await db.query(`
                    INSERT INTO wallet_transactions (user_id, amount, transaction_type, description)
                    VALUES ($1, $2, 'SUBSCRIPTION_FEE', $3)
                `, [String(user.id), -amountDue, `Monthly Subscription Auto-Renewal: ${name}`]);
                console.log(`[BILLING] SUCCESS: Deducted ৳${amountDue} from ${user.full_name}. Extended 1 month.`);
            } else {
                console.log(`[BILLING] ${user.full_name}: insufficient funds (Balance: ৳${user.wallet_balance}, Needed: ৳${amountDue}). Account stays expired.`);
            }
        } catch (err) {
            // One bad account must not stop billing for everyone else
            console.error(`[BILLING] Error processing ${user.full_name}:`, err.message);
        }
    }
    console.log('[BILLING ENGINE] Midnight processing complete.');
}

// Runs every night at 00:01
cron.schedule('1 0 * * *', () => {
    processSubscriptions().catch(error => console.error('[BILLING ENGINE] Error processing subscriptions:', error));
});

module.exports = { processSubscriptions };
