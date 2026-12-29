/**
 * Every backend route is either an action of a feature or on the list of
 * routes that are not a feature (config/featureCatalog). A new route without a
 * line there fails here, so usage counting cannot forget one.
 *
 * Reads the mounts out of src/index.js and loads the routers without a
 * database and without starting the server.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// Loading the billing routes makes a Stripe client. It is never called here.
process.env.STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || 'sk_test_catalog';

const SRC = path.join(__dirname, '..', 'src');
const { FEATURES, NOT_A_FEATURE, NOT_A_FEATURE_PREFIX, featureOf, routeAction, routeActionByUrl, pageFeature } = require('../src/config/featureCatalog');
const { CREDIT_COSTS } = require('../src/config/creditCosts');

const index = fs.readFileSync(path.join(SRC, 'index.js'), 'utf8');

/** The mounts under /api that only prepare a request: bodies, limits, counters. */
const PREPARES = /express\.(json|urlencoded|text|raw)\(|\.readBody\)|requestTiming\.middleware|middleware\/featureUsage|apiLimiter\(|\(err, req, res/;

function mountsAndRoutes() {
  const variables = new Map([...index.matchAll(/const (\w+) = require\('\.\/routes\/(\w+)'\);/g)].map((m) => [m[1], m[2]]));
  const mounts = [];
  const single = [];
  const unknown = [];
  for (const line of index.split('\n')) {
    const m = /^\s*app\.(use|get|post|put|patch|delete|all)\((\[[^\]]+\]|'[^']+')\s*,\s*(.+)$/.exec(line);
    if (!m) continue;
    const [, method, where, rest] = m;
    if (method !== 'use') { single.push(`${method.toUpperCase()} ${where.slice(1, -1)}`); continue; }
    if (PREPARES.test(rest)) continue;
    const inline = /require\('\.\/routes\/(\w+)'\)\)/.exec(rest);
    const variable = /(\w+)\);/.exec(rest);
    const file = inline ? inline[1] : variables.get(variable?.[1]);
    if (file) mounts.push([where.slice(1, -1), file]);
    else unknown.push(line.trim());
  }
  return { mounts, single, unknown };
}

/** Every route of a router, also of routers inside it. */
function routesOf(router, base) {
  const out = [];
  for (const layer of router.stack) {
    if (layer.route) {
      for (const p of [].concat(layer.route.path)) {
        for (const method of Object.keys(layer.route.methods)) out.push(`${method.toUpperCase()} ${base}${p === '/' ? '' : p}`);
      }
    } else if (layer.handle && Array.isArray(layer.handle.stack)) {
      assert.ok(layer.regexp.fast_slash, `a router inside ${base} has its own path: teach this test about it`);
      out.push(...routesOf(layer.handle, base));
    }
  }
  return out;
}

const { mounts, single, unknown } = mountsAndRoutes();
const real = new Set(single);
for (const [base, file] of mounts) for (const route of routesOf(require(path.join(SRC, 'routes', file)), base)) real.add(route);

const listed = [
  ...FEATURES.flatMap((f) => f.actions.flatMap((a) => a.routes)),
  ...Object.values(NOT_A_FEATURE).flatMap((g) => g.routes),
];

describe('feature catalog against the routes', () => {
  it('understands every mount in index.js', () => {
    assert.deepEqual(unknown, [], 'this test does not know these mounts');
    assert.ok(mounts.length >= 40, `found ${mounts.length} mounts`);
    assert.ok(real.size >= 600, `found ${real.size} routes`);
  });

  it('has a line for every route', () => {
    const known = new Set(listed);
    const prefixes = Object.keys(NOT_A_FEATURE_PREFIX);
    const missing = [...real].filter((r) => !known.has(r) && !prefixes.some((p) => `${r.split(' ')[1]}/`.startsWith(p)));
    assert.deepEqual(missing, [], 'add these routes to config/featureCatalog.js, to an action or to NOT_A_FEATURE');
  });

  it('has no line for a route that is gone', () => {
    assert.deepEqual(listed.filter((r) => !real.has(r)), []);
  });

  it('has no route twice', () => {
    assert.deepEqual(listed.filter((r, i) => listed.indexOf(r) !== i), []);
  });

  it('gives a reason for everything that is not a feature', () => {
    for (const [group, g] of Object.entries(NOT_A_FEATURE)) assert.ok(g.reason.length > 10, group);
  });
});

describe('feature catalog itself', () => {
  it('has one key, a name and a known area for every feature', () => {
    const keys = FEATURES.map((f) => f.key);
    assert.equal(new Set(keys).size, keys.length);
    for (const f of FEATURES) {
      assert.match(f.key, /^[a-z][a-z-]*$/);
      assert.ok(f.name && f.area && f.actions.length, f.key);
      assert.equal(featureOf(f.key), f);
      const actions = f.actions.map((a) => a.key);
      assert.equal(new Set(actions).size, actions.length, f.key);
      for (const a of f.actions) {
        assert.match(a.kind, /^(do|see)$/);
        assert.match(a.key, /^[a-z0-9][a-z0-9-]*$/);
        assert.ok(a.label && a.routes.length, `${f.key} ${a.key}`);
      }
    }
  });

  it('names only credit costs that exist', () => {
    for (const f of FEATURES) for (const a of f.actions) if (a.credits) assert.ok(a.credits in CREDIT_COSTS, `${f.key} ${a.key}: ${a.credits}`);
  });

  it('has page patterns as the browser sends them, each once', () => {
    const pages = FEATURES.flatMap((f) => f.pages);
    assert.equal(new Set(pages).size, pages.length);
    for (const p of pages) assert.match(p, /^\/(workspace(\/\[n\](\/([a-z-]+|\[id\]))*)?|[a-z-]+(\/([a-z-]+|\[id\]))*(\/\*)?)$/);
  });
});

describe('looking up', () => {
  it('knows the action of a route', () => {
    assert.deepEqual({ ...routeAction('POST', '/api/workspace/:workspaceNumber/keywords/search') }, { f: 'keyword-research', a: 'search', kind: 'do' });
    assert.equal(routeAction('GET', '/api/workspace/:workspaceNumber/keywords/search'), null);
    assert.equal(routeAction('POST', '/api/track'), null);
    assert.equal(routeAction('GET', '/api/admin/users'), null);
  });

  it('finds the same action by the address when the mount path is lost', () => {
    const hit = (method, routePath, url) => { const r = routeActionByUrl(method, routePath, url); return r && `${r.f} ${r.a}`; };
    assert.equal(hit('POST', '/:workspaceNumber/keywords/search', '/api/workspace/1042/keywords/search?x=1'), 'keyword-research search');
    assert.equal(hit('POST', '/:workspaceNumber/keywords/search', '/api/WORKSPACE/1042/keywords/search/'), 'keyword-research search');
    assert.equal(hit('POST', '/:workspaceNumber/nothing', '/api/workspace/1042/nothing'), null);
  });

  it('answers for every route of every action, both ways', () => {
    for (const f of FEATURES) {
      for (const a of f.actions) {
        for (const route of a.routes) {
          const [method, pattern] = route.split(' ');
          assert.deepEqual({ ...routeAction(method, pattern) }, { f: f.key, a: a.key, kind: a.kind }, route);
          // The mount is the part before the first route segment: try each cut.
          const url = pattern.replace(/:\w+/g, 'x1');
          const mount = mounts.filter(([base]) => pattern === base || pattern.startsWith(`${base}/`)).sort((x, y) => y[0].length - x[0].length)[0];
          const found = routeActionByUrl(method, pattern.slice(mount[0].length) || '/', url);
          assert.equal(found && `${found.f} ${found.a}`, `${f.key} ${a.key}`, route);
        }
      }
    }
  });

  it('knows the feature of a page', () => {
    assert.equal(pageFeature('/workspace/[n]/keyword-research'), 'keyword-research');
    assert.equal(pageFeature('/tools/sitemap-checker'), 'free-tools');
    assert.equal(pageFeature('/tools/schema-markup-generator/article'), 'free-tools');
    assert.equal(pageFeature('/pricing'), null);
    assert.equal(pageFeature('/(other)'), null);
  });
});
