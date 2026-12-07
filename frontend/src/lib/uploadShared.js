import { createUploadCheckpoint, uploadFile } from './upload.js';

export { DuplicateFileError } from './upload.js';

export function uploadFileShared(token, file, onProgress, folderId, signal,
    checkpoint = createUploadCheckpoint(file, folderId, false)) {
  return uploadFile(file, onProgress, folderId, signal, checkpoint, `/api/shares/${encodeURIComponent(token)}`);
}
