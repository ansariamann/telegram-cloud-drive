package com.vault.service;

import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.stereotype.Service;

import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Base64;

@Service
public class UploadReceiptService {

    private static final long RECEIPT_TTL_MS = 7L * 24 * 60 * 60 * 1000;
    private final ObjectMapper objectMapper;

    public UploadReceiptService(ObjectMapper objectMapper) {
        this.objectMapper = objectMapper;
    }

    public String issue(String fileId, long messageId, long size, int index, String thumbFileId, String scope) {
        if (fileId == null || fileId.isBlank() || messageId <= 0 || size < 0 || index < 0 || scope == null || scope.isBlank()) {
            throw new IllegalArgumentException("Invalid upload receipt claims");
        }

        try {
            ReceiptClaims claims = new ReceiptClaims(
                    fileId, messageId, size, index, thumbFileId,
                    System.currentTimeMillis() + RECEIPT_TTL_MS, scopeHash(scope));
            byte[] payload = objectMapper.writeValueAsBytes(claims);
            return Base64.getUrlEncoder().withoutPadding().encodeToString(payload)
                    + "."
                    + Base64.getUrlEncoder().withoutPadding().encodeToString(sign(payload));
        } catch (Exception e) {
            throw new IllegalStateException("Unable to issue upload receipt", e);
        }
    }

    public ReceiptClaims verify(String receipt, String expectedScope) {
        if (receipt == null || receipt.length() > 4096 || expectedScope == null || expectedScope.isBlank()) return null;

        String[] parts = receipt.split("\\.", -1);
        if (parts.length != 2) return null;

        byte[] payload;
        byte[] signature;
        try {
            payload = Base64.getUrlDecoder().decode(parts[0]);
            signature = Base64.getUrlDecoder().decode(parts[1]);
        } catch (IllegalArgumentException e) {
            return null;
        }
        if (!MessageDigest.isEqual(signature, sign(payload))) return null;

        try {
            ReceiptClaims claims = objectMapper.readValue(payload, ReceiptClaims.class);
            if (claims.fileId() == null || claims.fileId().isBlank()
                    || claims.messageId() <= 0 || claims.size() < 0 || claims.index() < 0
                    || claims.expiresAt() <= System.currentTimeMillis()
                    || claims.scopeHash() == null
                    || !MessageDigest.isEqual(
                            claims.scopeHash().getBytes(StandardCharsets.UTF_8),
                            scopeHash(expectedScope).getBytes(StandardCharsets.UTF_8))) {
                return null;
            }
            return claims;
        } catch (Exception e) {
            return null;
        }
    }

    private byte[] sign(byte[] payload) {
        String secret = System.getProperty("SESSION_SECRET");
        if (secret == null || secret.isBlank()) {
            throw new IllegalStateException("SESSION_SECRET environment variable is not set");
        }
        try {
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(secret.getBytes(StandardCharsets.UTF_8), "HmacSHA256"));
            return mac.doFinal(payload);
        } catch (Exception e) {
            throw new IllegalStateException("Unable to sign upload receipt", e);
        }
    }

    private String scopeHash(String scope) {
        try {
            byte[] hash = MessageDigest.getInstance("SHA-256").digest(scope.getBytes(StandardCharsets.UTF_8));
            return Base64.getUrlEncoder().withoutPadding().encodeToString(hash);
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException("Unable to hash upload receipt scope", e);
        }
    }

    public record ReceiptClaims(
            String fileId,
            long messageId,
            long size,
            int index,
            String thumbFileId,
            long expiresAt,
            String scopeHash) {
    }
}
