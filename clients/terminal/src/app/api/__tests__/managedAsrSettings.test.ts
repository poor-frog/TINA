import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
vi.mock("../admin/gate", () => ({ requireAdmin: vi.fn() }));
import { requireAdmin } from "../admin/gate";
import { GET, PUT } from "../admin/settings/[key]/route";
beforeEach(() => {
  vi.mocked(requireAdmin).mockResolvedValue({ email: "admin@example.test", userId: 1 });
  vi.stubEnv("TINA_ADMIN_API_URL", "http://identity.test");vi.stubEnv("TINA_INTERNAL_API_SECRET", "internal-private");
});
afterEach(() => { vi.unstubAllGlobals();vi.unstubAllEnvs();vi.clearAllMocks(); });
it("keeps transcription worker tokens write-only for the browser on read and save", async () => {
  const fetch = vi.fn().mockImplementation(async () => Response.json({
    key: "transcription",
    value: {
      default_backend: "viegem",
      viegem_url: "http://host.docker.internal:18005",
      viegem_token: "managed-worker-private",
      gipformer_token: "managed-gipformer-private",
      nvidia_url: "http://host.docker.internal:8083",
      nvidia_token: "managed-nvidia-private",
      apple_url: "http://host.docker.internal:8084",
      apple_token: "managed-apple-private",
      token: "managed-generic-private",
    },
  }));
  vi.stubGlobal("fetch", fetch);
  const ctx = { params: Promise.resolve({ key: "transcription" }) };

  const read = await GET(new NextRequest("http://terminal.test/api/admin/settings/transcription"), ctx);
  expect((await read.json()).value).toEqual({
    default_backend: "viegem",
    viegem_url: "http://host.docker.internal:18005",
    nvidia_url: "http://host.docker.internal:8083",
    apple_url: "http://host.docker.internal:8084",
  });

  const write = await PUT(
    new NextRequest("http://terminal.test/api/admin/settings/transcription", {
      method: "PUT",
      body: JSON.stringify({
        viegem_token: "managed-worker-private",
        nvidia_token: "managed-nvidia-private",
        apple_token: "managed-apple-private",
        token: "managed-generic-private",
      }),
    }),
    ctx,
  );
  const body = await write.text();
  for (const secret of [
    "managed-worker-private",
    "managed-gipformer-private",
    "managed-nvidia-private",
    "managed-apple-private",
    "managed-generic-private",
  ]) {
    expect(body).not.toContain(secret);
  }
  expect(fetch.mock.calls[1][1].body).toContain("managed-worker-private");
  expect(fetch.mock.calls[1][1].body).toContain("managed-nvidia-private");
  expect(fetch.mock.calls[1][1].body).toContain("managed-apple-private");
  expect(fetch.mock.calls[1][1].body).toContain("managed-generic-private");
});
it("rejects non-admins before querying stored worker credentials",async()=>{
  vi.mocked(requireAdmin).mockResolvedValue(null);const fetch=vi.fn();vi.stubGlobal("fetch",fetch);
  const r=await GET(new NextRequest("http://terminal.test/api/admin/settings/transcription"),{params:Promise.resolve({key:"transcription"})});
  expect(r.status).toBe(404);expect(fetch).not.toHaveBeenCalled();
});
