import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast as sonnerToast } from 'sonner';
import {
  CHUNK_SIZE,
  createUploadCheckpoint,
  uploadFile,
} from '@/lib/upload';
import {
  MAX_AUTOMATIC_UPLOAD_RETRIES,
  createUploadQueue,
  getRetryableUploads,
  isPermanentUploadFailure,
  waitForUploadRetry,
} from '@/lib/uploadPolicy';
import { hashFileSha256 } from '@/lib/sha256';
import { vaultFetch } from '@/lib/apiClient';
import { getFileHandle, removeFileHandle, saveFileHandle } from '@/lib/handleStore';

const UPLOAD_CONCURRENCY = 3;
const MAX_RATE_LIMIT_RETRIES = 6;
const QUEUE_SNAPSHOT_KEY = 'amanvault:queue_snapshot:v1';

const UploadContext = createContext(null);

function generateId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
}

function handleKeyFor(folderId, originalPath, filename, size) {
  return `${folderId ?? 'root'}::${originalPath || filename}::${size}`;
}

export function UploadProvider({ children }) {
  const qc = useQueryClient();
  const [uploads, setUploads] = useState([]);
  const uploadsRef = useRef([]);
  uploadsRef.current = uploads;

  const [vaultLocked, setVaultLocked] = useState(false);
  const vaultLockedRef = useRef(false);

  const [uploadQueue] = useState(() => createUploadQueue(UPLOAD_CONCURRENCY));
  const [speedBps, setSpeedBps] = useState(0);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const speedSamplesRef = useRef([]); // { ts, bytes }[]
  const lastLoadedByIdRef = useRef(new Map()); // id -> last recorded bytes

  const updateItem = useCallback((id, changes) => {
    setUploads((rows) =>
      rows.map((row) => (row.id === id ? { ...row, ...(typeof changes === 'function' ? changes(row) : changes) } : row)),
    );
  }, []);

  const recordSpeedDelta = useCallback((id, newLoaded) => {
    const prev = lastLoadedByIdRef.current.get(id);
    if (prev === undefined) {
      lastLoadedByIdRef.current.set(id, newLoaded);
      return;
    }
    const delta = newLoaded - prev;
    lastLoadedByIdRef.current.set(id, Math.max(prev, newLoaded));
    if (delta > 0) {
      const now = Date.now();
      speedSamplesRef.current.push({ ts: now, bytes: delta });
    }
  }, []);

  // Persist snapshot of incomplete uploads for reload recovery
  useEffect(() => {
    try {
      const snapshot = uploads
        .filter((u) => u.status !== 'verified' && u.status !== 'file_rejected')
        .map((u) => ({
          id: u.id,
          uploadId: u.checkpoint?.uploadId || u.uploadId || null,
          filename: u.filename,
          size: u.size,
          lastModified: u.file?.lastModified ?? u.lastModified ?? 0,
          folderId: u.folderId ?? null,
          folderLabel: u.folderLabel || '/',
          originalPath: u.originalPath || u.filename,
          sha256: u.sha256 || null,
          confirmedBytes: u.checkpoint?.confirmedBytes ?? u.serverConfirmedBytes ?? 0,
          totalParts: u.totalParts || Math.max(1, Math.ceil((u.size || 1) / CHUNK_SIZE)),
        }));
      if (snapshot.length > 0) {
        localStorage.setItem(QUEUE_SNAPSHOT_KEY, JSON.stringify(snapshot));
      } else {
        localStorage.removeItem(QUEUE_SNAPSHOT_KEY);
      }
    } catch {
      // ignore storage quota errors
    }
  }, [uploads]);

  // 1-second tick for live transfer speed & rate-limit countdowns
  useEffect(() => {
    const hasLiveWork = uploads.some(
      (u) => u.status === 'active' || u.status === 'retrying' || u.status === 'rate_limited',
    );
    if (!hasLiveWork) {
      setSpeedBps(0);
      return;
    }
    const timer = window.setInterval(() => {
      const now = Date.now();
      setNowMs(now);
      const cutoff = now - 4000;
      speedSamplesRef.current = speedSamplesRef.current.filter((s) => s.ts >= cutoff);
      const sum = speedSamplesRef.current.reduce((acc, s) => acc + s.bytes, 0);
      setSpeedBps(sum / 4);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [uploads]);

  const pauseForVaultLock = useCallback(() => {
    vaultLockedRef.current = true;
    setVaultLocked(true);
    uploadQueue.pause();
    setSpeedBps(0);
    speedSamplesRef.current = [];

    setUploads((rows) =>
      rows.map((row) => {
        if (row.status === 'verified' || row.status === 'file_rejected' || row.status === 'failed' || row.status === 'needs_file') {
          return row;
        }
        if (row.controller) {
          row.controller._pauseReason = 'VAULT_LOCKED';
          row.controller.abort();
        }
        const confirmedCount = row.checkpoint?.parts?.filter(Boolean).length ?? 0;
        const totalParts = row.totalParts || row.checkpoint?.parts?.length || 1;
        return {
          ...row,
          controller: new AbortController(),
          status: 'vault_locked',
          errorCategory: 'vault_locked',
          retryAt: null,
          error: confirmedCount > 0
            ? `Vault locked — will resume after unlock (${confirmedCount}/${totalParts} parts confirmed)`
            : 'Vault locked — unlock to resume upload',
        };
      }),
    );
  }, [uploadQueue]);

  const scheduleUpload = useCallback((itemOrId) => {
    const itemId = typeof itemOrId === 'string' ? itemOrId : itemOrId.id;
    const item = uploadsRef.current.find((r) => r.id === itemId) || (typeof itemOrId === 'object' ? itemOrId : null);
    if (!item || !item.file) return;
    if (uploadQueue.has(itemId)) return;

    const controller = item.controller?.signal?.aborted ? new AbortController() : (item.controller || new AbortController());
    const checkpoint = item.checkpoint || createUploadCheckpoint(item.file, item.folderId);

    // Seed baseline so resuming from confirmedBytes doesn't create a speed spike
    lastLoadedByIdRef.current.set(itemId, checkpoint.confirmedBytes);

    updateItem(itemId, {
      controller,
      checkpoint,
      status: vaultLockedRef.current ? 'vault_locked' : 'queued',
      error: vaultLockedRef.current ? 'Vault locked — waiting to resume' : undefined,
      errorCategory: vaultLockedRef.current ? 'vault_locked' : undefined,
      retryAt: null,
      permanent: false,
    });

    return uploadQueue.enqueue(itemId, async () => {
      let transientAttempts = 0;
      let rateLimitAttempts = 0;

      for (;;) {
        const current = uploadsRef.current.find((r) => r.id === itemId) || item;
        const activeController = current.controller || controller;
        if (activeController.signal.aborted || vaultLockedRef.current) {
          return;
        }

        updateItem(itemId, {
          status: 'active',
          error: undefined,
          errorCategory: undefined,
          retryAt: null,
        });

        try {
          let sha256 = current.sha256;
          if (!sha256 && current.file.size > 0) {
            updateItem(itemId, {
              progress: {
                loaded: checkpoint.confirmedBytes,
                total: current.file.size,
                partIndex: 0,
                totalParts: checkpoint.parts.length,
                phase: 'hashing',
                confirmedParts: checkpoint.parts.filter(Boolean).length,
              },
            });
            sha256 = await hashFileSha256(current.file, { signal: activeController.signal });
            updateItem(itemId, { sha256 });
          }

          const savedFile = await uploadFile(
            current.file,
            (progress) => {
              if (progress?.loaded !== undefined && progress.phase === 'uploading') {
                recordSpeedDelta(itemId, progress.loaded);
              }
              updateItem(itemId, { progress });
            },
            current.folderId,
            activeController.signal,
            checkpoint,
            '/api',
            {
              useServerSession: true,
              verifyFolder: true,
              confirmSavedFromServer: true,
              sha256,
              originalPath: current.originalPath || current.file.webkitRelativePath || current.file.name,
              onSessionId: (uploadId) => updateItem(itemId, { uploadId }),
            },
          );

          await removeFileHandle(handleKeyFor(current.folderId, current.originalPath, current.filename, current.size));
          lastLoadedByIdRef.current.delete(itemId);
          updateItem(itemId, {
            status: 'verified',
            verifiedFile: savedFile,
            error: undefined,
            errorCategory: undefined,
            retryAt: null,
            progress: {
              loaded: current.file.size,
              total: current.file.size,
              partIndex: checkpoint.parts.length,
              totalParts: checkpoint.parts.length,
              phase: 'verified',
              confirmedParts: checkpoint.parts.length,
            },
          });
          sonnerToast.success(`Verified ${current.file.name}`);
          qc.invalidateQueries({ queryKey: ['files'] });
          qc.invalidateQueries({ queryKey: ['folders'] });
          return;
        } catch (err) {
          if (activeController._pauseReason === 'VAULT_LOCKED' || err?.code === 'VAULT_LOCKED' || err?.status === 401) {
            pauseForVaultLock();
            return;
          }
          if (activeController.signal.aborted || err?.name === 'AbortError') {
            return;
          }

          const message = err instanceof Error ? err.message : 'Upload failed';

          if (err?.code === 'RATE_LIMITED' || err?.status === 429) {
            const delaySec = Math.max(1, Number(err?.retryAfterSeconds) || 5);
            if (rateLimitAttempts >= MAX_RATE_LIMIT_RETRIES) {
              updateItem(itemId, {
                status: 'rate_limited',
                errorCategory: 'rate_limited',
                permanent: false,
                retryAt: null,
                error: `${message} (paused after repeated rate limits — click Retry)`,
              });
              return;
            }
            rateLimitAttempts++;
            const retryAt = Date.now() + delaySec * 1000;
            updateItem(itemId, {
              status: 'rate_limited',
              errorCategory: 'rate_limited',
              permanent: false,
              retryAt,
              error: message,
            });
            setNowMs(Date.now());
            try {
              await waitForUploadRetry(delaySec * 1000, activeController.signal);
            } catch {
              if (activeController._pauseReason === 'VAULT_LOCKED') return;
              return;
            }
            continue;
          }

          if (isPermanentUploadFailure(err)) {
            updateItem(itemId, {
              status: 'file_rejected',
              errorCategory: 'file_rejected',
              permanent: true,
              retryAt: null,
              error: message,
            });
            sonnerToast.error(`${current.file.name}: ${message}`);
            return;
          }

          if (transientAttempts >= MAX_AUTOMATIC_UPLOAD_RETRIES) {
            updateItem(itemId, {
              status: 'failed',
              errorCategory: 'transient',
              permanent: false,
              retryAt: null,
              error: message,
            });
            sonnerToast.error(`${current.file.name}: ${message}`);
            return;
          }

          transientAttempts++;
          const retryDelayMs = 2000;
          updateItem(itemId, {
            status: 'retrying',
            errorCategory: 'transient',
            retryAt: Date.now() + retryDelayMs,
            error: message,
          });
          setNowMs(Date.now());
          try {
            await waitForUploadRetry(retryDelayMs, activeController.signal);
          } catch {
            return;
          }
        }
      }
    });
  }, [pauseForVaultLock, qc, recordSpeedDelta, updateItem, uploadQueue]);

  const notifyVaultUnlocked = useCallback(() => {
    vaultLockedRef.current = false;
    setVaultLocked(false);
    uploadQueue.resume();
    const lockedItems = uploadsRef.current.filter((u) => u.status === 'vault_locked' && u.file);
    for (const item of lockedItems) {
      scheduleUpload(item);
    }
  }, [scheduleUpload, uploadQueue]);

  // Recover incomplete upload sessions from server after full browser reload/reopen
  const syncIncompleteServerSessions = useCallback(async () => {
    try {
      const res = await vaultFetch('/api/uploads/active');
      if (res.status === 401) {
        pauseForVaultLock();
        return;
      }
      if (!res.ok) return;
      const data = await res.json();
      const serverSessions = data.sessions || [];
      if (serverSessions.length === 0) return;

      const existingUploadIds = new Set(
        uploadsRef.current.map((u) => u.uploadId || u.checkpoint?.uploadId).filter(Boolean),
      );
      const added = [];
      for (const s of serverSessions) {
        if (!s.uploadId || existingUploadIds.has(s.uploadId)) continue;
        const hKey = handleKeyFor(s.folder_id ?? null, s.original_path || s.filename, s.filename, s.size);
        const handle = await getFileHandle(hKey);
        let recoveredFile = null;
        if (handle && typeof handle.queryPermission === 'function') {
          try {
            const perm = await handle.queryPermission({ mode: 'read' });
            if (perm === 'granted') {
              recoveredFile = await handle.getFile();
            }
          } catch {
            // Will require user click to re-grant permission or pick file
          }
        }
        const totalParts = s.totalParts || Math.max(1, Math.ceil((s.size || 1) / CHUNK_SIZE));
        const checkpoint = recoveredFile ? createUploadCheckpoint(recoveredFile, s.folder_id ?? null) : null;
        if (checkpoint && Array.isArray(s.confirmedParts)) {
          checkpoint.setUploadId(s.uploadId);
          for (const p of s.confirmedParts) {
            if (Number.isInteger(p.index) && p.receipt) checkpoint.save(p.index, p.receipt);
          }
        }
        added.push({
          id: generateId(),
          uploadId: s.uploadId,
          file: recoveredFile,
          fileHandle: handle,
          filename: s.filename,
          size: s.size,
          folderId: s.folder_id ?? null,
          folderLabel: s.folder_id ? 'Target folder' : '/',
          originalPath: s.original_path || s.filename,
          sha256: s.sha256 || null,
          totalParts,
          serverConfirmedParts: s.confirmedParts?.length || 0,
          serverConfirmedBytes: s.confirmedBytes || 0,
          checkpoint,
          status: recoveredFile ? 'queued' : 'needs_file',
          progress: {
            loaded: s.confirmedBytes || 0,
            total: s.size,
            partIndex: s.confirmedParts?.length || 0,
            totalParts,
            phase: recoveredFile ? 'uploading' : 'paused',
            confirmedParts: s.confirmedParts?.length || 0,
          },
          controller: new AbortController(),
        });
      }
      if (added.length > 0) {
        setUploads((prev) => [...prev, ...added]);
        for (const item of added) {
          if (item.file && !vaultLockedRef.current) {
            scheduleUpload(item);
          }
        }
      }
    } catch {
      // ignore on offline/locked
    }
  }, [pauseForVaultLock, scheduleUpload]);

  const resumeWithFile = useCallback(async (itemId, file) => {
    const existing = uploadsRef.current.find((u) => u.id === itemId);
    if (!existing) return;
    if (file.size !== existing.size || file.name !== existing.filename) {
      sonnerToast.error(`Selected "${file.name}" (${file.size} bytes) does not match "${existing.filename}" (${existing.size} bytes)`);
      return;
    }
    const checkpoint = createUploadCheckpoint(file, existing.folderId);
    if (existing.uploadId) checkpoint.setUploadId(existing.uploadId);
    updateItem(itemId, {
      file,
      checkpoint,
      controller: new AbortController(),
      status: 'queued',
      error: undefined,
    });
    scheduleUpload({ ...existing, file, checkpoint, controller: new AbortController() });
  }, [scheduleUpload, updateItem]);

  const resumeFromHandle = useCallback(async (itemId) => {
    const existing = uploadsRef.current.find((u) => u.id === itemId);
    if (!existing?.fileHandle) return false;
    try {
      const perm = await existing.fileHandle.requestPermission({ mode: 'read' });
      if (perm !== 'granted') return false;
      const file = await existing.fileHandle.getFile();
      await resumeWithFile(itemId, file);
      return true;
    } catch {
      return false;
    }
  }, [resumeWithFile]);

  const startUpload = useCallback(async (filesToUpload, defaultFolderId = null, options = {}) => {
    const normalizedItems = (filesToUpload || []).map((item) => {
      if (item instanceof File) {
        return {
          file: item,
          folderId: defaultFolderId,
          folderLabel: options.folderLabel || '/',
          originalPath: item.webkitRelativePath || item.name,
          sha256: null,
          handle: null,
        };
      }
      return {
        file: item.file,
        folderId: item.folderId !== undefined ? item.folderId : defaultFolderId,
        folderLabel: item.folderLabel || options.folderLabel || '/',
        originalPath: item.originalPath || item.relativePath || item.file.webkitRelativePath || item.file.name,
        sha256: item.sha256 || null,
        handle: item.handle || null,
      };
    });

    if (normalizedItems.length === 0) return;

    const seen = new Set();
    const uniqueItems = [];
    const duplicates = [];
    const rejectedImmediate = [];

    for (const item of normalizedItems) {
      if (item.file.size === 0) {
        rejectedImmediate.push({
          ...item,
          error: 'Empty files (0 bytes) cannot be uploaded to Telegram',
        });
        continue;
      }
      const key = `${item.folderId || 'root'}\u0000${item.file.name}\u0000${item.file.size}`;
      if (seen.has(key)) {
        duplicates.push(item);
      } else {
        seen.add(key);
        const checkpoint = createUploadCheckpoint(item.file, item.folderId);
        if (item.handle) {
          saveFileHandle(handleKeyFor(item.folderId, item.originalPath, item.file.name, item.file.size), item.handle);
        }
        uniqueItems.push({ ...item, checkpoint });
      }
    }

    const recoverable = uniqueItems.filter((item) => item.checkpoint.parts.every(Boolean));
    const candidates = uniqueItems.filter((item) => !item.checkpoint.parts.every(Boolean));
    const nonDuplicates = [...recoverable];

    if (!options.skipDuplicateCheck && candidates.length > 0) {
      const byFolder = new Map();
      for (const item of candidates) {
        const fid = item.folderId || null;
        if (!byFolder.has(fid)) byFolder.set(fid, []);
        byFolder.get(fid).push(item);
      }

      for (const [folderId, folderCandidates] of byFolder.entries()) {
        try {
          const response = await vaultFetch('/api/upload-check', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              folder_id: folderId,
              files: folderCandidates.map((c) => ({ filename: c.file.name, size: c.file.size })),
            }),
          });
          if (response.status === 401) {
            pauseForVaultLock();
            nonDuplicates.push(...folderCandidates.map((c) => ({ ...c, lockedStart: true })));
            continue;
          }
          if (!response.ok) {
            throw new Error(`Duplicate check failed (${response.status})`);
          }
          const result = await response.json();
          const duplicateIndexes = new Set(result.duplicateIndexes || []);
          duplicates.push(...folderCandidates.filter((_, index) => duplicateIndexes.has(index)));
          nonDuplicates.push(...folderCandidates.filter((_, index) => !duplicateIndexes.has(index)));
        } catch (error) {
          const message = error instanceof Error ? error.message : 'Could not check for duplicates';
          nonDuplicates.push(...folderCandidates.map((item) => ({ ...item, transientError: message })));
        }
      }
    } else {
      nonDuplicates.push(...candidates);
    }

    if (duplicates.length > 0) {
      if (duplicates.length === 1) {
        sonnerToast.error(`"${duplicates[0].file.name}" already exists in its folder`);
      } else {
        sonnerToast.error(`${duplicates.length} duplicate files skipped`);
      }
    }

    const sortedItems = [...nonDuplicates].sort((a, b) => a.file.lastModified - b.file.lastModified);
    const items = [
      ...sortedItems.map((item) => ({
        id: generateId(),
        file: item.file,
        fileHandle: item.handle || null,
        filename: item.file.name,
        size: item.file.size,
        folderId: item.folderId ?? null,
        folderLabel: item.folderLabel || '/',
        originalPath: item.originalPath,
        sha256: item.sha256 || null,
        checkpoint: item.checkpoint,
        totalParts: item.checkpoint.parts.length,
        status: item.lockedStart ? 'vault_locked' : item.transientError ? 'failed' : 'queued',
        errorCategory: item.lockedStart ? 'vault_locked' : item.transientError ? 'transient' : undefined,
        error: item.lockedStart ? 'Vault locked — unlock to start' : item.transientError,
        permanent: false,
        progress: null,
        controller: new AbortController(),
      })),
      ...rejectedImmediate.map((item) => ({
        id: generateId(),
        file: item.file,
        filename: item.file.name,
        size: item.file.size,
        folderId: item.folderId ?? null,
        folderLabel: item.folderLabel || '/',
        originalPath: item.originalPath,
        sha256: item.sha256 || null,
        checkpoint: createUploadCheckpoint(item.file, item.folderId, false),
        totalParts: 1,
        status: 'file_rejected',
        errorCategory: 'file_rejected',
        permanent: true,
        error: item.error,
        progress: null,
        controller: new AbortController(),
      })),
    ];

    if (items.length === 0) return;

    setUploads((prev) => [...prev, ...items]);

    await Promise.all(
      items
        .filter((item) => item.status === 'queued')
        .map((item) => scheduleUpload(item)),
    );
  }, [pauseForVaultLock, scheduleUpload]);

  const cancelUpload = useCallback(async (item) => {
    item.controller?.abort();
    item.checkpoint?.clear();
    const uploadId = item.uploadId || item.checkpoint?.uploadId;
    if (uploadId) {
      vaultFetch(`/api/uploads/session/${encodeURIComponent(uploadId)}`, { method: 'DELETE' }).catch(() => {});
    }
    await removeFileHandle(handleKeyFor(item.folderId, item.originalPath, item.filename, item.size));
    lastLoadedByIdRef.current.delete(item.id);
    setUploads((rows) => rows.filter((row) => row.id !== item.id));
  }, []);

  const retryUpload = useCallback((item) => {
    if (isPermanentUploadFailure(item)) return;
    const freshController = new AbortController();
    updateItem(item.id, { controller: freshController, retryAt: null, error: undefined });
    scheduleUpload({ ...item, controller: freshController });
  }, [scheduleUpload, updateItem]);

  const retryAllFailed = useCallback(() => {
    const retryable = getRetryableUploads(uploadsRef.current);
    for (const item of retryable) {
      retryUpload(item);
    }
  }, [retryUpload]);

  const clearCompleted = useCallback(() => {
    setUploads((rows) => rows.filter((x) => x.status !== 'verified'));
  }, []);

  const queueStats = useMemo(() => {
    let totalBytes = 0;
    let uploadedBytes = 0;
    let activeCount = 0;
    let waitingCount = 0;
    let verifiedCount = 0;
    let lockedCount = 0;
    let rateLimitedCount = 0;
    let rejectedCount = 0;
    let failedCount = 0;

    for (const u of uploads) {
      if (u.status === 'file_rejected') {
        rejectedCount++;
        continue;
      }
      totalBytes += u.size || 0;
      if (u.status === 'verified') {
        verifiedCount++;
        uploadedBytes += u.size || 0;
      } else if (u.status === 'active') {
        activeCount++;
        const loaded = Math.max(u.checkpoint?.confirmedBytes || 0, u.progress?.loaded || 0);
        uploadedBytes += Math.min(u.size || 0, loaded);
      } else {
        if (u.status === 'queued') waitingCount++;
        else if (u.status === 'vault_locked') lockedCount++;
        else if (u.status === 'rate_limited') rateLimitedCount++;
        else if (u.status === 'failed') failedCount++;
        uploadedBytes += u.checkpoint?.confirmedBytes ?? u.serverConfirmedBytes ?? 0;
      }
    }

    const retryableCount = getRetryableUploads(uploads).length;
    return {
      totalBytes,
      uploadedBytes,
      activeCount,
      waitingCount,
      verifiedCount,
      lockedCount,
      rateLimitedCount,
      rejectedCount,
      failedCount,
      retryableCount,
    };
  }, [uploads]);

  const value = useMemo(() => ({
    uploads,
    vaultLocked,
    speedBps,
    nowMs,
    queueStats,
    startUpload,
    scheduleUpload,
    cancelUpload,
    retryUpload,
    retryAllFailed,
    clearCompleted,
    pauseForVaultLock,
    notifyVaultUnlocked,
    syncIncompleteServerSessions,
    resumeWithFile,
    resumeFromHandle,
  }), [
    uploads,
    vaultLocked,
    speedBps,
    nowMs,
    queueStats,
    startUpload,
    scheduleUpload,
    cancelUpload,
    retryUpload,
    retryAllFailed,
    clearCompleted,
    pauseForVaultLock,
    notifyVaultUnlocked,
    syncIncompleteServerSessions,
    resumeWithFile,
    resumeFromHandle,
  ]);

  return (
    <UploadContext.Provider value={value}>
      {children}
    </UploadContext.Provider>
  );
}

export function useUploadManager() {
  const ctx = useContext(UploadContext);
  if (!ctx) {
    throw new Error('useUploadManager must be used within an UploadProvider');
  }
  return ctx;
}
