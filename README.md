# TestAgent (BYOK & Local Open-Source VS Code Extension)

A read-only VS Code extension that audits AI-generated code, runs your test suite, and publishes findings directly to the **Problems panel** and sidebar **without modifying or editing any files**.

Users can run **Audit Last Changes / Full Repo Scan** with **zero AI calls**, **Bring Your Own Key (BYOK)** (Google Gemini or any OpenAI-compatible API), or fall back to a **local open-source model** via Ollama / LM Studio.

## Capabilities

- **One-Click "Audit Last Changes" & Problems Panel Diagnostics:** Audits uncommitted changes (or `HEAD~1..HEAD`) deterministically, highlights issues in the VS Code Problems panel, and exports **SARIF 2.1.0** reports (`TestAgent: Export Last Audit as SARIF`).
- **AST-Powered AI-Code Detectors (`audit_ai_slop`):**
  - Uses the **TypeScript Compiler API** for JS/TS and Python's built-in **`ast` module** (invoked in `-I` isolated mode via `stdin` from a temp directory with a 5s timeout — never importing or executing workspace Python code) to detect test tampering across JS/TS/Python/Go/Rust, vacuous tests, hallucinated dependencies (with monorepo, `workspace:*`, `@types/*`, Vite/jsconfig alias, and Python import-name awareness), stubs, swallowed errors, redacted secrets, lockfile/whitespace scope creep, `tests_not_updated`, and low-confidence claim-vs-diff heuristics.
  - Reports partial scans explicitly if a large repository exceeds the 1500-file walk cap.
  - **Optional Registry Check (`verifyRegistry: true`):** Strictly **opt-in** (disabled by default) because enabling it sends missing dependency names to public npm/PyPI registries; results are cached in memory, offline-safe, and respect `.npmrc` private registries and `@scope` packages.
- **Suppression & Baselines:**
  - Create a `.testagentignore` file in your repo root (supports path prefixes and `rule:<category>` entries).
  - Add inline `// testagent-ignore <rule> -- <reason>` or `# testagent-ignore <rule> -- <reason>` comments (high-severity rules require an explicit `-- reason` or they will not be suppressed).
  - Configure `multiAgentCoder.disabledRules` in VS Code Settings. Suppressed counts are always shown in the audit summary.
- **Run Tests & Diagnose Failures** (`detect_test_runner`, `run_tests`, `run_command`): Auto-detects npm/vitest/jest, Playwright, pytest, cargo, go, Maven, Gradle, .NET, Ruby, PHP, and monorepos.
- **Changed-Code Diff Coverage (`check_diff_coverage`):** Intersects `git diff` hunks with LCOV / Istanbul coverage reports to highlight exact uncovered lines, branches, and functions in newly changed code (plus coverage regression vs base).
- **Flaky Test Detector (`detect_flaky_tests`):** Re-runs tests repeatedly to surface intermittent failures, failure rates, order-dependent failures, and static timing/randomness smells.
- **Diff-Scoped Mutation Testing (`run_mutation_test`):** Integrates Stryker (JS/TS) and `mutmut` (Python, run inside an isolated temp copy) strictly on changed files to catch weak tests where mutants survive.
- **Security Architecture & Prompt-Injection Warnings:**
  - Read-only toolset (no file-edit or commit tools exposed to TestAgent) plus explicit human approval for `run_command` (never auto-approved by file contents).
  - Includes pattern-based prompt-injection **detection and warning** on inspected files and test output (a helpful signal alongside the architectural read-only and approval boundaries).

## AI Providers (BYOK + Local Fallback)

1. **`auto` (Default):** Uses your Gemini or OpenAI-compatible API key if configured; otherwise automatically falls back to a local Ollama server at `http://localhost:11434/v1`.
2. **`gemini` (BYOK):** Uses your own Google Gemini API key (stored in VS Code `SecretStorage` or `GEMINI_API_KEY`).
3. **`ollama` (Local Open-Source):** Runs completely locally with no API key (e.g., `ollama run qwen2.5-coder:7b`).
4. **`openai_compatible` (BYOK / Local):** Works with OpenAI, Groq, OpenRouter, LM Studio, or vLLM via `multiAgentCoder.openAiBaseUrl` and `multiAgentCoder.openAiModel`.

## Quick Start (Development)

1. Open `c:\Users\vivek\Desktop\Agents` in VS Code.
2. Press **`F5`** (uses `.vscode/launch.json`) to launch an Extension Development Host window.
3. Open your target project folder, click **TestAgent** in the left Activity Bar, and try **Audit Last Changes** or **Full Repo Scan**.

## Packaging for Sharing (`.vsix`)

```bash
npm run compile
npx @vscode/vsce package
```

## Development & Tests

```bash
npm install
npm run compile
npm test
```
