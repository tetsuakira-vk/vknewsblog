// Ask Claude for a piece of writing, and never hand back one that was cut off.
//
// When a reply reaches max_tokens, Claude stops mid-sentence and the API says
// so in stop_reason. Scripts used to publish those replies as they were, which
// left posts ending in half a sentence or half a link. This asks once more
// with twice the room and throws if the reply is still cut off, so the caller
// skips the post instead of publishing it broken.

// The SDK refuses non-streaming requests it expects to run past 10 minutes,
// which starts a little above 21,000 tokens.
const MAX_RETRY_TOKENS = 20000;

export const isCutOff = msg => msg.stop_reason === 'max_tokens';

export async function claudeText(anthropic, params) {
  let msg = await anthropic.messages.create(params);
  const more = Math.min(params.max_tokens * 2, MAX_RETRY_TOKENS);
  if (isCutOff(msg) && more > params.max_tokens) {
    console.log(`  → Reply cut off at ${params.max_tokens} tokens; asking again with ${more}`);
    msg = await anthropic.messages.create({ ...params, max_tokens: more });
  }
  if (isCutOff(msg)) {
    throw new Error(`reply still cut off at ${msg.usage?.output_tokens ?? '?'} tokens; not publishing a half-written post`);
  }
  return (msg.content.find(b => b.type === 'text')?.text || '').trim();
}

// Writers reply as TITLE: / LABELS: / CONTENT:. Now and then the model
// repeats a TITLE: or LABELS: line after the body, or writes a second whole
// post after the first. Keep the first post's body only.
export function stripTrailingFields(content) {
  return content
    .split(/\n\s*TITLE:/)[0]
    .replace(/(\n\s*(?:-{3,}|(?:LABELS|CONTENT|SUMMARY|SCORE|RATING):[^\n]*))+\s*$/, '')
    .trim();
}
