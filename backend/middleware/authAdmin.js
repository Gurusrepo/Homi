const authenticateWithRole = require("./authRole");

// Middleware for admin endpoints.
// Database role value is 'ADMIN'.
const AuthenticateAdmin = authenticateWithRole("ADMIN");

module.exports = AuthenticateAdmin;
