const express = require("express");
const route = express.Router();

const AuthenticateProvider = require("../middleware/authProvider");
const {
    getProviderReviews,
    getProviderReview
} = require("../controllers/providerreviewcontroller");

route.get("/", AuthenticateProvider, getProviderReviews);
route.get("/:reviewId", AuthenticateProvider, getProviderReview);

module.exports = route;
