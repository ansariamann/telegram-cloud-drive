package com.vault.controller;

import com.vault.model.FileRow;
import com.vault.model.FolderRow;
import com.vault.model.FolderShareRow;
import com.vault.service.*;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.multipart.MultipartFile;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.http.HttpRequest.BodyPublisher;
import java.net.http.HttpRequest.BodyPublishers;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.*;

/**
 * Share + upload endpoints:
 * - GET/POST /api/folders/:id/share
 * - POST /api/upload-check
 * - POST /api/upload-chunk
 * - POST /api/upload-finalize
 * - GET/POST /api/shares/:token/*
 */
@RestController
public class ShareController {

    private static final Logger log = LoggerFactory.getLogger(ShareController.class);

    private final SharesDbService sharesDb;
    private final FoldersDbService foldersDb;
    private final FilesDbService filesDb;
    private final TelegramService telegram;
    private final AuthController auth;
    private final UploadReceiptService uploadReceipts;
    private final UploadSessionService uploadSessions;

    public ShareController(SharesDbService sharesDb, FoldersDbService foldersDb,
                           FilesDbService filesDb, TelegramService telegram, AuthController auth,
                           UploadReceiptService uploadReceipts) {
        this(sharesDb, foldersDb, filesDb, telegram, auth, uploadReceipts, null);
    }

    @Autowired
    public ShareController(SharesDbService sharesDb, FoldersDbService foldersDb,
                           FilesDbService filesDb, TelegramService telegram, AuthController auth,
                           UploadReceiptService uploadReceipts, UploadSessionService uploadSessions) {
        this.sharesDb = sharesDb;
        this.foldersDb = foldersDb;
        this.filesDb = filesDb;
        this.telegram = telegram;
        this.auth = auth;
        this.uploadReceipts = uploadReceipts;
        this.uploadSessions = uploadSessions;
    }

    // ─── Folder share management ──────────────────────────────────────────────

    @GetMapping("/api/folders/{id}/share")
    public ResponseEntity<?> listShares(@PathVariable String id, HttpServletRequest request) {
        if (!auth.isUnlocked(request)) return ResponseEntity.status(401).body(Map.of("error", "locked"));
        try {
            FolderRow folder = foldersDb.getFolder(id);
            if (folder == null) return ResponseEntity.notFound().build();
            List<FolderShareRow> shares = sharesDb.listFolderShares(id);
            return ResponseEntity.ok(Map.of("folder", folder, "shares", shares));
        } catch (Exception e) {
            return ResponseEntity.status(500).body(Map.of("error", e.getMessage()));
        }
    }

    @PostMapping("/api/folders/{id}/share")
    public ResponseEntity<?> createOrUpdateShare(
            @PathVariable String id,
            @RequestBody Map<String, Object> body,
            HttpServletRequest request) {

        if (!auth.isUnlocked(request)) return ResponseEntity.status(401).body(Map.of("error", "locked"));
        try {
            FolderRow folder = foldersDb.getFolder(id);
            if (folder == null) return ResponseEntity.notFound().build();

            boolean forceNew = Boolean.TRUE.equals(body.get("force_new"));
            boolean allowUpload = Boolean.TRUE.equals(body.getOrDefault("allow_upload", true));
            boolean allowDownload = Boolean.TRUE.equals(body.getOrDefault("allow_download", true));
            String label = (String) body.get("label");

            String expiresIn = (String) body.get("expires_in");
            String expiresAt = (String) body.get("expires_at");
            if (expiresIn != null && !expiresIn.equals("never")) {
                long hours = switch (expiresIn) {
                    case "24h" -> 24L;
                    case "7d" -> 7L * 24;
                    case "30d" -> 30L * 24;
                    default -> 0L;
                };
                if (hours > 0) {
                    expiresAt = Instant.now().plus(hours, ChronoUnit.HOURS).toString();
                }
            } else if ("never".equals(expiresIn)) {
                expiresAt = null;
            }

            if (!forceNew) {
                FolderShareRow existing = sharesDb.getActiveFolderShare(id);
                if (existing != null) {
                    Map<String, Object> opts = new HashMap<>();
                    if (label != null) opts.put("label", label);
                    opts.put("allow_upload", allowUpload);
                    opts.put("allow_download", allowDownload);
                    if (expiresIn != null || body.containsKey("expires_at")) {
                        opts.put("expires_at", expiresAt);
                    }
                    FolderShareRow updated = sharesDb.updateFolderShare(existing.getId(), opts);
                    return ResponseEntity.ok(Map.of("share", updated != null ? updated : existing, "reused", true));
                }
            }

            FolderShareRow share = sharesDb.createFolderShare(id, label, allowUpload, allowDownload, expiresAt);
            return ResponseEntity.ok(Map.of("share", share, "reused", false));
        } catch (Exception e) {
            log.error("createOrUpdateShare error", e);
            return ResponseEntity.status(500).body(Map.of("error", e.getMessage()));
        }
    }

    @PatchMapping("/api/folders/{id}/share")
    public ResponseEntity<?> patchShare(
            @PathVariable String id,
            @RequestBody Map<String, Object> body,
            HttpServletRequest request) {

        if (!auth.isUnlocked(request)) return ResponseEntity.status(401).body(Map.of("error", "locked"));
        try {
            String shareId = (String) body.get("shareId");
            if (shareId == null) shareId = (String) body.get("share_id");
            if (shareId == null) return ResponseEntity.badRequest().body(Map.of("error", "shareId required"));

            FolderShareRow share = sharesDb.getFolderShare(shareId);
            if (share == null || !id.equals(share.getFolderId())) {
                return ResponseEntity.status(404).body(Map.of("error", "Share not found"));
            }

            Map<String, Object> opts = new HashMap<>();
            if (body.containsKey("label")) opts.put("label", body.get("label"));
            if (body.containsKey("allow_upload")) opts.put("allow_upload", body.get("allow_upload"));
            if (body.containsKey("allow_download")) opts.put("allow_download", body.get("allow_download"));

            String expiresIn = (String) body.get("expires_in");
            if (expiresIn != null) {
                if ("never".equals(expiresIn)) {
                    opts.put("expires_at", null);
                } else {
                    long hours = switch (expiresIn) {
                        case "24h" -> 24L;
                        case "7d" -> 7L * 24;
                        case "30d" -> 30L * 24;
                        default -> 0L;
                    };
                    if (hours > 0) {
                        opts.put("expires_at", Instant.now().plus(hours, ChronoUnit.HOURS).toString());
                    }
                }
            } else if (body.containsKey("expires_at")) {
                opts.put("expires_at", body.get("expires_at"));
            }

            FolderShareRow updated = sharesDb.updateFolderShare(shareId, opts);
            return ResponseEntity.ok(Map.of("share", updated != null ? updated : share));
        } catch (Exception e) {
            log.error("patchShare error", e);
            return ResponseEntity.status(500).body(Map.of("error", e.getMessage()));
        }
    }

    @DeleteMapping("/api/folders/{id}/share")
    public ResponseEntity<?> revokeShare(
            @PathVariable String id,
            @RequestParam(name = "shareId", required = false) String shareIdParam,
            @RequestBody(required = false) Map<String, Object> body,
            HttpServletRequest request) {

        if (!auth.isUnlocked(request)) return ResponseEntity.status(401).body(Map.of("error", "locked"));
        try {
            String shareId = shareIdParam;
            if (shareId == null && body != null) {
                shareId = (String) body.get("share_id");
                if (shareId == null) shareId = (String) body.get("shareId");
            }
            if (shareId == null) return ResponseEntity.badRequest().body(Map.of("error", "shareId required"));

            FolderShareRow share = sharesDb.getFolderShare(shareId);
            if (share == null || !id.equals(share.getFolderId())) {
                return ResponseEntity.status(404).body(Map.of("error", "Share not found"));
            }
            sharesDb.revokeFolderShare(shareId);
            return ResponseEntity.ok(Map.of("ok", true));
        } catch (Exception e) {
            log.error("revokeShare error", e);
            return ResponseEntity.status(500).body(Map.of("error", e.getMessage()));
        }
    }

    // ─── Authenticated resumable upload sessions ──────────────────────────────

    @PostMapping("/api/uploads/session")
    public ResponseEntity<?> initOrResumeUploadSession(
            @RequestBody Map<String, Object> body,
            HttpServletRequest request) {

        if (!auth.isUnlocked(request)) return ResponseEntity.status(401).body(Map.of("error", "locked"));
        if (uploadSessions == null) {
            return ResponseEntity.status(501).body(Map.of("error", "upload session tracking unavailable"));
        }
        try {
            String requestedUploadId = body.get("uploadId") instanceof String s ? s : null;
            String filename = body.get("filename") instanceof String s ? s : null;
            if (filename == null || filename.isBlank()) {
                return ResponseEntity.badRequest().body(Map.of("error", "filename required"));
            }
            long size = body.get("size") instanceof Number n ? n.longValue() : -1L;
            if (size < 0) {
                return ResponseEntity.badRequest().body(Map.of("error", "valid size required"));
            }
            long lastModified = body.get("lastModified") instanceof Number n ? n.longValue() : 0L;
            String folderId = body.get("folder_id") instanceof String s ? s : null;
            String originalPath = body.get("original_path") instanceof String s ? s : null;
            String sha256 = body.get("sha256") instanceof String s ? s : null;
            String mime = body.get("mime") instanceof String s ? s : "application/octet-stream";
            int totalParts = body.get("totalParts") instanceof Number n ? Math.max(1, n.intValue()) : 1;
            long chunkSize = body.get("chunkSize") instanceof Number n ? n.longValue() : 19L * 1024 * 1024;

            UploadSessionService.UploadSession session = uploadSessions.initOrResume(
                    requestedUploadId, "vault", filename, size, lastModified,
                    folderId, originalPath, sha256, mime, totalParts, chunkSize);

            Map<String, Object> resp = sessionResponseMap(session);
            if ("completed".equals(session.status) && session.savedFileId != null) {
                try {
                    FileRow saved = filesDb.getFile(session.savedFileId);
                    if (saved != null) {
                        resp.put("file", saved);
                    }
                } catch (Exception ignored) {
                }
            }
            return ResponseEntity.ok(resp);
        } catch (Exception e) {
            log.error("initOrResumeUploadSession error", e);
            return ResponseEntity.status(500).body(errorMap(e));
        }
    }

    @GetMapping("/api/uploads/session/{uploadId}")
    public ResponseEntity<?> getUploadSession(
            @PathVariable String uploadId,
            HttpServletRequest request) {

        if (!auth.isUnlocked(request)) return ResponseEntity.status(401).body(Map.of("error", "locked"));
        if (uploadSessions == null) return ResponseEntity.notFound().build();
        UploadSessionService.UploadSession session = uploadSessions.getSession(uploadId, "vault");
        if (session == null) return ResponseEntity.notFound().build();
        return ResponseEntity.ok(sessionResponseMap(session));
    }

    @GetMapping("/api/uploads/active")
    public ResponseEntity<?> listActiveUploadSessions(HttpServletRequest request) {
        if (!auth.isUnlocked(request)) return ResponseEntity.status(401).body(Map.of("error", "locked"));
        if (uploadSessions == null) return ResponseEntity.ok(Map.of("sessions", List.of()));
        List<Map<String, Object>> list = uploadSessions.listActiveSessions("vault").stream()
                .map(this::sessionResponseMap)
                .toList();
        return ResponseEntity.ok(Map.of("sessions", list));
    }

    @DeleteMapping("/api/uploads/session/{uploadId}")
    public ResponseEntity<?> cancelUploadSession(
            @PathVariable String uploadId,
            HttpServletRequest request) {

        if (!auth.isUnlocked(request)) return ResponseEntity.status(401).body(Map.of("error", "locked"));
        if (uploadSessions == null) return ResponseEntity.ok(Map.of("ok", true));
        uploadSessions.deleteSession(uploadId, "vault");
        return ResponseEntity.ok(Map.of("ok", true));
    }

    private Map<String, Object> sessionResponseMap(UploadSessionService.UploadSession session) {
        List<Map<String, Object>> confirmed = new ArrayList<>();
        if (session.confirmedParts != null) {
            for (UploadSessionService.ConfirmedPart p : session.confirmedParts.values()) {
                Map<String, Object> entry = new LinkedHashMap<>();
                entry.put("index", p.index);
                entry.put("size", p.size);
                entry.put("receipt", p.receipt);
                confirmed.add(entry);
            }
        }
        Map<String, Object> map = new LinkedHashMap<>();
        map.put("uploadId", session.uploadId);
        map.put("filename", session.filename);
        map.put("size", session.size);
        map.put("folder_id", session.folderId);
        map.put("original_path", session.originalPath);
        map.put("sha256", session.sha256);
        map.put("totalParts", session.totalParts);
        map.put("status", session.status);
        map.put("savedFileId", session.savedFileId);
        map.put("confirmedParts", confirmed);
        map.put("confirmedBytes", session.confirmedBytes());
        return map;
    }

    // ─── Authenticated upload ─────────────────────────────────────────────────

    @PostMapping("/api/upload-check")
    public ResponseEntity<?> uploadCheck(
            @RequestBody Map<String, Object> body,
            HttpServletRequest request) {

        if (!auth.isUnlocked(request)) return ResponseEntity.status(401).body(Map.of("error", "locked"));
        try {
            String folderId = (String) body.get("folder_id");
            boolean folderIdIsNull = folderId == null || folderId.equals("null") || folderId.isBlank();

            if (body.containsKey("files")) {
                @SuppressWarnings("unchecked")
                List<Map<String, Object>> files = (List<Map<String, Object>>) body.get("files");
                List<Integer> duplicateIndexes = new ArrayList<>();
                if (files != null) {
                    for (int i = 0; i < files.size(); i++) {
                        Map<String, Object> fileInfo = files.get(i);
                        if (fileInfo == null) continue;
                        String fname = (String) fileInfo.get("filename");
                        Number sizeNum = (Number) fileInfo.get("size");
                        long fsize = sizeNum != null ? sizeNum.longValue() : 0L;
                        if (fname != null) {
                            FileRow dup = filesDb.findDuplicateFile(fname, fsize, folderIdIsNull ? null : folderId, folderIdIsNull);
                            if (dup != null) {
                                duplicateIndexes.add(i);
                            }
                        }
                    }
                }
                return ResponseEntity.ok(Map.of("duplicateIndexes", duplicateIndexes));
            }

            String filename = (String) body.get("filename");
            Number sizeNum = (Number) body.get("size");
            long size = sizeNum != null ? sizeNum.longValue() : 0L;

            FileRow duplicate = filesDb.findDuplicateFile(filename, size, folderIdIsNull ? null : folderId, folderIdIsNull);
            if (duplicate != null) {
                return ResponseEntity.status(409).body(Map.of(
                        "error", "DUPLICATE_FILE",
                        "message", "A file named \"" + filename + "\" (" + size + " bytes) already exists",
                        "existingFile", duplicate
                ));
            }
            return ResponseEntity.ok(Map.of("ok", true));
        } catch (Exception e) {
            log.error("uploadCheck error", e);
            return ResponseEntity.status(500).body(errorMap(e));
        }
    }

    @PostMapping("/api/upload-chunk")
    public ResponseEntity<?> uploadChunk(
            @RequestParam("blob") MultipartFile blob,
            @RequestParam(value = "filename", defaultValue = "file") String filename,
            @RequestParam(value = "mime", defaultValue = "application/octet-stream") String mime,
            @RequestParam(value = "index", defaultValue = "0") int index,
            @RequestParam(value = "totalParts", defaultValue = "1") int totalParts,
            @RequestParam(value = "uploadId", required = false) String uploadId,
            HttpServletRequest request) {

        String session = auth.getSessionIdentity(request);
        if (session == null) return ResponseEntity.status(401).body(Map.of("error", "locked"));
        if (blob.isEmpty()) {
            return ResponseEntity.badRequest().body(Map.of(
                    "error", "FILE_REJECTED",
                    "message", "Empty files (0 bytes) are not supported by Telegram"));
        }
        try {
            boolean forceDocument = totalParts > 1;
            String partName = totalParts > 1 ? filename + ".part" + String.format("%04d", index) : filename;
            String caption = totalParts > 1 ? filename + " (part " + (index + 1) + "/" + totalParts + ")" : filename;

            Map<String, Object> telegramResult = sendFileToTelegram(blob, partName, mime, caption, forceDocument);
            String scope = "vault";
            Map<String, Object> responseBody = uploadReceiptResponse(telegramResult, index, blob.getSize(), scope);
            if (uploadSessions != null && uploadId != null && !uploadId.isBlank()) {
                String fileId = (String) telegramResult.get("file_id");
                Number messageId = (Number) telegramResult.get("message_id");
                String thumbFileId = (String) telegramResult.get("thumb_file_id");
                String receipt = (String) responseBody.get("receipt");
                uploadSessions.recordConfirmedPart(
                        uploadId, scope, index, blob.getSize(),
                        fileId, messageId != null ? messageId.longValue() : 0L, thumbFileId, receipt);
            }
            return ResponseEntity.ok(responseBody);
        } catch (TelegramUploadException e) {
            log.warn("uploadChunk classified error ({}): {}", e.getErrorCode(), e.getMessage());
            ResponseEntity.BodyBuilder builder = ResponseEntity.status(e.getHttpStatus());
            if (e.getRetryAfterSeconds() != null && e.getRetryAfterSeconds() > 0) {
                builder.header("Retry-After", Long.toString(e.getRetryAfterSeconds()));
            }
            Map<String, Object> err = new LinkedHashMap<>();
            err.put("error", e.getErrorCode());
            err.put("message", e.getMessage());
            if (e.getRetryAfterSeconds() != null) {
                err.put("retryAfterSeconds", e.getRetryAfterSeconds());
            }
            return builder.body(err);
        } catch (Exception e) {
            log.error("uploadChunk error", e);
            return ResponseEntity.status(502).body(Map.of("error", e.getMessage()));
        }
    }

    @PostMapping("/api/upload-finalize")
    public ResponseEntity<?> uploadFinalize(
            @RequestBody Map<String, Object> body,
            HttpServletRequest request) {

        String session = auth.getSessionIdentity(request);
        if (session == null) return ResponseEntity.status(401).body(Map.of("error", "locked"));
        return doFinalize(body, "vault", "session:" + session);
    }

    // ─── Share token endpoints ────────────────────────────────────────────────

    @GetMapping("/api/shares/{token}")
    public ResponseEntity<?> getShare(
            @PathVariable String token,
            @RequestParam(name = "folder_id", required = false) String folderIdParam,
            @RequestParam(required = false) String q,
            @RequestParam(required = false) String kind,
            @RequestParam(required = false) String sort) {
        try {
            FolderShareRow share = sharesDb.validateShareToken(token);
            if (share == null) return ResponseEntity.status(404).body(Map.of("error", "share not found or expired"));
            FolderRow rootFolder = foldersDb.getFolder(share.getFolderId());
            if (rootFolder == null) return ResponseEntity.status(404).body(Map.of("error", "root folder not found"));

            String targetFolderId = share.getFolderId();
            if (folderIdParam != null && !folderIdParam.isBlank() && !"root".equals(folderIdParam) && !folderIdParam.equals(share.getFolderId())) {
                if (foldersDb.isFolderDescendantOf(folderIdParam, share.getFolderId())) {
                    targetFolderId = folderIdParam;
                }
            }

            FolderRow currentFolder = foldersDb.getFolder(targetFolderId);
            if (currentFolder == null) return ResponseEntity.status(404).body(Map.of("error", "folder not found"));

            List<FolderRow> breadcrumbs = foldersDb.getShareBreadcrumbs(targetFolderId, share.getFolderId());

            boolean isSearching = q != null && !q.isBlank();
            boolean isFilteringKind = kind != null && !kind.isBlank() && !"all".equalsIgnoreCase(kind);

            List<FolderRow> folders = (!isSearching && !isFilteringKind)
                    ? foldersDb.listFolders(targetFolderId, false)
                    : List.of();

            String sortKey = (sort != null && !sort.isBlank()) ? sort : "created_desc";
            List<FileRow> files = filesDb.listFiles(q, kind, sortKey, targetFolderId, false);

            List<Map<String, String>> crumbList = breadcrumbs.stream()
                    .map(b -> Map.of("id", b.getId(), "name", b.getName()))
                    .toList();

            Map<String, Object> resp = new LinkedHashMap<>();
            resp.put("rootFolder", Map.of("id", rootFolder.getId(), "name", rootFolder.getName()));
            resp.put("currentFolder", Map.of("id", currentFolder.getId(), "name", currentFolder.getName()));
            resp.put("folder", Map.of("id", currentFolder.getId(), "name", currentFolder.getName()));
            resp.put("breadcrumbs", crumbList);
            resp.put("permissions", Map.of(
                    "allow_upload", share.isAllowUpload(),
                    "allow_download", share.isAllowDownload()
            ));
            resp.put("expires_at", share.getExpiresAt());
            resp.put("folders", folders);
            resp.put("files", files.stream().map(this::publicFileDto).toList());
            resp.put("share", share);

            return ResponseEntity.ok(resp);
        } catch (Exception e) {
            log.error("getShare error", e);
            return ResponseEntity.status(500).body(Map.of("error", e.getMessage()));
        }
    }

    @GetMapping("/api/shares/{token}/files/{fileId}/stream")
    public void streamSharedFile(
            @PathVariable String token,
            @PathVariable String fileId,
            HttpServletRequest request,
            HttpServletResponse response) throws IOException {

        try {
            FolderShareRow share = sharesDb.validateShareToken(token);
            if (share == null || !share.isAllowDownload()) {
                response.sendError(403, "not allowed");
                return;
            }
            FileRow file = filesDb.getFile(fileId);
            if (file == null) {
                response.sendError(404);
                return;
            }
            // Verify file is in share's folder tree
            if (!isFolderInShareTree(file.getFolderId(), share.getFolderId())) {
                response.sendError(403);
                return;
            }

            List<FileRow.FilePart> parts = file.getParts().stream()
                    .sorted(Comparator.comparingInt(FileRow.FilePart::getIndex))
                    .toList();

            FileResponseHeaders.apply(file, request.getParameter("dl") != null, telegram, response);
            response.setContentLengthLong(file.getSizeBytes());

            try (OutputStream out = response.getOutputStream()) {
                for (FileRow.FilePart part : parts) {
                    try (InputStream is = telegram.fetchTelegramFile(part.getFileId(), null)) {
                        copyStream(is, out);
                    }
                }
            }
        } catch (Exception e) {
            log.error("streamSharedFile error", e);
            response.sendError(502, e.getMessage());
        }
    }

    @GetMapping("/api/shares/{token}/files/{fileId}/thumb")
    public void getSharedThumb(
            @PathVariable String token,
            @PathVariable String fileId,
            HttpServletResponse response) throws IOException {

        try {
            FolderShareRow share = sharesDb.validateShareToken(token);
            if (share == null || !share.isAllowDownload()) {
                response.sendError(403);
                return;
            }
            FileRow file = filesDb.getFile(fileId);
            if (file == null || file.getThumbFileId() == null) {
                response.sendError(404);
                return;
            }
            if (!isFolderInShareTree(file.getFolderId(), share.getFolderId())) {
                response.sendError(403);
                return;
            }
            InputStream stream = telegram.fetchTelegramFile(file.getThumbFileId(), null);
            FileResponseHeaders.isolate(response);
            response.setContentType("image/jpeg");
            copyStream(stream, response.getOutputStream());
        } catch (Exception e) {
            response.sendError(502, e.getMessage());
        }
    }

    @PostMapping("/api/shares/{token}/upload-check")
    public ResponseEntity<?> sharedUploadCheck(
            @PathVariable String token,
            @RequestBody Map<String, Object> body) {

        try {
            FolderShareRow share = sharesDb.validateShareToken(token);
            if (share == null || !share.isAllowUpload()) return ResponseEntity.status(403).body(Map.of("error", "not allowed"));

            String folderId = sharedUploadFolderId(body, share);
            if (folderId == null) return ResponseEntity.status(403).body(Map.of("error", "folder not in share tree"));

            if (body.containsKey("files")) {
                @SuppressWarnings("unchecked")
                List<Map<String, Object>> files = (List<Map<String, Object>>) body.get("files");
                List<Integer> duplicateIndexes = new ArrayList<>();
                if (files != null) {
                    for (int i = 0; i < files.size(); i++) {
                        Map<String, Object> fileInfo = files.get(i);
                        if (fileInfo == null) continue;
                        String fname = (String) fileInfo.get("filename");
                        Number sizeNum = (Number) fileInfo.get("size");
                        long fsize = sizeNum != null ? sizeNum.longValue() : 0L;
                        if (fname != null) {
                            FileRow dup = filesDb.findDuplicateFile(fname, fsize, folderId, false);
                            if (dup != null) {
                                duplicateIndexes.add(i);
                            }
                        }
                    }
                }
                return ResponseEntity.ok(Map.of("duplicateIndexes", duplicateIndexes));
            }

            String filename = (String) body.get("filename");
            Number sizeNum = (Number) body.get("size");
            long size = sizeNum != null ? sizeNum.longValue() : 0L;

            FileRow duplicate = filesDb.findDuplicateFile(filename, size, folderId, false);
            if (duplicate != null) {
                return ResponseEntity.status(409).body(Map.of(
                        "error", "DUPLICATE_FILE",
                        "existingFile", publicFileDto(duplicate)));
            }
            return ResponseEntity.ok(Map.of("ok", true));
        } catch (Exception e) {
            log.error("sharedUploadCheck error", e);
            return ResponseEntity.status(500).body(errorMap(e));
        }
    }

    @PostMapping("/api/shares/{token}/upload-chunk")
    public ResponseEntity<?> sharedUploadChunk(
            @PathVariable String token,
            @RequestParam("blob") MultipartFile blob,
            @RequestParam(value = "filename", defaultValue = "file") String filename,
            @RequestParam(value = "mime", defaultValue = "application/octet-stream") String mime,
            @RequestParam(value = "index", defaultValue = "0") int index,
            @RequestParam(value = "totalParts", defaultValue = "1") int totalParts) {

        try {
            FolderShareRow share = sharesDb.validateShareToken(token);
            if (share == null || !share.isAllowUpload()) return ResponseEntity.status(403).body(Map.of("error", "not allowed"));

            boolean forceDocument = totalParts > 1;
            String partName = totalParts > 1 ? filename + ".part" + String.format("%04d", index) : filename;
            String caption = totalParts > 1 ? filename + " (part " + (index + 1) + "/" + totalParts + ")" : filename;

            Map<String, Object> telegramResult = sendFileToTelegram(blob, partName, mime, caption, forceDocument);
            return ResponseEntity.ok(uploadReceiptResponse(telegramResult, index, blob.getSize(), "share:" + token));
        } catch (TelegramUploadException e) {
            ResponseEntity.BodyBuilder builder = ResponseEntity.status(e.getHttpStatus());
            if (e.getRetryAfterSeconds() != null && e.getRetryAfterSeconds() > 0) {
                builder.header("Retry-After", Long.toString(e.getRetryAfterSeconds()));
            }
            Map<String, Object> err = new LinkedHashMap<>();
            err.put("error", e.getErrorCode());
            err.put("message", e.getMessage());
            if (e.getRetryAfterSeconds() != null) err.put("retryAfterSeconds", e.getRetryAfterSeconds());
            return builder.body(err);
        } catch (Exception e) {
            return ResponseEntity.status(502).body(Map.of("error", e.getMessage()));
        }
    }

    @PostMapping("/api/shares/{token}/upload-finalize")
    public ResponseEntity<?> sharedUploadFinalize(
            @PathVariable String token,
            @RequestBody Map<String, Object> body) {

        try {
            FolderShareRow share = sharesDb.validateShareToken(token);
            if (share == null || !share.isAllowUpload()) return ResponseEntity.status(403).body(Map.of("error", "not allowed"));

            String folderId = sharedUploadFolderId(body, share);
            if (folderId == null) return ResponseEntity.status(403).body(Map.of("error", "folder not in share tree"));
            Map<String, Object> scopedBody = new HashMap<>(body);
            scopedBody.put("folder_id", folderId);
            return doFinalize(scopedBody, "share:" + token, null);
        } catch (Exception e) {
            return ResponseEntity.status(500).body(Map.of("error", e.getMessage()));
        }
    }

    @PostMapping("/api/shares/{token}/create-folder")
    public ResponseEntity<?> sharedCreateFolder(
            @PathVariable String token,
            @RequestBody Map<String, Object> body) {

        try {
            FolderShareRow share = sharesDb.validateShareToken(token);
            if (share == null || !share.isAllowUpload()) return ResponseEntity.status(403).body(Map.of("error", "not allowed"));

            String name = (String) body.get("name");
            String parentId = (String) body.getOrDefault("parent_id", share.getFolderId());
            if (name == null || name.isBlank()) return ResponseEntity.badRequest().body(Map.of("error", "name required"));

            // Verify parent is in share tree
            if (!isFolderInShareTree(parentId, share.getFolderId())) {
                return ResponseEntity.status(403).body(Map.of("error", "folder not in share tree"));
            }
            FolderRow folder = foldersDb.createFolder(name, parentId);
            return ResponseEntity.ok(folder);
        } catch (Exception e) {
            return ResponseEntity.status(500).body(Map.of("error", e.getMessage()));
        }
    }

    @PostMapping("/api/shares/{token}/download-zip")
    public void sharedDownloadZip(
            @PathVariable String token,
            @RequestBody(required = false) Map<String, Object> body,
            HttpServletResponse response) throws IOException {

        try {
            FolderShareRow share = sharesDb.validateShareToken(token);
            if (share == null || !share.isAllowDownload()) {
                response.sendError(403, "not allowed");
                return;
            }

            @SuppressWarnings("unchecked")
            List<String> ids = body != null ? (List<String>) body.get("ids") : null;
            String folderId = body != null ? (String) body.get("folderId") : null;

            List<FileRow> files = new ArrayList<>();
            String zipArchiveName = "shared-download.zip";

            if (ids != null && !ids.isEmpty()) {
                ids = ids.stream().limit(200).toList();
                for (String fileId : ids) {
                    FileRow f = filesDb.getFile(fileId);
                    if (f != null && isFolderInShareTree(f.getFolderId(), share.getFolderId())) {
                        files.add(f);
                    }
                }
                FolderRow rootFolder = foldersDb.getFolder(share.getFolderId());
                if (rootFolder != null) {
                    zipArchiveName = rootFolder.getName() + "-" + files.size() + "-files.zip";
                }
            } else {
                // Folder download (target folderId or default to share root)
                String targetFolderId = (folderId != null && !folderId.isBlank()) ? folderId : share.getFolderId();
                if (!isFolderInShareTree(targetFolderId, share.getFolderId())) {
                    response.sendError(403, "forbidden");
                    return;
                }
                FolderRow targetFolder = foldersDb.getFolder(targetFolderId);
                if (targetFolder != null) {
                    zipArchiveName = targetFolder.getName() + ".zip";
                }

                // Collect files recursively within this folder
                List<String> queue = new ArrayList<>();
                queue.add(targetFolderId);
                int safetyLimit = 50;
                while (!queue.isEmpty() && safetyLimit-- > 0 && files.size() < 500) {
                    String curr = queue.remove(0);
                    List<FileRow> fList = filesDb.listFiles(null, null, "created_desc", curr, false);
                    files.addAll(fList);
                    List<FolderRow> subFolders = foldersDb.listFolders(curr, false);
                    for (FolderRow sf : subFolders) {
                        queue.add(sf.getId());
                    }
                }
            }

            if (files.isEmpty()) {
                response.sendError(404, "no files found");
                return;
            }

            String safeZipName = zipArchiveName.replaceAll("[\"\\\\]", "_");
            response.setContentType("application/zip");
            response.setHeader("Content-Disposition", "attachment; filename=\"" + safeZipName + "\"");
            response.setHeader("Cache-Control", "no-store");

            try (java.util.zip.ZipOutputStream zos = new java.util.zip.ZipOutputStream(response.getOutputStream())) {
                Map<String, Integer> seen = new HashMap<>();
                for (FileRow file : files) {
                    String base = file.getFilename().replaceAll("[\\\\/:*?\"<>|]", "_");
                    int count = seen.getOrDefault(base, 0);
                    seen.put(base, count + 1);
                    String entryName = count == 0 ? base : addSuffix(base, " (" + count + ")");
                    zos.putNextEntry(new java.util.zip.ZipEntry(entryName));
                    for (FileRow.FilePart part : file.getParts().stream()
                            .sorted(Comparator.comparingInt(FileRow.FilePart::getIndex)).toList()) {
                        try (InputStream is = telegram.fetchTelegramFile(part.getFileId(), null)) {
                            copyStream(is, zos);
                        }
                    }
                    zos.closeEntry();
                }
            }
        } catch (Exception e) {
            log.error("sharedDownloadZip error", e);
        }
    }

    // ─── Helpers ──────────────────────────────────────────────────────────────

    /**
     * Uploads bytes to Telegram and returns {file_id, message_id, thumb_file_id}.
     */
    // Shared HttpClient for all Telegram upload requests (reused, not re-created per chunk)
    private static final java.net.http.HttpClient UPLOAD_HTTP_CLIENT = java.net.http.HttpClient.newBuilder()
            .connectTimeout(java.time.Duration.ofSeconds(30))
            .build();
    private static final int UPLOAD_MAX_RETRIES = 3;

    private Map<String, Object> sendFileToTelegram(MultipartFile blob, String filename, String mime,
                                                     String caption, boolean forceDocument)
            throws IOException, InterruptedException {

        // Use multipart/form-data to call Telegram sendDocument/sendPhoto/etc.
        String method = forceDocument ? "sendDocument" : pickSendMethod(mime);
        String fieldName = switch (method) {
            case "sendPhoto" -> "photo";
            case "sendVideo" -> "video";
            case "sendAudio" -> "audio";
            default -> "document";
        };

        String chatId = telegram.getChatId();
        String token = System.getProperty("TELEGRAM_BOT_TOKEN");
        String url = "https://api.telegram.org/bot" + token + "/" + method;

        IOException lastErr = null;
        for (int attempt = 0; attempt < UPLOAD_MAX_RETRIES; attempt++) {
            String boundary = "vault-" + UUID.randomUUID();
            var body = buildMultipart(boundary, chatId, caption, fieldName, filename, mime, blob);

            java.net.http.HttpRequest req = java.net.http.HttpRequest.newBuilder()
                    .uri(java.net.URI.create(url))
                    .timeout(java.time.Duration.ofSeconds(120))
                    .header("Content-Type", "multipart/form-data; boundary=" + boundary)
                    .POST(body)
                    .build();

            try {
                java.net.http.HttpResponse<String> resp = UPLOAD_HTTP_CLIENT.send(
                        req, java.net.http.HttpResponse.BodyHandlers.ofString());
                com.fasterxml.jackson.databind.JsonNode json =
                        new com.fasterxml.jackson.databind.ObjectMapper().readTree(resp.body());

                if (!json.path("ok").asBoolean()) {
                    int errorCode = json.path("error_code").asInt();
                    String description = json.path("description").asText();

                    // 429 rate-limit: honour short retry_after, otherwise surface retry delay to queue countdown
                    if (errorCode == 429) {
                        long retryAfterSeconds = Math.max(1L, json.path("parameters").path("retry_after").asLong(3));
                        if (retryAfterSeconds <= 4 && attempt < UPLOAD_MAX_RETRIES - 1) {
                            long retryAfter = retryAfterSeconds * 1000 + (long) (Math.random() * 500);
                            log.warn("Telegram 429 on chunk upload, retrying after {}ms (attempt {})", retryAfter, attempt + 1);
                            Thread.sleep(retryAfter);
                            continue;
                        }
                        throw new TelegramUploadException(
                                429,
                                "RATE_LIMITED",
                                "Telegram rate limited uploads. Retry in " + retryAfterSeconds + "s.",
                                retryAfterSeconds);
                    }
                    // 4xx permanent rejections (e.g. 400 Bad Request, 413 Request Entity Too Large)
                    if (errorCode == 400 || errorCode == 413 || errorCode == 415 || errorCode == 422
                            || (resp.statusCode() >= 400 && resp.statusCode() < 500 && resp.statusCode() != 429)) {
                        int status = (errorCode == 413 || resp.statusCode() == 413) ? 413 : 400;
                        throw new TelegramUploadException(
                                status,
                                "FILE_REJECTED",
                                "Telegram rejected " + method + ": " + description,
                                null);
                    }
                    // 5xx server errors: exponential back-off
                    if (resp.statusCode() >= 500 && attempt < UPLOAD_MAX_RETRIES - 1) {
                        long backoff = 1000L * (long) Math.pow(2, attempt) + (long) (Math.random() * 500);
                        log.warn("Telegram {}  on chunk upload, backing off {}ms (attempt {})",
                                resp.statusCode(), backoff, attempt + 1);
                        Thread.sleep(backoff);
                        continue;
                    }
                    throw new TelegramUploadException(502, "UPLOAD_TRANSIENT_ERROR",
                            "Telegram " + method + " failed: " + description, null);
                }

                com.fasterxml.jackson.databind.JsonNode result = json.path("result");
                long messageId = result.path("message_id").asLong();
                String fileId = extractFileId(result, fieldName);
                String thumbFileId = extractThumbId(result);

                Map<String, Object> out = new HashMap<>();
                out.put("file_id", fileId);
                out.put("message_id", messageId);
                out.put("thumb_file_id", thumbFileId);
                return out;

            } catch (IOException e) {
                lastErr = e;
                if (attempt < UPLOAD_MAX_RETRIES - 1) {
                    long backoff = 1200L * (attempt + 1) + (long) (Math.random() * 500);
                    log.warn("Chunk upload IOException on attempt {}, retrying in {}ms: {}", attempt + 1, backoff, e.getMessage());
                    Thread.sleep(backoff);
                }
            }
        }
        throw lastErr != null ? lastErr : new IOException("Telegram " + method + " failed after " + UPLOAD_MAX_RETRIES + " attempts");
    }

    private String extractFileId(com.fasterxml.jackson.databind.JsonNode result, String fieldName) {
        com.fasterxml.jackson.databind.JsonNode photo = result.path("photo");
        if (photo.isArray() && photo.size() > 0) {
            return photo.get(photo.size() - 1).path("file_id").asText();
        }
        com.fasterxml.jackson.databind.JsonNode doc = result.path("document");
        if (!doc.isMissingNode()) return doc.path("file_id").asText();
        com.fasterxml.jackson.databind.JsonNode video = result.path("video");
        if (!video.isMissingNode()) return video.path("file_id").asText();
        com.fasterxml.jackson.databind.JsonNode audio = result.path("audio");
        if (!audio.isMissingNode()) return audio.path("file_id").asText();
        return "";
    }

    private String extractThumbId(com.fasterxml.jackson.databind.JsonNode result) {
        com.fasterxml.jackson.databind.JsonNode photo = result.path("photo");
        if (photo.isArray() && photo.size() > 0) {
            return photo.get(0).path("file_id").asText(null);
        }
        for (String field : new String[]{"document", "video", "audio"}) {
            com.fasterxml.jackson.databind.JsonNode doc = result.path(field);
            String thumb = doc.path("thumbnail").path("file_id").asText(null);
            if (thumb == null) thumb = doc.path("thumb").path("file_id").asText(null);
            if (thumb != null) return thumb;
        }
        return null;
    }

    private String pickSendMethod(String mime) {
        if (mime.startsWith("image/") && !mime.equals("image/gif") && !mime.equals("image/svg+xml")) return "sendPhoto";
        if (mime.startsWith("video/")) return "sendVideo";
        if (mime.startsWith("audio/")) return "sendAudio";
        return "sendDocument";
    }

    static BodyPublisher buildMultipart(String boundary, String chatId, String caption, String fieldName,
                                        String filename, String mime, MultipartFile blob) {
        String safeName = filename.replaceAll("[\\p{Cntrl}\"\\\\]", "_");
        String safeMime = mime != null && mime.matches("[a-zA-Z0-9.+_-]+/[a-zA-Z0-9.+_-]+")
                ? mime : "application/octet-stream";
        String prefix = "--" + boundary + "\r\nContent-Disposition: form-data; name=\"chat_id\"\r\n\r\n" + chatId
                + "\r\n--" + boundary + "\r\nContent-Disposition: form-data; name=\"caption\"\r\n\r\n" + caption
                + "\r\n--" + boundary + "\r\nContent-Disposition: form-data; name=\"" + fieldName
                + "\"; filename=\"" + safeName + "\"\r\nContent-Type: " + safeMime + "\r\n\r\n";
        BodyPublisher file = BodyPublishers.noBody();
        if (blob.getSize() > 0) {
            file = BodyPublishers.fromPublisher(BodyPublishers.ofInputStream(() -> {
                try {
                    return blob.getInputStream();
                } catch (IOException e) {
                    throw new java.io.UncheckedIOException(e);
                }
            }), blob.getSize());
        }
        return BodyPublishers.concat(BodyPublishers.ofString(prefix), file,
                BodyPublishers.ofString("\r\n--" + boundary + "--\r\n"));
    }

    private Map<String, Object> uploadReceiptResponse(
            Map<String, Object> telegramResult, int index, long size, String scope) {
        String fileId = (String) telegramResult.get("file_id");
        Number messageId = (Number) telegramResult.get("message_id");
        String thumbFileId = (String) telegramResult.get("thumb_file_id");
        String receipt = uploadReceipts.issue(fileId, messageId.longValue(), size, index, thumbFileId, scope);
        return Map.of("index", index, "size", size, "receipt", receipt);
    }

    private String sharedUploadFolderId(Map<String, Object> body, FolderShareRow share) {
        Object rawFolderId = body.get("folder_id");
        if (rawFolderId != null && !(rawFolderId instanceof String)) return null;
        String folderId = (String) rawFolderId;
        if (folderId == null || folderId.isBlank() || "null".equals(folderId)) {
            folderId = share.getFolderId();
        }
        return isFolderInShareTree(folderId, share.getFolderId()) ? folderId : null;
    }

    private Map<String, Object> publicFileDto(FileRow file) {
        Map<String, Object> dto = new LinkedHashMap<>();
        dto.put("id", file.getId());
        dto.put("filename", file.getFilename());
        dto.put("mime", file.getMime());
        dto.put("size_bytes", file.getSizeBytes());
        dto.put("kind", file.getKind());
        dto.put("tags", file.getTags());
        dto.put("has_thumbnail", file.getThumbFileId() != null);
        dto.put("folder_id", file.getFolderId());
        dto.put("created_at", file.getCreatedAt());
        dto.put("updated_at", file.getUpdatedAt());
        return dto;
    }

    private ResponseEntity<?> doFinalize(Map<String, Object> body, String uploadScope, String fallbackScope) {
        try {
            Object rawPartsValue = body.get("parts");
            if (!(rawPartsValue instanceof List<?> rawParts) || rawParts.isEmpty()) {
                return ResponseEntity.badRequest().body(Map.of("error", "upload parts required"));
            }
            Object filenameValue = body.get("filename");
            if (!(filenameValue instanceof String filename) || filename.isBlank()) {
                return ResponseEntity.badRequest().body(Map.of("error", "filename required"));
            }
            String mime = (String) body.getOrDefault("mime", "application/octet-stream");
            if (!(body.get("size") instanceof Number sizeValue) || sizeValue.longValue() < 0) {
                return ResponseEntity.badRequest().body(Map.of("error", "valid size required"));
            }
            long size = sizeValue.longValue();
            String folderId = (String) body.get("folder_id");
            if ("null".equals(folderId) || "root".equals(folderId) || (folderId != null && folderId.isBlank())) {
                folderId = null;
            }
            String uploadId = body.get("uploadId") instanceof String s ? s : null;
            String sha256 = body.get("sha256") instanceof String s && !s.isBlank()
                    ? s.trim().toLowerCase(Locale.ROOT) : null;
            String originalPath = body.get("original_path") instanceof String s && !s.isBlank()
                    ? s.trim() : null;
            boolean allowDuplicate = Boolean.TRUE.equals(body.get("allow_duplicate"));

            List<UploadReceiptService.ReceiptClaims> claims = new ArrayList<>();
            List<Integer> invalidParts = new ArrayList<>();
            for (int i = 0; i < rawParts.size(); i++) {
                Object rawPart = rawParts.get(i);
                UploadReceiptService.ReceiptClaims verified = null;
                if (rawPart instanceof Map<?, ?> part && part.get("receipt") instanceof String receipt) {
                    verified = uploadReceipts.verify(receipt, uploadScope);
                    if (verified == null && fallbackScope != null) {
                        verified = uploadReceipts.verify(receipt, fallbackScope);
                    }
                }
                if (verified == null) invalidParts.add(i);
                else claims.add(verified);
            }
            if (!invalidParts.isEmpty()) {
                return ResponseEntity.badRequest().body(Map.of(
                        "error", "UPLOAD_RECEIPT_INVALID", "invalidParts", invalidParts,
                        "message", "Upload receipt is invalid or expired"));
            }
            claims.sort(Comparator.comparingInt(UploadReceiptService.ReceiptClaims::index));
            long verifiedSize = 0;
            for (int i = 0; i < claims.size(); i++) {
                UploadReceiptService.ReceiptClaims claim = claims.get(i);
                if (claim.index() != i || claim.size() > size - verifiedSize) {
                    return ResponseEntity.badRequest().body(Map.of("error", "upload parts do not match declared size"));
                }
                verifiedSize += claim.size();
            }
            if (verifiedSize != size) {
                return ResponseEntity.badRequest().body(Map.of("error", "upload parts do not match declared size"));
            }

            List<FileRow.FilePart> fileParts = claims.stream().map(claim -> FileRow.FilePart.builder()
                    .index(claim.index())
                    .fileId(claim.fileId())
                    .messageId(claim.messageId())
                    .size(claim.size())
                    .build()
            ).toList();

            // Duplicate check
            if (!allowDuplicate) {
                boolean folderIsNull = folderId == null;
                FileRow duplicate = filesDb.findDuplicateFile(filename, size, folderId, folderIsNull);
                if (duplicate != null) {
                    if (fileParts.equals(duplicate.getParts())) {
                        if (uploadSessions != null && uploadId != null) {
                            uploadSessions.markCompleted(uploadId, uploadScope, duplicate.getId());
                        }
                        return ResponseEntity.ok(Map.of("file", duplicate));
                    }
                    return ResponseEntity.status(409).body(Map.of(
                            "error", "DUPLICATE_FILE",
                            "message", "A file named \"" + filename + "\" (" + size + " bytes) already exists",
                            "existingFile", duplicate
                    ));
                }
                if (sha256 != null) {
                    FileRow shaDup = filesDb.findDuplicateBySha256(sha256, folderId, folderIsNull);
                    if (shaDup != null) {
                        if (fileParts.equals(shaDup.getParts())) {
                            if (uploadSessions != null && uploadId != null) {
                                uploadSessions.markCompleted(uploadId, uploadScope, shaDup.getId());
                            }
                            return ResponseEntity.ok(Map.of("file", shaDup));
                        }
                        return ResponseEntity.status(409).body(Map.of(
                                "error", "DUPLICATE_FILE",
                                "message", "An identical file (matching SHA-256) already exists in this folder as \"" + shaDup.getFilename() + "\"",
                                "existingFile", shaDup
                        ));
                    }
                }
            }

            Map<String, Object> row = new HashMap<>();
            row.put("filename", filename);
            row.put("mime", mime != null ? mime : "application/octet-stream");
            row.put("size_bytes", size);
            row.put("kind", TelegramService.kindFromMime(mime != null ? mime : ""));
            row.put("parts", fileParts);
            row.put("tags", List.of());
            row.put("thumb_file_id", claims.get(0).thumbFileId());
            row.put("folder_id", folderId);
            if (sha256 != null) row.put("sha256", sha256);
            if (originalPath != null) row.put("original_path", originalPath);

            FileRow file = filesDb.insertFile(row);
            if (file == null || !Objects.equals(folderId, file.getFolderId())) {
                return ResponseEntity.status(500).body(Map.of(
                        "error", "FOLDER_VERIFICATION_FAILED",
                        "message", "Saved file folder could not be verified"));
            }
            if (uploadSessions != null && uploadId != null) {
                uploadSessions.markCompleted(uploadId, uploadScope, file.getId());
            }
            return ResponseEntity.ok(Map.of("file", file));
        } catch (Exception e) {
            log.error("doFinalize error", e);
            return ResponseEntity.status(500).body(Map.of("error", e.getMessage()));
        }
    }

    private boolean isFolderInShareTree(String folderId, String rootFolderId) {
        if (folderId == null) return false;
        if (folderId.equals(rootFolderId)) return true;
        try {
            return foldersDb.isFolderDescendantOf(folderId, rootFolderId);
        } catch (Exception e) {
            return false;
        }
    }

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

    private Map<String, Object> errorMap(Exception e) {
        String msg = e.getMessage();
        return Map.of("error", msg != null ? msg : e.getClass().getSimpleName());
    }
}
