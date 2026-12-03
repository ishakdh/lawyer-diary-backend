// src/server.js
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
require('dotenv').config();

// Login tokens cannot be signed or checked safely without a secret
if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 16) {
    console.error('FATAL: JWT_SECRET is missing or too short (min 16 characters). Set it in the environment.');
    process.exit(1);
}

// 1. Initialize background jobs
require('./cron/reminders');
require('./cron/subscriptions');

const db = require('./config/db');
// Ensure the AI usage logs table exists on startup
const ensureDatabaseTables = async () => {
    try {
        await db.query(`
            CREATE TABLE IF NOT EXISTS ai_usage_logs (
                id SERIAL PRIMARY KEY,
                user_id VARCHAR(255),
                used_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                charged_amount NUMERIC(10,2) DEFAULT 0.00
            );
        `);
        console.log('AI Usage Logs table verified/created successfully.');
    } catch (err) {
        console.error('Table creation warning:', err.message);
    }
};

// Execute table creation
ensureDatabaseTables();

// Import Routes
const authRoutes = require('./routes/authRoutes');
const caseRoutes = require('./routes/caseRoutes');
const hearingRoutes = require('./routes/hearingRoutes');
const walletRoutes = require('./routes/walletRoutes');
const notificationRoutes = require('./routes/notificationRoutes');
const adminRoutes = require('./routes/adminRoutes');
const paymentRoutes = require('./routes/paymentRoutes');
const caseStudyRoutes = require('./routes/caseStudyRoutes');

const app = express();

// Trust Coolify reverse proxy so rate-limiting sees real user IPs
app.set('trust proxy', 1);

// 2. Security Headers
app.use(helmet());

// 3. Strict CORS Configuration
const allowedOrigins = [
    'https://app.lawyer.linduxbd.com',
    'http://localhost:5173',
    'http://localhost:3000'
];

app.use(cors({
    origin: function (origin, callback) {
        // Allow requests with no origin (like mobile apps, curl, or server-to-server healthchecks)
        if (!origin || allowedOrigins.includes(origin)) {
            callback(null, true);
        } else {
            callback(new Error('Blocked by CORS policy'));
        }
    },
    credentials: true
}));

// 4. Rate Limiters (Stop Brute-Force & DDoS)
const globalLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes (FIXED MATH OPERATORS)
    max: 300, // Limit each IP to 300 requests per 15 mins
    message: { success: false, message: 'Too many requests, please try again later.' }
});
app.use('/api', globalLimiter);

const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes (FIXED MATH OPERATORS)
    max: 20, // Strict limit for login/signup attempts
    message: { success: false, message: 'Too many login attempts, please wait 15 minutes.' }
});
app.use('/api/auth', authLimiter);

// 5. Body size limits (THIS FIXES THE IMAGE UPLOAD & QUOTA BUG)
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

const { authenticateToken, requireAdmin } = require('./middleware/authenticateToken');

// Apply Routes
app.use('/api/auth', authRoutes);
app.use('/api/cases', caseRoutes);
app.use('/api/hearings', hearingRoutes);
app.use('/api/wallet', walletRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/payment', paymentRoutes);
app.use('/api/case-study', caseStudyRoutes);

app.get('/', (req, res) => {
    res.status(200).send('Backend is running perfectly!');
});

// Health Check Endpoint
app.get('/api/health', (req, res) => {
    res.status(200).json({ status: 'OK', message: 'Lawyer Diary API is running smoothly' });
});

// Payment gateways (bKash/Nagad numbers) are saved by the Master Admin panel in
// system_settings.payment_gateways and shown on the Top-Up screen via
// /api/payment/gateways. This older endpoint now reads the same setting.
app.get('/api/gateways', authenticateToken, async (req, res) => {
    try {
        const result = await db.query("SELECT setting_value FROM system_settings WHERE setting_key = 'payment_gateways'");
        let gateways = [];
        if (result.rows.length > 0 && result.rows[0].setting_value) gateways = JSON.parse(result.rows[0].setting_value);
        res.json({ success: true, gateways });
    } catch (err) {
        console.error("GET Gateways Error:", err);
        res.status(500).json({ success: false, message: 'Failed to fetch gateways. Please try again later.' });
    }
});

// Saving gateways also writes the shared setting (admin only)
app.post('/api/gateways/save', authenticateToken, requireAdmin, async (req, res) => {
    const { gateways } = req.body;
    if (!Array.isArray(gateways)) {
        return res.status(400).json({ success: false, message: 'Invalid gateway data' });
    }
    try {
        const cleaned = gateways
            .filter(g => g && String(g.number || g.account_number || '').trim() !== '')
            .map(g => ({
                provider: String(g.provider || 'bKash'),
                number: String(g.number || g.account_number).trim(),
                type: String(g.type || g.account_type || 'personal')
            }));
        await db.query(`
            INSERT INTO system_settings (setting_key, setting_value) VALUES ('payment_gateways', $1)
            ON CONFLICT (setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value
        `, [JSON.stringify(cleaned)]);
        res.json({ success: true, message: 'Gateways saved securely' });
    } catch (err) {
        console.error("POST Gateways Error:", err);
        res.status(500).json({ success: false, message: 'Failed to save gateways. Please try again later.' });
    }
});

const PORT = process.env.PORT || 5000;
app.listen(PORT, () => {
    console.log(`Server listening on port ${PORT}`);
});