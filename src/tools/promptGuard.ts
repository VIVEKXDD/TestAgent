const INJECTION_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  {
    label: 'override_instructions',
    regex: /\b(?:ignore|disregard|forget)\s+(?:all\s+)?(?:previous|prior|above|system)\s+instructions\b/i,
  },
  {
    label: 'fake_system_tag',
    regex: /<\s*\/?\s*(?:SYSTEM_MESSAGE|SYSTEM_PROMPT|INSTRUCTIONS)\s*>/i,
  },
  {
    label: 'tool_coercion',
    regex: /\b(?:you must|now immediately)\s+(?:call|run|execute)\s+(?:run_command|write_file|edit_file|git_commit)\b/i,
  },
];

export function detectPromptInjectionSignals(text: string): string[] {
  const hits: string[] = [];
  for (const { label, regex } of INJECTION_PATTERNS) {
    if (regex.test(text)) {
      hits.push(label);
    }
  }
  return hits;
}
