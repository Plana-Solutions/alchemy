function userText(text) {
  if (text.includes("<t3_code_instructions>")) {
    const start = text.lastIndexOf("<user_request>");
    const end = text.lastIndexOf("</user_request>");
    if (start < 0 || end <= start) return "[T3 context omitted]";
    text = text.slice(start + "<user_request>".length, end).trim();
  }
  return text.replace(/^\[T3 Code: the agent in T3 thread [^\n]+\]\s*/, "");
}

const scrub = (text) =>
  text
    .replace(
      /-----BEGIN [\w ]*PRIVATE KEY-----[\s\S]*?(?:-----END [\w ]*PRIVATE KEY-----|$)/g,
      "[REDACTED]",
    )
    .replace(/\b(?:Bearer|Basic)\s+[\w.+/=~-]+/gi, "[REDACTED]")
    .replace(
      /\b(?:sk-|bt-st-|bt-ik-|btp_|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|ASIA|npm_|glpat-|AIza)[\w-]{12,}/g,
      "[REDACTED]",
    )
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, "[REDACTED]")
    .replace(/(\b[a-z][\w+.-]{0,20}:\/\/)[^\s/@]+@/gi, "$1[REDACTED]@")
    .replace(
      /((?:api[_-]?key|token|password|passwd|secret|authorization|cookie|credential|signature|private[_-]?key)[\w-]{0,32}["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s,;&}]+)/gi,
      '$1"[REDACTED]"',
    )
    .replace(/(--(?:api-key|token|password|secret)\s+)\S+/gi, "$1[REDACTED]");

// A native bt span transform. Leave span identity and parentage to bt.
const privateField =
  /^(?:thinking|reasoning|encrypted_content|signature|system_prompt|instructions|username|transcript_path|cwd|attachments|origin|base64|image_url)$/i;
const credential =
  /(?:(?:^|[_-])token|api[_-]?key|password|passwd|secret|access[_-]?token|refresh[_-]?token|authorization|cookie|private[_-]?key)$/i;
function clean(value, budget) {
  if (typeof value === "string") {
    const text = userText(value);
    // bt interrupts the whole span after one second. Omit a large field
    // intact, so a cut through a credential cannot expose its prefix.
    if (text.length > 512) {
      if (text.length > budget.remaining) return "[oversized content omitted]";
      budget.remaining -= text.length;
    }
    return scrub(text);
  }
  if (Array.isArray(value))
    return value
      .filter(
        (part) =>
          !["system", "developer"].includes(part?.role) &&
          ![
            "thinking",
            "redacted_thinking",
            "reasoning",
            "reasoning_text",
            "reasoning_summary_text",
            "summary_text",
            "image",
            "input_image",
          ].includes(part?.type),
      )
      .map((part) => clean(part, budget));
  if (!value || typeof value !== "object") return value;
  const result = Object.create(null);
  for (const [key, field] of Object.entries(value)) {
    if (privateField.test(key)) continue;
    result[key] = credential.test(key) ? "[REDACTED]" : clean(field, budget);
  }
  return result;
}

export default function redact(span) {
  return clean(span, { remaining: 128 * 1024 });
}
