CREATE TABLE "deployment" (
	"id" text PRIMARY KEY NOT NULL,
	"epoch" text NOT NULL,
	"only" bigint NOT NULL,
	"created_at" bigint NOT NULL,
	CONSTRAINT "deployment_only_unique" UNIQUE("only")
);
