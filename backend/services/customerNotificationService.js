const createCustomerNotification = async (
    db,
    {
        customerId,
        type,
        title,
        message,
        bookingId,
        sourceType,
        sourceId
    }
) => {
    if (
        !Number.isSafeInteger(customerId) ||
        customerId <= 0 ||
        !Number.isSafeInteger(sourceId) ||
        sourceId <= 0 ||
        typeof sourceType !== "string" ||
        !sourceType ||
        typeof type !== "string" ||
        typeof title !== "string" ||
        !title.trim() ||
        typeof message !== "string" ||
        !message.trim()
    ) {
        throw new Error("Invalid customer notification data");
    }

    const eventKey = `${sourceType}:${sourceId}:${type}`;

    await db.run(
        `INSERT INTO customer_notifications (
            customer_id, type, title, message, booking_id, event_key
         )
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(event_key) DO NOTHING`,
        [customerId, type, title.trim(), message.trim(), bookingId, eventKey]
    );
};

module.exports = createCustomerNotification;
