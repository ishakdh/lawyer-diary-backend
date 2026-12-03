// src/utils/pricing.js
// One place for subscription prices, used by:
//   - GET /api/wallet           (shows the plans)
//   - POST /api/wallet/purchase-plan (charges for a plan)
//   - the nightly billing job and bKash auto-renewal
//
// Plans live in system_settings.subscription_tiers, edited from the Master Admin panel:
//   [{ "name": "0 - 15 Cases", "monthly": 0, "annual": 0 }, { "name": "16 - 30 Cases", "monthly": 200 }, ...]
// The numbers in the name are the range of active clients the plan covers.
// A name like "101+ Cases" means 101 and above.
const db = require('../config/db');

const DEFAULT_TIERS = [
    { name: '0 - 15 Cases', monthly: 0 },
    { name: '16 - 30 Cases', monthly: 200 },
    { name: '31 - 50 Cases', monthly: 400 },
    { name: '51 - 100 Cases', monthly: 750 },
    { name: '101+ Cases', monthly: 1500 }
];

const tierName = (tier) => String(tier?.name || tier?.tier_name || '');

const toPrice = (value) => {
    const n = parseFloat(value);
    return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : 0;
};

const monthlyPrice = (tier) => toPrice(tier?.monthly ?? tier?.monthly_price);
const annualPrice = (tier) => toPrice(tier?.annual ?? tier?.annual_price);

// Returns { min, max } client range from a plan name; max is Infinity for "101+"
const tierRange = (tier) => {
    const name = tierName(tier);
    const range = name.match(/(\d+)\s*-\s*(\d+)/);
    if (range) return { min: parseInt(range[1], 10), max: parseInt(range[2], 10) };
    const plus = name.match(/(\d+)\s*\+/);
    if (plus) return { min: parseInt(plus[1], 10), max: Infinity };
    return null;
};

const getTiers = async () => {
    try {
        const result = await db.query("SELECT setting_value FROM system_settings WHERE setting_key = 'subscription_tiers'");
        if (result.rows.length > 0 && result.rows[0].setting_value) {
            const parsed = JSON.parse(result.rows[0].setting_value);
            if (Array.isArray(parsed) && parsed.length > 0) return parsed;
        }
    } catch (err) {
        console.warn('[PRICING] Could not read subscription tiers, using defaults:', err.message);
    }
    return DEFAULT_TIERS;
};

// Same rule as the app's plan screen: unique client names on open cases
const countActiveClients = async (chamberId) => {
    const result = await db.query(`
        SELECT COUNT(DISTINCT LOWER(TRIM(client_name)))::int AS total
        FROM cases
        WHERE chamber_owner_id::text = $1::text AND is_closed = false
    `, [String(chamberId)]);
    return result.rows[0]?.total || 0;
};

// The plan that covers this many clients (falls back to the biggest plan)
const tierForClientCount = (tiers, count) => {
    const match = tiers.find(t => {
        const r = tierRange(t);
        return r && count >= r.min && count <= r.max;
    });
    return match || tiers[tiers.length - 1];
};

module.exports = {
    DEFAULT_TIERS,
    getTiers,
    countActiveClients,
    tierForClientCount,
    tierRange,
    tierName,
    monthlyPrice,
    annualPrice
};
