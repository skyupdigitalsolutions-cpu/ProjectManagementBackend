/**
 * routes/Index.js — MERGED
 * ─────────────────────────────────────────────────────────────────────────────
 * Combines:
 *  - All original core routes
 *  - clientRoutes        → /clients
 *  - importRoutes        → /import
 *  - uploadRoutes        → /upload
 *  - esslRoutes          → /essl  (eSSL Fingerprint Machine)
 *  - excelTemplateRoutes → /excel-template  (Global Excel Template)
 *  - wfhRoutes           → /wfh    (Work From Home requests)
 *  - policyRoutes        → /policy (Attendance policy, holidays, WFH policy)
 *  - mailRoutes          → /mail   (Hostinger webmail)
 */

const express = require("express");
const router = express.Router();

// ── Auth ──────────────────────────────────────────────────────────────────────
const authRoutes = require("./Authroutes");

// ── User / People ─────────────────────────────────────────────────────────────
const userRoutes = require("./Userroutes");
const memberRoutes = require("./Memberroutes");

// ── Attendance & eSSL ─────────────────────────────────────────────────────────
const attendanceRoutes = require("./Attendanceroutes");
const esslRoutes = require("./Esslroutes");

// ── WFH & Policy ──────────────────────────────────────────────────────────────
const wfhRoutes = require("./wfhRoutes");
const policyRoutes = require("./policyRoutes");

// ── Projects & Tasks ──────────────────────────────────────────────────────────
const projectRoutes = require("./Projectroutes");
const taskRoutes = require("./Taskroutes");

// ── Clients & Import ──────────────────────────────────────────────────────────
const clientRoutes = require("./clientRoutes");
const importRoutes = require("./importRoutes");

// ── Communication ─────────────────────────────────────────────────────────────
const notificationRoutes = require("./Notificationroutes");
const meetingRoutes = require("./Meetingroutes");
const emailRoutes = require("./Emailroutes");

// ── Assignments & Reports ─────────────────────────────────────────────────────
const assignmentRoutes = require("./Assignmentroutes");
const dailyReportRoutes = require("./Dailyreportroutes");
const leaveRoutes = require("./Leaveroutes");

// ── Uploads ───────────────────────────────────────────────────────────────────
const uploadRoutes = require("./uploadRoutes");

// ── Excel Template (Global Auto-Generate) ─────────────────────────────────────
const excelTemplateRoutes = require("./Exceltemplateroutes");

// tracker route
const trackerRoutes = require("./trackerRoutes");

// ── Task Templates (per-service manual templates) ─────────────────────────────
const taskTemplateRoutes = require("./taskTemplateRoutes");

// ── Employee-only chat ────────────────────────────────────────────────────────
const employeeChatRoutes = require("./employeeChatRoutes");

// ── Hostinger webmail ─────────────────────────────────────────────────────────
const mailRoutes = require("./mailroutes");

const productivityRoutes = require("./productivityRoutes");

// ── Attendance PWA (read-only views over attendance, leave and policy) ───────
const attendanceAppRoutes = require("./attendanceAppRoutes");

// ── Live updates (tells open pages when to refresh) ───────────────────────────
const { protect } = require("../middleware/authMiddleware");
const { liveHandler } = require("../services/liveUpdates");

// ── Mount routes ──────────────────────────────────────────────────────────────
router.get("/live", protect, liveHandler);
router.use("/auth", authRoutes);
router.use("/users", userRoutes);
router.use("/members", memberRoutes);
router.use("/attendance", attendanceRoutes);
router.use("/essl", esslRoutes);
router.use("/wfh", wfhRoutes);
router.use("/policy", policyRoutes);
router.use("/projects", projectRoutes);
router.use("/tasks", taskRoutes);
router.use("/clients", clientRoutes);
router.use("/import", importRoutes);
router.use("/notifications", notificationRoutes);
router.use("/meetings", meetingRoutes);
router.use("/email", emailRoutes);
router.use("/assignments", assignmentRoutes);
router.use("/daily-reports", dailyReportRoutes);
router.use("/leaves", leaveRoutes);
router.use("/upload", uploadRoutes);
router.use("/excel-template", excelTemplateRoutes);
router.use("/tracker", trackerRoutes);
router.use("/task-templates", taskTemplateRoutes);
router.use("/employee-chat", employeeChatRoutes);
router.use("/mail", mailRoutes);
router.use("/productivity", productivityRoutes);
router.use("/attendance-app", attendanceAppRoutes);

module.exports = router;