const { activeSessionDeadline, bearerToken, verifySessionToken } = require("../sessionAuth");

module.exports = function createAuthMiddleware(sessionStore, jwtSecret) {
  return async (req, res, next) => {
    const token = bearerToken(req);
    if (!token) return res.status(401).json({ error: "No token provided" });

    const identity = verifySessionToken(token, jwtSecret);
    if (!identity) return res.status(401).json({ error: "Invalid or expired token" });

    let session;
    try {
      session = await sessionStore.findActiveSession(identity);
    } catch {
      return res.status(503).json({ error: "Unable to validate session" });
    }

    if (activeSessionDeadline(identity, session) === null) {
      return res.status(401).json({ error: "Invalid or expired token" });
    }

    req.user = { user_id: identity.userId, role: session.role };
    next();
  };
};
