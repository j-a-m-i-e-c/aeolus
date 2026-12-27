# Set up groups and permissions

Groups decide which dashboard tabs a normal user can see and what they can do there.

## Permission levels

| Level | Allows |
|---|---|
| `read` | View the tab |
| `interact` | Use normal controls and fire actions |
| `write` | Create and edit scoped automations on the assigned tab |

The `interact` level includes `read`. The `write` level includes both. Only an admin can create tabs or add, remove, move or resize panes.

## Create a group

1. Log in as the administrator.
2. Open **Security**.
3. Select **Users & Groups**.
4. In the Groups section, choose **Add Group**.
5. Enter a name.
6. Select the tabs the group should see.
7. Set a permission for each selected tab.
8. Choose **Create**. [Assign a user to the group](add-a-user.md) and check the result with that account.

**Before sharing a Sensor Panel**, check who should see every local and remote sensor, including sites connected later. Even `read` access to a tab containing the panel lets group members retrieve full sensor state through the API. Putting panels on separate tabs does not separate sites. See [Sensor Panel access](../security/permissions.md#sensor-panel-access).

## Example

| Group | Workshop | House | System |
|---|---|---|---|
| Operators | write | interact | read |
| Guests | read | interact | none |

## Edit or delete a group

Choose **Edit group** to update the settings and **Save Changes** to apply them. To remove the group, choose **Delete group** and confirm.

Deleting a group removes its assignments. Users who belonged to it can still sign in, but they will not receive normal tab access until they are assigned to another group.

## Check access across tabs

If multiple tabs expose the same resource, the most permissive assignment applies to it. Check every tab the group can see. [Permissions](../security/permissions.md) explains resource access and the separate rules for the raw MQTT feed.
