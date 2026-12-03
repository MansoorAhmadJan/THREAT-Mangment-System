const localOrigins = ["http://localhost:5500", "http://127.0.0.1:5500"];

function frontendAccess(configuredOrigins) {
  const origins = configuredOrigins === undefined ? localOrigins : configuredOrigins.split(",").map(entry => {
    let url;
    try { url = new URL(entry.trim()); } catch { /* Reject invalid origin entries below. */ }
    if (!url || !["http:", "https:"].includes(url.protocol) || url.href !== `${url.origin}/`) {
      throw new Error("CTMS_FRONTEND_ORIGINS must contain a comma-separated list of HTTP(S) origins.");
    }
    return url.origin;
  });

  return {
    cors: {
      origin: origins,
      methods: ["GET", "POST", "PUT", "DELETE"],
      allowedHeaders: ["Content-Type", "Authorization"]
    },
    allowRequest(request, callback) {
      const origin = request.headers.origin;
      callback(null, origin === undefined || origins.includes(origin));
    }
  };
}

module.exports = frontendAccess;
