"use client";
/** WebModelsPanel — Production UI for Agent Model Provider, Auth/OAuth Connections,
 *  Model Selection, Credential Verification, Speech-to-Text, and Admin Global Defaults.
 *  100% wired to TINA's real settingsApi, OpenAI/ChatGPT OAuth endpoints, ModelPicker,
 *  ChatGPTModelInput, and TranscriptionPicker. */
import { useCallback, useEffect, useId, useMemo, useRef, useState, type CSSProperties } from "react";
import { WebIcon } from "./Icons";
import { LucianRadioCards } from "./lucian/LucianRadioCards";
import { LucianUnsavedBar } from "./lucian/LucianUnsavedBar";
import { presentError } from "../surfaces/apiClient";
import { ChatGPTModelInput } from "../surfaces/chatGPTModelInput";
import { ModelPicker } from "../surfaces/modelPicker";
import { BEDROCK_REGIONS, fallbackChoicesForMode } from "../surfaces/modelCatalog";
import { workspacePilotMode } from "../app/mode";
import { WorkspaceChatGPTConnection } from "../surfaces/WorkspaceChatGPTConnection";
import {
  apiModelProvider,
  canSaveModelPrefs,
  getAsrRuntime,
  getGlobalSetting,
  getModelPrefs,
  getTranscriptionPrefs,
  normalizeLegacyModelPrefs,
  setAsrRuntime,
  setGlobalSetting,
  setModelPrefs,
  setTranscriptionPrefs,
  testModels,
  testTranscription,
  type AsrRuntime,
  type ConfigTestResult,
  type ManagedAsrBackend,
  type TranscriptionPrefs,
} from "../surfaces/settingsApi";
import styles from "./webModelsPanel.module.css";

type ProviderGroup = "managed" | "api";

interface ProviderMeta {
  id: string;
  name: string;
  logo: string;
  logoStyle?: "invertLight" | "awsLight" | "rounded" | "color";
  group: ProviderGroup;
  summary: string;
  badge?: string;
  keyUrl?: string;
  defaultModelHint?: string;
}

const PROVIDERS: readonly ProviderMeta[] = [
  {
    id: "",
    name: "Amazon Bedrock",
    logo: "aws.svg",
    logoStyle: "awsLight",
    group: "managed",
    badge: "Default",
    summary: "Built-in Amazon Bedrock — ready to use with no API key",
    defaultModelHint: "Amazon Nova / Claude",
  },
  {
    id: "openai-api",
    name: "OpenAI API",
    logo: "openai.svg",
    logoStyle: "invertLight",
    group: "api",
    summary: "GPT-5, GPT-4.1, and o3 reasoning models",
    keyUrl: "https://platform.openai.com/api-keys",
    defaultModelHint: "gpt-5",
  },
  {
    id: "gemini",
    name: "Google Gemini",
    logo: "gemini.svg",
    logoStyle: "color",
    group: "api",
    summary: "Fast Gemini Flash & Pro models",
    keyUrl: "https://aistudio.google.com/apikey",
    defaultModelHint: "gemini-3.8-flash",
  },
  {
    id: "groq",
    name: "Groq",
    logo: "groq.svg",
    logoStyle: "rounded",
    group: "api",
    summary: "Ultra-fast GPT-OSS, Llama, and Qwen",
    keyUrl: "https://console.groq.com/keys",
    defaultModelHint: "openai/gpt-oss-20b",
  },
];

const LEGACY_PROVIDERS: readonly ProviderMeta[] = [
  {
    id: "openai-subscription",
    name: "ChatGPT Plan",
    logo: "openai.svg",
    logoStyle: "invertLight",
    group: "managed",
    summary: "Sign in with your ChatGPT account (no API key)",
  },
  {
    id: "subscription",
    name: "Claude Subscription",
    logo: "claude.svg",
    logoStyle: "color",
    group: "managed",
    summary: "Use workspace Claude subscription",
  },
  {
    id: "deepseek",
    name: "DeepSeek",
    logo: "deepseek.svg",
    logoStyle: "color",
    group: "api",
    summary: "DeepSeek Chat & Reasoner models",
    keyUrl: "https://platform.deepseek.com/api_keys",
    defaultModelHint: "deepseek-flash",
  },
  {
    id: "bedrock",
    name: "AWS Bedrock (Custom)",
    logo: "aws.svg",
    logoStyle: "awsLight",
    group: "api",
    badge: "Cloud",
    summary: "Custom AWS Bedrock region & bearer token",
  },
  {
    id: "custom",
    name: "Custom Endpoint",
    logo: "openrouter.svg",
    logoStyle: "invertLight",
    group: "api",
    summary: "OpenAI-compatible gateway URL",
  },
];

const PROVIDER_GROUPS: Array<{ id: ProviderGroup; label: string; hint: string }> = [
  { id: "managed", label: "Built-in default", hint: "Amazon Bedrock managed by TINA — works out of the box" },
  { id: "api", label: "Bring your own API key", hint: "Connect OpenAI, Google Gemini, or Groq for Chat & Voice Agent" },
];

const BUILTIN_BEDROCK_MODELS = [
  {
    id: "amazon.nova-lite-v1:0",
    label: "Amazon Nova Lite (Default · Fast & Cost-Effective)",
    shortLabel: "Amazon Nova Lite",
  },
  {
    id: "us.anthropic.claude-sonnet-4-6",
    label: "Claude Sonnet 4.6 (Bedrock · Higher Reasoning Quality)",
    shortLabel: "Claude Sonnet 4.6",
  },
] as const;

const API_KEY_MODES = new Set([
  "openai-api",
  "groq",
  "deepseek",
  "gemini",
  "bedrock",
  "custom",
]);

const TRANSCRIPTION_PRESETS: Record<string, { url: string; label: string }> = {
  viegem: { url: "http://host.docker.internal:18005", label: "VieGem + LM" },
};

function ProviderLogo({
  provider,
  large = false,
}: {
  provider: ProviderMeta;
  large?: boolean;
}) {
  const variantClass =
    provider.logoStyle === "invertLight"
      ? styles.logoInvertLight
      : provider.logoStyle === "awsLight"
        ? styles.logoAwsLight
        : provider.logoStyle === "rounded"
          ? styles.logoRounded
          : "";
  return (
    <img
      src={`/provider-logos/${provider.logo}`}
      alt=""
      aria-hidden="true"
      className={`${styles.logo} ${large ? styles.logoLarge : ""} ${variantClass} tina-web-provider-logo`}
    />
  );
}

function asStrings(v: Record<string, unknown> | null | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!v) return out;
  for (const [k, val] of Object.entries(v)) {
    if (typeof val === "string" && val) out[k] = val;
  }
  return out;
}

function providerById(id: string | undefined): ProviderMeta {
  const key = id === "antigravity" ? "gemini" : (id ?? "");
  return (
    PROVIDERS.find((p) => p.id === key) ??
    LEGACY_PROVIDERS.find((p) => p.id === key) ??
    PROVIDERS[0]
  );
}

function isMaskedSecret(val: string | undefined): boolean {
  return !!val && val.startsWith("********");
}

function transcriptionDisplay(value: {
  backend?: string | null;
  url?: string | null;
  effective?: { label: string; source: string } | null;
}) {
  return value.effective
    ? {
        ...value.effective,
        label:
          value.backend === "custom"
            ? Object.values(TRANSCRIPTION_PRESETS).find((item) => item.url === value.url)?.label ??
              value.effective.label
            : value.effective.label,
      }
    : null;
}

export function WebModelsPanel({
  scopeMode = "personal",
}: {
  scopeMode?: "personal" | "global";
}) {
  const [subTab, setSubTab] = useState<"agent" | "transcription">("agent");
  const [chatGptStatus, setChatGptStatus] = useState<{ connected: boolean; email: string }>({
    connected: false,
    email: "",
  });
  const [agentSummary, setAgentSummary] = useState<Record<string, string>>({});
  const [effectiveTranscription, setEffectiveTranscription] = useState<{ label: string; source: string; paused?: boolean } | null>(null);
  const [availableBackends, setAvailableBackends] = useState<string[]>(["default", "custom"]);

  const refreshTranscriptionMeta = useCallback(() => {
    void getTranscriptionPrefs()
      .then((prefs) => {
        setAvailableBackends(prefs.available_backends ?? ["default", "custom"]);
        const display = transcriptionDisplay(prefs);
        setEffectiveTranscription(display ? { ...display, paused: prefs.runtime_enabled === false } : null);
      })
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    refreshTranscriptionMeta();
  }, [refreshTranscriptionMeta]);

  const activeProvider = providerById(agentSummary.mode);
  const activeMode = agentSummary.mode ?? "";
  const meetingUsesBedrockDefault =
    activeMode === "" || agentSummary.meeting_use_default === "true";
  const selectedBuiltinBedrock =
    BUILTIN_BEDROCK_MODELS.find((m) => m.id === agentSummary.model) ?? BUILTIN_BEDROCK_MODELS[0];
  const activeChatSummary =
    activeMode === ""
      ? !agentSummary.model && chatGptStatus.connected
        ? "ChatGPT Plan (OAuth)"
        : selectedBuiltinBedrock.shortLabel
      : agentSummary.model || activeProvider.defaultModelHint || activeProvider.name;
  const activeMeetingSummary =
    activeMode === ""
      ? selectedBuiltinBedrock.shortLabel
      : meetingUsesBedrockDefault
        ? "Amazon Nova Lite (Default)"
        : agentSummary.meeting_model ||
          (activeMode === "openai-api" && (!agentSummary.model || agentSummary.model === "gpt-5")
            ? "gpt-5-mini"
            : agentSummary.model || activeProvider.defaultModelHint || "Same as Chat Agent");

  return (
    <div className={styles.root}>
      {scopeMode === "personal" && (
        <>
          {/* Live Active AI Overview Strip */}
          <div className={styles.overviewGrid} aria-label="Active configuration summary">
            <button
              type="button"
              className={`${styles.overviewCard} ${subTab === "agent" ? styles.overviewCardActive : ""}`}
              onClick={() => setSubTab("agent")}
            >
              <span className={styles.overviewIcon}>
                <ProviderLogo provider={activeProvider} />
              </span>
              <span className={styles.overviewBody}>
                <span className={styles.overviewLabel}>Chat &amp; Knowledge AI</span>
                <span className={styles.overviewValue} title={activeChatSummary}>
                  {activeChatSummary}
                </span>
                <span className={styles.overviewMeta}>
                  <span className={styles.statusDot} />
                  <span>{activeProvider.name}</span>
                </span>
              </span>
            </button>

            <button
              type="button"
              className={styles.overviewCard}
              onClick={() => setSubTab("agent")}
            >
              <span className={styles.overviewIcon}>
                <WebIcon name="sparkleSmall" size={16} />
              </span>
              <span className={styles.overviewBody}>
                <span className={styles.overviewLabel}>Meeting &amp; Voice AI</span>
                <span className={styles.overviewValue} title={activeMeetingSummary}>
                  {activeMeetingSummary}
                </span>
                <span className={styles.overviewMeta}>Voice · Translation · Notes</span>
              </span>
            </button>

            <button
              type="button"
              className={`${styles.overviewCard} ${subTab === "transcription" ? styles.overviewCardActive : ""}`}
              onClick={() => setSubTab("transcription")}
            >
              <span className={styles.overviewIcon}>
                <WebIcon name="mic" size={16} />
              </span>
              <span className={styles.overviewBody}>
                <span className={styles.overviewLabel}>Speech to Text</span>
                <span className={styles.overviewValue}>
                  {effectiveTranscription?.label || "VieGem ASR"}
                </span>
                <span className={styles.overviewMeta}>
                  <span className={styles.statusDot} style={effectiveTranscription?.paused ? { opacity: 0.4 } : undefined} />
                  <span>{effectiveTranscription?.paused ? "Paused for your account" : "Active for meetings"}</span>
                </span>
              </span>
            </button>
          </div>

          <div className={styles.topBar}>
            <div className={styles.tabs} role="tablist" aria-label="Model configuration tab">
              <button
                type="button"
                role="tab"
                aria-selected={subTab === "agent"}
                className={styles.tabBtn}
                onClick={() => setSubTab("agent")}
              >
                <WebIcon name="cpu" size={14} />
                <span>Agent model</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={subTab === "transcription"}
                className={styles.tabBtn}
                onClick={() => setSubTab("transcription")}
              >
                <WebIcon name="mic" size={14} />
                <span>Speech to text</span>
              </button>
            </div>
          </div>
        </>
      )}

      {scopeMode === "personal" && subTab === "agent" && (
        <AgentProviderForm
          scope="personal"
          load={async () => asStrings(await getModelPrefs())}
          save={async (update) => {
            const saved = await setModelPrefs(update);
            window.dispatchEvent(new Event("tina-models-changed"));
            return asStrings(saved);
          }}
          chatGptStatus={chatGptStatus}
          onChatGptStatus={setChatGptStatus}
          onValues={setAgentSummary}
        />
      )}

      {scopeMode === "personal" && subTab === "transcription" && (
        <PersonalTranscriptionSection
          availableBackends={availableBackends}
          onUpdated={refreshTranscriptionMeta}
        />
      )}

      {scopeMode === "global" && (
        <div className={styles.flow}>
          <div className={styles.globalNotice}>
            <WebIcon name="globe" size={15} />
            <span>
              <strong>Deployment-wide defaults:</strong> Applies to every user who has not set personal model overrides.
            </span>
          </div>

          <div className={styles.section}>
            <AgentProviderForm
              scope="global"
              load={async () => asStrings(await getGlobalSetting("models"))}
              save={async (update) => asStrings(await setGlobalSetting("models", update))}
              chatGptStatus={chatGptStatus}
              onChatGptStatus={setChatGptStatus}
            />
          </div>

          <GlobalTranscriptionForm onSaved={refreshTranscriptionMeta} />
        </div>
      )}
    </div>
  );
}

/* --------------------------------------------------------------------------
   Agent Provider Matrix + Flat Auth Band + Model Pickers + Action Footer
   -------------------------------------------------------------------------- */

function AgentProviderForm({
  scope,
  load,
  save,
  chatGptStatus,
  onChatGptStatus,
  onValues,
}: {
  scope: "personal" | "global";
  load: () => Promise<Record<string, string>>;
  save: (update: Record<string, string>) => Promise<Record<string, string>>;
  chatGptStatus: { connected: boolean; email: string };
  onChatGptStatus: (status: { connected: boolean; email: string }) => void;
  onValues?: (values: Record<string, string>) => void;
}) {
  const regionListId = useId();
  const [values, setValues] = useState<Record<string, string>>({});
  const [initial, setInitial] = useState<Record<string, string>>({});
  const [migratedAntigravity, setMigratedAntigravity] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showKey, setShowKey] = useState(false);

  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<ConfigTestResult | null>(null);
  const [testError, setTestError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setLoading(true);
    load()
      .then((raw) => {
        if (!active) return;
        const { values: loaded, migratedFromAntigravity } = normalizeLegacyModelPrefs(raw);
        setMigratedAntigravity(migratedFromAntigravity);
        setValues(loaded);
        setInitial(loaded);
        onValues?.(loaded);
        setError(null);
      })
      .catch((err) => {
        if (active) setError(presentError(err).headline);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope]);

  const mode = values.mode ?? "";

  useEffect(() => {
    // The mounted connection band handles this provider's status and refreshes.
    if (scope !== "personal" || loading || mode === "openai-subscription") return;
    let active = true;
    fetch("/api/models/openai/status", { cache: "no-store" })
      .then((r) => {
        if (!r.ok) throw new Error("Could not check ChatGPT status.");
        return r.json();
      })
      .then((data: { available?: boolean; connected?: boolean; email?: string }) => {
        const connected = data.connected === true && (!workspacePilotMode() || data.available === true);
        if (active) onChatGptStatus({ connected, email: connected ? data.email || "" : "" });
      })
      .catch(() => {
        if (active) onChatGptStatus({ connected: false, email: "" });
      });
    return () => {
      active = false;
    };
  }, [scope, loading, mode, onChatGptStatus]);

  const TRACKED_KEYS = useMemo(
    () => [
      "mode",
      "base_url",
      "region",
      "api_key",
      "model",
      "meeting_model",
      "meeting_use_default",
    ],
    [],
  );

  const dirtyCount = TRACKED_KEYS.filter((k) => (values[k] ?? "") !== (initial[k] ?? "")).length;
  const dirty = dirtyCount > 0;
  const activeMeta = providerById(mode);
  const apiProviderInfo = apiModelProvider(mode);
  const canSave = !saving && dirty && canSaveModelPrefs(values);

  const updateField = (key: string, value: string) => {
    const next = { ...values, [key]: value };
    if (key === "mode" && value !== values.mode) {
      // Clear stale model/meeting_model when switching providers so an old model ID never leaks across modes
      next.model = "";
      next.meeting_model = "";
      next.meeting_use_default = "";
      if (apiModelProvider(value) || apiModelProvider(values.mode)) {
        next.api_key = "";
        next.base_url = "";
      }
      setShowKey(false);
    }
    setSaved(false);
    setTestResult(null);
    setTestError(null);
    setValues(next);
    onValues?.(next);
  };

  const handleDiscard = () => {
    setValues(initial);
    onValues?.(initial);
    setSaved(false);
    setError(null);
    setShowKey(false);
  };

  const handleSave = async () => {
    if (!canSave) return;
    setSaving(true);
    setError(null);
    setSaved(false);
    const update: Record<string, string> = {};
    for (const key of TRACKED_KEYS) {
      if ((values[key] ?? "") !== (initial[key] ?? "")) {
        update[key] = values[key] ?? "";
      }
    }
    if (migratedAntigravity) {
      // Upgrade persisted legacy `antigravity` row cleanly onto the currently selected provider mode.
      update.mode = values.mode ?? "gemini";
      if (values.meeting_use_default) update.meeting_use_default = values.meeting_use_default;
    }
    try {
      const next = normalizeLegacyModelPrefs(await save(update)).values;
      setMigratedAntigravity(false);
      setValues(next);
      setInitial(next);
      onValues?.(next);
      setSaved(true);
      setShowKey(false);
    } catch (err) {
      setError(presentError(err).headline);
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async () => {
    setTesting(true);
    setTestResult(null);
    setTestError(null);
    try {
      setTestResult(await testModels());
    } catch (err) {
      setTestError(presentError(err).headline);
    } finally {
      setTesting(false);
    }
  };

  const useModelPicker = fallbackChoicesForMode(mode) !== null;
  const chatModelEmptyLabel = apiProviderInfo
    ? `Provider default (${apiProviderInfo.model})`
    : mode === "subscription"
      ? "Deployment default (e.g. sonnet)"
      : mode === "bedrock"
        ? "Choose a regional model (required)"
        : "Provider default";

  const pickerFieldStyle: CSSProperties = {
    width: "100%",
    minHeight: 40,
    boxSizing: "border-box",
    fontSize: 13.5,
    padding: "0 12px",
    borderRadius: "var(--radius-control)",
    border: "1px solid var(--tw-line-strong)",
    background: "var(--tw-card)",
    color: "var(--tw-text)",
  };

  const authSubtitle =
    mode === "openai-subscription"
      ? "Authorize TINA with your ChatGPT subscription via OAuth. No API key required."
      : mode === "" || mode === "subscription"
        ? "Uses credentials managed by this TINA deployment."
        : mode === "bedrock"
          ? "Enter the AWS region and Bedrock API credential issued for that region."
          : mode === "custom"
            ? "Connect an OpenAI-compatible gateway endpoint."
            : `Enter your ${activeMeta.name} key. Stored encrypted and masked on read-back.`;

  return (
    <div className={styles.flow}>
      <LucianUnsavedBar
        dirty={dirty}
        changeCount={dirtyCount}
        saving={saving}
        saveDisabled={!canSave}
        onSave={() => void handleSave()}
        onDiscard={handleDiscard}
      />

      {error && (
        <div role="alert" className={styles.alertDanger}>
          {error}
        </div>
      )}

      {/* Step 1: Provider Selection */}
      <section className={`${styles.sectionCard} ${styles.sectionFirst}`} aria-label="Choose AI model provider">
        <div className={styles.sectionHead}>
          <div className={styles.sectionTitleGroup}>
            <div className={styles.stepTitleRow}>
              <span className={styles.stepBadge}>1</span>
              <h2 className={styles.sectionTitle}>Choose AI Provider</h2>
            </div>
            <p className={styles.sectionLead}>
              Pick where TINA gets its intelligence for chat replies, knowledge editing, and meeting summaries.
            </p>
          </div>
          {loading && <span className={styles.loadingNote}>Loading…</span>}
        </div>

        <LucianRadioCards ariaLabel="AI provider" value={mode} onChange={(next) => updateField("mode", next)}
          options={PROVIDER_GROUPS.flatMap((group) => PROVIDERS.filter((provider) => provider.group === group.id)
            .map((provider, index) => ({
              value: provider.id,
              label: provider.name,
              icon: <ProviderLogo provider={provider} />,
              description: provider.summary,
              badge: provider.badge && <span className={styles.pillTag}>{provider.badge}</span>,
              heading: index === 0 && (
                <div className={styles.groupHead}>
                  <span className={styles.groupLabel}>{group.label}</span>
                  <span className={styles.groupHint}>{group.hint}</span>
                </div>
              ),
            })))} />
      </section>

      {/* Step 2: Authentication */}
      <section className={styles.sectionCard} aria-label="Provider authentication">
        <div className={styles.sectionHead}>
          <div className={styles.sectionTitleGroup}>
            <div className={styles.stepTitleRow}>
              <span className={styles.stepBadge}>2</span>
              <h2 className={styles.sectionTitle}>Connect {activeMeta.name}</h2>
            </div>
            <p className={styles.sectionLead}>{authSubtitle}</p>
          </div>
          {activeMeta.keyUrl && (
            <a
              href={activeMeta.keyUrl}
              target="_blank"
              rel="noopener noreferrer"
              className={styles.inlineLinkPill}
            >
              <span>Get API key</span>
              <WebIcon name="externalLink" size={13} />
            </a>
          )}
        </div>

        {mode === "openai-subscription" && scope === "personal" && (
          <WebChatGPTAuthBand status={chatGptStatus} onStatusChange={onChatGptStatus} />
        )}

        {mode === "openai-subscription" && scope === "global" && (
          <div className={styles.managedNote}>
            <WebIcon name="info" size={15} />
            <span>
              ChatGPT OAuth connections are linked per user account. Users who inherit this global provider sign in from Personal Settings.
            </span>
          </div>
        )}

        {(mode === "" || mode === "subscription") && (
          <div className={styles.managedNote}>
            <WebIcon name="shield" size={15} />
            <span>
              {mode === ""
                ? "No personal API key required. Chat Agent, Voice Agent, Live Translation, and Meeting Notes run on built-in Amazon Bedrock."
                : "Uses the deployment Claude subscription credentials. Pick a preferred Claude tier below if needed."}
            </span>
          </div>
        )}

        {(mode === "custom" || mode === "bedrock" || API_KEY_MODES.has(mode)) && (
          <div className={styles.fieldGrid}>
            {mode === "custom" && (
              <div className={styles.field}>
                <label className={styles.fieldLabel} htmlFor={`tina-base-url-${scope}`}>
                  Base URL
                </label>
                <input
                  id={`tina-base-url-${scope}`}
                  type="url"
                  aria-label="Base URL"
                  placeholder="https://gateway.example.com/v1"
                  className={styles.input}
                  value={values.base_url ?? ""}
                  onChange={(e) => updateField("base_url", e.target.value)}
                />
                <p className={styles.fieldHint}>OpenAI-compatible root URL.</p>
              </div>
            )}

            {mode === "bedrock" && (
              <div className={styles.field}>
                <label className={styles.fieldLabel} htmlFor={`tina-region-${scope}`}>
                  AWS Region
                </label>
                <input
                  id={`tina-region-${scope}`}
                  type="text"
                  aria-label="AWS Region"
                  list={regionListId}
                  placeholder="us-east-1"
                  className={styles.input}
                  value={values.region ?? ""}
                  onChange={(e) => updateField("region", e.target.value)}
                />
                <datalist id={regionListId}>
                  {BEDROCK_REGIONS.map((r) => (
                    <option key={r.value} value={r.value}>
                      {r.label}
                    </option>
                  ))}
                </datalist>
                <p className={styles.fieldHint}>
                  Use the region where your Bedrock credential was generated.
                </p>
              </div>
            )}

            {API_KEY_MODES.has(mode) && (
              <div
                className={`${styles.field} ${mode !== "custom" && mode !== "bedrock" ? styles.fieldFull : ""}`}
              >
                <div className={styles.fieldLabelRow}>
                  <label className={styles.fieldLabel} htmlFor={`tina-key-${scope}`}>
                    API key
                  </label>
                  {isMaskedSecret(values.api_key) && (
                    <span className={styles.savedMask}>Saved ({values.api_key})</span>
                  )}
                </div>
                <div className={styles.secretWrap}>
                  <input
                    id={`tina-key-${scope}`}
                    aria-label="Credential"
                    type={showKey ? "text" : "password"}
                    autoComplete="off"
                    spellCheck={false}
                    className={`${styles.input} ${styles.secretInput}`}
                    value={values.api_key ?? ""}
                    placeholder={
                      apiProviderInfo
                        ? `${apiProviderInfo.label} API key (unchanged unless typed)`
                        : "Enter API key (unchanged unless typed)"
                    }
                    onChange={(e) => updateField("api_key", e.target.value)}
                  />
                  <button
                    type="button"
                    className={styles.secretToggle}
                    aria-label={showKey ? "Hide API key" : "Show API key"}
                    onClick={() => setShowKey((v) => !v)}
                  >
                    <WebIcon name={showKey ? "eyeOff" : "eye"} size={15} />
                  </button>
                </div>
                <p className={styles.fieldHint}>
                  {apiProviderInfo ? (
                    <>
                      Leave Chat model blank to use <code>{apiProviderInfo.model}</code>. Save, then test credentials below.
                    </>
                  ) : (
                    "Leave blank to keep the existing credential unchanged."
                  )}
                </p>
              </div>
            )}
          </div>
        )}
      </section>

      {/* Step 3: Model Selection */}
      <section className={styles.sectionCard} aria-label="Model selection">
        <div className={styles.sectionHead}>
          <div className={styles.sectionTitleGroup}>
            <div className={styles.stepTitleRow}>
              <span className={styles.stepBadge}>3</span>
              <h2 className={styles.sectionTitle}>Choose Models</h2>
              <span className={styles.optionalTag}>Optional</span>
            </div>
            <p className={styles.sectionLead}>
              {mode === ""
                ? "Using built-in Amazon Bedrock defaults automatically for Chat Agent, Voice Agent, Live Translation, and Meeting Notes."
                : "Choose separate models for Chat Agent and Voice / Meeting tasks, or keep Amazon Bedrock for meetings."}
            </p>
          </div>
        </div>

        {mode === "" ? (
          <div className={styles.fieldGrid}>
            <div className={`${styles.field} ${styles.fieldFull}`}>
              <label className={styles.fieldLabel} htmlFor={`tina-bedrock-model-${scope}`}>
                Amazon Bedrock model (Chat, Voice &amp; Meeting)
              </label>
              <select
                id={`tina-bedrock-model-${scope}`}
                aria-label="Amazon Bedrock model"
                className={styles.input}
                style={pickerFieldStyle}
                value={
                  values.model === "us.anthropic.claude-sonnet-4-6"
                    ? "us.anthropic.claude-sonnet-4-6"
                    : "amazon.nova-lite-v1:0"
                }
                onChange={(e) => {
                  const chosen = e.target.value;
                  const next = {
                    ...values,
                    model: chosen,
                    meeting_model: "",
                    meeting_use_default: "",
                  };
                  setSaved(false);
                  setTestResult(null);
                  setTestError(null);
                  setValues(next);
                  onValues?.(next);
                }}
              >
                {BUILTIN_BEDROCK_MODELS.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.label}
                  </option>
                ))}
              </select>
              <p className={styles.fieldHint}>
                Applies to Chat Agent, Voice Agent, Live Translation, Notes, and Meeting Summaries. If Claude Sonnet 4.6 is rate-limited (429) during a meeting, TINA automatically falls back to Amazon Nova Lite.
              </p>
            </div>
          </div>
        ) : (
          <>
            <div className={styles.fieldGrid}>
              <div className={styles.field}>
                <span className={styles.fieldLabel}>Chat Agent model</span>
                {scope === "personal" && mode === "openai-subscription" ? (
                  <ChatGPTModelInput
                    value={values.model ?? ""}
                    onChange={(val) => updateField("model", val)}
                    style={pickerFieldStyle}
                  />
                ) : useModelPicker ? (
                  <ModelPicker
                    key={`chat-${mode}`}
                    ariaLabel="Chat model"
                    value={values.model ?? ""}
                    onChange={(val) => updateField("model", val)}
                    mode={mode}
                    apiKey={values.api_key}
                    region={values.region}
                    requiresTools
                    suggestDefault={mode === "bedrock"}
                    emptyLabel={chatModelEmptyLabel}
                    style={pickerFieldStyle}
                  />
                ) : (
                  <input
                    type="text"
                    aria-label="Chat model"
                    className={styles.input}
                    value={values.model ?? ""}
                    placeholder={
                      apiProviderInfo
                        ? `${apiProviderInfo.model} (default)`
                        : "Deployment default (e.g. sonnet)"
                    }
                    onChange={(e) => updateField("model", e.target.value)}
                  />
                )}
              </div>

              <div className={styles.field}>
                <span className={styles.fieldLabel}>Voice &amp; Meeting model</span>
                {values.meeting_use_default === "true" ? (
                  <input
                    type="text"
                    aria-label="Meeting model"
                    className={styles.input}
                    value="Amazon Bedrock (Default)"
                    disabled
                  />
                ) : useModelPicker ? (
                  <ModelPicker
                    key={`meeting-${mode}`}
                    ariaLabel="Meeting model"
                    value={values.meeting_model ?? ""}
                    onChange={(val) => updateField("meeting_model", val)}
                    mode={mode}
                    apiKey={values.api_key}
                    region={values.region}
                    requiresTools={false}
                    emptyLabel={
                      apiProviderInfo?.meetingModel && (!values.model || values.model === apiProviderInfo.model)
                        ? `Provider default (${apiProviderInfo.meetingModel})`
                        : "Same as Chat Agent model"
                    }
                    style={pickerFieldStyle}
                  />
                ) : (
                  <input
                    type="text"
                    aria-label="Meeting model"
                    className={styles.input}
                    value={values.meeting_model ?? ""}
                    placeholder="Same as Chat Agent model"
                    onChange={(e) => updateField("meeting_model", e.target.value)}
                  />
                )}
                <p className={styles.fieldHint}>
                  Applies to Voice Agent, Live Translation, and Meeting Notes. Auto-falls back to Amazon Bedrock on 401/429.
                </p>
              </div>
            </div>

            <label className={styles.meetingDefaultToggle}>
              <input
                type="checkbox"
                checked={values.meeting_use_default === "true"}
                onChange={(e) =>
                  updateField("meeting_use_default", e.target.checked ? "true" : "")
                }
              />
              <span className={styles.meetingDefaultToggleCopy}>
                <strong>Use Amazon Bedrock (Default) for Voice &amp; Meeting</strong>
                <span>
                  Use {activeMeta.name} for Chat Agent only, while Voice Agent, Live Translation, and Meeting Notes stay on built-in Amazon Bedrock.
                </span>
              </span>
            </label>
          </>
        )}
      </section>

      {/* Action Footer (elevated & highlighted when changes are unsaved) */}
      <div className={`${styles.footer} ${dirty ? styles.footerDirty : ""}`}>
        <div className={styles.footerGroup}>
          <button
            type="button"
            className={styles.btnPrimary}
            disabled={!canSave}
            aria-busy={saving}
            onClick={() => void handleSave()}
          >
            <span>{saving ? "Saving…" : "Save changes"}</span>
          </button>

          {dirty && (
            <button
              type="button"
              className={styles.btnSecondary}
              disabled={saving}
              onClick={handleDiscard}
            >
              Discard
            </button>
          )}

          {dirty && <span className={styles.statusDirty}>Unsaved changes</span>}
          {saved && (
            <span role="status" className={styles.statusSaved}>
              Saved. Applies on next agent turn.
            </span>
          )}
        </div>

        {scope === "personal" && (
          <div className={styles.footerGroup}>
            <button
              type="button"
              className={styles.btnSecondary}
              disabled={testing || dirty}
              aria-busy={testing}
              title={dirty ? "Save your changes before testing credentials" : "Verify saved provider credentials"}
              onClick={() => void handleTest()}
            >
              <span>{testing ? "Testing…" : "Test connection"}</span>
            </button>
          </div>
        )}
      </div>

      {dirty && scope === "personal" && (
        <p className={styles.footnote}>
          Save changes first to run a live credential test against your updated configuration.
        </p>
      )}

      {testResult && (
        <div
          role="status"
          className={`${styles.verdict} ${testResult.ok ? styles.verdictOk : styles.verdictFail}`}
        >
          <WebIcon name={testResult.ok ? "check" : "alertTriangle"} size={15} />
          <div className={styles.verdictBody}>
            <div className={styles.verdictHead}>
              <strong>{testResult.ok ? "Connection verified" : "Verification failed"}</strong>
              {testResult.mode && <span className={styles.verdictTag}>{testResult.mode}</span>}
              {testResult.source && <span className={styles.verdictTag}>via {testResult.source}</span>}
            </div>
            <p className={styles.verdictSummary}>{testResult.summary}</p>
          </div>
        </div>
      )}

      {testError && (
        <div role="alert" className={styles.alertDanger}>
          Test failed: {testError}
        </div>
      )}
    </div>
  );
}

/* --------------------------------------------------------------------------
   ChatGPT Plan OAuth Connection Band
   -------------------------------------------------------------------------- */

function WebChatGPTAuthBand({
  status,
  onStatusChange,
}: {
  status: { connected: boolean; email: string };
  onStatusChange: (next: { connected: boolean; email: string }) => void;
}) {
  const onConnected = useCallback((connected: boolean) => onStatusChange({ connected, email: "" }), [onStatusChange]);
  return workspacePilotMode()
    ? <WorkspaceChatGPTConnection onConnected={onConnected} />
    : <LocalWebChatGPTAuthBand status={status} onStatusChange={onStatusChange} />;
}

function LocalWebChatGPTAuthBand({
  status,
  onStatusChange,
}: {
  status: { connected: boolean; email: string };
  onStatusChange: (next: { connected: boolean; email: string }) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [signInUrl, setSignInUrl] = useState("");
  const [copied, setCopied] = useState(false);
  const [callbackUrl, setCallbackUrl] = useState("");

  const refresh = useCallback(
    async (clearSignIn = false) => {
      try {
        const res = await fetch("/api/models/openai/status", { cache: "no-store" });
        const data = res.ok ? ((await res.json()) as { connected?: boolean; email?: string }) : {};
        const nextConnected = data.connected === true;
        onStatusChange({ connected: nextConnected, email: data.email || "" });
        if (nextConnected && clearSignIn) {
          setSignInUrl("");
          setCopied(false);
          setCallbackUrl("");
        }
      } catch {
        onStatusChange({ connected: false, email: "" });
      }
    },
    [onStatusChange],
  );

  useEffect(() => {
    void refresh();
    const onMessage = (event: MessageEvent) => {
      let localAlias = false;
      try {
        const sender = new URL(event.origin);
        const app = new URL(window.location.href);
        localAlias =
          sender.protocol === "http:" &&
          app.protocol === "http:" &&
          sender.hostname === "127.0.0.1" &&
          app.hostname === "localhost" &&
          sender.port === app.port;
      } catch {
        /* ignore invalid origin */
      }
      if (
        (event.origin === window.location.origin || localAlias) &&
        event.data?.type === "tina-chatgpt-connected"
      ) {
        void refresh(true);
        window.dispatchEvent(new Event("tina-models-changed"));
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [refresh]);

  useEffect(() => {
    if (!signInUrl) return;
    const onFocus = () => {
      void refresh(!status.connected).then(() => window.dispatchEvent(new Event("tina-models-changed")));
    };
    window.addEventListener("focus", onFocus);
    const timer = window.setTimeout(() => {
      setSignInUrl("");
      setCopied(false);
    }, 10 * 60 * 1000);
    return () => {
      window.removeEventListener("focus", onFocus);
      window.clearTimeout(timer);
    };
  }, [signInUrl, status.connected, refresh]);

  const connect = async () => {
    let popup: Window | null = null;
    try {
      popup = window.open("about:blank", "tina-chatgpt-signin", "popup,width=520,height=720");
    } catch {
      /* fallback link remains available */
    }
    setBusy(true);
    setErr(null);
    setSignInUrl("");
    setCopied(false);
    setCallbackUrl("");
    try {
      const response = await fetch("/api/models/openai/start", { method: "POST", cache: "no-store" });
      const body = (await response.json().catch(() => ({}))) as { authorization_url?: string; error?: string };
      if (!response.ok || !body.authorization_url) {
        throw new Error(body.error || `Sign-in failed (${response.status})`);
      }
      setSignInUrl(body.authorization_url);
      if (popup) popup.location.href = body.authorization_url;
    } catch (e: unknown) {
      popup?.close();
      setErr(presentError(e).headline);
    } finally {
      setBusy(false);
    }
  };

  const disconnect = async () => {
    setBusy(true);
    setErr(null);
    setSignInUrl("");
    setCopied(false);
    setCallbackUrl("");
    try {
      const response = await fetch("/api/models/openai/logout", { method: "POST", cache: "no-store" });
      if (!response.ok) throw new Error("Could not disconnect ChatGPT. Retry shortly.");
      onStatusChange({ connected: false, email: "" });
      window.dispatchEvent(new Event("tina-models-changed"));
    } catch (e: unknown) {
      setErr(presentError(e).headline);
    } finally {
      setBusy(false);
    }
  };

  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(signInUrl);
      setCopied(true);
      setErr(null);
    } catch {
      setErr("Could not copy. Select the sign-in link below and copy it manually.");
    }
  };

  const finishConnection = async () => {
    setBusy(true);
    setErr(null);
    try {
      const response = await fetch("/api/models/openai/complete", {
        method: "POST",
        cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ callback_url: callbackUrl.trim() }),
      });
      const body = (await response.json()) as { error?: string };
      if (!response.ok) throw new Error(body.error || "Could not finish ChatGPT sign-in.");
      setSignInUrl("");
      setCallbackUrl("");
      setCopied(false);
      await refresh();
      window.dispatchEvent(new Event("tina-models-changed"));
    } catch (e: unknown) {
      setErr(presentError(e).headline);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={`${styles.authPanel} ${status.connected ? styles.authPanelConnected : ""}`}>
      <div className={styles.authRow}>
        <div className={styles.authIdentity}>
          <span className={styles.authMark} aria-hidden="true">
            <img
              src="/provider-logos/openai.svg"
              alt=""
              className={`${styles.logo} ${styles.logoLarge} ${styles.logoInvertLight} tina-web-provider-logo`}
            />
          </span>
          <div className={styles.authText}>
            <div className={styles.authTitleRow}>
              <strong className={styles.authTitle}>
                {status.connected ? "ChatGPT Plan Connected" : "Connect your ChatGPT Plan"}
              </strong>
              <span className={status.connected ? styles.authStateOk : styles.authStateIdle}>
                {status.connected ? "Active" : "Not linked"}
              </span>
            </div>
            <span className={styles.authDetail}>
              {status.connected
                ? status.email || "Linked via OpenAI OAuth"
                : "Sign in with OpenAI to use your ChatGPT subscription models directly in TINA."}
            </span>
          </div>
        </div>

        <div className={styles.authActions}>
          <button
            type="button"
            disabled={busy}
            aria-busy={busy}
            className={status.connected ? styles.btnSecondary : styles.btnInk}
            onClick={() => void connect()}
          >
            <span>
              {busy ? "Please wait…" : status.connected ? "Reconnect" : "Continue with ChatGPT"}
            </span>
          </button>
          {status.connected && (
            <button
              type="button"
              disabled={busy}
              className={styles.btnDangerText}
              onClick={() => void disconnect()}
            >
              Disconnect
            </button>
          )}
        </div>
      </div>

      {err && (
        <div role="alert" className={styles.alertDanger}>
          {err}
        </div>
      )}

      {signInUrl && (
        <div className={styles.oauthFallback}>
          <div className={styles.oauthFallbackHead}>
            <span>Waiting for ChatGPT sign-in window…</span>
            <div className={styles.oauthFallbackBtns}>
              <a
                href={signInUrl}
                target="_blank"
                rel="noopener noreferrer"
                className={styles.btnSecondary}
              >
                <span>Open link</span>
                <WebIcon name="externalLink" size={13} />
              </a>
              <button type="button" className={styles.btnSecondary} onClick={() => void copyLink()}>
                <span>{copied ? "Copied" : "Copy link"}</span>
              </button>
            </div>
          </div>

          <input
            aria-label="ChatGPT sign-in URL"
            readOnly
            value={signInUrl}
            onFocus={(e) => e.currentTarget.select()}
            className={styles.input}
          />

          <p className={styles.fieldHint}>
            If sign-in opened in another browser profile, copy the final callback URL after login and paste it below (expires in 10 minutes).
          </p>

          <div className={styles.inlineRow}>
            <input
              type="text"
              aria-label="Callback URL from the other browser"
              autoComplete="off"
              spellCheck={false}
              placeholder="http://localhost:.../callback?code=..."
              value={callbackUrl}
              onChange={(e) => setCallbackUrl(e.target.value)}
              className={styles.input}
              style={{ flex: 1 }}
            />
            <button
              type="button"
              className={styles.btnPrimary}
              disabled={busy || !callbackUrl.trim()}
              onClick={() => void finishConnection()}
            >
              Finish connection
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/* --------------------------------------------------------------------------
   Personal Speech-to-Text Section (Unified 1-Click Compute Selector)
   -------------------------------------------------------------------------- */

function resolveManagedBackend(
  prefs: TranscriptionPrefs | null,
  runtime: AsrRuntime | null,
): ManagedAsrBackend | null {
  if (runtime?.account.backend && ["viegem", "nvidia", "apple"].includes(runtime.account.backend)) {
    return runtime.account.backend;
  }
  if (prefs?.backend === "nvidia") return "nvidia";
  if (prefs?.backend === "apple") return "apple";
  if (prefs?.backend === "viegem") return "viegem";
  if (prefs?.backend && prefs.backend !== "default") {
    return null;
  }
  if (prefs?.effective?.backend === "nvidia") return "nvidia";
  if (prefs?.effective?.backend === "apple") return "apple";
  if (prefs?.effective?.backend === "viegem") return "viegem";
  if (!prefs && !runtime) return null;
  return runtime?.account.backend === null ? null : "viegem";
}

function workerStateBadge(
  configured: boolean,
  pending: boolean,
  worker: { running: boolean; ready: boolean; draining?: boolean } | undefined,
  runtimeLoaded: boolean,
  runtimeFailed: boolean,
): { label: string; tone: "ready" | "muted" } {
  if (!configured) return { label: "Not available on this host", tone: "muted" };
  if (pending) return { label: "Starting…", tone: "muted" };
  if (runtimeFailed) return { label: "Unavailable", tone: "muted" };
  if (!worker) {
    return {
      label: runtimeLoaded ? "Unavailable" : "Checking…",
      tone: "muted",
    };
  }
  if (worker.draining) return { label: "Stopping…", tone: "muted" };
  if (worker.running) return worker.ready ? { label: "Running", tone: "ready" } : { label: "Starting…", tone: "muted" };
  return { label: "Stopped · Click to start", tone: "muted" };
}

function PersonalTranscriptionSection({
  availableBackends,
  onUpdated,
}: {
  availableBackends: string[];
  onUpdated: () => void;
}) {
  const [runtime, setRuntime] = useState<AsrRuntime | null>(null);
  const [runtimeError, setRuntimeError] = useState("");
  const [runtimeFetchError, setRuntimeFetchError] = useState("");
  const [prefsError, setPrefsError] = useState("");
  const [runtimeTarget, setRuntimeTarget] = useState<ManagedAsrBackend | null>(null);
  const [runtimeBusy, setRuntimeBusy] = useState(false);

  const [prefs, setPrefs] = useState<TranscriptionPrefs | null>(null);
  const [savedNote, setSavedNote] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<ConfigTestResult | null>(null);
  const [testError, setTestError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const pollInFlightRef = useRef(false);
  const refreshSeqRef = useRef(0);
  const prefsSeqRef = useRef(0);
  const runtimeBusyRef = useRef(false);
  const hasRuntimeRef = useRef(false);
  const consecutivePollErrorsRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    runtimeBusyRef.current = runtimeBusy;
  }, [runtimeBusy]);

  useEffect(() => {
    let active = true;
    const refresh = async () => {
      if (pollInFlightRef.current || runtimeBusyRef.current) return;
      pollInFlightRef.current = true;
      const seq = ++refreshSeqRef.current;
      try {
        const val = await getAsrRuntime();
        if (!active || seq !== refreshSeqRef.current || runtimeBusyRef.current) return;
        hasRuntimeRef.current = true;
        consecutivePollErrorsRef.current = 0;
        setRuntime((prev) =>
          prev && val.account.revision < prev.account.revision ? prev : val,
        );
        setRuntimeFetchError("");
      } catch {
        if (!active || seq !== refreshSeqRef.current || runtimeBusyRef.current) return;
        consecutivePollErrorsRef.current += 1;
        if (!hasRuntimeRef.current || consecutivePollErrorsRef.current >= 2) {
          setRuntimeFetchError("ASR control is unavailable. Retry shortly.");
        }
      } finally {
        pollInFlightRef.current = false;
      }
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 3000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, []);

  const loadPrefs = useCallback(async () => {
    const seq = ++prefsSeqRef.current;
    try {
      const next = await getTranscriptionPrefs();
      if (!mountedRef.current || seq !== prefsSeqRef.current) return;
      setPrefs(next);
      setPrefsError("");
    } catch (err) {
      if (!mountedRef.current || seq !== prefsSeqRef.current) return;
      setPrefsError(presentError(err).headline);
    }
  }, []);

  useEffect(() => {
    void loadPrefs();
  }, [loadPrefs]);

  const activeBackend = resolveManagedBackend(prefs, runtime);
  const effectiveAvailable = prefs?.available_backends ?? availableBackends;
  const cpuConfigured = effectiveAvailable.includes("viegem");
  const cudaConfigured = effectiveAvailable.includes("nvidia");
  const macConfigured = effectiveAvailable.includes("apple");
  const enabled = runtime ? runtime.account.enabled : prefs?.runtime_enabled !== false;
  const updating = runtimeBusy || !!runtime?.operation;
  const pendingBackend = runtimeTarget ?? (runtime?.operation?.backend as ManagedAsrBackend | undefined) ?? null;

  useEffect(() => {
    setTestResult(null);
    setTestError(null);
  }, [activeBackend, enabled]);

  const applySelection = async (backend: ManagedAsrBackend, nextEnabled: boolean) => {
    if (updating) return;
    runtimeBusyRef.current = true;
    refreshSeqRef.current += 1;
    setRuntimeBusy(true);
    setRuntimeTarget(backend);
    setRuntimeError("");
    setSavedNote(false);
    setTestResult(null);
    setTestError(null);
    try {
      const managedByController = !runtimeFetchError && runtime !== null && backend in runtime.counts;
      if (managedByController) {
        const saved = await setAsrRuntime(backend, nextEnabled, runtime.account.revision);
        if (!mountedRef.current) return;
        hasRuntimeRef.current = true;
        consecutivePollErrorsRef.current = 0;
        setRuntime(saved);
        setRuntimeFetchError("");
        await loadPrefs();
      } else if (nextEnabled && !runtimeFetchError && runtime !== null && !(backend in runtime.counts)) {
        const saved = await setTranscriptionPrefs({ backend });
        if (!mountedRef.current) return;
        setPrefs(saved);
      } else {
        throw new Error("ASR control is unavailable. Retry shortly.");
      }
      if (!mountedRef.current) return;
      setSavedNote(true);
      onUpdated();
    } catch (err) {
      if (!mountedRef.current) return;
      setRuntimeError(presentError(err).headline);
    } finally {
      runtimeBusyRef.current = false;
      if (mountedRef.current) {
        setRuntimeBusy(false);
        setRuntimeTarget(null);
      }
    }
  };

  useEffect(() => {
    if (runtime?.last_error) setSavedNote(false);
  }, [runtime?.last_error]);

  const runTest = async () => {
    setTesting(true);
    setTestResult(null);
    setTestError(null);
    try {
      const result = await testTranscription();
      if (!mountedRef.current) return;
      setTestResult(result);
    } catch (err) {
      if (!mountedRef.current) return;
      setSavedNote(false);
      setTestError(presentError(err).headline);
    } finally {
      if (mountedRef.current) setTesting(false);
    }
  };

  const sharedWorker = (["viegem", "nvidia", "apple"] as const).some((id) => {
    const worker = runtime?.workers[id];
    const count = runtime?.counts[id] ?? 0;
    return !!worker?.running && count > (activeBackend === id && enabled ? 1 : 0);
  });

  const cpuState = workerStateBadge(cpuConfigured, updating && pendingBackend === "viegem", runtime?.workers.viegem, !!runtime, !!runtimeFetchError);
  const cudaState = workerStateBadge(cudaConfigured, updating && pendingBackend === "nvidia", runtime?.workers.nvidia, !!runtime, !!runtimeFetchError);
  const macState = workerStateBadge(macConfigured, updating && pendingBackend === "apple", runtime?.workers.apple, !!runtime, !!runtimeFetchError);

  const computeOptions = [
    {
      value: "viegem" as const,
      label: "CPU (Default)",
      icon: <WebIcon name="cpu" size={18} />,
      description: "VieGem + LM · KenLM · FSMN-VAD · CPU",
      badge: (
        <span className={cpuState.tone === "ready" ? styles.pillTagReady : styles.pillTag}>
          {cpuState.label}
        </span>
      ),
      disabled: !cpuConfigured,
    },
    {
      value: "nvidia" as const,
      label: "GPU (CUDA)",
      icon: <WebIcon name="zap" size={18} />,
      description: cudaConfigured
        ? "VieGem + LM · NVIDIA CUDA acceleration"
        : "NVIDIA CUDA GPU not provisioned on this host",
      badge: (
        <span className={cudaState.tone === "ready" ? styles.pillTagReady : styles.pillTag}>
          {cudaState.label}
        </span>
      ),
      disabled: !cudaConfigured,
    },
    {
      value: "apple" as const,
      label: "GPU (MacBook)",
      icon: <WebIcon name="sparkleSmall" size={18} />,
      description: macConfigured
        ? "VieGem + LM · KenLM · FSMN-VAD · MPS"
        : "VieGem MPS not provisioned on this host",
      badge: (
        <span className={macState.tone === "ready" ? styles.pillTagReady : styles.pillTag}>
          {macState.label}
        </span>
      ),
      disabled: !macConfigured,
    },
  ];

  const activeWorkerReady =
    !runtimeFetchError &&
    !!runtime &&
    activeBackend !== null &&
    activeBackend in runtime.workers &&
    !!runtime.workers[activeBackend]?.ready;

  return (
    <div className={styles.flow}>
      <section className={`${styles.section} ${styles.sectionFirst}`} aria-label="Speech to text">
        <div className={styles.sttHeader}>
          <div className={styles.sectionTitleGroup}>
            <h2 className={styles.sectionTitle}>Speech to text</h2>
            <p className={styles.sectionLead}>
              Choose where transcription runs for your next session. Switching starts the selected worker automatically.
            </p>
          </div>
          <div className={styles.sttPower}>
            <span aria-live="polite">
              {updating ? "Updating…" : !runtime && !prefs ? "Loading…" : enabled ? "On" : "Off"}
            </span>
            <button
              type="button"
              role="switch"
              aria-label="Transcription for my account"
              aria-checked={enabled}
              title="Enable or pause transcription for your account"
              disabled={!runtime || activeBackend === null || updating || testing || !!runtimeFetchError}
              className={styles.sttToggle}
              onClick={() => {
                if (activeBackend === null) return;
                void applySelection(activeBackend, !enabled);
              }}
            >
              <span />
            </button>
          </div>
        </div>

        <LucianRadioCards<ManagedAsrBackend>
          ariaLabel="Transcription compute backend"
          options={computeOptions}
          value={activeBackend}
          disabled={!runtime || !!runtimeFetchError || updating || testing}
          onChange={(next) => {
            if (next === activeBackend && enabled) return;
            void applySelection(next, true);
          }}
        />

        <div className={styles.sttFooter}>
          <p className={styles.footnote} style={{ margin: 0 }}>
            {updating
              ? pendingBackend === "nvidia"
                ? "Starting GPU (CUDA) worker and verifying audio…"
                : pendingBackend === "apple"
                  ? "Starting GPU (MacBook) worker and verifying audio…"
                  : "Updating transcription worker…"
              : !enabled
                ? "Paused for your account. Existing sessions can finish."
                : sharedWorker
                  ? "A shared worker stays on while another account needs it."
                  : "Unused workers stop automatically."}
          </p>

          <div className={styles.footerGroup}>
            {savedNote && !updating && (
              <span role="status" className={styles.statusSaved}>
                Saved. Applies to new sessions.
              </span>
            )}
            <button
              type="button"
              className={styles.btnSecondary}
              disabled={!enabled || !activeWorkerReady || updating || testing}
              aria-busy={testing}
              onClick={() => void runTest()}
            >
              <WebIcon name="refresh" size={14} />
              <span>{testing ? "Testing…" : "Test connection"}</span>
            </button>
          </div>
        </div>

        {runtimeError && runtimeError !== runtimeFetchError && (
          <div role="alert" className={styles.alertDanger}>
            {runtimeError}
          </div>
        )}
        {runtimeFetchError && (
          <div role="alert" className={styles.alertDanger}>
            {runtimeFetchError}
          </div>
        )}
        {prefsError && (
          <div role="alert" className={styles.alertDanger}>
            {prefsError}
          </div>
        )}
        {runtime?.last_error && (
          <div role="alert" className={styles.alertDanger}>
            {runtime.last_error}
          </div>
        )}
        {testError && (
          <div role="alert" className={styles.alertDanger}>
            {testError}
          </div>
        )}
        {testResult && (
          <div
            role="status"
            className={`${styles.verdict} ${testResult.ok ? styles.verdictOk : styles.verdictFail}`}
          >
            <WebIcon name={testResult.ok ? "check" : "alertTriangle"} size={15} />
            <div className={styles.verdictBody}>
              <div className={styles.verdictHead}>
                <strong>{testResult.ok ? "Connection verified" : "Connection failed"}</strong>
              </div>
              <p className={styles.verdictSummary}>{testResult.summary}</p>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}

/* --------------------------------------------------------------------------
   Admin Global Transcription Defaults Section
   -------------------------------------------------------------------------- */

function GlobalTranscriptionForm({ onSaved }: { onSaved: () => void }) {
  const [values, setValues] = useState<Record<string, string>>({ default_backend: "viegem" });
  const [initial, setInitial] = useState<Record<string, string>>({ default_backend: "viegem" });
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const KEYS = [
    "default_backend",
    "viegem_url",
    "viegem_token",
    "nvidia_url",
    "nvidia_token",
    "apple_url",
    "apple_token",
  ];

  useEffect(() => {
    let active = true;
    getGlobalSetting("transcription")
      .then((val) => {
        if (!active) return;
        const next = { ...asStrings(val), default_backend: val?.default_backend || "viegem" };
        setValues(next);
        setInitial(next);
      })
      .catch((err) => {
        if (active) setError(presentError(err).headline);
      });
    return () => {
      active = false;
    };
  }, []);

  const dirty = KEYS.some((k) => (values[k] ?? "") !== (initial[k] ?? ""));
  const hasLegacyDefault =
    !!values.default_backend &&
    !["viegem", "nvidia", "apple"].includes(values.default_backend);

  const save = async () => {
    setBusy(true);
    setError(null);
    setSaved(false);
    const update: Record<string, string> = {};
    for (const key of KEYS) {
      if ((values[key] ?? "") !== (initial[key] ?? "")) update[key] = values[key] ?? "";
    }
    try {
      const next = await setGlobalSetting("transcription", update);
      const normalized = { ...asStrings(next), default_backend: next?.default_backend || "viegem" };
      setValues(normalized);
      setInitial(normalized);
      setSaved(true);
      onSaved();
    } catch (err) {
      setError(presentError(err).headline);
    } finally {
      setBusy(false);
    }
  };

  const setField = (key: string, val: string) => {
    setValues((c) => ({ ...c, [key]: val }));
    setSaved(false);
  };

  return (
    <section className={styles.globalDivider} aria-label="Global transcription defaults">
      <div className={styles.sectionHead}>
        <div className={styles.sectionTitleGroup}>
          <h2 className={styles.sectionTitle}>Global Transcription Backend</h2>
          <p className={styles.sectionLead}>
            Configure the default CPU worker and optional GPU endpoints (CUDA, MacBook VieGem MPS). Personal preferences take priority.
          </p>
        </div>
      </div>

      {error && (
        <div role="alert" className={styles.alertDanger}>
          {error}
        </div>
      )}

      <div className={styles.fieldGrid}>
        <div className={`${styles.field} ${styles.fieldFull}`}>
          <label className={styles.fieldLabel} htmlFor="tina-global-stt-default">
            Default backend
          </label>
          <select
            id="tina-global-stt-default"
            className={styles.select}
            value={values.default_backend ?? "viegem"}
            onChange={(e) => setField("default_backend", e.target.value)}
          >
            {hasLegacyDefault && (
              <option value={values.default_backend} disabled>
                {values.default_backend} (legacy)
              </option>
            )}
            <option value="viegem">CPU (Default) — VieGem + LM</option>
            <option value="nvidia">GPU (CUDA) — NVIDIA</option>
            <option value="apple">GPU (MacBook) — VieGem MPS</option>
          </select>
        </div>

        <div className={styles.field}>
          <label className={styles.fieldLabel} htmlFor="tina-global-viegem-url">
            CPU (Default) · VieGem + LM endpoint
          </label>
          <input
            id="tina-global-viegem-url"
            className={styles.input}
            value={values.viegem_url ?? ""}
            placeholder="http://host.docker.internal:18005"
            onChange={(e) => setField("viegem_url", e.target.value)}
          />
        </div>
        <div className={styles.field}>
          <label className={styles.fieldLabel} htmlFor="tina-global-viegem-token">
            CPU (Default) · VieGem token
          </label>
          <input
            id="tina-global-viegem-token"
            type="password"
            className={styles.input}
            value={values.viegem_token ?? ""}
            placeholder="Unchanged unless typed"
            onChange={(e) => setField("viegem_token", e.target.value)}
          />
        </div>

        <div className={styles.field}>
          <label className={styles.fieldLabel} htmlFor="tina-global-nvidia-url">
            GPU (CUDA) · NVIDIA endpoint
          </label>
          <input
            id="tina-global-nvidia-url"
            className={styles.input}
            value={values.nvidia_url ?? ""}
            placeholder="http://host.docker.internal:8083"
            onChange={(e) => setField("nvidia_url", e.target.value)}
          />
        </div>
        <div className={styles.field}>
          <label className={styles.fieldLabel} htmlFor="tina-global-nvidia-token">
            GPU (CUDA) token
          </label>
          <input
            id="tina-global-nvidia-token"
            type="password"
            className={styles.input}
            value={values.nvidia_token ?? ""}
            placeholder="Unchanged unless typed"
            onChange={(e) => setField("nvidia_token", e.target.value)}
          />
        </div>

        <div className={styles.field}>
          <label className={styles.fieldLabel} htmlFor="tina-global-apple-url">
            GPU (MacBook) · VieGem MPS endpoint
          </label>
          <input
            id="tina-global-apple-url"
            className={styles.input}
            value={values.apple_url ?? ""}
            placeholder="http://host.docker.internal:18005"
            onChange={(e) => setField("apple_url", e.target.value)}
          />
        </div>
        <div className={styles.field}>
          <label className={styles.fieldLabel} htmlFor="tina-global-apple-token">
            GPU (MacBook) token
          </label>
          <input
            id="tina-global-apple-token"
            type="password"
            className={styles.input}
            value={values.apple_token ?? ""}
            placeholder="Unchanged unless typed"
            onChange={(e) => setField("apple_token", e.target.value)}
          />
        </div>
      </div>

      <div className={styles.footerGroup}>
        <button
          type="button"
          className={styles.btnPrimary}
          disabled={busy || !dirty}
          aria-busy={busy}
          onClick={() => void save()}
        >
          {busy ? "Saving…" : "Save global transcription"}
        </button>
        {saved && (
          <span role="status" className={styles.statusSaved}>
            Saved. Applies to new sessions.
          </span>
        )}
      </div>
    </section>
  );
}
