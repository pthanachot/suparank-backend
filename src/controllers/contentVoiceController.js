'use strict';

/**
 * Brand Voice round 3 (UX 7.2): the article's voice and writer, as the editor
 * shows and switches them ("Voice: Nimbus CRM ▾ · Writer: Dana ▾").
 *
 *   GET /:workspaceNumber/content/:contentNumber/ai/voice
 *   PUT /:workspaceNumber/content/:contentNumber/ai/voice
 *       body { voice?: 'workspace' | 'none' | <voiceId> | 'pro:<slug>', avatarId?: <id> | null }
 *
 * Both answer the article's choice, what the next AI run uses (resolved: the
 * voice, the writer, the checkable rules the engine receives and a signature
 * that changes whenever any of that changes), and the workspace's voices and
 * writers for the two menus. The choice is stored on the article
 * (Content.voiceChoice), so every editor of the article gets the same result.
 * It is not article text: no revision bump, allowed on a done article.
 *
 * Custom Voice (Dec 2026): the answer also lists the pro voices for the menu
 * (`proVoices`) and says whether the plan covers them (`entitled`). Free gets
 * the list too: the menu shows them locked.
 */

const mongoose = require('mongoose');
const Content = require('../models/Content');
const BrandVoice = require('../models/BrandVoice');
const Avatar = require('../models/Avatar');
const contentVoice = require('../services/contentVoice');
const sessionVoice = require('../services/sessionVoice');
const { isDormantDefault, standInOf } = require('../services/activeBrandVoice');
const proVoice = require('../services/proVoice');
const proCatalogue = require('../config/proVoices');

const PROJECTION = { _id: 1, workspaceId: 1, contentNumber: 1, locked: 1, voiceChoice: 1 };

async function loadContent(req, res) {
  const content = await Content.findByNumber(req.workspace._id, req.params.contentNumber, PROJECTION);
  if (!content) {
    res.status(404).json({ error: 'Content not found' });
    return null;
  }
  if (content.locked) {
    res.status(403).json({ error: 'This content is locked. Upgrade your plan to regain access.', locked: true });
    return null;
  }
  return content;
}

function cleanName(name, fallback) {
  const n = typeof name === 'string' ? name.replace(/\s+/g, ' ').trim() : '';
  return n || fallback;
}

/** A pro voice as a menu line. Everything else is on the Pro voices page. */
function proVoiceLine(entry) {
  return {
    id: `${proVoice.PREFIX}${entry.slug}`,
    slug: entry.slug,
    name: entry.name,
    role: entry.role,
    group: entry.group,
    promise: entry.promise,
  };
}

/**
 * The article's own voice that does not apply, for the note under the chips.
 * reason 'plan': it is still there, but the plan does not cover it. 'gone': it
 * was deleted.
 */
function missingVoice(id, voices) {
  const pro = proVoice.entryOf(id);
  if (pro) return { id, name: pro.name, reason: 'plan' };
  const locked = voices.find((v) => String(v._id) === id);
  return locked ? { id, name: cleanName(locked.name, 'Untitled'), reason: 'plan' } : { id, name: '', reason: 'gone' };
}

/** The answer of GET and PUT for this article (lean content). */
async function voiceState(content) {
  const workspaceId = content.workspaceId;
  const choice = contentVoice.choiceOf(content);
  const [voices, avatars, resolvedVoice, chosenAvatar, pro] = await Promise.all([
    // Locked voices (a downgraded plan) are listed too, marked locked: the
    // workspace's voice in use can be one of them (findActiveVoice), and the
    // chip must name it (round 3 trace D12). An article cannot pick one.
    BrandVoice.find({ workspace: workspaceId })
      .select('_id name active chosenAt switchedOffAt turn createdAt settings imageStyle locked')
      .sort({ createdAt: 1 })
      .lean(),
    Avatar.find({ workspace: workspaceId, locked: { $ne: true } })
      .select('_id name active emoji avatarIconId avatarImage role')
      .sort({ createdAt: 1 })
      .lean(),
    contentVoice.resolveBrandVoice(content),
    // Round 4: the writer the article picked is kept when it is switched off
    // (as a voice is), flagged switchedOff so the chip can say so. The same
    // rule as the AI runs (aiController.loadSessionVoice).
    choice.avatarChosen && choice.avatarId ? contentVoice.findChosenAvatar(content, choice.avatarId) : Promise.resolve(null),
    proVoice.workspaceProState(workspaceId),
  ]);
  const brandVoice = resolvedVoice.brandVoice;
  // The plan no longer covers the workspace's pro voice: this one is used now.
  const standIn = pro.paused ? standInOf(voices, pro.chosenAt) : null;
  const payload = sessionVoice.sessionVoicePayload(brandVoice, chosenAvatar);
  // Round 3 trace: the choice as it applies. A chosen voice that was deleted
  // or locked reads as the workspace default (what runs use), with
  // missingChoice so the editor can say so. `stored` tells the editor whether
  // the article has a saved choice at all (the one-time move of a writer
  // kept in this browser only goes to an article without one).
  const missingChoice = resolvedVoice.missing === true;
  const effective = {
    ...choice,
    voice: missingChoice ? contentVoice.VOICE_WORKSPACE : choice.voice,
    stored: !!(content.voiceChoice && typeof content.voiceChoice === 'object'),
  };
  return {
    choice: effective,
    ...(missingChoice ? { missingChoice: true, missing: missingVoice(choice.voice, voices) } : {}),
    resolved: {
      voice: brandVoice
        ? {
          id: String(brandVoice._id),
          name: cleanName(brandVoice.name, 'Untitled'),
          source: resolvedVoice.source,
          ...(brandVoice.pro === true ? { pro: true, slug: brandVoice.slug, role: brandVoice.role } : {}),
        }
        : null,
      avatar: chosenAvatar
        ? {
          id: String(chosenAvatar._id),
          name: cleanName(chosenAvatar.name, 'Untitled writer'),
          ...(chosenAvatar.active === true ? {} : { switchedOff: true }),
        }
        : null,
      rules: payload.rules || null,
      signature: contentVoice.voiceSignature(payload, { voice: effective.voice, avatarId: effective.avatarId, avatarChosen: effective.avatarChosen }),
    },
    voices: voices.map((v) => ({
      id: String(v._id),
      name: cleanName(v.name, 'Untitled'),
      // An untouched, auto-created Default nobody chose reads as off, as on
      // the Brand Voice page (activeBrandVoice.isDormantDefault). While a pro
      // voice is in use, no custom voice is.
      active: v === standIn || (v.active === true && !isDormantDefault(v) && !pro.inUse),
      ...(v.locked === true ? { locked: true } : {}),
    })),
    // The workspace's own voice, for the "workspace voice" line of the menu
    // while the article has another one.
    proVoiceInUse: pro.inUse ? proVoiceLine(pro.inUse) : null,
    proVoices: proCatalogue.list().map(proVoiceLine),
    entitled: pro.entitled,
    avatars: avatars.map((a) => ({
      id: String(a._id),
      name: cleanName(a.name, 'Untitled writer'),
      active: a.active === true,
      emoji: a.emoji || '',
      avatarIconId: a.avatarIconId || '',
      avatarImage: a.avatarImage || '',
      role: a.role || '',
    })),
  };
}

const getVoice = async (req, res) => {
  try {
    const content = await loadContent(req, res);
    if (!content) return;
    return res.json(await voiceState(content));
  } catch (err) {
    console.error('[content-voice] read failed:', err.message);
    return res.status(500).json({ error: 'Could not load the voice for this article. Try again.' });
  }
};

const putVoice = async (req, res) => {
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const hasVoice = Object.prototype.hasOwnProperty.call(body, 'voice');
    const hasAvatar = Object.prototype.hasOwnProperty.call(body, 'avatarId');
    if (!hasVoice && !hasAvatar) {
      return res.status(400).json({ error: 'Send a voice or a writer.', code: 'INVALID_VOICE' });
    }
    const content = await loadContent(req, res);
    if (!content) return;
    const workspaceId = content.workspaceId;
    const set = {};

    if (hasVoice) {
      const v = typeof body.voice === 'string' ? body.voice.trim() : '';
      if (v === contentVoice.VOICE_WORKSPACE || v === contentVoice.VOICE_NONE) {
        set['voiceChoice.voice'] = v;
      } else if (contentVoice.isId(v)) {
        const exists = await BrandVoice.exists({ _id: v, workspace: workspaceId, locked: { $ne: true } });
        if (!exists) return res.status(404).json({ error: 'That voice is not in this workspace.', code: 'VOICE_NOT_FOUND' });
        set['voiceChoice.voice'] = v;
      } else if (proVoice.isProId(v)) {
        const chosen = await proVoice.findChosenProVoice(workspaceId, v);
        if (chosen.reason === 'gone') return res.status(404).json({ error: 'That pro voice does not exist.', code: 'VOICE_NOT_FOUND' });
        if (!chosen.voice) return res.status(403).json({ error: proVoice.LOCKED_MESSAGE, code: proVoice.LOCKED_CODE });
        set['voiceChoice.voice'] = v;
      } else {
        return res.status(400).json({ error: 'Choose a voice, the workspace voice or no voice.', code: 'INVALID_VOICE' });
      }
    }

    if (hasAvatar) {
      const a = body.avatarId;
      if (a === null || a === '') {
        set['voiceChoice.avatarId'] = null;
      } else if (typeof a === 'string' && contentVoice.isId(a)) {
        const avatar = await Avatar.findOne({ _id: a, workspace: workspaceId, locked: { $ne: true } }).select('_id active').lean();
        if (!avatar) return res.status(404).json({ error: 'That writer is not in this workspace.', code: 'AVATAR_NOT_FOUND' });
        // A switched-off writer can't be a new pick. The article's own pick
        // stays allowed (round 4: an article that picked it keeps it).
        const current = contentVoice.choiceOf(content);
        const keeps = current.avatarChosen && current.avatarId === String(avatar._id);
        if (avatar.active !== true && !keeps) {
          return res.status(409).json({ error: 'That writer is turned off. Turn it on in Custom Voice, Writers.', code: 'AVATAR_OFF' });
        }
        set['voiceChoice.avatarId'] = new mongoose.Types.ObjectId(a);
      } else {
        return res.status(400).json({ error: 'Choose a writer or none.', code: 'INVALID_AVATAR' });
      }
      set['voiceChoice.avatarChosen'] = true;
    }

    set['voiceChoice.at'] = new Date();
    set['voiceChoice.by'] = req.user && req.user.userId ? String(req.user.userId) : '';
    // An article stored before this field: start from the defaults, so a
    // writer-only change keeps following the workspace's voice.
    if (!content.voiceChoice) {
      if (!hasVoice) set['voiceChoice.voice'] = contentVoice.VOICE_WORKSPACE;
      if (!hasAvatar) {
        set['voiceChoice.avatarId'] = null;
        set['voiceChoice.avatarChosen'] = false;
      }
    }
    // Not the article body: the revision and updatedAt stay as they are, so
    // an open editor's next save is not a conflict.
    await Content.updateOne({ _id: content._id }, { $set: set }, { timestamps: false });
    const fresh = await Content.findByNumber(req.workspace._id, req.params.contentNumber, PROJECTION);
    return res.json(await voiceState(fresh || content));
  } catch (err) {
    console.error('[content-voice] save failed:', err.message);
    return res.status(500).json({ error: 'Could not save the voice for this article. Try again.' });
  }
};

module.exports = { getVoice, putVoice, voiceState };
