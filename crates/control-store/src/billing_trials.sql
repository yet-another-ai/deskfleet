ALTER TABLE cp_site_settings
    ADD COLUMN subscription_trial_days INTEGER NOT NULL DEFAULT 7
    CHECK (subscription_trial_days >= 0 AND subscription_trial_days <= 730);

ALTER TABLE cp_billing_profiles
    ADD COLUMN trial_end BIGINT,
    ADD COLUMN trial_used_at BIGINT;

ALTER TABLE cp_checkout_attempts
    ADD COLUMN trial_days INTEGER NOT NULL DEFAULT 0
    CHECK (trial_days >= 0 AND trial_days <= 730);
