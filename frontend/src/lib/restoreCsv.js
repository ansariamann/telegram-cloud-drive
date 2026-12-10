import { formatBytes } from './format.js';

function csvCell(value) {
  const str = value == null ? '' : String(value);
  if (/[,"\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function buildRestoreCsv(files) {
  const header = 'path,original_path,size_bytes,size,hash,restore_status';
  const rows = (files || []).map((f) => {
    const path = f.full_path || (f.folder_path && f.folder_path !== '/' ? `${f.folder_path}/${f.filename}` : `/${f.filename}`);
    const origPath = f.original_path || path;
    const sizeBytes = Number(f.size_bytes ?? 0);
    const sizeHuman = formatBytes(sizeBytes);
    const hash = f.sha256 || '';
    const status = f.restore_status || (f.sha256 ? 'Verified' : 'Ready (no hash)');
    return [
      csvCell(path),
      csvCell(origPath),
      sizeBytes,
      csvCell(sizeHuman),
      csvCell(hash),
      csvCell(status),
    ].join(',');
  });
  return [header, ...rows].join('\r\n') + '\r\n';
}

export function downloadRestoreCsv(files, filename = 'amanvault-restore-index.csv') {
  const csv = buildRestoreCsv(files);
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}
