# Prisma (CLI only, read-only)

Prisma is installed here as a **development-only CLI**. It is used for:

- introspecting the existing SQLite database (`prisma db pull`)
- keeping a read-only description of the schema (`prisma/schema.prisma`)
- validating and formatting that description (`prisma validate`, `prisma format`)
- proving the CLI reaches the same database file (`prisma db execute --file prisma/verify.sql`)

It is **not** a runtime dependency. `@prisma/client`, `@prisma/adapter-better-sqlite3`,
`better-sqlite3` and TypeScript are deliberately not installed.

## Schema authority

`prisma/schema.prisma` is a **description**, not the source of truth.

The authoritative DDL is:

- `backend/database/database.js` (bootstrap tables, seeds)
- `backend/database/migrations/*.js` (all schema evolution)

Prisma cannot express this project's `CHECK` constraints, `ON DELETE` actions or
indexes faithfully, so the generated schema will differ from the real DDL.
That is expected and harmless because Prisma never writes.

## Forbidden commands

These are never run in this project:

```text
prisma init
prisma db push
prisma migrate dev
prisma migrate reset
prisma migrate deploy
prisma generate
prisma db execute --file <any script that writes>
```

Any of them could create a second database, rewrite the live schema, or destroy
user data. `prisma.config.ts` guards the database path, but the rule is: do not
run them.

## Re-running introspection

After an approved migration phase, the description can be refreshed safely:

```powershell
cd backend
npx prisma db pull
npx prisma validate
npx prisma format
```

`db pull` only reads the database. Confirm the file hash is unchanged afterwards.

## Verification

```powershell
cd backend
npx prisma db execute --file prisma/verify.sql   # CLI connectivity
node scripts/verify-db.js                        # read-only assertions
```
