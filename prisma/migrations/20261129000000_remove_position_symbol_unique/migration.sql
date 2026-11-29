-- Drop unique constraint on symbol so historical archived positions can coexist with a new active position.
DROP INDEX IF EXISTS "Position_symbol_key";

-- Index symbol for lookups.
CREATE INDEX "Position_symbol_idx" ON "Position"("symbol");

-- Enforce at most one active (non-archived) position per symbol.
CREATE UNIQUE INDEX "Position_symbol_active_key" ON "Position"("symbol") WHERE "isArchived" = false;
