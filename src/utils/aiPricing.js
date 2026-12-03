// AI assistant pricing, set by the master admin (Admin -> AI Plan).
// Stored in system_settings under the key 'ai_pricing' as JSON:
//   { "mode": "free" }                                     -> every AI use is free
//   { "mode": "paid", "free_per_month": 20, "price_per_use": 1 }
//                                                          -> N free uses per month, then price_per_use TK each
const db = require('../config/db');

const DEFAULT_AI_PRICING = { mode: 'free', free_per_month: 20, price_per_use: 1 };

function normalizeAiPricing(value) {
    let v = value;
    if (typeof v === 'string') {
        try { v = JSON.parse(v); } catch { v = {}; }
    }
    if (!v || typeof v !== 'object') v = {};

    const mode = v.mode === 'paid' ? 'paid' : 'free';

    let freePerMonth = parseInt(v.free_per_month, 10);
    if (!Number.isFinite(freePerMonth) || freePerMonth < 0) freePerMonth = DEFAULT_AI_PRICING.free_per_month;
    freePerMonth = Math.min(freePerMonth, 100000);

    let price = Math.round(Number(v.price_per_use) * 100) / 100;
    if (!Number.isFinite(price) || price < 0) price = DEFAULT_AI_PRICING.price_per_use;
    price = Math.min(price, 100000);

    return { mode, free_per_month: freePerMonth, price_per_use: price };
}

async function getAiPricing() {
    try {
        const r = await db.query("SELECT setting_value FROM system_settings WHERE setting_key = 'ai_pricing'");
        if (r.rows.length === 0) return { ...DEFAULT_AI_PRICING };
        return normalizeAiPricing(r.rows[0].setting_value);
    } catch (err) {
        console.warn('AI pricing read failed, using default:', err.message);
        return { ...DEFAULT_AI_PRICING };
    }
}

module.exports = { DEFAULT_AI_PRICING, normalizeAiPricing, getAiPricing };
