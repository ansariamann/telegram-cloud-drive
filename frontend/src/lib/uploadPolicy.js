export const MAX_AUTOMATIC_UPLOAD_RETRIES = 1;

export function uploadIdentityKey(file) {
  return `${file.name}\u0000${file.size}`;
}

export function splitBatchDuplicates(files) {
  const seen = new Set();
  const unique = [];
  const duplicates = [];

  for (const file of files) {
    const key = uploadIdentityKey(file);
    if (seen.has(key)) duplicates.push(file);
    else {
      seen.add(key);
      unique.push(file);
    }
  }

  return { unique, duplicates };
}

export function isPermanentUploadFailure(errorOrItem) {
  if (!errorOrItem) return false;
  if (errorOrItem.permanent === true) return true;
  if (errorOrItem.status === "file_rejected") return true;
  if (errorOrItem.errorCategory === "file_rejected") return true;
  if (errorOrItem.code === "FILE_REJECTED" || errorOrItem.code === "DUPLICATE_FILE") return true;
  if (errorOrItem.name === "DuplicateFileError") return true;
  return false;
}

export function getRetryableUploads(uploads) {
  return (uploads || []).filter(
    (u) => !isPermanentUploadFailure(u) && (u.status === "failed" || u.status === "rate_limited"),
  );
}

export function waitForUploadRetry(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const error = new Error("Upload cancelled");
      error.name = "AbortError";
      reject(error);
      return;
    }

    const timer = globalThis.setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      globalThis.clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      const error = new Error("Upload cancelled");
      error.name = "AbortError";
      reject(error);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

// New batches and manual retries share the same worker limit, with pause support for vault locks.
export function createUploadQueue(concurrency) {
  const scheduled = new Set();
  const pending = [];
  let active = 0;
  let paused = false;

  function drain() {
    while (!paused && active < concurrency && pending.length > 0) {
      run(pending.shift());
    }
  }

  async function run({ id, task, resolve, reject }) {
    active++;
    try {
      resolve(await task());
    } catch (error) {
      reject(error);
    } finally {
      active--;
      scheduled.delete(id);
      drain();
    }
  }

  return {
    has: (id) => scheduled.has(id),
    pause: () => {
      paused = true;
    },
    resume: () => {
      paused = false;
      drain();
    },
    isPaused: () => paused,
    clearPending: () => {
      while (pending.length > 0) {
        const job = pending.shift();
        scheduled.delete(job.id);
        job.resolve();
      }
    },
    enqueue(id, task) {
      if (scheduled.has(id)) return;
      scheduled.add(id);
      return new Promise((resolve, reject) => {
        const job = { id, task, resolve, reject };
        if (!paused && active < concurrency) run(job);
        else pending.push(job);
      });
    },
  };
}
