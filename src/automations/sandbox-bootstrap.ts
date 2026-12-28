/**
 * Bootstrap script that runs inside the isolate to wire up the sandbox API
 * from the raw references and data injected on the global scope.
 *
 * After execution, all `__` prefixed temporaries are deleted — the user
 * script sees the documented `devices`, `mqtt`, `log`, `context`, `http`, `state` and optional capability globals.
 */
export const BOOTSTRAP_SCRIPT = `
(function() {
  var data = __devicesData;
  var map = __devicesMap;
  var actionRef = __actionRef;
  var actionAllRef = __actionAllRef;
  var mqttRef = __mqttPublishRef;
  var logInfoRef = __logInfoRef;
  var logWarnRef = __logWarnRef;
  var logErrorRef = __logErrorRef;
  var ctx = __contextData;
  var httpGetRef = __httpGetRef;
  var httpPostRef = __httpPostRef;
  var stateGetRef = __stateGetRef;
  var stateSetRef = __stateSetRef;
  var stateGetAllRef = __stateGetAllRef;
  var stateDeleteRef = __stateDeleteRef;
  var dbWriteRef = typeof __dbWriteRef !== "undefined" ? __dbWriteRef : undefined;
  var dbQueryRef = typeof __dbQueryRef !== "undefined" ? __dbQueryRef : undefined;
  var dbGetRef = typeof __dbGetRef !== "undefined" ? __dbGetRef : undefined;
  var dbSetRef = typeof __dbSetRef !== "undefined" ? __dbSetRef : undefined;
  var dbDeleteRef = typeof __dbDeleteRef !== "undefined" ? __dbDeleteRef : undefined;
  var dbCollectionsRef = typeof __dbCollectionsRef !== "undefined" ? __dbCollectionsRef : undefined;
  var sharedGetRef = typeof __sharedGetRef !== "undefined" ? __sharedGetRef : undefined;
  var sharedSetRef = typeof __sharedSetRef !== "undefined" ? __sharedSetRef : undefined;
  var sharedDeleteRef = typeof __sharedDeleteRef !== "undefined" ? __sharedDeleteRef : undefined;
  var eventsEmitRef = typeof __eventsEmitRef !== "undefined" ? __eventsEmitRef : undefined;
  var commandEvidenceRef = typeof __commandEvidenceRef !== "undefined" ? __commandEvidenceRef : undefined;
  var executionEvidenceRef = typeof __executionEvidenceRef !== "undefined" ? __executionEvidenceRef : undefined;
  var rolesDeviceRef = typeof __rolesDeviceRef !== "undefined" ? __rolesDeviceRef : undefined;
  // Closure-local logical command failure state. User-authored code must not be
  // able to clear it between actions and bypass the automation fail-fast rule.
  var commandFailed = false;

  // Record the failure before returning to Logic, including when reading the
  // diagnostic itself throws. Only the diagnostic crosses this boundary. Do
  // not evaluate the failed call's arguments or options a second time.
  function reportBulkFailure(message) {
    return actionAllRef.applySync(undefined,
      ["[]", "", undefined, undefined, undefined, undefined, undefined, message],
      { result: { promise: true } });
  }

  // Preserve the distinction between omission and malformed values. JSON
  // drops a top-level function or symbol, so send a rejected sentinel instead.
  function serialiseCondition(opts) {
    var condition = opts ? opts.condition : undefined;
    return condition === undefined ? undefined : (JSON.stringify(condition) || "null");
  }

  globalThis.devices = {
    list: function() { return data; },
    get: function(id) { return map[id]; },
    filter: function(predicate) { return data.filter(predicate); },
    action: function(deviceId, actionType, params, opts) {
      // isolated-vm only transfers PRIMITIVES as call arguments — a plain object
      // (or a function) throws "A non-transferable value was passed". So, exactly
      // like state.set/db.*, object-shaped arguments are JSON-serialised here and
      // parsed back host-side. The 4th options bag may carry a DECLARATIVE confirm
      // condition (plain-data spec, never a function), the observed
      // deviceId/timeoutMs, and an optional per-call completion tier.
      var tier = opts ? opts.tier : undefined;
      var confirmDeviceId = opts ? opts.deviceId : undefined;
      var confirmTimeoutMs = opts ? opts.timeoutMs : undefined;
      // Semantic evidence labels travel as two plain strings rather than inside the
      // JSON blob: they are primitives already, and keeping them out of the params
      // payload stops author caption text from ever reaching the device handler.
      var evidence = opts ? opts.evidence : undefined;
      var intentLabel = evidence ? evidence.intent : undefined;
      var observedLabel = evidence ? evidence.observedLabel : undefined;
      var paramsJson = params === undefined ? undefined : JSON.stringify(params);
      var conditionJson = serialiseCondition(opts);
      var p = actionRef.apply(undefined,
        [deviceId, actionType, paramsJson, conditionJson, confirmDeviceId, confirmTimeoutMs, tier,
         intentLabel, observedLabel],
        { result: { promise: true } });
      // Record a logical (non-throwing) command failure on an isolate-global flag
      // so automation() can fail-fast without depending on the user action
      // callback returning the ActionResult (Req 11.3, 11.4).
      return p.then(function(result) {
        if (result && result.success === false) { commandFailed = true; }
        return result;
      });
    },
    actionAll: function(filter, actionType, params, opts) {
      // The predicate is deliberately evaluated INSIDE the isolate against the
      // already-scoped device snapshot. isolated-vm cannot transfer live
      // functions or object graphs to the host, and the host must not re-read a
      // broader registry. Only primitive/JSON data crosses this boundary.
      var matchedIds;
      var paramsJson;
      var conditionJson;
      try {
        matchedIds = data.filter(filter).map(function(device) { return device.id; });
        paramsJson = params === undefined ? undefined : JSON.stringify(params);
        conditionJson = serialiseCondition(opts);
      } catch (err) {
        var preflightError;
        try {
          // Preserve the original conversion, even for an empty message.
          // A custom conversion can throw and stop the caller's next statement.
          var message = err && err.message;
          preflightError = String(message ? err.message : err);
          if (message === "" || err == null) preflightError = "";
        } catch (diagnosticError) {
          // Keep the synchronous throw. If Logic catches it, the failure still
          // counts in history without changing which subsequent actions run.
          reportBulkFailure("");
          throw diagnosticError;
        }
        commandFailed = true;
        return reportBulkFailure(preflightError);
      }
      var tier = opts ? opts.tier : undefined;
      var p = actionAllRef.apply(undefined,
        [JSON.stringify(matchedIds), actionType, paramsJson, conditionJson,
         opts ? opts.deviceId : undefined, opts ? opts.timeoutMs : undefined, tier, undefined],
        { result: { promise: true } });
      // A bulk action is a logical failure when any per-device command failed or
      // when the whole call failed validation before dispatch.
      return p.then(function(result) {
        if (result && (result.failed > 0 || result.error)) { commandFailed = true; }
        return result;
      });
    },
    commandEvidence: function(commandId) {
      // Read back what physically happened to a command THIS automation issued.
      // Synchronous: the transition rows are already durable by the time
      // devices.action() resolves, so there is nothing to wait for.
      if (!commandEvidenceRef || !commandId) return undefined;
      return commandEvidenceRef.applySync(undefined, [String(commandId)], { result: { copy: true } });
    },
    executionEvidence: function(executionId) {
      // Every command THIS execution issued, in order, with what triggered it.
      // Defaults to the running execution, so the usual call takes no arguments.
      if (!executionEvidenceRef) return undefined;
      return executionEvidenceRef.applySync(undefined,
        [executionId === undefined ? undefined : String(executionId)],
        { result: { copy: true } });
    }
  };

  // Package device roles (F1): the local device id bound to a declared role, or
  // undefined. Read-only; resolved on the host for this rule on every call.
  if (rolesDeviceRef) {
    globalThis.roles = Object.freeze({
      device: function(name) {
        if (typeof name !== "string") return undefined;
        return rolesDeviceRef.applySync(undefined, [name]);
      }
    });
  }

  globalThis.mqtt = {
    publish: function(topic, payload) {
      mqttRef.applySync(undefined, [topic, payload]);
    }
  };

  if (eventsEmitRef) {
    globalThis.events = {
      emit: function(name, payload) {
        // Returns { published, eventId?, topic?, error? }. Never throws into the
        // script; the source rule and causal metadata are host-derived. The
        // payload is JSON-serialised because isolated-vm cannot transfer a plain
        // object as a call argument (only primitives cross); the host parses it.
        var payloadJson = payload === undefined ? undefined : JSON.stringify(payload);
        return eventsEmitRef.applySync(undefined, [name, payloadJson], { result: { copy: true } });
      }
    };
  }

  globalThis.log = {
    info: function(message) { logInfoRef.applySync(undefined, [message]); },
    warn: function(message) { logWarnRef.applySync(undefined, [message]); },
    error: function(message) { logErrorRef.applySync(undefined, [message]); }
  };

  globalThis.context = Object.freeze(ctx);

  // timeoutMs crosses as a primitive; 0 means "not given" and the host applies the
  // default. The host validates and clamps it, so nothing here is trusted.
  globalThis.http = {
    get: function(url, options) {
      var headers = (options && options.headers) ? JSON.stringify(options.headers) : '{}';
      var timeout = (options && typeof options.timeoutMs === 'number') ? options.timeoutMs : 0;
      return httpGetRef.apply(undefined, [url, headers, timeout], { result: { promise: true } });
    },
    post: function(url, options) {
      var headers = (options && options.headers) ? JSON.stringify(options.headers) : '{}';
      var body = (options && options.body) ? options.body : '';
      var timeout = (options && typeof options.timeoutMs === 'number') ? options.timeoutMs : 0;
      return httpPostRef.apply(undefined, [url, headers, body, timeout], { result: { promise: true } });
    }
  };

  globalThis.state = {
    get: function(key) { return stateGetRef.applySync(undefined, [key]); },
    set: function(key, value) { stateSetRef.applySync(undefined, [key, JSON.stringify(value)]); },
    getAll: function() { return stateGetAllRef.applySync(undefined, []); },
    delete: function(key) { stateDeleteRef.applySync(undefined, [key]); }
  };

  // Shared State — durable current values shared between automations. Wired
  // independently of \`db\`, because Shared State does not depend on the historical
  // Data Store being enabled.
  if (sharedGetRef) {
    globalThis.shared = {
      get: function(bucket, key) {
        var result = sharedGetRef.applySync(undefined, [bucket, key]);
        return result === undefined ? undefined : JSON.parse(result);
      },
      set: function(bucket, key, value) {
        return sharedSetRef.applySync(undefined, [bucket, key, JSON.stringify(value)]);
      },
      delete: function(bucket, key) {
        return sharedDeleteRef.applySync(undefined, [bucket, key]);
      }
    };
  }

  if (dbWriteRef) {
    globalThis.db = {
      write: function(collection, payload, options) {
        var required = options && options.required === true;
        var payloadJson, optionsJson;
        try {
          payloadJson = JSON.stringify(payload);
          optionsJson = JSON.stringify(options || {});
        } catch {
          // The host counts a serialization refusal without receiving the error or payload.
          payloadJson = undefined;
          optionsJson = undefined;
        }
        var written = dbWriteRef.applySync(undefined, [
          typeof collection === "string" ? collection : undefined, payloadJson, optionsJson
        ]);
        if (!written && required) throw new Error("Required Data Store write failed");
        return written;
      },
      query: function(collection, options) {
        var result = dbQueryRef.applySync(undefined, [collection, JSON.stringify(options || {})]);
        return JSON.parse(result);
      },
      get: function(bucket, key) {
        var result = dbGetRef.applySync(undefined, [bucket, key]);
        return result === undefined ? undefined : JSON.parse(result);
      },
      set: function(bucket, key, value) {
        return dbSetRef.applySync(undefined, [bucket, key, JSON.stringify(value)]);
      },
      delete: function(bucket, key) {
        return dbDeleteRef.applySync(undefined, [bucket, key]);
      },
      collections: function() {
        var result = dbCollectionsRef.applySync(undefined, []);
        return JSON.parse(result);
      }
    };
  }

  // Collector for every automation() invocation's completion promise. Kept in the
  // bootstrap closure (NOT a user-visible global) so user code cannot tamper with
  // it. Sandbox.execute() awaits these deterministically via __awaitAutomations
  // once the synchronous script body has returned (see the two-stage completion
  // wait in Sandbox.execute()). This closes a scheduling race that the size-based
  // in-flight drain cannot: between two SEQUENTIAL actions the in-flight set is
  // momentarily empty (action N settles and leaves the set before the awaited
  // continuation resumes the loop and registers action N+1), so a size-based loop
  // can exit early. Awaiting the body promise itself is race-free.
  var __automationRuns = [];

  // The real async automation body — unchanged fail-fast semantics (Req 11.3–11.5).
  var __runAutomation = async function(config) {
    // Reset the per-invocation logical-failure flag (Req 11.3).
    commandFailed = false;
    // Normalize conditions: accept single function, array, or undefined
    var conditions = config.conditions || config.condition;
    if (conditions) {
      var condArr = Array.isArray(conditions) ? conditions : [conditions];
      for (var i = 0; i < condArr.length; i++) {
        if (!condArr[i](globalThis.context)) {
          return;
        }
      }
    }
    // Normalize actions: accept single function or array
    var actions = Array.isArray(config.actions) ? config.actions : [config.actions];
    // continueOnFailure opts every action in regardless of failures (Req 11.5).
    var continueOnFailure = config.continueOnFailure === true;
    // Await each action in order so a dispatched command settles before the next
    // action runs, then fail-fast unless continue-on-failure is set (Req 11.3–11.5).
    // This mirrors the host-side pure helper planAutomationBody/shouldStopAfter.
    for (var j = 0; j < actions.length; j++) {
      await actions[j](globalThis.context);
      if (!continueOnFailure && commandFailed) {
        break;
      }
    }
  };

  // User-visible entry point. Invokes the async body, records its completion
  // promise so the host can await the WHOLE body (all sequential actions), and
  // returns that promise so user code that does \`await automation(...)\` still works.
  globalThis.automation = function(config) {
    var run = __runAutomation(config);
    __automationRuns.push(run);
    return run;
  };

  // Host-callable entry that resolves once every automation() body has fully
  // completed (all sequential actions awaited, receipts recorded on the host).
  // Resolves immediately when no automation() call was made. This global is
  // intentionally NOT deleted in the cleanup block below — Sandbox.execute() reads
  // it AFTER the user script has run. It only awaits the user's own automation
  // promises and exposes no host references or security-sensitive surface.
  globalThis.__awaitAutomations = function() {
    return Promise.all(__automationRuns);
  };

  // Clean up temporary globals
  delete globalThis.__devicesData;
  delete globalThis.__devicesMap;
  delete globalThis.__actionRef;
  delete globalThis.__actionAllRef;
  delete globalThis.__mqttPublishRef;
  delete globalThis.__logInfoRef;
  delete globalThis.__logWarnRef;
  delete globalThis.__logErrorRef;
  delete globalThis.__contextData;
  delete globalThis.__httpGetRef;
  delete globalThis.__httpPostRef;
  delete globalThis.__stateGetRef;
  delete globalThis.__stateSetRef;
  delete globalThis.__stateGetAllRef;
  delete globalThis.__stateDeleteRef;
  delete globalThis.__dbWriteRef;
  delete globalThis.__dbQueryRef;
  delete globalThis.__dbGetRef;
  delete globalThis.__dbSetRef;
  delete globalThis.__dbDeleteRef;
  delete globalThis.__dbCollectionsRef;
  delete globalThis.__sharedGetRef;
  delete globalThis.__sharedSetRef;
  delete globalThis.__sharedDeleteRef;
  delete globalThis.__eventsEmitRef;
  delete globalThis.__commandEvidenceRef;
  delete globalThis.__executionEvidenceRef;
  delete globalThis.__rolesDeviceRef;
})();
`;
