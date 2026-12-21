"use client";
/** ComposerAttachmentsStrip — BoardUI Composer Attachments + Composer Loader cards.
 *  Renders thumbnails or color-coded file badges, human-readable file sizes, rotating SVG
 *  upload rings while uploading, and clear per-file error feedback. */
import { AlertCircle, Check, X } from "lucide-react";
import {
  attachmentTypeMeta,
  formatAttachmentSize,
  type PendingAttachment,
} from "./chatComposerUtils";
import styles from "./composerAttachments.module.css";

function toneClassName(tone: ReturnType<typeof attachmentTypeMeta>["tone"]): string {
  switch (tone) {
    case "pdf":
      return styles.tonePdf;
    case "sheet":
      return styles.toneSheet;
    case "code":
      return styles.toneCode;
    case "archive":
      return styles.toneArchive;
    case "doc":
      return styles.toneDoc;
    default:
      return "";
  }
}

export function ComposerAttachmentsStrip({
  attachments,
  uploading = false,
  onRemove,
}: {
  attachments: PendingAttachment[];
  uploading?: boolean;
  onRemove: (id: string) => void;
}) {
  if (attachments.length === 0) return null;

  return (
    <div
      className={styles.strip}
      aria-label="Pending attachments"
      data-testid="composer-attachments-strip"
    >
      {attachments.map((att) => {
        const status = att.status ?? (uploading ? "uploading" : "ready");
        const isUploading = status === "uploading";
        const isUploaded = status === "uploaded";
        const isError = status === "error";
        const typeMeta = attachmentTypeMeta(att.file);
        const sizeLabel = formatAttachmentSize(att.file.size);

        const cardClass = [
          styles.card,
          isUploading ? styles.cardUploading : "",
          isUploaded ? styles.cardUploaded : "",
          isError ? styles.cardError : "",
        ]
          .filter(Boolean)
          .join(" ");

        return (
          <div
            key={att.id}
            className={cardClass}
            data-testid="composer-attachment-card"
            data-upload-status={status}
            title={isError && att.error ? `${att.file.name} — ${att.error}` : `${att.file.name} (${sizeLabel})`}
          >
            <span className={`${styles.thumb} ${!att.isImage ? toneClassName(typeMeta.tone) : ""}`} aria-hidden="true">
              {att.isImage && att.previewUrl ? (
                <img src={att.previewUrl} alt="" />
              ) : (
                <span className={styles.typeTag}>{typeMeta.label}</span>
              )}

              {isUploading && (
                <span className={styles.loaderOverlay} data-testid="composer-attachment-loader">
                  <svg className={styles.loaderSvg} viewBox="0 0 24 24" fill="none">
                    <circle className={styles.loaderTrack} cx="12" cy="12" r="9" strokeWidth="2.6" />
                    <path className={styles.loaderArc} d="M12 3a9 9 0 0 1 9 9" strokeWidth="2.6" />
                  </svg>
                </span>
              )}

              {isUploaded && (
                <span className={`${styles.statusDot} ${styles.statusDotOk}`}>
                  <Check size={8} strokeWidth={3} />
                </span>
              )}

              {isError && (
                <span className={`${styles.statusDot} ${styles.statusDotErr}`}>
                  <AlertCircle size={9} strokeWidth={2.5} />
                </span>
              )}
            </span>

            <span className={styles.meta}>
              <span className={styles.name}>{att.file.name}</span>
              <span
                role={isError ? "alert" : undefined}
                className={`${styles.sub} ${
                  isUploading ? styles.subUploading : isError ? styles.subError : ""
                }`.trim()}
              >
                {isUploading
                  ? `Uploading… · ${sizeLabel}`
                  : isError
                    ? att.error || "Upload failed"
                    : `${typeMeta.label} · ${sizeLabel}`}
              </span>
            </span>

            <button
              type="button"
              className={styles.remove}
              aria-label={`Remove attachment ${att.file.name}`}
              disabled={isUploading}
              onClick={() => onRemove(att.id)}
            >
              <X size={13} strokeWidth={1.9} aria-hidden="true" />
            </button>
          </div>
        );
      })}
    </div>
  );
}
