import type { NextConfig } from "next";
import path from "path";

/**
 * Terminal composition root.
 *
 * Same-origin fallback for `/b/` (per-bot VNC/CDP), targeting the deploy SSOT `TINA_API_URL`.
 * During early scaffolding (no backend) the rewrite is simply omitted so `npm run dev` works
 * against the prototype with no env required.
 *
 * NOTE: `/ws` is intentionally NOT rewritten here — Next.js rewrites proxy HTTP only and do not
 * carry the WebSocket upgrade. The custom server (server.mjs) handles the `/ws` upgrade directly,
 * proxying it to the gateway with the server-side api_key. A rewrite here would shadow that path.
 */
const TINA_API_URL = process.env.TINA_API_URL;

const DEVTOOLS_STUB_REL = "./src/web/openui/devtoolsStub.ts";
const DEVTOOLS_STUB_ABS = path.resolve(__dirname, "src/web/openui/devtoolsStub.ts");

const nextConfig: NextConfig = {
  ...(process.env.BUILD_STANDALONE === "1" ? { output: "standalone" } : {}),
  serverExternalPackages: [
    "@copilotkit/runtime",
    "pino",
    "pino-pretty",
    "graphql-yoga",
    "type-graphql",
  ],
  turbopack: {
    root: path.resolve(__dirname),
    resolveAlias: {
      "@openuidev/devtools": DEVTOOLS_STUB_REL,
    },
  },
  webpack(config) {
    config.resolve = config.resolve ?? {};
    config.resolve.alias = {
      ...(config.resolve.alias ?? {}),
      "@openuidev/devtools": DEVTOOLS_STUB_ABS,
    };
    return config;
  },
  async rewrites() {
    return TINA_API_URL
      ? [
          { source: "/b/:path*", destination: `${TINA_API_URL}/b/:path*` },
        ]
      : [];
  },
};

export default nextConfig;
