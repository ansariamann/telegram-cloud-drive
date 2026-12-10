/**
 * Upload pipeline — handles chunked uploads to the Spring Boot backend with
 * progress tracking, persistent checkpoints, server session resume, error
 * classification (vault locked, rate limited, file rejected), and verification.
 */

export const CHUNK_SIZE = 19 * 1024 * 1024; // 19 MB
const UPLOAD_REQUEST_TIMEOUT_MS = 120_000;
const FINALIZE_REQUEST_TIMEOUT_MS = 60_000;

export class DuplicateFileError extends Error {
  constructor(message) {
    super(message);
    this.name = 'DuplicateFileError';
    this.code = 'DUPLICATE_FILE';
    this.status = 409;
    this.permanent = true;
    this.retryable = false;
  }
}

export class UploadHttpError extends Error {
  constructor({ status, code, message, retryAfterSeconds = null, retryable = true, permanent = false }) {
    super(message);
    this.name = 'UploadHttpError';
    this.status = status;
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
    this.retryable = retryable;
    this.permanent = permanent;
  }
}

function parseRetryAfter(headerValue, parsedBody) {
  if (typeof parsedBody?.retryAfterSeconds === 'number' && parsedBody.retryAfterSeconds > 0) {
    return Math.ceil(parsedBody.retryAfterSeconds);
  }
  if (typeof parsedBody?.retry_after === 'number' && parsedBody.retry_after > 0) {
    return Math.ceil(parsedBody.retry_after);
  }
  if (headerValue) {
    const asNumber = Number(headerValue);
    if (Number.isFinite(asNumber) && asNumber > 0) return Math.ceil(asNumber);
  }
  return null;
}

export function classifyHttpFailure(status, parsedBody, retryAfterHeader, fallbackMessage) {
  const bodyError = parsedBody?.error;
  const bodyMsg = parsedBody?.message || (typeof bodyError === 'string' && !/^[A-Z0-9_]+$/.test(bodyError) ? bodyError : null);

  if (status === 401 || bodyError === 'locked' || bodyError === 'VAULT_LOCKED') {
    return new UploadHttpError({
      status: 401,
      code: 'VAULT_LOCKED',
      message: 'Vault locked — unlock to resume from last confirmed part',
      retryable: false,
      permanent: false,
    });
  }

  if (status === 429 || bodyError === 'RATE_LIMITED') {
    const retryAfterSeconds = parseRetryAfter(retryAfterHeader, parsedBody) ?? 5;
    return new UploadHttpError({
      status: 429,
      code: 'RATE_LIMITED',
      message: bodyMsg || `Rate limited by server. Retrying in ${retryAfterSeconds}s`,
      retryAfterSeconds,
      retryable: true,
      permanent: false,
    });
  }

  if (status === 409 || bodyError === 'DUPLICATE_FILE') {
    return new DuplicateFileError(bodyMsg || 'File already exists in this folder');
  }

  if (
    status === 400 || status === 403 || status === 413 || status === 415 || status === 422 ||
    bodyError === 'FILE_REJECTED'
  ) {
    return new UploadHttpError({
      status,
      code: 'FILE_REJECTED',
      message: bodyMsg || fallbackMessage || `File rejected (HTTP ${status})`,
      retryable: false,
      permanent: true,
    });
  }

  return new UploadHttpError({
    status,
    code: 'TRANSIENT_ERROR',
    message: bodyMsg || fallbackMessage || `HTTP ${status}`,
    retryable: true,
    permanent: false,
  });
}

function getStorageTargets() {
  const targets = [];
  try {
    if (typeof globalThis.localStorage !== 'undefined') targets.push(globalThis.localStorage);
  } catch { /* ignore */ }
  try {
    if (typeof globalThis.sessionStorage !== 'undefined') targets.push(globalThis.sessionStorage);
  } catch { /* ignore */ }
  return targets;
}

// Keep confirmed parts with the tray entry and persistent storage across lock/unlock and reloads.
export function createUploadCheckpoint(file, folderId, persist = true) {
  const totalParts = Math.max(1, Math.ceil(file.size / CHUNK_SIZE));
  const parts = Array(totalParts).fill(null);
  const key = 'upload:v3:' + JSON.stringify([
    folderId ?? null, file.webkitRelativePath || file.name, file.size, file.lastModified,
  ]);
  let uploadId = null;

  function readStorage(storageKey) {
    for (const store of getStorageTargets()) {
      try {
        const val = store.getItem(storageKey);
        if (val !== null && val !== undefined) return val;
      } catch { /* ignore */ }
    }
    return null;
  }

  function writeStorage(storageKey, value) {
    for (const store of getStorageTargets()) {
      try {
        if (value) store.setItem(storageKey, value);
        else store.removeItem(storageKey);
      } catch { /* The in-memory checkpoint remains usable. */ }
    }
  }

  function save(index, receipt) {
    parts[index] = receipt;
    if (persist) {
      writeStorage(key + ':' + index, receipt);
    }
  }

  function setUploadId(id) {
    uploadId = id || null;
    if (persist) {
      writeStorage(key + ':uploadId', uploadId);
    }
  }

  if (persist) {
    try {
      uploadId = readStorage(key + ':uploadId');
      for (let i = 0; i < totalParts; i++) {
        parts[i] = readStorage(key + ':' + i);
      }
      // Older finalize checkpoints also record their destination.
      if (parts.every(part => !part)) {
        const legacyKey = `upload_finalize:v2:${file.name}:${file.size}:${file.lastModified}`;
        const rawLegacy = readStorage(legacyKey);
        const saved = rawLegacy ? JSON.parse(rawLegacy) : null;
        if (saved && (saved.folder_id ?? null) === (folderId ?? null)
            && saved.parts?.length === totalParts && saved.parts.every(p => typeof p.receipt === 'string')) {
          saved.parts.forEach((p, i) => save(i, p.receipt));
          writeStorage(legacyKey, null);
        }
      }
    } catch { /* The in-memory checkpoint remains usable. */ }
  }

  return {
    parts,
    save,
    get uploadId() {
      return uploadId;
    },
    setUploadId,
    clear: () => {
      parts.forEach((_, i) => save(i, null));
      setUploadId(null);
    },
    get confirmedBytes() {
      return parts.reduce((sum, receipt, i) =>
        sum + (receipt ? Math.min(CHUNK_SIZE, file.size - i * CHUNK_SIZE) : 0), 0);
    },
  };
}

function uploadChunkXHR(url, form, signal, onBytesSent, onBytesDone) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url);
    xhr.timeout = UPLOAD_REQUEST_TIMEOUT_MS;
    xhr.withCredentials = true;

    const abortHandler = () => xhr.abort();
    signal?.addEventListener('abort', abortHandler);

    let uploadComplete = false;
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onBytesSent(e.loaded, e.total);
    };
    xhr.upload.onload = () => {
      uploadComplete = true;
      onBytesDone();
    };

    xhr.onload = () => {
      signal?.removeEventListener('abort', abortHandler);
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          resolve(JSON.parse(xhr.responseText));
        } catch {
          reject(new Error('Invalid JSON response from server'));
        }
      } else {
        let parsed = null;
        let msg = `HTTP ${xhr.status}: ${xhr.statusText}`;
        try {
          parsed = JSON.parse(xhr.responseText);
          if (parsed?.message) msg = parsed.message;
          else if (parsed?.error) msg = parsed.error;
        } catch {
          if (xhr.responseText && xhr.responseText.length < 200) msg = xhr.responseText;
        }
        const retryHeader = typeof xhr.getResponseHeader === 'function'
          ? xhr.getResponseHeader('Retry-After')
          : null;
        reject(classifyHttpFailure(xhr.status, parsed, retryHeader, msg));
      }
    };

    xhr.onerror = () => {
      signal?.removeEventListener('abort', abortHandler);
      reject(new UploadHttpError({
        status: 0,
        code: 'TRANSIENT_ERROR',
        message: uploadComplete
          ? 'Network error while waiting for server processing'
          : 'Network error during upload',
        retryable: true,
        permanent: false,
      }));
    };

    xhr.ontimeout = () => {
      signal?.removeEventListener('abort', abortHandler);
      reject(new UploadHttpError({
        status: 408,
        code: 'TRANSIENT_ERROR',
        message: 'Upload timed out. Check your connection and retry.',
        retryable: true,
        permanent: false,
      }));
    };

    xhr.onabort = () => {
      signal?.removeEventListener('abort', abortHandler);
      const err = new Error('Upload cancelled');
      err.name = 'AbortError';
      reject(err);
    };

    xhr.send(form);
  });
}

async function uploadChunk(url, form, signal, partLabel, onBytesSent, onBytesDone) {
  if (signal?.aborted) {
    const err = new Error('Upload cancelled');
    err.name = 'AbortError';
    throw err;
  }
  try {
    return await uploadChunkXHR(url, form, signal, onBytesSent, onBytesDone);
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw error;
    if (error instanceof UploadHttpError || error instanceof DuplicateFileError) {
      if (error.code === 'VAULT_LOCKED' || error.code === 'RATE_LIMITED' || error.code === 'FILE_REJECTED') {
        throw error;
      }
      error.message = `${partLabel} failed: ${error.message}`;
      throw error;
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${partLabel} failed: ${message}`);
  }
}

// ─── Server Resumable Session Sync ───────────────────────────────────────────

async function syncServerSession(file, folderId, checkpoint, options, signal) {
  if (signal?.aborted) {
    const err = new Error('Upload cancelled');
    err.name = 'AbortError';
    throw err;
  }
  const res = await fetch('/api/uploads/session', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    credentials: 'include',
    signal,
    body: JSON.stringify({
      uploadId: checkpoint.uploadId || options?.uploadId || null,
      filename: file.name,
      size: file.size,
      lastModified: file.lastModified,
      folder_id: folderId ?? null,
      original_path: options?.originalPath || file.webkitRelativePath || null,
      sha256: options?.sha256 || null,
      mime: file.type || 'application/octet-stream',
      totalParts: checkpoint.parts.length,
      chunkSize: CHUNK_SIZE,
    }),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { /* ignore */ }
    throw classifyHttpFailure(res.status, parsed, res.headers?.get?.('Retry-After'), text || `Session sync failed (${res.status})`);
  }

  const data = await res.json();
  if (data.uploadId) {
    checkpoint.setUploadId(data.uploadId);
    options?.onSessionId?.(data.uploadId);
  }
  if (Array.isArray(data.confirmedParts)) {
    for (const p of data.confirmedParts) {
      if (Number.isInteger(p?.index) && p.index >= 0 && p.index < checkpoint.parts.length && typeof p.receipt === 'string' && p.receipt) {
        checkpoint.save(p.index, p.receipt);
      }
    }
  }
  return data;
}

// ─── Finalize ────────────────────────────────────────────────────────────────

async function finalizeUpload(url, data, signal) {
  if (signal?.aborted) {
    const err = new Error('Upload cancelled');
    err.name = 'AbortError';
    throw err;
  }
  const timeoutController = new AbortController();
  const timeout = globalThis.setTimeout(
    () => timeoutController.abort(new Error('Saving the upload timed out')),
    FINALIZE_REQUEST_TIMEOUT_MS,
  );
  const abortFinalize = () => timeoutController.abort(signal?.reason);
  signal?.addEventListener('abort', abortFinalize, { once: true });

  let fin;
  try {
    fin = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify(data),
      signal: timeoutController.signal,
    });
  } catch (error) {
    if (signal?.aborted) {
      const cancelled = new Error('Upload cancelled');
      cancelled.name = 'AbortError';
      throw cancelled;
    }
    if (timeoutController.signal.aborted) {
      throw new UploadHttpError({
        status: 408,
        code: 'TRANSIENT_ERROR',
        message: 'Saving the upload timed out. Retry to finish saving it.',
        retryable: true,
        permanent: false,
      });
    }
    throw error;
  } finally {
    globalThis.clearTimeout(timeout);
    signal?.removeEventListener('abort', abortFinalize);
  }

  if (!fin.ok) {
    const errText = await fin.text().catch(() => '');
    let parsed = null;
    try {
      parsed = JSON.parse(errText);
    } catch {
      // non-JSON
    }
    if (parsed?.error === 'UPLOAD_RECEIPT_INVALID') {
      const error = new Error(parsed.message || 'Upload receipt is invalid or expired');
      error.code = 'UPLOAD_RECEIPT_INVALID';
      error.invalidParts = parsed.invalidParts;
      throw error;
    }
    const retryHeader = fin.headers?.get?.('Retry-After');
    throw classifyHttpFailure(
      fin.status,
      parsed,
      retryHeader,
      `Finalize failed: ${fin.status}${errText ? ` — ${errText}` : ''}`,
    );
  }

  const result = await fin.json();
  return result.file;
}

function verifySavedFile(savedFile, file, folderId, options) {
  if (!savedFile || !savedFile.id) {
    throw new UploadHttpError({
      status: 500,
      code: 'TRANSIENT_ERROR',
      message: 'Server did not return a saved file record',
      retryable: true,
      permanent: false,
    });
  }
  const expectedFolder = folderId ?? null;
  if (options?.verifyFolder && (savedFile.folder_id ?? null) !== expectedFolder) {
    throw new UploadHttpError({
      status: 409,
      code: 'FILE_REJECTED',
      message: 'File was not saved in the target folder',
      retryable: false,
      permanent: true,
    });
  }
  if (options?.verifyFolder && savedFile.size_bytes !== undefined && Number(savedFile.size_bytes) !== file.size) {
    throw new UploadHttpError({
      status: 409,
      code: 'FILE_REJECTED',
      message: `Saved size (${savedFile.size_bytes}) does not match original (${file.size})`,
      retryable: false,
      permanent: true,
    });
  }
  if (options?.sha256 && savedFile.sha256 && savedFile.sha256.toLowerCase() !== options.sha256.toLowerCase()) {
    throw new UploadHttpError({
      status: 409,
      code: 'FILE_REJECTED',
      message: 'Saved SHA-256 hash does not match original file',
      retryable: false,
      permanent: true,
    });
  }
}

// ─── Main upload function ─────────────────────────────────────────────────────

export async function uploadFile(file, onProgress, folderId, signal,
    checkpoint = createUploadCheckpoint(file, folderId), apiBase = '/api', options = {}) {
  if (file.size === 0) {
    throw new UploadHttpError({
      status: 400,
      code: 'FILE_REJECTED',
      message: 'Empty files (0 bytes) cannot be uploaded',
      retryable: false,
      permanent: true,
    });
  }

  const { parts } = checkpoint;
  const totalParts = parts.length;

  if (apiBase === '/api' && options?.useServerSession) {
    const sessionData = await syncServerSession(file, folderId, checkpoint, options, signal);
    if (sessionData?.status === 'completed' && sessionData?.file) {
      verifySavedFile(sessionData.file, file, folderId, options);
      onProgress({ loaded: file.size, total: file.size, partIndex: totalParts, totalParts, phase: 'verifying' });
      checkpoint.clear();
      return sessionData.file;
    }
  }

  for (let pass = 0; ; pass++) {
    let baseLoaded = checkpoint.confirmedBytes;
    for (let i = 0; i < totalParts; i++) {
      if (signal?.aborted) throw new DOMException('Upload cancelled', 'AbortError');
      if (parts[i]) continue;

      const start = i * CHUNK_SIZE;
      const end = Math.min(start + CHUNK_SIZE, file.size);
      const chunkSize = end - start;
      const slice = file.slice(start, end);

      const form = new FormData();
      form.set('blob', slice, file.name);
      form.set('filename', file.name);
      form.set('mime', file.type || 'application/octet-stream');
      form.set('index', String(i));
      form.set('totalParts', String(totalParts));
      if (checkpoint.uploadId) {
        form.set('uploadId', checkpoint.uploadId);
      }

      const capturedBase = baseLoaded;
      onProgress({ loaded: baseLoaded, total: file.size, partIndex: i + 1, totalParts, phase: 'uploading', confirmedParts: parts.filter(Boolean).length });

      const data = await uploadChunk(
        `${apiBase}/upload-chunk`, form,
        signal,
        `Part ${i + 1}/${totalParts}`,
        (sent) => {
          onProgress({
            loaded: capturedBase + Math.min(sent, chunkSize),
            total: file.size,
            partIndex: i + 1,
            totalParts,
            phase: 'uploading',
            confirmedParts: parts.filter(Boolean).length,
          });
        },
        () => {
          onProgress({
            loaded: capturedBase + chunkSize,
            total: file.size,
            partIndex: i + 1,
            totalParts,
            phase: 'processing',
            confirmedParts: parts.filter(Boolean).length,
          });
        },
      );

      if (typeof data?.receipt !== 'string' || !data.receipt || data.index !== i || data.size !== chunkSize) {
        throw new Error(`Invalid confirmation for part ${i + 1}`);
      }
      checkpoint.save(i, data.receipt);
      baseLoaded += chunkSize;

      onProgress({
        loaded: baseLoaded,
        total: file.size,
        partIndex: i + 1,
        totalParts,
        phase: i + 1 === totalParts ? 'processing' : 'uploading',
        confirmedParts: parts.filter(Boolean).length,
      });
    }

    const finalizePayload = {
      filename: file.name,
      mime: file.type || 'application/octet-stream',
      size: file.size,
      parts: parts.map(receipt => ({ receipt })),
      folder_id: folderId ?? null,
    };
    if (checkpoint.uploadId) finalizePayload.uploadId = checkpoint.uploadId;
    if (options?.sha256) finalizePayload.sha256 = options.sha256;
    if (options?.originalPath || file.webkitRelativePath) {
      finalizePayload.original_path = options?.originalPath || file.webkitRelativePath;
    }

    onProgress({
      loaded: file.size,
      total: file.size,
      partIndex: totalParts,
      totalParts,
      phase: 'finalizing',
      confirmedParts: totalParts,
    });

    try {
      const result = await finalizeUpload(`${apiBase}/upload-finalize`, finalizePayload, signal);
      onProgress({
        loaded: file.size,
        total: file.size,
        partIndex: totalParts,
        totalParts,
        phase: 'verifying',
        confirmedParts: totalParts,
      });

      let verifiedFile = result;
      if (apiBase === '/api' && options?.confirmSavedFromServer && result?.id) {
        const checkRes = await fetch(`/api/files/${encodeURIComponent(result.id)}`, {
          credentials: 'include',
          signal,
        });
        if (!checkRes.ok) {
          throw classifyHttpFailure(checkRes.status, null, null, `Could not verify saved file (${checkRes.status})`);
        }
        verifiedFile = await checkRes.json();
      }

      verifySavedFile(verifiedFile, file, folderId, options);
      checkpoint.clear();
      return verifiedFile;
    } catch (error) {
      if (error.code !== 'UPLOAD_RECEIPT_INVALID') throw error;
      if (Array.isArray(error.invalidParts) && error.invalidParts.length
          && error.invalidParts.every(i => Number.isInteger(i) && i >= 0 && i < totalParts)) {
        error.invalidParts.forEach(i => checkpoint.save(i, null));
      } else {
        checkpoint.clear();
      }
      if (pass > 0) throw error;
    }
  }
}
