const authenticateWithRole = require("./authRole");

// Middleware for partner (provider) endpoints.
// Database role value is 'PROVIDER'; product terminology is 'Partner'.
const AuthenticateProvider = authenticateWithRole("PROVIDER");

module.exports = AuthenticateProvider;
