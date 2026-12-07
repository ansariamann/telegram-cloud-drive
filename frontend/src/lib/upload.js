/**
 * Upload pipeline — JS port of lib/upload.ts
 * Handles chunked uploads to the Spring Boot backend with progress tracking,
 * chunk caching in sessionStorage, and finalize recovery.
 */

const CHUNK_SIZE = 19 * 1024 * 1024; // 19 MB
const UPLOAD_REQUEST_TIMEOUT_MS = 120_000;
const FINALIZE_REQUEST_TIMEOUT_MS = 30_000;

export class DuplicateFileError extends Error {
  constructor(message) {
    super(message);
    this.name = 'DuplicateFileError';
  }
}

// Keep confirmed parts with the tray entry even if browser storage is unavailable.
export function createUploadCheckpoint(file, folderId, persist = true) {
  const totalParts = Math.max(1, Math.ceil(file.size / CHUNK_SIZE));
  const parts = Array(totalParts).fill(null);
  const key = 'upload:v3:' + JSON.stringify([
    folderId ?? null, file.webkitRelativePath || file.name, file.size, file.lastModified,
  ]);
  function save(index, receipt) {
    parts[index] = receipt;
    if (persist) {
      try {
        if (receipt) sessionStorage.setItem(key + ':' + index, receipt);
        else sessionStorage.removeItem(key + ':' + index);
      } catch { /* The in-memory checkpoint remains usable. */ }
    }
  }
  if (persist) {
    try {
      for (let i = 0; i < totalParts; i++) {
        parts[i] = sessionStorage.getItem(key + ':' + i);
      }
      // Older finalize checkpoints also record their destination.
      if (parts.every(part => !part)) {
        const legacyKey = `upload_finalize:v2:${file.name}:${file.size}:${file.lastModified}`;
        const saved = JSON.parse(sessionStorage.getItem(legacyKey));
        if (saved && (saved.folder_id ?? null) === (folderId ?? null)
            && saved.parts?.length === totalParts && saved.parts.every(p => typeof p.receipt === 'string')) {
          saved.parts.forEach((p, i) => save(i, p.receipt));
          sessionStorage.removeItem(legacyKey);
        }
      }
    } catch { /* The in-memory checkpoint remains usable. */ }
  }
  return {
    parts, save,
    clear: () => parts.forEach((_, i) => save(i, null)),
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
        let msg = `HTTP ${xhr.status}: ${xhr.statusText}`;
        try {
          const parsed = JSON.parse(xhr.responseText);
          if (parsed.error) msg = parsed.error;
        } catch {
          if (xhr.responseText && xhr.responseText.length < 200) msg = xhr.responseText;
        }
        reject(new Error(msg));
      }
    };

    xhr.onerror = () => {
      signal?.removeEventListener('abort', abortHandler);
      reject(new Error(uploadComplete
        ? 'Network error while waiting for server processing'
        : 'Network error during upload'));
    };

    xhr.ontimeout = () => {
      signal?.removeEventListener('abort', abortHandler);
      reject(new Error('Upload timed out. Check your connection and retry.'));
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
  if (signal?.aborted) throw new Error('Upload cancelled');
  try {
    return await uploadChunkXHR(url, form, signal, onBytesSent, onBytesDone);
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${partLabel} failed: ${message}`);
  }
}

// ─── Finalize ────────────────────────────────────────────────────────────────

async function finalizeUpload(url, data, signal) {
  if (signal?.aborted) throw new Error('Upload cancelled');
  const timeoutController = new AbortController();
  const timeout = window.setTimeout(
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
    if (timeoutController.signal.aborted) throw new Error('Saving the upload timed out. Retry to finish saving it.');
    throw error;
  } finally {
    window.clearTimeout(timeout);
    signal?.removeEventListener('abort', abortFinalize);
  }

  if (!fin.ok) {
    const errText = await fin.text().catch(() => '');
    let isDuplicate = fin.status === 409;
    let invalidReceipt = false;
    let invalidParts;
    let msg = `Finalize failed: ${fin.status}${errText ? ` — ${errText}` : ''}`;
    try {
      const parsed = JSON.parse(errText);
      if (parsed.error === 'DUPLICATE_FILE') {
        isDuplicate = true;
        msg = parsed.message || `File "${data.filename}" already exists in this folder`;
      } else if (parsed.error === 'UPLOAD_RECEIPT_INVALID') {
        invalidReceipt = true;
        invalidParts = parsed.invalidParts;
        msg = parsed.message || 'Upload receipt is invalid or expired';
      }
    } catch {
      // non-JSON
    }
    if (invalidReceipt) {
      const error = new Error(msg);
      error.code = 'UPLOAD_RECEIPT_INVALID';
      error.invalidParts = invalidParts;
      throw error;
    }
    if (isDuplicate) throw new DuplicateFileError(msg);
    throw new Error(msg);
  }

  const result = await fin.json();
  return result.file;
}

// ─── Main upload function ─────────────────────────────────────────────────────

export async function uploadFile(file, onProgress, folderId, signal,
    checkpoint = createUploadCheckpoint(file, folderId), apiBase = '/api') {
  const { parts } = checkpoint;
  const totalParts = parts.length;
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

      const capturedBase = baseLoaded;
      onProgress({ loaded: baseLoaded, total: file.size, partIndex: i + 1, totalParts, phase: 'uploading' });

      const data = await uploadChunk(
        `${apiBase}/upload-chunk`, form,
        signal,
        `Part ${i + 1}/${totalParts}`,
        (sent) => {
          onProgress({ loaded: capturedBase + Math.min(sent, chunkSize), total: file.size, partIndex: i + 1, totalParts, phase: 'uploading' });
        },
        () => {
          onProgress({ loaded: capturedBase + chunkSize, total: file.size, partIndex: i + 1, totalParts, phase: 'processing' });
        },
      );

      if (typeof data?.receipt !== 'string' || !data.receipt || data.index !== i || data.size !== chunkSize) {
        throw new Error(`Invalid confirmation for part ${i + 1}`);
      }
      checkpoint.save(i, data.receipt);
      baseLoaded += chunkSize;

      onProgress({ loaded: baseLoaded, total: file.size, partIndex: i + 1, totalParts, phase: i + 1 === totalParts ? 'processing' : 'uploading' });
    }

    const data = {
      filename: file.name,
      mime: file.type || 'application/octet-stream',
      size: file.size,
      parts: parts.map(receipt => ({ receipt })),
      folder_id: folderId ?? null,
    };
    onProgress({ loaded: file.size, total: file.size, partIndex: totalParts, totalParts, phase: 'finalizing' });
    try {
      const result = await finalizeUpload(`${apiBase}/upload-finalize`, data, signal);
      checkpoint.clear();
      return result;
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
