const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const db = require('../config/db');
const { GoogleGenAI } = require('@google/genai');

const { authenticateToken } = require('../middleware/authenticateToken');
const { getAiPricing } = require('../utils/aiPricing');

// 1. COLLECT & SANITIZE ACTIVE KEYS
const GEMINI_KEYS = [
    process.env.GEMINI_KEY_1, process.env.GEMINI_KEY_2, process.env.GEMINI_KEY_3,
    process.env.GEMINI_KEY_4, process.env.GEMINI_KEY_5, process.env.GEMINI_KEY_6,
    process.env.GEMINI_KEY_7, process.env.GEMINI_KEY_8, process.env.GEMINI_KEY_9,
    process.env.GEMINI_KEY_10, process.env.GEMINI_KEY_11, process.env.GEMINI_KEY_12,
    process.env.GEMINI_KEY_13, process.env.GEMINI_KEY_14, process.env.GEMINI_KEY_15,
    process.env.GEMINI_KEY_16, process.env.GEMINI_KEY_17, process.env.GEMINI_KEY_18,
    process.env.GEMINI_KEY_19, process.env.GEMINI_KEY_20, process.env.GEMINI_KEY_21,
    process.env.GEMINI_KEY_22, process.env.GEMINI_KEY_23, process.env.GEMINI_KEY_24,
    process.env.GEMINI_KEY_25, process.env.GEMINI_KEY_26, process.env.GEMINI_KEY_27,
    process.env.GEMINI_KEY_28, process.env.GEMINI_KEY_29, process.env.GEMINI_KEY_30,
    process.env.GEMINI_API_KEY
].filter(Boolean).map(k => k.trim().replace(/^["']|["']$/g, '')).filter(k => k.length > 10);

let currentKeyIndex = 0;
function getNextApiKey() {
    if (GEMINI_KEYS.length === 0) throw new Error('No valid GEMINI_KEY entries found.');
    const key = GEMINI_KEYS[currentKeyIndex];
    currentKeyIndex = (currentKeyIndex + 1) % GEMINI_KEYS.length;
    return key;
}

const analysisCache = new Map();
const MAX_CACHE_SIZE = 200;

function getCacheKey(payload) {
    return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function saveToCache(key, value) {
    if (analysisCache.size >= MAX_CACHE_SIZE) {
        const firstKey = analysisCache.keys().next().value;
        analysisCache.delete(firstKey);
    }
    analysisCache.set(key, value);
}

// 2. ULTRA-FAST FAILOVER ENGINE (Reverted to your installed @google/genai package)
const FREE_MODELS = ['gemini-3.8-flash', 'gemini-3.5-flash-lite', 'gemini-3.6-flash'];

async function generateWithFailover(contents, preferredModel = 'gemini-3.8-flash') {
    const totalKeys = GEMINI_KEYS.length;
    if (totalKeys === 0) throw new Error('No Gemini API keys configured on server.');

    const modelPool = [preferredModel, ...FREE_MODELS.filter(m => m !== preferredModel)];
    let lastError = null;

    for (const modelName of modelPool) {
        for (let attempt = 0; attempt < Math.min(totalKeys, 6); attempt++) {
            const apiKey = getNextApiKey();
            if (!apiKey) continue;
            const ai = new GoogleGenAI({ apiKey });

            try {
                const result = await Promise.race([
                    ai.models.generateContent({ model: modelName, contents: contents }),
                    new Promise((_, reject) => setTimeout(() => reject(new Error('AI_TIMEOUT')), 20000))
                ]);

                const outputText = result?.text || result?.candidates?.[0]?.content?.parts?.[0]?.text;
                if (outputText && outputText.trim().length > 0) return { text: outputText.trim() };
            } catch (error) {
                lastError = error;
                console.warn(`[AI ROTATOR] Key failed on ${modelName}. Switching...`);
                continue;
            }
        }
    }
    throw lastError || new Error('All AI keys are busy or failed.');
}

// Helper to safely parse user ID as an integer to prevent 500 crashes
function getUserId(req) {
    const rawId = req.user?.id || req.user?.userId || req.user?.sub;
    const parsed = parseInt(rawId, 10);
    return isNaN(parsed) ? null : parsed;
}

// 3. SAFE DATABASE TABLE CREATOR
const ensureUsageTable = async () => {
    try {
        await db.query(`
            CREATE TABLE IF NOT EXISTS ai_usage_logs (
                                                         id SERIAL PRIMARY KEY,
                                                         user_id VARCHAR(255),
                used_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                charged_amount NUMERIC(10,2) DEFAULT 0.00
                );
        `);
    } catch (e) {
        console.error("Failed to ensure ai_usage_logs table:", e.message);
    }
};


// AI uses this month for the chamber (staff share the lawyer's count)
async function countUsesThisMonth(userId) {
    try {
        const usageQuery = await db.query(`
            SELECT COUNT(*) as total_used FROM ai_usage_logs
            WHERE user_id = $1 AND used_at >= date_trunc('month', CURRENT_TIMESTAMP)
        `, [String(userId)]);
        return parseInt(usageQuery.rows[0]?.total_used) || 0;
    } catch (e) {
        return 0;
    }
}

// Decide whether this AI use is free or how much it costs, based on the admin's AI plan.
// Returns { ok: true, price } or { ok: false, status, message }.
async function checkAiAccess(req, userId) {
    const pricing = await getAiPricing();
    if (pricing.mode === 'free' || pricing.price_per_use <= 0) return { ok: true, price: 0 };

    const used = await countUsesThisMonth(userId);
    if (used < pricing.free_per_month) return { ok: true, price: 0 };

    const price = pricing.price_per_use;
    if (req.user.is_staff) {
        return { ok: false, status: 403, message: 'Free AI uses for this month are finished. Only the lawyer can use paid AI from the wallet.' };
    }
    const walletQuery = await db.query('SELECT wallet_balance FROM users WHERE id = $1', [userId]);
    const balance = walletQuery.rows.length > 0 ? parseFloat(walletQuery.rows[0].wallet_balance) || 0 : 0;
    if (balance < price) {
        return { ok: false, status: 402, message: `Your ${pricing.free_per_month} free AI uses for this month are finished. Please top up your wallet (৳${price.toFixed(2)} needed).` };
    }
    return { ok: true, price };
}

// Take the fee from the wallet in one step, so two requests at once can't overspend.
async function chargeWallet(userId, price, type, description) {
    const r = await db.query(
        'UPDATE users SET wallet_balance = wallet_balance - $1 WHERE id = $2 AND wallet_balance >= $1 RETURNING wallet_balance',
        [price, userId]
    );
    if (r.rowCount === 0) return false;
    await db.query(
        `INSERT INTO wallet_transactions (user_id, amount, transaction_type, description) VALUES ($1, $2, $3, $4)`,
        [String(userId), -price, type, description]
    ).catch(() => console.warn('Wallet log skip'));
    return true;
}

// GET: Fetch Quota safely
router.get('/quota', authenticateToken, async (req, res) => {
    const pricing = await getAiPricing();
    const base = { success: true, mode: pricing.mode, free_per_month: pricing.free_per_month, price_per_use: pricing.price_per_use };
    try {
        const userId = getUserId(req);
        if (!userId) return res.json({ ...base, used_this_month: 0, free_remaining: pricing.free_per_month, wallet_balance: 0 });

        await ensureUsageTable();
        const usedThisMonth = await countUsesThisMonth(userId);

        let walletBalance = 0.00;
        try {
            const walletQuery = await db.query('SELECT wallet_balance FROM users WHERE id = $1', [userId]);
            if (walletQuery.rows.length > 0 && walletQuery.rows[0].wallet_balance !== null) {
                walletBalance = parseFloat(walletQuery.rows[0].wallet_balance) || 0.00;
            }
        } catch (wErr) {
            console.warn('Wallet fetch warning:', wErr.message);
        }

        res.json({
            ...base,
            used_this_month: usedThisMonth,
            free_remaining: Math.max(0, pricing.free_per_month - usedThisMonth),
            wallet_balance: walletBalance
        });
    } catch (err) {
        console.error('Quota Route Crash Protected:', err.message);
        res.json({ ...base, used_this_month: 0, free_remaining: pricing.free_per_month, wallet_balance: 0.00 });
    }
});

// POST: Analyze Document Images Safely
router.post('/analyze', authenticateToken, async (req, res) => {
    try {
        const userId = getUserId(req);
        if (!userId) return res.status(401).json({ success: false, message: 'Unauthorized session.' });

        const { images, language } = req.body;
        if (!images || !Array.isArray(images) || images.length === 0) {
            return res.status(400).json({ success: false, message: 'Please provide at least one document image.' });
        }

        const promptLang = language === 'en' ? 'English' : 'Bengali (বাংলা)';
        const cacheKey = getCacheKey({ images, promptLang });
        if (analysisCache.has(cacheKey)) {
            // Same document already analysed: return it again without counting or charging
            return res.json({ success: true, analysis: analysisCache.get(cacheKey), charged: false });
        }

        await ensureUsageTable();

        const access = await checkAiAccess(req, userId);
        if (!access.ok) return res.status(access.status).json({ success: false, message: access.message });

        const legalPrompt = `You are a senior legal research assistant in Bangladesh analyzing legal documents. Include specific legal Section names and numbers.
Review the provided document image(s) thoroughly and formulate your response strictly in ${promptLang}.
CRITICAL RULE: DO NOT use any greetings. DO NOT say "নমস্কার", "আসসালামু আলাইকুম", or "Hello". Start directly with the analysis.
CRITICAL FORMATTING RULES:
1. Deliver your response PARAGRAPH BY PARAGRAPH with double line breaks between them.
2. Use clear, UPPERCASE HEADINGS. DO NOT use markdown asterisks (**) or hashes (#).
Format your analysis covering:
- DOCUMENT CLASSIFICATION
- CORE SUMMARY
- RELEVANT LEGAL SECTIONS & ACTS
- STRONG POINTS
- WEAK POINTS & VULNERABILITIES
- MISSING OR REQUIRED NEXT DOCUMENTS`;

        const imageParts = images.filter(img => img && img.base64).map(img => {
            const base64Data = img.base64.includes(',') ? img.base64.split(',')[1] : img.base64;
            return { inlineData: { data: base64Data, mimeType: img.mimeType || 'image/jpeg' } };
        });

        const contents = [{ role: 'user', parts: [{ text: legalPrompt }, ...imageParts] }];

        const result = await generateWithFailover(contents, 'gemini-3.8-flash');
        saveToCache(cacheKey, result.text);

        let charged = false;
        let chargeAmount = "0.00";

        if (access.price > 0) {
            charged = await chargeWallet(userId, access.price, 'AI_SCAN', 'Paid AI Case Study');
            if (!charged) return res.status(402).json({ success: false, message: 'Not enough wallet balance. Please top up and try again.' });
            chargeAmount = access.price.toFixed(2);
        }

        await db.query('INSERT INTO ai_usage_logs (user_id, charged_amount) VALUES ($1, $2::numeric)', [String(userId), chargeAmount]).catch(e => console.error("Usage log error"));

        return res.json({ success: true, analysis: result.text, charged });

    } catch (err) {
        console.error('Analyze Route Crash Protected:', err.message);
        return res.status(500).json({ success: false, message: 'AI Analysis failed or timed out. Please try again.' });
    }
});

// POST: Follow-up Chat & Voice Safely
router.post('/chat', authenticateToken, async (req, res) => {
    try {
        const userId = getUserId(req);
        if (!userId) return res.status(401).json({ success: false, message: 'Unauthorized session.' });

        const { language, previousAnalysis, chatMessages, newMessage, newAudio } = req.body;
        if (!newMessage && (!newAudio || newAudio.length === 0)) return res.status(400).json({ success: false, message: 'Please provide a message or voice recording.' });

        await ensureUsageTable();
        const isNewDiscussion = !previousAnalysis || previousAnalysis.trim() === '';
        let access = { ok: true, price: 0 };

        if (isNewDiscussion) {
            access = await checkAiAccess(req, userId);
            if (!access.ok) return res.status(access.status).json({ success: false, message: access.message });
        }

        const promptLang = language === 'en' ? 'English' : 'Bengali (বাংলা)';
        let combinedPrompt = `You are a senior legal assistant in Bangladesh. Respond strictly in ${promptLang}. 
CRITICAL RULE: Always Start first chat by the text "আসসালামু আলাইকুম". After send first answer don't say the text "আসসালামু আলাইকুম" this text should be use one time for any single case study. 
Start your response DIRECTLY with the legal advice or answer.
Keep answers clear, direct, including section of law, and practical for an advocate.
Do not use markdown asterisks (**) or hashes (#).\n`;

        if (!isNewDiscussion) combinedPrompt += `\n--- CASE SUMMARY ---\n${previousAnalysis}\n--------------------\n`;

        if (chatMessages && Array.isArray(chatMessages)) {
            for (const msg of chatMessages.slice(-4)) {
                if (msg?.text && !msg.text.includes('🎤')) combinedPrompt += `${msg.role === 'model' ? 'Assistant' : 'Advocate'}: ${msg.text}\n`;
            }
        }

        const userParts = [{ text: combinedPrompt }];
        if (newMessage && newMessage.trim()) userParts.push({ text: `\nAdvocate's Question: ${newMessage.trim()}` });

        if (newAudio && newAudio.length > 0) {
            const parts = newAudio.split(';base64,');
            if (parts.length === 2) {
                userParts.push({ inlineData: { mimeType: parts[0].replace('data:', '').split(';')[0] || 'audio/mp4', data: parts[1] } });
                if (!newMessage) userParts.push({ text: '\nPlease listen to this voice inquiry and provide legal advice.' });
            }
        }

        const result = await generateWithFailover([{ role: 'user', parts: userParts }], 'gemini-3.5-flash-lite');

        let charged = false;
        if (isNewDiscussion) {
            let chargeAmount = "0.00";
            if (access.price > 0) {
                charged = await chargeWallet(userId, access.price, 'AI_CHAT', 'Paid AI Case Discussion');
                if (!charged) return res.status(402).json({ success: false, message: 'Not enough wallet balance. Please top up and try again.' });
                chargeAmount = access.price.toFixed(2);
            }
            await db.query('INSERT INTO ai_usage_logs (user_id, charged_amount) VALUES ($1, $2::numeric)', [String(userId), chargeAmount]).catch(e=>e);
        }

        return res.json({ success: true, reply: result.text, charged });

    } catch (err) {
        console.error('Chat Route Crash Protected:', err.message);
        return res.status(500).json({ success: false, message: 'AI Chat failed to respond. Please try again.' });
    }
});

module.exports = router;