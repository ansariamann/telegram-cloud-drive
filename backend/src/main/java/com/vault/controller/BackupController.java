package com.vault.controller;

import com.vault.model.FileRow;
import com.vault.service.FilesDbService;
import com.vault.service.FoldersDbService;
import jakarta.servlet.http.HttpServletRequest;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;

import java.util.*;

@RestController
@RequestMapping("/api/backup")
public class BackupController {

    private static final Logger log = LoggerFactory.getLogger(BackupController.class);

    private final FilesDbService filesDb;
    private final FoldersDbService foldersDb;
    private final AuthController auth;

    public BackupController(FilesDbService filesDb, FoldersDbService foldersDb, AuthController auth) {
        this.filesDb = filesDb;
        this.foldersDb = foldersDb;
        this.auth = auth;
    }

    @PostMapping("/preview")
    public ResponseEntity<?> previewBackup(
            @RequestBody Map<String, Object> body,
            HttpServletRequest request) {

        if (!auth.isUnlocked(request)) return ResponseEntity.status(401).body(Map.of("error", "locked"));
        try {
            String targetFolderId = body.get("targetFolderId") instanceof String s ? s : null;
            if ("null".equals(targetFolderId) || "root".equals(targetFolderId) || (targetFolderId != null && targetFolderId.isBlank())) {
                targetFolderId = null;
            }

            @SuppressWarnings("unchecked")
            List<Map<String, Object>> rawFiles = (List<Map<String, Object>>) body.get("files");
            if (rawFiles == null) rawFiles = List.of();

            Map<String, String> folderPathMap = foldersDb.buildFolderPathMap();
            String targetFolderPath = targetFolderId != null ? folderPathMap.getOrDefault(targetFolderId, "/") : "/";
            String targetPrefix = "/".equals(targetFolderPath) ? "" : targetFolderPath;

            List<FileRow> existingFiles = filesDb.listAllFiles(null, "created_desc");
            FileController.enrichPaths(existingFiles, folderPathMap);

            Map<String, FileRow> bySha256 = new HashMap<>();
            Map<String, FileRow> byFullPath = new HashMap<>();
            for (FileRow existing : existingFiles) {
                if (existing.getSha256() != null && !existing.getSha256().isBlank()) {
                    bySha256.putIfAbsent(existing.getSha256().trim().toLowerCase(Locale.ROOT), existing);
                }
                if (existing.getFullPath() != null) {
                    byFullPath.putIfAbsent(existing.getFullPath().toLowerCase(Locale.ROOT), existing);
                }
            }

            List<Map<String, Object>> classified = new ArrayList<>();
            long newBytes = 0, backedUpBytes = 0, excludedBytes = 0, blockedBytes = 0;
            int newCount = 0, backedUpCount = 0, excludedCount = 0, blockedCount = 0;

            for (Map<String, Object> item : rawFiles) {
                if (item == null) continue;
                String relativePath = item.get("relativePath") instanceof String s ? s : "";
                String filename = item.get("filename") instanceof String s ? s : relativePath;
                long size = item.get("size") instanceof Number n ? n.longValue() : 0L;
                String sha256 = item.get("sha256") instanceof String s && !s.isBlank()
                        ? s.trim().toLowerCase(Locale.ROOT) : null;
                boolean excluded = Boolean.TRUE.equals(item.get("excluded"));
                String excludeReason = item.get("excludeReason") instanceof String s ? s : null;
                boolean blocked = Boolean.TRUE.equals(item.get("blocked"));
                String blockReason = item.get("blockReason") instanceof String s ? s : null;

                String normalizedRel = relativePath.replace('\\', '/').replaceAll("^/+", "");
                String expectedVaultPath = targetPrefix + "/" + normalizedRel;

                String status;
                String reason = null;
                String matchedPath = null;
                String matchedFileId = null;

                if (blocked || size == 0) {
                    status = "blocked";
                    reason = blockReason != null ? blockReason : (size == 0 ? "Empty file (0 bytes) is rejected by Telegram" : "Blocked");
                    blockedCount++;
                    blockedBytes += size;
                } else if (excluded) {
                    status = "excluded";
                    reason = excludeReason != null ? excludeReason : "Matched exclusion rule";
                    excludedCount++;
                    excludedBytes += size;
                } else if (sha256 != null && bySha256.containsKey(sha256)) {
                    FileRow match = bySha256.get(sha256);
                    status = "already_backed_up";
                    matchedFileId = match.getId();
                    matchedPath = match.getFullPath();
                    reason = "Exact SHA-256 duplicate of " + match.getFullPath();
                    backedUpCount++;
                    backedUpBytes += size;
                } else {
                    FileRow pathMatch = byFullPath.get(expectedVaultPath.toLowerCase(Locale.ROOT));
                    if (pathMatch != null && pathMatch.getSizeBytes() == size
                            && (sha256 == null || pathMatch.getSha256() == null)) {
                        status = "already_backed_up";
                        matchedFileId = pathMatch.getId();
                        matchedPath = pathMatch.getFullPath();
                        reason = "Already exists at " + pathMatch.getFullPath();
                        backedUpCount++;
                        backedUpBytes += size;
                    } else {
                        status = "new";
                        if (pathMatch != null && sha256 != null && pathMatch.getSha256() != null
                                && !sha256.equalsIgnoreCase(pathMatch.getSha256())) {
                            reason = "Modified content (SHA-256 differs from existing file)";
                        } else {
                            reason = "Ready to back up";
                        }
                        newCount++;
                        newBytes += size;
                    }
                }

                Map<String, Object> entry = new LinkedHashMap<>();
                entry.put("relativePath", normalizedRel);
                entry.put("filename", filename);
                entry.put("size", size);
                entry.put("sha256", sha256);
                entry.put("status", status);
                entry.put("reason", reason);
                entry.put("expectedVaultPath", expectedVaultPath);
                if (matchedPath != null) entry.put("matchedPath", matchedPath);
                if (matchedFileId != null) entry.put("matchedFileId", matchedFileId);
                classified.add(entry);
            }

            Map<String, Object> summary = new LinkedHashMap<>();
            summary.put("new", Map.of("count", newCount, "bytes", newBytes));
            summary.put("already_backed_up", Map.of("count", backedUpCount, "bytes", backedUpBytes));
            summary.put("excluded", Map.of("count", excludedCount, "bytes", excludedBytes));
            summary.put("blocked", Map.of("count", blockedCount, "bytes", blockedBytes));
            summary.put("total", Map.of(
                    "count", newCount + backedUpCount + excludedCount + blockedCount,
                    "bytes", newBytes + backedUpBytes + excludedBytes + blockedBytes));

            return ResponseEntity.ok(Map.of(
                    "targetFolderPath", targetFolderPath,
                    "summary", summary,
                    "items", classified));
        } catch (Exception e) {
            log.error("previewBackup error", e);
            return ResponseEntity.status(500).body(Map.of("error", e.getMessage()));
        }
    }

    @GetMapping("/index")
    public ResponseEntity<?> getBackupIndex(HttpServletRequest request) {
        if (!auth.isUnlocked(request)) return ResponseEntity.status(401).body(Map.of("error", "locked"));
        try {
            Map<String, String> folderPathMap = foldersDb.buildFolderPathMap();
            List<FileRow> files = filesDb.listAllFiles(null, "created_desc");
            FileController.enrichPaths(files, folderPathMap);
            return ResponseEntity.ok(Map.of("files", files));
        } catch (Exception e) {
            log.error("getBackupIndex error", e);
            return ResponseEntity.status(500).body(Map.of("error", e.getMessage()));
        }
    }
}
