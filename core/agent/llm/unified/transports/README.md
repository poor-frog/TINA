# llm/unified/transports — Thin Streaming Wire Adapters

Five minimal streaming tool-calling wire drivers sharing one `StreamingToolTransport` protocol:

- **`openai_responses.py`** — OpenAI Responses API SSE (OpenAI API key, ChatGPT Plan OAuth).
- **`openai_compat.py`** — OpenAI Chat Completions SSE (Groq, DeepSeek, OpenRouter, Ollama, Custom).
- **`anthropic.py`** — Anthropic Messages API SSE (Anthropic API, DeepSeek Anthropic).
- **`gemini.py`** — Native Google Gemini v1beta `:streamGenerateContent?alt=sse` (preserving `thoughtSignature`).
- **`bedrock.py`** — AWS Bedrock `converse_stream` over `boto3` (Amazon Nova Lite, Bedrock Claude + `cachePoint`).

All HTTP transports use `llm/http_client.py` (validated `HTTPS_PROXY`, `trust_env=False`, redirects
disabled, product `User-Agent`, secret redaction, and bounded retry/backoff on transient 429/5xx).
