# Reset the admin password

Check whether an administrator can still open **Security → Users & Groups**. A working admin session can reset an individual password. Keep it open until you have confirmed the new login.

## An admin still has access

1. Sign in as another administrator or use an existing admin session.
2. Open **Security → Users & Groups**. In **Users**, choose **Edit user** (the pencil) beside the affected username.
3. Enter a new, unique password of at least eight characters in **Reset Password**. Leave the role, group and session settings unchanged.
4. Choose **Save Changes**. In a separate browser profile, check that the affected user can sign in with the new password.

The reset revokes that account’s refresh tokens. An access token already issued can remain valid until it expires. Other accounts and group assignments are unaffected.

To reduce the risk of being locked out, keep the password in a password manager or [create another administrator](add-a-user.md) for a trusted operator.

## No admin can sign in

Check the [sign-in error](../security/troubleshooting.md) first. A rate limit, expired session or unrecognised dashboard address can look like a password problem.

If every administrator has lost their password and no admin session remains, **stop here**. Aeolus has no email reset or supported offline password reset for an otherwise unlocked installation. Preserve the current data and secrets volumes and arrange a site-specific recovery plan with the system owner. Deleting user records to force first-run setup can remove everyone’s access. Do not edit the database or remove the keyring or journal.

## Aeolus explicitly reports that dashboard sign-in is locked

After a restore, Aeolus can return HTTP 503 with **Dashboard sign-in is locked** because it cannot verify the accounts. Follow [Machine access after a restore](../reference/operations.md#machine-access-after-a-restore) before taking action.

The offline `dashboard-recovery` command works only under that lock. It leaves one administrator, locks every other password, demotes other admins and ends all sessions. Recovering machine access is a separate decision and does not unlock dashboard sign-in.
