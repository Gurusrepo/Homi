const express = require("express");
const route = express.Router();

const AuthenticateAdmin = require("../middleware/authAdmin");

const {
    assignProvider,
    reviewCancellation,
    getAllBookings
} = require("../controllers/adminbookingcontroller");

// Assign provider to booking
route.patch("/:bookingId/assign-provider", AuthenticateAdmin, assignProvider);

// Review customer cancellation
route.patch("/:bookingId/review-cancellation", AuthenticateAdmin, reviewCancellation);

// Get all bookings (admin)
route.get("/", AuthenticateAdmin, getAllBookings);

module.exports = route;
