/**
 * A fake WordPress 7.2 site for the WordPress adapter tests.
 *
 * Built from the mock server specs in pub/research/provider-wordpress.md
 * section 11 and pub/research/wp-seo-plugins-and-playground.md section 11.2:
 * real paths (/wp-json/... and /?rest_route=...), Basic auth with application
 * passwords (non-alphanumerics stripped, login or email), core error bodies
 * { code, message, data: { status } }, edit vs view context, _fields, silent
 * drops (unknown meta keys, bad featured_media, unknown term ids), unique
 * slugs, `link` = pretty permalink only once published, kses for users
 * without unfiltered_html, media uploads with Content-Disposition, and the
 * SEO plugin write paths (Yoast/SEOPress core meta, AIOSEO aioseo_meta_data,
 * Rank Math updateMeta, the SupaRank Connector status route).
 *
 * The adapter reaches it through the http.js test seam:
 *   PUBLISH_TEST_HOST_MAP={"wp.test":"127.0.0.1:<port>"} and site https://wp.test
 *
 *   const fake = await start();
 *   fake.setMode('rate_limited');   // see MODES
 *   fake.setSeo('rankmath', { companion: true });
 *   fake.inject({ method: 'POST', route: /^\/wp\/v2\/posts$/, status: 400, json: {...} });
 *   fake.requests  // every request, newest last (no passwords kept)
 *   await fake.close();
 */

const http = require('node:http');
const crypto = require('node:crypto');

const HOST = 'wp.test';
const SITE = `https://${HOST}`;

// rest_requires_login: the REST API answers visitors 401 rest_cannot_access
// (the "Disable REST API" plugin, or core's rest_authentication_errors filter).
const MODES = [
  'ok', 'invalid_auth', 'forbidden', 'rate_limited', 'server_error', 'html_waf', 'contract_changed', 'deprecation',
  'strip_auth', 'app_passwords_disabled', 'plain_permalinks', 'maintenance', 'basic_auth_protected', 'not_wordpress',
  'insecure', 'rest_requires_login',
];
const SEO_PROFILES = ['yoast', 'yoast_old', 'rankmath', 'rankmath_unconfigured', 'aioseo', 'seopress', 'tsf', 'none'];

// Test-only application passwords (24 letters and digits, as core makes them).
const USERS = [
  { id: 7, login: 'editor-bot', email: 'editor@wp.test', name: 'SupaRank Publisher', role: 'editor', password: 'abcdEFGH1234ijklMNOP5678' },
  { id: 8, login: 'author-bot', email: 'author@wp.test', name: 'Author Bot', role: 'author', password: 'qrstUVWX9876yzabCDEF5432' },
  { id: 9, login: 'contrib-bot', email: 'contrib@wp.test', name: 'Contributor Bot', role: 'contributor', password: 'mnopQRST2468uvwxYZab1357' },
  { id: 11, login: 'reader-bot', email: 'reader@wp.test', name: 'Reader Bot', role: 'subscriber', password: 'zyxwVUTS1357rqpoNMLK2468' },
];
const USER_APP_ID = '0b9d6f8e-1c2a-4e3f-9a7b-6c5d4e3f2a1b'; // a password the user made by hand

const ROLE_CAPS = {
  editor: ['read', 'edit_posts', 'publish_posts', 'edit_published_posts', 'delete_posts', 'upload_files', 'edit_others_posts',
    'manage_categories', 'unfiltered_html', 'moderate_comments', 'rank_math_onpage_general', 'aioseo_page_general_settings',
    'wpseo_edit_advanced_metadata', 'editor'],
  author: ['read', 'edit_posts', 'publish_posts', 'edit_published_posts', 'delete_posts', 'upload_files',
    'rank_math_onpage_general', 'aioseo_page_general_settings', 'author'],
  contributor: ['read', 'edit_posts', 'delete_posts', 'contributor'],
  subscriber: ['read', 'subscriber'],
};

const SEO_NAMESPACES = {
  yoast: ['yoast/v1'],
  yoast_old: ['yoast/v1'],
  rankmath: ['rankmath/v1', 'rankmath/v1/setupWizard', 'rankmath/v1/status'],
  rankmath_unconfigured: [],
  aioseo: ['aioseo/v1'],
  seopress: ['seopress/v1', 'seopress/mcp'],
  tsf: [],
  none: [],
};

const SEO_KEYS = {
  yoast: { title: '_yoast_wpseo_title', description: '_yoast_wpseo_metadesc', focus_keyword: '_yoast_wpseo_focuskw' },
  yoast_old: { title: '_yoast_wpseo_title', description: '_yoast_wpseo_metadesc', focus_keyword: '_yoast_wpseo_focuskw' },
  rankmath: { title: 'rank_math_title', description: 'rank_math_description', focus_keyword: 'rank_math_focus_keyword' },
  seopress: { title: '_seopress_titles_title', description: '_seopress_titles_desc', focus_keyword: '_seopress_analysis_target_kw' },
  tsf: { title: '_genesis_title', description: '_genesis_description', title_no_blogname: '_tsf_title_no_blogname' },
};
const COMPANION_SLUG = { yoast: 'yoast', yoast_old: 'yoast', rankmath: 'rank-math', seopress: 'seopress', tsf: 'seo-framework', aioseo: 'aioseo' };
const COMPANION_NAME = { yoast: 'Yoast SEO', rankmath: 'Rank Math SEO', seopress: 'SEOPress', tsf: 'The SEO Framework', aioseo: 'All in One SEO' };

const STATUSES = ['publish', 'future', 'draft', 'pending', 'private'];
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})?$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ─── state ────────────────────────────────────────────────────────────────

function newPassword() {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  const bytes = crypto.randomBytes(24);
  for (let i = 0; i < 24; i += 1) out += chars[bytes[i] % chars.length];
  return out;
}

function freshState() {
  return {
    mode: 'ok',
    seo: 'yoast',
    companion: false,
    wpVersion: '7.2',
    generator: true,
    mediaLimitBytes: 5 * 1024 * 1024,
    noAvif: false,
    nextId: 100,
    now: () => Date.now(),
    posts: new Map(),
    media: new Map(),
    categories: [
      { id: 1, name: 'Uncategorized', slug: 'uncategorized', parent: 0, description: '' },
      { id: 12, name: 'Guides', slug: 'guides', parent: 0, description: '' },
    ],
    tags: [
      { id: 45, name: 'seo', slug: 'seo', description: '' },
      { id: 46, name: 'agency', slug: 'agency', description: '' },
    ],
    appPasswords: USERS.map((u, i) => ({
      uuid: `6f1c2d3e-4a5b-4c6d-8e7f-00000000000${i}`,
      app_id: USER_APP_ID,
      name: 'Manual',
      userId: u.id,
      password: u.password,
      created: '2026-11-01T10:00:00',
      last_used: null,
      last_ip: null,
    })),
    homepageSeo: null,
    injections: [],
  };
}

// ─── helpers ──────────────────────────────────────────────────────────────

function slugify(s) {
  return String(s || '').toLowerCase().normalize('NFKD').replace(/\p{M}+/gu, '')
    .replace(/<[^>]*>/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 200);
}

function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function isObj(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function gmt(ms) {
  return new Date(ms).toISOString().slice(0, 19);
}

/** Core kses for users without unfiltered_html (the parts that matter here). */
function kses(html) {
  return String(html)
    .replace(/<(script|style|iframe|svg)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/<(script|style|iframe|svg)\b[^>]*\/?>/gi, '')
    .replace(/\s(srcset|sizes)\s*=\s*"[^"]*"/gi, '');
}

function wpError(status, code, message, extra = {}) {
  return { status, json: { code, message, data: { status, ...extra } } };
}

const NO_ROUTE = () => wpError(404, 'rest_no_route', 'No route was found matching the URL and request method.');

/** _fields: keep listed top-level keys ('a.b' keeps 'a'); _links only when asked. */
function pickFields(obj, fields) {
  if (!fields) return obj;
  const keep = new Set(String(fields).split(',').map((f) => f.trim().split('.')[0]).filter(Boolean));
  const one = (o) => {
    if (!isObj(o)) return o;
    const out = {};
    for (const k of Object.keys(o)) if (keep.has(k)) out[k] = o[k];
    return out;
  };
  return Array.isArray(obj) ? obj.map(one) : one(obj);
}

// ─── server ───────────────────────────────────────────────────────────────

async function start(opts = {}) {
  let state = freshState();
  Object.assign(state, opts.state || {});
  const requests = [];
  let server;

  const isPlain = () => state.mode === 'plain_permalinks';
  const restBase = () => (isPlain() ? `${SITE}/?rest_route=/` : `${SITE}/wp-json/`);

  function capsFor(user) {
    if (!user) return {};
    const role = state.mode === 'forbidden' ? 'subscriber' : user.role;
    const caps = {};
    for (const c of ROLE_CAPS[role]) caps[c] = true;
    return caps;
  }

  function namespaces() {
    const ns = ['oembed/1.0', 'wp/v2', 'wp-site-health/v1', 'wp-block-editor/v1', 'wp-abilities/v1'];
    ns.push(...(SEO_NAMESPACES[state.seo] || []));
    if (state.companion) ns.push('suparank/v1');
    return ns;
  }

  /** Meta keys registered for REST on posts (what OPTIONS shows). */
  function writableMeta() {
    const keys = new Set(['footnotes']);
    const add = (o) => Object.values(o || {}).forEach((k) => keys.add(k));
    if (state.seo === 'yoast' || state.seo === 'seopress') add(SEO_KEYS[state.seo]);
    if (state.companion && ['yoast_old', 'rankmath', 'tsf'].includes(state.seo)) add(SEO_KEYS[state.seo]);
    return keys;
  }

  function postLink(p) {
    if (p.status !== 'publish') return `${SITE}/?p=${p.id}`;
    return isPlain() ? `${SITE}/?p=${p.id}` : `${SITE}/blog/${p.slug}/`;
  }

  function canEditPost(user, p) {
    const caps = capsFor(user);
    if (!caps.edit_posts) return false;
    if (p.author !== user.id && !caps.edit_others_posts) return false;
    if (p.status === 'publish' && !caps.edit_published_posts) return false;
    return true;
  }

  function uniqueSlug(slug, id) {
    let candidate = slug;
    let n = 2;
    const taken = (s) => [...state.posts.values()].some((p) => p.id !== id && p.slug === s && p.status !== 'trash');
    while (taken(candidate)) { candidate = `${slug}-${n}`; n += 1; }
    return candidate;
  }

  function postJson(p, { edit, user }) {
    const caps = capsFor(user);
    const meta = { footnotes: '' };
    if (edit) {
      for (const k of writableMeta()) if (k !== 'footnotes') meta[k] = p.meta[k] == null ? '' : p.meta[k];
    }
    const out = {
      id: p.id,
      date: p.date,
      date_gmt: p.date_gmt,
      guid: { rendered: `${SITE}/?p=${p.id}` },
      modified: p.modified_gmt,
      modified_gmt: p.modified_gmt,
      password: '',
      slug: p.slug,
      status: p.status,
      type: 'post',
      link: postLink(p),
      title: { rendered: escapeHtml(p.title) },
      content: { rendered: p.content, protected: false },
      excerpt: { rendered: p.excerpt ? `<p>${p.excerpt}</p>\n` : '', protected: false },
      author: p.author,
      featured_media: p.featured_media,
      comment_status: 'open',
      ping_status: 'open',
      sticky: false,
      template: '',
      format: 'standard',
      meta,
      categories: p.categories,
      tags: p.tags,
      class_list: [`post-${p.id}`, 'post', 'type-post', `status-${p.status}`],
    };
    if (edit) {
      out.guid.raw = out.guid.rendered;
      out.title.raw = p.title;
      out.content.raw = p.content;
      out.content.block_version = 0;
      out.excerpt.raw = p.excerpt;
      out.permalink_template = isPlain() ? `${SITE}/?p=${p.id}` : `${SITE}/blog/%postname%/`;
      out.generated_slug = slugify(p.title);
    }
    if (state.seo === 'aioseo') {
      out.aioseo_meta_data = { post_id: p.id, title: p.aioseo.title ?? null, description: p.aioseo.description ?? null, focus_keyword: p.aioseo.focus_keyword ?? null, keyphrases: null };
    }
    const self = `${restBase()}wp/v2/posts/${p.id}`;
    out._links = {
      self: [{ href: self, targetHints: { allow: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] } }],
      ...(edit && caps.publish_posts ? { 'wp:action-publish': [{ href: self }] } : {}),
      ...(edit && caps.unfiltered_html ? { 'wp:action-unfiltered-html': [{ href: self }] } : {}),
      curies: [{ name: 'wp', href: 'https://api.w.org/{rel}', templated: true }],
    };
    if (state.mode === 'contract_changed') {
      // A future release renames the field the adapter relies on.
      out.permalink = out.link;
      delete out.link;
    }
    return out;
  }

  function mediaJson(m) {
    const out = {
      id: m.id,
      date: m.date,
      slug: m.slug,
      status: 'inherit',
      type: 'attachment',
      link: `${SITE}/${m.slug}/`,
      title: { raw: m.title, rendered: escapeHtml(m.title) },
      author: m.author,
      alt_text: m.alt_text,
      caption: { raw: m.caption, rendered: m.caption ? `<p>${escapeHtml(m.caption)}</p>\n` : '' },
      description: { raw: '', rendered: '' },
      media_type: 'image',
      mime_type: m.mime,
      media_details: { width: 1200, height: 800, file: `2026/12/${m.filename}`, filesize: m.size, sizes: {} },
      post: null,
      source_url: m.source_url,
    };
    if (state.mode === 'contract_changed') {
      out.url = out.source_url;
      delete out.source_url;
    }
    return out;
  }

  function indexJson() {
    const insecure = state.mode === 'insecure';
    const authentication = state.mode === 'app_passwords_disabled' || insecure
      ? []
      : { 'application-passwords': { endpoints: { authorization: `${SITE}/wp-admin/authorize-application.php` } } };
    return {
      name: 'WP Test &amp; Friends',
      description: 'Just another WordPress site',
      url: insecure ? `http://${HOST}` : SITE,
      home: insecure ? `http://${HOST}` : SITE,
      gmt_offset: '7',
      timezone_string: 'Asia/Bangkok',
      page_for_posts: 0,
      page_on_front: 0,
      show_on_front: 'posts',
      namespaces: namespaces(),
      authentication,
      routes: { '/': { namespace: '', methods: ['GET'] }, '/wp/v2/posts': { namespace: 'wp/v2', methods: ['GET', 'POST'] } },
    };
  }

  function companionStatusJson(user) {
    const slug = COMPANION_SLUG[state.seo];
    const keys = SEO_KEYS[state.seo] || {};
    const fields = {};
    for (const [f, k] of Object.entries(keys)) {
      fields[f] = { meta_key: k, registered_by: { post: state.seo === 'yoast' || state.seo === 'seopress' ? 'seo-plugin' : 'suparank-connector', page: 'suparank-connector' } };
    }
    const plugins = slug && state.seo !== 'rankmath_unconfigured' ? [{
      slug,
      name: COMPANION_NAME[state.seo] || slug,
      version: '1.0.0',
      write_via: state.seo === 'aioseo' ? 'aioseo_meta_data' : 'meta',
      output_enabled: state.seo === 'rankmath' ? true : null,
      fields: state.seo === 'aioseo' ? {} : fields,
    }] : [];
    return {
      connector_version: '1.0.0',
      wordpress_version: state.wpVersion,
      php_version: '8.3.37',
      multisite: false,
      environment_type: 'production',
      site_url: SITE,
      home_url: SITE,
      seo_plugin: plugins[0] ? plugins[0].slug : null,
      seo_plugins: plugins,
      rest_post_types: ['post', 'page'],
      user: { id: user.id, roles: [user.role], capabilities: capsFor(user) },
      server_time_gmt: new Date(state.now()).toISOString(),
    };
  }

  /** Basic auth as core does it: login or email, non-alphanumerics stripped. */
  function authenticate(req) {
    if (state.mode === 'strip_auth' || state.mode === 'app_passwords_disabled') return { user: null };
    const h = req.headers.authorization;
    if (!h) return { user: null };
    const m = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(String(h));
    if (!m) return { user: null };
    const decoded = Buffer.from(m[1], 'base64').toString('utf8');
    const at = decoded.indexOf(':');
    if (at < 0) return { user: null };
    const login = decoded.slice(0, at);
    const pw = decoded.slice(at + 1).replace(/[^a-z\d]/gi, '');
    if (state.mode === 'invalid_auth') return { error: wpError(401, 'incorrect_password', 'The provided password is an invalid application password.') };
    const user = USERS.find((u) => u.login === login || u.email === login);
    if (!user) {
      return login.includes('@')
        ? { error: wpError(401, 'invalid_email', 'Unknown email address. Check again or try your username.') }
        : { error: wpError(401, 'invalid_username', 'Unknown username. Check again or try your email address.') };
    }
    const ap = state.appPasswords.find((a) => a.userId === user.id && a.password === pw);
    if (!ap) return { error: wpError(401, 'incorrect_password', 'The provided password is an invalid application password.') };
    ap.last_used = gmt(state.now());
    ap.last_ip = '127.0.0.1';
    return { user, ap };
  }

  // ─── REST routes ──────────────────────────────────────────────────────

  function restRoute(method, route, q, body, auth) {
    const user = auth.user;
    const caps = capsFor(user);
    const edit = q.get('context') === 'edit';
    let m;

    if (route === '/' && method === 'GET') return { status: 200, json: indexJson() };

    if (route === '/wp/v2/users/me' && method === 'GET') {
      if (!user) return wpError(401, 'rest_not_logged_in', 'You are not currently logged in.');
      const full = {
        id: user.id, username: user.login, name: user.name, slug: user.login, email: user.email, locale: 'en_US',
        roles: [state.mode === 'forbidden' ? 'subscriber' : user.role], capabilities: caps,
        extra_capabilities: { [user.role]: true }, avatar_urls: {},
      };
      const out = edit ? full : { id: user.id, name: user.name, slug: user.login, avatar_urls: {} };
      if (state.mode === 'contract_changed') {
        out.caps = out.capabilities;
        delete out.capabilities;
      }
      return { status: 200, json: out };
    }

    if (route === '/wp/v2/users/me/application-passwords/introspect' && method === 'GET') {
      if (!user) return wpError(401, 'rest_not_logged_in', 'You are not currently logged in.');
      if (!auth.ap) return wpError(404, 'rest_no_authenticated_app_password', 'Cannot introspect application password.');
      const { uuid, app_id, name, created, last_used, last_ip } = auth.ap;
      return { status: 200, json: { uuid, app_id, name, created, last_used, last_ip } };
    }

    if ((m = /^\/wp\/v2\/users\/me\/application-passwords\/([0-9a-f-]+)$/i.exec(route)) && method === 'DELETE') {
      if (!user) return wpError(401, 'rest_not_logged_in', 'You are not currently logged in.');
      const i = state.appPasswords.findIndex((a) => a.uuid === m[1] && a.userId === user.id);
      if (i < 0) return wpError(404, 'application_password_not_found', 'Application password not found.');
      const [previous] = state.appPasswords.splice(i, 1);
      return { status: 200, json: { deleted: true, previous: { uuid: previous.uuid, app_id: previous.app_id, name: previous.name } } };
    }

    if (route === '/wp/v2/users' && method === 'GET') {
      if (q.get('who') === 'authors') {
        if (!user) return wpError(401, 'rest_forbidden_who', 'Sorry, you are not allowed to query users by this parameter.');
        if (!caps.edit_posts) return wpError(403, 'rest_forbidden_who', 'Sorry, you are not allowed to query users by this parameter.');
        const list = USERS.filter((u) => ['editor', 'author', 'contributor'].includes(u.role))
          .map((u) => ({ id: u.id, name: u.name, slug: u.login, avatar_urls: {} }));
        return { status: 200, json: list, headers: { 'x-wp-total': String(list.length), 'x-wp-totalpages': '1' } };
      }
      return { status: 200, json: [] };
    }

    if (route === '/wp/v2/types' && method === 'GET') {
      return { status: 200, json: { post: { slug: 'post', name: 'Posts', rest_base: 'posts', rest_namespace: 'wp/v2', taxonomies: ['category', 'post_tag'] } } };
    }

    if ((m = /^\/wp\/v2\/(categories|tags)$/.exec(route))) {
      const list = m[1] === 'categories' ? state.categories : state.tags;
      if (method === 'GET') {
        const perPage = Number(q.get('per_page') || 10);
        if (!(perPage >= 1 && perPage <= 100)) return wpError(400, 'rest_invalid_param', 'Invalid parameter(s): per_page', { params: { per_page: 'per_page must be between 1 (inclusive) and 100 (inclusive)' } });
        const page = Number(q.get('page') || 1);
        let items = [...list];
        const search = q.get('search');
        if (search) items = items.filter((t) => t.name.toLowerCase().includes(search.toLowerCase()));
        if (q.get('orderby') === 'count') items.sort((a, b) => (b.count || 0) - (a.count || 0));
        else items.sort((a, b) => a.name.localeCompare(b.name));
        const total = items.length;
        const pages = Math.max(1, Math.ceil(total / perPage));
        if (page > pages) return wpError(400, 'rest_post_invalid_page_number', 'The page number requested is larger than the number of pages available.');
        const slice = items.slice((page - 1) * perPage, page * perPage).map((t) => ({
          id: t.id, count: t.count || 0, description: t.description, link: `${SITE}/${m[1] === 'categories' ? 'category' : 'tag'}/${t.slug}/`,
          name: escapeHtml(t.name).replace(/&quot;/g, '"'), slug: t.slug, taxonomy: m[1] === 'categories' ? 'category' : 'post_tag',
          ...(m[1] === 'categories' ? { parent: t.parent } : {}), meta: [],
        }));
        return { status: 200, json: slice, headers: { 'x-wp-total': String(total), 'x-wp-totalpages': String(pages) } };
      }
      if (method === 'POST') {
        if (!user) return wpError(401, 'rest_cannot_create', 'Sorry, you are not allowed to create terms in this taxonomy.');
        const allowed = m[1] === 'categories' ? caps.manage_categories : caps.edit_posts;
        if (!allowed) return wpError(403, 'rest_cannot_create', 'Sorry, you are not allowed to create terms in this taxonomy.');
        if (!isObj(body) || typeof body.name !== 'string' || !body.name.trim()) return wpError(400, 'rest_missing_callback_param', 'Missing parameter(s): name', { params: ['name'] });
        const dup = list.find((t) => t.name.toLowerCase() === body.name.trim().toLowerCase());
        if (dup) return wpError(400, 'term_exists', 'A term with the name provided already exists in this taxonomy.', { term_id: dup.id });
        const t = { id: state.nextId++, name: body.name.trim(), slug: slugify(body.name), parent: 0, description: '' };
        list.push(t);
        return { status: 201, json: { id: t.id, name: t.name, slug: t.slug, taxonomy: m[1] === 'categories' ? 'category' : 'post_tag', count: 0 }, headers: { location: `${restBase()}wp/v2/${m[1]}/${t.id}` } };
      }
    }

    if (route === '/wp/v2/posts' && method === 'OPTIONS') {
      const props = {};
      for (const k of writableMeta()) props[k] = { type: 'string', context: ['view', 'edit'] };
      return {
        status: 200,
        json: {
          namespace: 'wp/v2', methods: ['GET', 'POST'],
          endpoints: [{ methods: ['POST'], args: { title: {}, content: {}, status: {}, meta: {} } }],
          schema: { title: 'post', type: 'object', properties: { id: { type: 'integer' }, link: { type: 'string' }, meta: { type: 'object', properties: props } } },
        },
      };
    }
    if (route === '/wp/v2/media' && method === 'OPTIONS') {
      const args = { file: {}, alt_text: {}, caption: {} };
      if (Number(state.wpVersion) >= 7.1) args.url = { type: 'string', format: 'uri' };
      return { status: 200, json: { namespace: 'wp/v2', methods: ['GET', 'POST'], endpoints: [{ methods: ['POST'], args }] } };
    }

    if (route === '/wp/v2/media' && method === 'POST') return null; // handled with the raw body
    if ((m = /^\/wp\/v2\/media\/(\d+)$/.exec(route))) {
      const item = state.media.get(Number(m[1]));
      if (!item) return wpError(404, 'rest_post_invalid_id', 'Invalid post ID.');
      if (method === 'GET') return { status: 200, json: mediaJson(item) };
      if (['POST', 'PUT', 'PATCH'].includes(method)) {
        if (!user) return wpError(401, 'rest_cannot_edit', 'Sorry, you are not allowed to edit this post.');
        if (!caps.upload_files) return wpError(403, 'rest_cannot_edit', 'Sorry, you are not allowed to edit this post.');
        if (isObj(body)) {
          if (typeof body.alt_text === 'string') item.alt_text = body.alt_text;
          if (typeof body.caption === 'string') item.caption = body.caption;
          if (typeof body.title === 'string') item.title = body.title;
        }
        return { status: 200, json: mediaJson(item) };
      }
    }

    if (route === '/wp/v2/posts' && method === 'GET') return listPosts(q, user);
    if (route === '/wp/v2/posts' && method === 'POST') return createPost(body, user);
    if ((m = /^\/wp\/v2\/posts\/(\d+)$/.exec(route))) {
      const p = state.posts.get(Number(m[1]));
      if (method === 'GET') return getPost(p, q, user);
      if (['POST', 'PUT', 'PATCH'].includes(method)) return updatePost(p, body, user);
      if (method === 'DELETE') return deletePost(p, q, user);
    }

    if (route === '/rankmath/v1/updateMeta' && method === 'POST') {
      if (state.seo !== 'rankmath') return NO_ROUTE();
      if (!user) return wpError(401, 'rest_forbidden', 'Sorry, you are not allowed to do that.');
      if (!caps.rank_math_onpage_general) return wpError(403, 'rest_forbidden', 'Sorry, you are not allowed to edit SEO meta.');
      if (!isObj(body) || !['post', 'term', 'user'].includes(body.objectType)) return wpError(400, 'rest_invalid_param', 'Invalid parameter(s): objectType', { params: { objectType: 'objectType is not one of post, term, and user.' } });
      if (!Number.isInteger(body.objectID)) return wpError(400, 'rest_invalid_param', 'Invalid parameter(s): objectID', { params: { objectID: 'objectID is not of type integer.' } });
      if (!isObj(body.meta) || !Object.keys(body.meta).length) return wpError(400, 'rest_invalid_param', 'Invalid parameter(s): meta');
      if (body.objectID === 0) {
        state.homepageSeo = body.meta;
        return { status: 200, json: { slug: true, schemas: [] } };
      }
      const p = state.posts.get(body.objectID);
      if (!p) return wpError(404, 'rest_post_invalid_id', 'Invalid post ID.');
      if (!canEditPost(user, p)) return wpError(403, 'rest_cannot_edit', 'Sorry, you are not allowed to edit this post.');
      for (const [k, v] of Object.entries(body.meta)) {
        if (!k.startsWith('rank_math_')) continue;
        if (v === '' || v == null) delete p.meta[k];
        else p.meta[k] = String(v);
      }
      return { status: 200, json: { slug: true, schemas: [] } };
    }

    if (route === '/aioseo/v1/post' && method === 'POST') {
      if (state.seo !== 'aioseo') return NO_ROUTE();
      if (!isObj(body) || !body.id) return { status: 400, json: { success: false, message: 'Post ID is missing.' } };
      const p = state.posts.get(Number(body.id));
      if (p) for (const k of ['title', 'description', 'focus_keyword']) if (k in body) p.aioseo[k] = body[k];
      return { status: 200, json: { success: true, posts: Number(body.id) } };
    }

    if ((m = /^\/seopress\/v1\/posts\/(\d+)\/title-description-metas$/.exec(route)) && method === 'PUT') {
      if (state.seo !== 'seopress') return NO_ROUTE();
      const p = state.posts.get(Number(m[1]));
      if (!p) return wpError(404, 'rest_post_invalid_id', 'Invalid post ID.');
      if (isObj(body)) {
        if ('title' in body) p.meta._seopress_titles_title = body.title;
        if ('description' in body) p.meta._seopress_titles_desc = body.description;
      }
      return { status: 200, json: { code: 'success' } };
    }

    if (route === '/suparank/v1/status' && method === 'GET') {
      if (!state.companion) return NO_ROUTE();
      if (!user) return wpError(401, 'rest_forbidden', 'Sorry, you are not allowed to do that.');
      if (!caps.edit_posts) return wpError(403, 'rest_forbidden', 'Sorry, you are not allowed to do that.');
      return { status: 200, json: companionStatusJson(user) };
    }

    return NO_ROUTE();
  }

  function listPosts(q, user) {
    const caps = capsFor(user);
    const statuses = String(q.get('status') || 'publish').split(',').map((s) => s.trim()).filter(Boolean);
    if (statuses.some((s) => s !== 'publish')) {
      if (!user) return wpError(401, 'rest_forbidden_status', 'Status is forbidden.');
      if (!caps.edit_posts) return wpError(403, 'rest_forbidden_status', 'Status is forbidden.');
    }
    const edit = q.get('context') === 'edit';
    if (edit && !caps.edit_posts) return wpError(user ? 403 : 401, 'rest_forbidden_context', 'Sorry, you are not allowed to edit posts in this post type.');
    const perPage = Number(q.get('per_page') || 10);
    if (!(perPage >= 1 && perPage <= 100)) return wpError(400, 'rest_invalid_param', 'Invalid parameter(s): per_page');
    let items = [...state.posts.values()].filter((p) => statuses.includes(p.status));
    const slug = q.get('slug');
    if (slug) items = items.filter((p) => p.slug === slugify(slug) || p.slug === slug);
    // Core's default order: orderby=date, order=desc (newest first).
    const dir = q.get('order') === 'asc' ? 1 : -1;
    items.sort((a, b) => dir * (String(a.date_gmt).localeCompare(String(b.date_gmt)) || a.id - b.id));
    const out = items.slice(0, perPage).map((p) => postJson(p, { edit, user }));
    return { status: 200, json: out, headers: { 'x-wp-total': String(items.length), 'x-wp-totalpages': String(Math.max(1, Math.ceil(items.length / perPage))) } };
  }

  function getPost(p, q, user) {
    if (!p) return wpError(404, 'rest_post_invalid_id', 'Invalid post ID.');
    const edit = q.get('context') === 'edit';
    if (edit) {
      if (!user) return wpError(401, 'rest_forbidden_context', 'Sorry, you are not allowed to edit this post.');
      if (!canEditPost(user, p)) return wpError(403, 'rest_forbidden_context', 'Sorry, you are not allowed to edit this post.');
    } else if (p.status !== 'publish') {
      return wpError(user ? 403 : 401, 'rest_forbidden', 'Sorry, you are not allowed to do that.');
    }
    return { status: 200, json: postJson(p, { edit, user }) };
  }

  /** Applies the writable fields of a create or update. Returns a deferred error (core saves first). */
  function applyFields(p, body, user, { creating }) {
    const caps = capsFor(user);
    if ('title' in body) p.title = typeof body.title === 'string' ? body.title : String((body.title && body.title.raw) || '');
    if ('content' in body) p.content = typeof body.content === 'string' ? body.content : String((body.content && body.content.raw) || '');
    if ('excerpt' in body) p.excerpt = typeof body.excerpt === 'string' ? body.excerpt : '';
    if (!caps.unfiltered_html) {
      p.content = kses(p.content);
      p.title = p.title.replace(/<[^>]*>/g, '');
    }
    if ('author' in body) p.author = body.author;
    if ('categories' in body) p.categories = body.categories.filter((id) => state.categories.some((c) => c.id === id));
    if ('tags' in body) p.tags = body.tags.filter((id) => state.tags.some((t) => t.id === id));
    if (creating && !p.categories.length) p.categories = [1];
    if ('featured_media' in body) {
      // Core ignores an invalid id silently.
      p.featured_media = state.media.has(body.featured_media) ? body.featured_media : (creating ? 0 : p.featured_media);
    }
    if ('date_gmt' in body && body.date_gmt) {
      p.date_gmt = String(body.date_gmt).slice(0, 19);
      p.date = p.date_gmt;
    }
    if ('status' in body) {
      let st = body.status;
      const at = Date.parse(`${p.date_gmt}Z`);
      if (st === 'publish' && at > state.now() + 60000) st = 'future';
      if (st === 'future' && !(at > state.now() + 60000)) st = 'publish';
      p.status = st;
    }
    if ('slug' in body && typeof body.slug === 'string') p.slug = slugify(body.slug);
    if (p.status === 'publish' && !p.slug) p.slug = slugify(p.title) || String(p.id);
    // wp_unique_post_slug() returns early for draft, pending and auto-draft:
    // a draft keeps the slug it asked for even when a live post uses it. The
    // suffix (-2) comes when the post is published, scheduled or private.
    if (p.slug && !['draft', 'pending', 'auto-draft'].includes(p.status)) p.slug = uniqueSlug(p.slug, p.id);
    if (state.seo === 'aioseo' && 'aioseo_meta_data' in body) {
      if (!isObj(body.aioseo_meta_data)) {
        return wpError(400, 'rest_invalid_param', 'Invalid parameter(s): aioseo_meta_data', { params: { aioseo_meta_data: 'aioseo_meta_data is not of type object.' } });
      }
      for (const k of ['title', 'description', 'focus_keyword']) if (k in body.aioseo_meta_data) p.aioseo[k] = body.aioseo_meta_data[k];
    }
    let deferred = null;
    if ('meta' in body) {
      if (!isObj(body.meta)) return wpError(400, 'rest_invalid_param', 'Invalid parameter(s): meta', { params: { meta: 'meta is not of type object.' } });
      const writable = writableMeta();
      for (const [k, v] of Object.entries(body.meta)) {
        if (!writable.has(k)) continue; // unregistered keys are dropped without an error
        if (v === null) { delete p.meta[k]; continue; }
        if (typeof v !== 'string') {
          deferred = deferred || { status: 400, json: { code: 'rest_invalid_type', message: `meta.${k} is not of type string.`, data: { status: 400 }, additional_data: [{ param: `meta.${k}` }] } };
          continue;
        }
        p.meta[k] = k === '_seopress_analysis_target_kw' ? v.replace(/\s*,\s*/g, ',') : v;
      }
    }
    p.modified_gmt = gmt(state.now());
    return deferred;
  }

  function validatePostBody(body, user, existing) {
    const caps = capsFor(user);
    if ('status' in body && !STATUSES.includes(body.status)) {
      return wpError(400, 'rest_invalid_param', 'Invalid parameter(s): status', {
        params: { status: 'status is not one of publish, future, draft, pending, and private.' },
        details: { status: { code: 'rest_not_in_enum', message: 'status is not one of publish, future, draft, pending, and private.', data: null } },
      });
    }
    for (const k of ['date', 'date_gmt']) {
      if (k in body && body[k] !== null && !RFC3339.test(String(body[k]))) return wpError(400, 'rest_invalid_param', `Invalid parameter(s): ${k}`, { params: { [k]: 'Invalid date.' } });
    }
    for (const k of ['categories', 'tags']) {
      if (k in body && (!Array.isArray(body[k]) || body[k].some((v) => !Number.isInteger(v)))) {
        return wpError(400, 'rest_invalid_param', `Invalid parameter(s): ${k}`, { params: { [k]: `${k}[0] is not of type integer.` } });
      }
    }
    const goingLive = ['publish', 'future', 'private'].includes(body.status) && (!existing || existing.status !== body.status);
    if (goingLive && !caps.publish_posts) return wpError(403, 'rest_cannot_publish', 'Sorry, you are not allowed to publish posts in this post type.');
    if ('author' in body && body.author !== user.id) {
      if (!caps.edit_others_posts) return wpError(403, 'rest_cannot_edit_others', 'Sorry, you are not allowed to create posts as this user.');
      if (!USERS.some((u) => u.id === body.author && u.role !== 'subscriber')) return wpError(400, 'rest_invalid_author', 'Invalid author ID.');
    }
    return null;
  }

  function createPost(body, user) {
    if (!user) return wpError(401, 'rest_cannot_create', 'Sorry, you are not allowed to create posts as this user.');
    if (!capsFor(user).edit_posts) return wpError(403, 'rest_cannot_create', 'Sorry, you are not allowed to create posts as this user.');
    if (!isObj(body)) return wpError(400, 'rest_invalid_json', 'Invalid JSON body passed.');
    if (body.id) return wpError(400, 'rest_post_exists', 'Cannot create existing post.');
    const bad = validatePostBody(body, user, null);
    if (bad) return bad;
    const now = gmt(state.now());
    const p = {
      id: state.nextId++, date: now, date_gmt: now, modified_gmt: now, slug: '', status: 'draft', title: '', content: '', excerpt: '',
      author: user.id, featured_media: 0, categories: [], tags: [], meta: {}, aioseo: {},
    };
    state.posts.set(p.id, p);
    const deferred = applyFields(p, { status: 'draft', ...body }, user, { creating: true });
    if (deferred) return deferred; // the post exists anyway (no rollback in core)
    return { status: 201, json: postJson(p, { edit: true, user }), headers: { location: `${restBase()}wp/v2/posts/${p.id}` } };
  }

  function updatePost(p, body, user) {
    if (!p) return wpError(404, 'rest_post_invalid_id', 'Invalid post ID.');
    if (!user) return wpError(401, 'rest_cannot_edit', 'Sorry, you are not allowed to edit this post.');
    if (!canEditPost(user, p)) return wpError(403, 'rest_cannot_edit', 'Sorry, you are not allowed to edit this post.');
    if (!isObj(body)) return wpError(400, 'rest_invalid_json', 'Invalid JSON body passed.');
    const bad = validatePostBody(body, user, p);
    if (bad) return bad;
    const deferred = applyFields(p, body, user, { creating: false });
    if (deferred) return deferred;
    return { status: 200, json: postJson(p, { edit: true, user }) };
  }

  function deletePost(p, q, user) {
    if (!p) return wpError(404, 'rest_post_invalid_id', 'Invalid post ID.');
    if (!user || !canEditPost(user, p)) return wpError(user ? 403 : 401, 'rest_user_cannot_delete_post', 'Sorry, you are not allowed to delete this post.');
    if (q.get('force') === 'true') {
      state.posts.delete(p.id);
      return { status: 200, json: { deleted: true, previous: postJson(p, { edit: true, user }) } };
    }
    if (p.status === 'trash') return wpError(410, 'rest_already_trashed', 'The post has already been deleted.');
    p.status = 'trash';
    return { status: 200, json: postJson(p, { edit: true, user }) };
  }

  /** POST /wp/v2/media with a binary body (or a JSON url on 7.1+). */
  function uploadMedia(req, buf, user) {
    const caps = capsFor(user);
    if (!user) return wpError(401, 'rest_cannot_create', 'Sorry, you are not allowed to upload media on this site.');
    if (!caps.upload_files) return wpError(403, 'rest_cannot_create', 'Sorry, you are not allowed to upload media on this site.');
    const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (type === 'application/json') {
      let body = null;
      try { body = JSON.parse(buf.toString('utf8')); } catch { return wpError(400, 'rest_invalid_json', 'Invalid JSON body passed.'); }
      if (!body || !body.url || Number(state.wpVersion) < 7.1) return wpError(400, 'rest_upload_no_data', 'No data supplied.');
      let u;
      try { u = new URL(body.url); } catch { return wpError(400, 'rest_invalid_url', 'The provided URL is not valid.'); }
      if (!/^https?:$/.test(u.protocol) || /^(localhost|127\.|10\.|192\.168\.)/.test(u.hostname)) return wpError(400, 'rest_invalid_url', 'The provided URL is not valid.');
      if (!/\.(jpe?g|png|gif|webp|avif)$/i.test(u.pathname)) return wpError(400, 'rest_invalid_url', 'The provided URL does not point to a supported image file.');
      return storeMedia({ filename: u.pathname.split('/').pop(), mime: 'image/jpeg', size: 1000, user, alt: body.alt_text || '' });
    }
    if (!buf.length) return wpError(400, 'rest_upload_no_data', 'No data supplied.');
    if (!type) return wpError(400, 'rest_upload_no_content_type', 'No Content-Type supplied.');
    const cd = req.headers['content-disposition'];
    if (!cd) return wpError(400, 'rest_upload_no_content_disposition', 'No Content-Disposition supplied.');
    const fm = /^attachment;\s*filename="?([^";]+)"?/i.exec(String(cd));
    if (!fm) return wpError(400, 'rest_upload_invalid_disposition', 'Invalid Content-Disposition supplied. Content-Disposition needs to be formatted as `attachment; filename="image.png"` or similar.');
    if (req.headers['content-md5'] && crypto.createHash('md5').update(buf).digest('hex') !== req.headers['content-md5']) {
      return wpError(412, 'rest_upload_hash_mismatch', 'Content hash did not match expected.');
    }
    if (type === 'image/svg+xml') return wpError(400, 'rest_upload_invalid_file_type', 'Sorry, you are not allowed to upload this file type.');
    if (type === 'image/avif' && state.noAvif) {
      return wpError(400, 'rest_upload_image_type_not_supported', 'The web server cannot generate responsive image sizes for this image. Convert it to JPEG or PNG before uploading.');
    }
    return storeMedia({ filename: fm[1], mime: type, size: buf.length, user });
  }

  function storeMedia({ filename, mime, size, user, alt = '' }) {
    const id = state.nextId++;
    const safe = String(filename).toLowerCase().replace(/[^a-z0-9._-]+/g, '-');
    const m = {
      id, date: gmt(state.now()), slug: safe.replace(/\.[a-z0-9]+$/, ''), title: safe.replace(/\.[a-z0-9]+$/, ''), author: user.id,
      alt_text: alt, caption: '', mime, size, filename: safe, source_url: `${SITE}/wp-content/uploads/2026/12/${safe}`,
    };
    state.media.set(id, m);
    return { status: 201, json: mediaJson(m), headers: { location: `${restBase()}wp/v2/media/${id}` } };
  }

  // ─── site pages ───────────────────────────────────────────────────────

  function htmlPage(status, body, headers = {}) {
    return { status, headers: { 'content-type': 'text/html; charset=UTF-8', ...headers }, body };
  }

  function sitePage(method, path, q) {
    if (path === '/' || path === '') {
      if (state.mode === 'not_wordpress') return htmlPage(200, '<!doctype html><html><head><title>Plain site</title></head><body>Hello</body></html>');
      const root = restBase();
      const gen = state.generator ? `<meta name="generator" content="WordPress ${state.wpVersion}" />` : '';
      return htmlPage(200, `<!doctype html><html><head><title>WP Test</title><link rel='https://api.w.org/' href='${root}' />${gen}</head><body><h1>WP Test</h1></body></html>`, {
        link: `<${root}>; rel="https://api.w.org/"`,
      });
    }
    if (path === '/feed/' && state.mode !== 'not_wordpress') {
      const gen = state.generator ? `<generator>https://wordpress.org/?v=${state.wpVersion}</generator>` : '';
      return { status: 200, headers: { 'content-type': 'application/rss+xml; charset=UTF-8' }, body: `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>WP Test</title>${gen}</channel></rss>` };
    }
    if (path === '/wp-admin/authorize-application.php' && method === 'GET') return authorizePage(q);
    const m = /^\/blog\/([^/]+)\/$/.exec(path);
    if (m) {
      const p = [...state.posts.values()].find((x) => x.slug === m[1] && x.status === 'publish');
      if (p) return htmlPage(200, `<!doctype html><html><head><title>${escapeHtml(p.title)}</title></head><body>${p.content}</body></html>`);
    }
    return htmlPage(404, '<!doctype html><html><head><title>Page not found</title></head><body><h1>Not Found</h1></body></html>');
  }

  function secureRedirect(url) {
    try {
      const u = new URL(url);
      if (u.protocol === 'javascript:' || u.protocol === 'data:') return false;
      if (u.protocol === 'http:') return u.hostname === '127.0.0.1' || u.hostname === '[::1]';
      return true;
    } catch {
      return false;
    }
  }

  function withQuery(url, params) {
    const u = new URL(url);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    return u.href;
  }

  /** wp-admin/authorize-application.php with a test hook for the user's decision. */
  function authorizePage(q) {
    const appId = q.get('app_id');
    const success = q.get('success_url');
    const reject = q.get('reject_url');
    if (appId && !UUID_RE.test(appId)) return htmlPage(200, '<h1>Cannot Authorize Application</h1><p>The application ID must be a UUID.</p>');
    for (const u of [success, reject]) {
      if (u && !secureRedirect(u)) return htmlPage(200, '<h1>Cannot Authorize Application</h1><p>The URL must be served over a secure connection.</p>');
    }
    const decision = q.get('__mock_decision') || 'approve';
    if (decision === 'disabled' || state.mode === 'app_passwords_disabled') {
      const back = reject ? withQuery(reject, { error: 'disabled' }) : `${SITE}/wp-admin/`;
      return htmlPage(501, `<p>Application passwords are not available.</p><a href="${escapeHtml(back)}">Go Back</a>`);
    }
    if (decision === 'reject') {
      return { status: 302, headers: { location: reject || withQuery(success, { success: 'false' }) }, body: '' };
    }
    const user = USERS.find((u) => u.login === (q.get('__mock_user') || 'editor-bot'));
    const password = newPassword();
    state.appPasswords.push({
      uuid: crypto.randomUUID(), app_id: appId || '', name: q.get('app_name') || 'App', userId: user.id, password,
      created: gmt(state.now()), last_used: null, last_ip: null,
    });
    const chunked = password.match(/.{4}/g).join(' ');
    const sep = success.includes('?') ? '&' : '?';
    const location = `${success}${sep}site_url=${encodeURIComponent(SITE)}&user_login=${encodeURIComponent(user.login)}&password=${encodeURIComponent(chunked)}`;
    return { status: 302, headers: { location }, body: '' };
  }

  // ─── dispatch ─────────────────────────────────────────────────────────

  function readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });
  }

  function takeInjection(method, route) {
    const i = state.injections.findIndex((inj) => (!inj.method || inj.method === method)
      && (inj.route instanceof RegExp ? inj.route.test(route || '') : inj.route === route));
    if (i < 0) return null;
    const inj = state.injections[i];
    inj.times -= 1;
    if (inj.times <= 0) state.injections.splice(i, 1);
    return inj;
  }

  /** Answers for the fault modes that sit in front of WordPress (host, WAF, CDN). */
  function frontDoor(isRest) {
    switch (state.mode) {
      case 'html_waf':
        return htmlPage(403, '<!DOCTYPE html><html><head><title>Just a moment...</title></head><body>Checking your browser. Cloudflare Ray ID: 8a1b2c3d4e5f</body></html>', {
          'cf-mitigated': 'challenge', server: 'cloudflare', 'cf-ray': '8a1b2c3d4e5f-SIN',
        });
      case 'rate_limited':
        return htmlPage(429, '<!DOCTYPE html><html><head><title>429 Too Many Requests</title></head><body><h1>Too Many Requests</h1></body></html>', { 'retry-after': '30' });
      case 'basic_auth_protected':
        return htmlPage(401, '<!DOCTYPE html><html><head><title>401 Authorization Required</title></head><body><h1>Authorization Required</h1></body></html>', {
          'www-authenticate': 'Basic realm="Staging"',
        });
      case 'server_error':
        return isRest
          ? { status: 500, json: { code: 'internal_server_error', message: '<p>There has been a critical error on this website.</p>', data: { status: 500 }, additional_errors: [] } }
          : htmlPage(500, '<p>There has been a critical error on this website.</p>');
      case 'maintenance':
        return isRest
          ? { status: 503, headers: { 'retry-after': '600' }, json: { code: 'wp_die', message: 'Briefly unavailable for scheduled maintenance. Check back in a minute.', data: { status: 503 }, additional_errors: [] } }
          : htmlPage(503, '<h1>Briefly unavailable for scheduled maintenance. Check back in a minute.</h1>', { 'retry-after': '600' });
      default:
        return null;
    }
  }

  async function handle(req, res) {
    const url = new URL(req.url, SITE);
    const method = req.method.toUpperCase();
    const buf = await readBody(req);
    let route = null;
    let viaPretty = false;
    if (url.pathname === '/wp-json' || url.pathname.startsWith('/wp-json/')) {
      route = url.pathname.slice('/wp-json'.length) || '/';
      viaPretty = true;
    } else if (url.searchParams.has('rest_route')) {
      route = url.searchParams.get('rest_route') || '/';
    }
    const auth = route ? authenticate(req) : { user: null };
    const entry = {
      method,
      path: url.pathname,
      route,
      query: Object.fromEntries([...url.searchParams].filter(([k]) => k !== 'password')),
      host: req.headers.host,
      auth: auth.user ? auth.user.login : null,
      hasAuthorization: !!req.headers.authorization,
      contentType: req.headers['content-type'] || null,
      contentDisposition: req.headers['content-disposition'] || null,
      bodyLength: buf.length,
      json: null,
      at: Date.now(),
    };
    if (/json/i.test(entry.contentType || '')) {
      try { entry.json = JSON.parse(buf.toString('utf8')); } catch { entry.json = undefined; }
    }
    requests.push(entry);

    let out;
    const injected = takeInjection(method, route);
    if (injected) {
      out = { status: injected.status || 200, headers: injected.headers || {}, json: injected.json, body: injected.body };
    } else if (!route) {
      out = frontDoor(false) || sitePage(method, url.pathname, url.searchParams);
    } else if ((viaPretty && isPlain()) || state.mode === 'not_wordpress') {
      out = htmlPage(404, '<!doctype html><html><head><title>Page not found</title></head><body><h1>Not Found</h1></body></html>');
    } else if ((out = frontDoor(true))) {
      // fault mode answered
    } else if (method === 'POST' && route === '/wp/v2/media' && buf.length > state.mediaLimitBytes) {
      // nginx client_max_body_size answers before PHP runs.
      out = htmlPage(413, '<html><head><title>413 Request Entity Too Large</title></head><body><center><h1>413 Request Entity Too Large</h1></center><hr><center>nginx</center></body></html>', { server: 'nginx' });
    } else if (auth.error) {
      out = auth.error;
    } else if (state.mode === 'rest_requires_login' && !auth.user) {
      out = wpError(401, 'rest_cannot_access', 'DRA: Only authenticated users can access the REST API.');
    } else if (method === 'POST' && route === '/wp/v2/media') {
      out = uploadMedia(req, buf, auth.user);
    } else {
      let body = null;
      if (buf.length && /json/i.test(entry.contentType || '')) {
        try { body = JSON.parse(buf.toString('utf8')); } catch { body = undefined; }
      }
      if (body === undefined) out = wpError(400, 'rest_invalid_json', 'Invalid JSON body passed.');
      else out = restRoute(method, route, url.searchParams, body || {}, auth);
      if (out && out.json !== undefined && url.searchParams.get('_fields') && out.status < 300) {
        out.json = pickFields(out.json, url.searchParams.get('_fields'));
      }
    }

    const headers = { ...(out.headers || {}) };
    if (route && state.mode === 'deprecation') {
      headers.deprecation = '@1798761600';
      headers.sunset = 'Fri, 31 Dec 2027 23:59:59 GMT';
      headers['x-wp-deprecatedparam'] = 'who (since 5.9.0; Use capabilities instead.)';
    }
    let payload;
    if (out.json !== undefined) {
      payload = Buffer.from(JSON.stringify(out.json), 'utf8');
      if (!headers['content-type']) headers['content-type'] = 'application/json; charset=UTF-8';
      if (route) {
        headers['x-robots-tag'] = 'noindex';
        headers['access-control-expose-headers'] = 'X-WP-Total, X-WP-TotalPages, Link';
      }
    } else {
      payload = Buffer.isBuffer(out.body) ? out.body : Buffer.from(String(out.body == null ? '' : out.body), 'utf8');
    }
    res.writeHead(out.status, { 'content-length': payload.length, ...headers });
    res.end(method === 'HEAD' ? undefined : payload);
  }

  server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end(`fake wordpress error: ${err && err.message}`);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    port,
    host: HOST,
    siteUrl: SITE,
    hostMap: { [HOST]: `127.0.0.1:${port}` },
    get state() { return state; },
    requests,
    setMode(mode) {
      if (!MODES.includes(mode)) throw new Error(`unknown fake mode ${mode}`);
      state.mode = mode;
    },
    setSeo(profile, { companion = false } = {}) {
      if (!SEO_PROFILES.includes(profile)) throw new Error(`unknown seo profile ${profile}`);
      state.seo = profile;
      state.companion = !!companion;
    },
    inject({ method, route, status, headers, json, body, times = 1 }) {
      state.injections.push({ method, route, status, headers, json, body, times });
    },
    clearRequests() { requests.length = 0; },
    reset() {
      state = freshState();
      requests.length = 0;
    },
    close() {
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

module.exports = { start, USERS, MODES, SEO_PROFILES, USER_APP_ID, HOST, SITE };
