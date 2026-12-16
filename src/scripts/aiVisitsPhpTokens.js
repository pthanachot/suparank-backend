/**
 * Rewrites the built-in AI bot token list of the WordPress plugin
 * (src/services/aiVisits/assets/ai-visits-tracker.php, between the
 * "aivt-tokens:start" and "aivt-tokens:end" markers) from
 * catalog.trackerTokens().
 *
 * Run it after every change to the AI Visits catalog:
 *   node src/scripts/aiVisitsPhpTokens.js
 * tests/aiVisitsSnippets.test.js fails while the two lists differ.
 *
 * The plugin also fetches the live list from /api/public-ai-visits/patterns
 * once a day, so the built-in list only matters until that first fetch.
 */
const fs = require('fs');
const path = require('path');

const FILE = path.join(__dirname, '..', 'services', 'aiVisits', 'assets', 'ai-visits-tracker.php');
const { trackerTokens } = require('../services/aiVisits/catalog');

function render(src, tokens) {
  for (const t of tokens) {
    // The tokens go into single-quoted PHP strings: plain characters only.
    if (!/^[a-z0-9 ._-]{3,64}$/.test(t)) throw new Error(`not a plain token: ${t}`);
  }
  const re = /(\t\t\/\/ aivt-tokens:start\n)[\s\S]*?(\t\t\/\/ aivt-tokens:end\n)/;
  if (!re.test(src)) throw new Error('aivt-tokens markers not found in the plugin');
  const body = tokens.map((t) => `\t\t'${t}',\n`).join('');
  return src.replace(re, (_, start, end) => `${start}${body}${end}`);
}

module.exports = { render };

if (require.main === module) {
  const tokens = trackerTokens();
  const src = fs.readFileSync(FILE, 'utf8');
  const out = render(src, tokens);
  if (out !== src) fs.writeFileSync(FILE, out);
  console.log(`[aiVisitsPhpTokens] ${tokens.length} tokens${out === src ? ', no change' : ', plugin updated'}`);
}
