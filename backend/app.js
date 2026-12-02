const express = require("express");
require("dotenv").config();

const app = express();
app.use(express.json());

const userroutes = require("./routes/userroutes");
const serviceroutes = require("./routes/serviceroutes");
const addressroutes = require("./routes/addressroutes");
const bookingroutes = require("./routes/bookingroutes");
const notFound = require("./middleware/notFound");
const errorHandler = require("./middleware/errorHandler");

app.use("/useraddress", addressroutes);
app.use("/users", userroutes);
app.use("/", serviceroutes);

// The Vite dev proxy strips the /api prefix, so the same router is mounted
// at both paths to keep the frontend and direct API clients working.
app.use("/api/bookings", bookingroutes);
app.use("/bookings", bookingroutes);

app.use(notFound);
app.use(errorHandler);

module.exports = app;
