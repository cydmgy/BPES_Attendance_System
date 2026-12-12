-- 017_password_cooldown: when a user last changed their own password (7-day cooldown, utils/cooldown.js).
-- Already applied by hand on 2026-12-12; safe to re-run. NULL = never changed (or an admin reset it), so no cooldown.
-- The built-in admin has no row here and is exempt.
ALTER TABLE students ADD COLUMN IF NOT EXISTS password_changed_at timestamptz;
ALTER TABLE instructors ADD COLUMN IF NOT EXISTS password_changed_at timestamptz;
