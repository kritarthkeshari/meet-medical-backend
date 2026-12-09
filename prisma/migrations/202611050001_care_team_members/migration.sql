-- CreateTable
CREATE TABLE "care_team_members" (
    "id" TEXT NOT NULL,
    "staffProfileId" TEXT NOT NULL,
    "isVisible" BOOLEAN NOT NULL DEFAULT true,
    "photoUrl" TEXT,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "care_team_members_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "care_team_members_staffProfileId_key" ON "care_team_members"("staffProfileId");

-- CreateIndex
CREATE INDEX "care_team_members_isVisible_sortOrder_idx" ON "care_team_members"("isVisible", "sortOrder");

-- AddForeignKey
ALTER TABLE "care_team_members" ADD CONSTRAINT "care_team_members_staffProfileId_fkey" FOREIGN KEY ("staffProfileId") REFERENCES "staff_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

