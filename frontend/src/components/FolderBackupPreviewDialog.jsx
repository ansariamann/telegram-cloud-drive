import { useEffect, useMemo, useRef, useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { Checkbox } from "@/components/ui/checkbox";
import {
  FolderUp,
  CheckCircle2,
  CopyCheck,
  Ban,
  Filter,
  Loader2,
  AlertTriangle,
} from "lucide-react";
import { formatBytes, formatGB } from "@/lib/format";
import { DEFAULT_EXCLUDE_RULES, scanFolderForBackupPreview } from "@/lib/backupPreview";

const STATUS_TABS = [
  { key: "all", label: "All" },
  { key: "new", label: "New" },
  { key: "already_backed_up", label: "Already backed up" },
  { key: "excluded", label: "Excluded" },
  { key: "blocked", label: "Blocked" },
];

export function FolderBackupPreviewDialog({
  open,
  onOpenChange,
  rawItems,
  targetFolderId,
  onConfirmBackup,
}) {
  const [excludeRules, setExcludeRules] = useState(DEFAULT_EXCLUDE_RULES);
  const [scanning, setScanning] = useState(false);
  const [scanProgress, setScanProgress] = useState(null);
  const [preview, setPreview] = useState(null);
  const [error, setError] = useState(null);
  const [activeTab, setActiveTab] = useState("all");
  const [starting, setStarting] = useState(false);
  const abortRef = useRef(null);

  useEffect(() => {
    if (!open || !rawItems || rawItems.length === 0) {
      setPreview(null);
      setError(null);
      setScanProgress(null);
      return;
    }

    const controller = new AbortController();
    abortRef.current = controller;
    setScanning(true);
    setError(null);
    setActiveTab("all");

    scanFolderForBackupPreview(rawItems, targetFolderId, {
      excludeRules,
      signal: controller.signal,
      onProgress: (p) => setScanProgress(p),
    })
      .then((res) => {
        if (!controller.signal.aborted) {
          setPreview(res);
          setScanning(false);
        }
      })
      .catch((err) => {
        if (controller.signal.aborted || err?.name === "AbortError") return;
        setError(err instanceof Error ? err.message : "Failed to analyze folder");
        setScanning(false);
      });

    return () => {
      controller.abort();
    };
  }, [open, rawItems, targetFolderId, excludeRules]);

  const filteredItems = useMemo(() => {
    if (!preview?.items) return [];
    if (activeTab === "all") return preview.items;
    return preview.items.filter((it) => it.status === activeTab);
  }, [preview, activeTab]);

  const newItems = useMemo(
    () => (preview?.items || []).filter((it) => it.status === "new" && it.file),
    [preview],
  );

  const summary = preview?.summary;
  const newSummary = summary?.new || { count: 0, bytes: 0 };
  const backedUpSummary = summary?.already_backed_up || { count: 0, bytes: 0 };
  const excludedSummary = summary?.excluded || { count: 0, bytes: 0 };
  const blockedSummary = summary?.blocked || { count: 0, bytes: 0 };
  const totalSummary = summary?.total || { count: 0, bytes: 0 };

  const scanPct = scanProgress?.totalBytes
    ? Math.min(100, Math.round((scanProgress.scannedBytes / scanProgress.totalBytes) * 100))
    : 0;

  async function handleConfirm() {
    if (!preview) return;
    setStarting(true);
    try {
      const itemsToUpload = [
        ...newItems.map((it) => ({
          file: it.file,
          relativePath: it.relativePath,
          sha256: it.sha256,
          handle: it.handle,
        })),
        ...(preview.emptyDirs || []),
      ];
      await onConfirmBackup(itemsToUpload);
      onOpenChange(false);
    } finally {
      setStarting(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) abortRef.current?.abort();
        if (!starting) onOpenChange(next);
      }}
    >
      <DialogContent className="sm:max-w-3xl max-h-[90vh] flex flex-col">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <FolderUp className="h-5 w-5 text-primary" />
            Folder Backup Preview
          </DialogTitle>
          <DialogDescription>
            {preview
              ? `Destination: ${preview.targetFolderPath} · Total scanned: ${totalSummary.count} files (${formatGB(totalSummary.bytes)})`
              : "Hashing files with SHA-256 and checking your vault backup index before uploading…"}
          </DialogDescription>
        </DialogHeader>

        {scanning ? (
          <div className="py-8 space-y-4">
            <div className="flex items-center justify-between text-sm">
              <span className="flex items-center gap-2 font-medium">
                <Loader2 className="h-4 w-4 animate-spin text-primary" />
                Computing SHA-256 fingerprints & checking duplicates…
              </span>
              <span className="tabular-nums text-muted-foreground">
                {scanProgress ? `${scanProgress.index}/${scanProgress.totalFiles} files (${formatGB(scanProgress.scannedBytes)} / ${formatGB(scanProgress.totalBytes)})` : "Starting…"}
              </span>
            </div>
            <Progress value={scanPct} className="h-2" />
            {scanProgress?.currentPath && (
              <p className="text-xs text-muted-foreground font-mono truncate">
                {scanProgress.currentPath}
              </p>
            )}
          </div>
        ) : error ? (
          <div className="rounded-xl border border-destructive/40 bg-destructive/10 p-4 text-sm text-destructive flex items-start gap-2.5">
            <AlertTriangle className="h-5 w-5 shrink-0 mt-0.5" />
            <div>
              <p className="font-semibold">Could not prepare backup preview</p>
              <p className="mt-1 opacity-90">{error}</p>
            </div>
          </div>
        ) : preview ? (
          <div className="flex flex-col gap-4 min-h-0 flex-1 overflow-hidden">
            {/* 4 Summary Cards with counts & totals in GB */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
              <SummaryCard
                label="New"
                count={newSummary.count}
                bytes={newSummary.bytes}
                tone="emerald"
                icon={CheckCircle2}
                active={activeTab === "new"}
                onClick={() => setActiveTab(activeTab === "new" ? "all" : "new")}
              />
              <SummaryCard
                label="Already backed up"
                count={backedUpSummary.count}
                bytes={backedUpSummary.bytes}
                tone="blue"
                icon={CopyCheck}
                active={activeTab === "already_backed_up"}
                onClick={() => setActiveTab(activeTab === "already_backed_up" ? "all" : "already_backed_up")}
              />
              <SummaryCard
                label="Excluded"
                count={excludedSummary.count}
                bytes={excludedSummary.bytes}
                tone="amber"
                icon={Filter}
                active={activeTab === "excluded"}
                onClick={() => setActiveTab(activeTab === "excluded" ? "all" : "excluded")}
              />
              <SummaryCard
                label="Blocked"
                count={blockedSummary.count}
                bytes={blockedSummary.bytes}
                tone="red"
                icon={Ban}
                active={activeTab === "blocked"}
                onClick={() => setActiveTab(activeTab === "blocked" ? "all" : "blocked")}
              />
            </div>

            {/* Exclusion toggles */}
            <div className="flex flex-wrap items-center gap-4 rounded-xl border border-border bg-muted/20 px-3 py-2 text-xs">
              <span className="font-semibold text-muted-foreground">Exclusions:</span>
              <label className="flex items-center gap-1.5 cursor-pointer">
                <Checkbox
                  checked={excludeRules.systemFiles}
                  onCheckedChange={(v) => setExcludeRules((r) => ({ ...r, systemFiles: Boolean(v) }))}
                />
                <span>System (.DS_Store, Thumbs.db)</span>
              </label>
              <label className="flex items-center gap-1.5 cursor-pointer">
                <Checkbox
                  checked={excludeRules.tempFiles}
                  onCheckedChange={(v) => setExcludeRules((r) => ({ ...r, tempFiles: Boolean(v) }))}
                />
                <span>Temp (*.tmp, *.part, ~$*)</span>
              </label>
              <label className="flex items-center gap-1.5 cursor-pointer">
                <Checkbox
                  checked={excludeRules.devDirs}
                  onCheckedChange={(v) => setExcludeRules((r) => ({ ...r, devDirs: Boolean(v) }))}
                />
                <span>Dev dirs (.git/, node_modules/)</span>
              </label>
            </div>

            {/* Tabs */}
            <div className="flex flex-wrap gap-1.5">
              {STATUS_TABS.map((t) => {
                const count =
                  t.key === "all"
                    ? totalSummary.count
                    : (summary?.[t.key]?.count ?? 0);
                return (
                  <button
                    key={t.key}
                    type="button"
                    onClick={() => setActiveTab(t.key)}
                    className={`px-2.5 py-1 rounded-lg text-xs font-medium border transition-colors ${
                      activeTab === t.key
                        ? "border-primary/50 bg-primary/15 text-primary"
                        : "border-border text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {t.label} ({count})
                  </button>
                );
              })}
            </div>

            {/* File breakdown table */}
            <div className="flex-1 min-h-[180px] max-h-72 overflow-y-auto rounded-xl border border-border">
              <table className="w-full text-xs">
                <thead className="sticky top-0 bg-muted/90 backdrop-blur text-muted-foreground border-b border-border">
                  <tr>
                    <th className="text-left px-3 py-2 font-semibold">Original Path</th>
                    <th className="text-right px-3 py-2 font-semibold w-28">Size</th>
                    <th className="text-left px-3 py-2 font-semibold w-28 hidden sm:table-cell">SHA-256</th>
                    <th className="text-left px-3 py-2 font-semibold w-44">Status &amp; Details</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/50">
                  {filteredItems.length === 0 ? (
                    <tr>
                      <td colSpan={4} className="px-3 py-8 text-center text-muted-foreground">
                        No files in this category.
                      </td>
                    </tr>
                  ) : (
                    filteredItems.map((item, idx) => (
                      <tr key={`${item.relativePath}-${idx}`} className="hover:bg-muted/20">
                        <td className="px-3 py-2 font-mono break-all text-foreground">
                          {item.relativePath}
                        </td>
                        <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap text-muted-foreground">
                          <div>{formatGB(item.size)}</div>
                          <div className="text-[10px] opacity-75">{formatBytes(item.size)}</div>
                        </td>
                        <td className="px-3 py-2 font-mono text-[11px] text-muted-foreground hidden sm:table-cell" title={item.sha256 || ""}>
                          {item.sha256 ? `${item.sha256.slice(0, 12)}…` : "—"}
                        </td>
                        <td className="px-3 py-2">
                          <StatusBadge status={item.status} />
                          {item.reason && (
                            <p className="text-[11px] text-muted-foreground mt-0.5 break-all">
                              {item.reason}
                            </p>
                          )}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        ) : null}

        <DialogFooter className="pt-2">
          <Button
            variant="outline"
            onClick={() => {
              abortRef.current?.abort();
              onOpenChange(false);
            }}
            disabled={starting}
          >
            Cancel
          </Button>
          <Button
            onClick={handleConfirm}
            disabled={
              scanning ||
              starting ||
              !preview ||
              (newItems.length === 0 && (preview.emptyDirs?.length || 0) === 0)
            }
          >
            {starting
              ? "Creating folders…"
              : newItems.length > 0
                ? `Start Backup (${newItems.length} new · ${formatGB(newSummary.bytes)})`
                : "Create Empty Folders"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function SummaryCard({ label, count, bytes, tone, icon: Icon, active, onClick }) {
  const toneStyles = {
    emerald: "border-emerald-500/30 bg-emerald-500/10 text-emerald-400",
    blue: "border-sky-500/30 bg-sky-500/10 text-sky-400",
    amber: "border-amber-500/30 bg-amber-500/10 text-amber-400",
    red: "border-destructive/40 bg-destructive/10 text-destructive",
  };
  return (
    <button
      type="button"
      onClick={onClick}
      className={`rounded-xl border p-3 text-left transition-all ${toneStyles[tone]} ${
        active ? "ring-2 ring-primary" : "hover:opacity-90"
      }`}
    >
      <div className="flex items-center justify-between gap-1">
        <span className="text-xs font-medium text-foreground">{label}</span>
        <Icon className="h-4 w-4 shrink-0" />
      </div>
      <div className="mt-1.5 text-base font-bold tabular-nums text-foreground">
        {formatGB(bytes)}
      </div>
      <div className="text-[11px] text-muted-foreground tabular-nums">
        {count} file{count !== 1 ? "s" : ""} · {formatBytes(bytes)}
      </div>
    </button>
  );
}

function StatusBadge({ status }) {
  switch (status) {
    case "new":
      return (
        <span className="inline-flex items-center rounded-md bg-emerald-500/15 px-1.5 py-0.5 text-[11px] font-semibold text-emerald-400">
          New
        </span>
      );
    case "already_backed_up":
      return (
        <span className="inline-flex items-center rounded-md bg-sky-500/15 px-1.5 py-0.5 text-[11px] font-semibold text-sky-400">
          Already backed up
        </span>
      );
    case "excluded":
      return (
        <span className="inline-flex items-center rounded-md bg-amber-500/15 px-1.5 py-0.5 text-[11px] font-semibold text-amber-400">
          Excluded
        </span>
      );
    case "blocked":
      return (
        <span className="inline-flex items-center rounded-md bg-destructive/15 px-1.5 py-0.5 text-[11px] font-semibold text-destructive">
          Blocked
        </span>
      );
    default:
      return <span className="text-[11px] text-muted-foreground">{status}</span>;
  }
}
