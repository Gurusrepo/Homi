-- Read-only connectivity check for the Prisma CLI.
-- Run with: npx prisma db execute --file prisma/verify.sql
-- This file must never contain INSERT, UPDATE, DELETE or DDL statements.

SELECT 'homi-prisma-connectivity-ok' AS check_result;

SELECT COUNT(*) AS service_categories FROM service_categories;
SELECT COUNT(*) AS services FROM services;
SELECT COUNT(*) AS users FROM users;
SELECT COUNT(*) AS bookings FROM bookings;
