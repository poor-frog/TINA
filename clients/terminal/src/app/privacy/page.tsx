import type { Metadata } from "next";
import { MotionLink } from "../../web/MotionLink";
import "../../web/tokens.css";
import styles from "./PrivacyPolicy.module.css";

export const metadata: Metadata = {
  title: "Privacy Policy — MeetTina",
  description:
    "How MeetTina and the MeetTina Chrome Extension handle authentication, Google Calendar, meeting data, and browser permissions.",
};

const SECTIONS = [
  { id: "information", num: "01", label: "Information We Process" },
  { id: "calendar", num: "02", label: "Google Calendar" },
  { id: "extension-limits", num: "03", label: "What the Extension Does Not Do" },
  { id: "permissions", num: "04", label: "Chrome Extension Permissions" },
  { id: "security", num: "05", label: "Security, Retention & Revocation" },
] as const;

export default function PrivacyPolicyPage() {
  return (
    <div className={`tina-landing ${styles.root}`} lang="en">
      <div className={styles.grain} aria-hidden="true" />

      <header className={styles.navWrap}>
        <div className={styles.container}>
          <nav className={styles.navRow} aria-label="Privacy policy navigation">
            <MotionLink href="/" direction="back" className={styles.wordmark} aria-label="TINA home">
              <span className={styles.wordmarkBadge}>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src="/tina-logo.svg" alt="" width={20} height={20} />
              </span>
              <span className={styles.wordmarkName}>TINA</span>
            </MotionLink>

            <div className={styles.navPill}>
              <a href="#information">Data</a>
              <a href="#calendar">Calendar</a>
              <a href="#extension-limits">No Capture</a>
              <a href="#permissions">Permissions</a>
              <a href="#security">Security</a>
            </div>

            <MotionLink href="/" direction="back" className={styles.backBtn}>
              <span aria-hidden="true">←</span>
              <span>Back to MeetTina</span>
            </MotionLink>
          </nav>
        </div>
      </header>

      <main className={styles.main}>
        <div className={styles.container}>
          <section className={styles.hero}>
            <p className={styles.kicker}>
              <span className={styles.kickerDot} aria-hidden="true" />
              <span>Privacy Policy</span>
            </p>
            <h1 className={styles.title}>
              MeetTina &amp;{" "}
              <span className={styles.titleSerif}>Chrome Extension</span>
            </h1>
            <p className={styles.lead}>
              How MeetTina and the MeetTina Chrome Extension handle authentication, Google Calendar,
              meeting data, and browser permissions.
            </p>
            <div className={styles.metaRow}>
              <span className={styles.metaPill}>Effective date: November 27, 2026</span>
              <span className={styles.metaPill}>
                Applies to <code>meettina.site</code>
              </span>
            </div>
          </section>

          <section className={styles.summaryStrip} aria-label="Key privacy highlights">
            <article className={`${styles.summaryCard} ${styles.summaryCardHighlight}`}>
              <span className={styles.summaryTag}>A / NO BROWSER CAPTURE</span>
              <strong>No mic, camera, or tab audio capture</strong>
              <p>
                The Chrome Extension never records browser media streams or reads unrelated tabs.
              </p>
            </article>
            <article className={styles.summaryCard}>
              <span className={styles.summaryTag}>B / OPTIONAL CALENDAR</span>
              <strong>Read-only Google Calendar sync</strong>
              <p>
                Refresh tokens are encrypted at rest and can be disconnected anytime in Settings.
              </p>
            </article>
            <article className={styles.summaryCard}>
              <span className={styles.summaryTag}>C / REVOCABLE ACCESS</span>
              <strong>Scoped PKCE tokens over HTTPS</strong>
              <p>
                Sign out from the extension or revoke tokens immediately in MeetTina Settings.
              </p>
            </article>
          </section>

          <div className={styles.contentGrid}>
            <aside className={styles.toc} aria-label="Policy sections">
              <p className={styles.tocLabel}>Contents</p>
              <ol className={styles.tocList}>
                {SECTIONS.map((sec) => (
                  <li key={sec.id}>
                    <a href={`#${sec.id}`} className={styles.tocLink}>
                      <span className={styles.tocNum}>{sec.num}</span>
                      <span>{sec.label}</span>
                    </a>
                  </li>
                ))}
              </ol>
              <div className={styles.tocFoot}>
                Need data access or account deletion? Sign in at{" "}
                <MotionLink href="/" direction="back">meettina.site</MotionLink> or contact your workspace admin.
              </div>
            </aside>

            <div className={styles.sections}>
              <section id="information" className={styles.card}>
                <div className={styles.cardHeader}>
                  <span className={styles.cardNum}>01</span>
                  <h2>1. Information We Process</h2>
                </div>
                <ul>
                  <li>
                    <strong>Account &amp; authentication data:</strong> When you sign in with Google to
                    connect MeetTina or the Chrome Extension, we process your Google account email
                    address and verified Google subject identifier to match your MeetTina account and
                    issue a revocable PKCE extension session token.
                  </li>
                  <li>
                    <strong>Authorized meeting &amp; transcript data:</strong> When you view meetings,
                    send or stop a MeetTina Bot, read live or archived transcripts, translate text, or
                    ask questions about a meeting, requests are sent solely to your configured MeetTina
                    instance (<code>https://meettina.site</code>) and scoped to meetings you own or are
                    authorized to access.
                  </li>
                  <li>
                    <strong>Active tab meeting URL &amp; in-call display context:</strong> On supported
                    meeting URLs (such as <code>meet.google.com</code>), the extension inspects the
                    active meeting URL only when needed to detect the meeting room, show the MeetTina
                    overlay, and match participant display labels/avatars already visible on the page
                    with your authorized meeting speaker data.
                  </li>
                  <li>
                    <strong>Local extension preferences:</strong> Theme, transcript display language,
                    panel position, and meeting timestamp pins are stored locally in Chrome extension
                    storage.
                  </li>
                </ul>
              </section>

              <section id="calendar" className={styles.card}>
                <div className={styles.cardHeader}>
                  <span className={styles.cardNum}>02</span>
                  <h2>2. Google Calendar</h2>
                </div>
                <p>
                  Connecting Google Calendar is optional. MeetTina uses read-only access to list your
                  calendars and import upcoming meetings from the calendars you add. It reads event
                  titles, times, descriptions, locations, meeting links, and available attendee and
                  response details. MeetTina uses that information to show upcoming meetings, support
                  meeting preparation and enabled follow-ups, and send a bot when you enable auto-join
                  for a selected calendar.
                </p>
                <p>
                  MeetTina stores your connected Google account, calendar selections, and imported
                  meeting records on its servers. It encrypts your refresh token at rest and uses it to
                  sync while the connection is active. The hosted service uses AWS to process and store
                  this data. If you enable follow-up emails, eligible recipients can receive those
                  emails through our email service. MeetTina does not sell Google user data or use it
                  for advertising.
                </p>
                <p>
                  Earlier versions let users grant additional read-only Google Meet and People access.
                  Where such a grant remains active, MeetTina uses it to match recorded Meet attendance
                  to email addresses for follow-up.
                </p>
                <p>
                  To stop sync and remove the stored grant, go to{" "}
                  <strong>Settings → Calendar &amp; Auto-join → Disconnect account</strong>. Calendar
                  sources from that account are removed. Meetings with another source, manually planned
                  meetings, and existing meeting artifacts may remain. You can also revoke access from
                  your Google Account. For remaining data, use the deletion request process below.
                </p>
              </section>

              <section id="extension-limits" className={styles.card}>
                <div className={styles.cardHeader}>
                  <span className={styles.cardNum}>03</span>
                  <h2>3. What the Chrome Extension Does Not Do</h2>
                </div>
                <ul>
                  <li>
                    <strong>No audio, microphone, or video capture:</strong> The MeetTina Chrome
                    Extension does not request microphone, camera, or tab audio capture permissions and
                    does not record or upload browser media streams.
                  </li>
                  <li>
                    <strong>No browsing-history tracking or advertising use:</strong> MeetTina never
                    reads unrelated browser tabs, never injects ads, and never sells or transfers user
                    data to data brokers or third-party advertisers.
                  </li>
                  <li>
                    <strong>No background bot auto-joining:</strong> The extension only sends or stops
                    a MeetTina Bot in response to an explicit user action.
                  </li>
                </ul>
              </section>

              <section id="permissions" className={styles.card}>
                <div className={styles.cardHeader}>
                  <span className={styles.cardNum}>04</span>
                  <h2>4. Chrome Extension Permissions</h2>
                </div>
                <ul className={styles.permGrid}>
                  <li className={styles.permItem}>
                    <span className={styles.permName}>identity</span>
                    <span>
                      Runs the PKCE authorization flow with{" "}
                      <code>https://meettina.site/connect-extension</code>.
                    </span>
                  </li>
                  <li className={styles.permItem}>
                    <span className={styles.permName}>storage</span>
                    <span>
                      Stores your revocable extension session credential and UI preferences locally.
                    </span>
                  </li>
                  <li className={styles.permItem}>
                    <span className={styles.permName}>tabs</span>
                    <span>
                      Detects supported meeting links in the active tab and opens your meetings on
                      MeetTina.
                    </span>
                  </li>
                  <li className={styles.permItem}>
                    <span className={styles.permName}>sidePanel</span>
                    <span>
                      Renders the authorized transcript viewer inside Chrome&apos;s side panel.
                    </span>
                  </li>
                  <li className={styles.permItem}>
                    <span className={styles.permName}>Host access</span>
                    <span>
                      Access to <code>meettina.site</code> and <code>meet.google.com</code>{" "}
                      communicates with the MeetTina API and renders the optional in-call MeetTina
                      panel inside Google Meet.
                    </span>
                  </li>
                </ul>
              </section>

              <section id="security" className={styles.card}>
                <div className={styles.cardHeader}>
                  <span className={styles.cardNum}>05</span>
                  <h2>5. Security, Retention &amp; Revocation</h2>
                </div>
                <p>
                  All extension communication with MeetTina uses HTTPS. Browser extension tokens are
                  scoped strictly to extension meeting/transcript routes and can be revoked immediately
                  at any time by clicking <strong>Sign out</strong> in the extension or revoking tokens
                  in MeetTina Settings.
                </p>
                <p>
                  For data access, correction, or account deletion requests, please sign in at{" "}
                  <MotionLink href="/" direction="back" className={styles.inlineLink}>
                    https://meettina.site
                  </MotionLink>{" "}
                  or contact your MeetTina workspace administrator.
                </p>
              </section>
            </div>
          </div>
        </div>
      </main>

      <footer className={styles.footerWrap} aria-label="Privacy page footer">
        <div className={styles.footerPanel}>
          <div className={styles.footerInner}>
            <MotionLink href="/" direction="back" className={styles.footerBrand}>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src="/tina-logo.svg" alt="" width={24} height={24} />
              <span>TINA</span>
            </MotionLink>
            <p className={styles.footerMeta}>© 2026 TINA — Self-hosted AI meeting teammate.</p>
            <div className={styles.footerLinks}>
              <MotionLink href="/" direction="back">Landing</MotionLink>
              <a href="#calendar">Google Calendar</a>
              <a href="#permissions">Extension Permissions</a>
              <a href="#security">Security</a>
            </div>
          </div>
        </div>
      </footer>
    </div>
  );
}
