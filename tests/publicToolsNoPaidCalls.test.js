/**
 * The free tools must never cost vendor money (owner's rule, 2026-12-26: a
 * million runs a day must not cost a cent). This test walks everything that
 * src/routes/publicToolsRoutes.js can load and fails when the walk reaches
 * code that talks to a paid service.
 *
 * The walk is static, so it also sees a require() inside a function, inside a
 * branch that is switched off, and inside a worker thread's file. A require()
 * whose path is computed cannot be followed and fails the test by itself.
 *
 * It failed? Do not extend the lists to make it pass. If a free tool needs a
 * helper from a big module, move the helper to a file of its own first
 * (services/robotsTxt.js and services/botProtection.js are two of those).
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRequire, isBuiltin } = require('node:module');
const { execFileSync } = require('node:child_process');

const SRC = path.join(__dirname, '../src');
const ENTRY = path.join(SRC, 'routes/publicToolsRoutes.js');

/** Every file of ours the free tools may load. services/publicFetch/ is their own folder. */
const MAY_LOAD = new Set([
  'routes/publicToolsRoutes.js',
  'controllers/publicFetchController.js',
  'middleware/publicFetchGuard.js',
  'middleware/apiRateLimit.js',
  'models/PublicToolUsage.js',
  'services/publicToolsService.js',
  'services/ssrfGuard.js',
  'services/robotsTxt.js',
  'services/botProtection.js',
  'utils/visitorKey.js',
]);
const isTheirs = (file) => MAY_LOAD.has(file) || file.startsWith('services/publicFetch/');
const MAY_USE_PACKAGES = new Set(['express', 'express-rate-limit', 'jsonwebtoken', 'mongoose', 'cheerio', 'parse5-htmlparser2-tree-adapter']); // the last one is cheerio's own tree
const MAY_USE_BUILTINS = new Set(['path', 'url', 'net', 'http', 'https', 'dns', 'zlib', 'stream', 'events', 'worker_threads', 'crypto', 'util', 'buffer']);
const MAY_READ_ENV = new Set(['NODE_ENV', 'ACCESS_TOKEN_SECRET', 'PUBLIC_FETCH_USER_AGENT', 'PUBLIC_FETCH_REFUSED_HOSTS', 'PUBLIC_FETCH_HOST_PER_DAY', 'PUBLIC_FETCH_ADDRESS_PER_DAY']);
/** The only file that may open a connection. It goes to the address the visitor typed, nowhere else. */
const THE_DOOR = 'services/publicFetch/fetcher.js';

/** Known paid modules. The list above already keeps them out; this one gives the failure its name. */
const PAID = [
  'services/analysisEngine.js', 'services/writingEngine.js', 'services/aiTrackerScanEngine.js', 'services/llmScraper.js', 'services/keywordService.js',
  'services/costLedgerService.js', 'services/vendorCostLedger.js', 'services/engineDataCosts.js', 'services/auditModels.js', 'services/aiSearchClusters/',
  'controllers/aiTrackerController.js', 'controllers/analysisController.js', 'controllers/contentController.js', 'models/AiCostLedger.js', 'config/vendorFees.js', 'config/modelRegistry.js',
];
const VENDOR_HOSTS = /\b(?:api\.openai\.com|openrouter\.ai|api\.anthropic\.com|(?:generativelanguage|aiplatform|customsearch)\.googleapis\.com|api\.perplexity\.ai|(?:api|sandbox)\.dataforseo\.com|(?:google|scrape)\.serper\.dev|serpapi\.com|api\.(?:x|cohere|mistral|deepseek|groq|together|tavily|exa|firecrawl|semrush|ahrefs|moz)\.(?:ai|com|dev|xyz)|publisher\.scrappey\.com|api\.search\.brave\.com|app\.scrapingbee\.com|api\.scraperapi\.com|browserless\.io)\b/i;
const VENDOR_WORDS = /\b(?:dataforseo|serper|openrouter|scrappey|serpapi|langchain|engineFetch|costLedger|vendorCost|ENGINE_URL)/i;

/**
 * All files of ours that `entry` can load, with what each one uses.
 * @returns {{ files: Map<string, { from: string|null, code: string }>, packages: Map<string, string>, builtins: Map<string, Set<string>>, blind: string[] }}
 */
function walk(entry, root) {
  const rel = (f) => path.relative(root, f).split(path.sep).join('/');
  const files = new Map();
  const packages = new Map(); // name -> first file that uses it
  const builtins = new Map(); // name -> files
  const blind = []; // loads the walk cannot follow
  const queue = [[entry, null]];
  const add = (file, from) => { if (!files.has(rel(file))) queue.push([file, from]); };
  while (queue.length) {
    const [file, from] = queue.shift();
    const name = rel(file);
    if (files.has(name)) continue;
    if (name.startsWith('../')) { blind.push(`${from} loads ${name}, outside src`); continue; }
    const code = fs.readFileSync(file, 'utf8');
    files.set(name, { from, code });
    if (!file.endsWith('.js')) continue;
    const find = createRequire(file);
    // Comments are read too: a false alarm there is cheaper than a hole here.
    for (const [whole, arg] of code.matchAll(/(?<![\w$.])(?:require(?:\.resolve)?|import)\s*\(([^)]*)\)?/g)) {
      const literal = /^\s*(['"`])((?:(?!\1)[^\\$])+)\1\s*$/.exec(arg);
      if (!literal) { blind.push(`${name}: ${whole.trim()}`); continue; }
      const [, , id] = literal;
      if (id.startsWith('.') || path.isAbsolute(id)) {
        try { add(find.resolve(id), name); } catch { blind.push(`${name}: ${whole.trim()} does not exist`); }
      } else if (isBuiltin(id)) {
        const plain = id.replace(/^node:/, '').split('/')[0];
        builtins.set(plain, (builtins.get(plain) || new Set()).add(name));
      } else {
        const pkg = id.split('/').slice(0, id.startsWith('@') ? 2 : 1).join('/');
        if (!packages.has(pkg)) packages.set(pkg, name);
      }
    }
    // A worker's file is given as a path, not as a require().
    const paths = [...code.matchAll(/path\.(?:join|resolve)\(\s*__dirname\s*,\s*(['"])([^'"]+)\1\s*\)/g)].map((m) => path.join(path.dirname(file), m[2])).filter((f) => /\.[cm]?js$/.test(f));
    for (const f of paths) { if (fs.existsSync(f)) add(f, name); else blind.push(`${name}: ${f} does not exist`); }
    if (/\bnew\s+Worker\s*\(/.test(code) && !paths.length) blind.push(`${name}: starts a worker from an unknown file`);
    if (/\b(?:createRequire|_load|eval|Function)\s*\(|process\.(?:binding|mainModule)|\brequire\s*(?:[;,)]|\[)/.test(code)) blind.push(`${name}: loads code in a way this test cannot follow`);
  }
  return { files, packages, builtins, blind };
}

/** How the walk got to a file: "routes/a.js > services/b.js > services/c.js". */
function wayTo(files, name) {
  const way = [name];
  for (let at = files.get(name)?.from; at; at = files.get(at)?.from) way.unshift(at);
  return way.join(' > ');
}

/** Everything that is wrong with a walk, as readable lines. */
function problemsOf({ files, packages, builtins, blind }, keyNames) {
  const out = blind.map((b) => `cannot follow: ${b}`);
  for (const [name, { code }] of files) {
    const paid = PAID.find((p) => (p.endsWith('/') ? name.startsWith(p) : name === p));
    if (paid) out.push(`paid module: ${wayTo(files, name)}`);
    else if (!isTheirs(name)) out.push(`not on the list of the free tools: ${wayTo(files, name)}`);
    const word = VENDOR_HOSTS.exec(code) || VENDOR_WORDS.exec(code);
    if (word) out.push(`${name} names a paid service: ${word[0]}`);
    for (const key of keyNames) if (new RegExp(`\\b${key}\\b`).test(code)) out.push(`${name} names a secret: ${key}`);
    for (const [, key] of code.matchAll(/process\.env\.(\w+)/g)) if (!MAY_READ_ENV.has(key)) out.push(`${name} reads process.env.${key}`);
    if (/process\.env\s*\[|\{[^}]*\}\s*=\s*process\.env\b/.test(code)) out.push(`${name} reads the environment by a computed name`);
    const lines = code.replace(/^\s*(?:\/?\*|\/\/).*$/gm, ''); // our comments say "fetch" a lot
    if (/(?<![\w$.])fetch\s*\(|globalThis\s*(?:\.\s*fetch|\[)|\bnew\s+(?:WebSocket|EventSource)\b|\bnet\.(?:connect|createConnection|Socket)\b/.test(lines)) out.push(`${name} opens a connection of its own`);
  }
  for (const [name, file] of packages) if (!MAY_USE_PACKAGES.has(name)) out.push(`${file} uses the package ${name}`);
  for (const [name, users] of builtins) {
    if (!MAY_USE_BUILTINS.has(name)) out.push(`${[...users].join(', ')} uses node:${name}`);
    if (name === 'http' || name === 'https') for (const u of users) if (u !== THE_DOOR) out.push(`${u} uses node:${name}`);
  }
  return out;
}

const allSource = (dir = SRC) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? allSource(path.join(dir, e.name)) : e.name.endsWith('.js') ? [path.join(dir, e.name)] : []));

/** Every secret and engine address the backend reads anywhere, minus the two the free tools may name. */
const KEY_NAMES = [...new Set(allSource().flatMap((f) => [...fs.readFileSync(f, 'utf8').matchAll(/process\.env\.(\w*(?:KEY|SECRET|TOKEN|PASSWORD|LOGIN|ENGINE)\w*)/g)].map((m) => m[1])))]
  .filter((k) => !MAY_READ_ENV.has(k));

describe('the free tools call no paid service', () => {
  const found = walk(ENTRY, SRC);

  it('nothing they can load talks to one, holds a key for one, or opens a connection of its own', () => {
    assert.deepEqual(problemsOf(found, KEY_NAMES), []);
  });

  it('the walk really covered them: the reader, its worker thread and the counters', () => {
    for (const f of [THE_DOOR, 'services/publicFetch/parseWorker.js', 'services/publicFetch/sitemapWorker.js', 'services/publicFetch/parsePage.js', 'services/publicFetch/sitemap.js', 'services/publicFetch/robots.js', 'services/publicToolsService.js', 'middleware/publicFetchGuard.js']) {
      assert.ok(found.files.has(f), f);
    }
    for (const f of MAY_LOAD) assert.ok(found.files.has(f), `${f} is on the list but not used any more: take it off`);
  });

  it('Node loads the same files when the routes start, none more', () => {
    const script = `require(${JSON.stringify(ENTRY)}); process.stdout.write(JSON.stringify(Object.keys(require.cache)), () => process.exit(0));`;
    const loaded = JSON.parse(execFileSync(process.execPath, ['-e', script], { encoding: 'utf8', env: { PATH: process.env.PATH, NODE_ENV: 'test' } }));
    const src = fs.realpathSync(SRC) + path.sep;
    const ours = loaded.filter((f) => f.startsWith(src)).map((f) => f.slice(src.length).split(path.sep).join('/'));
    assert.ok(ours.length > 10, `${ours.length} files`);
    assert.deepEqual(ours.filter((f) => !found.files.has(f)), []);
  });

  it('src/index.js mounts nothing else under /api/public/tools', () => {
    const code = fs.readFileSync(path.join(SRC, 'index.js'), 'utf8');
    const lines = code.split('\n').filter((l) => /\/api\/public\/tools|public-tools/.test(l) && !/^\s*\/\//.test(l)).map((l) => l.trim());
    assert.deepEqual(lines, ["app.use('/api/public/tools', require('./routes/publicToolsRoutes').readBody);", "app.use('/api/public/tools', require('./routes/publicToolsRoutes'));"]);
  });
});

describe('this test can see a paid call', () => {
  let dir;
  const put = (files) => { for (const [name, code] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true }); fs.writeFileSync(path.join(dir, name), code); } };
  const problems = (files) => { put(files); return problemsOf(walk(path.join(dir, 'services/publicFetch/index.js'), dir), KEY_NAMES).join('\n'); };
  before(() => { dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'no-paid-'))); });
  after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('the known paid modules still exist under these names, and each one is reported', () => {
    for (const p of PAID) assert.ok(fs.existsSync(path.join(SRC, p)), `${p} was renamed or removed: update the list`);
    for (const p of PAID.filter((x) => x.endsWith('.js'))) assert.match(problemsOf(walk(path.join(SRC, p), SRC), KEY_NAMES).join('\n'), /paid module/, p);
  });

  it('the two big services whose helpers were moved out would lead to paid code', () => {
    for (const f of ['services/sitemapCrawlerService.js', 'services/aiVisits/access.js']) assert.match(problemsOf(walk(path.join(SRC, f), SRC), KEY_NAMES).join('\n'), /paid module: |names a paid service/, f);
  });

  it('through a lazy require, a worker file, and a chain of files', () => {
    assert.match(problems({ 'services/publicFetch/index.js': "function later() { return require('./a'); }", 'services/publicFetch/a.js': "if (process.env.NODE_ENV === 'never') require('../analysisEngine');", 'services/analysisEngine.js': '' }), /paid module: services\/publicFetch\/index\.js > services\/publicFetch\/a\.js > services\/analysisEngine\.js/);
    assert.match(problems({ 'services/publicFetch/index.js': "new Worker(path.join(__dirname, 'w.js'))", 'services/publicFetch/w.js': "const x = 'https://api.openai.com/v1';" }), /w\.js names a paid service: api\.openai\.com/);
  });

  it('by its address, its key, its package, or a connection of its own', () => {
    const one = (code) => problems({ 'services/publicFetch/index.js': code });
    assert.equal(one("const path = require('path'); module.exports = path;"), '');
    for (const [code, want] of [
      ["const u = 'https://api.dataforseo.com/v3';", /names a paid service/],
      ['const k = process.env.CHATGPT_API_KEY;', /names a secret: CHATGPT_API_KEY/],
      ["const k = 'SERPER_API_KEY';", /names a (?:secret|paid service)/],
      ['const k = process.env.SOME_NEW_VENDOR;', /reads process\.env\.SOME_NEW_VENDOR/],
      ['const k = process.env[name];', /computed name/],
      ['const { A } = process.env;', /computed name/],
      ["require('openai');", /uses the package openai/],
      ["require('undici');", /uses the package undici/],
      ["import('@anthropic-ai/sdk');", /uses the package @anthropic-ai\/sdk/],
      ["require('node:https');", /uses node:https/],
      ["require('child_process');", /uses node:child_process/],
      ['await fetch(url);', /opens a connection/],
      ['globalThis.fetch(url);', /opens a connection/],
      ['require(name);', /cannot follow/],
      // eslint-disable-next-line no-template-curly-in-string
      ['require(`../${name}`);', /cannot follow/],
      ["require('../' + name);", /cannot follow/],
      ['const load = require; load(x);', /cannot follow/],
      ['new Worker(file);', /cannot follow/],
    ]) assert.match(one(code), want, code);
  });
});
