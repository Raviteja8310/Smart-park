-- Email verification by six-digit code (OTP) instead of a link.
-- Codes are stored only as a user-bound hash in the existing token_hash column; the new counter
-- limits a single code to five verification attempts. Existing link tokens keep working until they expire.
ALTER TABLE email_verification_tokens
  ADD COLUMN attempt_count TINYINT UNSIGNED NOT NULL DEFAULT 0 AFTER expires_at;
