-- 0003 replaced the primary key of grants with a unique constraint over a nullable column, which cannot serve as the
-- replica identity. Without one, updates and deletes fail on a table that is in a publication.
ALTER TABLE "grants" REPLICA IDENTITY FULL;
