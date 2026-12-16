// Shared by the standalone recovery page and app boot. Never include this journal in a dump.
(function () {
  "use strict";
  var key = "actoglance-raw-recovery";
  var reservation = key + ":database:";
  var storageLock = key + ":storage:";
  var writer = key + ":writer:";
  var prefix = "raw-recovery:";
  var stores = ["projectMeta", "rawRecoveryReceipts"];
  var kinds = ["localStorage", "sessionStorage"];
  var storagePrefix = "sleep-scoring";
  var registries = ["SleepScoringGlobal-wasm", "SleepScoringGlobal"];
  var workspace = /^SleepScoringDB(?:-.+)?$/;
  function database(name) {
    return typeof name === "string" && (registries.includes(name) || name === "SleepScoringLegacyPresetMigrationClaims" || workspace.test(name) || /^SleepScoring-.+$/.test(name));
  }

  function valid(attempt) {
    var digest = /^[A-Za-z0-9+/]{43}=$/;
    var names = new Set();
    return typeof attempt?.id === "string" && attempt.id.startsWith(prefix)
      && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(attempt.id.slice(prefix.length))
      && Array.isArray(attempt.databases) && attempt.databases.length > 0
      && attempt.databases.every(function (item) {
        if (!database(item?.name) || names.has(item.name) || !stores.includes(item.receiptStore)) return false;
        names.add(item.name);
        return true;
      })
      // Earlier attempts recorded intended storage writes. Never undo them.
      && Array.isArray(attempt.storage) && attempt.storage.every(function (entry) {
        return kinds.includes(entry?.kind) && typeof entry.key === "string" && entry.key.startsWith(storagePrefix)
          && typeof entry.digest === "string" && digest.test(entry.digest);
      })
      && (attempt.digest === undefined || (typeof attempt.digest === "string" && digest.test(attempt.digest)));
  }

  function namesUnder(storage, start) {
    var names = [];
    for (var i = 0; i < storage.length; i++) {
      var item = storage.key(i);
      if (item?.startsWith(start)) names.push(item.slice(start.length));
    }
    return names;
  }

  function parse(raw) {
    try { return JSON.parse(raw); }
    catch { return null; }
  }

  function listed(marker) {
    if (!Array.isArray(marker?.databases)) return [];
    // Older journals have no per-name reservations. A damaged sibling must
    // not invalidate an individually readable entry.
    return marker.databases.filter(item => valid({ id: marker.id, databases: [item], storage: [] }));
  }

  function pending(name) {
    if (name === undefined) return !!read();
    return window.localStorage.getItem(reservation + name) !== null
      || listed(parse(window.localStorage.getItem(key))).some(item => item.name === name);
  }

  function read() {
    var raw = window.localStorage.getItem(key);
    var marker = parse(raw);
    var names = namesUnder(window.localStorage, reservation);
    var records = names.map(name => parse(window.localStorage.getItem(reservation + name)));
    if (!valid(marker) || Object.hasOwn(marker, "unreadable")) {
      if (raw === null && !names.length) return null;
      var first = records[0];
      var restored = { id: first?.id, digest: first?.digest, storage: [],
        databases: records.map((item, i) => ({ name: names[i], receiptStore: item?.receiptStore })) };
      if (raw !== null && restored.digest && valid(restored) && records.every((item, i) => item?.name === names[i]
        && item.id === first.id && item.digest === first.digest && item.count === names.length)) marker = restored;
      else return { unreadable: raw ?? "", databases: listed(marker), damaged: names, id: marker?.id, digest: marker?.digest };
    }
    var damaged = names.filter((name, i) => {
      var record = records[i];
      return record?.name !== name || record.id !== marker.id || record.digest !== marker.digest
        || !marker.databases.some(item => item.name === name && item.receiptStore === record.receiptStore);
    });
    return damaged.length ? { ...marker, damaged } : marker;
  }

  function describe(attempt) {
    return [attempt.unreadable, ...attempt.databases.map(item => item.name), ...attempt.damaged ?? []].filter(Boolean).join(", ");
  }

  function dumpStorage() {
    function copyStorage(storage) {
      var out = {};
      for (var i = 0; i < storage.length; i += 1) {
        var key = storage.key(i);
        if (key && key.startsWith(storagePrefix)) out[key] = storage.getItem(key);
      }
      return out;
    }
    return {
      localStorage: copyStorage(window.localStorage),
      sessionStorage: copyStorage(window.sessionStorage),
    };
  }

  // The intent spans only synchronous storage calls. Legacy name-only records have no live lease.
  var writerLifetimeMs = 5000;
  function freshIntent(raw) {
    var at = parse(raw)?.at;
    if (!Number.isSafeInteger(at)) return false;
    var age = Date.now() - at;
    return age >= 0 && age <= writerLifetimeMs;
  }

  function removeIntent(storage, intent, record) {
    if (storage.getItem(intent) === record) storage.removeItem(intent);
  }

  // Ordinary writes are synchronous. Announce before checking the reservation so an
  // already admitted writer also excludes a restore that starts between check and set.
  function writeStorage(kind, name, write) {
    if (!name.startsWith(storagePrefix)) return write();
    var storage = window[kind === "sessionStorage" ? "sessionStorage" : "localStorage"];
    var intent = writer + name;
    var overlap = freshIntent(storage.getItem(intent));
    var record = JSON.stringify({ at: Date.now(), overlap });
    storage.setItem(intent, record);
    try {
      if (storage.getItem(storageLock + name) !== null) throw new Error("Storage recovery is in progress.");
      return write();
    } finally {
      // Overlapping writers cannot tell who finishes last. Let their shared intent expire.
      if (!overlap) removeIntent(storage, intent, record);
    }
  }

  function insertAbsent(storage, name, value) {
    var lock = storageLock + name;
    storage.setItem(lock, "1");
    try {
      if (freshIntent(storage.getItem(writer + name))) throw new Error("Storage write in progress.");
      if (storage.getItem(name) === null) storage.setItem(name, String(value));
    } finally { storage.removeItem(lock); }
  }

  function restoreStorage(storage) {
    for (var kind of kinds) {
      var data = storage?.[kind];
      if (!data) continue;
      for (var key of Object.keys(data)) {
        if (!key.startsWith(storagePrefix)) continue;
        insertAbsent(window[kind], key, data[key]);
      }
    }
  }

  // A workspace open can auto-open the registry from its ready handler.
  // Join a held lease so an exclusive waiter cannot get between those opens.
  var readers;
  function shared(work) {
    if (!navigator.locks?.request) return work();
    if (readers) {
      var task = Promise.resolve().then(work);
      readers.add(task);
      return task.finally(() => readers.delete(task));
    }
    return navigator.locks.request(key, { mode: "shared" }, async function () {
      if (readers) return shared(work);
      readers = new Set();
      try { return await work(); }
      finally {
        while (readers.size) await Promise.allSettled(readers);
        readers = null;
      }
    });
  }

  window.rawRecovery = {
    writeStorage, registries, workspace, database, stores, read, describe, dumpStorage, restoreStorage,
    pending, prefix, valid,
    reconcile: function (attempt) {
      for (var name of attempt.damaged) window.localStorage.removeItem(reservation + name);
      if (attempt.unreadable !== undefined) window.localStorage.removeItem(key);
    },
    reserve: function (databases, digest, prior) {
      var attempt = { id: prior?.digest ? prior.id : prefix + crypto.randomUUID(), databases, digest, storage: [] };
      if (!valid(attempt) || read()?.id !== prior?.id) throw new Error("Invalid or conflicting recovery attempt.");
      // Persist the resumable plan even if quota interrupts individual reservations.
      window.localStorage.setItem(key, JSON.stringify(attempt));
      for (var item of databases) {
        var name = reservation + item.name;
        var record = { ...item, id: attempt.id, digest, count: databases.length };
        var previous = window.localStorage.getItem(name);
        if (previous !== null && parse(previous)?.id !== attempt.id) throw new Error("Conflicting recovery: " + item.name);
        window.localStorage.setItem(name, JSON.stringify(record));
      }
      return attempt;
    },
    release: function (attempt, names) {
      var current = read();
      if (!current || current.damaged || current.id !== attempt.id) throw new Error("Recovery ownership changed.");
      // The marker still gates every name until this single publication.
      for (var name of names) window.localStorage.removeItem(reservation + name);
      var databases = attempt.databases.filter(item => !names.includes(item.name));
      if (databases.length) window.localStorage.setItem(key, JSON.stringify({ ...attempt, databases }));
      else window.localStorage.removeItem(key);
    },
    finish: function (attempt) {
      this.release(attempt, attempt.databases.map(item => item.name));
    },
    shared,
    run: async function (work) {
      if (!navigator.locks?.request) throw new Error("Recovery requires Web Locks. Use a browser with Web Locks on a secure origin.");
      return navigator.locks.request(key, async function () {
        // Only a restorer owns these locks. Exclusive admission proves it exited.
        for (var kind of kinds) {
          var storage = window[kind];
          for (var name of namesUnder(storage, storageLock)) storage.removeItem(storageLock + name);
          for (var name of namesUnder(storage, writer)) {
            var intent = writer + name;
            var record = storage.getItem(intent);
            if (record !== null && !freshIntent(record)) removeIntent(storage, intent, record);
          }
        }
        return work();
      });
    },
  };
}());
