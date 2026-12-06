# TestAgent (Gemini Test & Diagnostics VS Code Extension)

A read-only VS Code extension powered by the **Google Gemini API** (`@google/genai`) that runs your test suite, diagnoses failures, and reports all existing issues in your codebase **without modifying or editing any files**.

## Capabilities

- **Run Tests & Diagnose Failures** (`detect_test_runner`, `run_tests`, `run_command`): Auto-detects `npm test`, `vitest`, `jest`, `pytest`, `cargo test`, and `go test`, executes tests after approval, and extracts failure highlights.
- **Read-Only Codebase Inspection** (`list_files`, `read_file`, `search_text`): Inspects failing tests and source files safely inside the open workspace to pinpoint root causes and line numbers.
- **Read-Only Git Inspection** (`git_status`, `git_diff`, `git_log`): Reviews uncommitted changes and recent commits alongside test results.
- **Parallel Audit Subagents** (`spawn_subagents`): Spawns read-only subagents concurrently to audit multiple modules or test failures in parallel.

## Quick Start

1. Open `c:\Users\vivek\Desktop\Agents` in VS Code.
2. Press **`F5`** (uses `.vscode/launch.json`) to launch an Extension Development Host window.
3. Open your target project folder in that new window.
4. Click the **TestAgent** icon in the left Activity Bar.
5. Click **API Key** (or run `TestAgent: Set Gemini API Key` from the Command Palette) and paste your Google Gemini API key (stored in VS Code `SecretStorage`, or set `GEMINI_API_KEY`).

## Commands & Settings

- `TestAgent: Open Agent Chat`
- `TestAgent: Set Gemini API Key`
- `TestAgent: Run Tests & Report Issues`
- `TestAgent: Check Git Status & Diff`

Settings under `multiAgentCoder.*`:
- `multiAgentCoder.model` (default: `gemini-3.5-flash-lite`)
- `multiAgentCoder.subagentModel` (default: `gemini-3.5-flash-lite`)
- `multiAgentCoder.maxParallelSubagents` (default: `4`)
- `multiAgentCoder.autoApproveTests` (default: `false`)

## Development & Tests

```bash
npm install
npm run compile
npm test
```
