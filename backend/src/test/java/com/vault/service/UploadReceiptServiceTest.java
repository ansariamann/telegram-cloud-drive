package com.vault.service;

import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;

class UploadReceiptServiceTest {

    private static final String SECRET_PROPERTY = "SESSION_SECRET";
    private String previousSecret;
    private UploadReceiptService service;

    @BeforeEach
    void setUp() {
        previousSecret = System.getProperty(SECRET_PROPERTY);
        System.setProperty(SECRET_PROPERTY, "test-secret-for-upload-receipts");
        service = new UploadReceiptService(new ObjectMapper());
    }

    @AfterEach
    void restoreSecret() {
        if (previousSecret == null) {
            System.clearProperty(SECRET_PROPERTY);
        } else {
            System.setProperty(SECRET_PROPERTY, previousSecret);
        }
    }

    @Test
    void verifiesClaimsOnlyForOriginalScopeAndPayload() {
        String receipt = service.issue("telegram-file-id", 73, 128, 0, "thumb-file-id", "share:token");

        UploadReceiptService.ReceiptClaims claims = service.verify(receipt, "share:token");
        assertNotNull(claims);
        assertEquals("telegram-file-id", claims.fileId());
        assertEquals(73, claims.messageId());
        assertEquals(128, claims.size());
        assertEquals(0, claims.index());
        assertEquals("thumb-file-id", claims.thumbFileId());
        assertNull(service.verify(receipt, "share:other-token"));

        String tamperedReceipt = (receipt.charAt(0) == 'A' ? "B" : "A") + receipt.substring(1);
        assertNull(service.verify(tamperedReceipt, "share:token"));
    }
}
