// Kept for older imports. All routes now share one login check.
const authenticateToken = require('./authenticateToken');

module.exports = { protect: authenticateToken };
