-- What the licences count (Proxmox nodes, Kubernetes nodes, connected VDI
-- users): the highest level of each day, and the highest since the last reset.

CREATE TABLE "license_usage_days" (
    "kind" TEXT NOT NULL,
    "scope" TEXT NOT NULL,
    "day" DATE NOT NULL,
    "peak" INTEGER NOT NULL,
    -- The largest quantity licensed that day, null when none was known.
    "licensed" INTEGER,

    CONSTRAINT "license_usage_days_pkey" PRIMARY KEY ("kind", "scope", "day")
);
-- The purge.
CREATE INDEX "license_usage_days_day_idx" ON "license_usage_days"("day");

CREATE TABLE "license_usage_peaks" (
    "kind" TEXT NOT NULL,
    "scope" TEXT NOT NULL,
    "peak" INTEGER NOT NULL,
    "reached_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reset_at" TIMESTAMPTZ(3),

    CONSTRAINT "license_usage_peaks_pkey" PRIMARY KEY ("kind", "scope")
);
