const express = require("express");
const route = express.Router();

const AuthenticateUser = require("../middleware/authentication");

const {
    createBooking,getUserBookings,getBookingById
} = require("../controllers/bookingcontroller");

route.post("/", AuthenticateUser, createBooking);
route.get("/", AuthenticateUser, getUserBookings);
route.get("/:bookingId", AuthenticateUser, getBookingById)

module.exports = route;