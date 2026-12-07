/**
 * utils/activeUserGuard.js
 *
 * Blocks assigning work to INACTIVE (deactivated) users at the model level, so
 * every write path is covered — manual task create/edit/reassign, the project
 * wizard, Excel imports, templates, auto-assign — without each controller
 * having to remember the rule.
 *
 * Usage (in a model file, before mongoose.model(...)):
 *
 *   installActiveUserGuard(TasksSchema, {
 *     fields: ['assigned_to'],            // keys that hold user ids (any depth)
 *     roots:  ['assigned_to', 'subtasks'] // top-level paths those keys live under
 *   });
 *
 * Rules:
 *   - New docs (save / insertMany): every referenced user must not be inactive.
 *   - Edits (save / findOneAndUpdate / updateOne / updateMany / replace):
 *     only NEWLY introduced user ids are checked. A user who is already on the
 *     document stays allowed, so editing an old task of someone who has since
 *     been deactivated (title, status, due date…) keeps working.
 *   - Removals ($pull / $unset …) are never blocked.
 *
 * The thrown error has name 'ValidationError', statusCode 400 and an `errors`
 * map, so existing controller catch blocks return it as a 400 with a readable
 * message.
 */

const mongoose = require('mongoose');

const getUserModel = () => mongoose.models.User || require('../models/users');

// Update operators that only remove / don't introduce user ids
const SKIP_OPERATORS = new Set([
  '$pull', '$pullAll', '$unset', '$inc', '$min', '$max', '$mul', '$rename', '$currentDate',
]);

const QUERY_OPS = ['findOneAndUpdate', 'updateOne', 'updateMany', 'findOneAndReplace', 'replaceOne'];

const isObjectIdLike = (v) =>
  v instanceof mongoose.Types.ObjectId || (v && typeof v === 'object' && v._bsontype === 'ObjectId');

const isPlainObject = (v) =>
  v !== null && typeof v === 'object' && !Array.isArray(v) && !isObjectIdLike(v) && !(v instanceof Date);

const toId = (v) => {
  if (v === null || v === undefined || v === '') return null;
  if (isObjectIdLike(v)) return String(v);
  if (typeof v === 'string') return /^[a-f0-9]{24}$/i.test(v) ? v : null;
  if (isPlainObject(v) && v._id !== undefined) return toId(v._id); // populated user
  return null;
};

function addIds(value, out) {
  if (Array.isArray(value)) { value.forEach((v) => addIds(v, out)); return; }
  if (isPlainObject(value) && Array.isArray(value.$each)) { addIds(value.$each, out); return; }
  const id = toId(value);
  if (id) out.add(id);
}

/** Walk a doc / update / array and collect user ids stored under `fields`. */
function collectIds(node, fields, out = new Set()) {
  if (!node) return out;
  if (Array.isArray(node)) { node.forEach((n) => collectIds(n, fields, out)); return out; }
  if (node.$__ && typeof node.toObject === 'function') node = node.toObject({ depopulate: true });
  if (!isPlainObject(node)) return out;

  for (const [key, value] of Object.entries(node)) {
    if (SKIP_OPERATORS.has(key)) continue;
    const lastSegment = key.split('.').pop();
    if (fields.has(lastSegment)) addIds(value, out);
    else collectIds(value, fields, out);
  }
  return out;
}

function inactiveUserError(names, path) {
  const message = names.length === 1
    ? `${names[0]} is inactive and cannot be assigned. Please choose an active employee.`
    : `These employees are inactive and cannot be assigned: ${names.join(', ')}. Please choose active employees.`;
  const err = new Error(message);
  err.name       = 'ValidationError';
  err.statusCode = 400;
  err.code       = 'INACTIVE_ASSIGNEE';
  err.errors     = { [path]: { message, path, kind: 'inactive_user' } };
  return err;
}

/** Throws if any id in `ids` (that isn't in `allowed`) belongs to an inactive user. */
async function assertActiveUsers(ids, { allowed = new Set(), path = 'assigned_to' } = {}) {
  const toCheck = [...ids].filter((id) => !allowed.has(id));
  if (!toCheck.length) return;

  const inactive = await getUserModel()
    .find({ _id: { $in: toCheck }, status: 'inactive' })
    .select('name')
    .lean();

  if (inactive.length) {
    throw inactiveUserError(inactive.map((u) => u.name || String(u._id)), path);
  }
}

function installActiveUserGuard(schema, { fields, roots }) {
  const fieldSet   = new Set(fields);
  const projection = roots.join(' ');
  const path       = fields[0];

  // ── doc.save() / Model.create() ────────────────────────────────────────────
  schema.pre('save', async function () {
    if (!this.isNew && !roots.some((r) => this.isModified(r))) return;

    const ids = collectIds(this.toObject({ depopulate: true }), fieldSet);
    if (!ids.size) return;

    let allowed = new Set();
    if (!this.isNew) {
      const existing = await this.constructor.findById(this._id).select(projection).lean();
      allowed = collectIds(existing, fieldSet);
    }
    await assertActiveUsers(ids, { allowed, path });
  });

  // ── Model.insertMany() — Mongoose 9 passes the docs array as the argument ──
  schema.pre('insertMany', async function (docs) {
    const ids = collectIds(Array.isArray(docs) ? docs : [docs], fieldSet);
    if (ids.size) await assertActiveUsers(ids, { path });
  });

  // ── Query updates ───────────────────────────────────────────────────────────
  schema.pre(QUERY_OPS, async function () {
    const update = this.getUpdate();
    if (!update) return;

    const ids = collectIds(update, fieldSet);
    if (!ids.size) return;

    // Ids already on the matched document(s) are unchanged values re-sent by
    // an edit form — keep allowing them.
    const existing = await this.model.find(this.getFilter()).select(projection).limit(500).lean();
    await assertActiveUsers(ids, { allowed: collectIds(existing, fieldSet), path });
  });
}

module.exports = { installActiveUserGuard, assertActiveUsers, collectIds };