const express = require("express");
const route = express.Router();

const AuthenticateUser = require("../middleware/authentication");

const {
    createBooking,
    getUserBookings,
    getBookingById,
    cancelBooking,
    rescheduleBooking,
    approveEstimate,
    rejectEstimate,
    getEstimate,
    getEstimates,
    getInspection,
    getHistory,
    getAssignmentHistory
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

// Customer estimate approval
route.patch("/:bookingId/estimate/approve", AuthenticateUser, approveEstimate);

// Customer estimate rejection
route.patch("/:bookingId/estimate/reject", AuthenticateUser, rejectEstimate);

// Get latest estimate (read-only)
route.get("/:bookingId/estimate", AuthenticateUser, getEstimate);

// Get all estimate versions (read-only)
route.get("/:bookingId/estimates", AuthenticateUser, getEstimates);

// Get inspection details (read-only)
route.get("/:bookingId/inspection", AuthenticateUser, getInspection);

// Get booking status history (read-only)
route.get("/:bookingId/history", AuthenticateUser, getHistory);

// Get booking assignment history (read-only)
route.get("/:bookingId/assignment-history", AuthenticateUser, getAssignmentHistory);

module.exports = route;