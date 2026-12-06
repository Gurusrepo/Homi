const express = require("express");
const route = express.Router();
const {
  createUser,
  getUser,
  loginUser,
  updateUser,
  forgotPassword,
  resetPassword,
} = require("../controllers/usercontrollers");
const AuthenticateCustomer = require("../middleware/authCustomer");


route.post("/register", createUser);
route.post("/login", loginUser);
route.get("/profile", AuthenticateCustomer, getUser);
route.patch("/update",AuthenticateCustomer,updateUser)
route.post("/forgot-password", forgotPassword);
route.post("/reset-password", resetPassword);

module.exports = route;
