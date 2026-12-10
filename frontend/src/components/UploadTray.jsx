import { useRef, useState } from "react";
import {
  AlertCircle,
  Ban,
  ChevronDown,
  ChevronUp,
  Clock,
  FolderOpen,
  Gauge,
  Loader2,
  Lock,
  RotateCcw,
  ShieldCheck,
  Upload,
  X,
} from "lucide-react";
import { Progress } from "@/components/ui/progress";
import { formatBytes, formatGB, formatSpeed } from "@/lib/format";
import { useUploadManager } from "@/contexts/UploadContext";
import { isPermanentUploadFailure } from "@/lib/uploadPolicy";

export function UploadTray({ hasBulkBar = false }) {
  const {
    uploads,
    vaultLocked,
    speedBps,
    nowMs,
    queueStats,
    cancelUpload,
    retryUpload,
    retryAllFailed,
    clearCompleted,
    resumeWithFile,
    resumeFromHandle,
  } = useUploadManager();

  const [collapsed, setCollapsed] = useState(false);
  const resumeInputRef = useRef(null);
  const [resumingItemId, setResumingItemId] = useState(null);

  if (uploads.length === 0) return null;

  const overallPct = queueStats.totalBytes > 0
    ? Math.min(100, Math.round((queueStats.uploadedBytes / queueStats.totalBytes) * 100))
    : 0;

  const waitingItems = uploads.filter((u) => u.status === "queued");

  return (
    <div
      className={`fixed z-40 rounded-2xl border border-border/80 bg-card/95 backdrop-blur-xl shadow-2xl overflow-hidden transition-all
        left-3 right-3 sm:left-auto sm:right-4 sm:w-[27rem]
        ${hasBulkBar ? "bottom-20 sm:bottom-20" : "bottom-4"}
      `}
    >
      {/* Header */}
      <div className="px-4 py-3 border-b border-border/50 bg-muted/40">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <Upload className={`h-4 w-4 shrink-0 text-primary ${queueStats.activeCount > 0 ? "animate-bounce" : ""}`} />
            <span className="font-semibold text-sm text-foreground truncate">Upload Queue</span>
            <span className="px-2 py-0.5 text-[11px] font-medium rounded-full bg-primary/10 text-primary shrink-0">
              {queueStats.activeCount} active
            </span>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            {queueStats.retryableCount > 0 && (
              <button
                onClick={retryAllFailed}
                className="text-xs text-amber-400 hover:text-amber-300 font-medium flex items-center gap-1 transition-colors px-2 py-0.5 rounded-md hover:bg-amber-500/10 border border-amber-500/30"
                aria-label="Retry all retryable uploads"
                title="Retry transient and rate-limited failures (permanent file rejections excluded)"
              >
                <RotateCcw className="h-3 w-3" />
                <span>Retry All ({queueStats.retryableCount})</span>
              </button>
            )}
            {queueStats.verifiedCount > 0 && (
              <button
                onClick={clearCompleted}
                className="text-xs text-muted-foreground hover:text-foreground font-medium transition-colors"
                aria-label="Clear verified uploads"
              >
                Clear Verified
              </button>
            )}
            <button
              onClick={() => setCollapsed((v) => !v)}
              className="p-1 rounded-md text-muted-foreground hover:text-foreground hover:bg-muted transition-colors"
              aria-label={collapsed ? "Expand upload queue" : "Collapse upload queue"}
            >
              {collapsed ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
            </button>
          </div>
        </div>

        {/* Overall GB uploaded + Live Speed */}
        <div className="mt-2.5 space-y-1.5">
          <div className="flex items-center justify-between text-xs">
            <span className="tabular-nums font-medium text-foreground">
              {formatGB(queueStats.uploadedBytes)} / {formatGB(queueStats.totalBytes)} uploaded
            </span>
            <span className="flex items-center gap-1 tabular-nums text-muted-foreground">
              <Gauge className="h-3.5 w-3.5 text-primary" />
              {vaultLocked ? "Paused (locked)" : formatSpeed(speedBps)}
            </span>
          </div>
          <Progress value={overallPct} className="h-1.5" />
          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
            {queueStats.waitingCount > 0 && (
              <span className="rounded-md bg-muted px-1.5 py-0.5 text-muted-foreground font-medium">
                Waiting: {queueStats.waitingCount}
              </span>
            )}
            {queueStats.verifiedCount > 0 && (
              <span className="rounded-md bg-emerald-500/15 px-1.5 py-0.5 text-emerald-400 font-medium">
                Verified: {queueStats.verifiedCount}
              </span>
            )}
            {queueStats.lockedCount > 0 && (
              <span className="rounded-md bg-amber-500/15 px-1.5 py-0.5 text-amber-400 font-medium">
                Vault locked: {queueStats.lockedCount}
              </span>
            )}
            {queueStats.rateLimitedCount > 0 && (
              <span className="rounded-md bg-orange-500/15 px-1.5 py-0.5 text-orange-400 font-medium">
                Rate limited: {queueStats.rateLimitedCount}
              </span>
            )}
            {queueStats.rejectedCount > 0 && (
              <span
                className="rounded-md bg-destructive/15 px-1.5 py-0.5 text-destructive font-medium"
                title="Permanent failures are excluded from Retry All"
              >
                File rejected: {queueStats.rejectedCount}
              </span>
            )}
            {queueStats.failedCount > 0 && (
              <span className="rounded-md bg-destructive/15 px-1.5 py-0.5 text-destructive font-medium">
                Failed: {queueStats.failedCount}
              </span>
            )}
          </div>
          {waitingItems.length > 0 && (
            <p className="text-[11px] text-muted-foreground truncate" title={waitingItems.map((w) => w.filename).join(", ")}>
              Waiting: {waitingItems.slice(0, 3).map((w) => w.filename).join(", ")}
              {waitingItems.length > 3 ? ` +${waitingItems.length - 3} more` : ""}
            </p>
          )}
        </div>
      </div>

      {/* Hidden single-file picker for needs_file recovery */}
      <input
        ref={resumeInputRef}
        type="file"
        className="hidden"
        onChange={(e) => {
          const picked = e.target.files?.[0];
          if (picked && resumingItemId) {
            resumeWithFile(resumingItemId, picked);
          }
          setResumingItemId(null);
          e.target.value = "";
        }}
      />

      {!collapsed && (
        <ul className="max-h-80 overflow-y-auto divide-y divide-border/40">
          {uploads.map((u) => {
            const verified = u.status === "verified";
            const isVaultLocked = u.status === "vault_locked";
            const isRateLimited = u.status === "rate_limited";
            const isRejected = u.status === "file_rejected" || isPermanentUploadFailure(u);
            const isFailed = u.status === "failed";
            const isQueued = u.status === "queued";
            const isNeedsFile = u.status === "needs_file";

            const confirmedBytes = u.checkpoint?.confirmedBytes ?? u.serverConfirmedBytes ?? 0;
            const loaded = verified
              ? u.size
              : u.status === "active"
                ? Math.max(confirmedBytes, u.progress?.loaded ?? 0)
                : confirmedBytes;
            const pct = u.size ? Math.min(100, Math.round((loaded / u.size) * 100)) : 0;

            const phase = u.status === "active" ? u.progress?.phase ?? "uploading" : u.status;
            const countdownSec = u.retryAt ? Math.max(0, Math.ceil((u.retryAt - nowMs) / 1000)) : 0;
            const confirmedParts = u.checkpoint?.parts?.filter(Boolean).length ?? u.serverConfirmedParts ?? 0;
            const totalParts = u.totalParts || u.checkpoint?.parts?.length || 1;

            return (
              <li key={u.id} className="p-3.5 transition-colors hover:bg-muted/10">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate font-medium text-sm text-foreground" title={u.originalPath || u.filename}>
                        {u.filename}
                      </span>
                      <StatusPill
                        status={u.status}
                        countdownSec={countdownSec}
                      />
                    </div>
                    {u.originalPath && u.originalPath !== u.filename && (
                      <div className="text-[11px] font-mono text-muted-foreground truncate mt-0.5" title={u.originalPath}>
                        {u.originalPath}
                      </div>
                    )}
                  </div>
                  <span className="tabular-nums text-muted-foreground shrink-0 text-xs mt-0.5">
                    {formatBytes(u.size)}
                  </span>
                </div>

                {/* Progress bar */}
                <div className="mt-2 flex items-center gap-2">
                  <Progress
                    value={verified ? 100 : pct}
                    className={`h-1.5 flex-1 transition-all ${
                      isRejected || isFailed
                        ? "[&>div]:bg-destructive bg-destructive/20"
                        : isVaultLocked
                          ? "[&>div]:bg-amber-500 bg-amber-500/20"
                          : isRateLimited
                            ? "[&>div]:bg-orange-500 bg-orange-500/20"
                            : verified
                              ? "[&>div]:bg-emerald-500 bg-emerald-500/20"
                              : ""
                    }`}
                  />
                  <span
                    className={`tabular-nums text-xs font-semibold w-10 text-right shrink-0 ${
                      isRejected || isFailed
                        ? "text-destructive"
                        : verified
                          ? "text-emerald-400"
                          : isVaultLocked
                            ? "text-amber-400"
                            : isRateLimited
                              ? "text-orange-400"
                              : "text-muted-foreground"
                    }`}
                  >
                    {verified ? "100%" : `${pct}%`}
                  </span>
                </div>

                {/* Explanation + Controls */}
                <div className="mt-1.5 flex items-start justify-between gap-2">
                  <div className="text-xs flex-1 min-w-0">
                    {verified ? (
                      <span className="text-emerald-400 flex items-center gap-1 font-medium">
                        <ShieldCheck className="h-3.5 w-3.5 shrink-0" />
                        <span>Verified in target folder ({formatBytes(u.size)})</span>
                      </span>
                    ) : isVaultLocked ? (
                      <span className="text-amber-300 flex items-start gap-1">
                        <Lock className="h-3.5 w-3.5 shrink-0 mt-0.5" />
                        <span>
                          Vault locked — {confirmedParts}/{totalParts} parts confirmed on server. Unlock to resume.
                        </span>
                      </span>
                    ) : isRateLimited ? (
                      <span className="text-orange-300 flex items-start gap-1">
                        <Clock className="h-3.5 w-3.5 shrink-0 mt-0.5" />
                        <span>
                          Rate limited{countdownSec > 0 ? ` — retrying in ${countdownSec}s` : ""}. {u.error}
                        </span>
                      </span>
                    ) : isRejected ? (
                      <span className="text-destructive flex items-start gap-1">
                        <Ban className="h-3.5 w-3.5 shrink-0 mt-0.5" />
                        <span className="break-words">
                          File rejected (permanent): {u.error || "Rejected by server"}
                        </span>
                      </span>
                    ) : isFailed ? (
                      <span className="text-destructive flex items-start gap-1">
                        <AlertCircle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
                        <span className="break-words">{u.error}</span>
                      </span>
                    ) : isNeedsFile ? (
                      <span className="text-amber-300 flex items-start gap-1">
                        <FolderOpen className="h-3.5 w-3.5 shrink-0 mt-0.5" />
                        <span>
                          {confirmedParts}/{totalParts} parts confirmed on server — re-select file to resume
                        </span>
                      </span>
                    ) : isQueued ? (
                      <span className="text-muted-foreground">
                        Waiting in queue{confirmedParts > 0 ? ` (${confirmedParts}/${totalParts} parts confirmed)` : ""}
                      </span>
                    ) : u.status === "retrying" ? (
                      <span className="text-amber-300 flex items-center gap-1">
                        <Loader2 className="h-3 w-3 animate-spin shrink-0" />
                        <span>
                          Retrying{countdownSec > 0 ? ` in ${countdownSec}s` : "..."}
                        </span>
                      </span>
                    ) : (
                      <span className="text-muted-foreground flex items-center gap-1">
                        {phase === "hashing" && (
                          <>
                            <Loader2 className="h-3 w-3 animate-spin text-primary shrink-0" />
                            <span>Computing SHA-256…</span>
                          </>
                        )}
                        {phase === "uploading" && (
                          <span>
                            {totalParts > 1
                              ? `Part ${u.progress?.partIndex || confirmedParts + 1} of ${totalParts} (${confirmedParts} confirmed)`
                              : "Uploading…"}
                          </span>
                        )}
                        {phase === "processing" && (
                          <>
                            <Loader2 className="h-3 w-3 animate-spin text-primary shrink-0" />
                            <span className="text-primary font-medium">Processing part on Telegram…</span>
                          </>
                        )}
                        {phase === "finalizing" && (
                          <>
                            <Loader2 className="h-3 w-3 animate-spin text-primary shrink-0" />
                            <span className="text-primary font-medium">Saving to folder…</span>
                          </>
                        )}
                        {phase === "verifying" && (
                          <>
                            <Loader2 className="h-3 w-3 animate-spin text-primary shrink-0" />
                            <span className="text-primary font-medium">Verifying folder &amp; hash…</span>
                          </>
                        )}
                      </span>
                    )}
                  </div>

                  <div className="flex items-center gap-1 shrink-0">
                    {isNeedsFile && (
                      <button
                        onClick={async () => {
                          if (u.fileHandle) {
                            const ok = await resumeFromHandle(u.id);
                            if (ok) return;
                          }
                          setResumingItemId(u.id);
                          resumeInputRef.current?.click();
                        }}
                        className="px-2 py-0.5 rounded-md text-[11px] font-medium bg-primary/15 text-primary hover:bg-primary/25 transition-colors"
                      >
                        Resume
                      </button>
                    )}
                    {(isFailed || isRateLimited) && !isRejected && (
                      <button
                        onClick={() => retryUpload(u)}
                        className="p-1 rounded-md text-muted-foreground hover:text-primary hover:bg-muted transition-colors"
                        aria-label="Retry upload"
                        title="Retry upload"
                      >
                        <RotateCcw className="h-3.5 w-3.5" />
                      </button>
                    )}
                    {!verified && (
                      <button
                        onClick={() => cancelUpload(u)}
                        className="p-1 rounded-md text-muted-foreground hover:text-destructive hover:bg-muted transition-colors"
                        aria-label="Cancel upload"
                        title={isRejected || isFailed ? "Dismiss" : "Cancel upload"}
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function StatusPill({ status, countdownSec }) {
  switch (status) {
    case "verified":
      return (
        <span className="shrink-0 rounded-full bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-400">
          Verified
        </span>
      );
    case "vault_locked":
      return (
        <span className="shrink-0 rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-amber-400">
          Vault locked
        </span>
      );
    case "rate_limited":
      return (
        <span className="shrink-0 rounded-full bg-orange-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-orange-400 tabular-nums">
          Rate limited{countdownSec > 0 ? ` (${countdownSec}s)` : ""}
        </span>
      );
    case "file_rejected":
      return (
        <span className="shrink-0 rounded-full bg-destructive/15 px-1.5 py-0.5 text-[10px] font-semibold text-destructive">
          File rejected
        </span>
      );
    case "queued":
      return (
        <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-semibold text-muted-foreground">
          Waiting
        </span>
      );
    case "failed":
      return (
        <span className="shrink-0 rounded-full bg-destructive/15 px-1.5 py-0.5 text-[10px] font-semibold text-destructive">
          Failed
        </span>
      );
    default:
      return null;
  }
}
