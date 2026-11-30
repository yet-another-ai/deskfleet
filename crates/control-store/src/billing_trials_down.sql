ALTER TABLE cp_checkout_attempts
    DROP COLUMN trial_days;

ALTER TABLE cp_billing_profiles
    DROP COLUMN trial_end,
    DROP COLUMN trial_used_at;

ALTER TABLE cp_site_settings
    DROP COLUMN subscription_trial_days;
