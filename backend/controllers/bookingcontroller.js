const initializedb = require("../database/database");

const createBooking = async (request, response) => {
    try {

        const userId = request.user_id;

        // validate userId
        if (!Number.isInteger(userId) || userId <= 0) {
            return response.status(401).json({
                error: "Invalid authentication"
            });
        }
        
        // validate request body
        if (
            !request.body ||
            typeof request.body !== "object" ||
            Array.isArray(request.body)
        ) {
            return response.status(400).json({
                error: "Invalid request body"
            });
        }
        

        // validate fields(avoid unnneccesary fields & prevent using their own userId) 

        const allowedFields = [
            "service_id",
            "address_id",
            "description",
            "preferred_date",
            "preferred_time"
        ];
        
        const invalidFields = Object.keys(request.body).filter(
            field => !allowedFields.includes(field)
        );
        
        if (invalidFields.length > 0) {
            return response.status(400).json({
                error: `Unexpected fields: ${invalidFields.join(", ")}`
            });
        }

        const {
            service_id,
            address_id,
            description,
            preferred_date,
            preferred_time
        } = request.body || {};

        // 1. Validate required fields

        if (
            !Number.isInteger(service_id) ||
            service_id <= 0
        ) {
            return response.status(400).json({
                error: "Invalid service ID"
            });
        }

        if (
            !Number.isInteger(address_id) ||
            address_id <= 0
        ) {
            return response.status(400).json({
                error: "Invalid address ID"
            });
        }

        if (
            typeof description !== "string" ||
            !description.trim()
        ) {
            return response.status(400).json({
                error: "Description must be a non-empty string"
            });
        }

        if (description.trim().length > 600) {
            return response.status(400).json({
                error: "Description cannot exceed 600 characters"
            });
        }

        // start database server

        const db = await initializedb();

        // Get current date and time in India

        const indiaParts = new Intl.DateTimeFormat("en-GB", {
            timeZone: "Asia/Kolkata",
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
            hour: "2-digit",
            minute: "2-digit",
            hourCycle: "h23"
        }).formatToParts(new Date());

        const indiaTime = Object.fromEntries(
            indiaParts.map(part => [part.type, part.value])
        );

        const today =
            `${indiaTime.year}-${indiaTime.month}-${indiaTime.day}`;

        const currentMinutes =
            Number(indiaTime.hour) * 60 +
            Number(indiaTime.minute);


        // 2 Validate date format and actual calendar date

        const dateMatch = typeof preferred_date === "string"
            ? preferred_date.match(/^(\d{4})-(\d{2})-(\d{2})$/)
            : null;

        if (!dateMatch) {
            return response.status(400).json({
                error: "Date must be in YYYY-MM-DD format"
            });
        }

        const year = Number(dateMatch[1]);
        const month = Number(dateMatch[2]);
        const day = Number(dateMatch[3]);

        const validDate = new Date(Date.UTC(year, month - 1, day));

        if (
            validDate.getUTCFullYear() !== year ||
            validDate.getUTCMonth() !== month - 1 ||
            validDate.getUTCDate() !== day
        ) {
            return response.status(400).json({
                error: "Invalid calendar date"
            });
        }


        //  Reject past dates

        if (preferred_date < today) {
            return response.status(400).json({
                error: "Past dates are not allowed"
            });
        }


        // 3. Validate AM/PM time

        if (typeof preferred_time !== "string") {
            return response.status(400).json({
                error: "Invalid preferred time"
            });
        }

        const timeMatch = preferred_time.trim().match(
            /^(0?[1-9]|1[0-2]):([0-5]\d)\s?(AM|PM)$/i
        );

        if (!timeMatch) {
            return response.status(400).json({
                error: "Time must be in 12-hour format, e.g. 10:00 AM"
            });
        }

        let hours = Number(timeMatch[1]);
        const minutes = Number(timeMatch[2]);
        const period = timeMatch[3].toUpperCase();

        if (period === "PM" && hours !== 12) {
            hours += 12;
        }

        if (period === "AM" && hours === 12) {
            hours = 0;
        }

        const selectedMinutes = hours * 60 + minutes;


        //  Reject past times only when booking for today

        if (
            preferred_date === today &&
            selectedMinutes <= currentMinutes
        ) {
            return response.status(400).json({
                error: "Please select a future time"
            });
        }


        // Store time in 24-hour format

        const normalizedTime =
            `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;

        // 4. Check whether the service is active

        const serviceQuery = `
            SELECT
                s.service_id,
                s.service_name,
                s.base_price
            FROM services s
            INNER JOIN service_categories sc
                ON s.category_id = sc.category_id
            WHERE s.service_id = ?
                AND s.is_active = 1
                AND sc.is_active = 1
        `;

        const service = await db.get(serviceQuery, [service_id]);

        if (!service) {
            return response.status(404).json({
                error: "Service not found or unavailable"
            });
        }

        // 5. Verify address ownership

        const addressQuery = `
            SELECT
                address_id,
                address_label,
                street,
                city,
                state,
                pincode,
                landmark
            FROM addresses
            WHERE address_id = ?
                AND user_id = ?
        `;

        const address = await db.get(addressQuery, [
            address_id,
            userId
        ]);

        if (!address) {
            return response.status(404).json({
                error: "Address not found"
            });
        }

        // 6. Create booking with address and price snapshots

        const insertQuery = `
            INSERT INTO bookings (
                user_id,
                service_id,
                address_id,
                address_label,
                street,
                city,
                state,
                pincode,
                landmark,
                description,
                preferred_date,
                preferred_time,
                booking_base_price,
                status
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `;

        const result = await db.run(insertQuery, [
            userId,
            service.service_id,
            address.address_id,
            address.address_label,
            address.street,
            address.city,
            address.state,
            address.pincode,
            address.landmark,
            description.trim(),
            preferred_date,
            normalizedTime,
            service.base_price,
            "BOOKING_REQUESTED"
        ]);

        // 7. Send response

        return response.status(201).json({
            message: "Booking created successfully",
            booking: {
                booking_id: result.lastID,
                service_id: service.service_id,
                service_name: service.service_name,
                address_id: address.address_id,
                booking_base_price: service.base_price,
                estimated_price: null,
                final_price: null,
                preferred_date,
                preferred_time: normalizedTime,
                status: "BOOKING_REQUESTED"
            }
        });

    } catch (err) {
        console.error("Create booking error:", err.message);

        return response.status(500).json({
            error: "Unable to create booking"
        });
    }
};


const getUserBookings = async (request, response) => {
    try {
        const userId = request.user_id;

        // 1. Validate authenticated user
        if (!Number.isInteger(userId) || userId <= 0) {
            return response.status(401).json({
                error: "Invalid authentication"
            });
        }

        // 2. Validate pagination parameters
        const { page = "1", limit = "10", status } = request.query;

        if (
            !/^[1-9]\d*$/.test(page) ||
            !/^[1-9]\d*$/.test(limit)
        ) {
            return response.status(400).json({
                error: "Page and limit must be positive integers"
            });
        }

        const currentPage = Number(page);
        const pageLimit = Number(limit);

        if (
            !Number.isSafeInteger(currentPage) ||
            !Number.isSafeInteger(pageLimit) ||
            pageLimit > 50
        ) {
            return response.status(400).json({
                error: "Invalid pagination values. Maximum limit is 50"
            });
        }

        // 3. Validate booking status
        const allowedStatuses = [
            "BOOKING_REQUESTED",
            "PROVIDER_ASSIGNED",
            "INSPECTION",
            "ESTIMATE_SUBMITTED",
            "CUSTOMER_APPROVED",
            "SERVICE_IN_PROGRESS",
            "COMPLETED",
            "CANCELLED"
        ];

        if (
            status !== undefined &&
            (
                typeof status !== "string" ||
                !allowedStatuses.includes(status)
            )
        ) {
            return response.status(400).json({
                error: "Invalid booking status"
            });
        }

        const db = await initializedb();

        const offset = (currentPage - 1) * pageLimit;

        // 4. Build query conditions
        let conditions = "WHERE b.user_id = ?";
        let params = [userId];

        if (status !== undefined) {
            conditions += " AND b.status = ?";
            params.push(status);
        }

        // 5. Get total booking count
        const countQuery = `
            SELECT COUNT(*) AS totalBookings
            FROM bookings b
            ${conditions}
        `;

        const countResult = await db.get(countQuery, params);

        const totalBookings = countResult.totalBookings;
        const totalPages = Math.ceil(totalBookings / pageLimit);

        // 6. Fetch bookings with pagination
        const bookingsQuery = `
            SELECT
                b.booking_id,
                b.service_id,
                s.service_name,
                b.address_id,
                b.address_label,
                b.street,
                b.city,
                b.state,
                b.pincode,
                b.landmark,
                b.description,
                b.booking_base_price,
                b.estimated_price,
                b.final_price,
                b.preferred_date,
                b.preferred_time,
                b.status,
                b.created_at
            FROM bookings b
            INNER JOIN services s
                ON b.service_id = s.service_id
            ${conditions}
            ORDER BY b.created_at DESC, b.booking_id DESC
            LIMIT ? OFFSET ?
        `;

        const bookings = await db.all(bookingsQuery, [
            ...params,
            pageLimit,
            offset
        ]);

        // 7. Send response
        return response.status(200).json({
            message: "Bookings fetched successfully",
            pagination: {
                currentPage,
                limit: pageLimit,
                totalBookings,
                totalPages
            },
            bookings
        });

    } catch (err) {
        console.error("Get bookings error:", err.message);

        return response.status(500).json({
            error: "Unable to fetch bookings"
        });
    }
};


const getBookingById = async (request, response) => {
    try {
        const userId = request.user_id;
        const bookingId = request.params.bookingId;

        // 1. Validate authentication
        if (!Number.isInteger(userId) || userId <= 0) {
            return response.status(401).json({
                error: "Invalid authentication"
            });
        }

        // 2. Validate booking ID
        if (!/^[1-9]\d*$/.test(bookingId)) {
            return response.status(400).json({
                error: "Invalid booking ID"
            });
        }

        const id = Number(bookingId);

        if (!Number.isSafeInteger(id)) {
            return response.status(400).json({
                error: "Invalid booking ID"
            });
        }

        const db = await initializedb();

        // 3. Fetch booking belonging to authenticated user
        const bookingQuery = `
            SELECT
                b.booking_id,
                b.service_id,
                s.service_name,
                b.address_id,
                b.address_label,
                b.street,
                b.city,
                b.state,
                b.pincode,
                b.landmark,
                b.description,
                b.booking_base_price,
                b.estimated_price,
                b.final_price,
                b.preferred_date,
                b.preferred_time,
                b.status,
                b.created_at
            FROM bookings b
            INNER JOIN services s
                ON b.service_id = s.service_id
            WHERE b.booking_id = ?
                AND b.user_id = ?
        `;

        const booking = await db.get(bookingQuery, [
            id,
            userId
        ]);

        // 4. Check booking availability
        if (!booking) {
            return response.status(404).json({
                error: "Booking not found"
            });
        }

        // 5. Send response
        return response.status(200).json({
            message: "Booking fetched successfully",
            booking
        });

    } catch (err) {
        console.error("Get booking error:", err.message);

        return response.status(500).json({
            error: "Unable to fetch booking"
        });
    }
};

module.exports = {
    createBooking, getUserBookings,getBookingById
};