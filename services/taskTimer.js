/**
 * services/taskTimer.js
 * ─────────────────────────────────────────────────────────────────────────────
 * Time tracking for tasks. Every task status change goes through this file so
 * the clock can never get out of step with the status.
 *
 *   todo ──Start──▶ in-progress ──Hold (reason)──▶ on-hold ──Resume──▶ in-progress
 *                        └────────Complete────────▶ completed ──Reopen──▶ in-progress
 *
 * Fields on the task:
 *   started_at          first time the task was started (never overwritten)
 *   timer_started_at    start of the CURRENT running stretch, null when stopped
 *   time_spent_seconds  finished stretches added up (time on hold is excluded)
 *   hold_logs           one entry per hold: reason, held_at, resumed_at, held_by
 *
 * Time taken = time_spent_seconds + (now - timer_started_at, if running)
 */

const Task = require('../models/tasks');

// Set by the server only. Never accepted from a request body.
const TIMER_FIELDS = ['started_at', 'timer_started_at', 'time_spent_seconds', 'hold_logs', 'actual_hours'];

// What an employee may do to their own task. Admins/managers are not restricted.
const EMPLOYEE_FLOW = {
  todo:          ['in-progress'],
  unassigned:    ['in-progress'],
  'in-progress': ['on-hold', 'completed'],
  'on-hold':     ['in-progress'],
  completed:     ['in-progress'],
};

function fail(message, statusCode = 400) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function assertEmployeeMayChange(user, from, to) {
  if (user?.role !== 'employee') return;
  if ((EMPLOYEE_FLOW[from] || []).includes(to)) return;

  if (from === 'on-hold') throw fail('This task is on hold. Resume it first.');
  if (['todo', 'unassigned'].includes(from)) throw fail('Start the task first.');
  throw fail(`You cannot change this task from "${from}" to "${to}".`);
}

/** Seconds worked so far, including the stretch that is still running. */
function secondsSpent(task, now = new Date()) {
  const running = task.timer_started_at
    ? Math.max(0, Math.round((now - new Date(task.timer_started_at)) / 1000))
    : 0;
  return (task.time_spent_seconds || 0) + running;
}

/** Fields for a brand-new task that is created directly in a given status. */
function initialTimerFields(status, { reason, userId, now = new Date() } = {}) {
  if (status === 'in-progress') return { started_at: now, timer_started_at: now };
  if (status === 'on-hold') {
    const text = String(reason || '').trim();
    if (!text) throw fail('Please enter a reason for putting the task on hold.');
    return { hold_logs: [{ reason: text, held_at: now, held_by: userId || null }] };
  }
  if (status === 'completed') return { completed_at: now, progress_percent: 100 };
  return {};
}

/** Build the Mongo update that moves `task` to `status`. */
function buildTransition(task, status, { reason, userId, now = new Date() } = {}) {
  const $set = { status };
  const update = { $set };
  const options = {};

  if (status === 'in-progress') {
    $set.timer_started_at = now;
    if (!task.started_at) $set.started_at = now;
  } else if (task.timer_started_at) {
    $set.time_spent_seconds = secondsSpent(task, now);
    $set.timer_started_at   = null;
  }

  if (status === 'on-hold') {
    const text = String(reason || '').trim();
    if (!text) throw fail('Please enter a reason for putting the task on hold.');
    update.$push = { hold_logs: { reason: text, held_at: now, held_by: userId || null } };
  } else if ((task.hold_logs || []).some((h) => !h.resumed_at)) {
    $set['hold_logs.$[open].resumed_at'] = now;
    options.arrayFilters = [{ 'open.resumed_at': null }];
  }

  if (status === 'completed') {
    $set.completed_at     = now;
    $set.progress_percent = 100;
    const total = secondsSpent(task, now);
    if (total > 0) $set.actual_hours = Math.round((total / 3600) * 100) / 100;
  } else {
    $set.completed_at = null;
  }

  return { update, options };
}

/**
 * Move a task to a new status and save `extra` fields in the same write.
 * The filter repeats the status and clock we loaded, so a double click or two
 * open tabs cannot count the same stretch twice.
 */
async function changeStatus(task, status, { user, reason, extra = {}, push = {} } = {}) {
  const { update, options } = buildTransition(task, status, { reason, userId: user?._id });
  update.$set = { ...extra, ...update.$set };
  if (Object.keys(push).length) update.$push = { ...update.$push, ...push };

  const updated = await Task.findOneAndUpdate(
    { _id: task._id, status: task.status, timer_started_at: task.timer_started_at ?? null },
    update,
    { ...options, new: true, runValidators: true }
  );
  if (!updated) throw fail('This task was just updated elsewhere. Refresh and try again.', 409);
  return updated;
}

module.exports = {
  TIMER_FIELDS,
  assertEmployeeMayChange,
  secondsSpent,
  initialTimerFields,
  buildTransition,
  changeStatus,
};