package com.vault.controller;

import com.vault.model.FileRow;
import com.vault.service.FilesDbService;
import com.vault.service.UploadReceiptService;
import jakarta.servlet.http.HttpServletRequest;
import org.junit.jupiter.api.Test;

import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.mockito.Mockito.*;

class UploadFinalizeTest {
    private final FilesDbService files = mock(FilesDbService.class);
    private final UploadReceiptService receipts = mock(UploadReceiptService.class);
    private final AuthController auth = mock(AuthController.class);
    private final HttpServletRequest request = mock(HttpServletRequest.class);
    private final ShareController controller = new ShareController(null, null, files, null, auth, receipts);

    UploadFinalizeTest() {
        when(auth.isUnlocked(request)).thenReturn(true);
        when(auth.getSessionIdentity(request)).thenReturn("test");
        when(receipts.verify("confirmed", "session:test")).thenReturn(
                new UploadReceiptService.ReceiptClaims("file", 17, 4, 0, null, Long.MAX_VALUE, "scope"));
    }

    @Test
    void reportsOnlyRejectedReceiptPositions() {
        var result = controller.uploadFinalize(Map.of("filename", "sample", "size", 10,
                "parts", List.of(Map.of("receipt", "confirmed"), Map.of("receipt", "expired"), Map.of())), request);
        assertEquals(400, result.getStatusCode().value());
        assertEquals(List.of(1, 2), ((Map<?, ?>) result.getBody()).get("invalidParts"));
        verifyNoInteractions(files);
    }

    @Test
    void repeatedSaveSucceedsOnlyForIdenticalConfirmedParts() throws Exception {
        FileRow saved = FileRow.builder().parts(List.of(new FileRow.FilePart(0, "file", 17, 4))).build();
        when(files.findDuplicateFile("sample", 4, null, true)).thenReturn(saved);
        Map<String, Object> body = Map.of("filename", "sample", "size", 4, "parts", List.of(Map.of("receipt", "confirmed")));
        var result = controller.uploadFinalize(body, request);
        assertEquals(200, result.getStatusCode().value());
        assertEquals(Map.of("file", saved), result.getBody());

        saved.setParts(List.of(new FileRow.FilePart(0, "other", 18, 4)));
        assertEquals(409, controller.uploadFinalize(body, request).getStatusCode().value());
        verify(files, never()).insertFile(any());
    }
}
