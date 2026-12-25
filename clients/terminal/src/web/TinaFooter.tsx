"use client";
/** TinaFooter — Pin UI Blocx "CareMetric Footer" design adapted for TINA's landing page.
 *  Soft green rounded panel with organic mesh + hue wash, TINA brand lockup, 4 columns of
 *  real EN/VI navigation links, and a giant TINA mark popping in along the bottom edge. */
import { useEffect, useRef, useState, type CSSProperties } from "react";
import { MotionLink } from "./MotionLink";
import { useUiTheme } from "../app/theme";
import { TetBrandLogo } from "./tet/TetIcons";
import { LANDING_COPY, type LandingLang } from "./landingCopy";
import { TINA_ICON_BUBBLE_PATH, TINA_ICON_STEM_PATH, TINA_WORDMARK_LETTERS } from "./tinaFooterMark";
import "./tinaFooter.css";

interface FooterLinkItem {
  label: string;
  href?: string;
  onClick?: () => void;
}

interface FooterColumn {
  title: string;
  links: FooterLinkItem[];
}

export interface TinaFooterProps {
  lang: LandingLang;
  claiming: boolean;
  onPrimarySignIn: () => void;
  onSwitchLang: (next: LandingLang) => void;
}

function delayStyle(seconds: number): CSSProperties {
  return { "--cmf-d": `${seconds.toFixed(3)}s` } as CSSProperties;
}

export function TinaFooter({
  lang,
  claiming,
  onPrimarySignIn,
  onSwitchLang,
}: TinaFooterProps) {
  const copy = LANDING_COPY[lang];
  const [uiTheme] = useUiTheme();
  const footerRef = useRef<HTMLElement>(null);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const el = footerRef.current;
    if (!el) return;
    if (typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { threshold: 0.12 },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const columns: FooterColumn[] =
    lang === "vi"
      ? [
          {
            title: "Sản phẩm",
            links: [
              { label: "Chrome Extension", href: "#extension" },
              { label: "Cách hoạt động", href: "#how" },
              { label: "Công cụ họp", href: "#use-cases" },
              { label: "Bắt đầu nhanh", href: "#home-hero" },
            ],
          },
          {
            title: "Tình huống",
            links: [
              { label: "Họp song ngữ VI–EN", href: "#use-cases" },
              { label: "Standup & Wiki", href: "#use-cases" },
              { label: "Kinh doanh & CSKH", href: "#use-cases" },
              { label: "Bắt kịp 60 giây", href: "#extension" },
            ],
          },
          {
            title: "Tin cậy & Tích hợp",
            links: [
              { label: "Hạ tầng riêng", href: "#privacy" },
              { label: copy.privacy.policyLink, href: "/privacy" },
              { label: "Nền tảng & AI", href: "#platforms" },
              { label: "Câu hỏi thường gặp", href: "#faq" },
            ],
          },
          {
            title: "Workspace",
            links: [
              { label: claiming ? copy.footer.col3Claim : copy.footer.col3SignIn, onClick: onPrimarySignIn },
              { label: copy.footer.col3AuthOptions, href: "#signin" },
              { label: "Chuyển sang English", onClick: () => onSwitchLang("en") },
              { label: "Về đầu trang ↑", href: "#home-hero" },
            ],
          },
        ]
      : [
          {
            title: "Product",
            links: [
              { label: "Chrome Extension", href: "#extension" },
              { label: "How it works", href: "#how" },
              { label: "Meeting tools", href: "#use-cases" },
              { label: "Live hero demo", href: "#home-hero" },
            ],
          },
          {
            title: "Use cases",
            links: [
              { label: "Bilingual VI + EN calls", href: "#use-cases" },
              { label: "Standups & Wiki", href: "#use-cases" },
              { label: "Client commitments", href: "#use-cases" },
              { label: "60-second catch-up", href: "#extension" },
            ],
          },
          {
            title: "Trust & Integrations",
            links: [
              { label: "Private infra", href: "#privacy" },
              { label: copy.privacy.policyLink, href: "/privacy" },
              { label: "Platforms & models", href: "#platforms" },
              { label: "FAQ", href: "#faq" },
            ],
          },
          {
            title: "Workspace",
            links: [
              { label: claiming ? copy.footer.col3Claim : copy.footer.col3SignIn, onClick: onPrimarySignIn },
              { label: copy.footer.col3AuthOptions, href: "#signin" },
              { label: "Tiếng Việt (VI)", onClick: () => onSwitchLang("vi") },
              { label: "Back to top ↑", href: "#home-hero" },
            ],
          },
        ];

  return (
    <div className="cmf-page">
      <footer
        ref={footerRef}
        className={`cmf ${visible ? "is-visible" : ""}`}
        aria-label="TINA footer"
        data-testid="tina-footer"
      >
        {/* Rounded soft-green panel rising into place */}
        <div className="cmf__panel">
          <span className="cmf__texture" aria-hidden="true" />
          <span className="cmf__hue" aria-hidden="true" />
        </div>

        <div className="cmf__stage">
          <a
            href="#home-hero"
            className="cmf__brand cmf__fade"
            style={delayStyle(0.25)}
            aria-label="TINA home"
          >
            <span className="cmf__brand-badge" aria-hidden="true">
              {uiTheme === "tet-2027" ? (
                <TetBrandLogo size={44} />
              ) : (
                /* eslint-disable-next-line @next/next/no-img-element */
                <img src="/tina-logo.svg" alt="" width={44} height={44} draggable={false} />
              )}
            </span>
            <span className="cmf__brand-name">TINA</span>
          </a>

          <nav className="cmf__cols" aria-label="Footer">
            {columns.map((col, ci) => (
              <div key={col.title} className="cm__col">
                <h2 className="cmf__heading cmf__fade" style={delayStyle(0.32 + ci * 0.07)}>
                  {col.title}
                </h2>
                <ul className="cmf__list">
                  {col.links.map((item, li) => (
                    <li
                      key={item.label}
                      className="cmf__fade"
                      style={delayStyle(0.38 + ci * 0.07 + li * 0.04)}
                    >
                      {item.onClick ? (
                        <button type="button" className="cmf__link" onClick={item.onClick}>
                          {item.label}
                        </button>
                      ) : item.href === "/privacy" ? (
                        <MotionLink className="cmf__link" href="/privacy" direction="forward">
                          {item.label}
                        </MotionLink>
                      ) : (
                        <a className="cmf__link" href={item.href}>
                          {item.label}
                        </a>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </nav>

          <p className="cmf__copy cmf__fade" style={delayStyle(0.75)}>
            <span>{copy.footer.copyright}</span>
            <span className="cmf__motto">{copy.footer.motto}</span>
          </p>

          {/* Giant TINA mark bleeding off the bottom edge */}
          <svg className="cmf__mark" viewBox="0 0 1440 354" aria-hidden="true">
            <g className="cmf__mark-icon">
              <path d={TINA_ICON_BUBBLE_PATH} className="cmf__mark-shape" />
              <path d={TINA_ICON_STEM_PATH} className="cmf__mark-stem" />
            </g>
            {TINA_WORDMARK_LETTERS.map((letter, idx) => (
              <path
                key={letter.id}
                d={letter.d}
                className="cmf__mark-shape cmf__mark-letter"
                style={delayStyle(0.62 + idx * 0.08)}
              />
            ))}
          </svg>
        </div>
      </footer>
    </div>
  );
}
