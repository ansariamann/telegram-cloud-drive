package com.vault.service;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Service;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.time.Clock;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.Map;

@Service
public class GateService {
    private static final Logger log = LoggerFactory.getLogger(GateService.class);
    private static final long SESSION_MS = 15 * 60_000L;
    private static final int MAX_CLIENTS = 8192;
    private final SecureRandom random = new SecureRandom();
    private final Clock clock;
    private final Map<String, Long> sessions = new LinkedHashMap<>();
    private final Map<String, Failures> failures = new LinkedHashMap<>();

    public GateService() { this(Clock.systemUTC()); }
    GateService(Clock clock) { this.clock = clock; }

    private record Failures(int count, long lastAttempt, long retryAt) {}
    public record Login(String session, long retryAfterSeconds) {}

    // Serialize checking the limit and counting failures, including simultaneous attempts.
    public synchronized Login unlock(String client, String passcode) {
        long now = clock.millis();
        Failures last = failures.get(client);
        if (last != null && last.retryAt() > now) {
            return new Login(null, (last.retryAt() - now + 999) / 1000);
        }
        String expected = System.getProperty("APP_PASSCODE");
        if (expected == null || expected.isBlank() || passcode == null ||
                !MessageDigest.isEqual(expected.getBytes(StandardCharsets.UTF_8), passcode.getBytes(StandardCharsets.UTF_8))) {
            int count = last == null || now - last.lastAttempt() >= SESSION_MS ? 1 : Math.min(11, last.count() + 1);
            long delay = count < 5 ? 0 : Math.min(300, 5L << (count - 5));
            if (last == null && failures.size() >= MAX_CLIENTS) failures.remove(failures.keySet().iterator().next());
            failures.put(client, new Failures(count, now, now + delay * 1000));
            if (count == 5) log.warn("Vault login throttled for client {}", client);
            return new Login(null, delay);
        }
        failures.remove(client);
        sessions.values().removeIf(expiry -> expiry <= now);
        if (sessions.size() >= MAX_CLIENTS) sessions.remove(sessions.keySet().iterator().next());
        byte[] bytes = new byte[32];
        random.nextBytes(bytes);
        String token = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);
        sessions.put(token, now + SESSION_MS);
        return new Login(token, 0);
    }

    public synchronized boolean isValidSession(String token) {
        Long expires = sessions.get(token);
        if (expires == null) return false;
        if (expires > clock.millis()) return true;
        sessions.remove(token);
        return false;
    }

    public synchronized void revoke(String token) { sessions.remove(token); }
    public String cookieName() { return "tfv_session"; }
    public long maxAgeSeconds() { return SESSION_MS / 1000; }
}
