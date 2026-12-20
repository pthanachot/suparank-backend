/**
 * Report images (Client Reports v3, SPEC-V3 section 8). Free: no AI, no
 * credits, no paid API.
 *
 * Workspace-scoped (after resolveWorkspaceWithRole + requirePermission):
 *   GET  /:workspaceNumber/report-assets          analysis:read
 *        -> 200 { assets: [{ id, url, name, mime, size, width, height, kind, createdAt }] }
 *           newest first, at most 200 (uploads and Figma frames), never the bytes
 *   POST /:workspaceNumber/report-assets?name=    analysis:use
 *        raw body, Content-Type image/png | image/jpeg | image/webp, <= 5 MB
 *        -> 201 { asset }
 *           400 { code: 'bad_image' }, 413 { code: 'too_large' },
 *           409 { code: 'asset_cap' }
 *   POST /:workspaceNumber/report-assets/figma    analysis:use
 *        JSON { url, token, name? } -> 201 { asset }
 *           400 { code: 'figma_link' }, 400 / 401 { code: 'figma_token' },
 *           404 { code: 'figma_not_found' }, 413 { code: 'too_large' },
 *           409 { code: 'asset_cap' }, 429 { code: 'figma_rate', retryAfter },
 *           502 { code: 'figma_unavailable' }
 *   DELETE /:workspaceNumber/report-assets/:assetId   analysis:use (wave 2)
 *        "Remove from library": hides the image -> 204 (also when it was
 *        removed before); 404 { code: 'not_found' } for an id not in this
 *        workspace. The public route keeps serving it.
 *   Dec 20 (SPEC-ASSETS section 3):
 *   PATCH /:workspaceNumber/report-assets/:assetId    analysis:use
 *        JSON { name?, folderId? } -> 200 { asset }; 400 bad_name,
 *        400 bad_request (neither key), 404 not_found, 404 folder_not_found
 *        (folderId null or '' = out of its folder)
 *   Dec 20, folders (reportAssetFolderService):
 *   POST report-assets?name=&folderId= also files the upload (an unknown
 *        folder is ignored)
 *   GET    /:workspaceNumber/report-assets/folders             analysis:read
 *        -> 200 { folders: [{ id, name, createdAt }] } oldest first, at most 50
 *   POST   /:workspaceNumber/report-assets/folders             analysis:use
 *        JSON { name } -> 201 { folder }; 400 bad_folder_name, 409 folder_cap
 *   PATCH  /:workspaceNumber/report-assets/folders/:folderId   analysis:use
 *        JSON { name } -> 200 { folder }; 400 bad_folder_name, 404 folder_not_found
 *   DELETE /:workspaceNumber/report-assets/folders/:folderId   analysis:use
 *        -> 204 (its images move to the top of the library); 404 folder_not_found
 *   POST /:workspaceNumber/report-assets/import/pdf?name=&maxPages=   analysis:use
 *        raw application/pdf, <= 30 MB (own rate limit, 2 at once per process)
 *        -> 201 { pages: [{ asset, widthPt, heightPt, text, tone }], pageCount, truncated }
 *           400 bad_pdf | pdf_password, 413 too_large, 429 import_busy
 *           (Retry-After), 501 pdf_unavailable, 504 import_timeout,
 *           409 asset_cap | asset_storage
 *   POST /:workspaceNumber/report-assets/import/docx?name=   analysis:use
 *        raw .docx, <= 15 MB -> 200 { blocks, images, warnings } (stores nothing)
 *           400 bad_docx, 413 too_large, 429 import_busy (Retry-After, 2 at
 *           once per process), 504 import_timeout (20 s)
 * Public (no auth, mounted under /api/public):
 *   GET  /report-assets/:assetId -> the bytes with their type, cached a year
 *        (immutable), nosniff, CSP default-src 'none', inline; 404 otherwise.
 *
 * Every error body is { error, code } with plain copy the UI shows as is.
 * The Figma token is never logged, audited or echoed.
 */

const express = require('express');
const reportAssetService = require('../services/reportAssetService');
const reportAssetFolderService = require('../services/reportAssetFolderService');
const reportImportService = require('../services/reportImportService');
const auditService = require('../services/auditService');

/** Map a service error (err.status) to { error, code }. */
function _sendError(res, err) {
  const body = { error: err.message };
  if (err.code) body.code = err.code;
  if (err.status === 429 && typeof err.retryAfter === 'number') {
    body.retryAfter = err.retryAfter;
    res.setHeader('Retry-After', String(err.retryAfter));
  }
  return res.status(err.status).json(body);
}

/**
 * Run a handler; service errors with a status map to JSON, the rest to 500.
 * `quiet`: log only the error's name and code, never its message (the
 * Figma import: nothing about the request may reach the log).
 */
function _handle(label, failMessage, fn, { quiet = false } = {}) {
  return async (req, res) => {
    try {
      await fn(req, res);
    } catch (err) {
      if (err && err.status) return _sendError(res, err);
      const what = (err && (err.code || err.name)) || 'error';
      console.error(`${label} error:`, quiet ? what : (err && err.message) || what);
      return res.status(500).json({ error: failMessage });
    }
  };
}

/** The first string value of a query parameter, else undefined. */
function _queryString(v) {
  if (typeof v === 'string') return v;
  if (Array.isArray(v) && typeof v[0] === 'string') return v[0];
  return undefined;
}

// ─── Upload body (express.raw on this route only) ───────────────

const _rawImage = express.raw({ type: reportAssetService.MIME_TYPES, limit: reportAssetService.ASSET_MAX_BYTES });

/**
 * The upload route's body parser: the raw bytes of a PNG, JPEG or WebP, at
 * most 5 MB. Over the limit answers 413 too_large (JSON, never the global
 * error page); a broken or aborted body answers 400 bad_image.
 */
function uploadBody(req, res, next) {
  _rawImage(req, res, (err) => {
    if (!err) return next();
    if (err.type === 'entity.too.large' || err.status === 413) {
      return res.status(413).json({ error: reportAssetService.MESSAGES.too_large, code: 'too_large' });
    }
    return res.status(400).json({ error: reportAssetService.MESSAGES.bad_image, code: 'bad_image' });
  });
}

// Dec 20: the import routes' raw bodies (also on their routes only).
const _rawPdf = express.raw({ type: ['application/pdf'], limit: reportImportService.PDF_MAX_BYTES });
const _rawDocx = express.raw({ type: [reportImportService.DOCX_MIME], limit: reportImportService.DOCX_MAX_BYTES });

/** A raw body parser that answers 413 too_large / 400 `badCode` as JSON. */
function _rawBody(parser, tooLargeMessage, badCode) {
  return (req, res, next) => {
    parser(req, res, (err) => {
      if (!err) return next();
      if (err.type === 'entity.too.large' || err.status === 413) {
        return res.status(413).json({ error: tooLargeMessage, code: 'too_large' });
      }
      return res.status(400).json({ error: reportImportService.MESSAGES[badCode], code: badCode });
    });
  };
}

const pdfBody = _rawBody(_rawPdf, reportImportService.MESSAGES.pdf_too_large, 'bad_pdf');
const docxBody = _rawBody(_rawDocx, reportImportService.MESSAGES.docx_too_large, 'bad_docx');

// ─── Handlers ───────────────────────────────────────────────────

const listAssets = _handle('List report assets', 'Could not load your images.', async (req, res) => {
  const assets = await reportAssetService.listAssets(req.workspace._id);
  res.json({ assets });
});

const uploadAsset = _handle('Upload report asset', 'Could not save the image.', async (req, res) => {
  const mime = String((req.headers && req.headers['content-type']) || '').split(';')[0].trim().toLowerCase();
  const asset = await reportAssetService.uploadAsset({
    workspaceId: req.workspace._id,
    organizationId: req.workspace.organizationId || null,
    userId: req.user?.userId || null,
    bytes: req.body,
    mime,
    name: _queryString(req.query?.name),
    folderId: _queryString(req.query?.folderId) || null,
  });
  auditService.fromReq(req, {
    action: 'report.asset_upload',
    resourceId: asset.id,
    meta: { name: asset.name, mime: asset.mime, size: asset.size, width: asset.width, height: asset.height },
  });
  res.status(201).json({ asset });
});

const importFigma = _handle('Import Figma frame', 'Could not import the frame.', async (req, res) => {
  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
  const asset = await reportAssetService.importFigma({
    workspaceId: req.workspace._id,
    organizationId: req.workspace.organizationId || null,
    userId: req.user?.userId || null,
    url: body.url,
    token: body.token,
    name: body.name,
  });
  // The token never reaches the audit log.
  auditService.fromReq(req, {
    action: 'report.asset_figma_import',
    resourceId: asset.id,
    meta: { name: asset.name, size: asset.size, width: asset.width, height: asset.height },
  });
  res.status(201).json({ asset });
}, { quiet: true });

const removeAsset = _handle('Remove report asset', 'Could not remove the image.', async (req, res) => {
  const assetId = req.params && req.params.assetId;
  const { removed, purged } = await reportAssetService.removeAsset(req.workspace._id, assetId);
  // Wave 4: always hidden; meta.purged counts the old unused hidden images
  // the purge deleted on the way.
  if (removed) {
    auditService.fromReq(req, { action: 'report.asset_remove', resourceId: assetId, meta: { purged: purged || 0 } });
  }
  res.status(204).end();
});

/** The JSON body as a plain object ({} for anything else). */
function _jsonBody(req) {
  return req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
}

const _has = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

/** PATCH report-assets/:assetId: { name?, folderId? } (rename, move to a folder, or both). */
const renameAsset = _handle('Update report asset', 'Could not save the change to the image.', async (req, res) => {
  const body = _jsonBody(req);
  const changes = {};
  if (_has(body, 'name')) changes.name = body.name;
  if (_has(body, 'folderId')) changes.folderId = body.folderId;
  const asset = await reportAssetService.updateAsset(req.workspace._id, req.params && req.params.assetId, changes);
  res.json({ asset });
});

// ─── Folders (Dec 20) ───────────────────────────────────────────

const listFolders = _handle('List report asset folders', 'Could not load your folders.', async (req, res) => {
  const folders = await reportAssetFolderService.listFolders(req.workspace._id);
  res.json({ folders });
});

const createFolder = _handle('Create report asset folder', 'Could not create the folder.', async (req, res) => {
  const folder = await reportAssetFolderService.createFolder(req.workspace._id, _jsonBody(req).name);
  auditService.fromReq(req, { action: 'report.asset_folder_create', resourceId: folder.id, meta: { name: folder.name } });
  res.status(201).json({ folder });
});

const renameFolder = _handle('Rename report asset folder', 'Could not rename the folder.', async (req, res) => {
  const folder = await reportAssetFolderService.renameFolder(req.workspace._id, req.params && req.params.folderId, _jsonBody(req).name);
  res.json({ folder });
});

const deleteFolder = _handle('Delete report asset folder', 'Could not delete the folder.', async (req, res) => {
  const folderId = req.params && req.params.folderId;
  const { moved } = await reportAssetFolderService.deleteFolder(req.workspace._id, folderId);
  auditService.fromReq(req, { action: 'report.asset_folder_delete', resourceId: String(folderId), meta: { moved } });
  res.status(204).end();
});

const importPdf = _handle('Import PDF', 'Could not import the PDF.', async (req, res) => {
  // The person left before the answer (tab closed, cancelled): stop the render.
  const gone = new AbortController();
  if (typeof res.on === 'function') {
    res.on('close', () => {
      if (!res.writableFinished) gone.abort();
    });
  }
  const result = await reportImportService.importPdf({
    signal: gone.signal,
    workspaceId: req.workspace._id,
    organizationId: req.workspace.organizationId || null,
    userId: req.user?.userId || null,
    bytes: Buffer.isBuffer(req.body) ? req.body : null,
    name: _queryString(req.query?.name),
    maxPages: _queryString(req.query?.maxPages),
  });
  auditService.fromReq(req, {
    action: 'report.asset_import_pdf',
    resourceId: result.pages[0] ? result.pages[0].asset.id : null,
    meta: { pages: result.pages.length, pageCount: result.pageCount, size: Buffer.isBuffer(req.body) ? req.body.length : 0 },
  });
  res.status(201).json(result);
});

const importDocx = _handle('Import Word file', 'Could not read the Word file.', async (req, res) => {
  const result = await reportImportService.importDocx({ bytes: Buffer.isBuffer(req.body) ? req.body : null });
  res.json(result);
});

/** GET /api/public/report-assets/:assetId (no auth). */
async function publicAsset(req, res) {
  try {
    const found = await reportAssetService.getPublicAsset(req.params.assetId);
    if (!found) {
      res.setHeader('Cache-Control', 'no-store');
      return res.status(404).json({ error: 'Image not found', code: 'not_found' });
    }
    res.setHeader('Content-Type', found.mime);
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'");
    res.setHeader('Content-Disposition', 'inline');
    // res.send: Content-Length, an ETag and 304 for a revalidation.
    return res.status(200).send(found.bytes);
  } catch (err) {
    console.error('Public report asset error:', err && err.message);
    res.setHeader('Cache-Control', 'no-store');
    return res.status(500).json({ error: 'Could not load the image.' });
  }
}

module.exports = {
  uploadBody,
  pdfBody,
  docxBody,
  listAssets,
  uploadAsset,
  importFigma,
  renameAsset,
  listFolders,
  createFolder,
  renameFolder,
  deleteFolder,
  importPdf,
  importDocx,
  removeAsset,
  publicAsset,
};
