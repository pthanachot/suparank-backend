/**
 * Routes an impersonation session may never reach (wl-fix/SPEC.md D29).
 *
 * CONTRACT C7: BE-AUTH calls isDeniedForImpersonation(method, path) inside
 * authenticateToken when the token carries impersonatedBy and answers 403
 * { error, code: 'IMPERSONATION_FORBIDDEN' } when it returns true.
 *
 * Pass the FULL request path (req.originalUrl, or req.baseUrl + req.path).
 * The query string is ignored. Matching is case-insensitive and tolerant of a
 * trailing slash and repeated slashes, because Express routes those requests
 * to the same handler. Anything unparseable is denied (fail closed).
 *
 * Threat model: a short-lived support session must never be able to buy,
 * charge, seize, persist access, publish client data, or destroy data. The
 * list covers D29 (invites, role/scope changes, member removal, transfer,
 * leave, org delete, account delete/email change/password change, billing,
 * Connect, domains, sender domains, export/erasure) plus the persistence and
 * money routes the audit found next to them (brand, tenant email templates,
 * agency plans, workspace delete/move/members, report share links and
 * monthly report email settings, recipients and delivery actions, client
 * checkout, AI Audits).
 */

const MUTATING = ['POST', 'PUT', 'PATCH', 'DELETE'];
const ANY = ['GET', 'HEAD', 'OPTIONS', ...MUTATING];

// Every org-scoped route under /api/org/organizations/:orgId/...
const ORG = '/api/org/organizations/[^/]+';
const WS_NUM = '/api/workspace/[^/]+';
const WS_CRUD = '/api/workspaces/[^/]+';

/** [methods, regex source (anchored, matched against the normalized path)] */
const RULES = [
  // ── Members and invites (D29: invites, role/scope changes, member removal) ──
  [MUTATING, `${ORG}/members(/.*)?`],
  // Covers revoke and resend (POST .../invites/:inviteId/resend).
  [MUTATING, `${ORG}/invites(/.*)?`],
  // Accept by token, accept-mine and decline-mine (POST /api/invites/accept,
  // /api/invites/mine/:id/accept, /api/invites/mine/:id/decline) and any
  // future invite mutation. GET /lookup and GET /mine stay readable.
  [MUTATING, '/api/invites(/.*)?'],
  // ── Ownership (D29: transfer, leave) ──
  [MUTATING, `${ORG}/transfer-ownership`],
  [MUTATING, `${ORG}/leave`],
  // ── Org delete and erase (D29) ──
  [['DELETE'], '/api/organizations/[^/]+'],
  [MUTATING, `${ORG}/erase`],
  // ── Data export and erasure (D29) ──
  [ANY, `${ORG}/export`],
  [ANY, `${WS_NUM}/export`],
  [MUTATING, `${WS_NUM}/erase`],
  // ── Account (D29: delete, email change, password change) ──
  [MUTATING, '/api/users/me(/.*)?'],
  [MUTATING, '/api/users/change-password'],
  // The email change is a field of PUT /api/users/profile. The body is not
  // visible here, so the whole profile write is denied (fail closed).
  [MUTATING, '/api/users/profile'],
  [MUTATING, '/api/users/accounts(/.*)?'],
  // ── Billing (D29: checkout, portal, cancel, seats, top-up) ──
  [MUTATING, '/api/billing(/.*)?'],
  [MUTATING, '/api/tenant/checkout(/.*)?'],
  // ── Connect and agency plans (D29: Connect onboard/disconnect; plans move money) ──
  [MUTATING, `${ORG}/connect(/.*)?`],
  [MUTATING, `${ORG}/agency-plans(/.*)?`],
  // Agency console actions (detach a client cancels its subscription).
  [MUTATING, `${ORG}/console(/.*)?`],
  // ── Domains and sender domains (D29) ──
  [MUTATING, `${ORG}/domains(/.*)?`],
  [MUTATING, `${ORG}/email-domain(/.*)?`],
  // ── Client-facing identity (persistence the client sees) ──
  [MUTATING, `${ORG}/brand(/.*)?`],
  [MUTATING, `${ORG}/email-templates(/.*)?`],
  // ── Workspaces: delete, move, legacy member grants ──
  [['DELETE'], WS_CRUD],
  [MUTATING, `${WS_CRUD}/move`],
  [MUTATING, `${WS_CRUD}/members(/.*)?`],
  // ── Publishing client data to outsiders ──
  [['POST', 'PUT', 'PATCH'], `${WS_NUM}/reports/[^/]+/share`],
  // Client Dashboard: publish changes the client's page, share opens it to
  // anybody with the link, mail sends it to people. Turning the link off,
  // removing a person and looking at the e-mail stay possible.
  [['POST', 'PUT', 'PATCH'], `${WS_NUM}/client-dashboards/[^/]+/(?:publish|share(?:/.*)?|mail(?:/(?:people|test))?)`],
  // Monthly report email: settings, contacts, and (R2-10) the delivery
  // actions approve, pause, resume and resend, which release a report to
  // the client's recipients in the agency's name.
  [MUTATING, `${WS_NUM}/report-email(/.*)?`],
  // ── AI Visits (aiv/SPEC.md): the server key is a persistent credential for
  // the client's ingest, so a support session may not read it (install
  // snippets, the pre-configured plugin zip) or replace it (rotate), and may
  // not delete a tracked site with its data. Dashboards and setup status
  // stay readable for support work. Adding a website is denied too: its
  // answer carries the new site's server key.
  [['POST'], `${WS_NUM}/ai-visits`],
  [ANY, `${WS_NUM}/ai-visits/[^/]+/install`],
  [ANY, `${WS_NUM}/ai-visits/[^/]+/plugin\\.zip`],
  [MUTATING, `${WS_NUM}/ai-visits/[^/]+/rotate`],
  [['DELETE'], `${WS_NUM}/ai-visits/[^/]+`],
  // ── AI Audits (aud/SPEC.md): a run spends the agency's allowance and can
  // email the prospect, the page and the links publish in the agency's name,
  // the webhook sends leads elsewhere, convert creates a client. Every write
  // is denied except correcting a lead (PUT leads/:id) and the free question
  // preview. The CSV takes personal data out, like the exports above.
  [MUTATING, `${ORG}/visibility-audits(?!/(?:leads/[^/]+|questions/preview)$)(/.*)?`],
  [['DELETE'], `${ORG}/visibility-audits/leads/[^/]+`],
  [ANY, `${ORG}/visibility-audits/leads/export`],
].map(([methods, src]) => ({ methods: new Set(methods), re: new RegExp(`^${src}$`, 'i') }));

/** Strip the query, collapse repeated slashes, drop trailing slashes. Returns
 *  null for anything that is not a plain absolute path. */
function normalizePath(path) {
  if (typeof path !== 'string' || !path) return null;
  let p = path.split('?')[0].split('#')[0];
  if (!p.startsWith('/')) return null;
  p = p.replace(/\/{2,}/g, '/');
  if (p.length > 1) p = p.replace(/\/+$/, '');
  // Percent-encoded slashes or dots could dodge the patterns: deny them.
  if (/%2f|%2e|%5c|\\/i.test(p)) return null;
  return p;
}

/** @returns {boolean} true when this method + path is off-limits to impersonation. */
function isDeniedForImpersonation(method, path) {
  const m = typeof method === 'string' ? method.toUpperCase() : '';
  const p = normalizePath(path);
  if (!m || !p) return true; // fail closed
  return RULES.some((r) => r.methods.has(m) && r.re.test(p));
}

module.exports = { isDeniedForImpersonation, normalizePath, _RULES: RULES };
