/**
 * Canonical email (P17, px/SPEC.md; billing map 3.10 D17).
 *
 * One mailbox can be reached through many spellings. The canonical form maps
 * them to one key so a repeat signup can be recognised:
 *  - gmail.com and googlemail.com (one Google mailbox): lowercase, drop the
 *    "+tag", drop every dot in the local part, domain becomes gmail.com.
 *  - every other domain: lowercase, drop the "+tag". Dots are kept, because
 *    most providers treat a.b and ab as different mailboxes.
 *
 * Used only to DETECT repeats (User.emailCanonical). The login email is never
 * rewritten. Returns '' for anything that is not an address.
 */

const GOOGLE_DOMAINS = new Set(['gmail.com', 'googlemail.com']);

function canonicalizeEmail(email) {
  const s = String(email == null ? '' : email).trim().toLowerCase();
  const at = s.lastIndexOf('@');
  if (at < 1 || at === s.length - 1) return '';
  let local = s.slice(0, at);
  let domain = s.slice(at + 1).replace(/\.+$/, '');
  if (!domain) return '';

  const plus = local.indexOf('+');
  if (plus >= 0) local = local.slice(0, plus);

  if (GOOGLE_DOMAINS.has(domain)) {
    local = local.replace(/\./g, '');
    domain = 'gmail.com';
  }
  if (!local) return '';
  return `${local}@${domain}`;
}

module.exports = { canonicalizeEmail, GOOGLE_DOMAINS };
