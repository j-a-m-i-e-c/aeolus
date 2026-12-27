# Add a user

Sign in as an administrator and open **Security → Users & Groups**.

## Choose access

- **User** is the default. [Set up a group](setup-groups-permissions.md) to grant access to the appropriate tabs. A user without a group can sign in but has no group-assigned tabs.
- **Admin** has full access across the installation and bypasses tab permissions. Choose this only for someone you trust to administer the site.

## Create the account

1. Under **Users**, choose **Add User**.
2. Enter a username and a unique password of at least eight characters.
3. Choose a **Role**. For a regular user, choose the **Group**.
4. Review **Session lifetime** and **Idle logout**. The defaults are seven days and no idle logout.
5. Choose **Create**. Have the user sign in and check that they can see the intended tabs.

## Change or delete an account

Choose **Edit user** beside the username to change the role, group or [session policy](../security/authentication.md#administrator-managed-session-policy). Leave **Reset Password** blank to keep the current password. To replace it, follow [Reset the admin password](reset-admin-password.md). Choose **Save Changes**.

Before demoting or deleting an administrator, check which [Project APIs](../reference/project-apis.md#what-changes-take-effect-and-when) they published. Those publications are withdrawn and their route grants revoked. Promoting the account again will not restore them.

To delete an account, choose **Delete user** and confirm. Aeolus refuses to demote or delete the last administrator.
