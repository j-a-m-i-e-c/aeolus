# First-run setup

**Before starting Aeolus**, use a network you control. The first successful setup request creates the administrator, and the bundled MQTT broker starts in **Open** mode. Limit access to the dashboard, API and broker during setup (default ports 3000, 3001 and 1883).

## Create the first admin

1. Start Aeolus on your site. For the standard Linux installation, run `make up` from the repository root.
2. Open `http://localhost:3000` on the host or use the host’s address and configured dashboard port.
3. Enter an administrator username. Enter and confirm a unique password of at least eight characters.
4. Choose **Create Account**. Aeolus signs you in and opens the dashboard.

If you expected a new installation but see a sign-in form, [check setup status](../security/troubleshooting.md#first-run-page-does-not-appear) before proceeding.

## Before connecting other clients

Open **Security → MQTT** and [choose the broker mode](../security/mqtt.md#security-levels). In Open mode anyone who can reach the broker can connect anonymously. The dashboard password does not protect MQTT.

Keep the administrator login safe. An admin can manage all users, tabs, connectors and automations. Consider [adding a second trusted admin](add-a-user.md) so [password recovery](reset-admin-password.md) remains possible if one login is lost.

## Next steps

- [Set up groups and permissions](setup-groups-permissions.md)
- [Add a user](add-a-user.md)
- [Add an MQTT device](add-mqtt-device.md)
