package com.vault.controller;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.vault.model.FileRow;
import com.vault.model.FolderRow;
import com.vault.service.*;
import jakarta.servlet.http.HttpServletRequest;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.mock.web.MockHttpServletResponse;
import org.springframework.mock.web.MockMultipartFile;

import java.io.ByteArrayInputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.util.Arrays;
import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

class ResumableUploadAndRestoreTest {

    @TempDir
    Path tempDir;

    private String previousSecret;

    @BeforeEach
    void setUp() {
        previousSecret = System.getProperty("SESSION_SECRET");
        System.setProperty("SESSION_SECRET", "test-secret-for-resumable-uploads");
    }

    @AfterEach
    void tearDown() {
        if (previousSecret == null) System.clearProperty("SESSION_SECRET");
        else System.setProperty("SESSION_SECRET", previousSecret);
    }

    @Test
    void uploadSessionAndReceiptsSurviveVaultLockAndUnlock() throws Exception {
        ObjectMapper mapper = new ObjectMapper();
        UploadReceiptService receipts = new UploadReceiptService(mapper);
        Path stateFile = tempDir.resolve("sessions.json");
        UploadSessionService sessions = new UploadSessionService(mapper, receipts, stateFile);

        FilesDbService filesDb = mock(FilesDbService.class);
        AuthController auth = mock(AuthController.class);
        when(auth.isUnlocked(any())).thenReturn(true);
        // Simulate session token changing after lock + unlock
        when(auth.getSessionIdentity(any())).thenReturn("session-before-lock", "session-after-unlock");

        ShareController controller = new ShareController(null, null, filesDb, null, auth, receipts, sessions);
        MockHttpServletRequest req = new MockHttpServletRequest();

        // 1. Initialize resumable session
        var initResp = controller.initOrResumeUploadSession(Map.of(
                "filename", "holiday-video.mp4",
                "size", 10L,
                "folder_id", "folder-123",
                "original_path", "Trips/2026/holiday-video.mp4",
                "sha256", "deadbeef01",
                "totalParts", 2
        ), req);
        assertEquals(200, initResp.getStatusCode().value());
        String uploadId = (String) ((Map<?, ?>) initResp.getBody()).get("uploadId");
        assertNotNull(uploadId);

        // 2. Simulate part 0 confirmed on server before lock
        String preLockReceipt0 = receipts.issue("tg-file-0", 101L, 6L, 0, null, "vault");
        sessions.recordConfirmedPart(uploadId, "vault", 0, 6L, "tg-file-0", 101L, null, preLockReceipt0);

        // 3. Reload UploadSessionService from disk (simulating restart / lock-unlock)
        UploadSessionService reloaded = new UploadSessionService(mapper, receipts, stateFile);
        ShareController afterUnlockController = new ShareController(null, null, filesDb, null, auth, receipts, reloaded);

        var resumeResp = afterUnlockController.initOrResumeUploadSession(Map.of(
                "filename", "holiday-video.mp4",
                "size", 10L,
                "folder_id", "folder-123",
                "original_path", "Trips/2026/holiday-video.mp4",
                "sha256", "deadbeef01",
                "totalParts", 2
        ), req);
        assertEquals(200, resumeResp.getStatusCode().value());
        Map<?, ?> resumeBody = (Map<?, ?>) resumeResp.getBody();
        assertEquals(uploadId, resumeBody.get("uploadId"));
        assertEquals(6L, resumeBody.get("confirmedBytes"));
        List<?> confirmedParts = (List<?>) resumeBody.get("confirmedParts");
        assertEquals(1, confirmedParts.size());

        // 4. Upload remaining part 1 receipt & finalize with NEW session token
        String postUnlockReceipt1 = receipts.issue("tg-file-1", 102L, 4L, 1, null, "vault");
        FileRow savedRow = FileRow.builder()
                .id("saved-1")
                .filename("holiday-video.mp4")
                .sizeBytes(10L)
                .folderId("folder-123")
                .sha256("deadbeef01")
                .originalPath("Trips/2026/holiday-video.mp4")
                .parts(List.of(
                        new FileRow.FilePart(0, "tg-file-0", 101L, 6L),
                        new FileRow.FilePart(1, "tg-file-1", 102L, 4L)))
                .build();
        when(filesDb.findDuplicateFile("holiday-video.mp4", 10L, "folder-123", false)).thenReturn(null);
        when(filesDb.findDuplicateBySha256("deadbeef01", "folder-123", false)).thenReturn(null);
        when(filesDb.insertFile(any())).thenReturn(savedRow);

        var finResp = afterUnlockController.uploadFinalize(Map.of(
                "uploadId", uploadId,
                "filename", "holiday-video.mp4",
                "size", 10L,
                "folder_id", "folder-123",
                "sha256", "deadbeef01",
                "original_path", "Trips/2026/holiday-video.mp4",
                "parts", List.of(
                        Map.of("receipt", preLockReceipt0),
                        Map.of("receipt", postUnlockReceipt1)
                )
        ), req);
        assertEquals(200, finResp.getStatusCode().value());
        assertEquals("completed", reloaded.getSession(uploadId, "vault").status);
    }

    @Test
    void emptyBlobIsRejectedWithPermanentFileRejectedError() {
        AuthController auth = mock(AuthController.class);
        when(auth.getSessionIdentity(any())).thenReturn("sess-1");
        ShareController controller = new ShareController(null, null, null, null, auth, new UploadReceiptService(new ObjectMapper()), null);

        MockMultipartFile empty = new MockMultipartFile("blob", "empty.txt", "text/plain", new byte[0]);
        var resp = controller.uploadChunk(empty, "empty.txt", "text/plain", 0, 1, null, new MockHttpServletRequest());
        assertEquals(400, resp.getStatusCode().value());
        assertEquals("FILE_REJECTED", ((Map<?, ?>) resp.getBody()).get("error"));
    }

    @Test
    void restoreSearchMatchesNarrowQueriesExactNamesFullPathsAndExportsCsv() throws Exception {
        FilesDbService filesDb = mock(FilesDbService.class);
        FoldersDbService foldersDb = mock(FoldersDbService.class);
        AuthController auth = mock(AuthController.class);
        when(auth.isUnlocked(any())).thenReturn(true);

        when(foldersDb.buildFolderPathMap()).thenReturn(Map.of(
                "f1", "/Backups",
                "f2", "/Backups/Summer Trip 2026"
        ));

        FileRow video = FileRow.builder()
                .id("v1")
                .filename("family picnic clip (1080p).mp4")
                .sizeBytes(1073741824L)
                .kind("video")
                .folderId("f2")
                .sha256("abc123def456")
                .originalPath("Camera/Summer Trip 2026/family picnic clip (1080p).mp4")
                .parts(List.of(new FileRow.FilePart(0, "p0", 1L, 1073741824L)))
                .build();
        FileRow photo = FileRow.builder()
                .id("p1")
                .filename("receipt.png")
                .sizeBytes(2048L)
                .kind("image")
                .folderId("f1")
                .parts(List.of(new FileRow.FilePart(0, "p1", 2L, 2048L)))
                .build();
        when(filesDb.listAllFiles(any(), any())).thenReturn(List.of(video, photo));

        FileController controller = new FileController(filesDb, foldersDb, null, auth);
        MockHttpServletRequest req = new MockHttpServletRequest();

        // Broader search
        var broad = (Map<?, ?>) controller.listFiles("picnic", null, null, null, req).getBody();
        assertEquals(1, ((List<?>) broad.get("files")).size());

        // Narrower search with spaces & parens (previously broken by + encoding or path mismatch)
        var narrow = (Map<?, ?>) controller.listFiles("family picnic clip (1080p).mp4", null, null, null, req).getBody();
        assertEquals(1, ((List<?>) narrow.get("files")).size());

        // Search by full vault path
        var byPath = (Map<?, ?>) controller.listFiles("/Backups/Summer Trip 2026/family picnic clip (1080p).mp4", null, null, null, req).getBody();
        List<?> pathResults = (List<?>) byPath.get("files");
        assertEquals(1, pathResults.size());
        FileRow found = (FileRow) pathResults.get(0);
        assertEquals("/Backups/Summer Trip 2026", found.getFolderPath());
        assertEquals("/Backups/Summer Trip 2026/family picnic clip (1080p).mp4", found.getFullPath());
        assertEquals("Verified", found.getRestoreStatus());

        // Exact quoted search
        var exact = (Map<?, ?>) controller.listFiles("\"family picnic clip (1080p).mp4\"", null, null, null, req).getBody();
        assertEquals(1, ((List<?>) exact.get("files")).size());

        // CSV Export
        MockHttpServletResponse csvRes = new MockHttpServletResponse();
        controller.exportCsv("picnic", null, null, null, req, csvRes);
        String csv = csvRes.getContentAsString(StandardCharsets.UTF_8);
        assertTrue(csv.startsWith("path,original_path,size_bytes,size,hash,restore_status\r\n"));
        assertTrue(csv.contains("/Backups/Summer Trip 2026/family picnic clip (1080p).mp4"));
        assertTrue(csv.contains("1073741824"));
        assertTrue(csv.contains("abc123def456"));
        assertTrue(csv.contains("Verified"));
    }

    @Test
    void multiPartStreamAndCrossPartRangePreserveExactBytes() throws Exception {
        FilesDbService filesDb = mock(FilesDbService.class);
        TelegramService telegram = mock(TelegramService.class);
        AuthController auth = mock(AuthController.class);
        when(auth.isUnlocked(any())).thenReturn(true);

        byte[] p0 = "AAAAAA".getBytes(StandardCharsets.UTF_8); // 6 bytes
        byte[] p1 = "BBBB".getBytes(StandardCharsets.UTF_8);   // 4 bytes
        FileRow multi = FileRow.builder()
                .id("m1")
                .filename("video.mp4")
                .mime("application/octet-stream")
                .sizeBytes(10L)
                .parts(List.of(
                        new FileRow.FilePart(0, "tg-0", 1L, 6L),
                        new FileRow.FilePart(1, "tg-1", 2L, 4L)))
                .build();
        when(filesDb.getFile("m1")).thenReturn(multi);
        when(telegram.fetchTelegramFile("tg-0", null)).thenReturn(new ByteArrayInputStream(p0));
        when(telegram.fetchTelegramFile("tg-1", null)).thenReturn(new ByteArrayInputStream(p1));
        when(telegram.fetchTelegramFile("tg-0", "bytes=4-5")).thenReturn(new ByteArrayInputStream(Arrays.copyOfRange(p0, 4, 6)));
        when(telegram.fetchTelegramFile("tg-1", "bytes=0-1")).thenReturn(new ByteArrayInputStream(Arrays.copyOfRange(p1, 0, 2)));

        FileController controller = new FileController(filesDb, null, telegram, auth);

        // Full download
        MockHttpServletRequest fullReq = new MockHttpServletRequest();
        fullReq.setParameter("dl", "1");
        MockHttpServletResponse fullRes = new MockHttpServletResponse();
        controller.streamFile("m1", fullReq, fullRes);
        assertEquals("AAAAAABBBB", fullRes.getContentAsString(StandardCharsets.UTF_8));

        // Range spanning part 0 and part 1 (bytes 4..7 -> "AABB")
        MockHttpServletRequest rangeReq = new MockHttpServletRequest();
        rangeReq.addHeader("Range", "bytes=4-7");
        MockHttpServletResponse rangeRes = new MockHttpServletResponse();
        controller.streamFile("m1", rangeReq, rangeRes);
        assertEquals(206, rangeRes.getStatus());
        assertEquals("AABB", rangeRes.getContentAsString(StandardCharsets.UTF_8));
    }

    @Test
    void backupPreviewClassifiesNewDuplicatesExcludedAndBlocked() throws Exception {
        FilesDbService filesDb = mock(FilesDbService.class);
        FoldersDbService foldersDb = mock(FoldersDbService.class);
        AuthController auth = mock(AuthController.class);
        when(auth.isUnlocked(any())).thenReturn(true);

        when(foldersDb.buildFolderPathMap()).thenReturn(Map.of("target", "/Backups"));
        when(filesDb.listAllFiles(any(), any())).thenReturn(List.of(
                FileRow.builder()
                        .id("existing-1")
                        .filename("old.mp4")
                        .sizeBytes(500L)
                        .folderId("target")
                        .sha256("hash-existing")
                        .parts(List.of(new FileRow.FilePart(0, "f", 1L, 500L)))
                        .build()
        ));

        BackupController controller = new BackupController(filesDb, foldersDb, auth);
        var resp = controller.previewBackup(Map.of(
                "targetFolderId", "target",
                "files", List.of(
                        Map.of("relativePath", "MyFolder/new.mp4", "filename", "new.mp4", "size", 1000L, "sha256", "hash-new", "excluded", false, "blocked", false),
                        Map.of("relativePath", "MyFolder/renamed.mp4", "filename", "renamed.mp4", "size", 500L, "sha256", "hash-existing", "excluded", false, "blocked", false),
                        Map.of("relativePath", "MyFolder/.DS_Store", "filename", ".DS_Store", "size", 64L, "excluded", true, "excludeReason", "System file", "blocked", false),
                        Map.of("relativePath", "MyFolder/zero.bin", "filename", "zero.bin", "size", 0L, "excluded", false, "blocked", true, "blockReason", "Empty file")
                )
        ), new MockHttpServletRequest());

        assertEquals(200, resp.getStatusCode().value());
        Map<?, ?> body = (Map<?, ?>) resp.getBody();
        Map<?, ?> summary = (Map<?, ?>) body.get("summary");
        assertEquals(1, ((Map<?, ?>) summary.get("new")).get("count"));
        assertEquals(1000L, ((Map<?, ?>) summary.get("new")).get("bytes"));
        assertEquals(1, ((Map<?, ?>) summary.get("already_backed_up")).get("count"));
        assertEquals(1, ((Map<?, ?>) summary.get("excluded")).get("count"));
        assertEquals(1, ((Map<?, ?>) summary.get("blocked")).get("count"));
    }
}
