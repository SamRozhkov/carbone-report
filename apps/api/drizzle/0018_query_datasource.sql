ALTER TABLE "template_params" ADD COLUMN "datasource_id" uuid;--> statement-breakpoint
ALTER TABLE "template_queries" ADD COLUMN "datasource_id" uuid;--> statement-breakpoint
-- Запросы выполнялись в подключении шаблона: существующим строкам переносим его.
UPDATE "template_queries"
   SET "datasource_id" = "templates"."datasource_id"
  FROM "templates"
 WHERE "template_queries"."template_id" = "templates"."id";--> statement-breakpoint
-- SQL-параметры выполнялись в подключении шаблона; у параметров без SQL подключения нет.
UPDATE "template_params"
   SET "datasource_id" = "templates"."datasource_id"
  FROM "templates"
 WHERE "template_params"."template_id" = "templates"."id"
   AND "template_params"."type" = 'query';--> statement-breakpoint
ALTER TABLE "template_queries" ALTER COLUMN "datasource_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "template_params" ADD CONSTRAINT "template_params_datasource_id_datasources_id_fk" FOREIGN KEY ("datasource_id") REFERENCES "public"."datasources"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "template_queries" ADD CONSTRAINT "template_queries_datasource_id_datasources_id_fk" FOREIGN KEY ("datasource_id") REFERENCES "public"."datasources"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "template_params" ADD CONSTRAINT "template_params_query_datasource_check" CHECK ("template_params"."type" <> 'query' OR "template_params"."datasource_id" IS NOT NULL);
