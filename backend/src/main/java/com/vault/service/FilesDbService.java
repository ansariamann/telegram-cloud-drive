package com.vault.service;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.vault.model.FileRow;
import org.springframework.stereotype.Service;

import java.io.IOException;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.*;

/**
 * Java port of files-db.server.ts
 * Talks to Supabase REST API directly using Java HttpClient.
 */
@Service
public class FilesDbService {

    private static final String TAG_SHA256_PREFIX = "__sha256:";
    private static final String TAG_ORIGPATH_PREFIX = "__origpath:";

    private final ObjectMapper objectMapper;
    private final HttpClient httpClient;
    private volatile boolean extendedColumnsSupported = true;

    public FilesDbService(ObjectMapper objectMapper) {
        this.objectMapper = objectMapper;
        this.httpClient = HttpClient.newBuilder()
                .connectTimeout(Duration.ofSeconds(10))
                .build();
    }

    private String supabaseUrl() {
        String url = System.getProperty("SUPABASE_URL");
        if (url == null || url.isBlank()) throw new IllegalStateException("SUPABASE_URL not set");
        return url.replaceAll("/$", "");
    }

    private String serviceRoleKey() {
        String key = System.getProperty("SUPABASE_SERVICE_ROLE_KEY");
        if (key == null || key.isBlank()) throw new IllegalStateException("SUPABASE_SERVICE_ROLE_KEY not set");
        return key;
    }

    private HttpRequest.Builder baseRequest(String path) {
        return HttpRequest.newBuilder()
                .uri(URI.create(supabaseUrl() + "/rest/v1/" + path))
                .timeout(Duration.ofSeconds(30))
                .header("apikey", serviceRoleKey())
                .header("Authorization", "Bearer " + serviceRoleKey())
                .header("Content-Type", "application/json")
                .header("Accept", "application/json");
    }

    private static String urlEncode(String val) {
        return URLEncoder.encode(val, StandardCharsets.UTF_8).replace("+", "%20");
    }

    private List<FileRow> parseFileRows(String body) throws IOException {
        JsonNode arr = objectMapper.readTree(body);
        List<FileRow> rows = new ArrayList<>();
        for (JsonNode node : arr) {
            FileRow row = objectMapper.treeToValue(node, FileRow.class);
            unpackInternalTags(row);
            rows.add(row);
        }
        return rows;
    }

    static void unpackInternalTags(FileRow row) {
        if (row == null) return;
        List<String> tags = row.getTags();
        if (tags != null && !tags.isEmpty()) {
            List<String> cleanTags = new ArrayList<>();
            for (String tag : tags) {
                if (tag == null) continue;
                if (tag.startsWith(TAG_SHA256_PREFIX)) {
                    if (row.getSha256() == null || row.getSha256().isBlank()) {
                        row.setSha256(tag.substring(TAG_SHA256_PREFIX.length()));
                    }
                } else if (tag.startsWith(TAG_ORIGPATH_PREFIX)) {
                    if (row.getOriginalPath() == null || row.getOriginalPath().isBlank()) {
                        try {
                            byte[] decoded = Base64.getUrlDecoder().decode(tag.substring(TAG_ORIGPATH_PREFIX.length()));
                            row.setOriginalPath(new String(decoded, StandardCharsets.UTF_8));
                        } catch (IllegalArgumentException ignored) {
                        }
                    }
                } else {
                    cleanTags.add(tag);
                }
            }
            row.setTags(cleanTags);
        }
        if (row.getRestoreStatus() == null) {
            row.setRestoreStatus(computeRestoreStatus(row));
        }
    }

    public static String computeRestoreStatus(FileRow file) {
        if (file == null || file.getParts() == null || file.getParts().isEmpty()) {
            return "Missing parts";
        }
        long partsTotal = 0L;
        Set<Integer> indices = new HashSet<>();
        for (FileRow.FilePart part : file.getParts()) {
            if (part == null || part.getFileId() == null || part.getFileId().isBlank()) {
                return "Incomplete";
            }
            partsTotal += part.getSize();
            indices.add(part.getIndex());
        }
        for (int i = 0; i < file.getParts().size(); i++) {
            if (!indices.contains(i)) {
                return "Incomplete";
            }
        }
        if (partsTotal != file.getSizeBytes()) {
            return "Size mismatch";
        }
        if (file.getSha256() != null && !file.getSha256().isBlank()) {
            return "Verified";
        }
        return "Ready (no hash)";
    }

    // ─── List files ────────────────────────────────────────────────────────────

    public List<FileRow> listFiles(String q, String kind, String sort, String folderId, boolean folderIdIsNull)
            throws IOException, InterruptedException {

        StringBuilder query = new StringBuilder("files?select=*");

        if (q != null && !q.isBlank()) {
            query.append("&filename=ilike.%25").append(urlEncode(q)).append("%25");
        }
        if (kind != null && !kind.equals("all")) {
            query.append("&kind=eq.").append(urlEncode(kind));
        }
        if (folderIdIsNull) {
            query.append("&folder_id=is.null");
        } else if (folderId != null) {
            query.append("&folder_id=eq.").append(urlEncode(folderId));
        }

        appendOrder(query, sort);
        query.append("&limit=1000");

        HttpRequest request = baseRequest(query.toString()).GET().build();
        HttpResponse<String> response = httpClient.send(request, HttpResponse.BodyHandlers.ofString());
        if (response.statusCode() >= 400) {
            throw new IOException("Supabase listFiles error: " + response.statusCode() + " " + response.body());
        }
        return parseFileRows(response.body());
    }

    public List<FileRow> listAllFiles(String kind, String sort) throws IOException, InterruptedException {
        List<FileRow> all = new ArrayList<>();
        int offset = 0;
        final int pageSize = 1000;
        while (true) {
            StringBuilder query = new StringBuilder("files?select=*");
            if (kind != null && !kind.isBlank() && !kind.equals("all")) {
                query.append("&kind=eq.").append(urlEncode(kind));
            }
            appendOrder(query, sort);
            query.append("&limit=").append(pageSize).append("&offset=").append(offset);

            HttpRequest request = baseRequest(query.toString()).GET().build();
            HttpResponse<String> response = httpClient.send(request, HttpResponse.BodyHandlers.ofString());
            if (response.statusCode() >= 400) {
                throw new IOException("Supabase listAllFiles error: " + response.statusCode() + " " + response.body());
            }
            List<FileRow> page = parseFileRows(response.body());
            all.addAll(page);
            if (page.size() < pageSize) break;
            offset += pageSize;
        }
        return all;
    }

    private static void appendOrder(StringBuilder query, String sort) {
        String orderCol = "created_at";
        boolean ascending = false;
        if (sort != null) {
            switch (sort) {
                case "created_asc" -> { orderCol = "created_at"; ascending = true; }
                case "name_asc" -> { orderCol = "filename"; ascending = true; }
                case "name_desc" -> { orderCol = "filename"; ascending = false; }
                case "size_desc" -> { orderCol = "size_bytes"; ascending = false; }
                case "size_asc" -> { orderCol = "size_bytes"; ascending = true; }
                default -> { orderCol = "created_at"; ascending = false; }
            }
        }
        query.append("&order=").append(orderCol).append(ascending ? ".asc" : ".desc");
    }

    // ─── Get file by id ────────────────────────────────────────────────────────

    public FileRow getFile(String id) throws IOException, InterruptedException {
        HttpRequest request = baseRequest("files?id=eq." + urlEncode(id) + "&select=*")
                .GET()
                .build();
        HttpResponse<String> response = httpClient.send(request, HttpResponse.BodyHandlers.ofString());
        if (response.statusCode() >= 400) {
            throw new IOException("Supabase getFile error: " + response.statusCode());
        }
        List<FileRow> rows = parseFileRows(response.body());
        return rows.isEmpty() ? null : rows.get(0);
    }

    // ─── Find duplicate ────────────────────────────────────────────────────────

    public FileRow findDuplicateFile(String filename, long sizeBytes, String folderId, boolean folderIdIsNull)
            throws IOException, InterruptedException {

        StringBuilder query = new StringBuilder("files?select=*");
        query.append("&filename=eq.").append(urlEncode(filename));
        query.append("&size_bytes=eq.").append(sizeBytes);
        if (folderIdIsNull) {
            query.append("&folder_id=is.null");
        } else if (folderId != null) {
            query.append("&folder_id=eq.").append(urlEncode(folderId));
        }
        query.append("&limit=1");

        HttpRequest request = baseRequest(query.toString()).GET().build();
        HttpResponse<String> response = httpClient.send(request, HttpResponse.BodyHandlers.ofString());
        if (response.statusCode() >= 400) {
            throw new IOException("Supabase findDuplicate error: " + response.statusCode());
        }
        List<FileRow> rows = parseFileRows(response.body());
        return rows.isEmpty() ? null : rows.get(0);
    }

    public FileRow findDuplicateBySha256(String sha256, String folderId, boolean folderIdIsNull)
            throws IOException, InterruptedException {
        if (sha256 == null || sha256.isBlank()) return null;
        String normalized = sha256.trim().toLowerCase(Locale.ROOT);
        if (extendedColumnsSupported) {
            StringBuilder query = new StringBuilder("files?select=*");
            query.append("&sha256=eq.").append(urlEncode(normalized));
            if (folderIdIsNull) {
                query.append("&folder_id=is.null");
            } else if (folderId != null) {
                query.append("&folder_id=eq.").append(urlEncode(folderId));
            }
            query.append("&limit=1");
            HttpRequest request = baseRequest(query.toString()).GET().build();
            HttpResponse<String> response = httpClient.send(request, HttpResponse.BodyHandlers.ofString());
            if (response.statusCode() < 400) {
                List<FileRow> rows = parseFileRows(response.body());
                if (!rows.isEmpty()) return rows.get(0);
            } else if (isMissingExtendedColumnError(response.statusCode(), response.body())) {
                extendedColumnsSupported = false;
            }
        }
        // Fallback scan for legacy tag-encoded hashes or when extended columns aren't migrated
        for (FileRow f : listAllFiles(null, "created_desc")) {
            if (normalized.equalsIgnoreCase(f.getSha256())) {
                boolean sameFolder = folderIdIsNull
                        ? (f.getFolderId() == null)
                        : Objects.equals(folderId, f.getFolderId());
                if (sameFolder) return f;
            }
        }
        return null;
    }

    // ─── Insert file ────────────────────────────────────────────────────────────

    public FileRow insertFile(Map<String, Object> row) throws IOException, InterruptedException {
        Map<String, Object> payload = prepareRowPayload(row, extendedColumnsSupported);
        HttpResponse<String> response = sendInsert(payload);
        if (response.statusCode() >= 400 && extendedColumnsSupported
                && isMissingExtendedColumnError(response.statusCode(), response.body())) {
            extendedColumnsSupported = false;
            payload = prepareRowPayload(row, false);
            response = sendInsert(payload);
        }
        if (response.statusCode() >= 400) {
            throw new IOException("Supabase insertFile error: " + response.statusCode() + " " + response.body());
        }
        List<FileRow> rows = parseFileRows(response.body());
        return rows.isEmpty() ? null : rows.get(0);
    }

    private HttpResponse<String> sendInsert(Map<String, Object> payload) throws IOException, InterruptedException {
        String body = objectMapper.writeValueAsString(payload);
        HttpRequest request = baseRequest("files?select=*")
                .header("Prefer", "return=representation")
                .POST(HttpRequest.BodyPublishers.ofString(body))
                .build();
        return httpClient.send(request, HttpResponse.BodyHandlers.ofString());
    }

    // ─── Update file ────────────────────────────────────────────────────────────

    public FileRow updateFile(String id, Map<String, Object> patch) throws IOException, InterruptedException {
        Map<String, Object> payload = prepareRowPayload(patch, extendedColumnsSupported);
        String path = "files?id=eq." + urlEncode(id) + "&select=*";
        HttpResponse<String> response = sendPatch(path, payload);
        if (response.statusCode() >= 400 && extendedColumnsSupported
                && isMissingExtendedColumnError(response.statusCode(), response.body())) {
            extendedColumnsSupported = false;
            payload = prepareRowPayload(patch, false);
            response = sendPatch(path, payload);
        }
        if (response.statusCode() >= 400) {
            throw new IOException("Supabase updateFile error: " + response.statusCode() + " " + response.body());
        }
        List<FileRow> rows = parseFileRows(response.body());
        return rows.isEmpty() ? null : rows.get(0);
    }

    private HttpResponse<String> sendPatch(String path, Map<String, Object> payload) throws IOException, InterruptedException {
        String body = objectMapper.writeValueAsString(payload);
        HttpRequest request = baseRequest(path)
                .header("Prefer", "return=representation")
                .method("PATCH", HttpRequest.BodyPublishers.ofString(body))
                .build();
        return httpClient.send(request, HttpResponse.BodyHandlers.ofString());
    }

    private static boolean isMissingExtendedColumnError(int status, String body) {
        if (status != 400 || body == null) return false;
        return body.contains("sha256") || body.contains("original_path") || body.contains("PGRST204");
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Object> prepareRowPayload(Map<String, Object> source, boolean includeColumns) {
        Map<String, Object> copy = new LinkedHashMap<>(source);
        Object shaObj = copy.get("sha256");
        Object origPathObj = copy.get("original_path");
        if (!includeColumns) {
            copy.remove("sha256");
            copy.remove("original_path");
            List<String> tags = new ArrayList<>();
            if (copy.get("tags") instanceof List<?> existingTags) {
                for (Object t : existingTags) {
                    if (t instanceof String s && !s.startsWith(TAG_SHA256_PREFIX) && !s.startsWith(TAG_ORIGPATH_PREFIX)) {
                        tags.add(s);
                    }
                }
            }
            if (shaObj instanceof String sha && !sha.isBlank()) {
                tags.add(TAG_SHA256_PREFIX + sha.trim().toLowerCase(Locale.ROOT));
            }
            if (origPathObj instanceof String origPath && !origPath.isBlank()) {
                String encoded = Base64.getUrlEncoder().withoutPadding().encodeToString(origPath.getBytes(StandardCharsets.UTF_8));
                tags.add(TAG_ORIGPATH_PREFIX + encoded);
            }
            if (!tags.isEmpty() || copy.containsKey("tags")) {
                copy.put("tags", tags);
            }
        }
        return copy;
    }

    // ─── Delete file ────────────────────────────────────────────────────────────

    public void deleteFileRow(String id) throws IOException, InterruptedException {
        HttpRequest request = baseRequest("files?id=eq." + urlEncode(id))
                .DELETE()
                .build();
        HttpResponse<String> response = httpClient.send(request, HttpResponse.BodyHandlers.ofString());
        if (response.statusCode() >= 400) {
            throw new IOException("Supabase deleteFile error: " + response.statusCode());
        }
    }
}
