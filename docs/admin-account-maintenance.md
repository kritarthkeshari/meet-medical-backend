# Email-only admin-panel accounts

The migration `202611140001_optional_team_member_phone` allows a null user phone
only for ADMIN or TEAM_MEMBER accounts with a nonempty email. Other account
roles still require phone numbers. Existing numbers and their unique constraint
are preserved; no fake numbers are generated.

The Add team member form labels mobile as optional. A supplied mobile must be
valid and unused, and email is always required. Email-only team members sign in
with email/password on their assigned portal. Deploy backend and frontend together.

## Replace a superadmin

Run interactively from the backend project folder (never from GitHub Actions):

```bash
node scripts/replace-superadmin.cjs
```

It reads this project's `.env` for database access and prompts for the old
superadmin email, new name/email, optional mobile, and a new password twice.
Passwords are hidden and are not accepted as command-line arguments or logged.
Use 12-72 characters with uppercase, lowercase and a number. The script hashes
the password, creates an ACTIVE ADMIN with an admin profile at access level 3,
and sets the specified old ADMIN to INACTIVE in one serializable transaction.
A failure rolls back the transaction. Existing old account history remains.
It does not physically delete the old user or related business/audit records.

Apply the optional-phone migration before using an empty phone. No admin account
is created or deactivated just by adding or testing this script.
