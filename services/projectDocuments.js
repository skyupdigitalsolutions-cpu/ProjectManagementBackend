/**
 * services/projectDocuments.js
 * Reference documents of a project: project.documents[].
 *
 * Projects from before this list existed have only `document_path`. That file
 * is shown as the first document (id "legacy") and joins the list on the next upload.
 * `document_path` always points to the first document, for older callers.
 */
const fs      = require('fs');
const path    = require('path');
const Project = require('../models/project');
const { parseProjectDocument } = require('./documentParser');

const LEGACY = 'legacy';

/** Multer entry → list entry. Multer reads UTF-8 file names as latin1. */
const fromUpload = (file) => ({
  name: path.basename(Buffer.from(file.originalname, 'latin1').toString('utf8')),
  path: file.path,
  size: file.size,
});

const legacyEntry = (project) => ({
  name: `Reference document${path.extname(project.document_path)}`,
  path: project.document_path,
  size: null,
  deliverables: project.extracted_deliverables ?? [],
});

/** Every document of the project, with its path on disk (server use only). */
function allDocuments(project) {
  if (project.documents?.length) return project.documents;
  return project.document_path ? [{ _id: LEGACY, ...legacyEntry(project) }] : [];
}

/** What the browser may see. */
const publicDocuments = (project) =>
  allDocuments(project).map((d) => ({ _id: String(d._id), name: d.name, size: d.size, uploaded_at: d.uploaded_at ?? null }));

const findDocument = (project, docId) => allDocuments(project).find((d) => String(d._id) === String(docId));

/** Adds one uploaded file. The text is read afterwards, so the upload is quick. */
async function addDocument(project, file) {
  if (!project.documents?.length && project.document_path) {
    // Only once, also when two uploads arrive together
    await Project.updateOne(
      { _id: project._id, 'documents.0': { $exists: false } },
      { $push: { documents: legacyEntry(project) } }
    );
  }
  const updated = await Project.findByIdAndUpdate(
    project._id,
    {
      $push: { documents: fromUpload(file) },
      ...(!project.document_path && { $set: { document_path: file.path } }),
    },
    { new: true }
  );
  readDocument(project._id, file.path, project.title)
    .catch((err) => console.error('Document parsing failed:', err.message));
  return updated;
}

async function readDocument(projectId, filePath, title) {
  const parsed = await parseProjectDocument(filePath, title);
  const deliverables = parsed.deliverables || [];
  await Project.updateOne(
    { _id: projectId, 'documents.path': filePath },
    {
      $set: {
        'documents.$.deliverables': deliverables,
        document_text: parsed.rawText || null,
        ...(parsed.description && { extracted_description: parsed.description }),
      },
      $addToSet: { extracted_deliverables: { $each: deliverables } },
    }
  );
}

/** Removes one document and its file; the deliverables found only in it go too. */
async function removeDocument(project, docId) {
  const doc = findDocument(project, docId);
  if (!doc) return null;
  const rest = allDocuments(project).filter((d) => d.path !== doc.path);
  const updated = await Project.findByIdAndUpdate(
    project._id,
    {
      $pull: { documents: { path: doc.path } },
      $set: {
        document_path:          rest[0]?.path ?? null,
        extracted_deliverables: [...new Set(rest.flatMap((d) => d.deliverables ?? []))],
        ...(!rest.length && { document_text: null }),
      },
    },
    { new: true }
  );
  deleteFile(doc.path);
  return updated;
}

const deleteFile = (filePath) => fs.unlink(filePath, () => { /* already gone */ });
const deleteAllFiles = (project) => allDocuments(project).forEach((d) => deleteFile(d.path));

module.exports = { fromUpload, allDocuments, publicDocuments, findDocument, addDocument, removeDocument, deleteAllFiles };