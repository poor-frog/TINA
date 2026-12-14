import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, devices } from "@playwright/test";

const configDir = dirname(fileURLToPath(import.meta.url));

function resolveLocalPort(raw: string | undefined): number {
  if (!raw || !raw.trim()) return 3100;
  const parsed = Number(raw.trim());
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(
      `Invalid PLAYWRIGHT_PORT=${JSON.stringify(raw)}; expected an integer between 1 and 65535.`,
    );
  }
  return parsed;
}

const externalBaseUrl = process.env.PLAYWRIGHT_BASE_URL?.trim();
const localPort = resolveLocalPort(process.env.PLAYWRIGHT_PORT);
const baseURL = externalBaseUrl || `http://127.0.0.1:${localPort}`;
const hasProdBuild = existsSync(join(configDir, ".next", "BUILD_ID"));
const isLocalDevServer = !externalBaseUrl && !hasProdBuild;

const macChromePath = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const explicitExecPath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH?.trim() || undefined;
const explicitChannel = process.env.PLAYWRIGHT_CHANNEL?.trim() || undefined;
const resolvedChannel =
  explicitExecPath
    ? undefined
    : explicitChannel === "chromium"
      ? undefined
      : explicitChannel
        || (process.platform === "darwin" && existsSync(macChromePath) ? "chrome" : undefined);

const inheritedEnv: Record<string, string> = Object.fromEntries(
  Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
);

export default defineConfig({
  testDir: "./e2e",
  timeout: isLocalDevServer ? 60_000 : 30_000,
  expect: {
    timeout: isLocalDevServer ? 20_000 : 10_000,
  },
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: process.env.CI ? 2 : isLocalDevServer ? 2 : 4,
  reporter: [
    ["list"],
    ["html", { open: "never", outputFolder: "playwright-report" }],
  ],
  use: {
    baseURL,
    viewport: { width: 1440, height: 900 },
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    // Video recording needs Playwright's downloaded ffmpeg binary; enable only in CI where
    // `playwright install` ran, while trace + screenshots work out of the box with system Chrome.
    video: process.env.CI ? "retain-on-failure" : "off",
  },
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        ...(resolvedChannel ? { channel: resolvedChannel } : {}),
        ...(explicitExecPath ? { launchOptions: { executablePath: explicitExecPath } } : {}),
      },
    },
  ],
  ...(externalBaseUrl
    ? {}
    : {
        webServer: {
          command: "node server.mjs",
          cwd: configDir,
          url: baseURL,
          reuseExistingServer: !process.env.CI,
          timeout: hasProdBuild ? 60_000 : 120_000,
          env: {
            ...inheritedEnv,
            HOST: "127.0.0.1",
            PORT: String(localPort),
            NODE_ENV: hasProdBuild ? "production" : "development",
          },
        },
      }),
});
