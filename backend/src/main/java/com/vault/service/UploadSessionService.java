package com.vault.service;

import com.fasterxml.jackson.annotation.JsonIgnoreProperties;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Service;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.nio.file.StandardCopyOption;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.*;

@Service
public class UploadSessionService {

    private static final Logger log = LoggerFactory.getLogger(UploadSessionService.class);
    private static final long INCOMPLETE_TTL_MS = 7L * 24 * 60 * 60 * 1000;
    private static final long COMPLETED_TTL_MS = 24L * 60 * 60 * 1000;

    private final ObjectMapper objectMapper;
    private final UploadReceiptService uploadReceipts;
    private final Path stateFile;
    private final Map<String, UploadSession> sessions = new LinkedHashMap<>();

    @Autowired
    public UploadSessionService(ObjectMapper objectMapper, UploadReceiptService uploadReceipts) {
        this(objectMapper, uploadReceipts, defaultStateFile());
    }

    public UploadSessionService(ObjectMapper objectMapper, UploadReceiptService uploadReceipts, Path stateFile) {
        this.objectMapper = objectMapper;
        this.uploadReceipts = uploadReceipts;
        this.stateFile = stateFile;
        loadFromDisk();
    }

    private static Path defaultStateFile() {
        String dir = System.getProperty("VAULT_DATA_DIR");
        if (dir == null || dir.isBlank()) {
            dir = System.getenv("VAULT_DATA_DIR");
        }
        if (dir == null || dir.isBlank()) {
            dir = ".vault-data";
        }
        return Paths.get(dir, "upload-sessions.json");
    }

    public synchronized UploadSession initOrResume(
            String requestedUploadId,
            String scope,
            String filename,
            long size,
            long lastModified,
            String folderId,
            String originalPath,
            String sha256,
            String mime,
            int totalParts,
            long chunkSize) {

        pruneExpiredLocked();
        String normalizedFolder = normalizeFolderId(folderId);
        String fingerprint = buildFingerprint(scope, normalizedFolder, filename, size, lastModified, originalPath, sha256);

        UploadSession existing = null;
        if (requestedUploadId != null && !requestedUploadId.isBlank()) {
            UploadSession byId = sessions.get(requestedUploadId);
            if (byId != null && Objects.equals(byId.scope, scope)) {
                existing = byId;
            }
        }
        if (existing == null) {
            for (UploadSession candidate : sessions.values()) {
                if (Objects.equals(candidate.fingerprint, fingerprint) && Objects.equals(candidate.scope, scope)) {
                    existing = candidate;
                    break;
                }
            }
        }

        long now = System.currentTimeMillis();
        if (existing != null) {
            pruneInvalidReceiptsLocked(existing);
            if (sha256 != null && !sha256.isBlank()) existing.sha256 = sha256;
            if (originalPath != null && !originalPath.isBlank()) existing.originalPath = originalPath;
            existing.updatedAt = now;
            persistLocked();
            return copyOf(existing);
        }

        UploadSession created = new UploadSession();
        created.uploadId = UUID.randomUUID().toString();
        created.fingerprint = fingerprint;
        created.scope = scope;
        created.filename = filename;
        created.mime = mime != null && !mime.isBlank() ? mime : "application/octet-stream";
        created.size = size;
        created.lastModified = lastModified;
        created.folderId = normalizedFolder;
        created.originalPath = originalPath;
        created.sha256 = sha256;
        created.totalParts = Math.max(1, totalParts);
        created.chunkSize = chunkSize > 0 ? chunkSize : 19L * 1024 * 1024;
        created.status = "uploading";
        created.confirmedParts = new TreeMap<>();
        created.createdAt = now;
        created.updatedAt = now;

        sessions.put(created.uploadId, created);
        persistLocked();
        return copyOf(created);
    }

    public synchronized UploadSession getSession(String uploadId, String scope) {
        if (uploadId == null || uploadId.isBlank()) return null;
        UploadSession session = sessions.get(uploadId);
        if (session == null || !Objects.equals(session.scope, scope)) return null;
        if (pruneInvalidReceiptsLocked(session)) {
            persistLocked();
        }
        return copyOf(session);
    }

    public synchronized void recordConfirmedPart(
            String uploadId,
            String scope,
            int index,
            long size,
            String fileId,
            long messageId,
            String thumbFileId,
            String receipt) {

        if (uploadId == null || uploadId.isBlank()) return;
        UploadSession session = sessions.get(uploadId);
        if (session == null || !Objects.equals(session.scope, scope)) return;
        if (session.confirmedParts == null) session.confirmedParts = new TreeMap<>();
        ConfirmedPart part = new ConfirmedPart();
        part.index = index;
        part.size = size;
        part.fileId = fileId;
        part.messageId = messageId;
        part.thumbFileId = thumbFileId;
        part.receipt = receipt;
        part.confirmedAt = System.currentTimeMillis();
        session.confirmedParts.put(index, part);
        session.updatedAt = System.currentTimeMillis();
        persistLocked();
    }

    public synchronized void markCompleted(String uploadId, String scope, String savedFileId) {
        if (uploadId == null || uploadId.isBlank()) return;
        UploadSession session = sessions.get(uploadId);
        if (session == null || !Objects.equals(session.scope, scope)) return;
        session.status = "completed";
        session.savedFileId = savedFileId;
        session.updatedAt = System.currentTimeMillis();
        persistLocked();
    }

    public synchronized boolean deleteSession(String uploadId, String scope) {
        if (uploadId == null || uploadId.isBlank()) return false;
        UploadSession session = sessions.get(uploadId);
        if (session == null || !Objects.equals(session.scope, scope)) return false;
        sessions.remove(uploadId);
        persistLocked();
        return true;
    }

    public synchronized List<UploadSession> listActiveSessions(String scope) {
        pruneExpiredLocked();
        List<UploadSession> out = new ArrayList<>();
        for (UploadSession s : sessions.values()) {
            if (Objects.equals(s.scope, scope) && !"completed".equals(s.status)) {
                pruneInvalidReceiptsLocked(s);
                out.add(copyOf(s));
            }
        }
        return out;
    }

    private boolean pruneInvalidReceiptsLocked(UploadSession session) {
        if (session.confirmedParts == null || session.confirmedParts.isEmpty() || "completed".equals(session.status)) {
            return false;
        }
        boolean changed = false;
        Iterator<Map.Entry<Integer, ConfirmedPart>> it = session.confirmedParts.entrySet().iterator();
        while (it.hasNext()) {
            ConfirmedPart part = it.next().getValue();
            if (part == null || part.receipt == null || uploadReceipts.verify(part.receipt, session.scope) == null) {
                it.remove();
                changed = true;
            }
        }
        return changed;
    }

    private void pruneExpiredLocked() {
        long now = System.currentTimeMillis();
        boolean removed = sessions.values().removeIf(s -> {
            long ttl = "completed".equals(s.status) ? COMPLETED_TTL_MS : INCOMPLETE_TTL_MS;
            return now - s.updatedAt > ttl;
        });
        if (removed) persistLocked();
    }

    private static String normalizeFolderId(String folderId) {
        if (folderId == null || folderId.isBlank() || "null".equals(folderId) || "root".equals(folderId)) {
            return null;
        }
        return folderId;
    }

    private static String buildFingerprint(
            String scope,
            String folderId,
            String filename,
            long size,
            long lastModified,
            String originalPath,
            String sha256) {
        String identity = (sha256 != null && !sha256.isBlank())
                ? "sha256:" + sha256.toLowerCase(Locale.ROOT)
                : "lm:" + lastModified + "|path:" + (originalPath != null && !originalPath.isBlank() ? originalPath : filename);
        String raw = String.join("\u0000",
                scope != null ? scope : "",
                folderId != null ? folderId : "root",
                filename != null ? filename : "",
                Long.toString(size),
                identity);
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256").digest(raw.getBytes(StandardCharsets.UTF_8));
            return HexFormat.of().formatHex(digest);
        } catch (NoSuchAlgorithmException e) {
            return Integer.toHexString(raw.hashCode());
        }
    }

    private void loadFromDisk() {
        if (stateFile == null || !Files.exists(stateFile)) return;
        try {
            String content = Files.readString(stateFile, StandardCharsets.UTF_8);
            if (content.isBlank()) return;
            List<UploadSession> loaded = objectMapper.readValue(content, new TypeReference<>() {});
            for (UploadSession s : loaded) {
                if (s != null && s.uploadId != null) {
                    if (s.confirmedParts == null) s.confirmedParts = new TreeMap<>();
                    sessions.put(s.uploadId, s);
                }
            }
        } catch (Exception e) {
            log.warn("Could not load upload sessions from {}: {}", stateFile, e.getMessage());
        }
    }

    private void persistLocked() {
        if (stateFile == null) return;
        try {
            Path parent = stateFile.getParent();
            if (parent != null) Files.createDirectories(parent);
            Path tmp = stateFile.resolveSibling(stateFile.getFileName() + ".tmp");
            byte[] json = objectMapper.writerWithDefaultPrettyPrinter().writeValueAsBytes(sessions.values());
            Files.write(tmp, json);
            try {
                Files.move(tmp, stateFile, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
            } catch (IOException atomicUnsupported) {
                Files.move(tmp, stateFile, StandardCopyOption.REPLACE_EXISTING);
            }
        } catch (Exception e) {
            log.warn("Could not persist upload sessions to {}: {}", stateFile, e.getMessage());
        }
    }

    private static UploadSession copyOf(UploadSession src) {
        UploadSession copy = new UploadSession();
        copy.uploadId = src.uploadId;
        copy.fingerprint = src.fingerprint;
        copy.scope = src.scope;
        copy.filename = src.filename;
        copy.mime = src.mime;
        copy.size = src.size;
        copy.lastModified = src.lastModified;
        copy.folderId = src.folderId;
        copy.originalPath = src.originalPath;
        copy.sha256 = src.sha256;
        copy.totalParts = src.totalParts;
        copy.chunkSize = src.chunkSize;
        copy.status = src.status;
        copy.savedFileId = src.savedFileId;
        copy.createdAt = src.createdAt;
        copy.updatedAt = src.updatedAt;
        copy.confirmedParts = new TreeMap<>();
        if (src.confirmedParts != null) {
            for (Map.Entry<Integer, ConfirmedPart> entry : src.confirmedParts.entrySet()) {
                ConfirmedPart p = entry.getValue();
                if (p != null) {
                    ConfirmedPart cp = new ConfirmedPart();
                    cp.index = p.index;
                    cp.size = p.size;
                    cp.fileId = p.fileId;
                    cp.messageId = p.messageId;
                    cp.thumbFileId = p.thumbFileId;
                    cp.receipt = p.receipt;
                    cp.confirmedAt = p.confirmedAt;
                    copy.confirmedParts.put(entry.getKey(), cp);
                }
            }
        }
        return copy;
    }

    @JsonIgnoreProperties(ignoreUnknown = true)
    public static class UploadSession {
        public String uploadId;
        public String fingerprint;
        public String scope;
        public String filename;
        public String mime;
        public long size;
        public long lastModified;
        public String folderId;
        public String originalPath;
        public String sha256;
        public int totalParts;
        public long chunkSize;
        public String status;
        public String savedFileId;
        public long createdAt;
        public long updatedAt;
        public Map<Integer, ConfirmedPart> confirmedParts = new TreeMap<>();

        public long confirmedBytes() {
            if (confirmedParts == null) return 0L;
            return confirmedParts.values().stream().mapToLong(p -> p.size).sum();
        }
    }

    @JsonIgnoreProperties(ignoreUnknown = true)
    public static class ConfirmedPart {
        public int index;
        public long size;
        public String fileId;
        public long messageId;
        public String thumbFileId;
        public String receipt;
        public long confirmedAt;
    }
}
