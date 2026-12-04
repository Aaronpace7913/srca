// Makes the page smaller before it is sent, so it loads faster on slow phone connections.
// The page's main script is minified once and kept in memory; later requests reuse it.
// If anything goes wrong, the page is sent exactly as it was rendered.
const crypto = require('crypto');

let terser = null;
try { terser = require('terser'); } catch (e) { /* not installed: pages are sent unminified */ }

const cache = new Map(); // hash of the original script -> minified script
const MAX_CACHED = 20;

async function minifyScript(code) {
  // Cache successful Terser output by source hash and evict the oldest entry at the size limit.
  const key = crypto.createHash('sha1').update(code).digest('hex');
  if (cache.has(key)) return cache.get(key);
  const result = await terser.minify(code, { compress: { passes: 1 }, mangle: true, format: { comments: false } });
  if (!result.code) return code;
  if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value);
  cache.set(key, result.code);
  return result.code;
}

// Removes CSS comments and indentation. Leaves everything else alone.
const tidyCss = css => css.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\n\s+/g, '\n').replace(/\n{2,}/g, '\n');

async function minifyPage(html) {
  // Minify inline style/script blocks while preserving the original page on any transformation failure.
  if (!terser || process.env.MINIFY === 'off') return html;
  try {
    const open = '<script>';
    const start = html.indexOf(open);
    if (start < 0) return html;
    const end = html.indexOf('</script>', start);
    const code = html.slice(start + open.length, end);
    const small = await minifyScript(code);
    let out = html.slice(0, start + open.length) + small + html.slice(end);
    out = out.replace(/<style>([\s\S]*?)<\/style>/g, (m, css) => '<style>' + tidyCss(css) + '</style>');
    return out;
  } catch (e) {
    console.error('Page minify failed, sending it unminified:', e.message);
    return html;
  }
}

module.exports = { minifyPage };
