const express = require("express");
const route = express.Router();
const {
  createUser,
  resendRegistrationVerification,
  verifyRegistrationEmail,
  getUser,
  loginUser,
  updateUser,
  forgotPassword,
  resetPassword,
  requestEmailChange,
  verifyEmailChange,
  cancelEmailChange,
} = require("../controllers/usercontrollers");
const AuthenticateCustomer = require("../middleware/authCustomer");


route.post("/register", createUser);
route.post("/register/resend", resendRegistrationVerification);
route.post("/register/verify", verifyRegistrationEmail);
route.post("/login", loginUser);
route.get("/profile", AuthenticateCustomer, getUser);
route.patch("/update",AuthenticateCustomer,updateUser)
route.post("/forgot-password", forgotPassword);
route.post("/reset-password", resetPassword);
route.post("/email-change", AuthenticateCustomer, requestEmailChange);
route.post("/email-change/verify", AuthenticateCustomer, verifyEmailChange);
route.delete("/email-change", AuthenticateCustomer, cancelEmailChange);

module.exports = route;
