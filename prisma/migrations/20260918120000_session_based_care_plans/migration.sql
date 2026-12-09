-- Packages sold by the session (physiotherapy) rather than by the day.
ALTER TABLE "care_plans" ADD COLUMN "sessionCount" INTEGER;
ALTER TABLE "care_plans" ADD COLUMN "sessionMinutes" INTEGER;
ALTER TABLE "care_plans" ADD COLUMN "validityDays" INTEGER;

-- Physiotherapy plans already counted sessions in "durationDays" — that is what
-- the app printed as "10 Sessions" — so carry the number across rather than
-- leaving every existing plan looking like a one-session package. The validity
-- keeps the span those bookings already ran for, and a session lasts as long as
-- the service's own slot.
UPDATE "care_plans" cp
SET "sessionCount" = cp."durationDays",
    "validityDays" = cp."durationDays",
    "sessionMinutes" = s."slotMinutes"
FROM "nursing_services" s
WHERE s."id" = cp."nursingServiceId"
  AND UPPER(s."type") = 'PHYSIOTHERAPY'
  AND cp."durationDays" > 0;
