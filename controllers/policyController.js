/**
 * controllers/policyController.js
 *
 * Endpoints:
 *   GET    /api/policy           — get active policy (all authenticated users)
 *   GET    /api/policy/all       — get all policy versions (admin)
 *   POST   /api/policy           — create new policy / replace active (admin)
 *   PATCH  /api/policy/:id       — update a policy (admin)
 *   GET    /api/policy/holidays  — the holiday list (all authenticated users)
 *   POST   /api/policy/holidays  — add a holiday (admin)
 *   POST   /api/policy/holidays/notify — tell all employees about a year's list (admin)
 *   PATCH  /api/policy/holidays/:date — change its name, description or type (admin)
 *   DELETE /api/policy/holidays/:date — remove a holiday (admin)
 */

const Policy = require('../models/policy');
const User = require('../models/users');
const Notification = require('../models/notification');
const { invalidateRules } = require('../services/attendanceRules');

// ─────────────────────────────────────────────────────────────────────────────
//  getActivePolicy
//  GET /api/policy
// ─────────────────────────────────────────────────────────────────────────────

const getActivePolicy = async (req, res) => {
  try {
    let policy = await Policy.findOne({ is_active: true })
      .sort({ createdAt: -1 })
      .populate('created_by', 'name');

    // Auto-create a default policy if none exists
    if (!policy) {
      policy = await Policy.create({ is_active: true });
    }

    return res.status(200).json({ success: true, data: policy });
  } catch (err) {
    console.error('[Policy] getActivePolicy error:', err);
    return res.status(500).json({ success: false, message: err.message });
  }
};

// ─────────────────────────────────────────────────────────────────────────────
//  getAllPolicies
//  GET /api/policy/all
// ─────────────────────────────────────────────────────────────────────────────

const getAllPolicies = async (req, res) => {
  try {
    const policies = await Policy.find()
      .sort({ createdAt: -1 })
      .populate('created_by', 'name');

    return res.status(200).json({
      success: true,
      total:   policies.length,
      data:    policies,
    });
  } catch (err) {
    console.error('[Policy] getAllPolicies error:', err);
    return res.status(500).json({ success: false, message: err.message });
  }
};

// ─────────────────────────────────────────────────────────────────────────────
//  createPolicy
//  POST /api/policy
//  Creates a new policy and sets it as active (deactivates the old one)
// ─────────────────────────────────────────────────────────────────────────────

const createPolicy = async (req, res) => {
  try {
    // Accept every policy field the form sends (Mongoose strict mode drops
    // anything not on the schema), minus computed/protected keys.
    const payload = { ...req.body };
    ['_id', '__v', 'createdAt', 'updatedAt', 'created_by'].forEach((k) => delete payload[k]);

    // Deactivate all existing policies
    await Policy.updateMany({}, { $set: { is_active: false } });

    const policy = await Policy.create({
      ...payload,
      holidays:   payload.holidays ?? [],
      is_active:  true,
      created_by: req.user._id,
    });

    invalidateRules(); // new rules apply to the next punch

    return res.status(201).json({
      success: true,
      message: 'Policy created and set as active',
      data:    policy,
    });
  } catch (err) {
    console.error('[Policy] createPolicy error:', err);
    return res.status(500).json({ success: false, message: err.message });
  }
};

// ─────────────────────────────────────────────────────────────────────────────
//  updatePolicy
//  PATCH /api/policy/:id
// ─────────────────────────────────────────────────────────────────────────────

const updatePolicy = async (req, res) => {
  try {
    const { id } = req.params;

    // Prevent updating holidays via this endpoint (use dedicated endpoints below)
    const { holidays, device_clock_offset_since, ...rest } = req.body;

    // Remember when the machine clock correction changes, so the repair script
    // knows which stored punches were saved before the correction existed.
    if (rest.device_clock_offset_minutes !== undefined) {
      const current = await Policy.findById(id).select("device_clock_offset_minutes").lean();
      if (current && Number(current.device_clock_offset_minutes || 0) !== Number(rest.device_clock_offset_minutes)) {
        rest.device_clock_offset_since = new Date();
      }
    }

    const policy = await Policy.findByIdAndUpdate(
      id,
      { $set: rest },
      { new: true, runValidators: true }
    );

    if (!policy) {
      return res.status(404).json({ success: false, message: 'Policy not found' });
    }

    invalidateRules(); // new rules apply to the next punch

    return res.status(200).json({
      success: true,
      message: 'Policy updated',
      data:    policy,
    });
  } catch (err) {
    console.error('[Policy] updatePolicy error:', err);
    return res.status(500).json({ success: false, message: err.message });
  }
};

// ─────────────────────────────────────────────────────────────────────────────
//  getHolidays
//  GET /api/policy/holidays — every year, earliest first
// ─────────────────────────────────────────────────────────────────────────────

const getHolidays = async (req, res) => {
  try {
    const policy = await Policy.findOne({ is_active: true }).sort({ createdAt: -1 }).select('holidays').lean();
    const data = (policy?.holidays ?? [])
      .map(({ date, name, description, is_optional }) => ({ date, name, description, is_optional: !!is_optional }))
      .sort((a, b) => a.date - b.date);
    return res.status(200).json({ success: true, data });
  } catch (err) {
    console.error('[Policy] getHolidays error:', err);
    return res.status(500).json({ success: false, message: err.message });
  }
};

// ─────────────────────────────────────────────────────────────────────────────
//  notifyHolidays
//  POST /api/policy/holidays/notify   Body: { year }
//  One notification to every active employee about that year's list
// ─────────────────────────────────────────────────────────────────────────────

const notifyHolidays = async (req, res) => {
  try {
    const year = Number(req.body.year);
    if (!Number.isInteger(year)) {
      return res.status(400).json({ success: false, message: 'year is required' });
    }

    const policy = await Policy.findOne({ is_active: true }).sort({ createdAt: -1 }).select('holidays').lean();
    const list   = (policy?.holidays ?? []).filter((h) => new Date(h.date).getUTCFullYear() === year);
    if (!list.length) {
      return res.status(400).json({ success: false, message: `No holidays added for ${year} yet` });
    }

    const employees = await User.find({ role: 'employee', status: { $ne: 'inactive' } }).select('_id').lean();
    if (!employees.length) {
      return res.status(400).json({ success: false, message: 'There are no active employees to notify' });
    }

    const optional = list.filter((h) => h.is_optional).length;
    const count    = (n, word) => `${n} ${word} holiday${n === 1 ? '' : 's'}`;
    const parts    = [list.length > optional && count(list.length - optional, 'fixed'), optional && count(optional, 'optional')].filter(Boolean);
    const base     = {
      sender_id: req.user._id,
      type:      'holiday_list',
      message:   `The ${year} holiday list is available: ${parts.join(' and ')}.`,
    };
    const ids = employees.map((u) => u._id);

    await Notification.insertMany([
      ...ids.map((user_id) => ({ ...base, user_id })),
      // Copy for the admin's Sent tab
      { ...base, user_id: req.user._id, is_sent: true, is_read: true, recipient_count: ids.length, recipient_ids: ids },
    ]);

    return res.status(201).json({ success: true, message: 'Employees notified', data: { recipients: ids.length } });
  } catch (err) {
    console.error('[Policy] notifyHolidays error:', err);
    return res.status(500).json({ success: false, message: err.message });
  }
};

// ─────────────────────────────────────────────────────────────────────────────
//  addHoliday
//  POST /api/policy/holidays
//  Body: { date, name, description?, is_optional? }
//  Adds to the currently active policy
// ─────────────────────────────────────────────────────────────────────────────

const addHoliday = async (req, res) => {
  try {
    const { date, name, description, is_optional } = req.body;

    if (!date || !name) {
      return res.status(400).json({ success: false, message: 'date and name are required' });
    }

    const holidayDate = new Date(date);
    if (isNaN(holidayDate)) {
      return res.status(400).json({ success: false, message: 'Invalid date format' });
    }

    const policy = await Policy.findOne({ is_active: true });
    if (!policy) {
      return res.status(404).json({ success: false, message: 'No active policy found' });
    }

    // Prevent duplicate dates
    const duplicate = policy.holidays.some(
      h => new Date(h.date).toDateString() === holidayDate.toDateString()
    );
    if (duplicate) {
      return res.status(409).json({ success: false, message: 'A holiday already exists on this date' });
    }

    policy.holidays.push({ date: holidayDate, name: name.trim(), description: description?.trim() || null, is_optional: !!is_optional });
    policy.holidays.sort((a, b) => new Date(a.date) - new Date(b.date));
    await policy.save();

    invalidateRules(); // new rules apply to the next punch

    return res.status(201).json({
      success: true,
      message: `Holiday "${name}" added`,
      data:    policy,
    });
  } catch (err) {
    console.error('[Policy] addHoliday error:', err);
    return res.status(500).json({ success: false, message: err.message });
  }
};

// ─────────────────────────────────────────────────────────────────────────────
//  updateHoliday
//  PATCH /api/policy/holidays/:date   (YYYY-MM-DD)
//  Body: any of { name, description, is_optional }
// ─────────────────────────────────────────────────────────────────────────────

const updateHoliday = async (req, res) => {
  try {
    const targetDate = new Date(req.params.date);
    if (isNaN(targetDate)) {
      return res.status(400).json({ success: false, message: 'Invalid date format. Use YYYY-MM-DD' });
    }
    const policy  = await Policy.findOne({ is_active: true });
    const holiday = policy?.holidays.find(h => new Date(h.date).toDateString() === targetDate.toDateString());
    if (!holiday) {
      return res.status(404).json({ success: false, message: 'No holiday found on this date' });
    }

    const { name, description, is_optional } = req.body;
    if (name !== undefined) {
      if (!String(name).trim()) return res.status(400).json({ success: false, message: 'Holiday name is required' });
      holiday.name = String(name).trim();
    }
    if (description !== undefined) holiday.description = description?.trim() || null;
    if (is_optional !== undefined) holiday.is_optional = !!is_optional;
    await policy.save();

    invalidateRules(); // new rules apply to the next punch

    return res.status(200).json({ success: true, message: 'Holiday updated', data: policy });
  } catch (err) {
    console.error('[Policy] updateHoliday error:', err);
    return res.status(500).json({ success: false, message: err.message });
  }
};

// ─────────────────────────────────────────────────────────────────────────────
//  removeHoliday
//  DELETE /api/policy/holidays/:date
//  :date in format YYYY-MM-DD
// ─────────────────────────────────────────────────────────────────────────────

const removeHoliday = async (req, res) => {
  try {
    const targetDate = new Date(req.params.date);
    if (isNaN(targetDate)) {
      return res.status(400).json({ success: false, message: 'Invalid date format. Use YYYY-MM-DD' });
    }

    const policy = await Policy.findOne({ is_active: true });
    if (!policy) {
      return res.status(404).json({ success: false, message: 'No active policy found' });
    }

    const before = policy.holidays.length;
    policy.holidays = policy.holidays.filter(
      h => new Date(h.date).toDateString() !== targetDate.toDateString()
    );

    if (policy.holidays.length === before) {
      return res.status(404).json({ success: false, message: 'No holiday found on this date' });
    }

    await policy.save();

    invalidateRules(); // new rules apply to the next punch

    return res.status(200).json({
      success: true,
      message: 'Holiday removed',
      data:    policy,
    });
  } catch (err) {
    console.error('[Policy] removeHoliday error:', err);
    return res.status(500).json({ success: false, message: err.message });
  }
};

module.exports = {
  getActivePolicy,
  getAllPolicies,
  createPolicy,
  updatePolicy,
  getHolidays,
  notifyHolidays,
  addHoliday,
  updateHoliday,
  removeHoliday,
};