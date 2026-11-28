const { sessionDeadline, verifySessionToken } = require("./sessionAuth");

const incidentReaders = "incident-readers";
const sessionStores = new WeakMap();
const pendingNotifications = new WeakMap();
// The incident list is readable by all three CTMS roles. Write permissions are separate.
const incidentReaderRoles = new Set(["Admin", "Analyst", "Viewer"]);

function configureIncidentNotifications(io, jwtSecret, sessionStore) {
  sessionStores.set(io, sessionStore);
  io.use(async (socket, next) => {
    const identity = verifySessionToken(socket.handshake.auth?.token, jwtSecret);
    if (!identity) return next(new Error("Unauthorized"));

    let session;
    try {
      session = await sessionStore.findActiveSession(identity);
    } catch {
      return next(new Error("Unauthorized"));
    }
    if (!session || !(sessionDeadline(identity, session) > Date.now())) {
      return next(new Error("Unauthorized"));
    }
    if (!incidentReaderRoles.has(session.role)) return next(new Error("Forbidden"));

    socket.data.identity = identity;
    socket.data.expiresAt = sessionDeadline(identity, session);
    next();
  });

  io.on("connection", socket => {
    const remainingMs = socket.data.expiresAt - Date.now();
    if (remainingMs <= 0) return socket.disconnect(true);

    socket.join(incidentReaders);
    // The connection must not outlive the token that authorized it.
    const expiration = setTimeout(() => socket.disconnect(true), Math.min(remainingMs, 2 ** 31 - 1));
    socket.once("disconnect", () => clearTimeout(expiration));
  });
}

async function notifyIncidentReaders(io, event, payload) {
  const sessionStore = sessionStores.get(io);
  if (!sessionStore) return;
  const namespace = io.of("/");
  const members = namespace.adapter.rooms.get(incidentReaders);
  if (!members) return;

  // Check the deadline at dispatch because the disconnect timer can run late.
  await Promise.all([...members].map(async id => {
    const socket = namespace.sockets.get(id);
    if (!socket?.connected || socket.data.expiresAt <= Date.now()) return;

    // Database checks can finish out of order. Queue delivery for each socket.
    const previous = pendingNotifications.get(socket) ?? Promise.resolve();
    const delivery = previous.then(async () => {
      if (!socket.connected || !socket.rooms.has(incidentReaders) ||
          socket.data.expiresAt <= Date.now()) return;

      const { identity } = socket.data;
      let session;
      try {
        session = await sessionStore.findActiveSession(identity);
      } catch {
        return;
      }
      if (!socket.connected || !socket.rooms.has(incidentReaders)) return;
      if (socket.data.expiresAt <= Date.now()) return;
      if (!session || !(sessionDeadline(identity, session) > Date.now()) ||
          !incidentReaderRoles.has(session.role)) {
        socket.disconnect(true);
        return;
      }
      socket.emit(event, payload);
    });
    pendingNotifications.set(socket, delivery);
    try {
      await delivery;
    } finally {
      if (pendingNotifications.get(socket) === delivery) pendingNotifications.delete(socket);
    }
  }));
}

module.exports = { configureIncidentNotifications, notifyIncidentReaders };
