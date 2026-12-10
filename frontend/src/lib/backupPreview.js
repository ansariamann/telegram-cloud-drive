import { hashFileSha256 } from './sha256.js';
import { vaultFetch } from './apiClient.js';

export const DEFAULT_EXCLUDE_RULES = {
  systemFiles: true,   // .DS_Store, Thumbs.db, desktop.ini, ._*
  tempFiles: true,     // *.tmp, *.part, *.crdownload, ~$*
  devDirs: true,       // .git/, node_modules/
};

const SYSTEM_EXACT = new Set(['.ds_store', 'thumbs.db', 'desktop.ini', '.spotlight-v100', '.trashes']);

export function evaluateExclusion(relativePath, filename, rules = DEFAULT_EXCLUDE_RULES) {
  const norm = (relativePath || filename || '').replace(/\\/g, '/');
  const segments = norm.split('/').filter(Boolean);
  const base = (filename || segments[segments.length - 1] || '').toLowerCase();

  if (rules.devDirs) {
    for (const seg of segments.slice(0, -1)) {
      const lowerSeg = seg.toLowerCase();
      if (lowerSeg === '.git' || lowerSeg === 'node_modules') {
        return { excluded: true, reason: `Excluded directory (${seg}/)` };
      }
    }
  }

  if (rules.systemFiles) {
    if (SYSTEM_EXACT.has(base) || base.startsWith('._')) {
      return { excluded: true, reason: 'Excluded system metadata file' };
    }
  }

  if (rules.tempFiles) {
    if (
      base.endsWith('.tmp') ||
      base.endsWith('.part') ||
      base.endsWith('.crdownload') ||
      base.startsWith('~$')
    ) {
      return { excluded: true, reason: 'Excluded temporary file' };
    }
  }

  return { excluded: false, reason: null };
}

export function evaluateBlocked(file) {
  if (!file) return { blocked: true, reason: 'Missing file entry' };
  if (!file.name || !file.name.trim()) return { blocked: true, reason: 'Invalid empty filename' };
  if (file.size === 0) {
    return { blocked: true, reason: 'Empty file (0 bytes) is rejected by Telegram' };
  }
  return { blocked: false, reason: null };
}

export async function scanFolderForBackupPreview(
  rawItems,
  targetFolderId,
  { excludeRules = DEFAULT_EXCLUDE_RULES, onProgress, signal } = {},
) {
  const fileItems = (rawItems || []).filter((it) => it && it.file !== null);
  const emptyDirs = (rawItems || []).filter((it) => it && it.file === null);

  const totalFiles = fileItems.length;
  const totalBytes = fileItems.reduce((sum, it) => sum + (it.file?.size || 0), 0);
  let scannedBytes = 0;

  const preparedPayload = [];
  const itemByRelPath = [];

  for (let i = 0; i < fileItems.length; i++) {
    if (signal?.aborted) {
      const err = new Error('Scan cancelled');
      err.name = 'AbortError';
      throw err;
    }

    const it = fileItems[i];
    const relPath = (it.relativePath || it.file.webkitRelativePath || it.file.name).replace(/\\/g, '/');
    const filename = it.file.name;
    const size = it.file.size;

    const blockCheck = evaluateBlocked(it.file);
    const excludeCheck = blockCheck.blocked
      ? { excluded: false, reason: null }
      : evaluateExclusion(relPath, filename, excludeRules);

    let sha256 = it.sha256 || null;
    let blocked = blockCheck.blocked;
    let blockReason = blockCheck.reason;

    if (!blocked && !excludeCheck.excluded && !sha256) {
      onProgress?.({
        index: i + 1,
        totalFiles,
        scannedBytes,
        totalBytes,
        currentPath: relPath,
      });
      try {
        sha256 = await hashFileSha256(it.file, {
          signal,
          onProgress: (done) => {
            onProgress?.({
              index: i + 1,
              totalFiles,
              scannedBytes: scannedBytes + done,
              totalBytes,
              currentPath: relPath,
            });
          },
        });
      } catch (err) {
        if (err?.name === 'AbortError') throw err;
        blocked = true;
        blockReason = 'File could not be read from disk';
      }
    }

    scannedBytes += size;
    onProgress?.({
      index: i + 1,
      totalFiles,
      scannedBytes,
      totalBytes,
      currentPath: relPath,
    });

    preparedPayload.push({
      relativePath: relPath,
      filename,
      size,
      sha256,
      excluded: excludeCheck.excluded,
      excludeReason: excludeCheck.reason,
      blocked,
      blockReason,
    });

    itemByRelPath.push({
      file: it.file,
      relativePath: relPath,
      handle: it.handle || null,
      sha256,
    });
  }

  const res = await vaultFetch('/api/backup/preview', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    signal,
    body: JSON.stringify({
      targetFolderId: targetFolderId ?? null,
      files: preparedPayload,
    }),
  });

  if (res.status === 401) {
    const err = new Error('Vault locked — unlock before backing up');
    err.status = 401;
    err.code = 'VAULT_LOCKED';
    throw err;
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(text || `Backup preview failed (${res.status})`);
  }

  const data = await res.json();
  const mergedItems = (data.items || []).map((serverItem, idx) => ({
    ...serverItem,
    file: itemByRelPath[idx]?.file || null,
    handle: itemByRelPath[idx]?.handle || null,
    sha256: serverItem.sha256 || itemByRelPath[idx]?.sha256 || null,
  }));

  return {
    targetFolderPath: data.targetFolderPath || '/',
    summary: data.summary,
    items: mergedItems,
    emptyDirs,
  };
}
