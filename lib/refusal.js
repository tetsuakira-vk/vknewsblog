// Detects when Claude replied with a refusal, caveat or question instead of the
// requested bio, so scripts never publish that text to the site.
// Bios are third-person prose, so first-person / conversational phrasing is a
// reliable signal.

const REFUSAL_PATTERNS = [
  "i can't", "i cannot", "i can not", "i'm unable", "i am unable", "i'm not able",
  "i am not able", "i won't", "i need to flag", "i appreciate", "i apologize",
  "i'd be happy to", "i would be happy to", "happy to help", "let me know",
  "what would be most helpful", "what would work", "would you like",
  "as an ai", "source material provided", "the source material", "training data",
  "don't have reliable", "don't have specific", "don't have enough information",
  "cannot confidently", "cannot fulfill", "recommend checking", "no information",
];

export function isRefusal(text) {
  if (!text || !text.trim()) return true;
  // Ignore quoted/italic text so song titles like "If I Can't Change Your Mind" don't trip it
  const t = text.trim().toLowerCase().replace(/"[^"\n]*"|“[^”\n]*”|\*[^*\n]+\*/g, '');
  if (/^(i|i'm|i'd|i've|sorry|unfortunately)\b/.test(t)) return true;
  return REFUSAL_PATTERNS.some(p => new RegExp(`\\b${p}\\b`).test(t));
}
