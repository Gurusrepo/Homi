import path from "node:path";
import fs from "node:fs";
import { defineConfig } from "prisma/config";

// The Prisma CLI must operate on the existing database only.
// Both supported working directories are checked, and the command fails
// loudly if neither contains the existing file, so Prisma can never fall
// back to creating a second database.
const candidates = [
  path.resolve(process.cwd(), "database", "database.db"),
  path.resolve(process.cwd(), "backend", "database", "database.db"),
];

const dbFile = candidates.find((candidate) => fs.existsSync(candidate));

if (!dbFile) {
  throw new Error(
    `Refusing to run: the existing database was not found. Checked:\n${candidates.join("\n")}`
  );
}

const backendRoot = path.dirname(path.dirname(dbFile));

export default defineConfig({
  schema: path.join(backendRoot, "prisma", "schema.prisma"),
  datasource: {
    url: `file:${dbFile.replace(/\\/g, "/")}`,
  },
});
