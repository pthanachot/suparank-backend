'use strict';

/**
 * Brand Voice QA round 3: the workspace's own topic, for the avatar samples
 * and the voice test box. The samples were always about project management,
 * which is not useful to show a CRM client.
 *
 * For a writer avatar's samples, the user's topic and then the writer's role
 * or background come first (UX pass, issue 26). Then what the workspace knows
 * about itself, in order: the target keywords of its
 * newest articles, then their titles, then the label or address of its oldest
 * unlocked site (else its oldest site). With none of these, a neutral topic is used (and `source`
 * says 'none', so the page can say so).
 */

const Content = require('../models/Content');
const { resolveWorkspaceSite, siteHomeUrl } = require('./gscSiteResolver');

const FALLBACK_TOPIC = 'choosing the right tools for a small business';
const MAX_TOPIC_CHARS = 80;

function tidy(s) {
  return typeof s === 'string' ? s.replace(/\s+/g, ' ').trim() : '';
}

function usable(s) {
  const t = tidy(s);
  return t && t.length <= MAX_TOPIC_CHARS && !/^untitled$/i.test(t) ? t : '';
}

/** "acme-crm.com" from "https://www.acme-crm.com/blog", or ''. */
function hostOf(url) {
  try {
    const u = new URL(/^https?:\/\//i.test(url) ? url : `https://${url}`);
    return u.hostname.replace(/^www\./i, '');
  } catch {
    return '';
  }
}

/**
 * CE10 (avatar samples were about "small business tools" for a STEM tutor):
 * before the neutral topic, a writer's own role or background names what it
 * writes about. "Chemistry tutor" gives "advice from a chemistry tutor".
 */
function avatarTopic(avatar) {
  if (!avatar || typeof avatar !== 'object') return '';
  const role = usable(avatar.role);
  if (role) {
    const article = /^[aeiou]/i.test(role) ? 'an' : 'a';
    // Lower-case only ordinary capitals ("Chemistry tutor", and every word of
    // a title-case role: "Exam Prep Coach" gives "exam prep coach"), never an
    // acronym or mixed case ("STEM tutor", "SaaS writer").
    const lead = role.split(' ').map((w) => (/^[A-Z][a-z]+[.,;:!?]?$/.test(w) ? w.toLowerCase() : w)).join(' ');
    const t = `advice from ${article} ${lead}`;
    return t.length <= MAX_TOPIC_CHARS ? t : role;
  }
  const bg = tidy(avatar.background).split(/(?<=[.!?])\s/)[0].replace(/[.!?]+$/, '');
  return usable(bg);
}

/**
 * UX pass (issue 26): the topic a writer's own samples are about. The user's
 * choice (Avatar.previewTopicCustom, set in Preview & Test) wins; else the
 * writer's role or background ("Exam Prep Coach" writes about exam prep, not
 * about an old NFT article in the workspace). '' when neither says anything.
 * @returns {{ topic: string, source: 'user'|'avatar' }|null}
 */
function chosenAvatarTopic(avatar) {
  if (!avatar || typeof avatar !== 'object') return null;
  const custom = usable(avatar.previewTopicCustom);
  if (custom) return { topic: custom, source: 'user' };
  const fromAvatar = avatarTopic(avatar);
  return fromAvatar ? { topic: fromAvatar, source: 'avatar' } : null;
}

/**
 * @param {*} workspaceId
 * @param {{ avatar?: object }} [hints]  CE10: the writer the samples are for
 * @returns {Promise<{ topic: string, source: 'user'|'avatar'|'keywords'|'titles'|'site'|'none', keywords: string[] }>}
 */
async function workspaceTopic(workspaceId, hints = {}) {
  // UX pass (issue 26): a writer's samples follow the user's topic, then the
  // writer's role and background, and only then the workspace's own topic.
  const forAvatar = chosenAvatarTopic(hints && hints.avatar);
  if (forAvatar) return { ...forAvatar, keywords: [] };
  const fallback = { topic: FALLBACK_TOPIC, source: 'none', keywords: [] };
  if (!workspaceId) return fallback;
  try {
    const recent = await Content.find({ workspaceId })
      .sort({ updatedAt: -1 })
      .limit(10)
      .select('title targetKeywords')
      .lean();
    const keywords = [];
    const seen = new Set();
    for (const c of recent || []) {
      for (const k of Array.isArray(c.targetKeywords) ? c.targetKeywords : []) {
        const kw = usable(typeof k === 'string' ? k : k && (k.keyword || k.term));
        if (kw && !seen.has(kw.toLowerCase())) {
          seen.add(kw.toLowerCase());
          keywords.push(kw);
        }
      }
    }
    if (keywords.length) return { topic: keywords[0], source: 'keywords', keywords: keywords.slice(0, 5) };
    const title = (recent || []).map((c) => usable(c.title)).find(Boolean);
    if (title) return { topic: title, source: 'titles', keywords: [] };
  } catch (err) {
    console.warn('[brand-voice] could not read the workspace articles for a topic:', err.message);
  }
  try {
    // Sites fix W1: the oldest unlocked site (fixed sort), else the oldest one.
    const site = await resolveWorkspaceSite(workspaceId);
    const label = site ? usable(site.label) || hostOf(siteHomeUrl(site)) : '';
    if (label) return { topic: label, source: 'site', keywords: [] };
  } catch (err) {
    console.warn('[brand-voice] could not read the workspace site for a topic:', err.message);
  }
  return fallback;
}

/**
 * Plain, generic text on the topic for the "Generic vs avatar" comparison and
 * the voice test box: bland on purpose, with no fact, number or claim, so a
 * rewrite has nothing to invent from.
 */
function genericTextFor(topic) {
  const t = tidy(topic) || FALLBACK_TOPIC;
  return `When it comes to ${t}, many businesses are not sure where to start. `
    + `There are a lot of options, and it can be hard to compare them. `
    + `Taking the time to understand what matters most can help teams make a better choice.`;
}

/** The sample opener request for the avatar samples, on the topic. */
function sampleRequestFor(topic) {
  const t = tidy(topic) || FALLBACK_TOPIC;
  return `Write a short opening paragraph (2-3 sentences) for an article about ${t}. Use the voice, style and opening approach above. Do not invent facts, numbers or claims.`;
}

module.exports = { workspaceTopic, avatarTopic, chosenAvatarTopic, genericTextFor, sampleRequestFor, FALLBACK_TOPIC, MAX_TOPIC_CHARS };
