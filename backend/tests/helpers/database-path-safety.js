const fs = require("node:fs");
const path = require("node:path");

const normalize = (value) => {
    const resolved = path.resolve(value);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
};

const resolveRealPath = (value, depth = 0) => {
    const resolved = path.resolve(value);

    try {
        return fs.realpathSync(resolved);
    } catch (error) {
        if (error.code !== "ENOENT" || depth >= 40) {
            throw error;
        }
    }

    let linkTarget = null;

    try {
        linkTarget = fs.readlinkSync(resolved);
    } catch (error) {
        if (
            error.code !== "ENOENT" &&
            error.code !== "EINVAL" &&
            error.code !== "UNKNOWN"
        ) {
            throw error;
        }
    }

    if (linkTarget !== null) {
        return resolveRealPath(
            path.resolve(path.dirname(resolved), linkTarget),
            depth + 1
        );
    }

    return path.join(
        resolveRealPath(path.dirname(resolved), depth + 1),
        path.basename(resolved)
    );
};

const assertSafeDatabasePath = (databasePath, allowedRoot, realDatabasePath) => {
    const root = fs.realpathSync(allowedRoot);
    const realDatabase = resolveRealPath(realDatabasePath);
    const candidatePath = path.resolve(databasePath);
    const candidateParent = fs.realpathSync(path.dirname(candidatePath));
    const candidate = fs.existsSync(candidatePath)
        ? resolveRealPath(candidatePath)
        : path.join(candidateParent, path.basename(candidatePath));
    const relative = path.relative(root, candidate);

    if (normalize(candidate) === normalize(realDatabase)) {
        throw new Error("Refusing to use the real database for tests");
    }

    if (
        relative === "" ||
        relative === ".." ||
        relative.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relative)
    ) {
        throw new Error("Test database path must be inside its temporary directory");
    }

    return candidatePath;
};

module.exports = assertSafeDatabasePath;
