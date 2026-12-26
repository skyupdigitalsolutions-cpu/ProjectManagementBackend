/**
 * controllers/Attendancecontroller.js
 * ─────────────────────────────────────────────────────────────────────────────
 * Handlers for /api/attendance (routes/Attendanceroutes.js): the main web app's
 * admin, manager and employee attendance pages.
 *
 * NOT the same file as controllers/attendanceAppController.js, which serves
 * /api/attendance-app (the Attendance Admin app). Never copy one over the
 * other: if a handler below is missing, its route is skipped at startup and the
 * web app gets "404 Route /api/attendance not found".
 *
 * Days are IST calendar days stored as 00:00 IST, and status comes from the
 * active Policy (services/attendanceRules.js), the same as the machine punches.
 */

const mongoose   = require("mongoose");
const Attendance = require("../models/attendance");
const User       = require("../models/users");
const WfhRequest = require("../models/WfhRequest");
const rules      = require("../services/attendanceRules");
const { handleClockInAlert, handleClockOutAlert, sendDailyAttendanceDigest } = require("../services/attendanceAlerts");
const { sendTelegramMessage, isConfigured } = require("../services/telegram");
const { _internals } = require("./attendanceAppController");

const USER_FIELDS = "name email department designation role status work_mode attendance_override dailyWorkingHours employee_id";
const STATUSES = ["present", "absent", "late", "half-day", "on-leave"];
const SOURCES  = ["manual", "fingerprint", "wfh"];
const NOT_WORKED = ["absent", "on-leave"];

// ─── Helpers ─────────────────────────────────────────────────────────────────

class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }

/** Wraps a handler: HttpError → its status, anything else → logged 500. */
const handle = (name, fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    if (err.status) return res.status(err.status).json({ success: false, message: err.message });
    if (err.name === "ValidationError") return res.status(400).json({ success: false, message: err.message });
    console.error(`[attendance] ${name} error:`, err);
    return res.status(500).json({ success: false, message: "Internal server error" });
  }
};

const parseDay = (value, name = "date") => {
  const s = String(value || "");
  const ok = /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) &&
    new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;
  if (!ok) throw new HttpError(400, `${name} must be YYYY-MM-DD`);
  return s;
};

const parseInstant = (value, name) => {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) throw new HttpError(400, `${name} is not a valid date/time`);
  return d;
};

const checkId = (id, name = "id") => {
  if (!mongoose.Types.ObjectId.isValid(String(id))) throw new HttpError(400, `Invalid ${name}`);
  return String(id);
};

const paging = (query, fallback, max) => {
  const limit = Math.min(Math.max(parseInt(query.limit, 10) || fallback, 1), max);
  const page  = Math.max(parseInt(query.page, 10) || 1, 1);
  return { limit, page, skip: (page - 1) * limit };
};

/** Adds a date filter from ?date= or ?from= / ?to= or ?month=YYYY-MM. */
const dateFilter = (query) => {
  if (query.date) return rules.istDayRange(parseDay(query.date));
  let { from, to } = query;
  if (query.month) ({ from, to } = monthRange(query.month));
  if (!from && !to) return null;
  const range = {};
  if (from) range.$gte = rules.istDayStart(parseDay(from, "from"));
  if (to)   range.$lt  = new Date(rules.istDayStart(parseDay(to, "to")).getTime() + rules.DAY_MS);
  return range;
};

const monthRange = (value) => {
  const m = /^(\d{4})-(\d{2})$/.exec(String(value));
  if (!m || +m[2] < 1 || +m[2] > 12) throw new HttpError(400, "month must be YYYY-MM");
  return { from: `${m[1]}-${m[2]}-01`, to: new Date(Date.UTC(+m[1], +m[2], 0)).toISOString().slice(0, 10) };
};

/**
 * clock_in is required by the model, so a day without a login (absent, on leave,
 * or WFH marked by an admin) holds 00:00 IST there. That is not a real login.
 */
const hasLogin = (rec) => {
  if (!rec?.clock_in || rec.no_times) return false;
  if (!NOT_WORKED.includes(rec.status)) return true;
  return Boolean(rec.raw_logs?.length) || +new Date(rec.clock_in) !== +rules.istDayStart(rec.date);
};

const workedHours = (rec, clockOut = rec.clock_out) =>
  Math.round(Math.max(0, (new Date(clockOut) - new Date(rec.clock_in)) / 36e5 - (rec.break_minutes || 0) / 60) * 100) / 100;

/** What the web app receives for one record. */
const present = (doc) => {
  if (!doc) return null;
  const rec = typeof doc.toObject === "function" ? doc.toObject() : { ...doc };
  const login = hasLogin(rec);
  const r = rules.getRules();
  rec.late_by_minutes = login && rec.status === "late" ? Math.max(0, rules.istMinutes(rec.clock_in) - r.lateAfterMinutes) : 0;
  if (!login) Object.assign(rec, { clock_in: null, clock_out: null, hours_worked: null });
  delete rec.raw_logs; // the pages don't use the raw punches
  return rec;
};

/** Today's record. If a day is split over two records, the one with a login wins. */
const findToday = async (userId) => {
  const recs = await Attendance.find({ user_id: userId, date: rules.istDayRange() }).sort({ createdAt: 1 });
  return recs.find((r) => r.admin_locked) || recs.find(hasLogin) || recs[0] || null;
};

/**
 * May this person clock in from the app today? Only with an approved WFH request
 * for today, or the admin's override. Everyone else uses the machine.
 */
const manualClockAccess = async (user) => {
  const today = rules.istDayRange();
  const wfh = await WfhRequest.findOne({
    user_id: user._id, status: "approved", from_date: { $lt: today.$lt }, to_date: { $gte: today.$gte },
  }).sort({ createdAt: -1 }).lean();
  const mode = wfh ? "wfh" : user.attendance_override ? "override" : null;
  return { allowed: Boolean(mode), mode, wfh };
};

const openBreak = (rec) => (rec.breaks || []).find((b) => b.start && !b.end);

const closeBreak = (rec, now) => {
  const b = openBreak(rec);
  if (!b) return false;
  b.end = now;
  rec.break_minutes = (rec.break_minutes || 0) + Math.max(0, Math.round((now - b.start) / 60000));
  return true;
};

// ─── Employee / manager: own attendance ──────────────────────────────────────

// GET /api/attendance/today
const getTodayStatus = handle("getTodayStatus", async (req, res) => {
  await rules.loadRules();
  const [rec, access] = await Promise.all([findToday(req.user._id), manualClockAccess(req.user)]);
  res.json({
    success: true,
    data: present(rec),
    can_manual_clock: access.allowed,
    clock_mode: access.mode,
    active_wfh: access.wfh,
  });
});

// POST /api/attendance/clock-in
const clockIn = handle("clockIn", async (req, res) => {
  await rules.loadRules();
  const access = await manualClockAccess(req.user);
  if (!access.allowed) {
    throw new HttpError(403, "Please clock in on the biometric machine. To clock in from the app you need an approved WFH request for today.");
  }
  const now = new Date();
  let rec = await findToday(req.user._id);
  if (hasLogin(rec)) throw new HttpError(400, "You have already clocked in today");
  if (rec?.admin_locked) throw new HttpError(409, "An admin has already marked your attendance for today");

  if (!rec) rec = new Attendance({ user_id: req.user._id, date: rules.istDayStart(now) });
  rec.set({
    clock_in: now,
    clock_out: null,
    hours_worked: null,
    no_times: false,
    status: rules.deriveStatus(now),
    source: access.mode === "wfh" || req.user.work_mode === "wfh" ? "wfh" : "manual",
  });
  await rec.save();
  handleClockInAlert(rec, req.user).catch(() => {});
  res.status(201).json({ success: true, message: "Clocked in successfully", data: present(rec) });
});

// PATCH /api/attendance/clock-out   (also ends a break that is still open)
const clockOut = handle("clockOut", async (req, res) => {
  await rules.loadRules();
  const rec = await findToday(req.user._id);
  if (!hasLogin(rec)) throw new HttpError(400, "You have not clocked in today");
  if (rec.clock_out) throw new HttpError(400, "You have already clocked out today");
  if (rec.source === "fingerprint") throw new HttpError(403, "Your clock-out is recorded by the biometric machine");

  const now = new Date();
  closeBreak(rec, now);
  rec.clock_out = now;
  rec.hours_worked = workedHours(rec);
  if (!rec.admin_locked) rec.status = rules.deriveStatus(rec.clock_in, rec.hours_worked);
  await rec.save();
  handleClockOutAlert(rec, req.user).catch(() => {});
  res.json({ success: true, message: "Clocked out successfully", data: present(rec) });
});

// POST /api/attendance/break/start   (also for people who punched on the machine)
const startBreak = handle("startBreak", async (req, res) => {
  const rec = await findToday(req.user._id);
  if (!hasLogin(rec)) throw new HttpError(400, "You have not clocked in today");
  if (rec.clock_out) throw new HttpError(400, "You have already clocked out today");
  if (openBreak(rec)) throw new HttpError(400, "You are already on a break");
  rec.breaks.push({ start: new Date(), end: null });
  await rec.save();
  res.status(201).json({ success: true, message: "Break started", data: present(rec) });
});

// PATCH /api/attendance/break/end
const endBreak = handle("endBreak", async (req, res) => {
  const rec = await findToday(req.user._id);
  if (!rec || !closeBreak(rec, new Date())) throw new HttpError(400, "You are not on a break");
  await rec.save();
  res.json({ success: true, message: "Break ended", data: present(rec) });
});

/** One person's records, newest first. */
const sendHistory = async (req, res, userId) => {
  await rules.loadRules();
  const { limit, page, skip } = paging(req.query, 30, 400);
  const filter = { user_id: userId };
  const range = dateFilter(req.query);
  if (range) filter.date = range;
  const [records, total] = await Promise.all([
    Attendance.find(filter).sort({ date: -1 }).skip(skip).limit(limit).lean(),
    Attendance.countDocuments(filter),
  ]);
  res.json({ success: true, data: records.map(present), pagination: { total, page, limit, pages: Math.ceil(total / limit) } });
};

// GET /api/attendance/my?limit=30&page=1&month=YYYY-MM
const getMyAttendance = handle("getMyAttendance", (req, res) => sendHistory(req, res, req.user._id));

// GET /api/attendance/user/:user_id   (admin, manager)
const getUserAttendance = handle("getUserAttendance", (req, res) =>
  sendHistory(req, res, checkId(req.params.user_id, "user id")));

// GET /api/attendance/summary/:user_id?month=YYYY-MM   (own summary, or admin / manager)
const getMonthlySummary = handle("getMonthlySummary", async (req, res) => {
  const id = checkId(req.params.user_id, "user id");
  if (id !== String(req.user._id) && !["admin", "manager"].includes(req.user.role)) {
    throw new HttpError(403, "You can only view your own summary");
  }
  const month = String(req.query.month || rules.istDateKey().slice(0, 7));
  const { from, to } = monthRange(month);
  const user = await User.findById(id).select(`${USER_FIELDS} joining_date createdAt`).lean();
  if (!user) throw new HttpError(404, "User not found");
  const pol = await _internals.loadPolicy();
  const { recMap, leaveMap } = await _internals.loadRange([user._id], from, to);
  const days = _internals.resolveDays(user, from, to, recMap.get(id) || new Map(), leaveMap.get(id) || [], pol);
  res.json({ success: true, month, data: _internals.summarise(days) });
});

// ─── Admin / manager ─────────────────────────────────────────────────────────

// GET /api/attendance?date=&from=&to=&month=&status=&source=&work_mode=&department=&user_id=
const getAllAttendance = handle("getAllAttendance", async (req, res) => {
  await rules.loadRules();
  const { status, source, work_mode, department, user_id } = req.query;
  const filter = {};
  const range = dateFilter(req.query);
  if (range) filter.date = range;

  if (status === "wfh") filter.source = "wfh"; // "wfh" is a source, not a stored status
  else if (status) {
    if (!STATUSES.includes(status)) throw new HttpError(400, `status must be one of: ${STATUSES.join(", ")}, wfh`);
    filter.status = status;
  }
  if (source) {
    if (!SOURCES.includes(source)) throw new HttpError(400, `source must be one of: ${SOURCES.join(", ")}`);
    if (filter.source && filter.source !== source) return res.json({ success: true, data: [], pagination: { total: 0, page: 1, limit: 0, pages: 0 } });
    filter.source = source;
  }
  if (work_mode || department) {
    const who = {};
    if (work_mode)  who.work_mode  = String(work_mode);
    if (department) who.department = String(department);
    filter.user_id = { $in: await User.find(who).distinct("_id") };
  }
  if (user_id) {
    const id = checkId(user_id, "user id");
    filter.$and = [{ user_id: id }];
  }

  const { limit, page, skip } = paging(req.query, 500, 2000);
  const [records, total] = await Promise.all([
    Attendance.find(filter).sort({ date: -1, clock_in: 1 }).skip(skip).limit(limit).populate("user_id", USER_FIELDS).lean(),
    Attendance.countDocuments(filter),
  ]);
  res.json({ success: true, data: records.map(present), pagination: { total, page, limit, pages: Math.ceil(total / limit) } });
});

// POST /api/attendance/mark-absent  { user_ids: [], date: "YYYY-MM-DD" }
// Never wipes real logins. A later punch that day still replaces the "absent".
const markAbsent = handle("markAbsent", async (req, res) => {
  const { user_ids } = req.body || {};
  if (!Array.isArray(user_ids) || !user_ids.length) throw new HttpError(400, "Select at least one user");
  const ids = [...new Set(user_ids.map((id) => checkId(id, "user id")))];
  const day = parseDay(req.body.date || rules.istDateKey());
  if (day > rules.istDateKey()) throw new HttpError(400, "You can't mark a future day");
  const date = rules.istDayStart(day);

  const [users, existing] = await Promise.all([
    User.find({ _id: { $in: ids } }).select("name").lean(),
    Attendance.find({ user_id: { $in: ids }, date: rules.istDayRange(day) }),
  ]);
  const skipped = [];
  let marked = 0;
  for (const user of users) {
    const recs = existing.filter((r) => String(r.user_id) === String(user._id));
    if (recs.some((r) => hasLogin(r) || r.admin_locked)) { skipped.push(user.name); continue; }
    const rec = recs[0] || new Attendance({ user_id: user._id });
    rec.set({
      date, clock_in: date, clock_out: null, hours_worked: null, status: "absent", source: "manual",
      marked_by: req.user._id, marked_by_name: req.user.name, marked_at: new Date(),
    });
    await rec.save();
    marked++;
  }
  if (!marked) {
    throw new HttpError(409, skipped.length
      ? `Not marked absent, attendance is already recorded for: ${skipped.join(", ")}`
      : "No matching users found");
  }
  res.json({ success: true, message: `Marked ${marked} absent`, marked, skipped });
});

// PATCH /api/attendance/:id  { status?, clock_in?, clock_out? }   (admin)
// Locks the day, so the machine re-sending punches can't undo the correction.
const updateAttendanceRecord = handle("updateAttendanceRecord", async (req, res) => {
  await rules.loadRules();
  const { status, clock_in, clock_out } = req.body || {};
  if (status === undefined && clock_in === undefined && clock_out === undefined) throw new HttpError(400, "Nothing to update");
  const isWfh = status === "wfh"; // offered by the page; stored as source "wfh"
  if (status !== undefined && !isWfh && !STATUSES.includes(status)) {
    throw new HttpError(400, `status must be one of: ${STATUSES.join(", ")}, wfh`);
  }
  const rec = await Attendance.findById(checkId(req.params.id));
  if (!rec) throw new HttpError(404, "Attendance record not found");

  if (clock_in)                rec.clock_in  = parseInstant(clock_in, "clock_in");
  if (clock_out !== undefined) rec.clock_out = clock_out ? parseInstant(clock_out, "clock_out") : null;
  if (rec.clock_out && rec.clock_out <= rec.clock_in) throw new HttpError(400, "Clock-out must be after clock-in");
  if (clock_in) rec.no_times = false;

  rec.hours_worked = rec.clock_out ? workedHours(rec) : null;
  if (isWfh) rec.source = "wfh";
  if (status !== undefined && !isWfh) rec.status = status;
  else if (!rec.no_times) rec.status = rules.deriveStatus(rec.clock_in, rec.hours_worked);

  if (NOT_WORKED.includes(rec.status)) {
    rec.set({ clock_in: rules.istDayStart(rec.date), clock_out: null, hours_worked: null, no_times: true });
  }
  rec.set({ admin_locked: true, marked_by: req.user._id, marked_by_name: req.user.name, marked_at: new Date() });
  await rec.save();
  await rec.populate("user_id", USER_FIELDS);
  res.json({ success: true, message: "Attendance updated", data: present(rec) });
});

// ─── Telegram (admin) ────────────────────────────────────────────────────────

const requireTelegram = () => {
  if (!isConfigured()) throw new HttpError(400, "Telegram is not set up: add TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID to .env");
};
const telegramError = (reason) => new HttpError(400, /chat not found/i.test(reason || "")
  ? "Telegram: chat not found. Check TELEGRAM_CHAT_ID in .env and that the bot has been added to that chat."
  : `Telegram: ${reason || "message not sent"}`);

// POST /api/attendance/telegram/test
const testTelegram = handle("testTelegram", async (req, res) => {
  requireTelegram();
  const r = await sendTelegramMessage("✅ <b>Test message</b>\nAttendance alerts are connected.");
  if (!r.ok) throw telegramError(r.error);
  res.json({ success: true, message: "Test message sent to Telegram" });
});

// POST /api/attendance/telegram/digest?date=YYYY-MM-DD
const sendDigestNow = handle("sendDigestNow", async (req, res) => {
  requireTelegram();
  const day = parseDay(req.query.date || req.body?.date || rules.istDateKey());
  const r = await sendDailyAttendanceDigest(rules.istDayStart(day));
  if (!r.ok) throw telegramError(r.error);
  res.json({ success: true, message: "Digest sent", counts: r.counts || {} });
});

module.exports = {
  clockIn,
  clockOut,
  startBreak,
  endBreak,
  getTodayStatus,
  getMyAttendance,
  markAbsent,
  testTelegram,
  sendDigestNow,
  getMonthlySummary,
  getUserAttendance,
  getAllAttendance,
  updateAttendanceRecord,
  // controllers/integrationController.js (CRM salary slips) reads these from here.
  _internals,
};
