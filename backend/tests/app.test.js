const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

test("app exports an Express app and does not listen on import", () => {
    const originalListen = http.Server.prototype.listen;
    let listenCalls = 0;

    http.Server.prototype.listen = function (...args) {
        listenCalls += 1;
        return originalListen.apply(this, args);
    };

    try {
        delete require.cache[require.resolve("../app")];
        const app = require("../app");

        assert.equal(typeof app, "function");
        assert.equal(typeof app.use, "function");
        assert.equal(typeof app.listen, "function");
        assert.equal(listenCalls, 0, "importing app.js must not start a listener");
    } finally {
        http.Server.prototype.listen = originalListen;
    }
});

describe("HTTP surface", () => {
    let server;
    let baseUrl;

    before(async () => {
        const app = require("../app");
        server = app.listen(0);
        await new Promise((resolve) => server.once("listening", resolve));
        baseUrl = `http://127.0.0.1:${server.address().port}`;
    });

    after(async () => {
        await new Promise((resolve, reject) => {
            server.close((error) => (error ? reject(error) : resolve()));
        });
    });

    // Missing credentials are authentication failures. These assertions prove
    // the booking router is reached, not that the request 404s.
    test("GET /api/bookings reaches the booking router", async () => {
        const response = await fetch(`${baseUrl}/api/bookings`);

        assert.equal(response.status, 401);
        assert.equal(
            response.headers.get("www-authenticate"),
            'Bearer realm="homi"'
        );
        assert.deepEqual(await response.json(), { error: "Unauthorized" });
    });

    test("GET /bookings reaches the booking router (proxy compatibility)", async () => {
        const response = await fetch(`${baseUrl}/bookings`);

        assert.equal(response.status, 401);
        assert.deepEqual(await response.json(), { error: "Unauthorized" });
    });

    test("POST /bookings reaches the create booking route", async () => {
        const response = await fetch(`${baseUrl}/bookings`, { method: "POST" });

        assert.equal(response.status, 401);
        assert.deepEqual(await response.json(), { error: "Unauthorized" });
    });

    test("GET /bookings/:bookingId reaches the booking lookup route", async () => {
        const response = await fetch(`${baseUrl}/bookings/1`);

        assert.equal(response.status, 401);
        assert.deepEqual(await response.json(), { error: "Unauthorized" });
    });

    test("unknown routes return a JSON 404", async () => {
        const response = await fetch(`${baseUrl}/definitely-not-a-route`);

        assert.equal(response.status, 404);
        assert.match(response.headers.get("content-type") || "", /application\/json/);
        assert.deepEqual(await response.json(), { error: "Not found" });
    });

    test("unknown API routes return a JSON 404", async () => {
        const response = await fetch(`${baseUrl}/api/definitely-not-a-route`);

        assert.equal(response.status, 404);
        assert.deepEqual(await response.json(), { error: "Not found" });
    });

    test("malformed JSON is handled by the central error handler", async () => {
        const response = await fetch(`${baseUrl}/users/login`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: "{"
        });

        assert.equal(response.status, 400);
        assert.equal(typeof (await response.json()).error, "string");
    });
});

test("errorHandler returns a JSON 500 without leaking the stack", () => {
    const errorHandler = require("../middleware/errorHandler");

    const response = {
        headersSent: false,
        statusCode: 200,
        payload: null,
        status(code) {
            this.statusCode = code;
            return this;
        },
        json(body) {
            this.payload = body;
            return this;
        }
    };

    const originalError = console.error;
    console.error = () => {};

    try {
        errorHandler(new Error("boom"), {}, response, () => {
            throw new Error("next() should not be called");
        });
    } finally {
        console.error = originalError;
    }

    assert.equal(response.statusCode, 500);
    assert.deepEqual(response.payload, { error: "Internal server error" });
});

test("errorHandler delegates to next when headers are already sent", () => {
    const errorHandler = require("../middleware/errorHandler");
    const failure = new Error("boom");
    let forwarded = null;

    errorHandler(failure, {}, { headersSent: true }, (err) => {
        forwarded = err;
    });

    assert.equal(forwarded, failure);
});
