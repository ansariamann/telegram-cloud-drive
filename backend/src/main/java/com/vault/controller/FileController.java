package com.vault.controller;

import com.vault.model.FileRow;
import com.vault.service.FilesDbService;
import com.vault.service.FoldersDbService;
import com.vault.service.TelegramService;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.*;

/**
 * File endpoints — list, get, stream, thumbnail, download-zip, csv export, delete, rename/move.
 */
@RestController
@RequestMapping("/api/files")
public class FileController {

    private static final Logger log = LoggerFactory.getLogger(FileController.class);

    private final FilesDbService filesDb;
    private final FoldersDbService foldersDb;
    private final TelegramService telegram;
    private final AuthController auth;

    @Autowired
    public FileController(FilesDbService filesDb, FoldersDbService foldersDb, TelegramService telegram, AuthController auth) {
        this.filesDb = filesDb;
        this.foldersDb = foldersDb;
        this.telegram = telegram;
        this.auth = auth;
    }

    // ─── List files & Restore Search ───────────────────────────────────────────

    @GetMapping
    public ResponseEntity<?> listFiles(
            @RequestParam(required = false) String q,
            @RequestParam(required = false) String kind,
            @RequestParam(required = false) String sort,
            @RequestParam(name = "folder_id", required = false) String folderId,
            HttpServletRequest request) {

        if (!auth.isUnlocked(request)) return ResponseEntity.status(401).body(Map.of("error", "locked"));
        try {
            List<FileRow> files = findMatchingFiles(q, kind, sort, folderId);
            return ResponseEntity.ok(Map.of("files", files));
        } catch (Exception e) {
            log.error("listFiles error", e);
            return ResponseEntity.status(500).body(Map.of("error", e.getMessage()));
        }
    }

    @GetMapping("/export.csv")
    public void exportCsv(
            @RequestParam(required = false) String q,
            @RequestParam(required = false) String kind,
            @RequestParam(required = false) String sort,
            @RequestParam(name = "folder_id", required = false) String folderId,
            HttpServletRequest request,
            HttpServletResponse response) throws IOException {

        if (!auth.isUnlocked(request)) {
            response.sendError(401, "locked");
            return;
        }
        try {
            List<FileRow> files = findMatchingFiles(q, kind, sort, folderId);
            response.setContentType("text/csv; charset=UTF-8");
            response.setHeader("Content-Disposition", "attachment; filename=\"amanvault-restore-index.csv\"");
            response.setHeader("Cache-Control", "no-store");

            StringBuilder sb = new StringBuilder();
            sb.append("path,original_path,size_bytes,size,hash,restore_status\r\n");
            for (FileRow f : files) {
                String path = f.getFullPath() != null ? f.getFullPath() : "/" + f.getFilename();
                String origPath = f.getOriginalPath() != null && !f.getOriginalPath().isBlank() ? f.getOriginalPath() : path;
                String hash = f.getSha256() != null ? f.getSha256() : "";
                String status = f.getRestoreStatus() != null ? f.getRestoreStatus() : FilesDbService.computeRestoreStatus(f);
                sb.append(csvCell(path)).append(',')
                  .append(csvCell(origPath)).append(',')
                  .append(f.getSizeBytes()).append(',')
                  .append(csvCell(formatSizeHuman(f.getSizeBytes()))).append(',')
                  .append(csvCell(hash)).append(',')
                  .append(csvCell(status)).append("\r\n");
            }
            response.getOutputStream().write(sb.toString().getBytes(StandardCharsets.UTF_8));
        } catch (Exception e) {
            log.error("exportCsv error", e);
            response.sendError(500, e.getMessage());
        }
    }

    private List<FileRow> findMatchingFiles(String q, String kind, String sort, String folderId)
            throws IOException, InterruptedException {
        boolean isSearching = q != null && !q.isBlank();
        boolean isRoot = folderId == null || folderId.equals("root") || folderId.equals("null") || folderId.isBlank();
        String resolvedFolderId = isRoot ? null : folderId;
        Map<String, String> folderPathMap = foldersDb != null ? foldersDb.buildFolderPathMap() : Map.of();

        List<FileRow> files;
        if (isSearching) {
            // Fetch all files in kind/sort and perform deterministic exact/path/substring matching in Java
            // so spaces, slashes, dots, or special characters never trigger false "No results".
            List<FileRow> all = filesDb.listAllFiles(kind, sort);
            enrichPaths(all, folderPathMap);
            files = all.stream()
                    .filter(f -> matchesQuery(f, q))
                    .toList();
        } else {
            files = filesDb.listFiles(null, kind, sort, resolvedFolderId, isRoot);
            enrichPaths(files, folderPathMap);
        }
        return files;
    }

    public static void enrichPaths(List<FileRow> files, Map<String, String> folderPathMap) {
        if (files == null) return;
        for (FileRow f : files) {
            enrichPath(f, folderPathMap);
        }
    }

    public static void enrichPath(FileRow f, Map<String, String> folderPathMap) {
        if (f == null) return;
        String folderPath = "/";
        if (f.getFolderId() != null && folderPathMap != null) {
            folderPath = folderPathMap.getOrDefault(f.getFolderId(), "/");
        }
        f.setFolderPath(folderPath);
        String prefix = "/".equals(folderPath) ? "" : folderPath;
        f.setFullPath(prefix + "/" + f.getFilename());
        if (f.getRestoreStatus() == null) {
            f.setRestoreStatus(FilesDbService.computeRestoreStatus(f));
        }
    }

    public static boolean matchesQuery(FileRow file, String rawQuery) {
        if (rawQuery == null || rawQuery.isBlank()) return true;
        String trimmed = rawQuery.trim();
        boolean exactQuoted = trimmed.length() >= 2 && trimmed.startsWith("\"") && trimmed.endsWith("\"");
        String normalizedQuery = normalizeSearchText(exactQuoted ? trimmed.substring(1, trimmed.length() - 1) : trimmed);
        if (normalizedQuery.isEmpty()) return true;

        String filename = normalizeSearchText(file.getFilename());
        String fullPath = normalizeSearchText(file.getFullPath());
        String fullPathNoSlash = fullPath.startsWith("/") ? fullPath.substring(1) : fullPath;
        String origPath = normalizeSearchText(file.getOriginalPath());
        String origPathNoSlash = origPath.startsWith("/") ? origPath.substring(1) : origPath;
        String folderPath = normalizeSearchText(file.getFolderPath());
        String sha256 = normalizeSearchText(file.getSha256());

        String queryNoLeadingSlash = normalizedQuery.startsWith("/") ? normalizedQuery.substring(1) : normalizedQuery;

        if (exactQuoted) {
            return filename.equals(normalizedQuery)
                    || fullPath.equals(normalizedQuery)
                    || fullPathNoSlash.equals(queryNoLeadingSlash)
                    || (!origPath.isEmpty() && (origPath.equals(normalizedQuery) || origPathNoSlash.equals(queryNoLeadingSlash)));
        }

        if (filename.contains(normalizedQuery)
                || fullPath.contains(normalizedQuery)
                || (!queryNoLeadingSlash.isEmpty() && fullPathNoSlash.contains(queryNoLeadingSlash))
                || (!origPath.isEmpty() && (origPath.contains(normalizedQuery) || (!queryNoLeadingSlash.isEmpty() && origPathNoSlash.contains(queryNoLeadingSlash))))
                || folderPath.contains(normalizedQuery)
                || (!sha256.isEmpty() && sha256.contains(normalizedQuery))) {
            return true;
        }

        // Multi-token fallback: all space-separated tokens must appear in the combined searchable path/name
        String[] tokens = normalizedQuery.split("\\s+");
        if (tokens.length > 1) {
            String combined = fullPath + " " + origPath + " " + filename + " " + sha256;
            for (String token : tokens) {
                if (!token.isEmpty() && !combined.contains(token)) {
                    return false;
                }
            }
            return true;
        }
        return false;
    }

    private static String normalizeSearchText(String text) {
        if (text == null) return "";
        return text.trim()
                .replace('\\', '/')
                .replaceAll("/+", "/")
                .toLowerCase(Locale.ROOT);
    }

    private static String csvCell(String val) {
        if (val == null) return "";
        boolean needsQuotes = val.contains(",") || val.contains("\"") || val.contains("\n") || val.contains("\r");
        if (!needsQuotes) return val;
        return "\"" + val.replace("\"", "\"\"") + "\"";
    }

    private static String formatSizeHuman(long bytes) {
        if (bytes < 1024) return bytes + " B";
        String[] units = {"KB", "MB", "GB", "TB"};
        int idx = -1;
        double v = bytes;
        do {
            v /= 1024.0;
            idx++;
        } while (v >= 1024.0 && idx < units.length - 1);
        return String.format(Locale.US, v < 10 ? "%.2f %s" : "%.1f %s", v, units[idx]);
    }

    // ─── Get file ──────────────────────────────────────────────────────────────

    @GetMapping("/{id}")
    public ResponseEntity<?> getFile(@PathVariable String id, HttpServletRequest request) {
        if (!auth.isUnlocked(request)) return ResponseEntity.status(401).body(Map.of("error", "locked"));
        try {
            FileRow file = filesDb.getFile(id);
            if (file == null) return ResponseEntity.notFound().build();
            Map<String, String> folderPathMap = foldersDb != null ? foldersDb.buildFolderPathMap() : Map.of();
            enrichPath(file, folderPathMap);
            return ResponseEntity.ok(file);
        } catch (Exception e) {
            return ResponseEntity.status(500).body(Map.of("error", e.getMessage()));
        }
    }

    // ─── Stream file ───────────────────────────────────────────────────────────

    @GetMapping("/{id}/stream")
    public void streamFile(
            @PathVariable String id,
            HttpServletRequest request,
            HttpServletResponse response) throws IOException {

        if (!auth.isUnlocked(request)) {
            response.sendError(401, "unauthorized");
            return;
        }
        FileRow file;
        try {
            file = filesDb.getFile(id);
        } catch (Exception e) {
            response.sendError(500, e.getMessage());
            return;
        }
        if (file == null) {
            response.sendError(404, "not found");
            return;
        }

        String rangeHeader = request.getHeader("Range");
        long totalSize = file.getSizeBytes();

        FileResponseHeaders.apply(file, request.getParameter("dl") != null, telegram, response);

        List<FileRow.FilePart> parts = file.getParts().stream()
                .sorted(Comparator.comparingInt(FileRow.FilePart::getIndex))
                .toList();

        // Simple single-part, no Range: fast-path
        if (rangeHeader == null && parts.size() == 1) {
            try (InputStream stream = telegram.fetchTelegramFile(parts.get(0).getFileId(), null)) {
                response.setContentLengthLong(totalSize);
                response.setHeader("Accept-Ranges", "bytes");
                copyStream(stream, response.getOutputStream());
                return;
            } catch (Exception e) {
                log.warn("Fast-path stream failed, falling through: {}", e.getMessage());
            }
        }

        if (rangeHeader != null) {
            java.util.regex.Matcher m = java.util.regex.Pattern.compile("^bytes=(\\d+)-(\\d+)?$")
                    .matcher(rangeHeader);
            if (!m.matches()) {
                response.setStatus(416);
                response.setHeader("Content-Range", "bytes */" + totalSize);
                return;
            }
            long start = Long.parseLong(m.group(1));
            long end = m.group(2) != null ? Long.parseLong(m.group(2)) : totalSize - 1;
            if (start < 0 || end >= totalSize || start > end) {
                response.setStatus(416);
                response.setHeader("Content-Range", "bytes */" + totalSize);
                return;
            }

            long length = end - start + 1;
            response.setStatus(206);
            response.setContentLengthLong(length);
            response.setHeader("Content-Range", "bytes " + start + "-" + end + "/" + totalSize);
            response.setHeader("Accept-Ranges", "bytes");

            long offset = 0;
            OutputStream out = response.getOutputStream();
            for (FileRow.FilePart part : parts) {
                long partStart = offset;
                long partEnd = offset + part.getSize() - 1;
                if (partEnd >= start && partStart <= end) {
                    long partRangeStart = Math.max(0L, start - partStart);
                    long partRangeEnd = Math.min(part.getSize() - 1, end - partStart);
                    String partRange = "bytes=" + partRangeStart + "-" + partRangeEnd;
                    try (InputStream stream = telegram.fetchTelegramFile(part.getFileId(), partRange)) {
                        copyStream(stream, out);
                    } catch (Exception e) {
                        log.error("Range stream failed at part {}", part.getIndex(), e);
                        throw new IOException("Range stream failed at part " + part.getIndex(), e);
                    }
                }
                offset += part.getSize();
                if (offset > end) break;
            }
        } else {
            // Stream all parts sequentially; fail loudly rather than delivering truncated bytes
            response.setContentLengthLong(totalSize);
            response.setHeader("Accept-Ranges", "bytes");
            OutputStream out = response.getOutputStream();
            for (FileRow.FilePart part : parts) {
                try (InputStream stream = telegram.fetchTelegramFile(part.getFileId(), null)) {
                    copyStream(stream, out);
                } catch (Exception e) {
                    log.error("Multi-part stream error at part {}", part.getIndex(), e);
                    throw new IOException("Multi-part stream failed at part " + part.getIndex(), e);
                }
            }
        }
    }

    // ─── Thumbnail ─────────────────────────────────────────────────────────────

    @GetMapping("/{id}/thumb")
    public void getThumb(
            @PathVariable String id,
            HttpServletRequest request,
            HttpServletResponse response) throws IOException {

        if (!auth.isUnlocked(request)) {
            response.sendError(401);
            return;
        }
        try {
            FileRow file = filesDb.getFile(id);
            if (file == null || file.getThumbFileId() == null) {
                response.sendError(404);
                return;
            }
            try (InputStream stream = telegram.fetchTelegramFile(file.getThumbFileId(), null)) {
                FileResponseHeaders.isolate(response);
                response.setContentType("image/jpeg");
                copyStream(stream, response.getOutputStream());
            }
        } catch (Exception e) {
            log.error("thumb error", e);
            response.sendError(502, e.getMessage());
        }
    }

    // ─── Signed download link ──────────────────────────────────────────────────

    @GetMapping("/{id}/link")
    public ResponseEntity<?> getLink(@PathVariable String id, HttpServletRequest request) {
        if (!auth.isUnlocked(request)) return ResponseEntity.status(401).body(Map.of("error", "locked"));
        try {
            FileRow file = filesDb.getFile(id);
            if (file == null) return ResponseEntity.notFound().build();
            String url = "/api/files/" + id + "/stream?dl=1";
            return ResponseEntity.ok(Map.of(
                    "url", url,
                    "filename", file.getFilename(),
                    "sha256", file.getSha256() != null ? file.getSha256() : "",
                    "size_bytes", file.getSizeBytes()));
        } catch (Exception e) {
            return ResponseEntity.status(500).body(Map.of("error", e.getMessage()));
        }
    }

    // ─── Delete file ────────────────────────────────────────────────────────────

    @DeleteMapping("/{id}")
    public ResponseEntity<?> deleteFile(@PathVariable String id, HttpServletRequest request) {
        if (!auth.isUnlocked(request)) return ResponseEntity.status(401).body(Map.of("error", "locked"));
        try {
            FileRow file = filesDb.getFile(id);
            if (file == null) return ResponseEntity.notFound().build();
            for (FileRow.FilePart part : file.getParts()) {
                telegram.deleteMessage(part.getMessageId());
            }
            filesDb.deleteFileRow(id);
            return ResponseEntity.ok(Map.of("ok", true));
        } catch (Exception e) {
            log.error("deleteFile error", e);
            return ResponseEntity.status(500).body(Map.of("error", e.getMessage()));
        }
    }

    // ─── Update (rename/move) ──────────────────────────────────────────────────

    @PatchMapping("/{id}")
    public ResponseEntity<?> updateFile(
            @PathVariable String id,
            @RequestBody Map<String, Object> body,
            HttpServletRequest request) {

        if (!auth.isUnlocked(request)) return ResponseEntity.status(401).body(Map.of("error", "locked"));
        try {
            Map<String, Object> patch = new HashMap<>();
            if (body.containsKey("filename")) patch.put("filename", body.get("filename"));
            if (body.containsKey("folder_id")) patch.put("folder_id", body.get("folder_id"));
            if (body.containsKey("tags")) patch.put("tags", body.get("tags"));
            FileRow updated = filesDb.updateFile(id, patch);
            if (updated != null && foldersDb != null) {
                enrichPath(updated, foldersDb.buildFolderPathMap());
            }
            return ResponseEntity.ok(updated);
        } catch (Exception e) {
            return ResponseEntity.status(500).body(Map.of("error", e.getMessage()));
        }
    }

    // ─── Download ZIP ──────────────────────────────────────────────────────────

    @PostMapping("/download-zip")
    public void downloadZip(
            @RequestBody Map<String, Object> body,
            HttpServletRequest request,
            HttpServletResponse response) throws IOException {

        if (!auth.isUnlocked(request)) {
            response.sendError(401);
            return;
        }
        try {
            @SuppressWarnings("unchecked")
            List<String> ids = (List<String>) body.get("ids");
            if (ids == null || ids.isEmpty()) {
                response.sendError(400, "ids must be a non-empty array");
                return;
            }
            ids = ids.stream().limit(100).toList();

            List<FileRow> files = new ArrayList<>();
            for (String fileId : ids) {
                FileRow f = filesDb.getFile(fileId);
                if (f != null) files.add(f);
            }
            if (files.isEmpty()) {
                response.sendError(404, "no files found");
                return;
            }

            response.setContentType("application/zip");
            response.setHeader("Content-Disposition", "attachment; filename=\"vault-download.zip\"");
            response.setHeader("Cache-Control", "no-store");

            try (java.util.zip.ZipOutputStream zos = new java.util.zip.ZipOutputStream(response.getOutputStream())) {
                Map<String, Integer> seen = new HashMap<>();
                for (FileRow file : files) {
                    String base = file.getFilename().replaceAll("[\\\\/:*?\"<>|]", "_");
                    int count = seen.getOrDefault(base, 0);
                    seen.put(base, count + 1);
                    String entryName = count == 0 ? base : addSuffix(base, " (" + count + ")");

                    zos.putNextEntry(new java.util.zip.ZipEntry(entryName));
                    List<FileRow.FilePart> parts = file.getParts().stream()
                            .sorted(Comparator.comparingInt(FileRow.FilePart::getIndex))
                            .toList();
                    for (FileRow.FilePart part : parts) {
                        try (InputStream is = telegram.fetchTelegramFile(part.getFileId(), null)) {
                            copyStream(is, zos);
                        }
                    }
                    zos.closeEntry();
                }
            }
        } catch (Exception e) {
            log.error("downloadZip error", e);
        }
    }

    // ─── Helpers ──────────────────────────────────────────────────────────────

    private void copyStream(InputStream in, OutputStream out) throws IOException {
        byte[] buf = new byte[64 * 1024];
        int n;
        while ((n = in.read(buf)) != -1) {
            out.write(buf, 0, n);
        }
    }

    private String addSuffix(String filename, String suffix) {
        int dot = filename.lastIndexOf('.');
        if (dot > 0) return filename.substring(0, dot) + suffix + filename.substring(dot);
        return filename + suffix;
    }
}
