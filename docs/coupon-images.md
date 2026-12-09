# Coupon artwork and admin editor

The admin editor requires code, title, description and a positive discount.
Image, validity dates, discount cap, minimum order, features and usage limits are
optional. Both the editor and API reject invalid amounts, fractional usage
limits, invalid colours, backwards dates, unsafe image references and percentage
discounts above 100. Empty applicability means all services.

The shared `FileUploadInput` uploads artwork into the `coupons` AWS folder or
accepts an HTTP(S) URL. Save is disabled during uploads. `imageUrl` is stored on
the coupon and returned by both public and admin listing endpoints. Editing
preserves the reference; removing it sends null. Clearing images does not delete
an external image or a shared storage object.

The user app resolves uploaded keys using `ApiConfig.mediaUrl`, displays the
image inside the existing animated home coupon card, and uses the medicine
illustration when the reference is absent, loading, or fails to load. Card
geometry and actions are retained.

## Deployment

Migration `20261010020000_coupon_image` adds one nullable column, preserving
existing coupon records. It has been applied to the configured database using
`node scripts/apply-coupon-image-migration.cjs`, which records a checksum in
Prisma migration history. Do not replay unrelated migrations on that populated
database. Deploy the updated API/admin frontend and rebuild the Flutter app to
make the new editor and images available in production.

Regenerate Prisma before the backend build. On Windows, a running API process
can hold the query-engine DLL open; stop that process before regeneration.
The local watcher was reloaded to pick up the new client schema.

## Verification

- 18 schema unit tests: required fields, URLs and upload keys, invalid amounts,
  dates, usage limits, colours and service types.
- `scripts/e2e-coupon-images.ts`: 19 checks using real HTTP/auth, PostgreSQL and
  AWS upload/read/delete. Fixtures stay inactive and only owned fixtures are
  removed. Public S3 readability is checked because the app uses direct URLs.
- Browser: invalid required fields rejected, URL preview rendered, inactive
  coupon saved, reopened fields and image retained, and DB persistence verified.
  Browser fixture removed after verification; desktop and mobile layouts checked.
- Flutter: 12 coupon slider tests cover URL/key parsing, image failure fallback,
  repeated autoplay/swipes, narrow widths and larger text sizes.
