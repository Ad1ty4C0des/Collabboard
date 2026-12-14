-- Positions must sort byte by byte, exactly like JavaScript's < on ASCII strings.
-- The default collation (en_US.utf8) would sort "a" before "B" and break ordering.
ALTER TABLE "Task"   ALTER COLUMN "position" TYPE TEXT COLLATE "C";
ALTER TABLE "Column" ALTER COLUMN "position" TYPE TEXT COLLATE "C";

-- Keep Task.search up to date. A trigger is used instead of a generated column because
-- Prisma does not model generated columns and could try to rewrite them in later migrations.
CREATE OR REPLACE FUNCTION task_search_update() RETURNS trigger AS $$
BEGIN
  NEW.search :=
    setweight(to_tsvector('english', coalesce(NEW.title, '')), 'A') ||
    setweight(to_tsvector('english', coalesce(NEW.description, '')), 'B');
  RETURN NEW;
END
$$ LANGUAGE plpgsql;

CREATE TRIGGER task_search_trigger
  BEFORE INSERT OR UPDATE OF title, description ON "Task"
  FOR EACH ROW EXECUTE FUNCTION task_search_update();