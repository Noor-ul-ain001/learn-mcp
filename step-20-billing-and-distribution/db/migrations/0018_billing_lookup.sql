-- 0018: webhook ka company lookup, SECURITY DEFINER ke baghair (book lesson 19.10: connector koi SECURITY DEFINER
-- function na chala sake, kyunke woh RLS ke bahar chalti hai). 0017 ke do functions hatao.
--
-- Naya tareeqa: ek aur RLS policy, sirf SELECT ke liye. Webhook (jis ke paas Stripe ka SIGNED event hai) transaction mein
-- app.stripe_ref = <session ya subscription id> set karta hai, aur sirf WOHI ek row dekh sakta hai jis ki id bilkul yahi
-- ho. Koi list nahi, koi doosri row nahi, aur likhna phir bhi sirf company ki apni policy (tenant_isolation) se.
-- Permissive policies OR se judti hain: SELECT ke liye "apni company" YA "yeh exact Stripe id".

DROP FUNCTION billing_org_for_session(text);
DROP FUNCTION billing_org_for_subscription(text);

CREATE POLICY stripe_ref_lookup ON checkout_sessions
  FOR SELECT TO stockroom_app
  USING (session_id = current_setting('app.stripe_ref', true));

CREATE POLICY stripe_ref_lookup ON company_billing
  FOR SELECT TO stockroom_app
  USING (stripe_subscription_id = current_setting('app.stripe_ref', true));
