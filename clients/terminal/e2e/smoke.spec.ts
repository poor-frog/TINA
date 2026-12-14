import { expect, test } from "@playwright/test";
import { installMockApi, type MockApiHandle } from "./fixtures/mockApi";

function expectCleanSession(api: MockApiHandle) {
  expect(api.unhandledRequests, "unhandled /api/** routes").toEqual([]);
  expect(api.pageErrors, "uncaught page errors").toEqual([]);
  expect(api.consoleErrors, "unexpected console.error logs").toEqual([]);
  expect(api.failedRequests, "failed network requests").toEqual([]);
}

test.describe("TINA Web UI E2E Smoke Suite", () => {
  test("1. unauthenticated visitor sees TINA landing with OAuth sign-in and no workspace leak", async ({ page }) => {
    const api = await installMockApi(page, {
      authenticated: false,
      providers: { google: true, microsoft: true },
    });

    await page.goto("/");

    // Landing defaults to Vietnamese and supports live EN toggle without leaking workspace shell.
    await expect(page.getByRole("button", { name: "VI", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByRole("button", { name: /Tiếp tục với Google/i }).first()).toBeVisible();
    await expect(page.getByRole("button", { name: /Tiếp tục với Microsoft/i }).first()).toBeVisible();

    const enToggle = page.getByRole("button", { name: "EN", exact: true });
    await enToggle.click();
    await expect(enToggle).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByRole("button", { name: /Continue with Google/i }).first()).toBeVisible();
    await expect(page.getByRole("button", { name: /Continue with Microsoft/i }).first()).toBeVisible();
    await expect(page.locator("[data-nav-id='home']")).toHaveCount(0);

    expectCleanSession(api);
  });

  test("2. Home renders greeting, assistant cards, Recent/Upcoming tabs, and opens a meeting", async ({ page }) => {
    const api = await installMockApi(page, { authenticated: true });

    await page.goto("/");

    await expect(page.getByRole("heading", { name: /Quang/i })).toBeVisible();
    await expect(page.getByText("Daily Brief", { exact: true })).toBeVisible();
    await expect(page.getByText("Meeting Prep", { exact: true })).toBeVisible();
    await expect(page.getByRole("main").getByText("Tasks", { exact: true }).first()).toBeVisible();

    // Recent tab shows completed meeting; Upcoming tab shows scheduled meeting.
    await expect(page.getByText("Weekly TINA Review")).toBeVisible();
    await page.getByRole("tab", { name: /Upcoming/i }).click();
    await expect(page.getByText("Q4 Launch Sync")).toBeVisible();

    // Switch back to Recent and open the meeting detail page.
    await page.getByRole("tab", { name: /Recent/i }).click();
    await page.getByText("Weekly TINA Review").first().click();

    await expect(page).toHaveURL(/\/meetings\/60/);
    await expect(page.getByRole("heading", { level: 1, name: "Weekly TINA Review" })).toBeVisible();

    expectCleanSession(api);
  });

  test("3. Meeting Detail renders summary, action items, transcript, and Smart Search AI filters", async ({ page }) => {
    const api = await installMockApi(page, { authenticated: true });

    await page.goto("/meetings/60");

    await expect(page.getByRole("heading", { level: 1, name: "Weekly TINA Review" })).toBeVisible();
    await expect(page.getByText(/Playwright bot reliability/i)).toBeVisible();

    // Expand Smart Search rail and verify metrics, sentiment, and interactive AI filters.
    await page.getByRole("button", { name: "Show Smart Search" }).click();
    const smartRail = page.getByRole("complementary", { name: /Smart Search and Talk time & metrics/i });
    await expect(smartRail).toBeVisible();
    await expect(smartRail.getByText("AI Filters")).toBeVisible();
    await expect(smartRail.getByLabel("Meeting sentiment")).toBeVisible();

    // Clicking the Questions AI filter auto-switches the right pane to Transcript and hides non-question segments.
    const questionsFilter = smartRail.getByRole("button", { name: /^Questions,/i });
    await expect(questionsFilter).toBeEnabled();
    await questionsFilter.click();
    await expect(questionsFilter).toHaveAttribute("aria-pressed", "true");

    const transcriptPanel = page.getByRole("complementary", { name: "Ask Tina and Transcript", exact: true });
    await expect(transcriptPanel.getByRole("tab", { name: /Transcript/i })).toHaveAttribute("aria-selected", "true");
    await expect(
      transcriptPanel.getByText(/Can the E2E suite run without hitting live Postgres/i),
    ).toBeVisible();
    await expect(
      transcriptPanel.getByText(/Welcome everyone\. Patchright migration/i),
    ).toHaveCount(0);

    // Clearing the Questions filter restores non-question transcript segments.
    await questionsFilter.click();
    await expect(questionsFilter).toHaveAttribute("aria-pressed", "false");
    await expect(
      transcriptPanel.getByText(/Welcome everyone\. Patchright migration/i),
    ).toBeVisible();

    // Switching to Action Items tab activates the tab and renders the full action-items view.
    const notesWorkspace = page.getByRole("region", { name: "Meeting notes workspace" });
    const docTabs = page.getByRole("tablist", { name: "Meeting document tabs" });
    const actionItemsTab = docTabs.getByRole("tab", { name: /Action Items/i });
    await actionItemsTab.click();
    await expect(actionItemsTab).toHaveAttribute("aria-selected", "true");
    await expect(notesWorkspace.getByRole("heading", { level: 2, name: /All Action Items \(/i })).toBeVisible();
    await expect(notesWorkspace.getByText("Finalize Q4 pricing deck before Friday", { exact: true })).toBeVisible();
    await expect(
      notesWorkspace.getByText("Audit staging alerts and trace retention budget", { exact: true }),
    ).toBeVisible();

    expectCleanSession(api);
  });

  test("4. Tasks aggregates all workspaces by default, creates a new task, and toggles completion", async ({ page }) => {
    const api = await installMockApi(page, { authenticated: true });

    await page.goto("/?nav=tasks");

    const taskList = page.getByRole("region", { name: "Task list" });
    await expect(taskList).toBeVisible();
    // Both personal and shared workspace tasks appear immediately without manually picking a space.
    await expect(taskList.getByText("Finalize Q4 pricing deck")).toBeVisible();
    await expect(taskList.getByText("Audit staging alerts")).toBeVisible();

    // Create a new task inline and verify it writes a brand-new Markdown document (expectedSha256 === null).
    await page.getByRole("button", { name: /New task/i }).click();
    await page.getByLabel("New task title").fill("Verify Playwright CI workflow");
    await page.getByLabel("New task assignee").fill("Quang Thanh");
    await page.getByRole("button", { name: "Save task" }).click();

    await expect(taskList.getByText("Verify Playwright CI workflow")).toBeVisible();
    const createdDoc = api.savedDocuments.find((d) => d.content.includes("Verify Playwright CI workflow"));
    expect(createdDoc).toBeDefined();
    expect(createdDoc?.expectedSha256).toBeNull();

    // Toggle completion on the newly created task and verify optimistic-lock persistence (`state: done`).
    const newTaskCheckbox = taskList.getByRole("checkbox", { name: /Verify Playwright CI workflow/i });
    await expect(newTaskCheckbox).toHaveAttribute("aria-checked", "false");
    await newTaskCheckbox.click();
    await expect(newTaskCheckbox).toHaveAttribute("aria-checked", "true");

    await expect
      .poll(() =>
        api.savedDocuments.some(
          (d) =>
            d.path === createdDoc?.path
            && d.expectedSha256 !== null
            && /\bstate:\s*done\b/.test(d.content),
        ),
      )
      .toBe(true);

    expectCleanSession(api);
  });

  test("5. Knowledge loads spaces, opens a markdown page, and shows Activity & Settings", async ({ page }) => {
    const api = await installMockApi(page, { authenticated: true });

    await page.goto("/?nav=knowledge");

    const rail = page.getByRole("complementary", { name: "Knowledge library" });
    await expect(rail).toBeVisible();

    // Open the seeded Roadmap Q4 page from the library rail.
    await rail.getByText("Roadmap Q4").first().click();
    await expect(
      page.getByText("Ship Playwright E2E smoke suite and Patchright join reliability milestones."),
    ).toBeVisible();

    // Open Activity & Settings and verify git commit history + seeded space description render.
    await rail.getByRole("button", { name: /Activity & Settings/i }).click();
    await expect(page.getByRole("region", { name: "Recent Activity" })).toBeVisible();
    await expect(page.getByText("Add Q4 roadmap milestones and E2E test plan")).toBeVisible();
    await expect(page.getByLabel("Space description")).toHaveValue(
      "Personal knowledge base and meeting action tracker",
    );

    expectCleanSession(api);
  });

  test("6. Global Search jumps to a meeting and Ask Tina streams an SSE reply", async ({ page }) => {
    const api = await installMockApi(page, { authenticated: true });

    await page.goto("/");
    await expect(page.getByRole("heading", { name: /Quang/i })).toBeVisible();

    // Open Global Search via keyboard shortcut, filter for Weekly TINA Review, and open it.
    await page.keyboard.press("ControlOrMeta+k");
    const searchInput = page.getByPlaceholder(/Search|command/i).first();
    await expect(searchInput).toBeVisible();
    await searchInput.fill("Weekly");
    await page.getByRole("option", { name: /Weekly TINA Review/i }).first().click();
    await expect(page).toHaveURL(/\/meetings\/60/);

    // Navigate to Ask Tina via accessible primary navigation and send a prompt backed by SSE /api/chat.
    await page.getByRole("navigation", { name: "Primary navigation" }).getByRole("button", { name: "Ask Tina" }).click();
    const composer = page.getByLabel("Message Ask Tina");
    await expect(composer).toBeVisible();
    await composer.fill("Summarize Weekly TINA Review action items");
    await composer.press("Enter");

    await expect(
      page.getByText(/Weekly TINA Review confirmed Patchright stability and scheduled two action items/i),
    ).toBeVisible();
    expect(api.chatRequests.length).toBe(1);
    expect(String(api.chatRequests[0]?.prompt ?? "")).toContain("Summarize Weekly TINA Review action items");

    expectCleanSession(api);
  });
});
