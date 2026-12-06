const express = require("express");
const route = express.Router();

const AuthenticateCustomer = require("../middleware/authCustomer");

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
route.post("/", AuthenticateCustomer, createBooking);

// Get customer's bookings
route.get("/", AuthenticateCustomer, getUserBookings);

// Cancel customer's booking
route.patch("/:bookingId/cancel", AuthenticateCustomer, cancelBooking);

// Get booking by ID
route.get("/:bookingId", AuthenticateCustomer, getBookingById);

// reschedule booking
route.patch("/:bookingId/reschedule", AuthenticateCustomer, rescheduleBooking);

// Customer estimate approval
route.patch("/:bookingId/estimate/approve", AuthenticateCustomer, approveEstimate);

// Customer estimate rejection
route.patch("/:bookingId/estimate/reject", AuthenticateCustomer, rejectEstimate);

// Get latest estimate (read-only)
route.get("/:bookingId/estimate", AuthenticateCustomer, getEstimate);

// Get all estimate versions (read-only)
route.get("/:bookingId/estimates", AuthenticateCustomer, getEstimates);

// Get inspection details (read-only)
route.get("/:bookingId/inspection", AuthenticateCustomer, getInspection);

// Get booking status history (read-only)
route.get("/:bookingId/history", AuthenticateCustomer, getHistory);

// Get booking assignment history (read-only)
route.get("/:bookingId/assignment-history", AuthenticateCustomer, getAssignmentHistory);

module.exports = route;