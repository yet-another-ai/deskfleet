ALTER TABLE cp_billing_profiles DROP CONSTRAINT cp_billing_profiles_plan_check;
ALTER TABLE cp_billing_profiles ADD CONSTRAINT cp_billing_profiles_plan_check
    CHECK (plan IN ('solo', 'go', 'pro'));

ALTER TABLE cp_billing_profiles DROP CONSTRAINT cp_billing_profiles_grant_plan_check;
ALTER TABLE cp_billing_profiles ADD CONSTRAINT cp_billing_profiles_grant_plan_check
    CHECK (grant_plan IN ('free', 'solo', 'go', 'pro', 'enterprise'));

ALTER TABLE cp_checkout_attempts DROP CONSTRAINT cp_checkout_attempts_plan_check;
ALTER TABLE cp_checkout_attempts ADD CONSTRAINT cp_checkout_attempts_plan_check
    CHECK (plan IN ('solo', 'go', 'pro'));

ALTER TABLE cp_plan_limits DROP CONSTRAINT cp_plan_limits_plan_check;
ALTER TABLE cp_plan_limits ADD CONSTRAINT cp_plan_limits_plan_check
    CHECK (plan IN ('free', 'solo', 'go', 'pro', 'enterprise', 'selfHosted'));

INSERT INTO cp_plan_limits
    (plan, max_active_sessions, max_turns_per_session, max_members, turn_bytes, super_agent_tokens, team_turn_servers)
VALUES
    ('solo', NULL, NULL, 1, 1073741824, 0, FALSE)
ON CONFLICT (plan) DO NOTHING;
