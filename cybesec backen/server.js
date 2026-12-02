require('dotenv').config();

const express = require("express");
const cors    = require("cors");
const http    = require("http");
const { configureIncidentNotifications } = require("./incidentNotifications");
const { createSessionStore } = require("./sessionStore");
const { startSessionCleanup } = require("./sessionCleanup");
const db = require("./config/db").promise();
const sessionStore = createSessionStore(db);
const app     = express();
const server  = http.createServer(app);
const frontendOrigins = ['http://localhost:5500', 'http://127.0.0.1:5500'];

app.use(cors({
  origin: frontendOrigins,
  methods: ['GET','POST','PUT','DELETE'],
  allowedHeaders: ['Content-Type','Authorization']
}));
app.use(express.json());

/* ── SOCKET.IO ── */
try {
  const { Server } = require("socket.io");
  const io = new Server(server, { cors: { origin: frontendOrigins } });
  configureIncidentNotifications(io, process.env.JWT_SECRET, sessionStore);
  io.on("connection", socket => {
    console.log("Client connected:", socket.id);
    socket.on("disconnect", () => console.log("Client disconnected:", socket.id));
  });
  app.set("io", io);
  console.log("Socket.IO ready");
} catch(e) {
  console.warn("Socket.IO not available");
  app.set("io", null);
}

/* ── NODEMAILER ── */
try {
  const nodemailer = require("nodemailer");
  const mailer = nodemailer.createTransport({
    host:   "smtp.gmail.com",
    port:   465,
    secure: true,
    auth: {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS
    }
  });
  app.set("mailer", mailer);
  console.log("Nodemailer ready");
} catch(e) {
  console.warn("Nodemailer not available");
  app.set("mailer", null);
}

/* ── RATE LIMITING ── */
try {
  const rateLimit = require("express-rate-limit");
  const limiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 300,
    message: { error: "Too many requests — please try again later" }
  });
  app.use("/api/", limiter);
  console.log("Rate limiting active");
} catch(e) {
  console.warn("Rate limiting not available");
}

/* ── AUTH MIDDLEWARE ── */
const authMiddleware = require("./middleware/auth")(sessionStore, process.env.JWT_SECRET);

/* ── ROUTES ── */
app.use("/api/auth",            require("./routes/auth")); // NOT protected — login must stay public
app.use("/api/threats",         authMiddleware, require("./routes/threats"));
app.use("/api/incidents",       authMiddleware, require("./routes/incidents"));
app.use("/api/vulnerabilities", authMiddleware, require("./routes/vulnerabilities"));
app.use("/api/patches",         authMiddleware, require("./routes/patches"));
app.use("/api/analysts",        authMiddleware, require("./routes/analysts"));
app.use("/api/systems",         authMiddleware, require("./routes/systems"));
app.use("/api/auditlogs",       authMiddleware, require("./routes/auditlogs"));
app.use("/api/dashboard",       authMiddleware, require("./routes/dashboard"));
app.use("/api/users",           authMiddleware, require("./routes/users"));

/* ── START ── */
let stopSessionCleanup;
let shuttingDown = false;

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;

  const cleanupStopped = stopSessionCleanup?.();
  const timeout = setTimeout(() => {
    console.error("Graceful shutdown timed out.");
    process.exit(1);
  }, 15_000);
  timeout.unref();

  try {
    const io = app.get("io");
    const webClosed = new Promise((resolve, reject) => {
      const onClose = error => {
        if (error && error.code !== "ERR_SERVER_NOT_RUNNING") return reject(error);
        resolve();
      };
      if (io) io.close(onClose).catch(reject);
      else server.close(onClose);
    });
    const results = await Promise.allSettled([cleanupStopped, webClosed]);
    await db.end();
    if (results.some(result => result.status === "rejected")) {
      throw new Error("Failed to close a server resource");
    }
  } catch {
    console.error("Graceful shutdown failed.");
    process.exitCode = 1;
  } finally {
    clearTimeout(timeout);
  }
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

server.listen(3000, () => {
  if (shuttingDown) return;
  stopSessionCleanup = startSessionCleanup(sessionStore);
  console.log("Server running at http://localhost:3000");
});
