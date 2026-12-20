/**
 * Report image library folders (Dec 20, "Uploads > Folders"): a workspace
 * groups its library images (uploads and Figma frames) into named folders.
 *
 *  - list: oldest first, at most 50;
 *  - create: a cleaned name (control characters out, trimmed, at most 60
 *    characters), duplicates allowed, at most 50 per workspace;
 *  - rename: same name rules;
 *  - delete: the folder goes, its images stay in the library and move back
 *    to the top (folderId null);
 *  - moving an image in or out of a folder is PATCH report-assets/:assetId
 *    (reportAssetService.updateAsset), uploading straight into one is
 *    POST report-assets?folderId= (reportAssetService.uploadAsset).
 *
 * A malformed id, an unknown id and another workspace's folder all answer
 * 404 folder_not_found. Free: no AI model, no credits, no paid API.
 * Errors carry err.status + err.code + a plain message the UI shows, like
 * reportAssetService (which requires this module, never the other way).
 */

const mongoose = require('mongoose');
const ReportAsset = require('../models/ReportAsset');
const ReportAssetFolder = require('../models/ReportAssetFolder');

const FOLDERS_PER_WORKSPACE = 50;
const FOLDER_NAME_MAX = 60;
// The library kinds (reportAssetService.LISTED_KINDS: a test keeps them equal).
const LISTED_KINDS = ['upload', 'figma'];

// ─── Errors (plain copy: no em dash, no semicolon) ──────────────

const MESSAGES = {
  bad_folder_name: 'Give the folder a name.',
  folder_cap: `This workspace has reached ${FOLDERS_PER_WORKSPACE} folders. Delete one to add another.`,
  folder_not_found: 'This folder is no longer there.',
};

function _error(status, code, message = MESSAGES[code]) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

const badFolderName = () => _error(400, 'bad_folder_name');
const folderCap = () => _error(409, 'folder_cap');
const folderNotFound = () => _error(404, 'folder_not_found');

function _isId(v) {
  return mongoose.isObjectIdOrHexString(v);
}

const FOLDER_ID_RE = /^[a-f0-9]{24}$/i;

/**
 * A folder id from a request: a 24-hex string, or an ObjectId (internal
 * callers). Stricter than _isId, which also takes any object that claims
 * to be an ObjectId (a JSON body could send one).
 */
function _isFolderId(v) {
  return v instanceof mongoose.Types.ObjectId || (typeof v === 'string' && FOLDER_ID_RE.test(v));
}

// ─── Shapes ─────────────────────────────────────────────────────

/** A folder name: control characters to spaces, trimmed, at most 60 characters, else ''. */
function cleanFolderName(raw) {
  return typeof raw === 'string' ? raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, FOLDER_NAME_MAX).trim() : '';
}

/** API shape: { id, name, createdAt }. */
function serializeFolder(f) {
  return {
    id: String(f._id),
    name: typeof f.name === 'string' ? f.name : '',
    createdAt: f.createdAt ? new Date(f.createdAt).toISOString() : null,
  };
}

// ─── Reads ──────────────────────────────────────────────────────

/** The workspace's folders, oldest first, at most 50. */
async function listFolders(workspaceId) {
  if (!_isId(workspaceId)) return [];
  const rows = await ReportAssetFolder.find({ workspaceId })
    .sort({ createdAt: 1, _id: 1 })
    .limit(FOLDERS_PER_WORKSPACE)
    .lean();
  return rows.map(serializeFolder);
}

/** The folder `folderId` of this workspace ({ _id }), or null (malformed, unknown, another workspace's). */
async function findFolder(workspaceId, folderId) {
  if (!_isId(workspaceId) || !_isFolderId(folderId)) return null;
  return ReportAssetFolder.findOne({ _id: folderId, workspaceId }).select('_id').lean();
}

// ─── Writes ─────────────────────────────────────────────────────

/**
 * POST report-assets/folders. 400 bad_folder_name for an empty name, 409
 * folder_cap at 50. The early count and the insert are not atomic, so the
 * new row's place is counted once it landed (by _id, which orders rows
 * strictly): past the 50th it is deleted and the request gets the same 409,
 * so two racing creates at 49 leave exactly 50.
 */
async function createFolder(workspaceId, name) {
  if (!_isId(workspaceId)) throw _error(400, 'bad_request', 'Invalid workspace');
  const clean = cleanFolderName(name);
  if (!clean) throw badFolderName();
  if ((await ReportAssetFolder.countDocuments({ workspaceId })) >= FOLDERS_PER_WORKSPACE) throw folderCap();
  const created = await ReportAssetFolder.create({ workspaceId, name: clean });
  const place = await ReportAssetFolder.countDocuments({ workspaceId, _id: { $lte: created._id } });
  if (place > FOLDERS_PER_WORKSPACE) {
    await ReportAssetFolder.deleteOne({ _id: created._id });
    throw folderCap();
  }
  return serializeFolder(created.toObject());
}

/** PATCH report-assets/folders/:folderId. 404 folder_not_found, 400 bad_folder_name. */
async function renameFolder(workspaceId, folderId, name) {
  if (!_isId(workspaceId) || !_isFolderId(folderId)) throw folderNotFound();
  const clean = cleanFolderName(name);
  if (!clean) throw badFolderName();
  const row = await ReportAssetFolder.findOneAndUpdate({ _id: folderId, workspaceId }, { $set: { name: clean } }, { new: true }).lean();
  if (!row) throw folderNotFound();
  return serializeFolder(row);
}

/**
 * DELETE report-assets/folders/:folderId. The folder goes first (so a move
 * into it from another tab now fails, and one that landed just before is
 * caught by the unfile below), then every image of this workspace filed in
 * it goes back to the top of the library (folderId null): listed images
 * and hidden ones alike. The images are never deleted. The unfile also runs
 * when the folder was gone already, so a retry after a failed unfile cleans
 * up. Returns { moved } (library images moved out), or 404 folder_not_found.
 */
async function deleteFolder(workspaceId, folderId) {
  if (!_isId(workspaceId) || !_isFolderId(folderId)) throw folderNotFound();
  const folder = await ReportAssetFolder.findOneAndDelete({ _id: folderId, workspaceId }).lean();
  const listed = await ReportAsset.updateMany(
    { workspaceId, folderId, hiddenAt: null, kind: { $in: LISTED_KINDS } },
    { $set: { folderId: null } }
  );
  await ReportAsset.updateMany({ workspaceId, folderId }, { $set: { folderId: null } });
  if (!folder) throw folderNotFound();
  return { moved: (listed && listed.modifiedCount) || 0 };
}

module.exports = {
  FOLDERS_PER_WORKSPACE,
  FOLDER_NAME_MAX,
  LISTED_KINDS,
  MESSAGES,
  cleanFolderName,
  serializeFolder,
  listFolders,
  findFolder,
  createFolder,
  renameFolder,
  deleteFolder,
};
