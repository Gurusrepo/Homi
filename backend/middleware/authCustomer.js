const authenticateWithRole = require("./authRole");

const AuthenticateCustomer = authenticateWithRole("CUSTOMER");

module.exports = AuthenticateCustomer;
