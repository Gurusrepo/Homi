const { open } = require("sqlite");
const sqlite3 = require("sqlite3");
const path = require("path");
const runMigrations = require("./migrationRunner");

const dbpath = path.join(__dirname, "database.db");

let dbPromise = null;

const initializedb = () => {

    if (dbPromise) {
        return dbPromise;
    }

    dbPromise = (async () => {

        let db = null;
        
        try {

                db = await open({
                filename: dbpath,
                driver: sqlite3.Database
            });
        
            await db.run("PRAGMA foreign_keys = ON");

            
            // user table 

            const createTable = `CREATE TABLE IF NOT EXISTS users (
                                    user_id INTEGER PRIMARY KEY AUTOINCREMENT,
                                    name VARCHAR NOT NULL,
                                    user_name VARCHAR NOT NULL UNIQUE,
                                    password VARCHAR NOT NULL,
                                    email VARCHAR NOT NULL UNIQUE,
                                    phone VARCHAR NOT NULL
                                );` 
            
            
            await db.run(createTable)
             
            // password reset table

            const createPasswordResetsTable = `
                    CREATE TABLE IF NOT EXISTS password_resets (
                        reset_id INTEGER PRIMARY KEY AUTOINCREMENT,
                        user_id INTEGER NOT NULL UNIQUE,
                        otp_hash TEXT NOT NULL,
                        expires_at INTEGER NOT NULL,
                        attempts INTEGER NOT NULL DEFAULT 0,
                        created_at INTEGER NOT NULL,
                        FOREIGN KEY (user_id)
                            REFERENCES users(user_id)
                            ON DELETE CASCADE )`;

            await db.exec(createPasswordResetsTable);
            
            
            // Address table
            
            const addressTable = `
            CREATE TABLE IF NOT EXISTS addresses (
                address_id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id INTEGER NOT NULL,
                address_label VARCHAR NOT NULL,
                street VARCHAR NOT NULL,
                city VARCHAR NOT NULL,
                state VARCHAR NOT NULL,
                pincode VARCHAR NOT NULL
                    CHECK (length(pincode) = 6 AND pincode NOT GLOB '*[^0-9]*'),
                landmark VARCHAR,
                FOREIGN KEY (user_id)
                    REFERENCES users(user_id)
                    ON DELETE CASCADE);`;
        
            await db.run(addressTable); 

            await db.run(`
                CREATE INDEX IF NOT EXISTS idx_addresses_user_id
                ON addresses(user_id)
            `);
            
            
            // service categories table
            
                const createServiceCategoriesTable = `
                    CREATE TABLE IF NOT EXISTS service_categories (
                        category_id INTEGER PRIMARY KEY AUTOINCREMENT,
                        category_name TEXT NOT NULL UNIQUE,
                        is_active INTEGER NOT NULL DEFAULT 1
                            CHECK (is_active IN (0, 1))
                    );
                `;
            
                await db.run(createServiceCategoriesTable);
            
            // services table
            
                const createServicesTable = `
                    CREATE TABLE IF NOT EXISTS services (
                        service_id INTEGER PRIMARY KEY AUTOINCREMENT,
                        category_id INTEGER NOT NULL,
                        service_name TEXT NOT NULL,
                        description TEXT,
                        base_price REAL NOT NULL DEFAULT 0
                            CHECK (base_price >= 0),
                        is_active INTEGER NOT NULL DEFAULT 1
                            CHECK (is_active IN (0, 1)),
                        FOREIGN KEY (category_id)
                            REFERENCES service_categories(category_id),
                        UNIQUE (category_id, service_name)
                    );
                `;
            
                await db.run(createServicesTable);
            
            // booking table
                const createBookingsTable = `
                CREATE TABLE IF NOT EXISTS bookings (
                    booking_id INTEGER PRIMARY KEY AUTOINCREMENT,

                    user_id INTEGER NOT NULL,
                    service_id INTEGER NOT NULL,
                    address_id INTEGER,

                    -- Address snapshot
                    address_label TEXT NOT NULL,
                    street TEXT NOT NULL,
                    city TEXT NOT NULL,
                    state TEXT NOT NULL,
                    pincode TEXT NOT NULL,
                    landmark TEXT,

                    -- Booking details
                    description TEXT NOT NULL,
                    preferred_date TEXT NOT NULL,
                    preferred_time TEXT NOT NULL,

                    -- Pricing
                    booking_base_price REAL NOT NULL
                        CHECK (booking_base_price >= 0),

                    estimated_price REAL
                        CHECK (estimated_price >= 0),

                    final_price REAL
                        CHECK (final_price >= 0),

                    -- Booking lifecycle
                    status TEXT NOT NULL DEFAULT 'BOOKING_REQUESTED'
                        CHECK (status IN (
                            'BOOKING_REQUESTED',
                            'PROVIDER_ASSIGNED',
                            'INSPECTION',
                            'ESTIMATE_SUBMITTED',
                            'CUSTOMER_APPROVED',
                            'SERVICE_IN_PROGRESS',
                            'COMPLETED',
                            'CANCELLED'
                        )),

                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,

                    FOREIGN KEY (user_id)
                        REFERENCES users(user_id),

                    FOREIGN KEY (service_id)
                        REFERENCES services(service_id),

                    FOREIGN KEY (address_id)
                        REFERENCES addresses(address_id)
                        ON DELETE SET NULL
                );
                `;

                await db.run(createBookingsTable);

            // Create indexes

            await db.run(`
            CREATE INDEX IF NOT EXISTS idx_bookings_user_id
            ON bookings(user_id);
            `);

            await db.run(`
            CREATE INDEX IF NOT EXISTS idx_bookings_address_id
            ON bookings(address_id);
            `);

            await db.run(`
            CREATE INDEX IF NOT EXISTS idx_bookings_status
            ON bookings(status);
            `);
            
            // Run database migrations
            await runMigrations(db);

            
            
            // insert service-categories
            
                const insertCategory = `
                    INSERT OR IGNORE INTO service_categories (category_name)
                    VALUES (?);
                `;
            
                const categories = [
                    "Plumber",
                    "Electrician",
                    "Cleaner",
                    "Mobile-Technician",
                    "Mechanic-car",
                    "Mechanic-bike",
                    "cook",
                    "Barber"
                ];
            
                for (const category of categories) {
                    await db.run(insertCategory, [category]);
                }
            
            
            // insert services 
            
                const services = [
            
                // plumbers
                ["Plumber", "Pipe Leakage Repair", "Repair leaking pipes", 300],
                ["Plumber", "Tap Repair", "Repair or replace faulty taps", 150],
                ["Plumber", "Drain Blockage", "Clear blocked drains", 250],
            
                // Electricians
                ["Electrician", "Fan Installation", "Install ceiling or wall fans", 250],
                ["Electrician", "Switchboard Repair", "Repair faulty switches", 200],
                ["Electrician", "Light Installation", "Install lights and fixtures", 150],
            
                //cleaners
                ["Cleaner", "Bathroom Cleaning", "Clean and sanitize bathrooms", 300],
                ["Cleaner", "Kitchen Cleaning", "Clean kitchen surfaces", 400],
                ["Cleaner", "Full Home Cleaning", "Clean the entire home", 1000],
            
                // mobile tecnician 
                ["Mobile-Technician","Display Change", "High Quality Display Changed onSpot with Warrenty", 1500],
                ["Mobile-Technician","Battery", "High Quality Battery Changed OnSpot with Warrenty", 800],
                ["Mobile-Technician","other" , "charging-port,mic,speaker" , 500], 
            
                // Car Mechanic
                ["Mechanic-car", "Car Not Starting", "Diagnose why the car will not start", 500],
                ["Mechanic-car", "Car Puncture Repair", "Repair a car tyre puncture", 300],
                ["Mechanic-car", "Car AC Inspection", "Inspect car air conditioning problems", 500],
                ["Mechanic-car", "Brake Inspection and Repair", "Inspect and repair brake issues", 500],
                ["Mechanic-car", "Battery Jump-Start", "Help start a car with a discharged battery", 300],
                ["Mechanic-car", "Engine Oil Change Labour", "Labour for changing engine oil", 400],
            
                // Bike Mechanic
                ["Mechanic-bike", "Bike Not Starting", "Diagnose why the bike will not start", 200],
                ["Mechanic-bike", "Bike Puncture Repair", "Repair a bike tyre puncture", 100],
                ["Mechanic-bike", "Battery Replacement Labour", "Labour for replacing a bike battery", 150],
                ["Mechanic-bike", "Brake Adjustment", "Adjust bike brakes", 150],
                ["Mechanic-bike", "Chain Cleaning", "Clean and lubricate the bike chain", 150],
                ["Mechanic-bike", "Engine Oil Change Labour", "Labour for changing engine oil", 150],
            
                // Cook
                ["cook", "Daily Meal Preparation", "Prepare daily meals at home", 300],
                ["cook", "Breakfast Preparation", "Prepare breakfast at home", 200],
                ["cook", "Lunch Preparation", "Prepare lunch at home", 300],
                ["cook", "Dinner Preparation", "Prepare dinner at home", 300],
                ["cook", "Family Meal Preparation", "Prepare meals for a family", 500],
                ["cook", "Small Gathering Cooking", "Cook for a small gathering", 800],
            
                // Barber
                ["Barber", "Haircut", "Provide a haircut at home", 150],
                ["Barber", "Beard Trimming", "Trim and shape the beard", 100],
                ["Barber", "Haircut and Beard Combo", "Haircut with beard trimming", 250],
                ["Barber", "Head Shave", "Provide a head shave", 100],
                ["Barber", "Hair Styling", "Style hair as requested", 200],
                ["Barber", "Grooming Package", "Combined grooming services", 350],
            
            ];
            
            const insertService = `
                INSERT OR IGNORE INTO services
                (category_id, service_name, description, base_price)
                VALUES (?, ?, ?, ?);
            `;
            
            for (const [category_name, service_name, description, base_price] of services) {
            
                const category = await db.get(
                    `SELECT category_id
                     FROM service_categories
                     WHERE category_name = ? AND is_active = 1`,
                    [category_name]
                );
            
                if (!category) {
                    throw new Error(`Category not found: ${category_name}`);
                }
            
                await db.run(insertService, [
                    category.category_id,
                    service_name,
                    description,
                    base_price
                ]);
            }

            return db;

        } catch (err) {

            console.error("Database initialization failed:");
            console.error(err.stack || err);
        
            if (db) {
                await db.close();
            }
        
            dbPromise = null;
        
            throw err;
        }
        
        })();

    return dbPromise;
};

module.exports = initializedb;


