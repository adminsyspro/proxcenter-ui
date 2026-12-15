ALTER TABLE "security_policies" ALTER COLUMN "login_max_failed_attempts" SET DEFAULT 5;

UPDATE "security_policies" SET "login_max_failed_attempts" = 5 WHERE "login_max_failed_attempts" = 0;
