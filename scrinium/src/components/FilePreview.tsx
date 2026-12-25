import { useEffect, useMemo, useState, type CSSProperties } from "react";
import { scriniumIpc } from "../lib/ipc";
import type { FileViewKind } from "../lib/fileTypes";

interface FilePreviewProps {
  path: string;
  kind: FileViewKind;
  mime: string;
  /** SVG source when previewing the text buffer directly. */
  svgContent?: string;
  onEditSource?: () => void;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function hexDump(bytes: Uint8Array): string {
  const limit = Math.min(bytes.length, 256);
  const lines: string[] = [];
  for (let offset = 0; offset < limit; offset += 16) {
    const slice = bytes.slice(offset, Math.min(offset + 16, limit));
    const hex = Array.from(slice)
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join(" ");
    const ascii = Array.from(slice)
      .map((byte) => (byte >= 32 && byte < 127 ? String.fromCharCode(byte) : "."))
      .join("");
    lines.push(`${offset.toString(16).padStart(8, "0")}  ${hex.padEnd(47, " ")}  ${ascii}`);
  }
  if (bytes.length > limit) {
    lines.push(`… ${bytes.length - limit} more bytes`);
  }
  return lines.join("\n");
}

export default function FilePreview({
  path,
  kind,
  mime,
  svgContent,
  onEditSource,
}: FilePreviewProps) {
  const [url, setUrl] = useState<string | null>(null);
  const [size, setSize] = useState<number | null>(null);
  const [binaryHex, setBinaryHex] = useState<string>("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [mediaError, setMediaError] = useState<string | null>(null);

  // SVG source is rendered inline as a data URL, so toggling back from the
  // source editor is instant and needs no async file read or blob cleanup.
  const svgDataUrl = useMemo(() => {
    if (svgContent === undefined) return null;
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgContent)}`;
  }, [svgContent]);
  const svgSize = useMemo(
    () => (svgContent === undefined ? null : new TextEncoder().encode(svgContent).byteLength),
    [svgContent]
  );

  useEffect(() => {
    if (svgDataUrl !== null) return;
    let cancelled = false;
    let objectUrl: string | null = null;

    scriniumIpc
      .readWorkspaceFileBytes(path)
      .then((bytes) => {
        if (cancelled) return;
        setSize(bytes.byteLength);
        if (kind === "binary") {
          setBinaryHex(hexDump(bytes));
          setLoading(false);
          return;
        }
        const blob = new Blob([new Uint8Array(bytes)], { type: mime });
        objectUrl = URL.createObjectURL(blob);
        setUrl(objectUrl);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      });

    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [path, kind, mime, svgDataUrl]);

  const previewTitle = useMemo(() => path.split("/").pop() ?? path, [path]);
  const previewUrl = svgDataUrl ?? url;
  const previewSize = svgSize ?? size;
  const isLoading = svgDataUrl !== null ? false : loading;

  return (
    <div style={styles.root}>
      <div style={styles.header}>
        <span style={styles.fileName} title={path}>
          {previewTitle}
        </span>
        <span style={styles.meta}>{path}</span>
        {previewSize !== null && <span style={styles.badge}>{formatBytes(previewSize)}</span>}
        {onEditSource && (
          <button type="button" onClick={onEditSource} style={styles.actionBtn}>
            Edit Source
          </button>
        )}
      </div>

      <div style={styles.body}>
        {isLoading && <div style={styles.stateText}>Loading preview…</div>}

        {!isLoading && error && (
          <div style={styles.stateCard} role="alert">
            <div style={styles.stateTitle}>Preview unavailable</div>
            <div style={styles.stateText}>{error}</div>
          </div>
        )}

        {!isLoading && !error && kind === "binary" && (
          <div style={styles.binaryCard}>
            <div style={styles.stateTitle}>Binary file</div>
            <div style={styles.stateText}>
              {formatBytes(size ?? 0)} · previewing the first 256 bytes as hex.
            </div>
            <pre style={styles.hex}>{binaryHex || "(empty file)"}</pre>
          </div>
        )}

        {!isLoading && !error && previewUrl && (kind === "image" || svgDataUrl !== null) && (
          <div style={styles.imageStage}>
            {mediaError ? (
              <div style={styles.stateCard} role="alert">
                <div style={styles.stateTitle}>Image could not be decoded</div>
                <div style={styles.stateText}>{mediaError}</div>
              </div>
            ) : (
              <img
                key={svgDataUrl ? "svg-preview" : previewUrl}
                src={previewUrl}
                alt={previewTitle}
                onError={() => setMediaError("The browser could not decode this image.")}
                style={styles.image}
              />
            )}
          </div>
        )}

        {!isLoading && !error && previewUrl && kind === "video" && (
          <div style={styles.mediaColumn}>
            <video
              key={previewUrl}
              src={previewUrl}
              controls
              preload="metadata"
              onError={() =>
                setMediaError(
                  "This video container/codec is not supported by the embedded browser."
                )
              }
              style={styles.video}
            >
              Your environment does not support HTML5 video playback.
            </video>
            {mediaError && <div style={styles.inlineWarning}>{mediaError}</div>}
          </div>
        )}

        {!isLoading && !error && previewUrl && kind === "audio" && (
          <div style={styles.mediaColumn}>
            <div style={styles.audioArtwork} aria-hidden="true">
              ♪
            </div>
            <audio
              key={previewUrl}
              src={previewUrl}
              controls
              preload="metadata"
              onError={() =>
                setMediaError(
                  "This audio container/codec is not supported by the embedded browser."
                )
              }
              style={styles.audio}
            >
              Your environment does not support HTML5 audio playback.
            </audio>
            {mediaError && <div style={styles.inlineWarning}>{mediaError}</div>}
          </div>
        )}

        {!isLoading && !error && previewUrl && kind === "pdf" && (
          <iframe
            key={previewUrl}
            title={previewTitle}
            src={previewUrl}
            style={styles.pdfFrame}
          />
        )}
      </div>
    </div>
  );
}

const styles: Record<string, CSSProperties> = {
  root: {
    display: "flex",
    flexDirection: "column",
    width: "100%",
    height: "100%",
    background: "var(--ide-bg)",
    color: "var(--ide-text)",
  },
  header: {
    display: "flex",
    alignItems: "center",
    gap: 10,
    minHeight: 36,
    padding: "0 14px",
    borderBottom: "1px solid var(--ide-border)",
    background: "var(--ide-bar)",
    fontSize: 11,
    flexShrink: 0,
  },
  fileName: {
    fontWeight: 600,
    color: "var(--ide-text-strong)",
  },
  meta: {
    color: "var(--ide-muted)",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  badge: {
    marginLeft: "auto",
    color: "var(--ide-muted)",
    border: "1px solid var(--ide-border)",
    borderRadius: 3,
    padding: "1px 6px",
    fontSize: 10,
  },
  actionBtn: {
    marginLeft: "auto",
    background: "var(--ide-btn-bg)",
    color: "var(--ide-btn-text)",
    border: "1px solid var(--ide-btn-border)",
    borderRadius: 4,
    padding: "4px 10px",
    fontSize: 11,
    cursor: "pointer",
  },
  body: {
    flex: 1,
    minHeight: 0,
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    overflow: "auto",
    padding: 24,
  },
  stateText: {
    color: "var(--ide-muted)",
    fontSize: 12,
    lineHeight: 1.6,
  },
  stateCard: {
    maxWidth: 520,
    padding: "18px 22px",
    border: "1px solid var(--ide-border-strong)",
    borderRadius: 8,
    background: "var(--ide-side)",
  },
  stateTitle: {
    color: "var(--ide-text-strong)",
    fontWeight: 700,
    fontSize: 13,
    marginBottom: 6,
  },
  binaryCard: {
    width: "min(760px, 100%)",
    padding: "18px 22px",
    border: "1px solid var(--ide-border-strong)",
    borderRadius: 8,
    background: "var(--ide-side)",
  },
  hex: {
    margin: "14px 0 0",
    padding: 12,
    background: "var(--ide-bg)",
    border: "1px solid var(--ide-border)",
    borderRadius: 6,
    color: "var(--ide-text-soft)",
    fontSize: 11,
    lineHeight: 1.6,
    overflowX: "auto",
    fontFamily:
      "'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
  },
  imageStage: {
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    maxWidth: "100%",
    maxHeight: "100%",
    padding: 16,
    borderRadius: 8,
    border: "1px solid var(--ide-border)",
    backgroundImage:
      "linear-gradient(45deg, var(--ide-side) 25%, transparent 25%), linear-gradient(-45deg, var(--ide-side) 25%, transparent 25%), linear-gradient(45deg, transparent 75%, var(--ide-side) 75%), linear-gradient(-45deg, transparent 75%, var(--ide-side) 75%)",
    backgroundSize: "20px 20px",
    backgroundPosition: "0 0, 0 10px, 10px -10px, -10px 0px",
  },
  image: {
    display: "block",
    maxWidth: "100%",
    maxHeight: "calc(100vh - 280px)",
    objectFit: "contain",
  },
  mediaColumn: {
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    gap: 16,
    width: "min(760px, 100%)",
  },
  video: {
    width: "100%",
    maxHeight: "calc(100vh - 280px)",
    borderRadius: 8,
    background: "#000",
    outline: "1px solid var(--ide-border)",
  },
  audioArtwork: {
    width: 112,
    height: 112,
    borderRadius: 18,
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    fontSize: 46,
    color: "var(--ide-accent-fg)",
    background: "var(--ide-accent)",
    boxShadow: "var(--ide-shadow)",
  },
  audio: {
    width: "min(520px, 100%)",
  },
  inlineWarning: {
    color: "var(--ide-warn)",
    fontSize: 11,
    textAlign: "center",
  },
  pdfFrame: {
    width: "100%",
    height: "100%",
    minHeight: 420,
    border: "1px solid var(--ide-border)",
    borderRadius: 6,
    background: "var(--ide-side)",
  },
};
