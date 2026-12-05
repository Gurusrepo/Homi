const errorHandler = (err, request, response, next) => {
    if (response.headersSent) {
        return next(err);
    }

    const status = Number(err.status) || 500;

    if (status >= 500) {
        console.error(err.stack || err);
    } else {
        console.error(`${status} ${err.message}`);
    }

    response.status(status).json({
        error: status >= 500 ? "Internal server error" : err.message
    });
};

module.exports = errorHandler;
