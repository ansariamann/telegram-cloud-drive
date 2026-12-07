package com.vault.controller;

import com.vault.config.UploadConcurrencyFilter;
import com.vault.model.FileRow;
import com.vault.service.GateService;
import com.vault.service.TelegramService;
import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.Cookie;
import org.junit.jupiter.api.Test;
import org.springframework.mock.web.*;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import com.sun.net.httpserver.HttpServer;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

class VaultSecurityTest {
    @Test
    void mediaNeedsMatchingSignatureAndDownloadAlwaysWins() throws Exception {
        var telegram = mock(TelegramService.class);
        var file = FileRow.builder().filename("sample.png").mime("image/png")
                .parts(List.of(new FileRow.FilePart(0, "part", 1, 8))).build();
        when(telegram.fetchTelegramFile("part", "bytes=0-15")).thenReturn(
                new ByteArrayInputStream(HexFormat.of().parseHex("89504e470d0a1a0a")),
                new ByteArrayInputStream(new byte[8]));
        var res = new MockHttpServletResponse();
        FileResponseHeaders.apply(file, false, telegram, res);
        assertEquals("image/png", res.getContentType());
        assertTrue(res.getHeader("Content-Disposition").startsWith("inline;"));
        assertEquals("nosniff", res.getHeader("X-Content-Type-Options"));
        assertTrue(res.getHeader("Content-Security-Policy").contains("sandbox;"));
        FileResponseHeaders.apply(file, false, telegram, res);
        assertEquals("application/octet-stream", res.getContentType());
        assertTrue(res.getHeader("Content-Disposition").startsWith("attachment;"));
        FileResponseHeaders.apply(file, true, telegram, res);
        assertTrue(res.getHeader("Content-Disposition").startsWith("attachment;"));
        for (String mime : List.of("text/html", "image/svg+xml", "application/pdf", "application/octet-stream")) {
            file.setMime(mime);
            FileResponseHeaders.apply(file, false, telegram, res);
            assertTrue(res.getHeader("Content-Disposition").startsWith("attachment;"));
        }
        verify(telegram, times(2)).fetchTelegramFile("part", "bytes=0-15");
    }

    @Test
    void loginLimitsArePerClientAndLogoutRevokesTheSession() {
        String previous = System.getProperty("APP_PASSCODE");
        System.setProperty("APP_PASSCODE", "test-only");
        try {
            var auth = new AuthController(new GateService(), null);
            var request = new MockHttpServletRequest();
            var response = new MockHttpServletResponse();
            request.setRemoteAddr("client-one");
            for (int i = 0; i < 4; i++) {
                assertEquals(401, auth.unlock(Map.of("passcode", ""), request, response).getStatusCode().value());
            }
            var limited = auth.unlock(Map.of("passcode", ""), request, response);
            assertEquals(429, limited.getStatusCode().value());
            assertEquals("5", limited.getHeaders().getFirst("Retry-After"));
            request.setRemoteAddr("client-two");
            assertEquals(200, auth.unlock(Map.of("passcode", "test-only"), request, response).getStatusCode().value());
            Cookie cookie = response.getCookie("tfv_session");
            assertNotNull(cookie);
            request.setParameter("t", cookie.getValue());
            assertFalse(auth.isUnlocked(request));
            request.setCookies(cookie);
            assertTrue(auth.isUnlocked(request));
            auth.lock(request, new MockHttpServletResponse());
            assertFalse(auth.isUnlocked(request));
        } finally {
            if (previous == null) System.clearProperty("APP_PASSCODE");
            else System.setProperty("APP_PASSCODE", previous);
        }
    }

    @Test
    void telegramPublisherStreamsAndCanReopenTheSameChunkForRetry() throws Exception {
        var blob = new MockMultipartFile("blob", "hello".getBytes(StandardCharsets.UTF_8)) {
            @Override public byte[] getBytes() { throw new AssertionError("Chunk was copied into memory"); }
        };
        var body = ShareController.buildMultipart("boundary", "chat", "caption", "document", "file", "text/plain", blob);
        var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/", exchange -> {
            try (exchange) {
                byte[] received = exchange.getRequestBody().readAllBytes();
                exchange.sendResponseHeaders(200, received.length);
                exchange.getResponseBody().write(received);
            }
        });
        server.start();
        try {
            var uri = URI.create("http://127.0.0.1:" + server.getAddress().getPort());
            var req = HttpRequest.newBuilder(uri).POST(body).build();
            var client = HttpClient.newHttpClient();
            for (int attempt = 0; attempt < 2; attempt++) {
                var bytes = client.send(req, HttpResponse.BodyHandlers.ofByteArray()).body();
                assertEquals(bytes.length, body.contentLength());
                assertTrue(new String(bytes, StandardCharsets.UTF_8).endsWith("\r\n\r\nhello\r\n--boundary--\r\n"));
            }
        } finally {
            server.stop(0);
        }
    }

    @Test
    void multipartAdmissionBoundsRequestsAndReleasesSlots() throws Exception {
        var filter = new UploadConcurrencyFilter();
        enter(filter, 0);
        enter(filter, 0);
    }

    private static void enter(UploadConcurrencyFilter filter, int depth) throws IOException, ServletException {
        var request = new MockHttpServletRequest();
        request.setContentType("multipart/form-data");
        var response = new MockHttpServletResponse();
        FilterChain chain = (req, res) -> {
            assertTrue(depth < 4);
            enter(filter, depth + 1);
        };
        filter.doFilter(request, response, chain);
        assertEquals(depth == 4 ? 429 : 200, response.getStatus());
    }
}
