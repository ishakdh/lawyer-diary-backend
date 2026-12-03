// src/middleware/authenticateToken.js
// The single login check used by every protected route.
//
// - Verifies the JWT
// - Loads the signed-in user (and, for staff, their lawyer) fresh from the DB
// - Rejects deleted or deactivated accounts immediately, even with a valid token
// - Takes admin rights from the person actually signed in (staff never inherit them)
//
// After it runs, req.user is:
//   id              -> the chamber (lawyer) whose data is used; same as before
//   actual_user_id  -> the person who is signed in (a staff member's own id)
//   role            -> 'lawyer' | 'staff' | 'admin' ...
//   is_staff        -> true for staff/clerk logins
//   is_admin        -> admin rights of the signed-in person
//   is_mirror       -> true when an admin is mirroring a lawyer account
const jwt = require('jsonwebtoken');
const db = require('../config/db');

const authenticateToken = async (req, res, next) => {
    const authHeader = req.headers['authorization'] || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;

    if (!token) {
        return res.status(401).json({ success: false, message: 'Access denied. No token provided.' });
    }

    let decoded;
    try {
        decoded = jwt.verify(token, process.env.JWT_SECRET);
    } catch (error) {
        return res.status(401).json({ success: false, message: 'Your session has expired. Please sign in again.' });
    }

    try {
        const actualId = decoded.actual_user_id || decoded.id;
        const userRes = await db.query(
            'SELECT id, role, lawyer_id, is_admin, is_active FROM users WHERE id = $1',
            [actualId]
        );
        const actualUser = userRes.rows[0];

        if (!actualUser) {
            return res.status(401).json({ success: false, message: 'User no longer exists.' });
        }
        if (actualUser.is_active === false) {
            return res.status(403).json({ success: false, message: 'Your account has been deactivated. Please contact support.' });
        }

        const isStaff = actualUser.role === 'staff';
        // Staff act on behalf of their lawyer; everyone else acts as themselves
        const chamberId = isStaff ? actualUser.lawyer_id : (decoded.is_mirror ? decoded.id : actualUser.id);

        if (!chamberId) {
            return res.status(403).json({ success: false, message: 'This staff account is not linked to a lawyer.' });
        }

        if (String(chamberId) !== String(actualUser.id)) {
            const ownerRes = await db.query('SELECT is_active FROM users WHERE id = $1', [chamberId]);
            if (ownerRes.rows.length === 0 || ownerRes.rows[0].is_active === false) {
                return res.status(403).json({ success: false, message: 'This chamber account has been deactivated. Please contact support.' });
            }
        }

        req.user = {
            id: chamberId,
            actual_user_id: actualUser.id,
            role: actualUser.role || 'lawyer',
            is_staff: isStaff,
            is_admin: !isStaff && !decoded.is_mirror && actualUser.is_admin === true,
            is_mirror: decoded.is_mirror === true
        };

        next();
    } catch (error) {
        console.error('[AUTH ERROR]', error);
        res.status(500).json({ success: false, message: 'Server error while checking your session.' });
    }
};

// Use after authenticateToken: only master/sub admins
const requireAdmin = (req, res, next) => {
    if (!req.user || req.user.is_admin !== true) {
        return res.status(403).json({ success: false, message: 'Access denied: Admin only.' });
    }
    next();
};

// Use after authenticateToken: blocks staff/clerk logins from owner-only actions
const requireOwner = (req, res, next) => {
    if (req.user && req.user.is_staff) {
        return res.status(403).json({ success: false, message: 'Only the chamber owner (lawyer) can do this. Please ask your lawyer.' });
    }
    next();
};

module.exports = authenticateToken;
module.exports.authenticateToken = authenticateToken;
module.exports.requireAdmin = requireAdmin;
module.exports.requireOwner = requireOwner;
