# TestAgent (BYOK & Local Open-Source VS Code Extension)

A read-only VS Code extension that runs your test suite, diagnoses failures, and reports all existing issues in your codebase **without modifying or editing any files**.

Users can **Bring Your Own Key (BYOK)** (Google Gemini or any OpenAI-compatible API) or fall back to a **local open-source model** via Ollama / LM Studio with zero API keys and zero rate limits.

## Capabilities

- **Run Tests & Diagnose Failures** (`detect_test_runner`, `run_tests`, `run_command`): Auto-detects `npm test`, `vitest`, `jest`, `pytest`, `cargo test`, and `go test`, executes tests after approval, and extracts failure highlights.
- **Read-Only Codebase Inspection** (`list_files`, `read_file`, `search_text`): Inspects failing tests and source files safely inside the open workspace to pinpoint root causes and line numbers.
- **Read-Only Git Inspection** (`git_status`, `git_diff`, `git_log`): Reviews uncommitted changes and recent commits alongside test results.
- **Parallel Audit Subagents** (`spawn_subagents`): Spawns read-only subagents concurrently to audit multiple modules or test failures in parallel.

## AI Providers (BYOK + Local Fallback)

1. **`auto` (Default):** Uses your Gemini or OpenAI-compatible API key if configured; otherwise automatically falls back to a local Ollama server at `http://localhost:11434/v1`.
2. **`gemini` (BYOK):** Uses your own Google Gemini API key (stored in VS Code `SecretStorage` or `GEMINI_API_KEY`).
3. **`ollama` (Local Open-Source):** Runs completely locally with no API key (e.g., `ollama run qwen2.5-coder:7b`).
4. **`openai_compatible` (BYOK / Local):** Works with OpenAI, Groq, OpenRouter, LM Studio, or vLLM via `multiAgentCoder.openAiBaseUrl` and `multiAgentCoder.openAiModel`.

## Quick Start (Development)

1. Open `c:\Users\vivek\Desktop\Agents` in VS Code.
2. Press **`F5`** (uses `.vscode/launch.json`) to launch an Extension Development Host window.
3. Open your target project folder in that new window.
4. Click the **TestAgent** icon in the left Activity Bar.
5. Either click **API Key** to paste your own key, or start Ollama locally (`ollama run qwen2.5-coder:7b`).

## Packaging for Sharing (`.vsix`)

To share or install the extension in VS Code without running from source:

```bash
npm run compile
npx @vscode/vsce package
```

Then install the generated `.vsix` file in VS Code via **Extensions -> `...` -> Install from VSIX...**.

## Development & Tests

```bash
npm install
npm run compile
npm test
```
