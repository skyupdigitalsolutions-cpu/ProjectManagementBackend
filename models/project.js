/**
 * models/project.js  — UPDATED
 * ─────────────────────────────────────────────────────────────────────────────
 * CHANGES:
 *   1. Added `client_id` — ObjectId reference to Client model
 *   2. Added `projectType` alias field that mirrors `project_type` (backward-compat)
 * Everything else is identical to the existing file.
 */

const mongoose = require("mongoose");
const { installActiveUserGuard } = require("../utils/activeUserGuard");

const ProjectSchema = mongoose.Schema(
  {
    title: {
      type: String,
      required: [true, "Please enter project title"],
      trim: true,
    },
    description: {
      type: String,
      required: [true, "Please enter project description"],
      trim: true,
    },
    manager_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: [true, "Please assign a manager"],
    },

    // Everyone the project is assigned to: managers, employees or both.
    // Written together with manager_id by services/projectAssignees.js.
    assignees: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],

    // ── NEW: Client reference ─────────────────────────────────────────────
    client_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Client",
      default: null,
    },

    // Single project_type string — matches all controller & service usage
    project_type: {
      type: String,
      enum: [
        // ── Legacy values (kept so existing documents don't break) ─────────
        "website", "mobile_app", "ecommerce", "api_service",
        "data_analytics", "design", "content", "seo", "marketing",
        "admin_dashboard", "ai_features", "other",
        "Web Development", "Mobile Development", "Data Analytics",
        "UI/UX Design", "DevOps", "QA Testing", "Content Creation",
        // ── Frontend PROJECT_TYPES (src/pages/admin/Projects.jsx) ──────────
        "website_development", "graphic_design", "ui_ux_design",
        "automation", "email_marketing", "branding", "machine_learning",
        "google_ads", "role_based_dashboards", "gmb",
        // Offered by the wizard but previously missing → project creation failed
        "social_media_marketing", "meta_ads", "video_editing",
      ],
      default: "other",
    },

    // Multi-select project types array — used by frontend wizard & plan generation
    project_types: {
      type: [String],
      enum: [
        // ── Legacy values (kept so existing documents don't break) ─────────
        "website", "mobile_app", "ecommerce", "api_service",
        "data_analytics", "design", "content", "seo", "marketing",
        "admin_dashboard", "ai_features", "other",
        // ── Frontend PROJECT_TYPES (src/pages/admin/Projects.jsx) ──────────
        "website_development", "graphic_design", "ui_ux_design",
        "automation", "email_marketing", "branding", "machine_learning",
        "google_ads", "role_based_dashboards", "gmb",
        // Offered by the wizard but previously missing → project creation failed
        "social_media_marketing", "meta_ads", "video_editing",
      ],
      default: [],
    },

    complexity: {
      type: String,
      enum: ["small", "medium", "large"],
      default: "medium",
    },

    status: {
      type: String,
      enum: ["planning", "active", "on-hold", "completed", "cancelled"],
      default: "planning",
    },
    priority: {
      type: String,
      enum: ["low", "medium", "high", "critical"],
      default: "medium",
      required: true,
    },

    start_date: { type: Date, required: [true, "Please enter start date"] },
    end_date:   { type: Date, required: [true, "Please enter end date"] },
    completed_at: { type: Date, default: null },

    // Embedded client info (kept for backward-compat — new projects use client_id)
    client_info: {
      clientName:   { type: String, default: null, trim: true },
      companyName:  { type: String, default: null, trim: true },
      email:        { type: String, default: null, trim: true },
      phone:        { type: String, default: null, trim: true },
      website:      { type: String, default: null, trim: true },
      address:      { type: String, default: null, trim: true },
      budget:       { type: String, default: null, trim: true },
      requirements: { type: String, default: null, trim: true },
      notes:        { type: String, default: null, trim: true },
    },

    plan_version: { type: Number, default: 1 },

    // Set when the project was opened from the Skyup CRM (converted lead id there).
    crm_ref: { type: String, default: null, trim: true },

    // Employees selected for THIS project. Auto-generation / auto-assignment
    // only considers these people. Empty array = fall back to all employees.
    team_members: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],

    // Document-driven creation
    documents: [{
      name:         { type: String, required: true, trim: true },
      path:         { type: String, required: true },
      size:         { type: Number, default: null },
      deliverables: [{ type: String, trim: true }],
      uploaded_at:  { type: Date, default: Date.now },
    }],
    document_path:          { type: String, default: null, trim: true },   // the first document
    document_text:          { type: String, default: null, trim: true },
    extracted_description:  { type: String, default: null, trim: true },
    extracted_deliverables: [{ type: String, trim: true }],
  },
  { timestamps: true }
);

ProjectSchema.pre("save", async function () {
  if (this.end_date <= this.start_date) {
    throw new Error("end_date must be after start_date");
  }
});

// Fast lookup
ProjectSchema.index({ client_id: 1 });
ProjectSchema.index({ manager_id: 1, status: 1 });
ProjectSchema.index({ assignees: 1 });

// Never make an inactive (deactivated) user the manager or a team member.
installActiveUserGuard(ProjectSchema, {
  fields: ['manager_id', 'assignees', 'team_members'],
  roots:  ['manager_id', 'assignees', 'team_members'],
});

// Open pages refresh themselves when this collection changes
require('../services/liveUpdates').watchModel(ProjectSchema, 'projects');

const Project = mongoose.model("Project", ProjectSchema);
module.exports = Project;