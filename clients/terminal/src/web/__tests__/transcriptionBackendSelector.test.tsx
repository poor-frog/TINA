import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { WebModelsPanel } from "../WebModelsPanel";
import * as settingsApi from "../../surfaces/settingsApi";

vi.mock("../../surfaces/settingsApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../surfaces/settingsApi")>()),
  getModelPrefs: vi.fn(),
  setModelPrefs: vi.fn(),
  getGlobalSetting: vi.fn(),
  setGlobalSetting: vi.fn(),
  getTranscriptionPrefs: vi.fn(),
  setTranscriptionPrefs: vi.fn(),
  getAsrRuntime: vi.fn(),
  setAsrRuntime: vi.fn(),
  testTranscription: vi.fn(),
}));

const runtimeFixture = (
  backend: settingsApi.ManagedAsrBackend = "viegem",
  enabled = true,
  includeCuda = false,
): settingsApi.AsrRuntime => ({
  instance: "test-instance",
  account: { backend, enabled, revision: 2 },
  counts: includeCuda
    ? { viegem: backend === "viegem" && enabled ? 1 : 0, nvidia: backend === "nvidia" && enabled ? 1 : 0 }
    : { viegem: backend === "viegem" && enabled ? 1 : 0 },
  workers: includeCuda
    ? {
        viegem: { running: backend === "viegem", ready: backend === "viegem", device: "cpu", draining: false },
        nvidia: { running: backend === "nvidia", ready: backend === "nvidia", device: "cuda", draining: false },
      }
    : {
        viegem: { running: true, ready: true, device: "cpu", draining: false },
      },
  operation: null,
  last_error: null,
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(new Response(JSON.stringify({ connected: false }), { status: 200 })),
  );
  vi.mocked(settingsApi.getModelPrefs).mockResolvedValue({});
  vi.mocked(settingsApi.getGlobalSetting).mockResolvedValue({
    default_backend: "viegem",
    viegem_url: "http://host.docker.internal:18005",
  });
  vi.mocked(settingsApi.getAsrRuntime).mockResolvedValue(runtimeFixture("viegem", true, false));
  vi.mocked(settingsApi.getTranscriptionPrefs).mockResolvedValue({
    backend: "viegem",
    default_backend: "viegem",
    available_backends: ["default", "custom", "viegem"],
    effective: { backend: "viegem", label: "VieGem + LM", model: "5CD-AI/VieGem-ASR", source: "user" },
  });
  vi.mocked(settingsApi.setTranscriptionPrefs).mockImplementation(async (update) => ({
    backend: (update.backend as settingsApi.TranscriptionPrefs["backend"]) ?? "viegem",
    default_backend: "viegem",
    available_backends: ["default", "custom", "viegem", "nvidia", "apple"],
    effective: {
      backend: update.backend ?? "viegem",
      label:
        update.backend === "nvidia"
          ? "NVIDIA GPU (CUDA)"
          : update.backend === "apple"
            ? "Apple GPU (VieGem MPS)"
            : "VieGem + LM",
      model: null,
      source: "user",
    },
  }));
  vi.mocked(settingsApi.setAsrRuntime).mockImplementation(async (backend, enabled) =>
    runtimeFixture(backend, enabled, true),
  );
  vi.mocked(settingsApi.testTranscription).mockResolvedValue({
    ok: true,
    summary: "GPU worker responded in 120 ms.",
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("WebModelsPanel 1-click Speech-to-Text compute selector", () => {
  it("shows only CPU (Default), GPU (CUDA), and GPU (MacBook) with zero URL/token inputs", async () => {
    render(<WebModelsPanel scopeMode="personal" />);
    fireEvent.click(screen.getByRole("tab", { name: /Speech to text/i }));

    const group = await screen.findByRole("radiogroup", { name: "Transcription compute backend" });
    const radios = within(group).getAllByRole("radio") as HTMLInputElement[];
    expect(radios).toHaveLength(3);
    expect(radios.map((r) => r.value)).toEqual(["viegem", "nvidia", "apple"]);

    const cpu = within(group).getByRole("radio", { name: "CPU (Default)" }) as HTMLInputElement;
    const cuda = within(group).getByRole("radio", { name: "GPU (CUDA)" }) as HTMLInputElement;
    const mac = within(group).getByRole("radio", { name: "GPU (MacBook)" }) as HTMLInputElement;

    await waitFor(() => expect(cpu.checked).toBe(true));
    expect(cpu.disabled).toBe(false);
    expect(cuda.disabled).toBe(true);
    expect(mac.disabled).toBe(true);

    expect(screen.queryByText(/Default · Ready/i)).toBeNull();
    expect(screen.queryByText(/Other transcription providers/i)).toBeNull();
    expect(screen.queryByText(/FunASR/i)).toBeNull();
    expect(screen.queryByText(/Sherpa/i)).toBeNull();
    expect(screen.queryByLabelText(/endpoint URL/i)).toBeNull();
    expect(screen.queryByLabelText(/token/i)).toBeNull();
  });

  it("switches directly to GPU (CUDA) and back to CPU (Default) in one click via ASR controller", async () => {
    vi.mocked(settingsApi.getAsrRuntime).mockResolvedValue(runtimeFixture("viegem", true, true));
    vi.mocked(settingsApi.getTranscriptionPrefs).mockResolvedValue({
      backend: "viegem",
      default_backend: "viegem",
      available_backends: ["default", "custom", "viegem", "nvidia"],
      effective: { backend: "viegem", label: "VieGem + LM", model: "5CD-AI/VieGem-ASR", source: "user" },
    });

    render(<WebModelsPanel scopeMode="personal" />);
    fireEvent.click(screen.getByRole("tab", { name: /Speech to text/i }));

    const group = await screen.findByRole("radiogroup", { name: "Transcription compute backend" });
    const cpu = within(group).getByRole("radio", { name: "CPU (Default)" }) as HTMLInputElement;
    const cuda = within(group).getByRole("radio", { name: "GPU (CUDA)" }) as HTMLInputElement;
    const mac = within(group).getByRole("radio", { name: "GPU (MacBook)" }) as HTMLInputElement;

    await waitFor(() => expect(cuda.disabled).toBe(false));
    expect(mac.disabled).toBe(true);

    vi.mocked(settingsApi.getTranscriptionPrefs).mockResolvedValue({
      backend: "nvidia",
      default_backend: "viegem",
      available_backends: ["default", "custom", "viegem", "nvidia"],
      effective: { backend: "nvidia", label: "NVIDIA GPU (CUDA)", model: null, source: "user" },
    });
    fireEvent.click(cuda);
    await waitFor(() => expect(settingsApi.setAsrRuntime).toHaveBeenCalledWith("nvidia", true, 2));
    await waitFor(() => expect(cuda.checked).toBe(true));

    fireEvent.click(screen.getByRole("button", { name: /Test connection/i }));
    await waitFor(() => expect(settingsApi.testTranscription).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("GPU worker responded in 120 ms.")).toBeTruthy();

    vi.mocked(settingsApi.getAsrRuntime).mockResolvedValue(runtimeFixture("nvidia", true, true));
    vi.mocked(settingsApi.getTranscriptionPrefs).mockResolvedValue({
      backend: "viegem",
      default_backend: "viegem",
      available_backends: ["default", "custom", "viegem", "nvidia"],
      effective: { backend: "viegem", label: "VieGem + LM", model: "5CD-AI/VieGem-ASR", source: "user" },
    });
    fireEvent.click(cpu);
    await waitFor(() => expect(settingsApi.setAsrRuntime).toHaveBeenCalledWith("viegem", true, 2));
    await waitFor(() => expect(cpu.checked).toBe(true));
  });

  it("exposes only CPU, GPU (CUDA), and GPU (MacBook) endpoints in Global Transcription Backend", async () => {
    vi.mocked(settingsApi.setGlobalSetting).mockResolvedValue({
      default_backend: "viegem",
      viegem_url: "http://host.docker.internal:18005",
      nvidia_url: "http://host.docker.internal:18006",
    });

    render(<WebModelsPanel scopeMode="global" />);
    const select = (await screen.findByLabelText("Default backend")) as HTMLSelectElement;
    expect(Array.from(select.options).map((o) => o.value)).toEqual(["viegem", "nvidia", "apple"]);

    expect(screen.queryByLabelText(/FunASR/i)).toBeNull();
    expect(screen.queryByLabelText(/Sherpa/i)).toBeNull();
    expect(screen.queryByLabelText(/Deployment URL/i)).toBeNull();

    const nvidiaUrl = screen.getByLabelText("GPU (CUDA) · NVIDIA endpoint");
    fireEvent.change(nvidiaUrl, { target: { value: "http://host.docker.internal:18006" } });
    fireEvent.click(screen.getByRole("button", { name: "Save global transcription" }));

    await waitFor(() =>
      expect(settingsApi.setGlobalSetting).toHaveBeenCalledWith("transcription", {
        nvidia_url: "http://host.docker.internal:18006",
      }),
    );
  });

  it("shows unavailable state (never fake Ready) when runtime fails and reuses displayed revision on update", async () => {
    vi.mocked(settingsApi.getAsrRuntime).mockRejectedValue(new Error("control plane down"));
    render(<WebModelsPanel scopeMode="personal" />);
    fireEvent.click(screen.getByRole("tab", { name: /Speech to text/i }));

    await screen.findByText("ASR control is unavailable. Retry shortly.");
    expect(screen.queryByText(/^Ready$/i)).toBeNull();
    expect(screen.queryByText(/^Running$/i)).toBeNull();
    const powerSwitch = screen.getByRole("switch", { name: "Transcription for my account" }) as HTMLButtonElement;
    expect(powerSwitch.disabled).toBe(true);
    const failedGroup = screen.getByRole("radiogroup", { name: "Transcription compute backend" });
    for (const radio of within(failedGroup).getAllByRole("radio") as HTMLInputElement[]) {
      expect(radio.disabled).toBe(true);
    }
    const testBtn = screen.getByRole("button", { name: /Test connection/i }) as HTMLButtonElement;
    expect(testBtn.disabled).toBe(true);
    cleanup();

    vi.clearAllMocks();
    vi.mocked(settingsApi.getModelPrefs).mockResolvedValue({});
    vi.mocked(settingsApi.getAsrRuntime).mockResolvedValue(runtimeFixture("viegem", true, true));
    vi.mocked(settingsApi.getTranscriptionPrefs).mockResolvedValue({
      backend: "viegem",
      default_backend: "viegem",
      available_backends: ["default", "custom", "viegem", "nvidia"],
      effective: { backend: "viegem", label: "VieGem + LM", model: "5CD-AI/VieGem-ASR", source: "user" },
    });
    vi.mocked(settingsApi.setAsrRuntime).mockResolvedValue(runtimeFixture("nvidia", true, true));

    render(<WebModelsPanel scopeMode="personal" />);
    fireEvent.click(screen.getByRole("tab", { name: /Speech to text/i }));
    const group = await screen.findByRole("radiogroup", { name: "Transcription compute backend" });
    const cuda = within(group).getByRole("radio", { name: "GPU (CUDA)" }) as HTMLInputElement;
    await waitFor(() => expect(cuda.disabled).toBe(false));
    const callsBeforeClick = vi.mocked(settingsApi.getAsrRuntime).mock.calls.length;
    fireEvent.click(cuda);
    await waitFor(() => expect(settingsApi.setAsrRuntime).toHaveBeenCalledWith("nvidia", true, 2));
    expect(vi.mocked(settingsApi.getAsrRuntime).mock.calls.length).toBe(callsBeforeClick);
  });

  it("maps GPU (MacBook) to VieGem MPS separately from CPU (Default)", async () => {
    const macOnlyRuntime: settingsApi.AsrRuntime = {
      instance: "test-instance",
      account: { backend: "apple", enabled: true, revision: 2 },
      counts: { apple: 1 },
      workers: {
        apple: { running: true, ready: true, device: "mps", draining: false },
      },
      operation: null,
      last_error: null,
    };
    vi.mocked(settingsApi.getAsrRuntime).mockResolvedValue(macOnlyRuntime);
    vi.mocked(settingsApi.getTranscriptionPrefs).mockResolvedValue({
      backend: "apple",
      default_backend: "apple",
      available_backends: ["default", "custom", "apple"],
      effective: { backend: "apple", label: "Apple GPU (VieGem MPS)", model: "5CD-AI/VieGem-ASR", source: "platform" },
    });

    render(<WebModelsPanel scopeMode="personal" />);
    fireEvent.click(screen.getByRole("tab", { name: /Speech to text/i }));

    const group = await screen.findByRole("radiogroup", { name: "Transcription compute backend" });
    const cpu = within(group).getByRole("radio", { name: "CPU (Default)" }) as HTMLInputElement;
    const mac = within(group).getByRole("radio", { name: "GPU (MacBook)" }) as HTMLInputElement;

    await waitFor(() => expect(mac.checked).toBe(true));
    expect(mac.disabled).toBe(false);
    expect(cpu.disabled).toBe(true);
    expect(within(group).getByText("VieGem + LM · KenLM · FSMN-VAD · CPU")).toBeTruthy();
    expect(within(group).getByText("VieGem + LM · KenLM · FSMN-VAD · MPS")).toBeTruthy();
    expect(within(group).queryByText(/MLX/i)).toBeNull();
  });

  it("flips worker badge from Running to Unavailable when subsequent polls fail", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(settingsApi.getAsrRuntime).mockResolvedValue(runtimeFixture("viegem", true, false));

      render(<WebModelsPanel scopeMode="personal" />);
      fireEvent.click(screen.getByRole("tab", { name: /Speech to text/i }));

      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
      });
      expect(screen.getByText("Running")).toBeTruthy();

      // Subsequent polls fail -> two consecutive failures flip runtimeFetchError -> badge must show Unavailable, never stale Running.
      vi.mocked(settingsApi.getAsrRuntime).mockRejectedValue(new Error("controller lost"));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3100);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3100);
      });
      expect(screen.queryByText("Running")).toBeNull();
      expect(screen.getByText("Unavailable")).toBeTruthy();
      expect(screen.getAllByText("ASR control is unavailable. Retry shortly.")).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
