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
const AuthenticateUser = require("../middleware/authentication");


route.post("/register", createUser);
route.post("/login", loginUser);
route.get("/profile", AuthenticateUser, getUser);
route.patch("/update",AuthenticateUser,updateUser)
route.post("/forgot-password", forgotPassword);
route.post("/reset-password", resetPassword);

module.exports = route;
