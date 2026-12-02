require("dotenv").config();

const initializedb = require("./database/database");
const app = require("./app");

const PORT = Number(process.env.PORT) || 3000;

const startServer = async () => {
    try {

        await initializedb();

        app.listen(PORT, () => {
            console.log(`Server is running at http://localhost:${PORT}/`);
        });
    }
    catch (err) {
        console.error("Starting server error:");
        console.error(err.stack || err);
        process.exit(1);
    }
};

startServer();
