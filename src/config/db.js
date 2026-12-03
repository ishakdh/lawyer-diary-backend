const { Pool } = require('pg');
require('dotenv').config();

const poolConfig = process.env.DATABASE_URL
    ? {
        connectionString: process.env.DATABASE_URL,
        max: 20,
        idleTimeoutMillis: 30000,
        connectionTimeoutMillis: 5000,
    }
    : {
        user: process.env.DB_USER,
        password: process.env.DB_PASSWORD,
        host: process.env.DB_HOST,
        port: process.env.DB_PORT,
        database: process.env.DB_NAME,
        max: 20,
        idleTimeoutMillis: 30000,
        connectionTimeoutMillis: 5000,
    };

const pool = new Pool(poolConfig);

pool.on('connect', () => {
    console.log('Successfully connected to the PostgreSQL database.');
});

pool.on('error', (err) => {
    console.error('Unexpected error on idle database client', err);
    process.exit(-1);
});

// Wrap database initialization in an async function to safely use await
(async () => {
    try {
        // Initialize Users Table (if it doesn't exist) and add columns for Staff support
        await pool.query(`
            CREATE TABLE IF NOT EXISTS users (
                id SERIAL PRIMARY KEY,
                full_name VARCHAR(255) NOT NULL,
                email VARCHAR(255) UNIQUE,
                phone_number VARCHAR(50) UNIQUE NOT NULL,
                password VARCHAR(255) NOT NULL,
                address TEXT,
                referral_code VARCHAR(50) UNIQUE,
                referred_by INTEGER,
                trial_ends_at TIMESTAMP,
                auto_sms_enabled BOOLEAN DEFAULT TRUE,
                role VARCHAR(20) DEFAULT 'lawyer',  -- 'lawyer', 'staff', 'admin'
                lawyer_id INTEGER,                  -- If role is 'staff', this links to their lawyer's ID
                is_admin BOOLEAN DEFAULT FALSE,
                last_login_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `);

        // Ensure the role and lawyer_id columns exist (if the table was already created earlier)
        try {
            await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS role VARCHAR(20) DEFAULT 'lawyer';`);
            await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS lawyer_id INTEGER;`);
        } catch (e) {
            // Columns likely already exist, safely ignore
        }

        // Account on/off switch used by the admin panel and checked at login
        await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS is_active BOOLEAN DEFAULT TRUE;`);

        // One pending OTP per phone number (registration or password reset)
        await pool.query(`
            CREATE TABLE IF NOT EXISTS otp_sessions (
                phone_number VARCHAR(50) PRIMARY KEY,
                otp_code VARCHAR(10) NOT NULL,
                purpose VARCHAR(20) NOT NULL,
                payload JSONB,
                expires_at TIMESTAMP NOT NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `);
        // Counts wrong guesses so a code cannot be brute-forced
        await pool.query(`ALTER TABLE otp_sessions ADD COLUMN IF NOT EXISTS attempts INTEGER DEFAULT 0;`);

        // Every OTP email sent, used to stop someone flooding inboxes / the Gmail quota
        await pool.query(`
            CREATE TABLE IF NOT EXISTS otp_email_log (
                id SERIAL PRIMARY KEY,
                recipient VARCHAR(255) NOT NULL,
                sent_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `);
        await pool.query(`CREATE INDEX IF NOT EXISTS otp_email_log_recipient_idx ON otp_email_log (recipient, sent_at);`);

        // Columns and tables the rest of the app uses (no-ops on an existing database)
        await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS wallet_balance NUMERIC(10,2) DEFAULT 0.00;`);
        await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS admin_permissions JSONB;`);
        await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS custom_monthly_fee NUMERIC(10,2);`);
        await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS custom_annual_fee NUMERIC(10,2);`);
        await pool.query(`
            CREATE TABLE IF NOT EXISTS system_settings (
                setting_key VARCHAR(255) PRIMARY KEY,
                setting_value TEXT
            );
        `);
        await pool.query(`
            CREATE TABLE IF NOT EXISTS wallet_transactions (
                id SERIAL PRIMARY KEY,
                user_id VARCHAR(255),
                amount NUMERIC(10,2),
                transaction_type VARCHAR(50),
                description TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `);
        await pool.query(`
            CREATE TABLE IF NOT EXISTS activity_logs (
                id SERIAL PRIMARY KEY,
                user_id VARCHAR(255),
                action_type VARCHAR(50),
                description TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `);
        await pool.query(`
            CREATE TABLE IF NOT EXISTS hearing_logs (
                id SERIAL PRIMARY KEY,
                case_id INTEGER,
                logged_by VARCHAR(255),
                hearing_date TIMESTAMP,
                notes TEXT,
                court_order TEXT,
                next_date TIMESTAMP,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `);
        await pool.query(`
            CREATE TABLE IF NOT EXISTS payment_webhooks (
                id SERIAL PRIMARY KEY,
                sender_number VARCHAR(20) NOT NULL,
                transaction_id VARCHAR(50) UNIQUE NOT NULL,
                gateway VARCHAR(20) NOT NULL,
                amount NUMERIC(10, 2) NOT NULL,
                status VARCHAR(30) DEFAULT 'WAITING FOR REQ',
                claimed_by_user_id VARCHAR(255),
                claimed_at TIMESTAMP,
                received_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `);
        await pool.query(`
            CREATE TABLE IF NOT EXISTS notifications (
                id SERIAL PRIMARY KEY,
                user_id VARCHAR(255),
                title VARCHAR(255),
                message TEXT,
                type VARCHAR(30),
                is_read BOOLEAN DEFAULT FALSE,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `);
        console.log('Database schema verified.');

        // Automatically create the cases table if it does not exist
        await pool.query(`
            CREATE TABLE IF NOT EXISTS cases (
                id SERIAL PRIMARY KEY,
                chamber_owner_id VARCHAR(255) NOT NULL,
                case_number VARCHAR(100) NOT NULL,
                section VARCHAR(100),
                court_name VARCHAR(255) NOT NULL,
                client_name VARCHAR(255) NOT NULL,
                client_phone VARCHAR(50) NOT NULL,
                opponent_name VARCHAR(255),
                next_hearing_date TIMESTAMP,
                notes TEXT,
                is_closed BOOLEAN DEFAULT FALSE,
                close_reason TEXT,
                old_case_number VARCHAR(100),
                old_court_name VARCHAR(255),
                old_section VARCHAR(100),
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `);
        await pool.query(`ALTER TABLE cases ADD COLUMN IF NOT EXISTS current_status VARCHAR(255);`);
        console.log('Cases table verified/created successfully.');
    } catch (err) {
        console.error('Database initialization error:', err.message);
    }
})();

module.exports = {
    query: (text, params) => pool.query(text, params),
};