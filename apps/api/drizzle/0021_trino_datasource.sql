ALTER TABLE "datasources" DROP CONSTRAINT "datasources_kind_check";--> statement-breakpoint
ALTER TABLE "datasources" ALTER COLUMN "database" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "datasources" ALTER COLUMN "password_enc" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "datasources" ADD COLUMN "catalog" text;--> statement-breakpoint
ALTER TABLE "datasources" ADD COLUMN "schema" text;--> statement-breakpoint
ALTER TABLE "datasources" ADD CONSTRAINT "datasources_relational_config_check" CHECK ("datasources"."kind" not in ('postgresql', 'mssql') or ("datasources"."database" is not null and "datasources"."password_enc" is not null and "datasources"."catalog" is null and "datasources"."schema" is null));--> statement-breakpoint
ALTER TABLE "datasources" ADD CONSTRAINT "datasources_trino_config_check" CHECK ("datasources"."kind" <> 'trino' or ("datasources"."catalog" is not null and "datasources"."database" is null));--> statement-breakpoint
ALTER TABLE "datasources" ADD CONSTRAINT "datasources_kind_check" CHECK ("datasources"."kind" in ('postgresql', 'mssql', 'trino'));