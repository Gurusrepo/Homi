const fs = require("node:fs");
const path = require("node:path");

const normalize = (value) => {
    const resolved = path.resolve(value);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
};

const assertSafeDatabasePath = (databasePath, allowedRoot, realDatabasePath) => {
    const root = fs.realpathSync(allowedRoot);
    const realDatabase = fs.realpathSync(realDatabasePath);
    const candidatePath = path.resolve(databasePath);
    const candidateParent = fs.realpathSync(path.dirname(candidatePath));
    const candidate = fs.existsSync(candidatePath)
        ? fs.realpathSync(candidatePath)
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
