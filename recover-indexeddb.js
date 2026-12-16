(function () {
  "use strict";

  var journal = window.rawRecovery;
  var { registries, stores: receiptStores } = journal;
  var dumpCache = null;
  var importPayload = null;
  var importing = false;
  var selection = 0;

  var originEl = document.getElementById("origin");
  var logEl = document.getElementById("log");
  var scanButton = document.getElementById("scan");
  var exportButton = document.getElementById("export");
  var importButton = document.getElementById("import");
  var importFile = document.getElementById("importFile");

  originEl.textContent = window.location.origin;

  function log(message) {
    var line = "[" + new Date().toISOString() + "] " + message;
    logEl.textContent += line + "\n";
    logEl.scrollTop = logEl.scrollHeight;
  }

  function request(req) {
    return new Promise(function (resolve, reject) {
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error || new Error("IndexedDB request failed")); };
    });
  }

  function existingDatabase(name) {
    var error = new Error(name + " already exists. Existing databases cannot be replaced. Restore into a new workspace on an empty origin.");
    error.name = "ExistingDatabase";
    return error;
  }

  function openDb(name, version, onUpgrade) {
    return new Promise(function (resolve, reject) {
      var absent = false;
      var created = false;
      var failure;
      var req = version ? indexedDB.open(name, version) : indexedDB.open(name);
      req.onupgradeneeded = function (event) {
        if (!onUpgrade) {
          absent = event.oldVersion === 0;
          req.transaction.abort(); // probing must never create an absent database
          return;
        }
        try {
          if (event.oldVersion !== 0) throw existingDatabase(name);
          created = true;
          onUpgrade(req.result);
        } catch (err) { failure = err; req.transaction.abort(); }
      };
      req.onsuccess = function () {
        if (onUpgrade && !created) {
          req.result.close();
          reject(existingDatabase(name));
        } else resolve(req.result);
      };
      req.onerror = function () {
        if (absent && req.error.name === "AbortError") resolve(null);
        else reject(failure || (req.error.name === "VersionError" ? existingDatabase(name) : req.error));
      };
      req.onblocked = function () {
        log("Open blocked. Close other tabs using " + name + " to continue.");
      };
    });
  }

  function deleteDb(name) {
    return new Promise(function (resolve, reject) {
      var req = indexedDB.deleteDatabase(name);
      req.onsuccess = function () { resolve(); };
      req.onerror = function () { reject(req.error || new Error("IndexedDB delete failed")); };
      req.onblocked = function () {
        log("Delete blocked. Close other tabs using " + name + " to continue.");
      };
    });
  }

  function txDone(tx) {
    return new Promise(function (resolve, reject) {
      tx.oncomplete = function () { resolve(); };
      tx.onerror = function () { reject(tx.error || new Error("IndexedDB transaction failed")); };
      tx.onabort = function () { reject(tx.error || new Error("IndexedDB transaction aborted")); };
    });
  }

  function arrayBufferToBase64(buffer) {
    var bytes = new Uint8Array(buffer);
    var chunk = 0x8000;
    var s = "";
    for (var i = 0; i < bytes.length; i += chunk) {
      s += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + chunk, bytes.length)));
    }
    return btoa(s);
  }

  function base64ToArrayBuffer(base64) {
    var bin = atob(base64);
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    return bytes.buffer;
  }

  function encodeValue(value) {
    if (value instanceof ArrayBuffer) {
      return { __sleepRecoveryType: "ArrayBuffer", base64: arrayBufferToBase64(value) };
    }
    if (ArrayBuffer.isView(value)) {
      return {
        __sleepRecoveryType: value.constructor.name,
        base64: arrayBufferToBase64(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength)),
      };
    }
    if (value instanceof Date) {
      return { __sleepRecoveryType: "Date", value: value.toISOString() };
    }
    if (Array.isArray(value)) return value.map(encodeValue);
    if (value && typeof value === "object") {
      var out = {};
      Object.keys(value).forEach(function (key) {
        out[key] = encodeValue(value[key]);
      });
      return out;
    }
    return value;
  }

  function decodeValue(value) {
    if (Array.isArray(value)) return value.map(decodeValue);
    if (value && typeof value === "object") {
      if (value.__sleepRecoveryType === "ArrayBuffer") return base64ToArrayBuffer(value.base64);
      if (value.__sleepRecoveryType === "Date") return new Date(value.value);
      if (value.__sleepRecoveryType && value.base64) {
        var buffer = base64ToArrayBuffer(value.base64);
        var ctor = window[value.__sleepRecoveryType];
        if (typeof ctor === "function") return new ctor(buffer);
        return buffer;
      }
      var out = {};
      Object.keys(value).forEach(function (key) {
        out[key] = decodeValue(value[key]);
      });
      return out;
    }
    return value;
  }

  async function dumpDatabase(name) {
    var db = await openDb(name);
    if (!db) return null;
    var keys = Object.create(null);
    try {
      var storeNames = Array.prototype.slice.call(db.objectStoreNames);
      var schema = [];
      var stores = Object.create(null);

      if (storeNames.length > 0) {
        var schemaTx = db.transaction(storeNames, "readonly");
        storeNames.forEach(function (storeName) {
          var store = schemaTx.objectStore(storeName);
          schema.push({
            name: store.name,
            keyPath: store.keyPath,
            autoIncrement: store.autoIncrement,
            indexes: Array.prototype.slice.call(store.indexNames).map(function (indexName) {
              var index = store.index(indexName);
              return {
                name: index.name,
                keyPath: index.keyPath,
                unique: index.unique,
                multiEntry: index.multiEntry,
              };
            }),
          });
        });
        await txDone(schemaTx);

        var dataTx = db.transaction(storeNames, "readonly");
        await Promise.all(storeNames.map(async function (storeName) {
          var store = dataTx.objectStore(storeName);
          var rows = request(store.getAll());
          if (store.keyPath === null) {
            var ids = await request(store.getAllKeys());
            keys[storeName] = ids.map(encodeValue);
          }
          stores[storeName] = (await rows).map(encodeValue);
        }));
        await txDone(dataTx);
      }

      return {
        name: db.name,
        version: db.version,
        schema: schema,
        stores: stores,
        keys: keys,
      };
    } finally {
      db.close();
    }
  }

  async function reconcile(attempt) {
    var names = new Set(attempt.damaged);
    if (attempt.unreadable !== undefined) for (var item of attempt.databases) names.add(item.name);
    for (var name of names) {
      if (!journal.database(name)) continue;
      var db = await openDb(name);
      if (!db) continue;
      try {
        await verifyReceipt(db, attempt);
      } finally { db.close(); }
    }
    if (!window.confirm("Unreadable recovery marker: " + journal.describe(attempt) + "\nClear the damaged records? All data will be kept.")) return false;
    journal.reconcile(attempt);
    log("Marker cleared. Scan again to inspect the databases.");
    return true;
  }

  function requireCompleteRecovery() {
    var attempt = journal.read();
    if (attempt) throw new Error("Recovery pending: " + journal.describe(attempt));
  }

  function validateInventory(dump, requireWorkspace) {
    if (!registries.includes(dump.name)) return;
    if (!dump.stores.workspaces) throw new Error("Missing workspace registry in " + dump.name);
    for (var workspace of dump.stores.workspaces) {
      if (typeof workspace.dbName !== "string" || !journal.workspace.test(workspace.dbName)) {
        throw new Error("Invalid workspace database name in " + dump.name + ": " + workspace.dbName);
      }
      requireWorkspace(workspace.dbName);
    }
  }

  async function scan(exclusive) {
    exportButton.disabled = true;
    dumpCache = null;
    log("Scanning " + window.location.origin);
    var marker = journal.read();
    if (exclusive && marker?.damaged) {
      await reconcile(marker);
      return;
    }
    requireCompleteRecovery();
    var candidates = new Set(registries.concat("SleepScoringDB"));
    var required = new Set();
    if (indexedDB.databases) {
      for (var info of await indexedDB.databases()) {
        if (info.name && journal.database(info.name)) required.add(info.name);
      }
    }
    for (var name of required) candidates.add(name);
    var databases = [];
    for (var candidate of candidates) {
      requireCompleteRecovery();
      var dump = await dumpDatabase(candidate);
      if (!dump && !required.has(candidate)) continue;
      if (!dump || !dump.schema.length) throw new Error("Incomplete inventory: " + candidate);
      validateInventory(dump, function (name) { required.add(name); candidates.add(name); });
      var counts = Object.keys(dump.stores).map(function (store) {
        return store + "=" + dump.stores[store].length;
      }).join(", ");
      log(dump.name + " v" + dump.version + ": " + counts);
      databases.push(dump);
    }

    requireCompleteRecovery();
    dumpCache = {
      kind: "sleep-scoring-indexeddb-recovery",
      formatVersion: 1,
      createdAt: new Date().toISOString(),
      origin: window.location.origin,
      databases: databases,
      storage: journal.dumpStorage(),
    };
    exportButton.disabled = databases.length === 0;
    log("Scan complete. Databases captured: " + databases.length);
  }

  // JSON text of `value` as Blob parts, split down to `depth` levels, so the
  // whole dump is never ONE string: V8 caps a string at ~512 Mi characters and
  // a large workspace's base64 activity days pass that. Depth 5 reaches one
  // part per row (dump > databases > database > stores > rows). Concatenated,
  // the parts equal JSON.stringify(value).
  function jsonParts(value, depth, parts) {
    if (depth === 0 || value === null || typeof value !== "object") {
      parts.push(JSON.stringify(value));
      return parts;
    }
    var isArray = Array.isArray(value);
    var first = true;
    parts.push(isArray ? "[" : "{");
    (isArray ? value : Object.keys(value)).forEach(function (item, i) {
      var key = isArray ? i : item;
      var child = value[key];
      if (isArray && (child === undefined || typeof child === "function")) child = null;
      if (child === undefined || typeof child === "function") return;
      if (!first) parts.push(",");
      first = false;
      if (!isArray) parts.push(JSON.stringify(key) + ":");
      jsonParts(child, depth - 1, parts);
    });
    parts.push(isArray ? "]" : "}");
    return parts;
  }

  function downloadDump(payload) {
    var data = payload && payload.kind ? payload : dumpCache;
    if (!data) return;
    var blob = new Blob(jsonParts(data, 5, []), { type: "application/json" });
    var a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "actoglance-idb-recovery-" + new Date().toISOString().replace(/[:.]/g, "-") + ".json";
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(a.href);
    log("Recovery JSON downloaded.");
  }

  function validateDatabaseDump(dbDump) {
    if (!dbDump || typeof dbDump.name !== "string" || !journal.database(dbDump.name)) {
      throw new Error("Recovery only accepts SleepScoring database names.");
    }
    if (!Array.isArray(dbDump.schema) || !dbDump.stores || !Number.isSafeInteger(dbDump.version) || dbDump.version < 1) {
      throw new Error("Invalid recovery database schema.");
    }
    var names = new Set();
    dbDump.schema.forEach(function (store) {
      if (!store || typeof store.name !== "string" || names.has(store.name) || !Array.isArray(store.indexes)) {
        throw new Error("Invalid recovery object store schema.");
      }
      names.add(store.name);
    });
    if (!names.size || Object.keys(dbDump.stores).length !== names.size) throw new Error("Incomplete recovery object store inventory.");
    var decoded = Object.create(null);
    Object.keys(dbDump.stores).forEach(function (name) {
      if (!names.has(name) || !Array.isArray(dbDump.stores[name])) throw new Error("Invalid recovery object store rows.");
      decoded[name] = dbDump.stores[name].map(decodeValue);
    });
    return decoded;
  }

  // Schema and rows commit together, exclusively on a 0 -> version upgrade.
  function createDatabase(name, plan) {
    return openDb(name, plan.version, function (db) {
      plan.schema.forEach(function (schema) {
        var store = db.createObjectStore(schema.name, { keyPath: schema.keyPath, autoIncrement: !!schema.autoIncrement });
        schema.indexes.forEach(function (index) {
          store.createIndex(index.name, index.keyPath, { unique: !!index.unique, multiEntry: !!index.multiEntry });
        });
        plan.stores[schema.name].forEach(function (row, i) {
          if (store.keyPath === null) store.add(row, plan.keys[schema.name][i]);
          else store.add(row);
        });
      });
    });
  }

  function prepareDatabase(dump) {
    var decoded = validateDatabaseDump(dump);
    var schema = dump.schema.slice();
    var keys = Object.create(null);
    schema.forEach(function (store) {
      var rows = decoded[store.name];
      if (store.keyPath === null) {
        var list = dump.keys && dump.keys[store.name];
        if (!Array.isArray(list) || list.length !== rows.length) throw new Error("Missing recovery keys.");
        keys[store.name] = list.map(decodeValue);
        return;
      }
      for (var path of [].concat(store.keyPath)) {
        for (var row of rows) {
          var key = path === "" ? row : path.split(".").reduce(function (value, field) {
            return value != null && Object.hasOwn(value, field) ? value[field] : undefined;
          }, row);
          if (key === undefined) throw new Error("Missing inline recovery key in " + store.name);
        }
      }
    });
    var receiptStore = decoded.projectMeta ? receiptStores[0] : receiptStores[1];
    if (!decoded[receiptStore]) {
      schema.push({ name: receiptStore, keyPath: "key", indexes: [] });
      decoded[receiptStore] = [];
    }
    var meta = schema.find(function (store) { return store.name === receiptStore; });
    if (meta.keyPath !== "key") throw new Error("Invalid recovery receipt store.");
    return { name: dump.name, version: dump.version, schema: schema, keys: keys, stores: decoded, receiptStore: receiptStore };
  }

  async function verifyReceipt(db, attempt) {
    var stores = receiptStores.filter(name => db.objectStoreNames.contains(name));
    if (!attempt || !stores.length) throw existingDatabase(db.name);
    var range = IDBKeyRange.bound(journal.prefix, journal.prefix + "\uffff");
    var other = false;
    for (var store of stores) {
      var rows = await request(db.transaction(store).objectStore(store).getAll(range));
      for (var row of rows) {
        var verified = row.value?.database === db.name && row.value.digest
          && journal.valid({ id: row.key, digest: row.value.digest, databases: [{ name: db.name, receiptStore: store }], storage: [] });
        if (row.key === attempt.id) {
          if (!verified || row.value.digest !== attempt.digest) {
            throw new Error("Cannot verify the source for " + journal.describe(attempt) + ": " + db.name);
          }
          return;
        }
        if (verified) other = true;
      }
    }
    if (!other) throw new Error("Missing recovery receipt: " + db.name);
    if (!attempt.damaged) throw existingDatabase(db.name);
  }

  async function completed(plan, attempt, held) {
    var db = held?.get(plan.name) ?? await openDb(plan.name);
    if (!db) return false;
    try {
      await verifyReceipt(db, attempt);
      if (db.version !== plan.version || plan.schema.some(item => !db.objectStoreNames.contains(item.name))) {
        throw new Error("Incomplete recovery database: " + plan.name);
      }
      if (held) {
        held.set(plan.name, db);
        db.onversionchange = function () { held.disputed = plan.name; db.close(); };
      }
      return true;
    } finally { if (!held?.has(plan.name)) db.close(); }
  }

  async function classify(plans, attempt) {
    var remaining = [];
    var conflicts = [];
    var failure;
    for (var plan of plans) {
      try {
        if (!await completed(plan, attempt)) remaining.push(plan);
      } catch (error) {
        if (error.name === "ExistingDatabase") conflicts.push(plan.name);
        if (!failure || failure.name === "ExistingDatabase") failure = error;
      }
    }
    if (attempt && conflicts.length) journal.release(attempt, conflicts);
    if (failure) throw failure;
    return remaining;
  }

  async function importDatabases(payload, digest) {
    if (payload.kind !== "sleep-scoring-indexeddb-recovery") throw new Error("This is not an ActoGlance recovery JSON file.");
    if (!Array.isArray(payload.databases) || !payload.databases.length) throw new Error("Invalid recovery database list.");
    var plans = payload.databases.map(prepareDatabase);
    var names = new Set(plans.map(plan => plan.name));
    for (var planned of plans) validateInventory(planned, function (name) {
      if (!names.has(name)) throw new Error("Incomplete inventory: " + name);
    });
    if (names.size !== plans.length) throw new Error("Duplicate recovery database.");
    var attempt = journal.read();
    if (attempt?.damaged) {
      if (!await reconcile(attempt)) return;
      attempt = journal.read();
    }
    if (attempt) {
      if ((attempt.digest ? digest !== attempt.digest : attempt.databases.length !== plans.length)
        || !attempt.databases.every(item => plans.some(plan => item.name === plan.name && item.receiptStore === plan.receiptStore))) {
        throw new Error("Choose the original recovery JSON to resume: " + journal.describe(attempt));
      }
      plans = plans.filter(plan => attempt.databases.some(item => item.name === plan.name));
      if (!window.confirm("Resume the interrupted recovery? Completed databases and existing storage values will be kept.")) return;
    }
    plans.sort((a, b) => Number(registries.includes(a.name)) - Number(registries.includes(b.name)));
    var remaining = await classify(plans, attempt);
    for (var plan of remaining) {
      var stage = "RecoveryStage-" + crypto.randomUUID();
      (await createDatabase(stage, plan)).close();
      await deleteDb(stage);
    }
    if (!attempt) {
      if (!window.confirm("Create new databases in " + window.location.origin + "? Existing databases cannot be replaced.")) return;
    }
    attempt = journal.reserve(plans.map(({ name, receiptStore }) => ({ name, receiptStore })), digest, attempt);
    remaining = await classify(plans, attempt);
    log("Importing recovery JSON from " + payload.origin + " into " + window.location.origin);
    var held = new Map();
    try {
      // Verify and pin workspaces before creating any registry. The registry is not
      // visible to the app until every database has passed the same check.
      for (var registry of [false, true]) {
        var group = plans.filter(plan => registries.includes(plan.name) === registry);
        for (var target of group) {
          if (!remaining.includes(target)) continue;
          log("Restoring " + target.name);
          target.stores[target.receiptStore].push({ key: attempt.id, value: {
            origin: payload.origin, database: target.name, digest, restoredAt: new Date().toISOString(), sourceVersion: target.version,
          } });
          try {
            (await createDatabase(target.name, target)).close();
          } catch (error) {
            if (error.name === "ExistingDatabase") await classify(plans, attempt);
            throw error;
          }
        }
        for (var verify of registry ? plans : group) {
          if (!await completed(verify, attempt, held)) throw new Error("Missing recovery database: " + verify.name);
        }
      }
      if (held.disputed) throw new Error("Database changed during recovery: " + held.disputed);
      journal.restoreStorage(payload.storage);
      journal.finish(attempt);
    } finally { for (var connection of held.values()) connection.close(); }
    log("Import complete. Reload the app page for this origin.");
  }

  async function importDump() {
    if (importing || !importPayload) return;
    var { payload, digest } = importPayload;
    importing = importButton.disabled = importFile.disabled = scanButton.disabled = true;
    try { await journal.run(function () { return importDatabases(payload, digest); }); }
    finally { importing = importButton.disabled = importFile.disabled = scanButton.disabled = false; }
  }

  scanButton.addEventListener("click", function () {
    // Read-only export must still work where restore cannot take the lock.
    var result = navigator.locks?.request ? journal.run(() => scan(true)) : scan(false);
    result.catch(function (err) { log("Scan failed: " + (err instanceof Error ? err.message : String(err))); });
  });
  exportButton.addEventListener("click", function () {
    try {
      requireCompleteRecovery();
      downloadDump();
    } catch (err) {
      log("Export failed: " + (err instanceof Error ? err.message : String(err)));
    }
  });
  importFile.addEventListener("change", function () {
    if (importing) return;
    var picked = ++selection;
    importPayload = null;
    importButton.disabled = true;
    var file = importFile.files && importFile.files[0];
    if (!file) return;
    file.arrayBuffer().then(async function (bytes) {
      var digest = arrayBufferToBase64(await crypto.subtle.digest("SHA-256", bytes));
      var text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      if (picked !== selection || importing) return;
      importPayload = { payload: JSON.parse(text), digest };
      importButton.disabled = false;
      log("Loaded recovery JSON from " + (importPayload.payload.origin || "unknown origin"));
    }).catch(function (err) {
      log("Failed to read recovery JSON: " + (err instanceof Error ? err.message : String(err)));
    });
  });
  importButton.addEventListener("click", function () {
    importDump().catch(function (err) { log("Import failed: " + (err instanceof Error ? err.message : String(err))); });
  });

  log("Ready.");
}());
