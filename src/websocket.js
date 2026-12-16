const { WebSocketServer, WebSocket } = require('ws');
const pool = require('./config/db');
const { verifyAccessToken } = require('./utils/tokens');

function attachWebSocket(server) {
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 16 * 1024 });
  wss.on('connection', (socket) => {
    socket.isAuthenticated = false; const timeout = setTimeout(() => socket.close(4001, 'Authentication timeout'), 5000);
    socket.on('message', async (raw) => {
      try {
        const message = JSON.parse(raw.toString()); if (message.type !== 'auth' || socket.isAuthenticated) return;
        const payload = verifyAccessToken(message.token); const [rows] = await pool.query("SELECT id FROM users WHERE id=? AND status='active' AND deleted_at IS NULL", [payload.sub]);
        if (!rows[0]) throw new Error('Inactive account'); socket.userId = rows[0].id; socket.isAuthenticated = true; clearTimeout(timeout); socket.send(JSON.stringify({ type: 'auth.ok' })); socket.send(JSON.stringify({ type: 'permissions.changed', userId: Number(socket.userId) })); broadcast({type:'presence.changed'});
      } catch (_) { socket.close(4003, 'Authentication failed'); }
    });
    socket.on('close', () => { const wasAuthenticated=socket.isAuthenticated; clearTimeout(timeout); if(wasAuthenticated)setTimeout(()=>broadcast({type:'presence.changed'}),0); }); socket.on('error', () => {});
  });
  const broadcast=(payload) => { const data = JSON.stringify(payload); const recipients=Array.isArray(payload.recipientUserIds)?new Set(payload.recipientUserIds.map(Number)):null; for (const client of wss.clients) if (client.readyState === WebSocket.OPEN && client.isAuthenticated && (!recipients||recipients.has(Number(client.userId)))) client.send(data); };
  broadcast.getOnlineUserIds=()=>[...new Set([...wss.clients].filter(client=>client.readyState===WebSocket.OPEN&&client.isAuthenticated).map(client=>Number(client.userId)))];
  return broadcast;
}

module.exports = attachWebSocket;
