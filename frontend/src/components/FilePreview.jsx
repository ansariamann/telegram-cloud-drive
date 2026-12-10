import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { X, Download, Pencil, Trash2, Loader2, Check, FolderInput } from "lucide-react";
import { inlineMediaKind, formatBytes, formatExactSize } from "@/lib/format";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { FolderPicker } from "@/components/FolderPicker";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { toast } from "sonner";
import { vaultFetch, vaultUrl, downloadFileById } from "@/lib/apiClient";

export function FilePreview({ fileId, onClose }) {
  const qc = useQueryClient();
  const [renaming, setRenaming] = useState(false);
  const [newName, setNewName] = useState("");
  const [moveOpen, setMoveOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);

  useEffect(() => {
    function onKey(e) {
      if (e.key === "Escape") onClose();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const { data: file, isLoading, isError } = useQuery({
    queryKey: ["file", fileId],
    queryFn: async () => {
      const res = await vaultFetch(`/api/files/${fileId}`);
      if (!res.ok) throw new Error("Not found");
      return await res.json();
    },
  });

  // Fetch folder breadcrumbs if file is in a folder
  const folderQuery = useQuery({
    queryKey: ["folder-breadcrumbs", file?.folder_id],
    queryFn: async () => {
      if (!file?.folder_id) return null;
      const res = await vaultFetch(`/api/folders/${file.folder_id}`);
      if (!res.ok) return null;
      return await res.json();
    },
    enabled: !!file?.folder_id,
  });

  const rename = useMutation({
    mutationFn: async (filename) => {
      const res = await vaultFetch(`/api/files/${fileId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ filename }),
      });
      if (!res.ok) throw new Error("Rename failed");
    },
    onSuccess: () => {
      toast.success("Renamed");
      setRenaming(false);
      qc.invalidateQueries({ queryKey: ["file", fileId] });
      qc.invalidateQueries({ queryKey: ["files"] });
    },
    onError: () => toast.error("Rename failed"),
  });

  const moveMutation = useMutation({
    mutationFn: async (folderId) => {
      const res = await vaultFetch(`/api/files/${fileId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ folder_id: folderId }),
      });
      if (!res.ok) throw new Error("Move failed");
    },
    onSuccess: () => {
      toast.success("File moved");
      qc.invalidateQueries({ queryKey: ["file", fileId] });
      qc.invalidateQueries({ queryKey: ["files"] });
      qc.invalidateQueries({ queryKey: ["folder-breadcrumbs"] });
    },
    onError: () => toast.error("Move failed"),
  });

  const del = useMutation({
    mutationFn: async () => {
      const res = await vaultFetch(`/api/files/${fileId}`, { method: "DELETE" });
      if (!res.ok) throw new Error("Delete failed");
    },
    onSuccess: () => {
      toast.success("Deleted");
      qc.invalidateQueries({ queryKey: ["files"] });
      onClose();
    },
    onError: () => toast.error("Delete failed"),
  });

  const folderPath = folderQuery.data?.breadcrumbs?.map((b) => b.name).join(" / ") ?? "Root";

  return (
    <div className="fixed inset-0 z-50 flex items-stretch bg-background/90 backdrop-blur">
      <div className="flex flex-1 flex-col md:flex-row">
        {/* Viewer */}
        <div className="relative flex-1 flex items-center justify-center min-h-0 min-w-0 p-4 md:p-8">
          <button
            onClick={onClose}
            className="absolute top-4 left-4 h-9 w-9 rounded-md border border-border bg-card/80 flex items-center justify-center text-muted-foreground hover:text-foreground cursor-pointer"
            aria-label="Close"
          >
            <X className="h-4 w-4" />
          </button>
          {isLoading ? (
            <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
          ) : isError || !file ? (
            <p role="alert">Unable to load file details. Close the preview and try again.</p>
          ) : (
            <PreviewBody key={file.id} file={file} />
          )}
        </div>

        {/* Sidebar */}
        <aside className="w-full md:w-80 border-t md:border-t-0 md:border-l border-border bg-card/80 backdrop-blur p-5 overflow-y-auto">
          {file && (
            <>
              <div className="mb-4">
                {renaming ? (
                  <div className="flex gap-1.5">
                    <Input
                      value={newName}
                      onChange={(e) => setNewName(e.target.value)}
                      className="h-8 text-sm"
                      autoFocus
                    />
                    <Button
                      size="sm"
                      className="h-8 px-2"
                      onClick={() => rename.mutate(newName)}
                      disabled={!newName.trim() || rename.isPending}
                    >
                      <Check className="h-4 w-4" />
                    </Button>
                  </div>
                ) : (
                  <div className="flex items-start gap-1.5 group">
                    <h2 className="text-base font-semibold break-all flex-1">
                      {file.filename}
                    </h2>
                    <button
                      onClick={() => {
                        setNewName(file.filename);
                        setRenaming(true);
                      }}
                      className="opacity-0 group-hover:opacity-100 text-muted-foreground hover:text-foreground p-1 cursor-pointer"
                      aria-label="Rename"
                    >
                      <Pencil className="h-3.5 w-3.5" />
                    </button>
                  </div>
                )}
                <p className="text-xs text-muted-foreground mt-1 uppercase tracking-wider">
                  {file.kind}
                </p>
              </div>

              <dl className="space-y-3 text-xs">
                <Row label="Exact Size" value={formatExactSize(file.size_bytes)} />
                <Row label="Full Path" value={file.full_path || (folderPath === "Root" ? `/${file.filename}` : `/${folderPath.replace(/\s*\/\s*/g, "/")}/${file.filename}`)} mono />
                {file.original_path && (
                  <Row label="Original Path" value={file.original_path} mono />
                )}
                <Row label="SHA-256" value={file.sha256 || "Not recorded"} mono />
                <Row label="Restore Status" value={file.restore_status || (file.sha256 ? "Verified" : "Ready")} />
                <Row label="MIME" value={file.mime} mono />
                <Row label="Added" value={new Date(file.created_at).toLocaleString()} />
                <Row label="Parts" value={String(file.parts?.length ?? 1)} />
                <div className="flex justify-between gap-3">
                  <dt className="text-muted-foreground">Location</dt>
                  <dd className="text-right break-all flex items-center gap-1">
                    <span>{folderPath}</span>
                    <button
                      onClick={() => setMoveOpen(true)}
                      className="text-muted-foreground hover:text-primary p-0.5 cursor-pointer"
                      aria-label="Move to folder"
                    >
                      <FolderInput className="h-3.5 w-3.5" />
                    </button>
                  </dd>
                </div>
              </dl>

              <div className="mt-6 flex flex-col gap-2">
                <button
                  onClick={() =>
                    downloadFileById(fileId).catch((err) =>
                      toast.error(err instanceof Error ? err.message : "Download failed"),
                    )
                  }
                  className="inline-flex items-center justify-center h-9 rounded-md bg-primary text-primary-foreground text-sm font-medium hover:bg-primary/90 cursor-pointer"
                >
                  <Download className="h-4 w-4 mr-1.5" />
                  Download
                </button>
                <Button variant="outline" onClick={() => setMoveOpen(true)} className="w-full">
                  <FolderInput className="h-4 w-4 mr-1.5" />
                  Move to Folder
                </Button>
                <Button
                  variant="destructive"
                  onClick={() => setDeleteOpen(true)}
                  className="w-full"
                >
                  <Trash2 className="h-4 w-4 mr-1.5" />
                  Delete
                </Button>
              </div>
            </>
          )}
        </aside>
      </div>

      <FolderPicker
        open={moveOpen}
        onOpenChange={setMoveOpen}
        currentFolderId={file?.folder_id ?? null}
        onSelect={(folderId) => moveMutation.mutate(folderId)}
      />

      <ConfirmDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        title={`Delete "${file?.filename ?? ""}"?`}
        description="This will permanently remove the file from Telegram and cannot be undone."
        confirmLabel="Delete"
        destructive
        onConfirm={() => del.mutate()}
      />
    </div>
  );
}

function Row({ label, value, mono }) {
  return (
    <div className="flex justify-between gap-3">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className={`text-right ${mono ? "font-mono" : ""} break-all`}>{value}</dd>
    </div>
  );
}

function PreviewBody({ file }) {
  const [imageFailed, setImageFailed] = useState(false);
  const preview = inlineMediaKind(file.mime);
  const src = vaultUrl(`/api/files/${file.id}/stream`);
  if (preview === "image") {
    if (imageFailed) return <p role="alert">This image could not be displayed. Use Download to open the file.</p>;
    return (
      <img
        onError={() => setImageFailed(true)}
        src={src}
        alt={file.filename}
        className="max-h-full max-w-full object-contain rounded-md"
      />
    );
  }
  if (preview === "video") {
    return <video src={src} controls className="max-h-full max-w-full rounded-md bg-black" />;
  }
  if (preview === "audio") {
    return (
      <div className="w-full max-w-md">
        <audio src={src} controls className="w-full" />
        <p className="mt-3 text-center text-sm text-muted-foreground truncate">{file.filename}</p>
      </div>
    );
  }
  return (
    <div className="text-center">
      <div className="h-20 w-20 mx-auto rounded-2xl bg-muted flex items-center justify-center mb-4 text-muted-foreground text-xs uppercase tracking-wider">
        {file.kind}
      </div>
      <p className="text-sm">No inline preview for this file type.</p>
      <p className="text-xs text-muted-foreground mt-1">{formatBytes(Number(file.size_bytes))}</p>
    </div>
  );
}
