# Coding Agents (Gemini Multi-Agent VS Code Extension)

A VS Code extension powered by the **Google Gemini API** (`@google/genai`) that gives you an interactive sidebar coding agent capable of:

- **Exploring & editing your workspace** (`list_files`, `read_file`, `search_text`, `write_file`, `edit_file`) with strict workspace-root path sandboxing.
- **Running tests & debugging errors** (`detect_test_runner`, `run_tests`, `run_command`) with automatic failure-line highlighting and iterative fix-and-verify loops.
- **Managing Git** (`git_status`, `git_diff`, `git_log`, `git_branch`, `git_commit`) with human-in-the-loop approval before mutating history.
- **Spawning parallel subagents** (`spawn_subagents`) for concurrent exploration, reviews, or isolated edits (`git_worktree` mode creates temporary per-worker Git worktrees so parallel writers don't collide).

## Quick Start

1. Open `c:\Users\vivek\Desktop\Agents` in VS Code.
2. Press **`F5`** (uses `.vscode/launch.json` -> **Run Coding Agents Extension**) to launch an Extension Development Host window.
3. Open a project folder in the Extension Development Host window.
4. Click the **Coding Agents** robot icon in the left Activity Bar.
5. Click **API Key** (or run `Coding Agents: Set Gemini API Key` from the Command Palette) and paste your Google Gemini API key (stored securely in VS Code `SecretStorage`, or set `GEMINI_API_KEY` in your environment).

## Commands & Settings

- `Coding Agents: Open Agent Chat`
- `Coding Agents: Set Gemini API Key`
- `Coding Agents: Run & Debug Tests`
- `Coding Agents: Git Status & Commit`

Settings under `multiAgentCoder.*`:
- `multiAgentCoder.model` (default: `gemini-3.5-flash-lite`)
- `multiAgentCoder.subagentModel` (default: `gemini-3.5-flash-lite`)
- `multiAgentCoder.maxParallelSubagents` (default: `4`)
- `multiAgentCoder.autoApproveWrites` (default: `false`)
- `multiAgentCoder.autoApproveTests` (default: `false`)

## Development & Tests

```bash
npm install
npm run compile
npm test
```
