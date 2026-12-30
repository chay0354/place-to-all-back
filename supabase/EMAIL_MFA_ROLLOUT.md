# Email verification (staged rollout)
Supabase Auth sends and verifies the email OTP; an isolated Auth client handles the
OTP-only session and never gives that session to the application. Application access
requires verification of the original password-authenticated session. This is an
application-level second-factor gate (not Supabase's native AAL2 MFA).
 
## Before enabling
1. In the project's Auth dashboard, configure a production custom SMTP sender capable
   of delivering to external account emails. Supabase's default mail service is for
   testing and may restrict recipients and throughput.
2. In Auth → Email Templates → Magic Link, include the six-digit `{{ .Token }}` code
   and clear instructions that it is the Place to All verification code. Do not
   modify the password recovery template. Ensure the email OTP expiry is at most
   10 minutes and token length is 6 digits. Confirm secure email change is enabled.
3. Ensure every interactive account, especially the operator and agent accounts,
   has a real, controlled email address. Replace placeholder addresses before
   requiring verification. Do not globally enable without confirming delivery.
4. Configure the backend's SUPABASE_ANON_KEY (public anon key, not the service
   key) alongside its existing SUPABASE_URL and service-role key.
5. Apply migration 030 once (stages with required=false). Deploy the matching
   frontend and backend; test against the actual SMTP sender on one dedicated
   real-email pilot account. Do not activate a pilot while an old frontend or
   backend is deployed to users.

## Controlled pilot / activation
Use the Supabase SQL editor as a database owner. Add only an explicitly authorized
test account to `pta_email_mfa.email_mfa_pilots` by its auth.users UUID, never a
user-supplied identifier. Confirm login requires password + code; invalid and
expired codes fail; RLS, backend APIs and admin endpoints deny password-only
and OTP-only sessions; sign-out + password login skips OTP only on the same
remembered browser; new browser requires OTP; password/email change invalidates
trust. Test wallet, agent and admin destinations, registration, password recovery,
payment links. The pilot affects the project, not just a preview deployment.

Only after end-to-end email delivery and the pilot succeed:
```sql
update pta_email_mfa.email_mfa_config set required=true where singleton;
```
Emergency rollback (removes this extra gate; restore only after diagnosing):
```sql
update pta_email_mfa.email_mfa_config set required=false where singleton;
delete from pta_email_mfa.email_mfa_pilots;
```
This does not remove existing authentication or authorization rules.

## Security behavior
- Each challenge is limited to five guesses and ten minutes; sends have a
  sixty-second cooldown and five per hour per user. SMTP/Supabase limits also apply.
- Trusted browsers require opt-in, expire in 30 days, and use a Secure,
  HttpOnly, SameSite=Lax host-only cookie; database stores only its SHA-256 hash.
- Auth user changes to password or email revoke remembered browsers and verified
  sessions. Every newly created password session needs its own verification.
- Direct authenticated table/storage access is protected by restrictive policies;
  service-role settlement and existing public provider callbacks are unchanged.
- The code intentionally starts disabled until actual delivery is verified.
