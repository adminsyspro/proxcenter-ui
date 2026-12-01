UPDATE "deployments"
SET "config" = ("config"::jsonb #- '{cloudInit,cipassword}')::json
WHERE jsonb_typeof("config"::jsonb -> 'cloudInit') = 'object'
  AND ("config"::jsonb -> 'cloudInit') ? 'cipassword';

UPDATE "blueprints"
SET "cloud_init" = ("cloud_init"::jsonb - 'cipassword')::json
WHERE jsonb_typeof("cloud_init"::jsonb) = 'object'
  AND "cloud_init"::jsonb ? 'cipassword';
