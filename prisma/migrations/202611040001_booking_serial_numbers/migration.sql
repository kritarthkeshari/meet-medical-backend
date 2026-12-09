-- Serial booking numbers: 1001, 1002, 1003, ...
--
-- One sequence is shared by every kind of booking, so a number is never issued
-- twice, even across tables or for bookings created at the same instant. The
-- unique indexes make the database itself refuse a duplicate from any path.
CREATE SEQUENCE "booking_number_seq" AS INTEGER START WITH 1001 MINVALUE 1001 NO CYCLE;

-- Each column is added first and given its default afterwards. Adding it with
-- the default in one step would number every existing booking. Existing rows
-- must stay NULL: they keep the reference they already have.
ALTER TABLE "service_bookings" ADD COLUMN "bookingNumber" INTEGER;
ALTER TABLE "service_bookings" ALTER COLUMN "bookingNumber" SET DEFAULT nextval('booking_number_seq');
CREATE UNIQUE INDEX "service_bookings_bookingNumber_key" ON "service_bookings"("bookingNumber");

ALTER TABLE "doctor_bookings" ADD COLUMN "bookingNumber" INTEGER;
ALTER TABLE "doctor_bookings" ALTER COLUMN "bookingNumber" SET DEFAULT nextval('booking_number_seq');
CREATE UNIQUE INDEX "doctor_bookings_bookingNumber_key" ON "doctor_bookings"("bookingNumber");

ALTER TABLE "nursing_requests" ADD COLUMN "bookingNumber" INTEGER;
ALTER TABLE "nursing_requests" ALTER COLUMN "bookingNumber" SET DEFAULT nextval('booking_number_seq');
CREATE UNIQUE INDEX "nursing_requests_bookingNumber_key" ON "nursing_requests"("bookingNumber");

ALTER TABLE "lab_test_bookings" ADD COLUMN "bookingNumber" INTEGER;
ALTER TABLE "lab_test_bookings" ALTER COLUMN "bookingNumber" SET DEFAULT nextval('booking_number_seq');
CREATE UNIQUE INDEX "lab_test_bookings_bookingNumber_key" ON "lab_test_bookings"("bookingNumber");

ALTER TABLE "pharmacy_orders" ADD COLUMN "bookingNumber" INTEGER;
ALTER TABLE "pharmacy_orders" ALTER COLUMN "bookingNumber" SET DEFAULT nextval('booking_number_seq');
CREATE UNIQUE INDEX "pharmacy_orders_bookingNumber_key" ON "pharmacy_orders"("bookingNumber");

ALTER TABLE "ambulance_bookings" ADD COLUMN "bookingNumber" INTEGER;
ALTER TABLE "ambulance_bookings" ALTER COLUMN "bookingNumber" SET DEFAULT nextval('booking_number_seq');
CREATE UNIQUE INDEX "ambulance_bookings_bookingNumber_key" ON "ambulance_bookings"("bookingNumber");
