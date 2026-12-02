const { activeSessionDeadline, verifySessionToken } = require("./sessionAuth");

const incidentReaders = "incident-readers";
const sessionStores = new WeakMap();
const pendingNotifications = new WeakMap();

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
    const expiresAt = activeSessionDeadline(identity, session);
    if (expiresAt === null) return next(new Error("Unauthorized"));

    // All authenticated account roles can read incidents. Write permissions are separate.
    socket.data.identity = identity;
    socket.data.expiresAt = expiresAt;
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
      try {
        await sessionStore.withLockedActiveSession(identity, session => {
          if (!socket.connected || !socket.rooms.has(incidentReaders) ||
              socket.data.expiresAt <= Date.now()) return;
          if (activeSessionDeadline(identity, session) === null) {
            socket.disconnect(true);
            return;
          }
          socket.emit(event, payload);
        });
      } catch {
        // A failed authorization lookup skips this notification.
      }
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
