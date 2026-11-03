const express = require("express");
const route = express.Router();

const AuthenticateUser = require("../middleware/authentication");

const {
  createAddress,
  getAddresses,
  getAddress,
  updateAddress,
  deleteAddress,
} = require("../controllers/addresscontroller");

route.post("/", AuthenticateUser, createAddress);

route.get("/", AuthenticateUser, getAddresses);

route.get("/:addressId", AuthenticateUser, getAddress);

route.patch("/:addressId", AuthenticateUser, updateAddress);

route.delete("/:addressId", AuthenticateUser, deleteAddress);

module.exports = route;
