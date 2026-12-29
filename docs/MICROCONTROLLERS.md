# Connecting microcontrollers to Aeolus

Microcontrollers connect to the local Mosquitto broker, publish telemetry and optionally subscribe to command topics.

Aeolus discovers devices from incoming MQTT state topics. Firmware flashing and OTA updates remain outside the platform.

Complete [first-run setup](how-to/first-run-setup.md) and check **Security → MQTT** first.
The first sketch assumes an Open broker on an isolated test network. If your broker
requires credentials, use [the configured account](how-to/add-mqtt-device.md) in
`mqtt.connect(clientId, username, password)`. Keep credentials out of source control.

## 1. Publish telemetry

A simple ESP32 publisher:

```cpp
#include <WiFi.h>
#include <PubSubClient.h>

WiFiClient wifi;
PubSubClient mqtt(wifi);

void setup() {
  WiFi.begin("your-ssid", "your-password");
  while (WiFi.status() != WL_CONNECTED) delay(500);

  mqtt.setServer("aeolus.local", 1883);
}

void loop() {
  if (!mqtt.connected()) {
    mqtt.connect("workshop-temperature");
  }

  mqtt.loop();
  mqtt.publish(
    "sensor/workshop/temperature",
    "{\"value\":23.5,\"unit\":\"°C\"}"
  );
  delay(5000);
}
```

After the message arrives, Aeolus creates or updates a device for that topic.

## Topic conventions

Aeolus accepts arbitrary valid topics. A useful convention is:

```text
{type}/{location}/{metric}
```

Examples:

| Topic | Meaning |
|---|---|
| `sensor/workshop/temperature` | Workshop temperature |
| `sensor/tank/level` | Tank level |
| `switch/escape-room/door` | Escape-room door state |
| `sensor/farm/header-tank` | Farm header tank level |
| `light/stage/front-wash` | Stage fixture state |

Recognised first segments help Aeolus choose a device type and display name, but unfamiliar topic shapes are still accepted.

By default, topics ending in `set`, `command`, `cmd`, `heartbeat` or `availability`
do not create devices. You can still see these messages in the MQTT inspector
if your account can view the topic.

If your sensor publishes readings to a topic ending in `availability`, for example,
set `MQTT_DISCOVERY_IGNORED_TOPIC_SUFFIXES=set,command,cmd,heartbeat` and recreate
the backend. Compose restores the default list when the variable is empty or unset.
To disable this filter, use a Compose override with an explicit empty string
under `services.backend.environment`. A backend started directly accepts an empty
environment variable. Check that the next reading appears as a device.

## Payloads

Recommended:

```json
{
  "value": 23.5,
  "unit": "°C",
  "battery": 82
}
```

Aeolus also accepts numbers, strings, booleans and JSON objects with several fields.

## MQTT credentials

Broker authentication depends on the configured security mode:

- Open: no username or password;
- Shared: one shared credential;
- Per-Device: a unique credential for each client.

See [Add an MQTT device](how-to/add-mqtt-device.md).

## 2. Receive commands

Give each actuator its own topic pair. The extractor publishes to `switch/workshop/extractor/state`
and listens on `switch/workshop/extractor/set`. A second switch can use `switch/workshop/fan/state`
and `switch/workshop/fan/set`.

```cpp
#include <WiFi.h>
#include <PubSubClient.h>

#define RELAY_PIN 5

WiFiClient wifi;
PubSubClient mqtt(wifi);

const char* COMMAND_TOPIC = "switch/workshop/extractor/set";
const char* STATE_TOPIC = "switch/workshop/extractor/state";

void publishState() {
  const bool on = digitalRead(RELAY_PIN) == HIGH;
  mqtt.publish(STATE_TOPIC, on
    ? "{\"on\":true}"
    : "{\"on\":false}");
}

void onMessage(char* topic, byte* payload, unsigned int length) {
  String message;
  for (unsigned int i = 0; i < length; i++) {
    message += static_cast<char>(payload[i]);
  }

  if (message.indexOf("\"on\":true") >= 0) {
    digitalWrite(RELAY_PIN, HIGH);
  } else if (message.indexOf("\"on\":false") >= 0) {
    digitalWrite(RELAY_PIN, LOW);
  }

  publishState();
}

void connectMqtt() {
  while (!mqtt.connected()) {
    if (mqtt.connect("workshop-extractor")) {
      mqtt.subscribe(COMMAND_TOPIC);
      publishState();
    } else {
      delay(5000);
    }
  }
}

void setup() {
  pinMode(RELAY_PIN, OUTPUT);
  WiFi.begin("your-ssid", "your-password");
  while (WiFi.status() != WL_CONNECTED) delay(500);

  mqtt.setServer("aeolus.local", 1883);
  mqtt.setCallback(onMessage);
  connectMqtt();
}

void loop() {
  if (!mqtt.connected()) connectMqtt();
  mqtt.loop();
}
```

This sketch accepts the compact JSON commands `{"on":true}` and `{"on":false}`. The dashboard toggle
sends `{"actionType":"toggle"}`, which leaves this relay unchanged. The sketch publishes its current
state even when it ignores a command. Use the Logic example below to set an explicit value.

## Command topic selection

Aeolus resolves the first available command destination in this order.

1. An explicit `commandTopic` on the device.
2. A string `commandTopic` in the device's reported state.
3. The stored state topic (or a string `state.topic`) with its final segment replaced by `set`.
4. `{deviceId}/set` when there is no state topic.

| State topic | Derived command destination |
|---|---|
| `pump` | `set` |
| `switch/workshop/extractor/state` | `switch/workshop/extractor/set` |
| `switch/workshop/fan/state` | `switch/workshop/fan/set` |
| `switch/workshop/extractor` | `switch/workshop/set` |
| `switch/workshop/fan` | `switch/workshop/set` |

A single-level topic such as `pump` resolves to the bare topic `set`. The last two
devices have different IDs and share a destination. Open the MQTT device details
and expand **Routing and example payloads**. Check the destination and payload against the firmware
before sending a command. The shared destination warning covers only devices you can see.

Changing a state topic can create a new device. Review saved bindings before changing existing firmware.

Aeolus stores the original state topic across restarts. If two topics produce the same readable ID,
the second device receives a deterministic hash suffix. Use the ID displayed in Aeolus.

## Sending commands

### Preferred: device action

Use this example in `logic/index.ts`, targeting the registered device by ID. With the example
firmware and no acknowledgement profile, success means that Aeolus handed the message to
its MQTT client.

<!-- example: extractor logic/index.ts -->
```ts
export default async function run() {
  const result = await devices.action(
    "switch-workshop-extractor-state",
    "command",
    { payload: { on: true } }
  );
  if (!result.success) throw new Error(result.error ?? "Extractor command failed");
}
```

To wait for a matching state report, use this alternative. The condition crosses the Logic sandbox
as plain data. A JavaScript predicate function cannot be transferred.

```ts
export default async function run() {
  const result = await devices.action(
    "switch-workshop-extractor-state",
    "command",
    { payload: { on: true } },
    {
      tier: "observed",
      condition: { field: "on", op: "eq", value: true },
      timeoutMs: 5000
    }
  );
  if (result.lifecycleState !== "OBSERVED") {
    throw new Error(result.error ?? "No matching relay state");
  }
}
```

A matching relay report only establishes what the device reported. To check the physical effect,
set `deviceId` in the options to an independent sensor and use a condition on its measurement,
such as airflow.

### Raw MQTT publish

For transport-level testing or protocols that are not modelled as a device action:

```javascript
mqtt.publish(
  "switch/workshop/extractor/set",
  JSON.stringify({ on: true })
);
```

Raw publish means that Aeolus handed a message to the MQTT client. It does not by itself verify the physical result.

### MQTT inspector

The dashboard MQTT inspector is useful for testing telemetry and command topics manually.

### HTTP API

```bash
curl -X POST http://aeolus.local:3001/api/mqtt/publish \
  -H "Authorization: Bearer $AEOLUS_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "topic": "switch/workshop/extractor/set",
    "payload": { "on": true }
  }'
```

This raw publish example requires an account allowed to publish outside the user namespace.
It bypasses device action tracking.

## Testing without hardware

```bash
mosquitto_pub \
  -h aeolus.local \
  -t "sensor/workshop/temperature" \
  -m '{"value":23.5,"unit":"°C"}'

mosquitto_pub \
  -h aeolus.local \
  -t "switch/escape-room/door" \
  -m '{"locked":true}'
```

Add `-u` and `-P` when broker authentication is enabled.

## Firmware practices

- Use a unique MQTT client ID.
- Reconnect Wi-Fi and MQTT without blocking forever.
- Re-subscribe after every reconnect.
- Publish current state after connecting.
- Use retained state only when a new subscriber should receive the last value.
- Use QoS 0 for frequent disposable telemetry and QoS 1 where delivery matters.
- Make command handling idempotent because QoS 1 can deliver duplicates.
- Use independent electrical and mechanical protection for physical equipment.
- Keep credentials out of public repositories.

## Command acknowledgement (optional)

The extractor sketch above publishes state only. Firmware that can reply to a specific request can
also report success or failure using a correlation ID. An acknowledgement alone cannot establish
that a fan moved air or a pump moved water.

### How it works

For example, a pump might accept `{ payload: { action: "on", params: { speed: 100 } } }`.
When its profile supports acknowledgements and the command requests a tracked tier, Aeolus adds
the correlation ID and response topic to the JSON object and MQTT 5 properties.

```json
{
  "action": "on",
  "params": { "speed": 100 },
  "correlationId": "abc-123-def",
  "responseTopic": "aeolus/acks/pump-01"
}
```

Your firmware reads `correlationId` and `responseTopic`, does its work, then publishes the result:

```json
{
  "correlationId": "abc-123-def",
  "success": true
}
```

Or on failure:

```json
{
  "correlationId": "abc-123-def",
  "success": false,
  "error": "relay stuck"
}
```

Aeolus matches a timely reply to a pending command by correlation ID. A successful acknowledgement
completes an `acknowledged` wait. A reported failure fails the command. An `observed` wait for
another device still needs a matching reading from that device.

### Enable acknowledgement on the device

A generic MQTT device can use state observation without an acknowledgement profile. Enable
acknowledgements only when the firmware implements replies. The following example configures
the command profile for a device with the ID `pump-01`.

```bash
curl -X PUT http://aeolus.local:3001/api/devices/pump-01/mqtt-command-profile \
  -H "Authorization: Bearer $AEOLUS_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "acknowledgement": {
      "supported": true,
      "responseTopic": "aeolus/acks/pump-01"
    },
    "qos": 1
  }'
```

- `acknowledgement.supported` — `true` enables the `acknowledged` tier. An explicit
  `dispatch` request still sends the original payload without correlation fields.
- `acknowledgement.responseTopic` — the topic the device publishes its ack on.
  The default is `aeolus/acks/<deviceId>`. Use a concrete topic under `aeolus/acks/` without
  wildcards. Aeolus listens on `aeolus/acks/#` and routes replies by that prefix. A topic such
  as `switch/workshop/extractor/ack` can be saved but will not reach the acknowledgement tracker.
- `acknowledgement.ackIndicatorField` — the reply field to check, defaulting to `status`.
- `acknowledgement.ackIndicatorValues` — accepted string values for that field. Without a list,
  any nonempty string counts. A boolean `success: false` takes precedence and fails the command.
- `qos` — optional MQTT QoS (`0`, `1`, or `2`) for the device-command publish.

The profile survives restart. `GET` the same path to read it back; send an empty
body (`{}`) to clear it. Only MQTT devices accept a profile. Editing it requires
`write` permission on the device.

### ESP32 example

```cpp
#include <ArduinoJson.h>

void onCommand(char* topic, byte* payload, unsigned int length) {
  JsonDocument doc;
  deserializeJson(doc, payload, length);

  const char* action = doc["action"];
  const char* correlationId = doc["correlationId"];
  const char* responseTopic = doc["responseTopic"];

  // Do the work
  bool ok = executeAction(action, doc["params"]);

  // Ack back (only if correlation was requested)
  if (correlationId && responseTopic) {
    JsonDocument ack;
    ack["correlationId"] = correlationId;
    ack["success"] = ok;
    if (!ok) ack["error"] = "action failed";

    char buffer[256];
    serializeJson(ack, buffer);
    mqtt.publish(responseTopic, buffer);
  }

  // Still publish state normally
  publishState();
}
```

If `correlationId` is absent, the command came without requesting an ack — just handle it normally.

### Choose the evidence you need

- `dispatch` records the handoff to the MQTT client.
- `acknowledged` waits for a correlated reply from the device.
- `observed` waits for a report that satisfies the requested condition. Choose an independent
  measurement when the relay output alone cannot establish the effect.

## Further reading

- [Automation runtime](reference/automations.md)
- [MQTT security](security/mqtt.md)
- [Testing](TESTING.md)
- [Roadmap](ROADMAP.md)
