const express = require("express");
const route = express.Router();

const {
    getCategories,
    getServiceOfCategory,
    searchServices
} = require("../controllers/servicecontroller");

route.get("/categories", getCategories);
route.get("/categories/:categoryId/services", getServiceOfCategory);
route.get("/services/search", searchServices);

module.exports = route;