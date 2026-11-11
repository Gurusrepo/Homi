const express = require("express");
const route = express.Router();

const AuthenticateUser = require("../middleware/authentication");

const {
    createBooking,getUserBookings,getBookingById,cancelBooking,rescheduleBooking
} = require("../controllers/bookingcontroller");

// Create booking
route.post("/", AuthenticateUser, createBooking);

// Get customer's bookings
route.get("/", AuthenticateUser, getUserBookings);

// Cancel customer's booking
route.patch("/:bookingId/cancel", AuthenticateUser, cancelBooking);

// Get booking by ID
route.get("/:bookingId", AuthenticateUser, getBookingById);

// reschedule booking
route.patch("/:bookingId/reschedule", AuthenticateUser, rescheduleBooking);

module.exports = route;