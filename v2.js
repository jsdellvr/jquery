/*
 * Purpose: Consent-gated, video-only WebM recording and
 *          direct-upload outbox for the existing check-in
 *          camera page, without changing its photo flow.
 * Usage: Load this classic script after js/camara.js. The
 *        preconfigured defaults block below already points at
 *        the authorized Worker endpoint with operational
 *        consent confirmed, so the module activates by itself
 *        on a recognized building page. The building is
 *        derived from the page location: a single subdomain of
 *        huespedmanager.com, the first path segment on the
 *        root host, or the edificiopalmettoeliptic.com host.
 *        Optionally define window.PE_VIDEO_UPLOAD_CONFIG
 *        before loading to override non-building values:
 *        {
 *          fieldName: 'video', // optional
 *          headers: {},        // Authorization stripped
 *          buildingId: 'edificio-001', // exact match only
 *          finalizationTimeoutMs: 2000,
 *          storageTimeoutMs: 4000,
 *          maxRecordingMs: 15000,
 *          maxVideoBytes: 25000000,
 *          uploadTimeoutMs: 30000,
 *          outboxTtlMs: 86400000
 *        }
 *        The legacy timeoutMs value aliases the finalization
 *        and storage timeouts.
 * Expected output: No visual or console output. Guardar Foto
 *        stores a WebM in the IndexedDB outbox, starts an
 *        HTTPS FormData upload, and runs the original
 *        save_photo without waiting for the upload response.
 * OPSEC notes: Medium network noise (one POST per finalized
 *        recording, plus pending retries on init/online).
 *        Browser artifacts are limited to the per-building
 *        pe_video_upload_outbox_v2_<buildingId> IndexedDB
 *        outbox, removed per item only after a strict Worker
 *        acknowledgment. Server and browser network logging
 *        remains intact; there is no concealment, persistence
 *        outside that outbox, credential default, or
 *        anti-analysis.
 */
(function (w, d) {
  'use strict';

  var DATABASE_BASE_NAME = 'pe_video_upload_outbox_v2';
  var STORE_NAME = 'videos';
  var DEFAULT_TIMEOUT_MS = 2000;
  var MIN_TIMEOUT_MS = 25;
  var MAX_TIMEOUT_MS = 10000;
  var DEFAULT_STORAGE_TIMEOUT_MS = 4000;
  var DEFAULT_MAX_RECORDING_MS = 15000;
  var DEFAULT_MAX_VIDEO_BYTES = 25000000;
  var DEFAULT_UPLOAD_TIMEOUT_MS = 30000;
  var DEFAULT_OUTBOX_TTL_MS = 86400000;
  var MAX_UPLOAD_ATTEMPTS = 5;
  var INITIALIZED_PROPERTY = '__peVideoUploadV2Initialized';
  var WRAPPER_PROPERTY = '__peVideoUploadV2Wrapper';
  var PREVIEW_WRAPPER_PROPERTY = '__peVideoUploadV2PreviewWrapper';
  var PHOTO_WIDTH = 1920;
  var PHOTO_HEIGHT = 1080;
  var MIME_CANDIDATES = [
    'video/webm;codecs=vp9',
    'video/webm;codecs=vp8',
    'video/webm'
  ];
  // Preconfigured one-tag operation: the authorized Worker
  // endpoint and operational consent are already set.
  // Recording still requires a derivable (or exactly
  // matching) building slug and an HTTPS endpoint; an
  // explicit consentConfirmed: false disables the module.
  var defaults = {
    endpoint: 'https://huespedmanager-video-upload.rdb-c64.workers.dev',
    consentConfirmed: true,
    fieldName: 'video',
    headers: {},
    timeoutMs: DEFAULT_TIMEOUT_MS,
    finalizationTimeoutMs: DEFAULT_TIMEOUT_MS,
    storageTimeoutMs: DEFAULT_STORAGE_TIMEOUT_MS,
    maxRecordingMs: DEFAULT_MAX_RECORDING_MS,
    maxVideoBytes: DEFAULT_MAX_VIDEO_BYTES,
    uploadTimeoutMs: DEFAULT_UPLOAD_TIMEOUT_MS,
    outboxTtlMs: DEFAULT_OUTBOX_TTL_MS
  };

  function trim(value) {
    return String(value == null ? '' : value).trim();
  }

  function isHttpsEndpoint(value) {
    if (typeof value !== 'string' || !value.trim()) return false;
    try {
      if (typeof w.URL === 'function') {
        return new w.URL(value).protocol === 'https:';
      }
    } catch (error) {
      return false;
    }
    return /^https:\/\/[^\s/?#]+(?:[/?#]|$)/i.test(value.trim());
  }

  function normalizeTimeout(value) {
    var milliseconds = Number(value);
    if (!isFinite(milliseconds) || milliseconds <= 0) return DEFAULT_TIMEOUT_MS;
    return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.round(milliseconds)));
  }

  function normalizePositive(value, fallback) {
    var number = Number(value);
    if (!isFinite(number) || number <= 0) return fallback;
    return Math.max(1, Math.round(number));
  }

  // Strict building derivation from the page location. Rules
  // mirror the Worker's resolver: a lowercase [a-z0-9-] slug
  // of at most 63 characters without double dashes or
  // reserved labels, HTTPS only, and no non-default port
  // (location.port is empty for the default HTTPS port, so an
  // explicit HTTPS :443 is normalized/accepted; any other
  // port disables the module).
  var BUILDING_SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
  var RESERVED_BUILDING_SLUGS = {
    www: true,
    sistema: true,
    js: true,
    css: true,
    images: true
  };
  var ROOT_HOST = 'huespedmanager.com';
  var ROOT_SUFFIX = '.huespedmanager.com';
  var PALMETTO_HOST = 'edificiopalmettoeliptic.com';
  var PALMETTO_SLUG = 'palmettoeliptic';

  function isValidBuildingSlug(value) {
    return (
      typeof value === 'string' &&
      BUILDING_SLUG_PATTERN.test(value) &&
      value.indexOf('--') === -1 &&
      !Object.prototype.hasOwnProperty.call(RESERVED_BUILDING_SLUGS, value)
    );
  }

  function firstPathSegment(pathname) {
    if (typeof pathname !== 'string') return '';
    var parts = pathname.split('/');
    // A leading slash makes parts[0] empty; the segment is
    // parts[1].
    return parts.length > 1 ? parts[1] : '';
  }

  function deriveBuildingId(location) {
    if (!location || location.protocol !== 'https:' || location.port) return '';
    var hostname =
      typeof location.hostname === 'string' ? location.hostname.toLowerCase() : '';
    if (!hostname) return '';
    // The dedicated Palmetto custom domain maps directly.
    if (hostname === PALMETTO_HOST) return PALMETTO_SLUG;
    // Root host: the Murano-style building is the first
    // path segment.
    if (hostname === ROOT_HOST) {
      // Path segments are case-sensitive: validate the
      // original segment without normalization so
      // /Muranoelite/... never repairs into a slug.
      var segment = firstPathSegment(location.pathname);
      return isValidBuildingSlug(segment) ? segment : '';
    }
    // Murano-style single subdomain of huespedmanager.com.
    var suffixIndex = hostname.length - ROOT_SUFFIX.length;
    if (suffixIndex > 0 && hostname.slice(suffixIndex) === ROOT_SUFFIX) {
      var slug = hostname.slice(0, suffixIndex);
      // Nested subdomains are never a valid building label.
      if (slug.indexOf('.') !== -1) return '';
      return isValidBuildingSlug(slug) ? slug : '';
    }
    return '';
  }

  function copyHeaders(target, source) {
    if (!source || typeof source !== 'object' || Array.isArray(source)) return;
    Object.keys(source).forEach(function (key) {
      if (key === '__proto__' || key === 'prototype' || key === 'constructor') return;
      target[key] = source[key];
    });
  }

  function readConfig() {
    var supplied = w.PE_VIDEO_UPLOAD_CONFIG;
    if (!supplied || typeof supplied !== 'object' || Array.isArray(supplied)) supplied = {};
    var endpoint = typeof supplied.endpoint === 'string' ? supplied.endpoint : defaults.endpoint;
    var consent = supplied.consentConfirmed === undefined
      ? defaults.consentConfirmed
      : supplied.consentConfirmed;
    var fieldName = typeof supplied.fieldName === 'string' && supplied.fieldName.trim()
      ? supplied.fieldName
      : defaults.fieldName;
    var timeout = supplied.timeoutMs === undefined ? defaults.timeoutMs : supplied.timeoutMs;
    var legacyTimeout = normalizeTimeout(timeout);
    function bounded(key) {
      return supplied[key] === undefined ? defaults[key] : supplied[key];
    }
    // An explicit buildingId is accepted only when it exactly
    // equals the derived value; mismatches are never sanitized
    // into acceptance.
    var derivedBuildingId = deriveBuildingId(w.location);
    var buildingId;
    if (supplied.buildingId !== undefined) {
      buildingId = supplied.buildingId === derivedBuildingId ? derivedBuildingId : '';
    } else {
      buildingId = derivedBuildingId;
    }
    var config = {
      endpoint: typeof endpoint === 'string' ? endpoint.trim() : '',
      consentConfirmed: consent === true,
      buildingId: buildingId,
      fieldName: typeof fieldName === 'string' && fieldName.trim() ? fieldName.trim() : 'video',
      headers: {},
      // The legacy timeoutMs aliases the finalization/storage bounds when the
      // specific keys are absent, preserving existing operator configs.
      finalizationTimeoutMs: supplied.finalizationTimeoutMs === undefined &&
        supplied.timeoutMs !== undefined
        ? legacyTimeout
        : normalizePositive(bounded('finalizationTimeoutMs'), DEFAULT_TIMEOUT_MS),
      storageTimeoutMs: supplied.storageTimeoutMs === undefined &&
        supplied.timeoutMs !== undefined
        ? legacyTimeout
        : normalizePositive(bounded('storageTimeoutMs'), DEFAULT_STORAGE_TIMEOUT_MS),
      maxRecordingMs: normalizePositive(bounded('maxRecordingMs'), DEFAULT_MAX_RECORDING_MS),
      maxVideoBytes: normalizePositive(bounded('maxVideoBytes'), DEFAULT_MAX_VIDEO_BYTES),
      uploadTimeoutMs: normalizePositive(bounded('uploadTimeoutMs'), DEFAULT_UPLOAD_TIMEOUT_MS),
      outboxTtlMs: normalizePositive(bounded('outboxTtlMs'), DEFAULT_OUTBOX_TTL_MS)
    };
    copyHeaders(config.headers, defaults.headers);
    copyHeaders(config.headers, supplied.headers);
    // Legacy credentials and residual building tags must never
    // leave the browser: drop every case-insensitive
    // authorization and x-pe-building-id variant before
    // assigning the canonical derived header, so HTTP header
    // merging can never produce duplicate values.
    Object.keys(config.headers).forEach(function (key) {
      var lowerKey = key.toLowerCase();
      if (lowerKey === 'authorization' || lowerKey === 'x-pe-building-id') {
        delete config.headers[key];
      }
    });
    config.headers['X-PE-Building-ID'] = config.buildingId;
    return config;
  }

  var config = readConfig();
  // A derived (or exactly matching) building slug is required:
  // without it the module stays disabled.
  if (!config.consentConfirmed || !isHttpsEndpoint(config.endpoint) || !config.buildingId) return;

  // Each building gets its own outbox namespace so one building's pending
  // records are never enumerated, uploaded, or deleted by another building.
  var DATABASE_NAME = DATABASE_BASE_NAME + '_' + config.buildingId;

  var video = d.getElementById('cam_video');
  if (!video || video[INITIALIZED_PROPERTY]) return;
  video[INITIALIZED_PROPERTY] = true;

  var activeRecord = null;
  var streamPreparations = new WeakMap();
  var savePending = false;
  var databasePromise = null;
  var uploadsInFlight = Object.create(null);
  var uploadsQueued = Object.create(null);
  var uploadQueue = Promise.resolve();
  var resumeRunning = false;
  var resumeQueued = false;

  function ignoreFailure() {
    return null;
  }

  function withTimeout(promise, fallbackValue, timeoutMs) {
    return new Promise(function (resolve) {
      var settled = false;
      var timer = null;

      function finish(value) {
        if (settled) return;
        settled = true;
        if (timer !== null && typeof w.clearTimeout === 'function') {
          try { w.clearTimeout(timer); } catch (error) {}
        }
        resolve(value);
      }

      try {
        timer = w.setTimeout(function () {
          finish(fallbackValue);
        }, timeoutMs);
      } catch (error) {
        finish(fallbackValue);
      }
      Promise.resolve(promise).then(finish, function () {
        finish(fallbackValue);
      });
    });
  }

  function selectMimeType(Recorder) {
    if (typeof Recorder.isTypeSupported !== 'function') return '';
    for (var index = 0; index < MIME_CANDIDATES.length; index += 1) {
      try {
        if (Recorder.isTypeSupported(MIME_CANDIDATES[index])) return MIME_CANDIDATES[index];
      } catch (error) {}
    }
    return '';
  }

  function recordingStreamFor(stream) {
    var videoTracks = stream.getVideoTracks();
    if (!videoTracks.length) return null;
    var audioTracks = typeof stream.getAudioTracks === 'function' ? stream.getAudioTracks() : [];
    if (!audioTracks.length) return stream;
    if (typeof w.MediaStream !== 'function') return null;
    try {
      return new w.MediaStream(videoTracks);
    } catch (error) {
      return null;
    }
  }

  function clearDurationTimer(record) {
    if (!record) return;
    if (record.durationTimer !== null && typeof w.clearTimeout === 'function') {
      try { w.clearTimeout(record.durationTimer); } catch (error) {}
    }
    record.durationTimer = null;
  }

  function finitePositive(value) {
    return typeof value === 'number' && isFinite(value) && value > 0;
  }

  function nativeWideTarget(capabilities) {
    var maxWidth = capabilities && capabilities.width && capabilities.width.max;
    var maxHeight = capabilities && capabilities.height && capabilities.height.max;
    if (!finitePositive(maxWidth) || !finitePositive(maxHeight)) return null;
    var width = Math.min(maxWidth, maxHeight * 16 / 9);
    return {
      width: Math.round(width),
      height: Math.round(width * 9 / 16)
    };
  }

  function isWideSettings(settings) {
    if (!settings || !finitePositive(settings.width) || !finitePositive(settings.height)) return false;
    return Math.abs(settings.width / settings.height - 16 / 9) <= 0.01;
  }

  function restoreTrackSettings(track, settings) {
    if (!settings) return Promise.resolve(null);
    var previous = {};
    if (finitePositive(settings.width)) previous.width = { exact: settings.width };
    if (finitePositive(settings.height)) previous.height = { exact: settings.height };
    var aspectRatio = finitePositive(settings.aspectRatio)
      ? settings.aspectRatio
      : (isWideSettings(settings) ? settings.width / settings.height : null);
    if (finitePositive(aspectRatio)) previous.aspectRatio = { exact: aspectRatio };
    if (finitePositive(settings.frameRate)) previous.frameRate = { exact: settings.frameRate };
    try {
      return Promise.resolve(track.applyConstraints(previous)).catch(function () { return null; });
    } catch (error) {
      return Promise.resolve(null);
    }
  }

  function prepareTrack(track) {
    var capabilities;
    var previous;
    try {
      capabilities = track.getCapabilities();
      previous = track.getSettings();
    } catch (error) {
      return Promise.resolve(null);
    }
    var target = nativeWideTarget(capabilities);
    if (!target) return Promise.resolve(null);
    var requested = {
      width: { ideal: target.width },
      height: { ideal: target.height },
      aspectRatio: { exact: 16 / 9 },
      frameRate: { ideal: 30 }
    };
    var applied;
    try {
      applied = track.applyConstraints(requested);
    } catch (error) {
      return Promise.resolve(null);
    }
    return Promise.resolve(applied).then(function () {
      var actual;
      try {
        actual = track.getSettings();
      } catch (error) {
        return restoreTrackSettings(track, previous);
      }
      if (isWideSettings(actual)) return null;
      return restoreTrackSettings(track, previous);
    }).catch(function () { return null; });
  }

  function preparationForStream(stream) {
    var cached = streamPreparations.get(stream);
    if (cached) return cached;
    var track;
    try {
      if (typeof stream.getVideoTracks !== 'function') return null;
      var tracks = stream.getVideoTracks();
      track = tracks && tracks[0];
    } catch (error) {
      return null;
    }
    if (!track || typeof track.getCapabilities !== 'function' ||
        typeof track.getSettings !== 'function' || typeof track.applyConstraints !== 'function') {
      return null;
    }
    var preparation = { pending: true, queued: false, promise: null };
    streamPreparations.set(stream, preparation);
    preparation.promise = prepareTrack(track).then(function () {
      preparation.pending = false;
    }, function () {
      preparation.pending = false;
    });
    return preparation;
  }

  function startRecording(stream) {
    if (!stream || activeRecord) return;
    var preparation = preparationForStream(stream);
    if (!preparation) {
      startRecordingWithStream(stream);
      return;
    }
    if (preparation.pending) {
      if (!preparation.queued) {
        preparation.queued = true;
        preparation.promise.then(function () {
          preparation.queued = false;
          if (video.srcObject === stream) startRecording(stream);
        });
      }
      return;
    }
    if (video.srcObject === stream) startRecordingWithStream(stream);
  }

  function startRecordingWithStream(stream) {
    if (!stream || activeRecord) return;
    var Recorder = w.MediaRecorder;
    if (typeof Recorder !== 'function' || typeof stream.getVideoTracks !== 'function') return;
    var mimeType = selectMimeType(Recorder);
    if (!mimeType) return;

    var recordingStream;
    var recorder;
    try {
      recordingStream = recordingStreamFor(stream);
      if (!recordingStream) return;
      recorder = new Recorder(recordingStream, { mimeType: mimeType });
    } catch (error) {
      return;
    }

    var record = {
      sourceStream: stream,
      recorder: recorder,
      chunks: [],
      totalBytes: 0,
      mimeType: mimeType,
      finalizing: false,
      failed: false,
      capped: false,
      durationTimer: null,
      finalizePromise: null
    };

    recorder.ondataavailable = function (event) {
      if (record.failed || !event || !event.data) return;
      var size = typeof event.data.size === 'number' ? event.data.size : 0;
      // Empty chunks carry no frames and must not inflate the byte counter.
      if (size === 0) return;
      record.totalBytes += size;
      if (record.totalBytes > config.maxVideoBytes) {
        // Only the video is discarded; the original photo save still runs.
        record.failed = true;
        record.chunks = [];
        clearDurationTimer(record);
        try {
          if (recorder.state !== 'inactive') recorder.stop();
        } catch (error) {}
        return;
      }
      record.chunks.push(event.data);
    };
    recorder.onerror = function () {
      record.failed = true;
    };
    recorder.onstop = function () {
      record.stopped = true;
    };

    activeRecord = record;
    try {
      // A 1s timeslice delivers periodic chunks so byte accounting can
      // discard an oversized recording before the duration cap fires.
      recorder.start(1000);
      if (typeof w.setTimeout === 'function') {
        // One duration cap per record: stop normally so the finalized Blob is
        // retained in this record until Guardar; never auto-upload here.
        record.durationTimer = w.setTimeout(function () {
          record.durationTimer = null;
          if (record.finalizing || record.failed) return;
          record.capped = true;
          try {
            recorder.stop();
          } catch (error) {
            record.failed = true;
          }
        }, config.maxRecordingMs);
      }
    } catch (error) {
      if (activeRecord === record) activeRecord = null;
      recorder.ondataavailable = null;
      recorder.onerror = null;
      recorder.onstop = null;
    }
  }

  function discardRecord(record) {
    if (!record) return;
    if (activeRecord === record) activeRecord = null;
    record.finalizing = true;
    clearDurationTimer(record);
    var recorder = record.recorder;
    recorder.ondataavailable = null;
    recorder.onerror = null;
    recorder.onstop = null;
    try {
      if (recorder.state !== 'inactive') recorder.stop();
    } catch (error) {}
  }

  function finalizeRecord(record) {
    if (record.finalizePromise) return record.finalizePromise;
    record.finalizing = true;
    clearDurationTimer(record);
    var recorder = record.recorder;

    record.finalizePromise = new Promise(function (resolve) {
      var settled = false;

      function finish(failed) {
        if (settled) return;
        settled = true;
        if (failed || record.failed || typeof w.Blob !== 'function') {
          resolve(null);
          return;
        }
        try {
          var blob = new w.Blob(record.chunks, { type: record.mimeType });
          // A finalized but empty recording carries no usable frames; discard it.
          resolve(blob.size === 0 ? null : blob);
        } catch (error) {
          resolve(null);
        }
      }

      recorder.onstop = function () {
        record.stopped = true;
        finish(false);
      };
      recorder.onerror = function () {
        record.failed = true;
        finish(true);
      };

      try {
        if (recorder.state === 'inactive') finish(false);
        else recorder.stop();
      } catch (error) {
        record.failed = true;
        finish(true);
      }
    });
    return record.finalizePromise;
  }

  function restartAfterFinalize(record) {
    if (activeRecord === record) activeRecord = null;
    clearDurationTimer(record);
    record.recorder.ondataavailable = null;
    record.recorder.onerror = null;
    record.recorder.onstop = null;
    if (!activeRecord && video.srcObject === record.sourceStream) startRecording(record.sourceStream);
  }

  function handleStream() {
    var stream = video.srcObject;
    if (activeRecord) {
      if (activeRecord.sourceStream === stream) {
        if (activeRecord.finalizing || activeRecord.capped) return;
        if (activeRecord.recorder.state === 'recording' || activeRecord.recorder.state === 'paused') return;
        discardRecord(activeRecord);
      } else if (activeRecord.finalizing) {
        activeRecord = null;
      } else {
        discardRecord(activeRecord);
      }
    }
    if (stream) startRecording(stream);
  }

  function openOutbox() {
    if (!w.indexedDB || typeof w.indexedDB.open !== 'function') return Promise.resolve(null);
    if (databasePromise) return databasePromise;

    var opening = new Promise(function (resolve) {
      var request;
      var settled = false;

      function finish(database) {
        if (settled) {
          if (database && typeof database.close === 'function') database.close();
          return;
        }
        settled = true;
        resolve(database || null);
      }

      try {
        request = w.indexedDB.open(DATABASE_NAME, 1);
      } catch (error) {
        finish(null);
        return;
      }

      request.onupgradeneeded = function (event) {
        try {
          var database = event.target.result;
          if (!database.objectStoreNames.contains(STORE_NAME)) {
            database.createObjectStore(STORE_NAME, { keyPath: 'upload_id' });
          }
        } catch (error) {}
      };
      request.onsuccess = function (event) {
        finish(event.target.result);
      };
      request.onerror = function () {
        finish(null);
      };
      request.onblocked = function () {
        finish(null);
      };
    });

    databasePromise = opening.then(function (database) {
      if (!database) databasePromise = null;
      return database;
    }, function () {
      databasePromise = null;
      return null;
    });
    return databasePromise;
  }

  function storeItem(item) {
    return openOutbox().then(function (database) {
      if (!database) return false;
      return new Promise(function (resolve) {
        var settled = false;
        function finish(result) {
          if (settled) return;
          settled = true;
          resolve(result);
        }
        try {
          var transaction = database.transaction(STORE_NAME, 'readwrite');
          transaction.oncomplete = function () { finish(true); };
          transaction.onabort = function () { finish(false); };
          transaction.onerror = function () { finish(false); };
          var request = transaction.objectStore(STORE_NAME).put(item);
          request.onerror = function () { finish(false); };
        } catch (error) {
          finish(false);
        }
      });
    }, function () {
      return false;
    });
  }

  function getAllItems() {
    return openOutbox().then(function (database) {
      if (!database) return [];
      return new Promise(function (resolve) {
        var settled = false;
        function finish(items) {
          if (settled) return;
          settled = true;
          resolve(items || []);
        }
        try {
          var transaction = database.transaction(STORE_NAME, 'readonly');
          var request = transaction.objectStore(STORE_NAME).getAll();
          request.onsuccess = function (event) { finish(event.target.result); };
          request.onerror = function () { finish([]); };
          transaction.onabort = function () { finish([]); };
          transaction.onerror = function () { finish([]); };
        } catch (error) {
          finish([]);
        }
      });
    }, function () {
      return [];
    });
  }

  function deleteItem(uploadId) {
    return openOutbox().then(function (database) {
      if (!database) return false;
      return new Promise(function (resolve) {
        var settled = false;
        function finish(result) {
          if (settled) return;
          settled = true;
          resolve(result);
        }
        try {
          var transaction = database.transaction(STORE_NAME, 'readwrite');
          transaction.oncomplete = function () { finish(true); };
          transaction.onabort = function () { finish(false); };
          transaction.onerror = function () { finish(false); };
          var request = transaction.objectStore(STORE_NAME).delete(uploadId);
          request.onerror = function () { finish(false); };
        } catch (error) {
          finish(false);
        }
      });
    }, function () {
      return false;
    });
  }

  function getItemFresh(uploadId) {
    return openOutbox().then(function (database) {
      if (!database) return null;
      return new Promise(function (resolve) {
        var settled = false;
        function finish(item) {
          if (settled) return;
          settled = true;
          resolve(item || null);
        }
        try {
          var transaction = database.transaction(STORE_NAME, 'readonly');
          var request = transaction.objectStore(STORE_NAME).get(uploadId);
          request.onsuccess = function (event) { finish(event.target.result); };
          request.onerror = function () { finish(null); };
          transaction.onabort = function () { finish(null); };
          transaction.onerror = function () { finish(null); };
        } catch (error) {
          finish(null);
        }
      });
    }, function () {
      return null;
    });
  }

  // Persist one failed-attempt marker so retry bounds survive reloads. The
  // upsert is best-effort and bounded; a storage failure never escapes.
  function recordUploadFailure(item) {
    item.attempts = (item.attempts || 0) + 1;
    return withTimeout(storeItem(item), false, config.storageTimeoutMs).then(ignoreFailure, ignoreFailure);
  }

  // Parse the Worker acknowledgment without throwing on invalid or absent JSON.
  function readJsonBody(response) {
    try {
      if (!response || typeof response.json !== 'function') return Promise.resolve(null);
      return Promise.resolve(response.json()).then(function (body) {
        return body || null;
      }, function () {
        return null;
      });
    } catch (error) {
      return Promise.resolve(null);
    }
  }

  // One bounded upload attempt shared by the save path and the outbox drain.
  // uploadsInFlight deduplicates concurrent references to the same record.
  function uploadWithTimeout(item) {
    if (!item || !item.upload_id || !item.blob) return Promise.resolve(false);
    var uploadId = item.upload_id;
    if (uploadsInFlight[uploadId]) return uploadsInFlight[uploadId];

    var tracked = runUploadAttempt(item, uploadId).then(function (result) {
      if (uploadsInFlight[uploadId] === tracked) delete uploadsInFlight[uploadId];
      return result;
    }, function () {
      if (uploadsInFlight[uploadId] === tracked) delete uploadsInFlight[uploadId];
      return false;
    });
    uploadsInFlight[uploadId] = tracked;
    return tracked;
  }

  // Single terminal path for every post-validation failure (missing fetch,
  // FormData/AbortController construction throw, synchronous fetch throw,
  // network rejection, non-ack response, settlement timeout): persists
  // exactly one attempt marker and resolves false.
  function finishFailedUpload(item) {
    return recordUploadFailure(item).then(function () {
      return false;
    });
  }

  function runUploadAttempt(item, uploadId) {
    var controller = null;
    var requestPromise;
    try {
      if (typeof w.fetch !== 'function') return finishFailedUpload(item);
      var form = new w.FormData();
      form.append(config.fieldName, item.blob, item.filename);
      form.append('document_type', item.document_type);
      form.append('document_number', item.document_number);
      form.append('recorded_at', item.recorded_at);
      form.append('upload_id', item.upload_id);
      // Legacy records predate the building tag; they belong to this namespace.
      form.append('building_id', item.building_id || config.buildingId);
      var headers = {};
      Object.keys(config.headers).forEach(function (key) {
        headers[key] = config.headers[key];
      });
      var fetchOptions = {
        method: 'POST',
        headers: headers,
        body: form,
        credentials: 'omit'
      };
      if (typeof w.AbortController === 'function') {
        controller = new w.AbortController();
        fetchOptions.signal = controller.signal;
      }
      requestPromise = w.fetch(config.endpoint, fetchOptions);
    } catch (error) {
      return finishFailedUpload(item);
    }

    var settled = false;
    var timeoutTimer = null;
    return new Promise(function (resolve) {
      function finish(success) {
        if (settled) return;
        settled = true;
        if (timeoutTimer !== null && typeof w.clearTimeout === 'function') {
          try { w.clearTimeout(timeoutTimer); } catch (error) {}
          timeoutTimer = null;
        }
        resolve(success);
      }
      // Bound settlement even when AbortController is unavailable; the abort
      // itself is only issued when a controller exists.
      if (typeof w.setTimeout === 'function') {
        timeoutTimer = w.setTimeout(function () {
          timeoutTimer = null;
          if (controller) {
            try { controller.abort(); } catch (error) {}
          }
          finish(false);
        }, config.uploadTimeoutMs);
      }
      Promise.resolve(requestPromise).then(function (response) {
        if (settled) return;
        // Deletion requires the strict Worker acknowledgment: HTTP 2xx and a
        // JSON body { ok: true, upload_id } echoing this record exactly.
        if (!response || response.ok !== true) {
          finish(false);
          return;
        }
        readJsonBody(response).then(function (body) {
          finish(body !== null && body.ok === true && body.upload_id === uploadId);
        });
      }, function () {
        finish(false);
      });
    }).then(function (acknowledged) {
      if (acknowledged) {
        return withTimeout(deleteItem(uploadId), false, config.storageTimeoutMs).then(function (deleted) {
          return deleted === true;
        });
      }
      return finishFailedUpload(item);
    });
  }

  // One global sequential queue: every upload (save path or outbox drain)
  // runs one at a time; a queued task starts only after the previous upload
  // settles. uploadsQueued deduplicates by upload_id across queued and
  // running tasks so a stale closure can never re-fetch the same record.
  function enqueueUpload(uploadId, task) {
    var existing = uploadsQueued[uploadId];
    if (existing) return existing;
    var run = uploadQueue.then(function () {
      return task();
    });
    uploadQueue = run.then(ignoreFailure, ignoreFailure);
    var tracked = run.then(function (result) {
      if (uploadsQueued[uploadId] === tracked) delete uploadsQueued[uploadId];
      return result;
    }, function () {
      if (uploadsQueued[uploadId] === tracked) delete uploadsQueued[uploadId];
      return false;
    });
    uploadsQueued[uploadId] = tracked;
    return tracked;
  }

  // Queue one record for upload. Immediately before fetching, re-check the
  // attempt bound; drain-queued records additionally re-read the outbox so a
  // record completed or exhausted after enumeration is never uploaded again.
  // The save path skips the existence check because its own put may have
  // failed and the direct upload must still run.
  function enqueueRecordUpload(item, requireExisting) {
    if (!item || !item.upload_id) return Promise.resolve(false);
    return enqueueUpload(item.upload_id, function () {
      if (!requireExisting) {
        if ((item.attempts || 0) >= MAX_UPLOAD_ATTEMPTS) return false;
        return uploadWithTimeout(item);
      }
      return withTimeout(getItemFresh(item.upload_id), null, config.storageTimeoutMs).then(function (fresh) {
        // Null means deleted, unreadable, or a stalled read: never upload
        // stale or timed-out data. The retained record is retried by a later
        // resume; the queue and drain guards are already released here.
        if (!fresh || !fresh.blob) return true;
        if ((fresh.attempts || 0) >= MAX_UPLOAD_ATTEMPTS) return false;
        return uploadWithTimeout(fresh);
      });
    });
  }

  function recordCreatedMs(record) {
    var stamp = record && (record.created_at || record.recorded_at);
    if (!stamp) return NaN;
    return new Date(stamp).getTime();
  }

  function isExpired(record, nowMs) {
    var createdMs = recordCreatedMs(record);
    if (!isFinite(createdMs)) return false;
    return nowMs - createdMs > config.outboxTtlMs;
  }

  // Records explicitly tagged with another building belong to a different
  // namespace: they are never uploaded or attempt-marked here, and unexpired
  // entries are retained untouched. The global outbox TTL privacy rule still
  // applies to every local record, so expired foreign entries are deleted by
  // the same bounded expiry cleanup as own-building records. Untagged legacy
  // records predate building isolation and belong to this namespace.
  function isForeignBuilding(record) {
    return (
      typeof record.building_id === 'string' &&
      record.building_id !== '' &&
      record.building_id !== config.buildingId
    );
  }

  // Single sequential drain for the init and online paths. Enumeration is
  // bounded by storageTimeoutMs so a stalled outbox read can never hold the
  // guard forever; concurrent resume requests collapse into one queued retry
  // that runs when the current drain finishes (no timers, no duplicates).
  function resumePending() {
    if (resumeRunning) {
      resumeQueued = true;
      return;
    }
    resumeRunning = true;
    function finishResume() {
      resumeRunning = false;
      if (resumeQueued) {
        resumeQueued = false;
        resumePending();
      }
    }
    withTimeout(getAllItems(), [], config.storageTimeoutMs).then(function (items) {
      var nowMs = new Date().getTime();
      var sequence = Promise.resolve(true);
      (items || []).forEach(function (item) {
        sequence = sequence.then(function () {
          // The TTL privacy rule applies to every local record, including
          // foreign-tagged ones; expiry deletion runs before the foreign
          // check so expired entries are always removed locally.
          if (isExpired(item, nowMs)) {
            return withTimeout(deleteItem(item.upload_id), false, config.storageTimeoutMs)
              .then(ignoreFailure, ignoreFailure);
          }
          if (isForeignBuilding(item)) return false;
          if ((item.attempts || 0) >= MAX_UPLOAD_ATTEMPTS) return false;
          return enqueueRecordUpload(item, true);
        });
      });
      return sequence;
    }).then(finishResume, finishResume);
  }

  function sameOriginDocument(candidate) {
    if (!candidate || candidate === w) return null;
    try {
      if (candidate.location && w.location && candidate.location.origin && w.location.origin &&
          candidate.location.origin !== w.location.origin) return null;
      return candidate.document || null;
    } catch (error) {
      return null;
    }
  }

  function findDocumentType(documentNumber) {
    var candidates = [];
    try { candidates.push(w.opener); } catch (error) {}
    try { candidates.push(w.parent); } catch (error) {}

    for (var candidateIndex = 0; candidateIndex < candidates.length; candidateIndex += 1) {
      var parentDocument = sameOriginDocument(candidates[candidateIndex]);
      if (!parentDocument || typeof parentDocument.querySelectorAll !== 'function') continue;
      try {
        var numbers = parentDocument.querySelectorAll('input[name="numid[]"]');
        var types = parentDocument.querySelectorAll('select[name="tipoid[]"]');
        for (var rowIndex = 0; rowIndex < numbers.length; rowIndex += 1) {
          if (trim(numbers[rowIndex].value) !== documentNumber) continue;
          var value = types[rowIndex] ? trim(types[rowIndex].value) : '';
          if (value) return value;
        }
      } catch (error) {}
    }
    return 'documento';
  }

  function sanitizeFilenamePart(value, fallback, lowercase) {
    var sanitized = trim(value);
    if (lowercase) sanitized = sanitized.toLowerCase();
    try {
      sanitized = sanitized.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
    } catch (error) {}
    sanitized = sanitized.replace(/[^a-z0-9]+/gi, '-').replace(/^-+|-+$/g, '');
    return sanitized || fallback;
  }

  function pad(number) {
    return number < 10 ? '0' + number : String(number);
  }

  function localTimestamp(date) {
    return String(date.getFullYear()) + pad(date.getMonth() + 1) + pad(date.getDate()) +
      '_' + pad(date.getHours()) + pad(date.getMinutes()) + pad(date.getSeconds());
  }

  function createUploadId() {
    try {
      if (w.crypto && typeof w.crypto.randomUUID === 'function') return w.crypto.randomUUID();
    } catch (error) {}
    try {
      if (w.crypto && typeof w.crypto.getRandomValues === 'function') {
        var values = new Uint32Array(4);
        w.crypto.getRandomValues(values);
        return Array.prototype.map.call(values, function (value) {
          return ('00000000' + value.toString(16)).slice(-8);
        }).join('');
      }
    } catch (error) {}
    return 'pe-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2) +
      '-' + Math.random().toString(36).slice(2);
  }

  function createOutboxItem(blob) {
    var sendId = d.getElementById('send_id');
    var rawDocumentNumber = sendId ? trim(sendId.value) : '';
    // The Worker rejects empty document metadata (400 invalid_metadata), so a
    // missing/empty #send_id maps to the documented nonempty fallback. The
    // existing filename fallbacks and the local photo save are unchanged.
    var documentNumber = rawDocumentNumber || 'sin-documento';
    var documentType = findDocumentType(rawDocumentNumber);
    var recordedAt = new Date();
    var filename = sanitizeFilenamePart(documentType, 'documento', true) + '-' +
      sanitizeFilenamePart(rawDocumentNumber, 'sin-numero', false) + '-' +
      localTimestamp(recordedAt) + '.webm';

    return {
      upload_id: createUploadId(),
      blob: blob,
      mimeType: blob.type || 'video/webm',
      filename: filename,
      document_type: documentType,
      document_number: documentNumber,
      recorded_at: recordedAt.toISOString(),
      created_at: recordedAt.toISOString(),
      attempts: 0,
      building_id: config.buildingId
    };
  }

  function normalizePhotoCanvas() {
    var canvas = d.getElementById('cam_congelada');
    if (!canvas || canvas.width <= PHOTO_WIDTH || canvas.height <= PHOTO_HEIGHT) return;
    if (Math.abs(canvas.width / canvas.height - 16 / 9) > 0.01) return;
    if (typeof d.createElement !== 'function') return;
    var temporary = d.createElement('canvas');
    temporary.width = PHOTO_WIDTH;
    temporary.height = PHOTO_HEIGHT;
    var temporaryContext = temporary.getContext('2d');
    if (!temporaryContext) return;
    temporaryContext.drawImage(
      canvas,
      0, 0, canvas.width, canvas.height,
      0, 0, PHOTO_WIDTH, PHOTO_HEIGHT
    );
    var context = canvas.getContext('2d');
    if (!context) return;
    // Preserve the existing save_photo/PHP path: only the frozen canvas is
    // resized before its original toBlob/compression logic runs. The context
    // and temporary copy are validated before this destructive resize.
    canvas.width = PHOTO_WIDTH;
    canvas.height = PHOTO_HEIGHT;
    context.drawImage(temporary, 0, 0);
  }

  function installPreviewWrapper() {
    if (typeof w.preview_snapshot !== 'function' || w.preview_snapshot[PREVIEW_WRAPPER_PROPERTY]) return;
    var originalPreview = w.preview_snapshot;
    function wrappedPreviewSnapshot() {
      var result = originalPreview.apply(this, arguments);
      try {
        normalizePhotoCanvas();
      } catch (error) {}
      return result;
    }
    wrappedPreviewSnapshot[PREVIEW_WRAPPER_PROPERTY] = true;
    w.preview_snapshot = wrappedPreviewSnapshot;
  }

  function installSaveWrapper() {
    if (typeof w.save_photo !== 'function' || w.save_photo[WRAPPER_PROPERTY]) return;
    var originalSave = w.save_photo;

    function wrappedSavePhoto() {
      var receiver = this;
      var args = arguments;
      if (savePending) return;
      var record = activeRecord;
      if (!record || !record.recorder || record.finalizing) {
        return originalSave.apply(receiver, args);
      }

      savePending = true;
      var called = false;
      function callOriginal() {
        if (called) return;
        called = true;
        try {
          return originalSave.apply(receiver, args);
        } finally {
          savePending = false;
        }
      }

      withTimeout(finalizeRecord(record), null, config.finalizationTimeoutMs).then(function (blob) {
        restartAfterFinalize(record);
        if (!blob) return null;
        var item = createOutboxItem(blob);
        return withTimeout(storeItem(item), false, config.storageTimeoutMs).then(function () {
          return item;
        }, function () {
          return item;
        });
      }).then(function (item) {
        // Queue one upload after storage settles or times out. The original
        // save is deliberately not held for network completion, and the
        // direct upload runs even if the outbox put failed.
        if (item) enqueueRecordUpload(item, false);
        callOriginal();
      }, function () {
        callOriginal();
      });
    }

    wrappedSavePhoto[WRAPPER_PROPERTY] = true;
    w.save_photo = wrappedSavePhoto;
  }

  video.addEventListener('playing', handleStream);
  video.addEventListener('loadedmetadata', handleStream);
  w.addEventListener('online', resumePending);
  installPreviewWrapper();
  installSaveWrapper();
  resumePending();
  if (video.srcObject && video.readyState >= 2) handleStream();
})(window, document);
