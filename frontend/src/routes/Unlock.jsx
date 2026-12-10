import { useNavigate } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { useRef, useState, useEffect } from "react";
import { Lock, PauseCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useUploadManager } from "@/contexts/UploadContext";
import { formatGB } from "@/lib/format";

export function Unlock() {
  const nav = useNavigate();
  const qc = useQueryClient();
  const passcodeRef = useRef(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const { uploads, notifyVaultUnlocked } = useUploadManager();

  const pausedUploads = uploads.filter((u) => u.status === "vault_locked");
  const pausedConfirmedBytes = pausedUploads.reduce(
    (sum, u) => sum + (u.checkpoint?.confirmedBytes || 0),
    0,
  );

  useEffect(() => {
    document.title = "Unlock | Telegram File Vault";
  }, []);

  async function submit(e) {
    e.preventDefault();
    setLoading(true);
    setError(null);
    const passcode = passcodeRef.current?.value ?? "";
    try {
      const res = await fetch("/api/unlock", {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ passcode }),
      });
      if (!res.ok) {
        if (res.status === 429) {
          const seconds = Number(res.headers.get("Retry-After"));
          setError(seconds > 0 ? `Too many attempts. Try again in ${seconds} seconds.` : "Too many attempts. Try again shortly.");
        } else {
          setError(res.status === 401 ? "Incorrect passcode" : "Unable to unlock the vault. Please try again.");
        }
        return;
      }
      await qc.invalidateQueries({ queryKey: ["unlock-status"] });
      notifyVaultUnlocked();
      nav("/");
    } catch {
      setError("Failed to communicate with server");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="min-h-screen flex items-center justify-center bg-background px-4">
      <form
        onSubmit={submit}
        className="w-full max-w-sm rounded-xl border border-border bg-card p-8 shadow-2xl"
      >
        <div className="mb-6 flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-primary/15 text-primary">
            <Lock className="h-5 w-5" />
          </div>
          <div>
            <h1 className="text-lg font-semibold tracking-tight">Vault</h1>
            <p className="text-xs text-muted-foreground">Enter passcode to unlock</p>
          </div>
        </div>
        {pausedUploads.length > 0 && (
          <div className="mb-4 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2.5 text-xs text-amber-200 flex items-start gap-2">
            <PauseCircle className="h-4 w-4 shrink-0 text-amber-400 mt-0.5" />
            <div>
              <p className="font-medium text-amber-300">
                {pausedUploads.length} upload{pausedUploads.length !== 1 ? "s" : ""} paused
              </p>
              <p className="text-muted-foreground mt-0.5">
                {formatGB(pausedConfirmedBytes)} confirmed. Unlock to resume from the last confirmed part.
              </p>
            </div>
          </div>
        )}
        <Input
          ref={passcodeRef}
          type="password"
          placeholder="Passcode"
          autoFocus
          autoComplete="current-password"
          className="mb-3"
        />
        {error && <p className="mb-3 text-sm text-destructive">{error}</p>}
        <Button type="submit" disabled={loading} className="w-full">
          {loading ? "Unlocking…" : pausedUploads.length > 0 ? "Unlock & Resume" : "Unlock"}
        </Button>
      </form>
    </div>
  );
}
