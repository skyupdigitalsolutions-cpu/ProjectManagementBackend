// routes/integrationRoutes.js — Skyup CRM ↔ PM link (see middleware/integrationAuth.js)
const express = require("express");
const rateLimit = require("express-rate-limit");
const integrationAuth = require("../middleware/integrationAuth");
const c = require("../controllers/integrationController");

const router = express.Router();
router.use(rateLimit({ windowMs: 60 * 1000, max: 60, standardHeaders: true, legacyHeaders: false }));
router.use(integrationAuth);

router.get("/ping", c.ping);
router.get("/employees", c.employees);             // HR details for Finance → Employees
router.get("/attendance", c.attendance);           // ?month=YYYY-MM → per-employee summary for salary slips
router.get("/clients", c.clients);                 // clients with their projects
router.post("/clients", c.upsertClient);           // converted CRM client → PM client (+ planning project)

module.exports = router;
