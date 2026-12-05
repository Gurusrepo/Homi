const express = require("express");
const route = express.Router();

const AuthenticateProvider = require("../middleware/authProvider");

const {
    confirmBooking,
    rejectBooking,
    submitInspection,
    submitEstimate,
    startService,
    completeService,
    getProviderBookings
} = require("../controllers/providerbookingcontroller");

// Confirm provider assignment
route.patch("/:bookingId/confirm", AuthenticateProvider, confirmBooking);

// Reject/unassign provider assignment
route.patch("/:bookingId/reject", AuthenticateProvider, rejectBooking);

// Submit inspection
route.patch("/:bookingId/inspection", AuthenticateProvider, submitInspection);

// Submit estimate
route.patch("/:bookingId/estimate", AuthenticateProvider, submitEstimate);

// Start service
route.patch("/:bookingId/start", AuthenticateProvider, startService);

// Complete service
route.patch("/:bookingId/complete", AuthenticateProvider, completeService);

// Get provider's assigned bookings
route.get("/", AuthenticateProvider, getProviderBookings);

module.exports = route;
