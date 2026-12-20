-- People who joined with an emailed invitation before migration 0079_sso.sql added `email_verified_at`
-- proved their email address when they accepted the link, so backfill `email_verified_at = created_at`
-- for them. Anyone created at or after the earliest recorded `email_verified_at` already had `0079`
-- running when they joined, so a NULL `email_verified_at` there means they changed their email address
-- in their profile and must not be re-verified.
UPDATE users
SET email_verified_at = created_at
WHERE invited_by IS NOT NULL
  AND email_verified_at IS NULL
  AND email_address IS NOT NULL
  AND created_at < coalesce((SELECT min(email_verified_at) FROM users WHERE email_verified_at IS NOT NULL), '9999');
