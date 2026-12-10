package com.vault.service;

public class TelegramUploadException extends RuntimeException {
    private final int httpStatus;
    private final String errorCode;
    private final Long retryAfterSeconds;

    public TelegramUploadException(int httpStatus, String errorCode, String message, Long retryAfterSeconds) {
        super(message);
        this.httpStatus = httpStatus;
        this.errorCode = errorCode;
        this.retryAfterSeconds = retryAfterSeconds;
    }

    public int getHttpStatus() {
        return httpStatus;
    }

    public String getErrorCode() {
        return errorCode;
    }

    public Long getRetryAfterSeconds() {
        return retryAfterSeconds;
    }
}
