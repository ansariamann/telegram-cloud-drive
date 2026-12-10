export function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let i = -1;
  let v = n;
  do {
    v /= 1024;
    i++;
  } while (v >= 1024 && i < units.length - 1);
  return `${v.toFixed(v < 10 ? 1 : 0)} ${units[i]}`;
}

export function formatGB(bytes) {
  const n = Number(bytes) || 0;
  if (n <= 0) return "0.00 GB";
  const gb = n / (1024 ** 3);
  if (gb >= 10) return `${gb.toFixed(1)} GB`;
  if (gb >= 0.1) return `${gb.toFixed(2)} GB`;
  if (gb >= 0.001) return `${gb.toFixed(3)} GB`;
  return `${gb.toFixed(4)} GB`;
}

export function formatExactSize(bytes) {
  const n = Number(bytes) || 0;
  return `${formatBytes(n)} (${n.toLocaleString()} bytes)`;
}

export function formatSpeed(bytesPerSec) {
  const n = Math.max(0, Number(bytesPerSec) || 0);
  if (n < 1024) return `${Math.round(n)} B/s`;
  return `${formatBytes(n)}/s`;
}

export function formatDate(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  if (sameDay) {
    return d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  }
  const sameYear = d.getFullYear() === now.getFullYear();
  return d.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: sameYear ? undefined : "numeric",
  });
}

export function kindIconName(kind) {
  return kind;
}

const inlineMediaTypes = new Set([
  "image/jpeg", "image/png", "image/gif", "image/webp",
  "audio/mpeg", "audio/wav", "audio/ogg", "audio/mp4", "audio/webm",
  "video/ogg", "video/mp4", "video/webm",
]);

export function inlineMediaKind(mime) {
  const type = mime?.toLowerCase();
  return inlineMediaTypes.has(type) ? type.split("/")[0] : null;
}
