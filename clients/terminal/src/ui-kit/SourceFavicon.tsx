"use client";
/** SourceFavicon — Displays a real website favicon for public domains with a crisp
 *  contrast backing on dark/light themes, automatically falling back to a deterministic
 *  colored domain monogram for local/private hosts or when the favicon fails to load. */
import { useEffect, useRef, useState } from "react";
import styles from "./sourceFavicon.module.css";

const DOMAIN_ACCENTS: ReadonlyArray<{ bg: string; fg: string }> = [
  { bg: "#1f7a5f", fg: "#ffffff" },
  { bg: "#2f6fec", fg: "#ffffff" },
  { bg: "#e56d24", fg: "#ffffff" },
  { bg: "#7c3aed", fg: "#ffffff" },
  { bg: "#0891b2", fg: "#ffffff" },
  { bg: "#c2410c", fg: "#ffffff" },
];

const PUBLIC_HOSTNAME_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const IPV4_LITERAL_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const PRIVATE_TLDS = new Set([
  "localhost",
  "local",
  "internal",
  "lan",
  "home",
  "corp",
  "intranet",
  "arpa",
  "example",
  "invalid",
  "test",
]);

export function sourceDomainAccent(host: string): { bg: string; fg: string } {
  const clean = host.trim().toLowerCase();
  let h = 0;
  for (let i = 0; i < clean.length; i += 1) {
    h = (h * 31 + clean.charCodeAt(i)) % 997;
  }
  return DOMAIN_ACCENTS[h % DOMAIN_ACCENTS.length];
}

/** Returns a safe public favicon URL, or null for localhost / raw IPs / private TLDs
 *  so internal hostnames are never leaked to a third-party favicon service. */
export function sourceFaviconUrl(host?: string | null): string | null {
  if (!host) return null;
  const clean = host.trim().toLowerCase().replace(/^www\./, "").replace(/\.+$/, "");
  if (!clean || clean.length > 253) return null;
  if (IPV4_LITERAL_RE.test(clean)) return null;
  if (!PUBLIC_HOSTNAME_RE.test(clean)) return null;
  const tld = clean.slice(clean.lastIndexOf(".") + 1);
  if (PRIVATE_TLDS.has(tld) || /^\d+$/.test(tld)) return null;
  return `https://www.google.com/s2/favicons?domain=${encodeURIComponent(clean)}&sz=32`;
}

export function SourceFavicon({
  host,
  fallbackChar,
  size = 16,
  shape = "rounded",
  className = "",
  title,
}: {
  host?: string | null;
  fallbackChar?: string;
  size?: 12 | 14 | 16;
  shape?: "rounded" | "circle";
  className?: string;
  title?: string;
}) {
  const cleanHost = (host || "").trim().toLowerCase().replace(/^www\./, "");
  const faviconUrl = sourceFaviconUrl(cleanHost);
  const accent = sourceDomainAccent(cleanHost || fallbackChar || "source");
  const monogram = ((cleanHost.charAt(0) || fallbackChar || "•").slice(0, 1)).toUpperCase();

  const imgRef = useRef<HTMLImageElement>(null);
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
    const el = imgRef.current;
    if (faviconUrl && el && el.complete && el.naturalWidth > 0) {
      setLoaded(true);
    } else {
      setLoaded(false);
    }
  }, [faviconUrl]);

  const shapeClass =
    shape === "circle"
      ? styles.circle
      : size <= 12
        ? styles.roundedSm
        : styles.rounded;

  const padClass =
    shape === "circle"
      ? styles.imgPadCircle
      : size <= 12
        ? styles.imgPadSm
        : styles.imgPadMd;

  const fontSize = size <= 12 ? 8.5 : size <= 14 ? 9 : 9.5;
  const showImage = Boolean(faviconUrl) && !failed;

  return (
    <span
      className={`${styles.root} ${shapeClass} ${loaded && showImage ? styles.loaded : ""} ${className}`.trim()}
      style={{
        width: `${size}px`,
        height: `${size}px`,
        fontSize: `${fontSize}px`,
        background: accent.bg,
        color: accent.fg,
      }}
      title={title}
      aria-hidden="true"
      data-favicon-state={loaded && showImage ? "loaded" : "fallback"}
    >
      <span className={`${styles.fallback} ${loaded && showImage ? styles.fallbackHidden : ""}`}>
        {monogram}
      </span>
      {showImage && faviconUrl && (
        <img
          ref={imgRef}
          src={faviconUrl}
          alt=""
          width={size}
          height={size}
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          className={`${styles.img} ${padClass} ${loaded ? styles.imgVisible : ""}`}
          onLoad={(e) => {
            if (e.currentTarget.naturalWidth > 0) {
              setLoaded(true);
            } else {
              setFailed(true);
            }
          }}
          onError={() => {
            setLoaded(false);
            setFailed(true);
          }}
        />
      )}
    </span>
  );
}
