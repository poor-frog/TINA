import type { Metadata } from "next";
import { AnimateUIProvider } from "@animate-ui/react/provider";
import "./globals.css";
import { Analytics } from "./AnalyticsScript";

export const metadata: Metadata = {
  title: "TINA — AI Meeting Companion",
  description:
    "Self-hosted meeting bots, live bilingual transcription, grounded notes, and developer workbench.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" data-theme="dark" data-ui-theme="default" data-tet-effects="on" suppressHydrationWarning>
      <head>
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" />
        <link
          href="https://fonts.googleapis.com/css2?family=Be+Vietnam+Pro:ital,wght@0,400;0,500;0,600;0,700;0,800;1,400&family=Instrument+Serif:ital@0;1&family=Inter:wght@400;500;600;700;800&family=JetBrains+Mono:wght@400;500;600&family=Newsreader:ital,opsz,wght@0,6..72,400;0,6..72,500;1,6..72,400;1,6..72,500&display=swap"
          rel="stylesheet"
        />
        {/* apply saved color mode + UI theme before first paint to prevent flash on reload */}
        <script
          dangerouslySetInnerHTML={{
            __html: `try{var d=document.documentElement;if(localStorage.getItem('tina.terminal.theme')==='light')d.setAttribute('data-theme','light');if(localStorage.getItem('tina.terminal.uiTheme')==='tet-2027')d.setAttribute('data-ui-theme','tet-2027');if(localStorage.getItem('tina.terminal.tetEffects')==='off')d.setAttribute('data-tet-effects','off')}catch(e){}`,
          }}
        />
      </head>
      <body>
        <AnimateUIProvider tempo={1}>
          {children}
        </AnimateUIProvider>
        <Analytics />
      </body>
    </html>
  );
}
