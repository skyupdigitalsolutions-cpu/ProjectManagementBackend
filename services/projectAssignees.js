/**
 * services/projectAssignees.js
 * ─────────────────────────────────────────────────────────────────────────────
 * A project can be assigned to several people — managers, employees or both.
 *
 *   project.assignees   everyone picked in the "Assign To" field
 *   project.manager_id  the one responsible person older code relies on: the first
 *                       manager among the assignees, otherwise whoever saved it
 *
 * Every assignee is also a project member, which is what makes the project show
 * up for employees. Managers see projects where they are the manager OR an assignee.
 */

const mongoose      = require('mongoose');
const User          = require('../models/users');
const Task          = require('../models/tasks');
const ProjectMember = require('../models/project_member');
const Notification  = require('../models/notification');

function badRequest(message) {
  const err = new Error(message);
  err.name       = 'ValidationError';   // controllers answer these with a 400
  err.statusCode = 400;
  return err;
}

/** Turn the submitted ids into the two project fields. */
async function resolveAssignees(input, { currentManagerId, fallbackUserId } = {}) {
  const ids = [...new Set([].concat(input ?? []).filter(Boolean).map(String))];
  if (!ids.length) throw badRequest('Please assign the project to at least one person.');
  if (!ids.every((id) => mongoose.Types.ObjectId.isValid(id))) throw badRequest('Invalid assignee.');

  const users = await User.find({ _id: { $in: ids }, role: { $in: ['manager', 'employee'] } }).select('role').lean();
  if (users.length !== ids.length) throw badRequest('Projects can only be assigned to managers and employees.');

  const managers = ids.filter((id) => users.find((u) => String(u._id) === id).role === 'manager');
  const keep     = currentManagerId && managers.includes(String(currentManagerId));
  return {
    assignees:  ids,
    manager_id: keep ? currentManagerId : (managers[0] || fallbackUserId),
  };
}

/** Make project members match the assignees and tell the newly added people. */
async function syncAssignees(project, { previous = [], senderId } = {}) {
  const now    = (project.assignees || []).map(String);
  const before = previous.map(String);
  if (!now.length) return;

  const users  = await User.find({ _id: { $in: now } }).select('role').lean();
  const roleOf = new Map(users.map((u) => [String(u._id), u.role]));

  await Promise.all(now.map((userId) => ProjectMember.findOneAndUpdate(
    { project_id: project._id, user_id: userId },
    {
      $set:         { status: 'active' },
      $setOnInsert: { role_in_project: roleOf.get(userId) === 'manager' ? 'manager' : 'developer' },
    },
    { upsert: true, new: true }
  )));

  // Taken off the project — unless they still have tasks in it
  for (const userId of before.filter((id) => !now.includes(id))) {
    const hasTasks = await Task.exists({ project_id: project._id, assigned_to: userId });
    if (!hasTasks) {
      await ProjectMember.updateOne({ project_id: project._id, user_id: userId }, { $set: { status: 'removed' } });
    }
  }

  const added = now.filter((id) => !before.includes(id) && id !== String(senderId));
  await Promise.all(added.map((userId) => Notification.create({
    user_id:   userId,
    sender_id: senderId || null,
    message:   `You have been assigned to the project "${project.title}"`,
    type:      'project_assigned',
    ref_id:    project._id,
    ref_type:  'Project',
  }).catch(console.error)));
}

/** Mongo filter: projects this manager is responsible for or assigned to. */
const managedBy = (userId) => ({ $or: [{ manager_id: userId }, { assignees: userId }] });

/** Is this user a manager of the project (responsible or assigned)? */
const isProjectManager = (project, user) =>
  String(project.manager_id) === String(user._id) ||
  (user.role === 'manager' && (project.assignees || []).some((id) => String(id) === String(user._id)));

module.exports = { resolveAssignees, syncAssignees, managedBy, isProjectManager };