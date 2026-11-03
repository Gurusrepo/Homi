
const initializedb = require("../database/database");


// 1. Create address

const createAddress = async (request, response) => {
    try {
        const db = await initializedb();
        const userId = request.user_id;

        const {
            address_label,
            street,
            city,
            state,
            pincode,
            landmark
        } = request.body || {};

        // Validate required fields
        const requiredFields = {
            address_label,
            street,
            city,
            state,
            pincode
        };

        for (const [key, value] of Object.entries(requiredFields)) {
            if (typeof value !== "string" || !value.trim()) {
                return response.status(400).json({
                    error: `${key} must be a non-empty string`
                });
            }
        }

        // Validate pincode
        if (!/^\d{6}$/.test(pincode.trim())) {
            return response.status(400).json({
                error: "Pincode must contain exactly 6 digits"
            });
        }

        // Validate optional landmark
        if (landmark !== undefined && landmark !== null &&
            typeof landmark !== "string") {
            return response.status(400).json({
                error: "Landmark must be a string"
            });
        }

        const query = `
            INSERT INTO addresses
            (user_id, address_label, street, city, state, pincode, landmark)
            VALUES (?, ?, ?, ?, ?, ?, ?)
        `;

        const result = await db.run(query, [
            userId,
            address_label.trim(),
            street.trim(),
            city.trim(),
            state.trim(),
            pincode.trim(),
            typeof landmark === "string" ? landmark.trim() : null
        ]);

        return response.status(201).json({
            message: "Address added successfully",
            address_id: result.lastID
        });

    } catch (err) {
        console.error("Create address error:", err.message);
        return response.status(500).json({
            error: "Unable to add address"
        });
    }
};



// 2. Get all addresses of logged-in user

const getAddresses = async (request, response) => {
    try {
        const db = await initializedb();
        const userId = request.user_id;

        const query = `
            SELECT address_id, address_label, street,
                   city, state, pincode, landmark
            FROM addresses
            WHERE user_id = ?
            ORDER BY address_id DESC
        `;

        const addresses = await db.all(query, [userId]);

        return response.status(200).json(addresses);

    } catch (err) {
        console.error("Get addresses error:", err.message);
        return response.status(500).send("Unable to retrieve addresses");
    }
};


// 3. Get one address

const getAddress = async (request, response) => {
    try {
        const db = await initializedb();
        const userId = request.user_id;
        const { addressId } = request.params;

        if (!/^[1-9]\d*$/.test(addressId)) {
            return response.status(400).json({
                error: "Invalid address ID"
            });
        }

        const query = `
            SELECT address_id, address_label, street,
                   city, state, pincode, landmark
            FROM addresses
            WHERE address_id = ? AND user_id = ?
        `;

        const address = await db.get(query, [addressId, userId]);

        if (!address) {
            return response.status(404).json("Address not found");
        }

        return response.status(200).json(address);

    } catch (err) {
        console.error("Get address error:", err.message);
        return response.status(500).send("Unable to retrieve address");
    }
};


// 4. Update address


const updateAddress = async (request, response) => {
    try {
        const db = await initializedb();
        const userId = request.user_id;
        const { addressId } = request.params;
        const body = request.body || {};

        // Validate address ID
        if (!/^[1-9]\d*$/.test(addressId)) {
            return response.status(400).json({
                error: "Invalid address ID"
            });
        }

        const allowedFields = [
            "address_label",
            "street",
            "city",
            "state",
            "pincode",
            "landmark"
        ];

        const entries = Object.entries(body);

        if (entries.length === 0) {
            return response.status(400).json({
                error: "Provide fields to update"
            });
        }

        for (const [key, value] of entries) {

            if (!allowedFields.includes(key)) {
                return response.status(400).json({
                    error: `Invalid field: ${key}`
                });
            }

            if (key === "landmark" && value === null) {
                continue;
            }

            if (typeof value !== "string") {
                return response.status(400).json({
                    error: `${key} must be a string`
                });
            }

            if (key === "landmark") {
                continue;
            }

            if (!value.trim()) {
                return response.status(400).json({
                    error: `${key} cannot be empty`
                });
            }

            if (
                key === "pincode" &&
                !/^\d{6}$/.test(value.trim())
            ) {
                return response.status(400).json({
                    error: "Pincode must contain exactly 6 digits"
                });
            }
        }

        const updates = Object.fromEntries(
            entries.map(([key, value]) => [
                key,
                typeof value === "string" ? value.trim() : value
            ])
        );

        const setClause = Object.keys(updates)
            .map(key => `${key} = ?`)
            .join(", ");

        const query = `
            UPDATE addresses
            SET ${setClause}
            WHERE address_id = ? AND user_id = ?
        `;

        const result = await db.run(query, [
            ...Object.values(updates),
            Number(addressId),
            userId
        ]);

        if (result.changes === 0) {
            return response.status(404).json({
                error: "Address not found"
            });
        }

        return response.status(200).json({
            message: "Address updated successfully"
        });

    } catch (err) {
        console.error("Update address error:", err.message);
        return response.status(500).json({
            error: "Unable to update address"
        });
    }
};



// 5. Delete address

const deleteAddress = async (request, response) => {
    try {
        const db = await initializedb();
        const userId = request.user_id;
        const { addressId } = request.params;

        if (!/^[1-9]\d*$/.test(addressId)) {
            return response.status(400).json({
                error: "Invalid address ID"
            });
        }

        const query = `
            DELETE FROM addresses
            WHERE address_id = ? AND user_id = ?
        `;

        const result = await db.run(query, [addressId, userId]);

        if (result.changes === 0) {
            return response.status(404).json("Address not found");
        }

        return response.status(200).send("Address deleted successfully");

    } catch (err) {
        console.error("Delete address error:", err.message);
        return response.status(500).send("Unable to delete address");
    }
};


module.exports = {
    createAddress,
    getAddresses,
    getAddress,
    updateAddress,
    deleteAddress
};
