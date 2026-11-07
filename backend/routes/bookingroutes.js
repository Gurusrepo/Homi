const express = require("express");
const route = express.Router();

const AuthenticateUser = require("../middleware/authentication");

const {
    createBooking
} = require("../controllers/bookingcontroller");

route.post("/", AuthenticateUser, createBooking);

module.exports = route;