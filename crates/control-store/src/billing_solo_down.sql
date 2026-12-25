DELETE FROM cp_plan_limits WHERE plan = 'solo';

DELETE FROM cp_checkout_attempts WHERE plan = 'solo';

UPDATE cp_billing_profiles
SET grant_plan = NULL, grant_expires_at = NULL
WHERE grant_plan = 'solo';

UPDATE cp_billing_profiles
SET plan = NULL, paid_through = NULL, trial_end = NULL
WHERE plan = 'solo';

ALTER TABLE cp_plan_limits DROP CONSTRAINT cp_plan_limits_plan_check;
ALTER TABLE cp_plan_limits ADD CONSTRAINT cp_plan_limits_plan_check
    CHECK (plan IN ('free', 'go', 'pro', 'enterprise', 'selfHosted'));

ALTER TABLE cp_checkout_attempts DROP CONSTRAINT cp_checkout_attempts_plan_check;
ALTER TABLE cp_checkout_attempts ADD CONSTRAINT cp_checkout_attempts_plan_check
    CHECK (plan IN ('go', 'pro'));

ALTER TABLE cp_billing_profiles DROP CONSTRAINT cp_billing_profiles_grant_plan_check;
ALTER TABLE cp_billing_profiles ADD CONSTRAINT cp_billing_profiles_grant_plan_check
    CHECK (grant_plan IN ('free', 'go', 'pro', 'enterprise'));

ALTER TABLE cp_billing_profiles DROP CONSTRAINT cp_billing_profiles_plan_check;
ALTER TABLE cp_billing_profiles ADD CONSTRAINT cp_billing_profiles_plan_check
    CHECK (plan IN ('go', 'pro'));
