/**
 * RETIRED (wl-fix ORG-15).
 *
 * This one-off migration created a personal Organization for every user and
 * linked their workspaces to it. It called Organization.findOrCreatePersonal,
 * a static removed on 2026-05-11, so it crashed on the first user and has not
 * run since. Its job is covered today by:
 *   - orgBootstrapService.bootstrapNewUser (signup, adopts orphan workspaces)
 *   - orgBootstrapService.ensureUserHasOrg (login self-heal)
 *   - src/scripts/backfillUserOrgs.js (dry run by default, --apply to write)
 *
 * It is kept as a stub so an old runbook link fails loudly instead of
 * half-running.
 */

console.error('migrateToOrganizations.js is retired. Use: node src/scripts/backfillUserOrgs.js (dry run), then add --apply.');
process.exit(1);
