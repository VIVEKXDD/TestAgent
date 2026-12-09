import { renderMarkdownToHtml } from './markdownRenderer.js';

export function getWebviewHtml(nonce: string, cspSource: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Coding Agents</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 0;
      font-family: var(--vscode-font-family);
      font-size: var(--vscode-font-size);
      color: var(--vscode-foreground);
      background: var(--vscode-sideBar-background);
      display: flex;
      flex-direction: column;
      height: 100vh;
    }
    .toolbar {
      padding: 8px 10px;
      border-bottom: 1px solid var(--vscode-panel-border);
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      align-items: center;
      justify-content: space-between;
    }
    .toolbar-left {
      display: flex;
      align-items: center;
      gap: 6px;
      font-size: 11px;
      opacity: 0.9;
    }
    .dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: var(--vscode-testing-iconPassed);
      display: inline-block;
    }
    .dot.missing { background: var(--vscode-testing-iconFailed); }
    .dot.busy { background: var(--vscode-progressBar-background); }
    .btn-row {
      display: flex;
      flex-wrap: wrap;
      gap: 4px;
      padding: 6px 10px;
      border-bottom: 1px solid var(--vscode-panel-border);
    }
    .toolbar-actions {
      display: flex;
      gap: 4px;
      align-items: center;
    }
    select {
      background: var(--vscode-dropdown-background);
      color: var(--vscode-dropdown-foreground);
      border: 1px solid var(--vscode-dropdown-border);
      border-radius: 4px;
      padding: 3px 6px;
      font-size: 11px;
    }
    button {
      background: var(--vscode-button-secondaryBackground);
      color: var(--vscode-button-secondaryForeground);
      border: 1px solid transparent;
      border-radius: 4px;
      padding: 4px 8px;
      font-size: 11px;
      cursor: pointer;
    }
    button:hover { background: var(--vscode-button-secondaryHoverBackground); }
    button.primary {
      background: var(--vscode-button-background);
      color: var(--vscode-button-foreground);
    }
    button.primary:hover { background: var(--vscode-button-hoverBackground); }
    button.danger {
      background: var(--vscode-inputValidation-errorBackground);
      border-color: var(--vscode-inputValidation-errorBorder);
      color: var(--vscode-foreground);
    }
    .subagents {
      display: none;
      padding: 8px 10px;
      border-bottom: 1px solid var(--vscode-panel-border);
      background: var(--vscode-editorWidget-background);
      font-size: 11px;
    }
    .subagents.visible { display: block; }
    .subagents-title {
      font-weight: 600;
      margin-bottom: 6px;
    }
    .subagent-item {
      padding: 4px 6px;
      margin-bottom: 4px;
      border-radius: 4px;
      background: var(--vscode-sideBarSectionHeader-background);
      display: flex;
      justify-content: space-between;
      gap: 8px;
    }
    .badge {
      font-size: 10px;
      padding: 1px 6px;
      border-radius: 10px;
      background: var(--vscode-badge-background);
      color: var(--vscode-badge-foreground);
      white-space: nowrap;
      align-self: center;
    }
    .score-banner {
      display: none;
      margin: 6px 10px 2px;
      padding: 8px 10px;
      border: 1px solid var(--vscode-panel-border);
      border-radius: 6px;
      background: var(--vscode-editorWidget-background);
      font-size: 11px;
      flex-direction: column;
      gap: 6px;
    }
    .score-banner.visible { display: flex; }
    .score-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: nowrap;
    }
    .score-metrics {
      display: flex;
      flex-direction: column;
      gap: 1px;
      min-width: 0;
    }
    .score-main {
      font-size: 12px;
      font-weight: 600;
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
    }
    .score-sub {
      font-size: 10px;
      opacity: 0.72;
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
    }
    .score-pill {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      font-weight: 600;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 10.5px;
      white-space: nowrap;
      flex-shrink: 0;
      letter-spacing: 0.01em;
    }
    .pill-dot {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: currentColor;
      flex-shrink: 0;
    }
    .score-pill.good {
      background: rgba(63, 185, 80, 0.14);
      border: 1px solid rgba(63, 185, 80, 0.38);
      color: #56d364;
    }
    .score-pill.warn {
      background: rgba(210, 153, 34, 0.15);
      border: 1px solid rgba(210, 153, 34, 0.42);
      color: #e3b341;
    }
    .score-pill.bad {
      background: rgba(248, 81, 73, 0.12);
      border: 1px solid rgba(255, 123, 114, 0.36);
      color: #ff8b82;
    }
    .score-bar-track {
      width: 100%;
      height: 4px;
      border-radius: 999px;
      background: rgba(127, 127, 127, 0.2);
      overflow: hidden;
    }
    .score-bar-fill {
      height: 100%;
      width: 0%;
      border-radius: 999px;
      transition: width 0.3s ease;
    }
    .score-bar-fill.good { background: linear-gradient(90deg, #2ea043, #56d364); }
    .score-bar-fill.warn { background: linear-gradient(90deg, #d29922, #e3b341); }
    .score-bar-fill.bad { background: linear-gradient(90deg, #f85149, #ff8b82); }
    .messages {
      flex: 1;
      overflow-y: auto;
      padding: 10px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .msg {
      padding: 8px 10px;
      border-radius: 6px;
      line-height: 1.5;
      word-break: break-word;
    }
    .msg.user, .msg.tool, .msg.error {
      white-space: pre-wrap;
    }
    .msg.user {
      background: var(--vscode-input-background);
      border: 1px solid var(--vscode-input-border);
      align-self: flex-end;
      max-width: 92%;
    }
    .msg.assistant {
      background: var(--vscode-editor-background);
      border: 1px solid var(--vscode-panel-border);
      padding: 10px 12px;
      position: relative;
    }
    .msg-actions {
      display: flex;
      justify-content: flex-end;
      margin-top: 8px;
      padding-top: 6px;
      border-top: 1px solid var(--vscode-panel-border);
    }
    .copy-btn {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      background: transparent;
      color: var(--vscode-descriptionForeground, var(--vscode-foreground));
      border: 1px solid transparent;
      border-radius: 4px;
      padding: 2px 6px;
      font-size: 11px;
      cursor: pointer;
      opacity: 0.78;
    }
    .copy-btn:hover {
      opacity: 1;
      background: var(--vscode-toolbar-hoverBackground, rgba(127, 127, 127, 0.16));
    }
    .copy-btn.copied {
      opacity: 1;
      color: var(--vscode-testing-iconPassed);
    }
    .msg.assistant pre.md-pre {
      position: relative;
    }
    .pre-copy-btn {
      position: absolute;
      top: 4px;
      right: 4px;
      background: var(--vscode-editor-background);
      border: 1px solid var(--vscode-panel-border);
    }
    .msg.assistant h2, .msg.assistant h3, .msg.assistant h4, .msg.assistant h5 {
      margin: 10px 0 6px;
      font-weight: 600;
      color: var(--vscode-foreground);
      border-bottom: 1px solid var(--vscode-panel-border);
      padding-bottom: 3px;
    }
    .msg.assistant h2:first-child, .msg.assistant h3:first-child, .msg.assistant h4:first-child, .msg.assistant p:first-child {
      margin-top: 0;
    }
    .msg.assistant p {
      margin: 6px 0;
    }
    .msg.assistant ul, .msg.assistant ol {
      margin: 4px 0 8px;
      padding-left: 18px;
    }
    .msg.assistant li {
      margin: 3px 0;
    }
    .msg.assistant code {
      font-family: var(--vscode-editor-font-family);
      font-size: 0.92em;
      padding: 1px 5px;
      border-radius: 4px;
      background: var(--vscode-textCodeBlock-background, rgba(127, 127, 127, 0.18));
    }
    .msg.assistant pre.md-pre {
      margin: 8px 0;
      padding: 8px 10px;
      border-radius: 5px;
      overflow-x: auto;
      background: var(--vscode-textCodeBlock-background, rgba(127, 127, 127, 0.15));
      border: 1px solid var(--vscode-panel-border);
    }
    .msg.assistant pre.md-pre code {
      padding: 0;
      background: transparent;
    }
    .msg.assistant blockquote {
      margin: 6px 0;
      padding: 4px 10px;
      border-left: 3px solid var(--vscode-textLink-foreground);
      opacity: 0.9;
    }
    .msg.assistant hr {
      border: none;
      border-top: 1px solid var(--vscode-panel-border);
      margin: 10px 0;
    }
    .msg.assistant a {
      color: var(--vscode-textLink-foreground);
      text-decoration: none;
    }
    .msg.assistant a:hover {
      text-decoration: underline;
    }
    .msg a.file-link {
      display: inline-flex;
      align-items: baseline;
      gap: 2px;
      white-space: nowrap;
      cursor: pointer;
      padding: 0 5px;
      border-radius: 4px;
      background: var(--vscode-textCodeBlock-background, rgba(127, 127, 127, 0.16));
      border: 1px solid var(--vscode-panel-border);
      color: var(--vscode-textLink-foreground);
      font-family: var(--vscode-editor-font-family);
      font-size: 0.92em;
      text-decoration: none;
    }
    .msg a.file-link:hover {
      border-color: var(--vscode-textLink-foreground);
      text-decoration: none;
    }
    .msg a.file-link .file-name {
      font-weight: 600;
    }
    .msg a.file-link .file-line {
      opacity: 0.85;
      font-size: 0.9em;
    }
    .msg.tool {
      font-family: var(--vscode-editor-font-family);
      font-size: 11px;
      padding: 5px 8px;
      opacity: 0.85;
      border-left: 3px solid var(--vscode-textLink-foreground);
      background: var(--vscode-editorWidget-background);
    }
    .msg.error {
      border-left: 3px solid var(--vscode-testing-iconFailed);
      background: var(--vscode-inputValidation-errorBackground);
    }
    .approval {
      display: none;
      margin: 0 10px 8px;
      padding: 8px 10px;
      border-radius: 6px;
      border: 1px solid var(--vscode-inputValidation-warningBorder);
      background: var(--vscode-inputValidation-warningBackground);
    }
    .approval.visible { display: block; }
    .approval-title { font-weight: 600; margin-bottom: 4px; }
    .approval pre {
      margin: 6px 0;
      padding: 6px;
      max-height: 120px;
      overflow: auto;
      font-size: 11px;
      background: var(--vscode-editor-background);
      border-radius: 4px;
      white-space: pre-wrap;
    }
    .approval-actions { display: flex; gap: 6px; margin-top: 6px; }
    .composer {
      padding: 8px 10px;
      border-top: 1px solid var(--vscode-panel-border);
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    textarea {
      width: 100%;
      min-height: 60px;
      max-height: 160px;
      resize: vertical;
      background: var(--vscode-input-background);
      color: var(--vscode-input-foreground);
      border: 1px solid var(--vscode-input-border);
      border-radius: 4px;
      padding: 6px 8px;
      font-family: var(--vscode-font-family);
      font-size: var(--vscode-font-size);
    }
    .composer-footer {
      display: flex;
      justify-content: space-between;
      align-items: center;
    }
    .hint { font-size: 10px; opacity: 0.7; }
  </style>
</head>
<body>
  <div class="toolbar">
    <div class="toolbar-left">
      <span id="statusDot" class="dot"></span>
      <span id="statusText">Checking AI provider...</span>
    </div>
    <div class="toolbar-actions">
      <select id="providerSelect" title="AI Provider (BYOK or Local Open-Source Fallback)">
        <option value="auto">Auto</option>
        <option value="gemini">Gemini</option>
        <option value="ollama">Local (Ollama)</option>
        <option value="openai_compatible">OpenAI-Compat</option>
      </select>
      <button id="apiKeyBtn" title="Set API Key (BYOK)">API Key</button>
      <button id="newChatBtn" title="Reset conversation">New Chat</button>
    </div>
  </div>

  <div class="btn-row">
    <button id="quickLastChangesBtn" title="Zero-AI audit of uncommitted changes or last commit (updates Problems panel & 0-10 score)">Audit Last Changes</button>
    <button id="quickLocalScanBtn" title="Zero-AI deterministic scan across the full repository">Full Repo Scan</button>
    <button id="quickTestsBtn" title="Run project test suite & typecheck/lint and diagnose failures">Run &amp; Report Tests</button>
    <button id="quickParallelBtn" title="Spawn parallel AI subagents to audit logic bugs and missing edge-case tests">Deep Parallel Audit</button>
  </div>

  <div id="scoreBanner" class="score-banner">
    <div class="score-top">
      <div class="score-metrics">
        <span class="score-main">Sloppiness <span id="scoreNum">--</span>/10</span>
        <span class="score-sub" id="cleanText">Cleanliness --/10</span>
      </div>
      <span id="scorePill" class="score-pill good"><span class="pill-dot"></span><span id="scorePillLabel">--</span></span>
    </div>
    <div class="score-bar-track">
      <div id="scoreBarFill" class="score-bar-fill good"></div>
    </div>
  </div>

  <div id="subagentsPanel" class="subagents">
    <div class="subagents-title">Parallel Audit Subagents</div>
    <div id="subagentsList"></div>
  </div>

  <div id="messages" class="messages">
    <div class="msg assistant">Ready. I am TestAgent (read-only): bring your own API key (Gemini / OpenAI-compatible) or run a local open-source model with Ollama, and ask me to run tests and report issues without modifying your files.</div>
  </div>

  <div id="approvalCard" class="approval">
    <div id="approvalTitle" class="approval-title"></div>
    <div id="approvalSummary"></div>
    <pre id="approvalDetails"></pre>
    <div class="approval-actions">
      <button id="approveBtn" class="primary">Approve</button>
      <button id="denyBtn" class="danger">Deny</button>
    </div>
  </div>

  <div class="composer">
    <textarea id="promptInput" placeholder="Ask your coding agent... (Enter to send, Shift+Enter for newline)"></textarea>
    <div class="composer-footer">
      <span class="hint">TestAgent (Read-Only)</span>
      <div>
        <button id="stopBtn" class="danger" style="display:none;">Stop</button>
        <button id="sendBtn" class="primary">Send</button>
      </div>
    </div>
  </div>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const messagesEl = document.getElementById('messages');
    const promptInput = document.getElementById('promptInput');
    const sendBtn = document.getElementById('sendBtn');
    const stopBtn = document.getElementById('stopBtn');
    const statusDot = document.getElementById('statusDot');
    const statusText = document.getElementById('statusText');
    const providerSelect = document.getElementById('providerSelect');
    const scoreBanner = document.getElementById('scoreBanner');
    const scoreNum = document.getElementById('scoreNum');
    const cleanText = document.getElementById('cleanText');
    const scorePill = document.getElementById('scorePill');
    const scorePillLabel = document.getElementById('scorePillLabel');
    const scoreBarFill = document.getElementById('scoreBarFill');
    const subagentsPanel = document.getElementById('subagentsPanel');
    const subagentsList = document.getElementById('subagentsList');
    const approvalCard = document.getElementById('approvalCard');
    const approvalTitle = document.getElementById('approvalTitle');
    const approvalSummary = document.getElementById('approvalSummary');
    const approvalDetails = document.getElementById('approvalDetails');
    let pendingApprovalId = null;

    ${renderMarkdownToHtml.toString()}

    const COPY_ICON_SVG = '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5"></rect><path d="M10.5 5.5V3.5A1.5 1.5 0 0 0 9 2H3.5A1.5 1.5 0 0 0 2 3.5V9a1.5 1.5 0 0 0 1.5 1.5h2"></path></svg>';
    const CHECK_ICON_SVG = '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 8.5L6.5 11.5L12.5 4.5"></path></svg>';

    function copyToClipboard(text) {
      vscode.postMessage({ type: 'copyText', text: text });
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).catch(() => {});
      }
    }

    function createCopyButton(getText, extraClass) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'copy-btn' + (extraClass ? ' ' + extraClass : '');
      btn.title = 'Copy response';
      btn.setAttribute('aria-label', 'Copy to clipboard');
      btn.innerHTML = COPY_ICON_SVG;
      let resetTimer = null;
      btn.addEventListener('click', () => {
        copyToClipboard(getText());
        btn.classList.add('copied');
        btn.innerHTML = CHECK_ICON_SVG + '<span>Copied</span>';
        if (resetTimer) clearTimeout(resetTimer);
        resetTimer = setTimeout(() => {
          btn.classList.remove('copied');
          btn.innerHTML = COPY_ICON_SVG;
        }, 1500);
      });
      return btn;
    }

    function attachCopyControls(container, rawText) {
      const preBlocks = container.querySelectorAll('pre.md-pre');
      for (const pre of preBlocks) {
        const codeEl = pre.querySelector('code');
        const snippet = codeEl ? codeEl.textContent : pre.textContent;
        pre.appendChild(createCopyButton(() => snippet || '', 'pre-copy-btn'));
      }
      const actions = document.createElement('div');
      actions.className = 'msg-actions';
      actions.appendChild(createCopyButton(() => rawText, ''));
      container.appendChild(actions);
    }

    const initialWelcome = messagesEl.querySelector('.msg.assistant');
    if (initialWelcome) {
      attachCopyControls(initialWelcome, initialWelcome.textContent || '');
    }

    function appendMessage(kind, text) {
      const div = document.createElement('div');
      div.className = 'msg ' + kind;
      if (kind === 'assistant') {
        div.innerHTML = renderMarkdownToHtml(text);
        attachCopyControls(div, text);
      } else {
        div.innerHTML = renderMarkdownToHtml(text, { inlineOnly: true });
      }
      messagesEl.appendChild(div);
      messagesEl.scrollTop = messagesEl.scrollHeight;
    }

    function setBusy(busy) {
      sendBtn.disabled = busy;
      stopBtn.style.display = busy ? 'inline-block' : 'none';
      if (busy) {
        statusDot.className = 'dot busy';
      }
    }

    function sendPrompt(text) {
      const clean = text.trim();
      if (!clean) return;
      appendMessage('user', clean);
      promptInput.value = '';
      setBusy(true);
      vscode.postMessage({ type: 'sendPrompt', text: clean });
    }

    messagesEl.addEventListener('click', (e) => {
      const target = e.target && e.target.closest ? e.target.closest('a.file-link') : null;
      if (!target) return;
      e.preventDefault();
      vscode.postMessage({
        type: 'openFileLocation',
        file: target.dataset.file || '',
        line: Number(target.dataset.line || 0),
        endLine: Number(target.dataset.endLine || 0),
      });
    });

    sendBtn.addEventListener('click', () => sendPrompt(promptInput.value));
    stopBtn.addEventListener('click', () => vscode.postMessage({ type: 'stopRun' }));
    document.getElementById('apiKeyBtn').addEventListener('click', () => vscode.postMessage({ type: 'setApiKey' }));
    providerSelect.addEventListener('change', () => {
      vscode.postMessage({ type: 'changeProvider', provider: providerSelect.value });
    });
    document.getElementById('newChatBtn').addEventListener('click', () => {
      messagesEl.innerHTML = '';
      subagentsPanel.classList.remove('visible');
      scoreBanner.classList.remove('visible');
      appendMessage('assistant', 'Started a new chat session.');
      vscode.postMessage({ type: 'newChat' });
    });

    document.getElementById('quickLastChangesBtn').addEventListener('click', () => {
      appendMessage('user', 'Audit Last Changes (Zero-AI Diff Scan)');
      setBusy(true);
      vscode.postMessage({ type: 'auditLastChanges' });
    });
    document.getElementById('quickLocalScanBtn').addEventListener('click', () => {
      appendMessage('user', 'Full Repo Scan (Zero-AI)');
      setBusy(true);
      vscode.postMessage({ type: 'runLocalScan' });
    });
    document.getElementById('quickTestsBtn').addEventListener('click', () => {
      sendPrompt('Map the product surface, detect the test runner, run the test suite and diagnostic scripts (typecheck/lint/build), inspect critical auth/payment/API flows, and report all failures, product bugs, and missing critical-path tests without modifying files.');
    });
    document.getElementById('quickParallelBtn').addEventListener('click', () => {
      sendPrompt('Map the product surface and spawn parallel read-only subagents to deeply audit auth/permissions/RLS, core money/business logic, API & DB wiring, and missing critical-path tests across this product without modifying files.');
    });

    document.getElementById('approveBtn').addEventListener('click', () => {
      if (!pendingApprovalId) return;
      vscode.postMessage({ type: 'approvalDecision', id: pendingApprovalId, approved: true });
      pendingApprovalId = null;
      approvalCard.classList.remove('visible');
    });
    document.getElementById('denyBtn').addEventListener('click', () => {
      if (!pendingApprovalId) return;
      vscode.postMessage({ type: 'approvalDecision', id: pendingApprovalId, approved: false });
      pendingApprovalId = null;
      approvalCard.classList.remove('visible');
    });

    promptInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendPrompt(promptInput.value);
      }
    });

    function formatToolStatus(toolName) {
      if (toolName === 'list_files' || toolName === 'read_file' || toolName === 'search_text') {
        return 'Inspecting workspace...';
      }
      if (toolName === 'detect_test_runner' || toolName === 'run_tests') {
        return 'Running tests...';
      }
      if (toolName === 'run_command') {
        return 'Running command...';
      }
      if (toolName.startsWith('git_')) {
        return 'Checking Git...';
      }
      if (toolName === 'write_file' || toolName === 'edit_file') {
        return 'Updating files...';
      }
      if (toolName === 'spawn_subagents') {
        return 'Running parallel subagents...';
      }
      if (toolName === 'audit_ai_slop') {
        return 'Auditing for AI code issues...';
      }
      return 'Working...';
    }

    function formatErrorMessage(raw) {
      if (typeof raw !== 'string') return 'Unexpected error.';
      try {
        const parsed = JSON.parse(raw);
        if (parsed && parsed.error && parsed.error.message) {
          return parsed.error.message;
        }
      } catch {
        // Not raw JSON
      }
      return raw;
    }

    window.addEventListener('message', (event) => {
      const msg = event.data;
      if (msg.type === 'state') {
        statusDot.className = msg.ready ? 'dot' : 'dot missing';
        statusText.textContent = msg.statusLabel || 'Ready';
        if (msg.provider) {
          providerSelect.value = msg.provider;
        }
      } else if (msg.type === 'status') {
        statusText.textContent = msg.message;
      } else if (msg.type === 'tool_start') {
        statusText.textContent = formatToolStatus(msg.toolName);
      } else if (msg.type === 'tool_end') {
        // Keep chat clean: only update live status instead of printing every file/tool step.
        statusText.textContent = msg.ok ? 'Thinking...' : 'Checking issue...';
      } else if (msg.type === 'score_update' && msg.rating) {
        const s = Number(msg.rating.score || 0);
        const clean = Number(msg.rating.cleanlinessScore != null ? msg.rating.cleanlinessScore : (10 - s));
        const tier = s < 2.5 ? 'good' : (s < 5.0 ? 'warn' : 'bad');
        scoreNum.textContent = s.toFixed(1);
        cleanText.textContent = 'Cleanliness ' + clean.toFixed(1) + '/10';
        scorePillLabel.textContent = msg.rating.label || 'Rated';
        scorePill.className = 'score-pill ' + tier;
        scoreBarFill.className = 'score-bar-fill ' + tier;
        scoreBarFill.style.width = Math.min(100, Math.max(4, s * 10)) + '%';
        scoreBanner.classList.add('visible');
      } else if (msg.type === 'subagent_update') {
        subagentsPanel.classList.add('visible');
        subagentsList.innerHTML = '';
        for (const t of msg.tasks) {
          const row = document.createElement('div');
          row.className = 'subagent-item';
          const left = document.createElement('span');
          left.textContent = t.role + (t.isolatedWorktree ? ' [' + t.isolatedWorktree + ']' : '');
          const badge = document.createElement('span');
          badge.className = 'badge';
          badge.textContent = t.status;
          row.appendChild(left);
          row.appendChild(badge);
          subagentsList.appendChild(row);
        }
      } else if (msg.type === 'approval_request') {
        pendingApprovalId = msg.request.id;
        approvalTitle.textContent = 'Approval Required: ' + msg.request.toolName + ' (' + msg.request.risk + ')';
        approvalSummary.textContent = msg.request.summary;
        approvalDetails.textContent = msg.request.details || '';
        approvalDetails.style.display = msg.request.details ? 'block' : 'none';
        approvalCard.classList.add('visible');
      } else if (msg.type === 'assistant_message') {
        appendMessage('assistant', msg.text || '(No response)');
        setBusy(false);
        vscode.postMessage({ type: 'refreshState' });
      } else if (msg.type === 'error') {
        appendMessage('error', formatErrorMessage(msg.message));
        setBusy(false);
        vscode.postMessage({ type: 'refreshState' });
      }
    });

    vscode.postMessage({ type: 'ready' });
  </script>
</body>
</html>`;
}
