const initializedb = require("../database/database");
const createCustomerNotification = require("../services/customerNotificationService");

const invalidateAfterRollbackFailure = async (
    db,
    operation,
    rollbackError,
    originalError
) => {
    console.error(
        `${operation} rollback failed:`,
        rollbackError,
        "Original error:",
        originalError
    );
    try {
        await initializedb.invalidateConnection(db);
    } catch (invalidationError) {
        console.error(
            `${operation} database connection invalidation failed:`,
            invalidationError
        );
    }
};

const createBooking = async (request, response) => {
    let db;
    let transactionStarted = false;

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

        db = await initializedb();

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

        await db.exec("BEGIN IMMEDIATE;");
        transactionStarted = true;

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

        await createCustomerNotification(db, {
            customerId: userId,
            type: "BOOKING_CREATED",
            title: "Booking received",
            message: `Your booking #${result.lastID} has been created.`,
            bookingId: result.lastID,
            sourceType: "bookings",
            sourceId: result.lastID
        });

        await db.exec("COMMIT;");
        transactionStarted = false;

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
        if (db && transactionStarted) {
            try {
                await db.exec("ROLLBACK;");
                transactionStarted = false;
            } catch (rollbackError) {
                await invalidateAfterRollbackFailure(
                    db,
                    "Create booking",
                    rollbackError,
                    err
                );
                return response.status(500).json({
                    error: "Unable to create booking"
                });
            }
        }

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

        if (!Number.isSafeInteger(offset)) {
            return response.status(400).json({
                error: "Page number is too large"
            });
        }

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


const cancelBooking = async (request, response) => {
    let db;
    let transactionStarted = false;

    try {
        const userId = request.user_id;
        const bookingId = request.params.bookingId;

        // 1. Validate authenticated customer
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

        // 3. Validate request body
        if (
            !request.body ||
            typeof request.body !== "object" ||
            Array.isArray(request.body)
        ) {
            return response.status(400).json({
                error: "Invalid request body"
            });
        }

        const allowedFields = [
            "reason_code",
            "reason_details"
        ];

        const invalidFields = Object.keys(request.body).filter(
            field => !allowedFields.includes(field)
        );

        if (invalidFields.length > 0) {
            return response.status(400).json({
                error: `Unexpected fields: ${invalidFields.join(", ")}`
            });
        }

        const { reason_code, reason_details } = request.body;

        // 4. Validate cancellation reason
        const allowedReasons = [
            "CHANGE_OF_PLANS",
            "SCHEDULE_CONFLICT",
            "SERVICE_NO_LONGER_REQUIRED",
            "BOOKED_BY_MISTAKE",
            "PRICE_CONCERN",
            "OTHER"
        ];

        if (
            typeof reason_code !== "string" ||
            !allowedReasons.includes(reason_code)
        ) {
            return response.status(400).json({
                error: "Invalid cancellation reason"
            });
        }

        if (
            typeof reason_details !== "string" ||
            !reason_details.trim() ||
            reason_details.trim().length > 600
        ) {
            return response.status(400).json({
                error: "Cancellation details must contain 1 to 600 characters"
            });
        }

        db = await initializedb();

        // 5. Start transaction to prevent inconsistent cancellation
        await db.exec("BEGIN IMMEDIATE;");
        transactionStarted = true;

        // 6. Fetch booking belonging to authenticated customer
        const booking = await db.get(`
            SELECT booking_id, status
            FROM bookings
            WHERE booking_id = ?
                AND user_id = ?
        `, [id, userId]);

        if (!booking) {
            await db.exec("ROLLBACK;");
            transactionStarted = false;

            return response.status(404).json({
                error: "Booking not found"
            });
        }

        // 7. Check current booking status
        if (booking.status === "CANCELLED") {
            await db.exec("ROLLBACK;");
            transactionStarted = false;

            return response.status(409).json({
                error: "Booking is already cancelled"
            });
        }

        const cancellableStatuses = [
            "BOOKING_REQUESTED",
            "PROVIDER_ASSIGNED",
            "PROVIDER_CONFIRMED",
            "INSPECTION",
            "ESTIMATE_SUBMITTED",
            "CUSTOMER_APPROVED"
        ];

        if (!cancellableStatuses.includes(booking.status)) {
            await db.exec("ROLLBACK;");
            transactionStarted = false;

            return response.status(409).json({
                error: "This booking cannot be cancelled at its current stage"
            });
        }

        // 8. Record cancellation reason
        const cancellationResult = await db.run(`
            INSERT INTO customer_booking_cancellations (
                booking_id,
                user_id,
                reason_code,
                reason_details
            )
            VALUES (?, ?, ?, ?)
        `, [
            id,
            userId,
            reason_code,
            reason_details.trim()
        ]);

        // 9. Update booking status
        const updateResult = await db.run(`
            UPDATE bookings
            SET status = 'CANCELLED',
                updated_at = CURRENT_TIMESTAMP
            WHERE booking_id = ?
                AND user_id = ?
                AND status = ?
        `, [
            id,
            userId,
            booking.status
        ]);

        if (updateResult.changes !== 1) {
            throw new Error("Booking cancellation update failed");
        }

        await createCustomerNotification(db, {
            customerId: userId,
            type: "BOOKING_CANCELLED",
            title: "Booking cancelled",
            message: `Your booking #${id} has been cancelled.`,
            bookingId: id,
            sourceType: "customer_booking_cancellations",
            sourceId: cancellationResult.lastID
        });

        // 10. Commit transaction
        await db.exec("COMMIT;");
        transactionStarted = false;

        return response.status(200).json({
            message: "Booking cancelled successfully",
            cancellation: {
                cancellation_id: cancellationResult.lastID,
                booking_id: id,
                previous_status: booking.status,
                current_status: "CANCELLED",
                reason_code,
                reason_details: reason_details.trim(),
                review_status: "PENDING"
            }
        });

    } catch (error) {

        if (db && transactionStarted) {
            try {
                await db.exec("ROLLBACK;");
                transactionStarted = false;
            } catch (rollbackError) {
                await invalidateAfterRollbackFailure(
                    db,
                    "Cancellation",
                    rollbackError,
                    error
                );
                return response.status(500).json({
                    error: "Unable to cancel booking"
                });
            }
        }

        console.error("Booking cancellation error:", error.message);

        return response.status(500).json({
            error: "Unable to cancel booking"
        });
    }
};


const rescheduleBooking = async (request, response) => {
    let db;
    let transactionStarted = false;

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

        // 3. Validate request body
        if (
            !request.body ||
            typeof request.body !== "object" ||
            Array.isArray(request.body)
        ) {
            return response.status(400).json({
                error: "Invalid request body"
            });
        }

        const allowedFields = [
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

        const { preferred_date, preferred_time } = request.body;

        // 4. Validate date format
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

        // 5. Get current Indian date and time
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

        if (preferred_date < today) {
            return response.status(400).json({
                error: "Past dates are not allowed"
            });
        }

        // 6. Validate 12-hour time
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

        if (
            preferred_date === today &&
            selectedMinutes <= currentMinutes
        ) {
            return response.status(400).json({
                error: "Please select a future time"
            });
        }

        const normalizedTime =
            `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;

        // 7. Check booking ownership and status
        db = await initializedb();
        await db.exec("BEGIN IMMEDIATE;");
        transactionStarted = true;

        const booking = await db.get(`
            SELECT booking_id, preferred_date, preferred_time, status
            FROM bookings
            WHERE booking_id = ?
                AND user_id = ?
        `, [id, userId]);

        if (!booking) {
            await db.exec("ROLLBACK;");
            transactionStarted = false;
            return response.status(404).json({
                error: "Booking not found"
            });
        }

        // Allow rescheduling only before provider assignment
        if (booking.status !== "BOOKING_REQUESTED") {
            await db.exec("ROLLBACK;");
            transactionStarted = false;
            return response.status(409).json({
                error: "This booking cannot be rescheduled at its current stage"
            });
        }

        // 8. Update booking schedule
        const result = await db.run(`
            UPDATE bookings
            SET preferred_date = ?,
                preferred_time = ?,
                updated_at = CURRENT_TIMESTAMP
            WHERE booking_id = ?
                AND user_id = ?
                AND status = 'BOOKING_REQUESTED'
        `, [
            preferred_date,
            normalizedTime,
            id,
            userId
        ]);

        if (result.changes !== 1) {
            await db.exec("ROLLBACK;");
            transactionStarted = false;
            return response.status(409).json({
                error: "Booking could not be rescheduled"
            });
        }

        const rescheduleResult = await db.run(
            `INSERT INTO booking_reschedule_history (
                booking_id, previous_date, previous_time, new_date, new_time
             )
             VALUES (?, ?, ?, ?, ?)`,
            [
                id,
                booking.preferred_date,
                booking.preferred_time,
                preferred_date,
                normalizedTime
            ]
        );

        await createCustomerNotification(db, {
            customerId: userId,
            type: "BOOKING_RESCHEDULED",
            title: "Booking rescheduled",
            message: `Your booking #${id} is scheduled for ${preferred_date} at ${normalizedTime}.`,
            bookingId: id,
            sourceType: "booking_reschedule_history",
            sourceId: rescheduleResult.lastID
        });

        await db.exec("COMMIT;");
        transactionStarted = false;

        // 9. Return updated schedule
        return response.status(200).json({
            message: "Booking rescheduled successfully",
            booking: {
                booking_id: id,
                previous_date: booking.preferred_date,
                previous_time: booking.preferred_time,
                preferred_date,
                preferred_time: normalizedTime,
                status: booking.status
            }
        });

    } catch (error) {
        if (db && transactionStarted) {
            try {
                await db.exec("ROLLBACK;");
                transactionStarted = false;
            } catch (rollbackError) {
                await invalidateAfterRollbackFailure(
                    db,
                    "Reschedule booking",
                    rollbackError,
                    error
                );
                return response.status(500).json({
                    error: "Unable to reschedule booking"
                });
            }
        }

        console.error("Reschedule booking error:", error.message);

        return response.status(500).json({
            error: "Unable to reschedule booking"
        });
    }
};


const approveEstimate = async (request, response) => {
    let db;
    let transactionStarted = false;

    try {
        const userId = request.user_id;
        const bookingId = request.params.bookingId;

        if (!Number.isInteger(userId) || userId <= 0) {
            return response.status(401).json({ error: "Invalid authentication" });
        }

        if (!/^[1-9]\d*$/.test(bookingId)) {
            return response.status(400).json({ error: "Invalid booking ID" });
        }

        const id = Number(bookingId);
        if (!Number.isSafeInteger(id)) {
            return response.status(400).json({ error: "Invalid booking ID" });
        }

        // Validate request body
        if (
            !request.body ||
            typeof request.body !== "object" ||
            Array.isArray(request.body)
        ) {
            return response.status(400).json({ error: "Invalid request body" });
        }

        const { estimate_version } = request.body;

        if (!Number.isInteger(estimate_version) || estimate_version <= 0) {
            return response.status(400).json({
                error: "Valid estimate version is required"
            });
        }

        db = await initializedb();
        await db.exec("BEGIN IMMEDIATE;");
        transactionStarted = true;

        // Step 1: Lookup + ownership → 404 if not found
        const booking = await db.get(
            `SELECT booking_id, status
             FROM bookings
             WHERE booking_id = ? AND user_id = ?`,
            [id, userId]
        );

        if (!booking) {
            await db.exec("ROLLBACK;");
            transactionStarted = false;
            return response.status(404).json({ error: "Booking not found" });
        }

        // Step 2: Status check → 409 if invalid
        if (booking.status !== "ESTIMATE_SUBMITTED") {
            await db.exec("ROLLBACK;");
            transactionStarted = false;
            return response.status(409).json({
                error: "Booking is not in ESTIMATE_SUBMITTED state"
            });
        }

        // Step 3: Validate exact estimate version is PENDING → 409 if mismatch
        const estimate = await db.get(
            `SELECT * FROM booking_estimates
             WHERE booking_id = ? AND version = ? AND status = 'PENDING'`,
            [id, estimate_version]
        );

        if (!estimate) {
            await db.exec("ROLLBACK;");
            transactionStarted = false;
            return response.status(409).json({
                error: "Estimate version not found or not pending"
            });
        }

        // Step 4: Update booking with optimistic guard + price copy
        const result = await db.run(
            `UPDATE bookings
             SET estimated_price = ?,
                 final_price = ?,
                 status = 'CUSTOMER_APPROVED',
                 updated_at = CURRENT_TIMESTAMP
             WHERE booking_id = ? AND status = 'ESTIMATE_SUBMITTED'`,
            [estimate.estimated_price, estimate.final_price_proposed, id]
        );

        if (result.changes !== 1) {
            await db.exec("ROLLBACK;");
            transactionStarted = false;
            return response.status(409).json({
                error: "Booking was modified by another request"
            });
        }

        // Step 5: Mark estimate as APPROVED with optimistic guard
        const approveResult = await db.run(
            `UPDATE booking_estimates
             SET status = 'APPROVED', responded_at = CURRENT_TIMESTAMP
             WHERE booking_id = ? AND version = ?`,
            [id, estimate_version]
        );

        if (approveResult.changes !== 1) {
            await db.exec("ROLLBACK;");
            transactionStarted = false;
            return response.status(409).json({
                error: "Estimate was modified by another request"
            });
        }

        // Step 6: Status history
        await db.run(
            `INSERT INTO booking_status_history
             (booking_id, from_status, to_status, changed_by, changed_by_role, notes)
             VALUES (?, 'ESTIMATE_SUBMITTED', 'CUSTOMER_APPROVED', ?, 'CUSTOMER', ?)`,
            [id, userId, `Customer approved estimate version ${estimate_version}`]
        );

        await db.exec("COMMIT;");
        transactionStarted = false;

        return response.status(200).json({
            message: "Estimate approved successfully",
            booking: {
                booking_id: id,
                status: "CUSTOMER_APPROVED",
                estimated_price: estimate.estimated_price,
                final_price: estimate.final_price_proposed
            },
            estimate: {
                version: estimate_version,
                status: "APPROVED"
            }
        });

    } catch (error) {
        if (db && transactionStarted) {
            try {
                await db.exec("ROLLBACK;");
            } catch (rollbackError) {
                await invalidateAfterRollbackFailure(
                    db,
                    "Approve estimate",
                    rollbackError,
                    error
                );
                return response.status(500).json({
                    error: "Unable to approve estimate"
                });
            }
            transactionStarted = false;
        }

        if (error.message && error.message.includes("SQLITE_BUSY")) {
            return response.status(503).json({
                error: "Unable to process, please retry"
            });
        }

        console.error("Approve estimate error:", error.message);
        return response.status(500).json({ error: "Unable to approve estimate" });
    }
};


const rejectEstimate = async (request, response) => {
    let db;
    let transactionStarted = false;

    try {
        const userId = request.user_id;
        const bookingId = request.params.bookingId;

        if (!Number.isInteger(userId) || userId <= 0) {
            return response.status(401).json({ error: "Invalid authentication" });
        }

        if (!/^[1-9]\d*$/.test(bookingId)) {
            return response.status(400).json({ error: "Invalid booking ID" });
        }

        const id = Number(bookingId);
        if (!Number.isSafeInteger(id)) {
            return response.status(400).json({ error: "Invalid booking ID" });
        }

        // Validate request body
        if (
            !request.body ||
            typeof request.body !== "object" ||
            Array.isArray(request.body)
        ) {
            return response.status(400).json({ error: "Invalid request body" });
        }

        const { estimate_version, rejection_reason } = request.body;

        if (!Number.isInteger(estimate_version) || estimate_version <= 0) {
            return response.status(400).json({
                error: "Valid estimate version is required"
            });
        }

        db = await initializedb();
        await db.exec("BEGIN IMMEDIATE;");
        transactionStarted = true;

        // Step 1: Lookup + ownership → 404 if not found
        const booking = await db.get(
            `SELECT booking_id, status
             FROM bookings
             WHERE booking_id = ? AND user_id = ?`,
            [id, userId]
        );

        if (!booking) {
            await db.exec("ROLLBACK;");
            transactionStarted = false;
            return response.status(404).json({ error: "Booking not found" });
        }

        // Step 2: Status check → 409 if invalid (booking stays ESTIMATE_SUBMITTED)
        if (booking.status !== "ESTIMATE_SUBMITTED") {
            await db.exec("ROLLBACK;");
            transactionStarted = false;
            return response.status(409).json({
                error: "Booking is not in ESTIMATE_SUBMITTED state"
            });
        }

        // Step 3: Validate exact estimate version is PENDING → 409 if mismatch
        const estimate = await db.get(
            `SELECT * FROM booking_estimates
             WHERE booking_id = ? AND version = ? AND status = 'PENDING'`,
            [id, estimate_version]
        );

        if (!estimate) {
            await db.exec("ROLLBACK;");
            transactionStarted = false;
            return response.status(409).json({
                error: "Estimate version not found or not pending"
            });
        }

        // Step 4: Mark estimate as REJECTED with optimistic guard (booking status unchanged)
        const rejectResult = await db.run(
            `UPDATE booking_estimates
             SET status = 'REJECTED',
                 responded_at = CURRENT_TIMESTAMP,
                 rejection_reason = ?
             WHERE booking_id = ? AND version = ?`,
            [rejection_reason ? rejection_reason.trim() : null, id, estimate_version]
        );

        if (rejectResult.changes !== 1) {
            await db.exec("ROLLBACK;");
            transactionStarted = false;
            return response.status(409).json({
                error: "Estimate was modified by another request"
            });
        }

        // Step 5: Status history (same-status workflow event)
        await db.run(
            `INSERT INTO booking_status_history
             (booking_id, from_status, to_status, changed_by, changed_by_role, notes)
             VALUES (?, 'ESTIMATE_SUBMITTED', 'ESTIMATE_SUBMITTED', ?, 'CUSTOMER', ?)`,
            [id, userId, `Customer rejected estimate version ${estimate_version}`]
        );

        await db.exec("COMMIT;");
        transactionStarted = false;

        return response.status(200).json({
            message: "Estimate rejected successfully",
            booking: { booking_id: id, status: "ESTIMATE_SUBMITTED" },
            estimate: {
                version: estimate_version,
                status: "REJECTED",
                rejection_reason: rejection_reason ? rejection_reason.trim() : null
            }
        });

    } catch (error) {
        if (db && transactionStarted) {
            try {
                await db.exec("ROLLBACK;");
            } catch (rollbackError) {
                await invalidateAfterRollbackFailure(
                    db,
                    "Reject estimate",
                    rollbackError,
                    error
                );
                return response.status(500).json({
                    error: "Unable to reject estimate"
                });
            }
            transactionStarted = false;
        }

        if (error.message && error.message.includes("SQLITE_BUSY")) {
            return response.status(503).json({
                error: "Unable to process, please retry"
            });
        }

        console.error("Reject estimate error:", error.message);
        return response.status(500).json({ error: "Unable to reject estimate" });
    }
};


const getEstimate = async (request, response) => {
    try {
        const userId = request.user_id;
        const bookingId = request.params.bookingId;

        if (!Number.isInteger(userId) || userId <= 0) {
            return response.status(401).json({ error: "Invalid authentication" });
        }

        if (!/^[1-9]\d*$/.test(bookingId)) {
            return response.status(400).json({ error: "Invalid booking ID" });
        }

        const id = Number(bookingId);
        if (!Number.isSafeInteger(id)) {
            return response.status(400).json({ error: "Invalid booking ID" });
        }

        const db = await initializedb();

        // Verify ownership → 404 if not found
        const booking = await db.get(
            `SELECT booking_id FROM bookings WHERE booking_id = ? AND user_id = ?`,
            [id, userId]
        );

        if (!booking) {
            return response.status(404).json({ error: "Booking not found" });
        }

        // Get latest estimate version
        const estimate = await db.get(
            `SELECT * FROM booking_estimates
             WHERE booking_id = ?
             ORDER BY version DESC
             LIMIT 1`,
            [id]
        );

        return response.status(200).json({
            message: "Estimate fetched successfully",
            estimate: estimate || null
        });

    } catch (err) {
        console.error("Get estimate error:", err.message);
        return response.status(500).json({ error: "Unable to fetch estimate" });
    }
};


const getEstimates = async (request, response) => {
    try {
        const userId = request.user_id;
        const bookingId = request.params.bookingId;

        if (!Number.isInteger(userId) || userId <= 0) {
            return response.status(401).json({ error: "Invalid authentication" });
        }

        if (!/^[1-9]\d*$/.test(bookingId)) {
            return response.status(400).json({ error: "Invalid booking ID" });
        }

        const id = Number(bookingId);
        if (!Number.isSafeInteger(id)) {
            return response.status(400).json({ error: "Invalid booking ID" });
        }

        const db = await initializedb();

        // Verify ownership → 404 if not found
        const booking = await db.get(
            `SELECT booking_id FROM bookings WHERE booking_id = ? AND user_id = ?`,
            [id, userId]
        );

        if (!booking) {
            return response.status(404).json({ error: "Booking not found" });
        }

        const estimates = await db.all(
            `SELECT * FROM booking_estimates
             WHERE booking_id = ?
             ORDER BY version ASC`,
            [id]
        );

        return response.status(200).json({
            message: "Estimates fetched successfully",
            estimates
        });

    } catch (err) {
        console.error("Get estimates error:", err.message);
        return response.status(500).json({ error: "Unable to fetch estimates" });
    }
};


const getInspection = async (request, response) => {
    try {
        const userId = request.user_id;
        const bookingId = request.params.bookingId;

        if (!Number.isInteger(userId) || userId <= 0) {
            return response.status(401).json({ error: "Invalid authentication" });
        }

        if (!/^[1-9]\d*$/.test(bookingId)) {
            return response.status(400).json({ error: "Invalid booking ID" });
        }

        const id = Number(bookingId);
        if (!Number.isSafeInteger(id)) {
            return response.status(400).json({ error: "Invalid booking ID" });
        }

        const db = await initializedb();

        // Verify ownership → 404 if not found
        const booking = await db.get(
            `SELECT booking_id FROM bookings WHERE booking_id = ? AND user_id = ?`,
            [id, userId]
        );

        if (!booking) {
            return response.status(404).json({ error: "Booking not found" });
        }

        const inspection = await db.get(
            `SELECT * FROM booking_inspections
             WHERE booking_id = ?
             ORDER BY version DESC
             LIMIT 1`,
            [id]
        );

        return response.status(200).json({
            message: "Inspection fetched successfully",
            inspection: inspection || null
        });

    } catch (err) {
        console.error("Get inspection error:", err.message);
        return response.status(500).json({ error: "Unable to fetch inspection" });
    }
};


const getHistory = async (request, response) => {
    try {
        const userId = request.user_id;
        const bookingId = request.params.bookingId;

        if (!Number.isInteger(userId) || userId <= 0) {
            return response.status(401).json({ error: "Invalid authentication" });
        }

        if (!/^[1-9]\d*$/.test(bookingId)) {
            return response.status(400).json({ error: "Invalid booking ID" });
        }

        const id = Number(bookingId);
        if (!Number.isSafeInteger(id)) {
            return response.status(400).json({ error: "Invalid booking ID" });
        }

        const db = await initializedb();

        // Verify ownership → 404 if not found
        const booking = await db.get(
            `SELECT booking_id FROM bookings WHERE booking_id = ? AND user_id = ?`,
            [id, userId]
        );

        if (!booking) {
            return response.status(404).json({ error: "Booking not found" });
        }

        const history = await db.all(
            `SELECT * FROM booking_status_history
             WHERE booking_id = ?
             ORDER BY changed_at ASC`,
            [id]
        );

        return response.status(200).json({
            message: "Booking history fetched successfully",
            history
        });

    } catch (err) {
        console.error("Get history error:", err.message);
        return response.status(500).json({ error: "Unable to fetch history" });
    }
};


const getAssignmentHistory = async (request, response) => {
    try {
        const userId = request.user_id;
        const bookingId = request.params.bookingId;

        if (!Number.isInteger(userId) || userId <= 0) {
            return response.status(401).json({ error: "Invalid authentication" });
        }

        if (!/^[1-9]\d*$/.test(bookingId)) {
            return response.status(400).json({ error: "Invalid booking ID" });
        }

        const id = Number(bookingId);
        if (!Number.isSafeInteger(id)) {
            return response.status(400).json({ error: "Invalid booking ID" });
        }

        const db = await initializedb();

        // Verify ownership → 404 if not found
        const booking = await db.get(
            `SELECT booking_id FROM bookings WHERE booking_id = ? AND user_id = ?`,
            [id, userId]
        );

        if (!booking) {
            return response.status(404).json({ error: "Booking not found" });
        }

        const history = await db.all(
            `SELECT * FROM booking_assignment_history
             WHERE booking_id = ?
             ORDER BY created_at ASC`,
            [id]
        );

        return response.status(200).json({
            message: "Assignment history fetched successfully",
            history
        });

    } catch (err) {
        console.error("Get assignment history error:", err.message);
        return response.status(500).json({ error: "Unable to fetch assignment history" });
    }
};


module.exports = {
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
};