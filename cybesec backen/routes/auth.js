const express = require("express");
const router = express.Router();
const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");
const db = require("../config/db").promise();
const { isAccountRole } = require("../accountRoles");
const { createSessionStore } = require("../sessionStore");
const { bearerToken, verifySessionToken } = require("../sessionAuth");

const sessionLifetimeSeconds = 8 * 60 * 60;

async function issueSession(user) {
  const connection = await db.getConnection();
  let committed = false;

  try {
    await connection.beginTransaction();
    // Recheck the credential snapshot after bcrypt, without holding a lock during bcrypt.
    const [[account]] = await connection.execute(
      `SELECT user_id, username, password, role, disabled_at
       FROM users WHERE user_id = ? FOR UPDATE`,
      [user.user_id]
    );

    if (!account || account.disabled_at !== null || !isAccountRole(account.role) ||
        account.password !== user.password || account.username !== user.username) {
      return null;
    }

    const issuedAt = Math.floor(Date.now() / 1000);
    const expiresAt = issuedAt + sessionLifetimeSeconds;
    const sessionId = await createSessionStore(connection).createSession({
      userId: account.user_id,
      expiresAt,
    });
    if (!sessionId) throw new Error("Session could not be created");

    const token = jwt.sign(
      { user_id: account.user_id, role: account.role, iat: issuedAt, exp: expiresAt },
      process.env.JWT_SECRET,
      { algorithm: "HS256", jwtid: sessionId }
    );

    await connection.commit();
    committed = true;
    return { token, username: account.username, role: account.role };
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

router.post("/login", async (req, res) => {
  const { username, password } = req.body ?? {};

  if (typeof username !== "string" || typeof password !== "string" || !username || !password) {
    return res.status(400).json({ error: "Enter username and password" });
  }

  let session;
  try {
    const [[user]] = await db.execute(
      "SELECT user_id, username, password, role FROM users WHERE username = ?",
      [username]
    );

    if (user && await bcrypt.compare(password, user.password)) {
      session = await issueSession(user);
    }
  } catch {
    return res.status(500).json({ error: "Unable to complete login" });
  }

  if (!session) return res.status(401).json({ error: "Wrong username or password" });
  return res.json({ success: true, ...session });
});

router.post("/logout", async (req, res) => {
  const identity = verifySessionToken(bearerToken(req), process.env.JWT_SECRET);
  if (!identity) return res.sendStatus(204);

  try {
    await createSessionStore(db).revokeSession(identity);
  } catch {
    return res.status(503).json({ error: "Unable to revoke session" });
  }

  return res.sendStatus(204);
});

module.exports = router;
