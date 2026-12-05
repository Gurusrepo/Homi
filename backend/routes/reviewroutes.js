const express = require("express");
const route = express.Router();

const AuthenticateCustomer = require("../middleware/authCustomer");
const {
    submitReview,
    getCustomerReviews,
    getCustomerReview
} = require("../controllers/reviewcontroller");

route.post("/", AuthenticateCustomer, submitReview);
route.get("/", AuthenticateCustomer, getCustomerReviews);
route.get("/:reviewId", AuthenticateCustomer, getCustomerReview);

module.exports = route;
