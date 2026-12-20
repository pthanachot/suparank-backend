const mongoose = require('mongoose');

/**
 * A folder of a workspace's report image library (Dec 20, "Uploads >
 * Folders"). A folder only groups library images (ReportAsset.folderId):
 * deleting it moves its images back to the top of the library, never
 * deletes them (reportAssetFolderService.deleteFolder).
 *
 *   workspaceId  owner workspace (lists, the cap, deletion)
 *   name         display name, at most 60 characters (duplicates allowed)
 *
 * At most 50 per workspace (reportAssetFolderService). Deleted with the
 * workspace (deletionService.deleteWorkspaceData). No organizationId: a
 * folder never outlives its workspace, so moves and org sweeps skip it.
 */
const reportAssetFolderSchema = new mongoose.Schema(
  {
    workspaceId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Workspace',
      required: true,
    },
    name: { type: String, default: '' },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

// The library lists a workspace's folders oldest first; the cap counts them.
reportAssetFolderSchema.index({ workspaceId: 1, createdAt: 1 });

module.exports = mongoose.model('ReportAssetFolder', reportAssetFolderSchema);
