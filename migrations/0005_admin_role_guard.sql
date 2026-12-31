-- An admin role cannot have a parent role. The library checks this before writing; these triggers also hold it when
-- two connections write at once. Both sides take the same per-role lock, so the second one waits for the first to
-- finish and then reads what it wrote. An advisory lock needs no privilege on the tables.
CREATE OR REPLACE FUNCTION "public"."zg_reject_admin_child"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('zg_admin_role:' || NEW.child_role_id::text, 0));
  IF EXISTS (SELECT 1 FROM "public"."roles" WHERE id = NEW.child_role_id AND is_admin) THEN
    RAISE EXCEPTION 'an admin role cannot have a parent role'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'zg_admin_role_has_no_parent';
  END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION "public"."zg_reject_parented_admin"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('zg_admin_role:' || NEW.id::text, 0));
  IF EXISTS (SELECT 1 FROM "public"."role_parents" WHERE child_role_id = NEW.id) THEN
    RAISE EXCEPTION 'an admin role cannot have a parent role'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'zg_admin_role_has_no_parent';
  END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
DROP TRIGGER IF EXISTS "zg_admin_child" ON "public"."role_parents";
CREATE TRIGGER "zg_admin_child"
  BEFORE INSERT OR UPDATE OF child_role_id ON "public"."role_parents"
  FOR EACH ROW EXECUTE FUNCTION "public"."zg_reject_admin_child"();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "zg_parented_admin" ON "public"."roles";
CREATE TRIGGER "zg_parented_admin"
  BEFORE UPDATE OF is_admin ON "public"."roles"
  FOR EACH ROW WHEN (NEW.is_admin AND NOT OLD.is_admin)
  EXECUTE FUNCTION "public"."zg_reject_parented_admin"();
