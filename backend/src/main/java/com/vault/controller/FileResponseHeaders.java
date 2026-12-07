package com.vault.controller;

import com.vault.model.FileRow;
import com.vault.service.TelegramService;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.http.ContentDisposition;

import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.Comparator;
import java.util.HexFormat;
import java.util.Locale;
import java.util.Set;

final class FileResponseHeaders {
    private static final Set<String> MEDIA = Set.of("image/jpeg", "image/png", "image/gif", "image/webp",
            "audio/mpeg", "audio/wav", "audio/ogg", "video/ogg", "audio/mp4", "video/mp4", "video/webm", "audio/webm");

    static void isolate(HttpServletResponse response) {
        response.setHeader("X-Content-Type-Options", "nosniff");
        response.setHeader("Content-Security-Policy", "sandbox; default-src 'none'; frame-ancestors 'self'");
        response.setHeader("Referrer-Policy", "no-referrer");
        response.setHeader("Cache-Control", "private, no-store");
    }

    static void apply(FileRow file, boolean download, TelegramService telegram, HttpServletResponse response)
            throws IOException {
        String mime = file.getMime() == null ? "" : file.getMime().toLowerCase(Locale.ROOT);
        boolean inline = false;
        if (!download && MEDIA.contains(mime) && !file.getParts().isEmpty()) {
            var first = file.getParts().stream().min(Comparator.comparingInt(FileRow.FilePart::getIndex)).orElseThrow();
            try (InputStream stream = telegram.fetchTelegramFile(first.getFileId(), "bytes=0-15")) {
                inline = matches(mime, stream.readNBytes(16));
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                throw new IOException("Media header lookup interrupted", e);
            }
        }
        isolate(response);
        response.setContentType(inline ? mime : "application/octet-stream");
        String name = file.getFilename().replaceAll("[\\p{Cntrl}/\\\\]", "_");
        response.setHeader("Content-Disposition", (inline ? ContentDisposition.inline() : ContentDisposition.attachment())
                .filename(name, StandardCharsets.UTF_8).build().toString());
    }

    static boolean matches(String mime, byte[] header) {
        String hex = HexFormat.of().formatHex(header);
        return switch (mime) {
            case "image/jpeg" -> hex.startsWith("ffd8ff");
            case "image/png" -> hex.startsWith("89504e470d0a1a0a");
            case "image/gif" -> hex.startsWith("474946383761") || hex.startsWith("474946383961");
            case "image/webp" -> hex.startsWith("52494646") && hex.startsWith("57454250", 16);
            case "audio/wav" -> hex.startsWith("52494646") && hex.startsWith("57415645", 16);
            case "audio/ogg", "video/ogg" -> hex.startsWith("4f67675300");
            case "audio/mp4", "video/mp4" -> hex.startsWith("66747970", 8);
            case "audio/webm", "video/webm" -> hex.startsWith("1a45dfa3");
            case "audio/mpeg" -> hex.startsWith("494433") ||
                    (header.length >= 2 && (header[0] & 255) == 255 && (header[1] & 0xe0) == 0xe0);
            default -> false;
        };
    }

    private FileResponseHeaders() {}
}
