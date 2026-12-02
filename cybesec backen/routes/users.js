const express = require("express");
const router = express.Router();
const bcrypt = require("bcrypt");
const db = require("../config/db");
const { body, param, validationResult } = require("express-validator");
const { isAccountRole } = require("../accountRoles");
const requireRole = require("../middleware/requireRole");
const { createSessionStore } = require("../sessionStore");

async function withUserTransaction(update) {
  const connection = await db.promise().getConnection();
  let committed = false;

  try {
    await connection.beginTransaction();
    if (!(await update(connection))) return false;
    await connection.commit();
    committed = true;
    return true;
  } finally {
    if (!committed) {
      try {
        await connection.rollback();
      } catch (error) {
        connection.destroy();
        throw error;
      }
    }
    connection.release();
  }
}

class UserManagementError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function sendUserManagementError(res, error, fallback) {
  if (error instanceof UserManagementError) {
    return res.status(error.status).json({ error: error.message });
  }
  return res.status(500).json({ error: fallback });
}

async function protectActiveAdministrators(connection, actorId, userId, removesAdmin) {
  // All three account mutations take these locks before locking any target row.
  const [administrators] = await connection.execute(
    `SELECT user_id FROM users FORCE INDEX (PRIMARY)
     WHERE disabled_at IS NULL AND CAST(role AS BINARY) = 'Admin'
     ORDER BY user_id FOR UPDATE`
  );
  if (removesAdmin && administrators.length === 1 && administrators[0].user_id === userId) {
    throw new UserManagementError(409, "Cannot remove the last active administrator");
  }
  if (!administrators.some(admin => admin.user_id === actorId)) {
    throw new UserManagementError(403, "Your administrator access is no longer active");
  }
}

function auditUserChange(connection, action, userId, actorId, description) {
  return connection.execute(
    "INSERT INTO auditlogs (action, table_name, record_id, description, performed_by) VALUES (?,?,?,?,?)",
    [action, "Users", userId, description, actorId]
  );
}

function changePassword(userId, actorId, hash, verifiedHash) {
  return withUserTransaction(async connection => {
    // Login also locks the user row before touching sessions.
    if (verifiedHash !== undefined) {
      const [[account]] = await connection.execute(
        "SELECT password FROM users WHERE user_id = ? FOR UPDATE",
        [userId]
      );
      if (account?.password !== verifiedHash) return false;
    }
    const [result] = await connection.execute(
      "UPDATE users SET password = ? WHERE user_id = ?",
      [hash, userId]
    );
    if (result.affectedRows === 0) return false;

    await createSessionStore(connection).revokeUserSessions(userId);
    await auditUserChange(connection, "UPDATE", userId, actorId, "Password changed");
    return true;
  });
}

// GET all users — Admin only: this is an account roster (emails, roles), not operational data
router.get("/", requireRole("Admin"), async (req, res) => {
  try {
    const [rows] = await db.promise().execute(
      "SELECT user_id, username, email, role, created_at, disabled_at FROM users"
    );
    return res.json(rows);
  } catch {
    return res.status(500).json({ error: "Unable to list users" });
  }
});

// POST add new user — Admin only: creating accounts is privilege management
router.post("/",
  requireRole("Admin"),
  body("username").trim().notEmpty().withMessage("username is required"),
  body("email").optional({ checkFalsy: true }).isEmail().withMessage("email must be valid"),
  body("role").optional().custom(isAccountRole).withMessage("Invalid role"),
  body("password").notEmpty().withMessage("Password is required")
    .isLength({ min: 6 }).withMessage("Password must be at least 6 characters"),
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });

    const { username, email, role, password } = req.body;

    try {
      const hashed = await bcrypt.hash(password, 10);
      db.query(
        "INSERT INTO Users (username, email, role, password) VALUES (?,?,?,?)",
        [username, email, role || "Viewer", hashed],
        (err, result) => {
          if (err) return res.status(500).json({ error: err.message });

          db.query(
            "INSERT INTO AuditLogs (action, table_name, record_id, description, performed_by) VALUES (?,?,?,?,?)",
            ["INSERT", "Users", result.insertId, `User created: ${username} (${role || "Viewer"})`, req.user.user_id],
            (auditErr) => { if (auditErr) console.error("Audit log failed:", auditErr.message); }
          );

          res.json({ message: "User added", id: result.insertId });
        }
      );
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }
);

// PUT update user — Admin only: this route can change a user's role (privilege escalation surface)
router.put("/:id",
  requireRole("Admin"),
  param("id").isInt({ min: 1, max: 2147483647 }).withMessage("Invalid user id"),
  body("username").optional().trim().notEmpty().withMessage("username cannot be empty"),
  body("email").optional({ checkFalsy: true }).isEmail().withMessage("email must be valid"),
  body("role").optional().custom(isAccountRole).withMessage("Invalid role"),
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });

    const { username, email, role } = req.body ?? {};
    const userId = Number(req.params.id);
    const actorId = req.user.user_id;
    try {
      const found = await withUserTransaction(async connection => {
        await protectActiveAdministrators(connection, actorId, userId, role !== undefined && role !== "Admin");
        const [[account]] = await connection.execute(
          "SELECT username FROM users WHERE user_id = ? FOR UPDATE",
          [userId]
        );
        if (!account) return false;
        await connection.execute(
          `UPDATE users SET username = COALESCE(?, username),
           email = CASE WHEN ? THEN ? ELSE email END, role = COALESCE(?, role) WHERE user_id = ?`,
          [username ?? null, email !== undefined, email ?? null, role ?? null, userId]
        );
        await auditUserChange(connection, "UPDATE", userId, actorId, `User details updated: ${username ?? account.username}`);
        return true;
      });
      if (!found) return res.status(404).json({ error: "User not found" });
    } catch (error) {
      return sendUserManagementError(res, error, "Unable to update user");
    }
    return res.json({ message: "User updated" });
  }
);

// PUT change password — Self-service requires the current password. Admins can reset other accounts.
router.put("/:id/password",
  (req, res, next) => {
    if (req.user.role === "Admin" || String(req.user.user_id) === String(req.params.id)) {
      return next();
    }
    return res.status(403).json({ error: "Forbidden — you can only change your own password" });
  },
  param("id").isInt({ min: 1, max: 2147483647 }).withMessage("Invalid user id"),
  body("password").notEmpty().withMessage("Password is required")
    .isLength({ min: 6 }).withMessage("Password must be at least 6 characters"),
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });

    const { password, currentPassword } = req.body;
    const userId = Number(req.params.id);
    const isSelf = userId === req.user.user_id;

    try {
      let verifiedHash;
      if (isSelf) {
        if (typeof currentPassword !== "string" || currentPassword.length === 0) {
          return res.status(400).json({ error: "Current password is required" });
        }

        // Verify the current password without holding the transaction lock.
        const [[account]] = await db.promise().execute(
          "SELECT password FROM users WHERE user_id = ?",
          [userId]
        );
        if (!account) return res.status(404).json({ error: "User not found" });
        if (!(await bcrypt.compare(currentPassword, account.password))) {
          return res.status(400).json({ error: "Current password is incorrect" });
        }
        verifiedHash = account.password;
      }

      const hash = await bcrypt.hash(password, 10);
      if (!(await changePassword(userId, req.user.user_id, hash, verifiedHash))) {
        if (isSelf) return res.status(409).json({ error: "Password changed. Sign in again and retry." });
        return res.status(404).json({ error: "User not found" });
      }
    } catch {
      return res.status(500).json({ error: "Unable to change password" });
    }

    return res.json({ message: "Password changed" });
  }
);

// PUT disable user — Admin only. Retain the account and its historical references.
router.put("/:id/disable",
  requireRole("Admin"),
  param("id").isInt({ min: 1, max: 2147483647 }).withMessage("Invalid user id"),
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });

    const userId = Number(req.params.id);
    const actorId = req.user.user_id;
    try {
      const found = await withUserTransaction(async connection => {
        await protectActiveAdministrators(connection, actorId, userId, true);
        // Match login's lock order so a concurrent login cannot leave behind a session.
        const [[account]] = await connection.execute(
          "SELECT disabled_at FROM users WHERE user_id = ? FOR UPDATE",
          [userId]
        );
        if (!account) return false;

        const wasActive = account.disabled_at === null;
        if (wasActive) {
          await connection.execute(
            "UPDATE users SET disabled_at = UTC_TIMESTAMP(6) WHERE user_id = ?",
            [userId]
          );
        }
        await createSessionStore(connection).revokeUserSessions(userId);
        if (wasActive) await auditUserChange(connection, "UPDATE", userId, actorId, "User disabled");
        return true;
      });
      if (!found) return res.status(404).json({ error: "User not found" });
    } catch (error) {
      return sendUserManagementError(res, error, "Unable to disable user");
    }

    return res.json({ message: "User disabled" });
  }
);

// DELETE user — Admin only
router.delete("/:id",
  requireRole("Admin"),
  param("id").isInt({ min: 1, max: 2147483647 }).withMessage("Invalid user id"),
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });

    const userId = Number(req.params.id);
    const actorId = req.user.user_id;
    try {
      const found = await withUserTransaction(async connection => {
        await protectActiveAdministrators(connection, actorId, userId, true);
        const [result] = await connection.execute("DELETE FROM users WHERE user_id = ?", [userId]);
        if (result.affectedRows === 0) return false;
        if (userId === actorId) {
          // The record ID identifies the actor when the account itself is gone.
          await auditUserChange(connection, "DELETE", userId, null, "User deleted their own account");
        } else {
          await auditUserChange(connection, "DELETE", userId, actorId, "User deleted");
        }
        return true;
      });
      if (!found) return res.status(404).json({ error: "User not found" });
    } catch (error) {
      if (error.code === "ER_ROW_IS_REFERENCED_2") {
        return res.status(409).json({ error: "This user has linked records. Disable the account to preserve them." });
      }
      return sendUserManagementError(res, error, "Unable to delete user");
    }
    return res.json({ message: "User deleted" });
  }
);

module.exports = router;
