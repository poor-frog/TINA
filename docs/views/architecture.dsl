# GENERATED from architecture.calm.json — do not edit (pnpm arch:dsl --write)

system meetings  # capture → transcribe → record; owns the raw transcript
  service bot
  service discord-connector
  service desktop
  service meeting-api
  service alignment-worker
  service mcp
  module buffer
  module capture-codec
  module gmeet-capture
  module gmeet-pipeline
  module jitsi-capture
  module join
  module mixed-capture-core
  module mixed-pipeline
  module record-chunker
  module recording
  module remote-browser
  module teams-capture
  module whisper
  module zoom-capture
  contract acts.v1
  contract captured-signal.v1
  contract flagged-issue.v1
  contract invocation.v1
  contract lifecycle.v1
  contract service-authority.v1
  contract transcript.v1
  contract webhook.v1
  service transcription
  data-asset segments-stream [writers: bot]
  data-asset tc-stream [writers: meeting-api]
  data-asset tc-mutable [writers: bot, meeting-api]
  data-asset bm-status [writers: meeting-api]
  data-asset u-meetings [writers: meeting-api]
  data-asset bot-commands [writers: meeting-api]
  database segments-table [writers: meeting-api]
  data-asset recording-blob [writers: bot, meeting-api]
  data-asset userdata-blob [writers: remote-browser, bot]
  data-asset transcript-document.v1
  data-asset transcript-alignment.v1
  data-asset asr-status.v1
  database desktop-journal
  data-asset transcript-refinement.v1
  data-asset transcript-revision.v1
  data-asset speaker-revision.v1
  data-asset canonical-transcript.v1
  data-asset meeting-memory.v1
  data-asset meeting-memory-revision.v1
  data-asset stt-foundation.v1
  data-asset stt-metrics.v1
  service transcript-sync
  service diarization-worker
  service tts-sidecar
  data-asset speech.v1
  data-asset speech-playback [writers: meeting-api]
  data-asset speech-room.v1
  service asr-control
  module voice-engine
  data-asset meeting-voice.v1
  data-asset meeting-voice-state [writers: meeting-api]

system agent  # the execution domain: a trigger becomes one governed agent turn over a workspace.v1 git repo; owns no transcript
  service agent-api
  contract event.v1
  contract invoke.v1
  contract proactive-card.v1
  contract routine.v1
  contract task.v1
  contract tool.v1
  contract tool-approval.v1
  contract tool-approval.v2
  contract unit.v1
  contract workspace.v1
  service agent-worker
  data-asset meeting-wiki-entity
  data-asset out-stream [writers: agent-worker]
  data-asset unit-in
  data-asset va-chat
  data-asset meeting-knowledge-pages
  data-asset workspace-human-documents
  contract meeting-translation.v1
  database meeting-translation-cache [writers: agent-api]
  contract meeting-translation.v2
  data-asset discussion-review.v1
  data-asset discussion-reviews

system gateway-system  # the one public edge (api.v1, ws.v1)
  service conformance
  service gateway
  contract api.v1
  contract logevent.v1
  contract ws.v1

system identity  # access + audit; owns the durable DB
  service admin-api
  contract identity.v1
  data-asset identity-db [writers: admin-api]

system runtime-system  # workload spawn (bot/agent containers)
  contract runtime.v1
  contract schedule.v1
  service runtime

system deploy  # Deployment and execution-target registry. Local tina CLI/TUI shares Compose configuration, build/activation and readiness logic; operational mutations target the selected Docker context/project, preserve data volumes and support dry-run. Read-only full diagnostics resolve effective ASR through Identity and probe configured host/container health without inference. Allowlisted repository checks reuse existing gates and write private local logs. ASR configuration uses existing Identity global/account settings APIs with explicit scoped previews and secret-free output. Fresh local setup creates private configuration and new Compose-managed volumes, refuses existing configuration/resources and occupied ports, and reuses deployment plus optional ASR configuration/status verification; it does not install native capture or models. No user meeting/agent API client is added.
  contract execution-targets.v1
  contract config.v1

system service-authority-system  # optional operator-owned admission and active-service authority; absent in stock OSS and never owns billing policy inside core
  service service-authority

system system-webhook-system  # optional operator-owned terminal-event consumer; absent in stock OSS and never selected from customer or meeting data
  service system-webhook

system completion-provider  # the deployment or per-user model endpoint; may be tenant-hosted or an external provider. Groq uses Codex Responses at https://api.groq.com/openai/v1 for chat, DeepSeek uses the Claude Code Anthropic-compatible endpoint at https://api.deepseek.com/anthropic, and Gemini uses agy with its Gemini API-key provider. Their tool-less meeting jobs use OpenAI-compatible Chat Completions at the respective fixed Groq, DeepSeek and Gemini endpoints. The same masked per-user/platform provider credential selects both paths; TINA transcript API tokens remain separate. Room voice public web lookup may use the configured OpenAI Responses built-in web_search only after owner opt-in and an explicit spoken public search query; no transcript, private documents or voice history is included. When TINA_AGENT_REACH_URL is configured, public web/GitHub retrieval goes through the private Agent Reach worker and the selected CompletionPort generates and verifies cited claims. Empty configuration retains provider search; unsupported providers return a visible unavailable reason.

system platform  # shared infra backing the services
  service redis
  database postgres
  service object-store

system flows  # the reaction engine; owns the reaction row and its effect receipts
  module flows-engine
  module flows-defs
  module flows-steps
  module flows-schema
  module flows-timeline
  service flows-api
  service flows-worker
  data-asset flows-rows
  contract flows.v1

system foreground-application  # User-selected local application with the focused text field; receives only the transcript pasted after the explicit dictation hotkey is released.

system speech-client  # Optional host speech CLI: per-microphone KWS, bounded pre-roll and Silero VAD question capture, explicit Start/Stop and participant-only credentials. A 1200 ms post-wake continuation window retains a question after the wake's VAD endpoint; anchored ASR validation also accepts the spelling hay tina, never mid-sentence or empty questions. Opt-in run/run-file sends bounded WAV to the single-room speech coordinator; ordinary listen/file remain local. Wake is activation, not authentication. Default TTS remains Truc Ly. Room-wide polling suppresses KWS/pre-roll while busy; stale status/boot changes disarm until explicit restart; idle requires 800 ms quiet.

edges:
  meeting-api -own-> meeting-state.v1  # Meeting API owns schema validation, source coverage, leases, revisions and canonical publication for the meeting-state.v1 contract.
  agent-worker -produce-candidate-> meeting-state.v1  # Tool-less fast and reasoner workers return candidates conforming to meeting-state.v1; they do not own or publish canonical state.
  meeting-api -call-> agent-api  # Internal-secret-protected authoritative workspace voter roster, fetched outside DB transactions before reasoning proposal publication and votes; failure is closed.
  agent-api -write-> meeting-state-jobs  # Store admitted immutable source payload with TTL; raw sources never enter process environment or warm chat streams.
  agent-worker -read-> meeting-state-jobs  # Trusted tool-less worker fetches only its owner/meeting/generation-bound job payload.
  meeting-api -write-> meeting-state-requests  # Independent timer and durable checkpoints create signed fast/reason/final publication jobs.
  agent-api -read-> meeting-state-requests  # Proof and live lease admission before isolated model dispatch or constrained final publication.
  agent-worker -write-> meeting-state-results  # Source-linked provisional extraction and reasoning candidates; no canonical DB capability.
  meeting-api -read-> meeting-state-results  # Exact source/lease/revision validation followed by short locked publication and durable audit.
  agent-worker -write-> meeting-state-diagnostics  # Scrubbed elapsed-time and token-usage spans only.
  meeting-api -write-> meeting-state-diagnostics  # Validation/commit timings without source content.
  agent-api -read-> meeting-state-diagnostics  # Bounded 24-hour in-memory operator trace cache/export; loss on restart is explicit.
  bot -write-> segments-stream
  bot -write-> tc-mutable
  meeting-api -read-> segments-stream  # Producer session_uid is retained durably for recording-to-segment mapping.
  meeting-api -write-> tc-mutable
  meeting-api -write-> segments-table
  meeting-api -write-> tc-stream
  agent-api -read-> tc-stream
  gateway -read-> tc-mutable
  terminal -read-> tc-stream
  terminal -read-> out-stream
  bot -write-> recording-blob
  bot -read-write-> userdata-blob  # restore session before launch (read) + write rotated session back on clean teardown (write)
  remote-browser -write-> userdata-blob  # provisioning login uploads the confirmed signed-in session
  gateway -read-> recording-blob
  bot -call-> transcription  # audio -> first-party STT via TRANSCRIPTION_SERVICE_URL; the local CPU stack reaches STT on the main TINA Compose network
  terminal-app -call-> transcription  # authenticated composer dictation -> selected STT via /api/stt with request IDs and capture-lag metadata; Docker Desktop routes host.docker.internal to loopback FunASR
  terminal-app -read-> transcription  # verified admin-only GET /api/admin/asr-status resolves selected backend and reads content-free asr-status.v1; no audio or transcript text; browser render timings remain local
  terminal-app -call-> agent-api  # after stop, the authenticated Terminal sends only final transcript text to /api/dictation/polish; raw text remains in the composer for restore and no chat history is written
  agent-worker -call-> completion-provider  # one-shot, tool-less CompletionPort call for the final transcript using effective per-user model settings; sends text only, never audio or chat history
  agent-worker -call-> completion-provider  # on meeting end, a tool-less CompletionPort summarizes surfaced cards only; it receives no raw transcript or filesystem tools
  agent-worker -read-> workspace.v1  # validate changed entity frontmatter against workspace.v1 before committing each writable mount
  agent-worker -write-> meeting-wiki-entity  # deterministically serialize the validated summary/cards and commit only kg/entities/meeting/{id}.md
  bot -read-> bot-commands  # SUBSCRIBE acts.v1 commands
  meeting-api -write-> bm-status  # PUBLISH status
  meeting-api -write-> u-meetings  # PUBLISH per-user lifecycle and auto-retry attempt state for Terminal; Extension reads the same owner-only retry state from GET /meetings.
  meeting-api -write-> bot-commands  # PUBLISH leave/speak
  meeting-api -write-> recording-blob  # S3 PUT stitched master
  meeting-api -write-> postgres  # Persist transient pre-admission retry state atomically with lifecycle status; the single-flight auto-join loop polls due rows. Owner cancellation and retry reopen share the row lock; cancelled, deleted and superseded rows cannot trigger a fresh automatic spawn.
  meeting-api -write-> object-store
  meeting-api -req-> runtime  # POST /workloads spawn bot
  meeting-api -req-> admin-api  # GET /internal/calendar-configs discovers secret-gated ICS/Google calendar connections; decrypts Google refresh tokens for Meeting API calendar sync and owner-scoped Meet attendance lookup; sends tombstones for cleanup
  meeting-api -call-> google-meet-api  # Use the owner's Google OAuth grant to read signed-in participant IDs for the single conference matching the room code and bot admission time.
  meeting-api -call-> google-people-api  # Resolve Meet account IDs to verified emails from the corresponding Google account or profile. Meeting API can return a partial set of verified addresses and signal Flows to retry.
  meeting-api -req-> service-authority  # optional signed service-authority.v1 admit/continue decision; unset is explicit OSS allow-all, configured failure is closed
  meeting-api -req-> system-webhook  # optional signed terminal webhook.v1 delivery to a boot-frozen operator destination; customer webhook SSRF policy remains separate
  agent-api -read-> segments-stream  # XREADGROUP agent_copilot (proactive watcher)
  agent-api -req-> runtime  # POST /workloads spawn agent-worker
  agent-api -read-> out-stream  # SSE relay (/api/chat, /api/meeting/stream)
  agent-api -write-> unit-in  # POST /api/chat/approval verifies the owner and session, then XADDs a one-call decision
  agent-worker -read-> tc-stream  # copilot tails transcript
  agent-worker -write-> out-stream  # XADD turn events, MCP approval requests and resolutions, cards, and notes
  agent-worker -read-> unit-in  # chat path XREADs prompts and matching owner decisions while Codex waits for MCP approval
  mcp -req-> gateway  # every MCP tool forwards the caller's X-API-Key to the public REST surface
  gateway -req-> meeting-api  # proxy /bots /transcripts /meetings /recordings and per-calendar ICS/Google sync
  gateway -req-> agent-api  # proxy /agent/*
  gateway -req-> mcp  # proxy /mcp — POST buffered, GET relayed unbuffered (SSE stream)
  gateway -req-> admin-api  # POST /internal/validate (authz oracle), user calendar connection CRUD, and authenticated OAuth-grant storage from the Terminal callback
  gateway -read-> bm-status  # WS fan-out
  gateway -read-> u-meetings  # WS auto-subscribe
  gateway -read-> va-chat  # WS fan-out
  admin-api -write-> identity-db
  admin-api -write-> postgres
  terminal -req-> gateway  # all REST via gateway
  terminal -req-> gateway  # live WS via gateway
  dashboard -req-> gateway  # dashboard → gateway REST (hosted-compat aliases; the hosted-proven wiring)
  dashboard -req-> gateway  # dashboard → gateway /ws (live transcript view)
  slim -req-> gateway  # Python client; REST via gateway
  extension -req-> gateway  # The signed-in extension uses a TINA bearer session or an API key validated by Gateway GET /auth/me; credentials are held in extension-owned IndexedDB, and signing out of the API key clears the local credential. Authenticated Bot list and exact-row transcript reads, explicit Bot stop, and owner-scoped Meeting Knowledge in the Google Meet panel. Ask TINA reads history, submits questions and applies Wiki changes explicitly. Notes reads live transcript candidates and records explicit reviews through the same Gateway.
  extension -req-> desktop  # read-only Desktop archive listing and exact transcript snapshots; opens the saved review page
  flows-worker -write-> flows-rows
  flows-api -write-> flows-rows  # the second writer, recorded because it is real: POST /events admits a fact in the API process (flows_integrations/flows_api.py → flows.admit → INSERT INTO reaction) and the registry writes flow_version there too. The chart carried only flows-worker, so the one shared carrier in this domain read as single-writer
  flows-api -read-> flows-rows
  flows-worker -req-> agent-api  # steps reach domains only over their published HTTP surfaces (core/flows/src/flows_steps/common.py) — a domain never knows flows exists
  flows-worker -req-> gateway
  flows-worker -req-> admin-api
  native-capture -write-> desktop  # TINA Capture connects to loopback :9099, verifies a per-user HMAC challenge proof, then sends capture.v1 named PCM frames through the launcher proxy to Desktop's ephemeral loopback ingest port. Dual-source capture defaults to Speex AEC plus residual suppression: channel 999 is system audio, channel 1002 archives original mic without ASR, and channel 1000 sends derived mic to ASR. Runtime =0 overrides can disable AEC or residual suppression. Missing sample-index.v1, failed DSP initialization or unavailable reference falls back to original mic. Stop closes ingest and finalizes the existing pipeline. The local token is not the Gateway API key.
  native-capture -write-> foreground-application  # holding Fn captures microphone-only audio through the existing Desktop ASR path; on release, TINA copies the final transcript to the system clipboard and sends Command+V to the focused local application. No screen context is read.
  desktop -call-> transcription  # bounded WAV windows from Desktop to selected loopback STT via TRANSCRIPTION_SERVICE_URL; native profile uses :18001, alias custom; original VAD segment offsets return on the same transcription contract
  desktop -req-> admin-api  # Internal-secret POST /internal/transcription/resolve at new capture-session admission; optional user API key resolves personal preference, otherwise platform default. Selected STT URL/token stay inside Desktop; clients receive only safe backend metadata. Existing sessions retain their selection.
  native-capture -req-> desktop  # Loopback-only GET /transcription/config for safe next-session ASR metadata and GET /transcripts for captured-session results; no provider credentials cross to the native client.
  native-capture -call-> desktop  # After Fn dictation stops, TINA Capture sends only the final raw transcript to Desktop's loopback-only :8057 polish proxy. The proxy uses the server-held TINA_DESKTOP_API_KEY; when the Agent API or CompletionPort is unavailable the client retains and inserts raw ASR.
  desktop -call-> agent-api  # Desktop forwards final transcript text only to Gateway POST /agent/dictation/polish under the bound user's API key; audio, raw transcript and credentials are never placed in the native client request to the Agent API.
  native-capture -call-> desktop  # Live Translation sends only confirmed transcript text and a target language to the loopback Desktop translation proxy. The result is a presentation-only caption sidecar; it does not write ASR, canonical transcript, revision history or audio.
  desktop -call-> agent-api  # Desktop forwards confirmed transcript text and target language to Gateway POST /agent/dictation/translate using the server-held API key. Agent runs a tool-less CompletionPort job; the translation is not persisted.
  native-capture -read-> desktop  # Loopback-only WS /ws subscription per captured meeting (platform desktop, native_id tina-native-<uuid>) carrying transcript.v1 confirmed/pending frames for the overlay and floating subtitle window; reconnect failures never stop audio capture and are not written back.
  desktop -req-> desktop-journal  # Desktop persists source PCM once per captured frame, confirmed ASR and correction history on the local owner boundary. Owner review highlights token changes, filters changed segments and plays source clips next to proposals. Corrections atomically update revision history, current-text FTS and a metadata-only durable outbox. Speaker CAS writes append speaker-revision.v1 in the same SQLite transaction. Canonical and exact-quote candidate memory are owner projections over finalized accepted text and identities, not client-derived data.
  meeting-api -call-> alignment-worker  # Owner-triggered post-meeting MFA job sends only the verified segment WAV and its raw ASR text to a token-authenticated loopback worker; model, source hashes and word timings return to the owner-only alignment view.
  meeting-api -req-> gateway  # After a correction or word-alignment transaction commits, replay metadata-only transcript.revised events from meeting JSONB to the owner user channel and authorized meeting channel. Clients refetch exact transcript and alignment snapshots on changes/reconnect. Speaker assignments use the same transaction/outbox/channel flow with speaker-revision.v1; audio and raw ASR remain unchanged. Canonical/memory projections use the same owner-scoped durable outbox (meeting-memory-revision.v1); clients poll the memory snapshot while open and refresh transcript on revision events.
  transcript-sync -read-> desktop  # Owner-triggered GET /transcripts/{platform}/{native}/foundation after capture stops; stt-foundation.v1 contains references, not PCM.
  transcript-sync -call-> gateway  # Authenticated owner GET/PUT /transcripts/by-id/{row}/replicas/{meeting_uid}; expected_revision and immutable source history protect the meeting.data replica.
  meeting-api -call-> discord-connector  # POST/GET/DELETE /workloads on the connector's runtime.v1 surface: a Discord spawn creates one in-process voice session whose WorkloadSpec.env carries the invocation.v1 document; stop is confirmed (left, flushed, terminal lifecycle emitted).
  discord-connector -write-> segments-stream  # XADD transcription_segments with transcript.v1 segments; one named lane per speaker, session_uid = invocation.connectionId
  discord-connector -write-> tc-mutable
  discord-connector -read-> bot-commands  # SUBSCRIBE acts.v1 commands; only `leave` is served in this increment
  discord-connector -call-> transcription  # decoded per-speaker PCM -> first-party STT via the invocation's TRANSCRIPTION_SERVICE_URL
  desktop -call-> diarization-worker  # Owner-triggered post-meeting speaker analysis sends saved system audio to the token-authenticated loopback worker; bounded acoustic turns return as proposals. Authority retains raw audio/text and applies identities with revision protection.
  meeting-api -call-> diarization-worker  # Owner-triggered post-meeting speaker analysis sends saved system audio to the token-authenticated loopback worker; bounded acoustic turns return as proposals. Authority retains raw audio/text and applies identities with revision protection.
  desktop -call-> alignment-worker  # Owner-triggered post-meeting batch sends verified capture PCM16 and accepted text to the existing authenticated loopback MFA worker. Exact tokens, duration, model and source hashes are validated; revision-safe timing is a derived owner projection, never a text rewrite.
  meeting-api -write-> canonical-notes-requests  # Canonical source snapshot -> isolated tool-less CompletionPort -> meeting-row source/lease CAS -> approved derived view.
  agent-api -read-> canonical-notes-requests  # Agent API verifies the request proof and owner-scoped lease before dispatching a trusted canonical worker; untrusted event prompts cannot select this path.
  agent-worker -write-> canonical-notes-results  # Only a proof-and-lease-verified dispatch enters the canonical worker; it binds job user_id to TINA_OWNER before publishing results.
  meeting-api -read-> canonical-notes-results  # Canonical source snapshot -> isolated tool-less CompletionPort -> meeting-row source/lease CAS -> approved derived view.
  meeting-api -write-> canonical-notes-approved  # Canonical source snapshot -> isolated tool-less CompletionPort -> meeting-row source/lease CAS -> approved derived view.
  agent-api -read-> canonical-notes-approved  # Canonical source snapshot -> isolated tool-less CompletionPort -> meeting-row source/lease CAS -> approved derived view.
  agent-api -req-> meeting-api  # Owner-scoped GET meeting and canonical transcript for bounded evidence-backed Q&A across an anchor meeting and up to four explicitly selected meetings and for manual post-meeting discussion reviews. Each source is reauthorized, and there are no transcript writes. Ask Tina checks the caller's access with the exact-row transcript endpoint before reading a meeting stream. A bounded saved transcript is the fallback when Redis lacks evidence. The Agent API reports its source to the web composer over SSE. Owner-authenticated voice handoff GET rechecks policy revision, expiry and source fingerprints for each private chat turn; Terminal prepares the composer only.
  agent-api -write-> meeting-knowledge-pages  # Persist private answer/source snapshots and explicitly reviewed create-only Wiki pages; no overwrites.
  terminal -read-> meeting-knowledge-pages  # Through existing authenticated Gateway workspace proxy: related docs, bounded multi-meeting answers, source-meeting quotes/audio, freshness warnings and revision-guarded fact reviews. For Smart Search, Agent API uses a service-authenticated owner-scoped lookup of the requested transcript rows without building whole-meeting memory. It checks IDs, revisions and content hashes, rechecks sources before saving, and stores the original selection with the answer for scoped retry.
  agent-api -write-> discussion-reviews  # Manual owner request -> private read-only unit.v1 worker -> validated classification -> canonical recheck -> locked compare-and-swap report publication.
  terminal -read-> discussion-reviews  # Authenticated Gateway proxy: agenda form, exact quoted evidence, classifications and stale-state display; no client classification.
  dashboard -read-> discussion-reviews  # Dashboard adapts the same owner-only review protocol through its authenticated Gateway proxy.
  agent-worker -call-> completion-provider  # Separate operator-selected fast/reason model IDs issue tool-less structured CompletionPort calls concurrently from source-fingerprinted jobs. Input may contain finalized transcript text and bounded excerpts from user-requested, meeting-bound shared-workspace documents. Outputs are JSON-schema/source validated before Meeting API publication; no private workspace, audio, prompts or harness tools.
  agent-worker -call-> completion-provider  # Production uses one tool-less CompletionPort call per chronological window, with explicit agenda, target-window VI/EN text and earlier transcript context only; optional native JSON Schema output where supported, followed by worker/API validation and source-checked evidence. The offline scripts/benchmark_discussion_review.py invokes the same classifier with bounded two-request concurrency or retrospective batches of two/four windows. Concurrent inputs retain earlier-only isolation; batch inputs expose later targets but enforce per-target citation boundaries. Benchmarks use synthetic/frozen input, separate timing/result artifacts and an isolated local Ollama server; they bypass API publication and do not enable experiments for app requests. Records actual model identity; sends no audio or unrelated files.
  agent-api -write-> workspace-human-documents  # Authenticated explicit Markdown edit and optional selected-path local commit; owner and content preconditions are enforced in the control plane.
  bot -call-> tts-sidecar  # Existing owner-authorized Speak commands make the voice-enabled browser bot send text to TTS_SERVICE_URL/v1/audio/speech with X-API-Key. PCM is resampled by the optional sidecar to 24 kHz and played by the unchanged PulseAudio virtual microphone path; speak_stop aborts request and playback.
  speech-client -req-> speech-coordinator  # Participant-authenticated bounded WAV and turn status; no shared service secrets on clients. Authenticated speech-room.v1 occupancy polling plus epoch/revision capture fencing; all hosts pause wake dispatch during a shared turn.
  speech-coordinator -req-> gateway  # Operator-scoped meeting/Wiki APIs and correlated Speak/Stop; participant auth/me.
  speech-coordinator -req-> transcription  # Bounded consented question WAV including up to two seconds wake pre-roll; existing authenticated OpenAI-compatible STT.
  bot -req-> meeting-api  # Internal-secret-authenticated speech.v1 receipts bound to the recorded bot session.
  meeting-api -write-> speech-playback  # Meeting API alone owns the ephemeral Redis playback state.
  agent-api -write-> meeting-translation-cache  # Owner-scoped SQLite phrase cache, revision-bound attempts, live-tail observations, atomic job leases and owner service cooldown generations. HTTP access reauthorizes canonical transcript and meeting status; completion reloads source/access before publishing a result.
  terminal-app -call-> agent-api  # Authenticated English/bilingual view reads and advances the shared translation overlay; original ASR remains independent.
  extension -call-> agent-api  # TINA Viewer and the Google Meet in-call panel share the same gateway-authorized translation cache; provider secrets remain server-side.
  terminal-app -call-> asr-control  # Authenticated account-only ASR start/stop and safe resource status through Terminal proxy; private derived host key.
  asr-control -call-> admin-api  # Internal account preference CAS and aggregate enabled demand; no user list or credential projection.
  asr-control -call-> transcription  # Authenticated real audio readiness and derived-key drain fencing before owned process/container stop.
  bot -req-> voice-engine  # Bounded PCM IPC supplies per-channel Silero VAD activity/endpoint events and a separate local LiveKit ONNX activation child. The bot controller accepts acoustic evidence for a single caller and dispatches existing owner-scoped question/LLM/TTS flow; IPC carries transient participant identity, logs are content-free. Sessions load once per bot with bounded per-speaker state; busy/quiet/Stop and source discontinuities reset KWS. KWS failure disables voice with a visible reason while transcript continues; VAD overflow/error retains its existing disarm behavior without affecting transcript.
  bot -req-> meeting-api  # Meeting/session capability-authenticated preflight, bounded ASR-derived text question and content-free state. Voice reuses the existing selected ASR request; no duplicate question transcription. Optional validated KWS engine/readiness snapshots are session-bound and expire after 15 seconds; Settings services exposes them only for active owned meetings. Owner-approved name variants are revision-bound. Optional diagnostics are capability-authenticated, truncated to three prefix words, age/session-fenced and owner-visible for 30 seconds only.
  meeting-api -req-> agent-api  # Server-authenticated owner identity, current room policy and current approved sources; source fingerprints and policy rechecked after inference. One read-only lookup round (at most two calls) searches recent transcript, the full authorized transcript snapshot, or explicitly shared documents. Per-room opt-ins separately permit isolated general-knowledge and explicit public-web question modes; every result rechecks the policy revision.
  meeting-api -write-> meeting-voice-state  # Single writer: bounded turn reservation, revision and cancellation state. Redis Stop fences and room lock release are independent of durable reply-history availability; storage failure cannot leave a stopped turn blocking a new question.
  meeting-api -write-> meeting-voice-replies  # Persist verified text and playback receipts independently of ASR transcript rows.
  meeting-voice-replies -read-> terminal  # Owner-scoped voice assistant history rendered as TINA reply cards with playback state. Collapsed source evidence loads fresh owner-authorized quotes on demand and removes them on revalidation failure; links retain meeting and reply identity.
  meeting-voice-replies -read-> extension  # Owner-scoped history polled independently from transcript snapshots; account/meeting abort fences prevent stale replies. Collapsed source evidence loads fresh owner-authorized quotes on demand and removes them on revalidation failure; links retain meeting and reply identity.
  admin-api -write-> voice-account-defaults  # Row-locked authenticated self-serve voice preference; no ASR or sharing changes.
  voice-account-defaults -read-> meeting-api  # Reuse existing internal bot-context to resolve new manual Google Meet voice capability.
  terminal -invoke-> tts-sidecar  # Authenticated readiness and fixed preview: server-held TTS credentials; bounded WAV returned only to the account browser, no meeting command.
  bot -req-> livekit-agent  # Selected pilot only: meeting/session capability, revision, request UUID and hashed transport speaker key. Confirmed question in, bounded answer metadata and PCM out. Stop cancels the matching request. Bot owns actual microphone receipts. The fixed source-free acknowledgment stays on direct prewarmed local TTS so it does not wait behind pending LLM generation. With TINA_LIVEKIT_AUDIO=1, the same private worker accepts signed session-bound windowed STT and per-channel NS audio for both voice and transcript. Credentials stay in handshake/Authorization headers; no query strings or public tracks. Continuous STT transmits each accepted channel-turn frame once and references overlapping windows with sample checksums; results are provisional until the existing bot confirmation policy accepts them. Source/turn/session isolation and the same HTTP fallback apply. Optional VAD observation sends filtered PCM/state and numeric source-end/ASR-tail candidates to the same private service. Old-generation replies are ignored; diagnostics contain only bounded numeric/boolean comparisons. No observer reply controls the primary turn. The noise bridge returns DTLN or WebRTC NS output for the same accepted source frames before KWS/Silero/STT; exactly one engine is selected per connection and filters never alter canonical text directly. Idle noise connections revalidate session/noise policy every 15 seconds. Transient failures preserve exact-once raw fallback and retry on valid audio after five seconds; disabled filters stay off and retired-generation replies are ignored. Transient configuration/ASR probe failures may rearm bot workers on a healthy poll only after confirmed local stop, receipt and core release. Manual playback, native construction/control failures and pre-existing safety errors remain fenced; retired workers cannot rearm a new generation.
  livekit-agent -req-> meeting-api  # Revalidate active meeting, engine and owner policy before every context/plan/lookup/final operation. Context reserves the original room turn, LangGraph API tools retrieve only approved transcript/linked Wiki sources (web requires the exact explicit public query and owner opt-in), and finalization matches heard context and executed tool queries before source verification. Stop and policy/session changes fence late tools/results. No full owner credential or direct workspace access. The internal endpoint is http://meeting-api:8080, matching the gateway; readiness checks that API as well as the LiveKit server. Audio-only capabilities authorize the latest active transcribing session before/after ASR and periodically during filtering; they grant no answer-source policy. Identified task requests reserve a text-only Pipecat flow turn; flow_plan/flow_apply use the same live lease and cached proposal. The worker cannot submit task state or approve a draft. Decision flow_plan/apply use the same caller/lease fences; unknown speakers cannot fall back to unchecked decision drafting. Paused/error decision fields can transfer through the existing owner-only chat handoff.
  meeting-api -req-> livekit-agent  # Optional ready probe; unavailable pilot disarms voice without stopping ASR. Only bridge-capable bots can select this path.
  livekit-agent -req-> tts-sidecar  # Bounded text to existing shared local VieNeu-TTS; PCM16 mono 24 kHz. Shared TTS token stays inside the worker; bot uses only its scoped capability for pilot I/O. Each synthesis uses the current TINA-authorized signed speech profile; caller profile fields cannot select another owner voice/glossary.
  livekit-agent -req-> livekit-server  # Agent joins only its named per-meeting room, without publish/subscribe/data grants. SDK RoomIO inputs/outputs and session hosting are disabled in this custom-I/O pilot; no raw meeting audio or private transcripts are published.
  agent-worker -call-> agent-reach  # Explicit voice public query or granted interactive read-only MCP tool; no room transcript/history/model keys are sent.
  agent-reach -call-> public-content-providers  # Public requests to fixed hosted Exa/Jina or anonymous GitHub REST endpoints; no private credentials or workspace access.
  livekit-agent -call-> transcription  # Signed session-bound audio capability pins the existing selected ASR endpoint/model/token. Standalone SDK STT forwards bounded WAV windows and original response offsets/timings for both transcript and voice. No LLM invocation or canonical writes on continuous audio.
  flows-worker -call-> mail-relay  # Individual post-meeting thank-you emails via the notify port; Google Meet recipients are resolved actual attendees, while other providers retain invite-based recipients.
  bot, agent-worker deployed-in runtime
  gateway, meeting-api, agent-api, admin-api, runtime, redis, postgres, object-store, transcription, asr-control deployed-in deploy
  flows-api, flows-worker deployed-in deploy

flows:
  live-transcript-flow: bot-writes-segments-stream -> collector-reads-segments -> collector-writes-tc -> aw-tcnative
  discord-transcript-flow: ma-discord-connector -> dc-stt -> dc-writes-segments-stream -> collector-reads-segments -> collector-writes-tc
  native-live-translation-flow: native-capture-desktop -> native-capture-desktop-live -> native-capture-live-translation -> desktop-live-translation
  dispatch-flow: aa-runtime -> workers-deployed -> aw-unitout -> aa-unitout
  meeting-wiki-flow: agent-worker-meeting-summary-completion -> agent-worker-validates-workspace-entity -> agent-worker-writes-meeting-entity
  post-meeting-email-flow: flows-worker-calls-agent-api -> flows-worker-calls-gateway -> flows-worker-sends-followup-mail -> flows-worker-writes-rows
