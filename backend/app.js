const express = require("express");
require("dotenv").config();

const { parseTrustProxy } = require("./services/rateLimitConfig");

const app = express();

// Client IPs must come from Express request.ip. `true` is rejected so a
// directly exposed server cannot be tricked with a spoofed forwarding header.
app.set("trust proxy", parseTrustProxy(process.env.TRUST_PROXY));

app.use(express.json());

const userroutes = require("./routes/userroutes");
const serviceroutes = require("./routes/serviceroutes");
const addressroutes = require("./routes/addressroutes");
const bookingroutes = require("./routes/bookingroutes");
const providerbookings = require("./routes/providerbookings");
const adminbookings = require("./routes/adminbookings");
const notificationroutes = require("./routes/notificationroutes");
const reviewroutes = require("./routes/reviewroutes");
const providerreviewroutes = require("./routes/providerreviewroutes");
const notFound = require("./middleware/notFound");
const errorHandler = require("./middleware/errorHandler");

app.use("/useraddress", addressroutes);
app.use("/users", userroutes);
app.use("/", serviceroutes);

// The Vite dev proxy strips the /api prefix, so the same router is mounted
// at both paths to keep the frontend and direct API clients working.
app.use("/api/bookings", bookingroutes);
app.use("/bookings", bookingroutes);

// Customer booking reviews
app.use("/api/reviews", reviewroutes);
app.use("/reviews", reviewroutes);

// Provider booking workflow (partner app backend)
app.use("/provider/bookings", providerbookings);

// Partner review read access
app.use("/provider/reviews", providerreviewroutes);

// Admin booking operations (backend-only, no frontend)
app.use("/admin/bookings", adminbookings);

app.use("/notifications", notificationroutes);

app.use(notFound);
app.use(errorHandler);

module.exports = app;
