/**
 * Folder traversal utilities for recursive directory upload.
 *
 * Handles two input modes:
 *   1. webkitdirectory file input  → files carry `webkitRelativePath`
 *   2. Drag-and-drop               → `DataTransferItem.webkitGetAsEntry()`
 *
 * Both converge on the same tree-building and server folder-creation logic.
 */

import { vaultFetch } from '@/lib/vault-client';

// ─── Read directory entries recursively (drag & drop) ────────────────────────

/**
 * Given the DataTransferItemList from a drop event, recursively reads
 * every file inside any dropped directories.
 *
 * @param {DataTransferItemList} items
 * @returns {Promise<{file: File, relativePath: string}[]>}
 */
export async function readDroppedItems(items) {
  const entries = [];
  for (let i = 0; i < items.length; i++) {
    const entry = items[i].webkitGetAsEntry?.();
    if (entry) entries.push(entry);
  }

  const result = [];
  await Promise.all(entries.map((entry) => traverseEntry(entry, '', result)));
  return result;
}

/**
 * @param {FileSystemEntry} entry
 * @param {string} pathPrefix  e.g. "photos/" (always trailing slash, or empty for root)
 * @param {{file: File, relativePath: string}[]} out
 */
async function traverseEntry(entry, pathPrefix, out) {
  if (entry.isFile) {
    const file = await fileEntryToFile(entry);
    out.push({ file, relativePath: pathPrefix + file.name });
  } else if (entry.isDirectory) {
    const dirPath = pathPrefix + entry.name + '/';
    const children = await readAllDirectoryEntries(entry);
    // If directory is empty we still want to record it so the folder gets created
    if (children.length === 0) {
      out.push({ file: null, relativePath: dirPath });
    }
    await Promise.all(children.map((child) => traverseEntry(child, dirPath, out)));
  }
}

function fileEntryToFile(fileEntry) {
  return new Promise((resolve, reject) => {
    fileEntry.file(resolve, reject);
  });
}

/**
 * DirectoryReader.readEntries() returns at most ~100 entries per call.
 * We must loop until it returns an empty array.
 */
function readAllDirectoryEntries(dirEntry) {
  return new Promise((resolve, reject) => {
    const reader = dirEntry.createReader();
    const all = [];
    (function readBatch() {
      reader.readEntries((entries) => {
        if (entries.length === 0) {
          resolve(all);
        } else {
          all.push(...entries);
          readBatch();
        }
      }, reject);
    })();
  });
}

// ─── Check whether a drop contains any directories ──────────────────────────

/**
 * Returns true if any item in the DataTransferItemList is a directory.
 * @param {DataTransferItemList} items
 */
export function hasDirectoryEntry(items) {
  for (let i = 0; i < items.length; i++) {
    const entry = items[i].webkitGetAsEntry?.();
    if (entry?.isDirectory) return true;
  }
  return false;
}

// ─── Convert webkitRelativePath file list to our common format ──────────────

/**
 * Converts a FileList from an `<input webkitdirectory>` into our common format.
 * @param {File[]} files
 * @returns {{file: File, relativePath: string}[]}
 */
export function filesFromWebkitDirectory(files) {
  return files.map((f) => ({
    file: f,
    // webkitRelativePath looks like "folder/subfolder/file.txt"
    relativePath: f.webkitRelativePath || f.name,
  }));
}

// ─── Tree building ──────────────────────────────────────────────────────────

/**
 * @typedef {Object} FolderNode
 * @property {string} name
 * @property {Map<string, FolderNode>} children
 * @property {{file: File, relativePath: string}[]} files
 */

/**
 * Builds a tree of folders from the flat list of relative paths.
 * @param {{file: File|null, relativePath: string}[]} items
 * @returns {FolderNode}  Root node (unnamed) whose children are the top-level dropped folders
 */
export function buildFolderTree(items) {
  /** @type {FolderNode} */
  const root = { name: '', children: new Map(), files: [] };

  for (const item of items) {
    const parts = item.relativePath.split('/').filter(Boolean);

    // It's a directory-only marker (empty folder)
    if (item.file === null) {
      let node = root;
      for (const part of parts) {
        if (!node.children.has(part)) {
          node.children.set(part, { name: part, children: new Map(), files: [] });
        }
        node = node.children.get(part);
      }
      continue;
    }

    // It's a file. Everything except the last segment is a folder path.
    let node = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const part = parts[i];
      if (!node.children.has(part)) {
        node.children.set(part, { name: part, children: new Map(), files: [] });
      }
      node = node.children.get(part);
    }
    node.files.push(item);
  }

  return root;
}

// ─── Create folders on the server and build a path→folderId map ─────────────

/**
 * Walks the folder tree top-down, creating each folder via POST /api/folders,
 * and returns a Map from relative directory path → server folder ID.
 *
 * @param {FolderNode} tree            The tree built by buildFolderTree()
 * @param {string|null} parentFolderId The current folder the user is in (null = root)
 * @returns {Promise<Map<string, string>>}  Map<relativeDirPath, folderId>
 */
export async function createServerFolders(tree, parentFolderId) {
  /** @type {Map<string, string>} */
  const pathToId = new Map();

  // Path "" (root of the drop) maps to the current folder
  pathToId.set('', parentFolderId);

  // Fetch existing folders for a parent so we can reuse them
  async function getExistingFolders(parentId) {
    try {
      const param = parentId ?? 'root';
      const res = await vaultFetch(`/api/folders?parent_id=${param}`);
      if (!res.ok) return new Map();
      const data = await res.json();
      const map = new Map();
      for (const f of data.folders) {
        map.set(f.name.toLowerCase(), f.id);
      }
      return map;
    } catch {
      return new Map();
    }
  }

  // BFS to create folders level by level
  const queue = [{ node: tree, parentPath: '' }];

  while (queue.length > 0) {
    // Process all nodes at the same parent level together to batch the existing-folder lookup
    const batch = [];
    // Group by parentPath for efficient lookups
    const byParent = new Map();

    for (const item of queue) {
      for (const [, child] of item.node.children) {
        const childPath = item.parentPath ? `${item.parentPath}${child.name}/` : `${child.name}/`;
        const parentId = pathToId.get(item.parentPath) ?? null;
        if (!byParent.has(item.parentPath)) {
          byParent.set(item.parentPath, []);
        }
        byParent.get(item.parentPath).push({ child, childPath, parentId });
      }
    }

    queue.length = 0;

    for (const [, entries] of byParent) {
      if (entries.length === 0) continue;
      const parentId = entries[0].parentId;
      const existing = await getExistingFolders(parentId);

      for (const { child, childPath, parentId: pid } of entries) {
        // Reuse existing folder if one with the same name exists
        let folderId = existing.get(child.name.toLowerCase());

        if (!folderId) {
          // Create the folder
          try {
            const res = await vaultFetch('/api/folders', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ name: child.name, parent_id: pid }),
            });
            if (res.ok) {
              const data = await res.json();
              folderId = data.id ?? data.folder?.id;
            } else {
              // Might be a duplicate race — try to find it
              const retryExisting = await getExistingFolders(pid);
              folderId = retryExisting.get(child.name.toLowerCase()) ?? null;
            }
          } catch {
            // Best effort — skip this folder
          }
        }

        if (folderId) {
          pathToId.set(childPath, folderId);
          // Queue this child's children only if folder exists/was created
          queue.push({ node: child, parentPath: childPath });
        }
      }
    }
  }

  return pathToId;
}

// ─── High-level: prepare folder upload ──────────────────────────────────────

/**
 * Given the list of files with relative paths, creates all necessary folders
 * on the server and returns an array of { file, folderId } ready for upload.
 *
 * @param {{file: File|null, relativePath: string}[]} items
 * @param {string|null} currentFolderId
 * @returns {Promise<{file: File, folderId: string|null}[]>}
 */
export async function prepareFolderUpload(items, currentFolderId) {
  const tree = buildFolderTree(items);
  const pathToId = await createServerFolders(tree, currentFolderId);

  const result = [];
  for (const item of items) {
    // Skip directory-only markers
    if (item.file === null) continue;

    // Get the parent directory path for this file
    const parts = item.relativePath.split('/').filter(Boolean);
    parts.pop(); // remove filename
    const dirPath = parts.length > 0 ? parts.join('/') + '/' : '';

    const folderId = pathToId.get(dirPath) ?? currentFolderId;
    result.push({
      file: item.file,
      folderId,
      relativePath: item.relativePath,
      originalPath: item.relativePath,
      sha256: item.sha256 || null,
      handle: item.handle || null,
    });
  }

  return result;
}

