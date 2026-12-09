-- Care team members an admin adds by hand have no provider account.
ALTER TABLE "care_team_members" ALTER COLUMN "staffProfileId" DROP NOT NULL;
ALTER TABLE "care_team_members" ADD COLUMN "name" TEXT;
ALTER TABLE "care_team_members" ADD COLUMN "category" "StaffType";
ALTER TABLE "care_team_members" ADD COLUMN "speciality" TEXT;

-- CreateIndex
CREATE INDEX "care_team_members_category_idx" ON "care_team_members"("category");
