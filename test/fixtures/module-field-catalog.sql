-- The module field catalog table, which is not part of the 0.1.0 migrations.
CREATE TABLE "module_field_catalog" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"module_key" text NOT NULL,
	"field_key" text NOT NULL,
	"table_name" text NOT NULL,
	"column_name" text NOT NULL,
	CONSTRAINT "module_field_catalog_module_key_field_key_unique" UNIQUE("module_key","field_key")
);
ALTER TABLE "module_field_catalog" ADD CONSTRAINT "module_field_catalog_module_key_modules_key_fk" FOREIGN KEY ("module_key") REFERENCES "public"."modules"("key") ON DELETE no action ON UPDATE no action;
ALTER TABLE "module_field_catalog" ADD COLUMN "created_at" timestamp with time zone DEFAULT now() NOT NULL;
ALTER TABLE "module_field_catalog" ADD COLUMN "updated_at" timestamp with time zone DEFAULT now() NOT NULL;
ALTER TABLE "module_field_catalog" ADD COLUMN "created_by" uuid DEFAULT public.zg_current_caller_id();
ALTER TABLE "module_field_catalog" ADD COLUMN "updated_by" uuid DEFAULT public.zg_current_caller_id();
DROP TRIGGER IF EXISTS "zg_audit_columns" ON "public"."module_field_catalog";
CREATE TRIGGER "zg_audit_columns"
  BEFORE UPDATE ON "public"."module_field_catalog"
  FOR EACH ROW EXECUTE FUNCTION "public"."zg_set_audit_columns"();
