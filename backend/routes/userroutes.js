const express = require("express");
const route = express.Router();
const {
  createUser,
  getUsers,
  getUser,
  loginUser,
  updateUser,
  forgotPassword,
  resetPassword,
} = require("../controllers/usercontrollers");
const AuthenticateUser = require("../middleware/authentication");
const authorizeUser = require("../middleware/authorization");

route.post("/register", createUser);
route.post("/login", loginUser);
route.get("/", getUsers);
route.get("/profile", AuthenticateUser, getUser);
route.patch("/update/:userId",AuthenticateUser,updateUser)
route.post("/forgot-password", forgotPassword);
route.post("/reset-password", resetPassword);

module.exports = route;
