/**
 * services/projectAssignments.js
 * Keeps the hierarchy simple: Project → Assignment → Task.
 */
const mongoose         = require('mongoose');
const Assignment       = require('../models/assignment');
const AssignmentMember = require('../models/assignment_member');
const ProjectMember    = require('../models/project_member');

const ignoreDuplicates = (e) => { if (e.code !== 11000) throw e; };

/** The project's assignment with this title; created when it does not exist yet. */
async function findOrCreateAssignment(project, title, department = 'General') {
  const existing = await Assignment.findOne({ project_id: project._id, title });
  return existing || Assignment.create({
    project_id: project._id,
    title,
    department,
    start_date: project.start_date || null,
    end_date:   project.end_date || null,
  });
}

/** Adds people to an assignment and to its project. Already added = no change. */
async function addAssignmentMembers(assignment, userIds = []) {
  const ids = [...new Set(userIds.filter(Boolean).map(String))].filter((id) => mongoose.Types.ObjectId.isValid(id));
  if (!ids.length) return;
  await AssignmentMember.insertMany(
    ids.map((user_id) => ({ assignment_id: assignment._id, user_id })), { ordered: false }
  ).catch(ignoreDuplicates);
  await ProjectMember.insertMany(
    ids.map((user_id) => ({ project_id: assignment.project_id, user_id, role_in_project: 'developer' })), { ordered: false }
  ).catch(ignoreDuplicates);
}

/** Resolves to the assignment id (or null). Throws a 400 error if it is not part of the project. */
async function checkTaskAssignment(assignmentId, projectId) {
  if (!assignmentId) return null;
  const ok = mongoose.Types.ObjectId.isValid(assignmentId) &&
    await Assignment.exists({ _id: assignmentId, project_id: projectId });
  if (!ok) throw Object.assign(new Error('The selected assignment does not belong to this project.'), { statusCode: 400 });
  return assignmentId;
}

module.exports = { findOrCreateAssignment, addAssignmentMembers, checkTaskAssignment };