// controllers/integrationController.js
// What the Skyup CRM finance panel reads from (and writes to) this app.
// Every route is behind middleware/integrationAuth.js (shared key).
//
//   GET  /api/integration/employees            → HR details for Finance → Employees
//   GET  /api/integration/attendance?month=     → per-employee month summary (salary slips)
//   GET  /api/integration/clients               → clients + their projects
//   POST /api/integration/clients               → converted CRM client → client (+ planning project)
const User = require("../models/users");
const Client = require("../models/Client");
const Project = require("../models/project");
const ProjectMember = require("../models/project_member");
const { _internals: att } = require("./Attendancecontroller");

const fail = (res, code, message) => res.status(code).json({ success: false, message });
const str = (v, max = 300) => String(v ?? "").trim().slice(0, max);
const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const todayIst = () => new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);

exports.ping = (req, res) => res.json({ success: true, app: "project-management", time: new Date().toISOString() });

// ── Employees ────────────────────────────────────────────────────────────────
const EMP_FIELDS = "name email phone role department designation status joining_date employee_id dateOfBirth " +
  "bankName accountNumber ifscCode accountHolderName panNumber uanNumber esicNumber updatedAt";

exports.employees = async (req, res) => {
  try {
    const users = await User.find({}).select(EMP_FIELDS).sort({ name: 1 }).lean();
    res.json({
      success: true,
      employees: users.map((u) => ({
        id: String(u._id),
        employeeCode: u.employee_id || "",
        name: u.name || "",
        email: u.email || "",
        phone: u.phone || "",
        role: u.role || "",
        department: u.department || "",
        designation: u.designation || "",
        status: u.status || "active",            // active | inactive | on-leave
        dateOfJoining: u.joining_date || null,
        dob: u.dateOfBirth || null,
        bankName: u.bankName || "",
        bankAcNo: u.accountNumber || "",
        ifsc: u.ifscCode || "",
        accountHolderName: u.accountHolderName || "",
        pan: u.panNumber || "",
        uan: u.uanNumber || "",
        esic: u.esicNumber || "",
        updatedAt: u.updatedAt || null,
      })),
    });
  } catch (e) { fail(res, 500, e.message); }
};

// ── Attendance summary for a month ───────────────────────────────────────────
// Same day-by-day rules as the attendance register: a record → its status;
// approved leave → on-leave; holiday; a passed working day with nothing → absent.
exports.attendance = async (req, res) => {
  try {
    const m = /^(\d{4})-(\d{2})$/.exec(String(req.query.month || ""));
    if (!m || +m[2] < 1 || +m[2] > 12) return fail(res, 400, "month must be YYYY-MM");
    const from = `${m[1]}-${m[2]}-01`;
    const to = new Date(Date.UTC(+m[1], +m[2], 0)).toISOString().slice(0, 10);
    const daysInMonth = +to.slice(8, 10);
    const pol = await att.loadPolicy();
    const users = await User.find({}).select("name status role joining_date createdAt").lean();
    const { recMap, leaveMap } = await att.loadRange(users.map((u) => u._id), from, to);

    let workingDaysInMonth = 0;
    for (let d = from; d <= to; d = att.addDays(d, 1)) if (!pol.weeklyOffs.includes(att.weekday(d)) && !pol.holidays.has(d)) workingDaysInMonth++;

    const data = users.map((u) => {
      const days = att.resolveDays(u, from, to, recMap.get(String(u._id)) || new Map(), leaveMap.get(String(u._id)) || [], pol);
      const s = att.summarise(days);
      const unpaid = days.filter((d) => d.status === "on-leave" && d.leave_type === "unpaid" && !d.off_day).length;
      return {
        id: String(u._id), name: u.name, status: u.status,
        workingDays: s.working_days, present: s.present, late: s.late, halfDay: s.half_day,
        leave: s.leave, unpaidLeave: unpaid, paidLeave: Math.max(0, s.leave - unpaid),
        absent: s.absent, holidays: s.holidays, workedOffDays: s.worked_off_days, totalHours: s.total_hours,
      };
    });
    res.json({ success: true, month: `${m[1]}-${m[2]}`, daysInMonth, workingDaysInMonth, complete: to < todayIst(), data });
  } catch (e) { fail(res, 500, e.message); }
};

// ── Clients + projects ───────────────────────────────────────────────────────
exports.clients = async (req, res) => {
  try {
    const [clients, projects] = await Promise.all([
      Client.find({}).sort({ companyName: 1 }).lean(),
      Project.find({ client_id: { $ne: null } }).select("title status project_type start_date end_date client_id crm_ref").lean(),
    ]);
    const byClient = new Map();
    for (const p of projects) {
      const k = String(p.client_id);
      if (!byClient.has(k)) byClient.set(k, []);
      byClient.get(k).push({ id: String(p._id), title: p.title, status: p.status, type: p.project_type, startDate: p.start_date, endDate: p.end_date });
    }
    res.json({
      success: true,
      clients: clients.map((c) => ({
        id: String(c._id), name: c.name, companyName: c.companyName, email: c.email, phone: c.phone || "",
        address: c.address || "", gstNumber: c.gstNumber || "", isActive: c.isActive !== false, crmRef: c.crm_ref || null,
        projects: byClient.get(String(c._id)) || [],
      })),
    });
  } catch (e) { fail(res, 500, e.message); }
};

// CRM service name → project type
const TYPE_RULES = [
  [/seo/i, "seo"], [/google\s*ads|ppc|adwords/i, "google_ads"], [/meta|facebook|instagram/i, "meta_ads"],
  [/social/i, "social_media_marketing"], [/gmb|google\s*(my\s*)?business|business\s*profile/i, "gmb"],
  [/e-?commerce|shop/i, "ecommerce"], [/app/i, "mobile_app"], [/web|site|landing/i, "website_development"],
  [/logo|brand/i, "branding"], [/graphic|design|creative/i, "graphic_design"], [/video|reel/i, "video_editing"],
  [/email/i, "email_marketing"], [/automation|crm|bot/i, "automation"], [/content|blog/i, "content"],
];
const typeFor = (names) => {
  const types = [];
  for (const n of names) { const hit = TYPE_RULES.find(([re]) => re.test(n)); if (hit && !types.includes(hit[1])) types.push(hit[1]); }
  return types.length ? types : ["other"];
};

async function projectManager() {
  const email = str(process.env.CRM_PROJECT_MANAGER_EMAIL, 200).toLowerCase();
  if (email) {
    const u = await User.findOne({ email, status: { $ne: "inactive" } }).select("_id").lean();
    if (u) return u._id;
  }
  const admin = await User.findOne({ role: "admin", status: { $ne: "inactive" } }).sort({ createdAt: 1 }).select("_id").lean();
  if (admin) return admin._id;
  const mgr = await User.findOne({ role: "manager", status: { $ne: "inactive" } }).sort({ createdAt: 1 }).select("_id").lean();
  return mgr ? mgr._id : null;
}

// Idempotent: the same CRM ref never creates a second client or project.
exports.upsertClient = async (req, res) => {
  try {
    const b = req.body || {};
    const crmRef = str(b.crmRef, 64);
    if (!crmRef) return fail(res, 400, "crmRef is required");
    const email = str(b.email, 200).toLowerCase();
    const name = str(b.name, 200);
    const companyName = str(b.companyName, 200) || name;
    if (!name) return fail(res, 400, "Client name is required");

    // 1 · client: by CRM ref, else the same email (link it), else create
    let client = await Client.findOne({ crm_ref: crmRef });
    let clientAction = "existing";
    if (!client && email) {
      client = await Client.findOne({ email: new RegExp(`^${esc(email)}$`, "i") });
      if (client) { clientAction = "linked"; if (!client.crm_ref) { client.crm_ref = crmRef; await client.save(); } }
    }
    if (!client) {
      if (!email || !/^\S+@\S+\.\S+$/.test(email)) return fail(res, 422, "The client needs a valid email to be added to project management.");
      client = await Client.create({
        name, companyName, email,
        phone: str(b.phone, 40) || null, address: str(b.address, 500) || null,
        gstNumber: str(b.gstNumber, 20) || null,
        notes: str(b.notes, 1000) || "Added from Skyup CRM (converted lead).",
        crm_ref: crmRef,
      });
      clientAction = "created";
    }

    // 2 · project (optional): by CRM ref, else create in "planning"
    let project = null, projectAction = "skipped";
    if (b.project) {
      project = await Project.findOne({ crm_ref: crmRef });
      projectAction = project ? "existing" : "created";
      if (!project) {
        const manager = await projectManager();
        if (!manager) return fail(res, 422, "No active admin or manager in project management to own the project.");
        const services = Array.isArray(b.project.services) ? b.project.services.map((s) => str(s, 120)).filter(Boolean) : [];
        const types = typeFor(services.length ? services : [str(b.project.title)]);
        const start = b.project.startDate ? new Date(b.project.startDate) : new Date();
        const startOk = isNaN(start) ? new Date() : start;
        const end = new Date(startOk.getTime() + 30 * 86400000);
        project = await Project.create({
          title: str(b.project.title, 200) || `${companyName} — ${services.join(", ") || "New project"}`,
          description: str(b.project.description, 4000) || `Converted in Skyup CRM. Services: ${services.join(", ") || "—"}.`,
          manager_id: manager,
          client_id: client._id,
          status: "planning",
          priority: "medium",
          project_type: types[0],
          project_types: types,
          start_date: startOk,
          end_date: end,
          client_info: {
            clientName: name, companyName, email: email || client.email, phone: str(b.phone, 40) || null,
            address: str(b.address, 500) || null, budget: str(b.project.budget, 60) || null,
            requirements: str(b.project.requirements, 2000) || null, notes: "Added from Skyup CRM.",
          },
          crm_ref: crmRef,
        });
        // Manager is a member, like projects made in the app. No tasks are
        // auto-generated or assigned: the team plans it from here.
        await ProjectMember.create({ project_id: project._id, user_id: manager, role_in_project: "manager" }).catch(() => {});
      }
    }

    res.status(clientAction === "created" || projectAction === "created" ? 201 : 200).json({
      success: true,
      client: { id: String(client._id), action: clientAction },
      project: project ? { id: String(project._id), title: project.title, action: projectAction } : null,
    });
  } catch (e) {
    if (e && e.code === 11000) return fail(res, 409, "A client with this email already exists.");
    if (e && e.name === "ValidationError") return fail(res, 400, e.message);
    fail(res, 500, e.message);
  }
};
