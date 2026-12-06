const express = require("express");
const route = express.Router();

const AuthenticateCustomer = require("../middleware/authCustomer");

const {
  createAddress,
  getAddresses,
  getAddress,
  updateAddress,
  deleteAddress,
} = require("../controllers/addresscontroller");

route.post("/", AuthenticateCustomer, createAddress);

route.get("/", AuthenticateCustomer, getAddresses);

route.get("/:addressId", AuthenticateCustomer, getAddress);

route.patch("/:addressId", AuthenticateCustomer, updateAddress);

route.delete("/:addressId", AuthenticateCustomer, deleteAddress);

module.exports = route;
