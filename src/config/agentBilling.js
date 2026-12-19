/**
 * Agent-run billing classification — maps how an /ai/agent run was invoked to
 * the creditCosts.js action that prices it.
 *
 * WHY THIS EXISTS (Phase 6, money#1 review): `mode` alone is the wrong billing
 * discriminator. `sequential` just means "invoked via a slash command", and all
 * current slash commands are EDIT PASSES (title, grammar, facts…), not article
 * writes. The real full-article path is the editor's Auto-write (freeform with
 * a default goal), which the frontend marks with `intent: 'auto-write'`.
 *
 * Rules:
 *  - freeform + intent 'auto-write'  → articleGenerate (100; count-gated)
 *  - freeform otherwise              → inlineAction (2)
 *  - sequential + KNOWN command      → that command's mapped action (below)
 *  - sequential + unknown/missing    → articleGenerate — DEFAULT-TO-EXPENSIVE:
 *    a spoofed/unclassified command can only ever over-charge + count-gate,
 *    never run cheap. New slash commands MUST be added to COMMAND_BILLING; the
 *    conformance test (agentBilling.test.js) parses the frontend registry and
 *    fails CI if a command ships without a classification here.
 *    NOTE (Phase 2): this branch now only affects the PRE-GATE credit estimate
 *    (estAgent runs as route middleware). The run itself is refused 400 by
 *    resolveAgentRun below — except the one legal missing-commandName case,
 *    the plan-approve article write, which classifies articleGenerate here and
 *    must keep doing so.
 *
 * Client-declared fields (mode/commandName/intent) are spoofable. The design
 * goal is not "unspoofable" — it's "lying never gets unlimited free work":
 *  - The ARTICLE SLOT goes with the plan DRAFT, and the draft is only ever
 *    written by a draft run (isDraftRun: an explicit draft action on an
 *    article in execute mode). Every other run reaches the engine in chat
 *    mode (engineSessionMode), so it cannot run the plan-draft strategy, and
 *    a draft run under an unwritten outline always classifies articleGenerate
 *    (slot-gated). Lowering the price by sending another shape also loses the
 *    draft (QA R6 N1, B91: a question or /grammar on such an article used to
 *    be the outline's article write, refused at the limit or written as one).
 *  - Spoofing the PRICE down (sequential+cheap-command, mode-typos, or
 *    chat-with-EditTool) lands at the 1-2 credit floor on FINITE pools —
 *    Free: ≤100-200 budget-preset runs lifetime from the non-renewing 200
 *    sample. Bounded, attributable via the cost ledger; accepted.
 *  - Typed freeform goals ("write the full article", "rewrite the whole
 *    article"): pricing launch A5 closed the old KNOWN GAP. The writing
 *    engine's own request classifier (POST /api/request-kind, the one a typed
 *    run applies at its start) reads the message server-side; a whole or
 *    rewrite request classifies articleGenerate (count-gated like
 *    Auto-write). A request for one part ("rewrite the intro"), a question
 *    or a chat-only reply keeps inlineAction. When the classifier is
 *    unavailable the run keeps inlineAction and the engine's completion
 *    `request` field counts the article after the run (aiController
 *    backstop). The client never supplies the kind.
 *    Review: the classifier reads the article the run starts on (the
 *    server's blocks, never the client's wordCount) and the session the run
 *    will use (a Continue). The engine reports what the run did, so a
 *    Continue that writes a new article and a draft on a stub are counted;
 *    on a stub a message read as "other" (or not read) is checked against
 *    the limit first (typedStubNeedsGate). A whole-article run that slipped
 *    past the pre-run check is counted even past the limit, with an alert.
 */

// Price table only — creditCosts requires nothing, so this stays acyclic.
const { IMAGE_MAX_BILLED_IMAGES } = require('./creditCosts');
// QA R9 8: a leaf module (requires nothing), so this stays acyclic too.
const { hasArticleBody } = require('../services/articleBody');

// Every agent-invoking slash command in suparank/components/editor/commands/
// registry.ts MUST appear here (conformance-tested). chatMode commands (e.g.
// meta-description) route through /ai/chat and are billed as chat — not listed.
const COMMAND_BILLING = {
  // Doc-wide passes and/or web-search-using commands → fullDocPass (25)
  'auto-optimize': 'fullDocPass',
  research: 'fullDocPass',
  faq: 'fullDocPass',
  'external-link': 'fullDocPass',
  facts: 'fullDocPass',
  readability: 'fullDocPass',
  humanize: 'fullDocPass',
  'writer-tone': 'fullDocPass',
  // QA R9 (items 7, 9): the refresh and headings commands were removed. A
  // request naming one is refused 400 UNKNOWN_COMMAND (RETIRED_AGENT_COMMANDS below).

  // Targeted, no-web-search edits → inlineAction (2)
  title: 'inlineAction',
  grammar: 'inlineAction',
  'alt-text': 'inlineAction',

  // Image generation command → imageGenerate. Priced per IMAGE as a run (a run
  // base plus 10 each, capped) — see creditRules.agentRunCredits, not the flat
  // spec number, which prices the one-shot generate-image endpoint.
  image: 'imageGenerate',
};

/**
 * True when this content is in plan-execute mode under an approved plan that
 * has NOT yet produced its article — i.e. the next draft run is the plan's
 * article write. SERVER-SIDE state (content.mode/activePlanId are set by
 * planController at approve time; articleGeneratedPlanId is stamped by
 * aiController on write completion) — not client-spoofable, unlike intent.
 * Each approved plan buys exactly ONE article generation; once stamped,
 * further runs under the same plan are ordinary freeform adjustments (2).
 */
function isPlanArticleWrite(content) {
  return !!(
    content &&
    content.mode === 'execute' &&
    content.activePlanId &&
    String(content.activePlanId) !== String(content.articleGeneratedPlanId || '')
  );
}

/**
 * QA R6 (N1): did the editor ask for the article to be written? Only its
 * explicit draft actions do: "Write the draft" and "Continue writing" send
 * mode "execute", Auto-write sends intent "auto-write", and an editor from
 * before B64 sent "Write the draft" as mode "sequential" with no command
 * (resolveAgentRun accepts that shape only under an unwritten outline). A
 * typed message is mode "freeform" (or none): never a draft, also in execute
 * mode, where it used to be one ("Question only, do not edit anything: how
 * many H2 headings…" wrote 49 blocks of the outline).
 */
function requestsDraft(body = {}) {
  const mode = typeof body.mode === 'string' ? body.mode.trim().toLowerCase() : '';
  if (mode === 'execute' || body.intent === 'auto-write') return true;
  const name = body.commandName;
  return mode === 'sequential' && (name === undefined || name === null || name === '');
}

/**
 * Classify an agent run into a creditCosts action.
 * @param {object} body - the /ai/agent request body ({ mode, commandName, intent })
 * @param {object} [content] - the Content doc (mode/activePlanId/articleGeneratedPlanId);
 *   when provided, a draft request in plan-execute mode classifies as the
 *   plan's article write (see isPlanArticleWrite, requestsDraft).
 * @returns {string} creditCosts.js action key
 */
// Pricing launch A5: request kinds (writing engine request_kind.go) that are
// a whole-article write.
const TYPED_ARTICLE_KINDS = new Set(['whole', 'rewrite']);

/**
 * A5: does this run need the engine's request kind? A typed freeform message
 * only (not Auto-write, not a plan draft, not a command), with a goal, while
 * TYPED_ARTICLE_BILLING is not "off".
 */
function typedRunNeedsKind(body = {}, runGate = {}, draftRun = false) {
  if (String(process.env.TYPED_ARTICLE_BILLING || '').trim().toLowerCase() === 'off') return false;
  if (!runGate || runGate.mode !== 'freeform' || draftRun) return false;
  if (body.intent === 'auto-write') return false;
  return typeof body.goal === 'string' && body.goal.trim() !== '';
}

// A5 review: below this many words an article is a stub (the writing
// engine's articleStubWords), where a message that names no part may write
// the whole article.
const TYPED_STUB_WORDS = 150;

/**
 * A5 review: does a typed run on this reading need the article allowance
 * checked before it starts, while it keeps its edit price? `typed` is
 * { kind, stub } from the engine's pre-run reading (kind null when the
 * classifier failed). On a stub, a message the classifier reads as nothing
 * in particular ("other"), or could not read, may still write the whole
 * article (a message not in English, wording the patterns miss): the engine
 * then reports "whole" after the run. Fail closed: at the article limit the
 * run is refused before it starts, and it counts only when the engine
 * reports a whole-article run.
 */
function typedStubNeedsGate(typed) {
  if (!typed || typed.stub !== true) return false;
  return typed.kind == null || typed.kind === 'other';
}

function classifyAgentRun(body = {}, content = null, { requestKind = null } = {}) {
  // canonicalMode, not body.mode: this function's polarity ("anything not
  // freeform is a command") is the OPPOSITE of resolveAgentRun's ("anything
  // not sequential is freeform"). Read raw, "SEQUENTIAL" lands in the command
  // branch here and the freeform branch there — i.e. billed as a command and
  // exempt from command enforcement. An unrecognized mode is refused by the
  // gate, and prices default-to-expensive here in the meantime.
  const mode = canonicalMode(body.mode) || 'sequential';
  if (mode === 'freeform') {
    if (body.intent === 'auto-write') return 'articleGenerate';
    // QA R6 (B91, N1): only the draft is the outline's article write. A typed
    // message or a question under it is an ordinary run (it never drafts:
    // the engine gets it in chat mode, see engineSessionMode).
    if (isPlanArticleWrite(content) && requestsDraft(body)) return 'articleGenerate';
    // A5: the server-side reading of a typed message asks for the whole article.
    if (TYPED_ARTICLE_KINDS.has(requestKind)) return 'articleGenerate';
    return 'inlineAction';
  }
  // sequential (slash-command) path — default-to-expensive on unknown commands.
  // lookupCommand, not a bare bracket: commandName is caller-controlled, and a
  // bare lookup resolves inherited keys ("constructor", "toString"), which
  // would classify to a FUNCTION and make resolveCredits throw inside the
  // credit estimator — a throw the credit gate turns into deduction disabled.
  return lookupCommand(COMMAND_BILLING, body.commandName) || 'articleGenerate';
}

// ─── Phase 2: server-side command enforcement ────────────────
//
// commandName and allowedTools arrive as two INDEPENDENTLY caller-controlled
// body fields, and nothing above this layer ties them together — a crafted
// request could pair a 2-credit commandName with the image toolset and run
// the most expensive pipeline the engine has for the cheapest price. The
// fix: the server registry below is the ONLY source of a run's tool
// whitelist. The body's allowedTools is never read, let alone forwarded.
//
// Every agent-invoking slash command's whitelist is mirrored here VERBATIM
// from suparank/components/editor/commands/registry.ts and conformance-
// tested against it (agentBilling.test.js) — drift fails CI.
const COMMAND_TOOLS = {
  image: ['AskUserTool', 'ImageSearchTool', 'ImageGenTool', 'EditTool'],
  title: ['AskUserTool', 'EditTool'],
  grammar: ['EditTool'],
  'auto-optimize': ['AskUserTool', 'EditTool', 'ReplaceSection'],
  // ResearchTool (Sonar): cited, current notes. The engine caps it at
  // RESEARCH_MAX_CALLS_PER_RUN calls per run (default 3).
  research: ['AskUserTool', 'WebSearchTool', 'WebFetchTool', 'ResearchTool', 'EditTool'],
  'alt-text': ['EditTool'],
  // QA R8 (N10, B53, B112): /faq never asks, and it no longer edits with
  // EditTool. The model sends questions and answers to AddFAQ and the engine
  // places them (the article's FAQ, or a new FAQ block at the end), holds the
  // count and leaves out repeats (writing-engine tools/edit/add_faq.go).
  faq: ['AddFAQ'],
  // QA R9 (item 1, N21): /external-link and /facts no longer edit with
  // EditTool. The model names a block and sends the words and the page
  // (AddLink) or the sentence, the figure and the page (AddFact); the engine
  // finds the place, checks it and writes the link or the citation itself
  // (writing-engine tools/edit/add_link.go, add_fact.go). Policies and prices
  // are unchanged.
  'external-link': ['AskUserTool', 'WebSearchTool', 'WebFetchTool', 'AddLink'],
  facts: ['AskUserTool', 'WebSearchTool', 'WebFetchTool', 'AddFact'],
  readability: ['StyleTool', 'EditTool'],
  humanize: ['HumanizerTool', 'EditTool'],
  'writer-tone': ['EditTool'],
};

// QA R9 (items 7, 9): commands removed from the product. They are in no table
// above, so they are not runnable or priced: resolveAgentRun refuses a request
// naming one with 400 UNKNOWN_COMMAND, like any unknown name. Listed only so a
// stored admin setting that still names one loads and saves (it is dropped).
const RETIRED_AGENT_COMMANDS = Object.freeze(['refresh', 'super-headings']);

/** disabledAgentCommands with the retired names left out (admin settings). */
function withoutRetiredCommands(names) {
  return Array.isArray(names) ? names.filter((n) => !RETIRED_AGENT_COMMANDS.includes(n)) : names;
}

/**
 * Phase 5: per-command EditTool policy, enforced by the writing engine
 * (internal/tools/edit/policy.go). Like the tool whitelist, the server picks
 * it from the command name; the request body cannot set it.
 *
 * "proofread" (/grammar): an edit must be a correction. The engine refuses
 * spelling-variant swaps (colour → color), dash/quote restyling, optional
 * serial commas, and multi-word rewrites, telling the model why. Measured on
 * the free tier, /grammar edited 61% of paragraphs that had no errors.
 *
 * "rewrite" (/humanize): wording may change freely, but an edit may not add a
 * link or a number the replaced text did not have (the eval caught a made-up
 * example.com citation).
 *
 * "additive" (/faq, /research; /facts through "cite"): everything in old_string must still be
 * in new_string, in order; no heading may be removed; no second FAQ heading
 * may be added (QA B70: /faq deleted the writer's answers).
 *
 * "none" is the EXPLICIT statement that a command edits with no policy yet.
 * It is never sent to the engine. Every command that can edit the document
 * must have an entry here (conformance-tested), so a new command cannot ship
 * unguarded by accident. The engine refuses every edit of a run whose policy
 * name it does not know, so a typo here fails closed, not open.
 *
 * QA R9 (items 7, 9, G9): "headings" and "refresh" left with the two removed
 * commands, here and in the engine (policy.go) in the same release.
 */
const ENGINE_EDIT_POLICIES = Object.freeze([
  'proofread', 'rewrite', 'additive', 'link-only', 'cite', 'readable', 'tone',
]);
const NO_EDIT_POLICY = 'none';
const COMMAND_EDIT_POLICY = {
  grammar: 'proofread',
  humanize: 'rewrite',
  faq: 'additive',
  research: 'additive',
  // "cite" (QA B47) = "additive", plus every added sentence carries a number
  // and a named link to a page this run's search or fetch returned, with the
  // number present in what that page returned.
  facts: 'cite',
  // "link-only" (QA B54): with link syntax stripped the text is unchanged, and
  // the edit adds a new absolute http(s) link. A refused reword writes nothing,
  // so the run settles as a no-write (0 credits).
  'external-link': 'link-only',
  // "readable": numbers, links and headings frozen; punctuation-only edits
  // refused.
  readability: 'readable',
  // "tone" (Brand Voice QA, Dec 2026): an edit must change words (a bolded
  // sentence is refused, so a formatting-only run writes nothing and is
  // free), and may not add or drop a link or a number. Not /humanize's block
  // rewrite: the engine runs that for "rewrite" only.
  'writer-tone': 'tone',
  // Not guarded yet.
  image: NO_EDIT_POLICY,
  title: NO_EDIT_POLICY,
  'auto-optimize': NO_EDIT_POLICY,
  'alt-text': NO_EDIT_POLICY,
};

/**
 * QA B53: commands whose questions are skipped when the writer typed an
 * instruction with the command ("/facts add 5 stats on remote work"). For
 * these, a run with an instruction is not offered AskUserTool at all, so the
 * model cannot ask what the instruction already answers. Scoped per command:
 * /image, /title and /auto-optimize keep their questions. /faq is not here:
 * it has no question tool at all (QA R8 B53).
 */
// QA R9 (item 7): 'refresh' left with the command. Mirrored by the editor's
// SKIPS_QUESTIONS_WITH_INSTRUCTION (commandGoal.ts).
const COMMAND_SKIPS_QUESTIONS_WITH_INSTRUCTION = new Set(['research', 'external-link', 'facts']);

/**
 * Pricing launch S4: one-click Auto-Fix. The editor's sidebar button runs
 * /auto-optimize with exactly this instruction, which answers both of its
 * questions (areas: all, aggressiveness: moderate), so that run is not
 * offered AskUserTool. A typed /auto-optimize, with or without other words,
 * keeps its questions. Mirrored by AUTO_FIX_ONE_CLICK_INSTRUCTION in the
 * editor's commands/registry.ts (conformance-tested).
 */
const AUTO_FIX_ONE_CLICK_INSTRUCTION = 'All areas, moderate';

/** True when this run's instruction already answers the command's questions. */
function skipsQuestions(name, body) {
  const instruction = runInstruction(body);
  if (!instruction) return false;
  if (COMMAND_SKIPS_QUESTIONS_WITH_INSTRUCTION.has(name)) return true;
  return name === 'auto-optimize' && instruction === AUTO_FIX_ONE_CLICK_INSTRUCTION;
}

/**
 * QA R9 5: commands that take a scope ("Apply to" in the editor, or a part
 * named in the instruction), enforced by the engine (services/commandScope).
 * Mirrors the editor's SCOPED_COMMANDS (commands/commandScope.ts), checked by
 * a conformance test. /faq places its FAQ itself, and /meta-description writes
 * text, so neither takes one. Never a price input.
 */
const COMMAND_SCOPE = new Set(['humanize', 'readability', 'research', 'facts', 'external-link', 'grammar', 'writer-tone']);

/** The writer's own instruction for a command run, or '' (body.instruction). */
function runInstruction(body) {
  return body && typeof body.instruction === 'string' ? body.instruction.trim() : '';
}

/**
 * Commands that opt in to the engine's autonomous post-agent image pass.
 *
 * INTENTIONALLY EMPTY. The pass is a second, independent image pipeline: it
 * re-picks sections with its own LLM, ignores the style the user chose, embeds
 * stock photos directly and writes them into the document without the
 * per-image accept/reject flow. It was built to illustrate freshly generated
 * ARTICLES, and it only ever ran for /image by accident of an inference from
 * the tool whitelist — where it contradicts four of that command's five hard
 * rules, since /image asks the user which sections and which style and then
 * generates originals itself.
 *
 * So no shipping command requests it. Listing one here is the deliberate act
 * of saying "this command should also be auto-illustrated, on top of whatever
 * it does itself".
 */
const COMMAND_IMAGE_PASS = new Set([]);

/**
 * Images a single run may generate. THIS TIER OWNS THE NUMBER.
 *
 * It used to live only in the engine's environment, which made two things
 * impossible: this tier could not reserve credit for a run without knowing how
 * many images it might buy, and the engine handed the same allowance to every
 * run shape — so a chat turn billed at 1-2 credits could generate as many
 * images as the one command that charges for them. The engine now treats its
 * IMAGE_BUDGET_PER_RUN as a CEILING and grants what the request asks for.
 *
 * Four, not eight: the reservation a run must be able to afford is
 * base + budget × per-image, and eight put that at 82 credits — 40% of a Free
 * account's whole sample pool, held for one run. Four covers what /image
 * actually asks for (its first question offers 3-4 sections) and halves both
 * the reservation and the worst-case spend.
 *
 * Taken from the PRICE table rather than restated here: an allowance above the
 * billable cap would silently give away every image past the cap, and two
 * literals in two files is exactly how that drift happens.
 */
const IMAGE_BUDGET_PER_RUN = IMAGE_MAX_BILLED_IMAGES;

/**
 * Commands whose price covers generated images. Only these are granted an
 * allowance; every other run — freeform, chat, skills, actions, the parallel
 * runner — gets zero, because nothing bills them for images.
 */
const COMMAND_IMAGE_BUDGET = new Set(['image']);

// Default server-side disabled set. Mirrors the frontend registry's compiled
// default (NEXT_PUBLIC_DISABLED_COMMANDS fallback) and is conformance-tested
// against it. Admin-tunable at runtime via SystemSettings
// (disabledAgentCommands) — if prod ships a different NEXT_PUBLIC_DISABLED_
// COMMANDS, the admin setting must be updated to match or the backend will
// 403 commands the UI offers (that mismatch is loud by design).
const DEFAULT_DISABLED_AGENT_COMMANDS = Object.freeze([
  // /image is now both SAFE and PRICED. Safe: a per-run image budget, per-image
  // COGS metering, the autonomous post-agent pass behind an opt-in nobody sets,
  // a durable-storage refusal, and no free-images-on-stop hole. Priced: the
  // flat 10-per-RUN charge became a run base plus 10 per IMAGE, capped at the
  // same allowance the engine grants, so revenue now tracks provider spend
  // instead of going inverse to it (a 4-image run was ~$0.24 of COGS against
  // ~$0.10 of credit value; it is ~$0.42 now).
  //
  // What still keeps it off is the SAVE path, not the price: the image URL the
  // model emits is fetched and stored without an origin allowlist, timeout or
  // size cap. Enabling is a runtime admin setting (SystemSettings.
  // disabledAgentCommands — no deploy), to be done once that is closed and on
  // a deployment where the ENGINE has B2 configured.
  //
  // Pricing launch S4: /auto-optimize (one-click Auto-Fix) is ON. The editor's
  // sidebar button sends it with the instruction "All areas, moderate", so the
  // two questions are skipped (AUTO_FIX_ONE_CLICK_INSTRUCTION).
  'image', 'alt-text', 'title',
]);

/**
 * Own-property lookup for a CALLER-CONTROLLED key.
 *
 * `TABLE[name]` on an object literal resolves inherited Object.prototype keys:
 * "constructor" and "hasOwnProperty" return functions (truthy, .length 1),
 * "__proto__" returns the prototype. Used as "is this a known command?", that
 * turns `commandName: "constructor"` into a known command whose whitelist is a
 * function — which JSON.stringify then drops from the wire, handing the engine
 * a nil whitelist (unrestricted whole-article governance) while the billing
 * classifier throws and the credit gate fails open. Non-string keys coerce
 * ("['image']" → "image"), which also slips past an .includes() disabled check.
 * Both are closed here: string-only, own-properties-only.
 */
function lookupCommand(table, name) {
  if (typeof name !== 'string') return undefined;
  return Object.prototype.hasOwnProperty.call(table, name) ? table[name] : undefined;
}

/**
 * The ONE reading of `mode`. Returns 'freeform' | 'sequential', or null when
 * the caller sent something else.
 *
 * Two consumers derive opposite defaults from this field (see classifyAgentRun),
 * so any value that is neither literal lands in the *lenient* half of both:
 * `mode: "SEQUENTIAL"` was billed as a slash command while skipping slash-command
 * enforcement entirely. Trim + lowercase so casing and stray whitespace are
 * accepted rather than silently routed somewhere else, and reject the rest.
 */
function canonicalMode(raw) {
  if (raw === undefined || raw === null || raw === '') return 'freeform';
  if (typeof raw !== 'string') return null;
  const m = raw.trim().toLowerCase();
  // B64: the editor sends a plan draft run ("Write the draft", Continue) as
  // mode "execute". It is read as FREEFORM here: no tool whitelist, and priced
  // by classifyAgentRun's freeform branch (the plan's article write while it
  // is unproduced, an ordinary adjustment after), which is never more than the
  // sequential shape it replaces. The engine runs it in execute mode only on
  // an article that is in execute mode (isDraftRun, server state); elsewhere
  // the word buys nothing.
  if (m === 'execute') return 'freeform';
  return m === 'freeform' || m === 'sequential' ? m : null;
}

/**
 * Server-side gate for POST /ai/agent. Decides whether the run may start and
 * which tool whitelist (if any) the engine receives. Pure function — the
 * caller supplies the live disabled list (SystemSettings) so this stays
 * synchronous and unit-testable.
 *
 * Rules:
 *  - freeform            → ok, NO tools forwarded (RunFreeformAgent ignores
 *                          them; forwarding is pure attack surface)
 *  - sequential + known  → ok, tools = the server registry's list, verbatim
 *  - sequential + known-but-disabled → 403
 *  - sequential + unknown commandName → 400
 *  - sequential + NO commandName → legal ONLY for the plan-approve article
 *    write (EditorChatBar's handleApprovePlan sends exactly this shape),
 *    verified from server-side content state via isPlanArticleWrite. NO tools
 *    forwarded: engine-nil is whole-article governance (research/outline
 *    phases, score stop, steering) and the plan write depends on it — an
 *    explicit whitelist here would silently flip all of that. Billing is
 *    untouched: classifyAgentRun still prices this articleGenerate.
 *
 * Returns the CANONICAL mode alongside the decision — the caller must forward
 * that, not req.body.mode, or the engine re-reads the raw value and dispatches
 * on its own (case-sensitive) comparison.
 *
 * @returns {{ok: true, mode: string, allowedTools?: string[]}
 *        | {ok: false, status: number, code: string, error: string}}
 */
function resolveAgentRun(body = {}, content = null, disabledCommands = DEFAULT_DISABLED_AGENT_COMMANDS) {
  const mode = canonicalMode(body.mode);
  if (mode === null) {
    return {
      ok: false, status: 400, code: 'UNKNOWN_MODE',
      error: 'That request could not be started. Please try again.',
    };
  }
  if (mode !== 'sequential') {
    return { ok: true, mode, allowedTools: undefined, imagePass: false, imageBudget: 0 };
  }
  // User-facing copy rule: these strings are rendered VERBATIM as an assistant
  // bubble in the editor chat (EditorChatBar reads `error` off the JSON body),
  // so they say what happened and what to do — never "commandName", never
  // "server registry". The machine-readable `code` carries the detail, and the
  // controller logs the specifics for operators.
  const name = body.commandName;
  if (name === undefined || name === null || name === '') {
    if (isPlanArticleWrite(content)) {
      return { ok: true, mode, allowedTools: undefined, imagePass: false, imageBudget: 0 };
    }
    return {
      ok: false, status: 400, code: 'UNKNOWN_COMMAND',
      error: 'That command could not be started. Try typing it again from the / menu.',
    };
  }
  if (typeof name !== 'string') {
    // A non-string coerces on lookup (["image"] → "image") but compares by
    // identity in the disabled check, which would walk a disabled command
    // straight through the 403.
    return {
      ok: false, status: 400, code: 'UNKNOWN_COMMAND',
      error: 'That command could not be started. Try typing it again from the / menu.',
    };
  }
  const tools = lookupCommand(COMMAND_TOOLS, name);
  if (!tools) {
    return {
      ok: false, status: 400, code: 'UNKNOWN_COMMAND',
      error: `/${name.slice(0, 40)} isn't available. Type / to see the commands you can run.`,
    };
  }
  if (Array.isArray(disabledCommands) && disabledCommands.includes(name)) {
    return {
      ok: false, status: 403, code: 'COMMAND_DISABLED',
      error: `/${name} is switched off at the moment, so it can't run. Your document is unchanged. Type / to see what's available.`,
    };
  }
  if (tools.length === 0) {
    // Fail CLOSED. An empty list forwarded downstream is silently dropped by
    // writingEngine.startAgent and the engine then normalizes to nil = NO
    // restriction — a misconfigured entry must refuse, not open up. This is a
    // server misconfiguration, so the user gets neutral copy and the operator
    // gets the COMMAND_MISCONFIGURED code plus the controller's log line.
    return {
      ok: false, status: 500, code: 'COMMAND_MISCONFIGURED',
      error: `/${name} can't run right now. Your document is unchanged.`,
    };
  }
  // A copy, not the live registry array: a downstream mutation of this value
  // would otherwise rewrite the whitelist process-wide for every tenant.
  let runTools = tools.slice();
  if (skipsQuestions(name, body)) {
    const withoutAsk = runTools.filter((t) => t !== 'AskUserTool');
    // Never forward an empty list (the engine reads that as "no restriction").
    if (withoutAsk.length > 0) runTools = withoutAsk;
  }
  const policy = lookupCommand(COMMAND_EDIT_POLICY, name);
  return {
    ok: true,
    mode,
    allowedTools: runTools,
    imagePass: COMMAND_IMAGE_PASS.has(name),
    imageBudget: COMMAND_IMAGE_BUDGET.has(name) ? IMAGE_BUDGET_PER_RUN : 0,
    editPolicy: policy && policy !== NO_EDIT_POLICY ? policy : undefined,
  };
}

// ─── Command deliverables (QA B54) ───────────────────────────────
// A full-document command is priced for what it is FOR. When a run changed the
// document but delivered none of that (/external-link reworded a sentence and
// added no link), it settles to the small edit fee instead of the full price
// (computeSettlement rule 5b).
//
// Measured on the server from text it already has: the run-start markdown and
// the last full document the engine streamed. Returns the count of delivered
// units, or null when the command has no deliverable rule or either text is
// missing. null never changes a price, so an old engine, a run that ended
// without a document, and every other command bill exactly as before.
const EXTERNAL_URL_RE = /\]\(\s*<?(https?:\/\/[^\s)>]+)/gi;

function externalLinkUrls(markdown) {
  const out = new Set();
  if (typeof markdown !== 'string') return out;
  for (const m of markdown.matchAll(EXTERNAL_URL_RE)) {
    // Review: a fragment or a trailing slash is the same target, so adding one
    // is not a new link (it only ever lowers the charge).
    out.add(m[1].replace(/[.,;]+$/, '').replace(/#.*$/, '').replace(/\/+$/, '').toLowerCase());
  }
  return out;
}

const COMMAND_DELIVERABLE = {
  // New external link targets that were not in the document before the run.
  'external-link': (before, after) => {
    const had = externalLinkUrls(before);
    let added = 0;
    for (const url of externalLinkUrls(after)) if (!had.has(url)) added++;
    return added;
  },
};

function commandDeliverable(commandName, markdownBefore, markdownAfter) {
  if (typeof commandName !== 'string') return null;
  const rule = Object.prototype.hasOwnProperty.call(COMMAND_DELIVERABLE, commandName) ? COMMAND_DELIVERABLE[commandName] : null;
  if (!rule) return null;
  if (typeof markdownBefore !== 'string' || typeof markdownAfter !== 'string' || !markdownAfter) return null;
  return rule(markdownBefore, markdownAfter);
}

// ─── Word changes (Brand Voice QA, Dec 2026, decision D4) ────────
// /writer-tone is for changing how the article reads. In the QA run it bolded
// one sentence (its other edits were blocked) and charged its full 25 credits.
// A run whose applied edits changed no word (bold, headings, list marks,
// punctuation or letter case only) now settles at 0 (computeSettlement rule
// 2d), and its last message says why. Measured like the deliverables above,
// from the run-start markdown and the last full document the engine streamed.
// null (another command, or either text missing) never changes a price. A run
// whose edits were all blocked wrote nothing, and was already free (rule 2).
// Undo keeps its charge, as for every run that delivered its edits.
const COMMAND_CHARGED_FOR_WORDS = new Set(['writer-tone']);

/** The words of a markdown text, lower case, in order: formatting, link targets and HTML tags left out. */
function proseWords(markdown) {
  if (typeof markdown !== 'string' || !markdown) return [];
  const text = markdown
    .replace(/<[^>]*>/g, ' ')
    .replace(/\]\([^)]*\)/g, '] ')
    .replace(/[‘’]/g, "'")
    .toLowerCase();
  return text.match(/[\p{L}\p{N}]+(?:'[\p{L}\p{N}]+)*/gu) || [];
}

/**
 * Did the run change any word of the article? true / false, or null when the
 * command is not priced on words or a text is missing.
 */
function commandWordsChanged(commandName, markdownBefore, markdownAfter) {
  if (typeof commandName !== 'string' || !COMMAND_CHARGED_FOR_WORDS.has(commandName)) return null;
  if (typeof markdownBefore !== 'string' || typeof markdownAfter !== 'string' || !markdownAfter) return null;
  const a = proseWords(markdownBefore);
  const b = proseWords(markdownAfter);
  if (a.length !== b.length) return true;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return true;
  return false;
}

// ─── Draft runs (QA B64, R6 N1) ──────────────────────────────────
// An explicit draft action (requestsDraft: Write the draft, Continue writing,
// Auto-write) on an article that is in execute mode under a plan, with no
// command whitelist, drafts that plan. The engine sizes such a run from the
// plan (ExecuteModeStrategy), so it is sent as mode "execute"; sent as
// "sequential" the engine ran the legacy pipeline under the editor's default
// of 5 iterations, which capped a six-section draft.
// QA R6 (N1): a typed message used to be a draft run too, so a question
// ("Question only, do not edit anything") wrote the outline's missing
// sections. It is an ordinary run now, and the engine gets it in chat mode
// (engineSessionMode), exactly as on a finished draft.
const DRAFT_ENGINE_MODE = 'execute';

function isDraftRun(runGate, content, body) {
  return !!(
    runGate && runGate.ok
    && !(Array.isArray(runGate.allowedTools) && runGate.allowedTools.length > 0)
    && content && content.mode === 'execute' && content.activePlanId
    && requestsDraft(body)
  );
}

/**
 * The mode the engine session is given for a run (setupSession's mode push).
 * The engine picks its strategy from it, for /agent and /chat alike, and runs
 * ExecuteModeStrategy (write the outline's missing sections) in execute mode.
 * So execute mode is only for a draft run; every other run on an article in
 * execute mode (a typed message, a command, a chat turn) runs in chat mode,
 * with the outline still pushed as context. The article's own mode is
 * unchanged.
 */
function engineSessionMode(content, draftRun) {
  const mode = (content && content.mode) || 'chat';
  // QA R9 8: never plan mode for an article that already has content (plans
  // are only for new articles), even when closing its plan was skipped.
  if (mode === 'plan' && hasArticleBody(content.blocks)) return 'chat';
  return mode === 'execute' && !draftRun ? 'chat' : mode;
}

/**
 * What POST /ai/agent sends the engine as mode and maxIterations.
 * @returns {{mode: string, maxIterations: number, draftRun: boolean}}
 */
function engineAgentParams(runGate, content, safeIterations, body) {
  if (isDraftRun(runGate, content, body)) {
    // maxIterations is forwarded unchanged on purpose: in mode "execute" the
    // engine does not read it (the plan sizes the run), and raising it would
    // only raise the ceiling of a run whose engine session lost execute mode.
    return { mode: DRAFT_ENGINE_MODE, maxIterations: safeIterations, draftRun: true };
  }
  return { mode: runGate.mode, maxIterations: safeIterations, draftRun: false };
}

module.exports = {
  isDraftRun, engineAgentParams, engineSessionMode, requestsDraft, DRAFT_ENGINE_MODE,
  commandDeliverable, externalLinkUrls, commandWordsChanged, COMMAND_CHARGED_FOR_WORDS,
  COMMAND_BILLING, COMMAND_TOOLS, COMMAND_IMAGE_PASS, COMMAND_IMAGE_BUDGET, COMMAND_EDIT_POLICY,
  ENGINE_EDIT_POLICIES, NO_EDIT_POLICY, COMMAND_SKIPS_QUESTIONS_WITH_INSTRUCTION, AUTO_FIX_ONE_CLICK_INSTRUCTION, skipsQuestions, COMMAND_SCOPE,
  IMAGE_BUDGET_PER_RUN, DEFAULT_DISABLED_AGENT_COMMANDS,
  RETIRED_AGENT_COMMANDS, withoutRetiredCommands,
  classifyAgentRun, isPlanArticleWrite, resolveAgentRun, canonicalMode,
  TYPED_ARTICLE_KINDS, typedRunNeedsKind, TYPED_STUB_WORDS, typedStubNeedsGate, // pricing launch A5
};
