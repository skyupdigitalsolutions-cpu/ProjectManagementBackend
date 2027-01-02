/**
 * routes/Projectroutes.js  — UPDATED
 * ─────────────────────────────────────────────────────────────────────────────
 * CHANGES vs original:
 *  1. GET /clients-list — returns active clients for the project-creation wizard
 *  2. POST /:projectId/import  — Excel task import for a specific project
 * All original routes preserved unchanged.
 */

const express = require('express');
const router  = express.Router();
const upload  = require('../middleware/uploadMiddleware');
const { uploadExcel } = require('../middleware/uploadMiddleware');

const {
  createProject,
  getAllProjects,
  getProjectById,
  updateProject,
  deleteProject,
  getProjectStats,
  getProjectDocument,
  generateProjectPlan,
  uploadProjectDocument,
  getProjectDocuments,
  deleteProjectDocument,
  getClientsForProject,
  saveExcelTasksToProject,
} = require('../controllers/Projectcontroller');

const {
  addMember,
  getMembers,
  updateMemberRole,
  removeMember,
  leaveProject,
} = require('../controllers/Projectmembercontroller');

const { importTasksFromExcelController } = require('../controllers/importController');
const { protect, authorise } = require('../middleware/authMiddleware');

// Utility routes (must come before /:id)
router.get('/stats',          protect, authorise('admin', 'manager'), getProjectStats);
router.get('/clients-list',   protect,                                getClientsForProject);
router.post('/generate-plan', protect, authorise('admin', 'manager'), generateProjectPlan);

// Main CRUD
// Conditionally apply multer only when request is multipart (has a file upload)
// Plain JSON requests (from wizard auto-save) must NOT go through multer
const optionalUpload = (req, res, next) => {
  const ct = req.headers['content-type'] || ''
  if (ct.includes('multipart/form-data')) {
    return upload.single('document')(req, res, next)
  }
  return next()
}
router.post('/', protect, authorise('admin', 'manager'), optionalUpload, createProject);
router.get('/',  protect, getAllProjects);

// Single project
router.get('/:id',    protect,                                getProjectById);
router.patch('/:id',  protect, authorise('admin', 'manager'), updateProject);
router.delete('/:id', protect, authorise('admin'),            deleteProject);

// Document management
// A wrong file type or a file over 10 MB is the sender's mistake: say so (400)
const uploadDocument = (req, res, next) =>
  upload.single('document')(req, res, (err) =>
    err ? res.status(400).json({ success: false, message: err.code === 'LIMIT_FILE_SIZE' ? 'File must be under 10 MB' : err.message }) : next());
router.get('/:id/document',   protect, getProjectDocument);
router.patch('/:id/document', protect, authorise('admin', 'manager'),
  uploadDocument, uploadProjectDocument);
router.get('/:id/documents',           protect, getProjectDocuments);
router.get('/:id/documents/:docId',    protect, getProjectDocument);
router.delete('/:id/documents/:docId', protect, authorise('admin', 'manager'), deleteProjectDocument);

// Excel task import
router.post('/:projectId/import', protect, authorise('admin', 'manager'),
  uploadExcel, importTasksFromExcelController);

// Save excel template tasks to a project
router.post('/:id/excel-tasks/save', protect, authorise('admin', 'manager'), saveExcelTasksToProject);

// Nested member routes
router.post('/:project_id/members',              protect, authorise('admin', 'manager'), addMember);
router.get('/:project_id/members',               protect,                               getMembers);
router.patch('/:project_id/members/leave',       protect,                               leaveProject);
router.patch('/:project_id/members/:member_id',  protect, authorise('admin', 'manager'), updateMemberRole);
router.delete('/:project_id/members/:member_id', protect, authorise('admin', 'manager'), removeMember);

module.exports = router;