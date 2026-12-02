const jwt = require("jsonwebtoken");
const { isAccountRole } = require("./accountRoles");
const { sessionIdPattern } = require("./sessionStore");

function verifySessionToken(token, secret) {
  if (typeof token !== "string" || !token || !secret) return null;

  let claims;
  try {
    claims = jwt.verify(token, secret, { algorithms: ["HS256"] });
  } catch {
    return null;
  }

  if (!Number.isSafeInteger(claims?.user_id) || claims.user_id < 1 ||
      claims.user_id > 2147483647 || !Number.isSafeInteger(claims.exp) ||
      typeof claims.jti !== "string" || claims.jti.length !== 36 ||
      !sessionIdPattern.test(claims.jti)) {
    return null;
  }

  return { userId: claims.user_id, sessionId: claims.jti, expiresAt: claims.exp };
}

function bearerToken(req) {
  return /^Bearer ([^\s]+)$/i.exec(req.get("authorization") || "")?.[1];
}

function activeSessionDeadline(token, session) {
  if (!isAccountRole(session?.role)) return null;

  const expiresAt = Math.min(token.expiresAt, session.expiresAt) * 1000;
  return expiresAt > Date.now() ? expiresAt : null;
}

module.exports = { activeSessionDeadline, bearerToken, verifySessionToken };
