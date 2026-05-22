const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { v4: uuidv4 } = require('uuid');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] }
});

// ── In-memory DB (замените на MongoDB Atlas free tier для продакшн) ──
const users = new Map();     // userId → user object
const messages = new Map();  // chatId → [messages]
const onlineUsers = new Map(); // userId → socketId

const JWT_SECRET = process.env.JWT_SECRET || 'nexus-v2-secret-key-change-in-production';

app.use(cors());
app.use(express.json());
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

// Создаём папку для загрузок
if (!fs.existsSync('./uploads')) fs.mkdirSync('./uploads');

// ── Multer для медиа ──
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, './uploads'),
  destination: './uploads',
  filename: (req, file, cb) => cb(null, `${uuidv4()}${path.extname(file.originalname)}`)
});
const upload = multer({ storage, limits: { fileSize: 50 * 1024 * 1024 } }); // 50MB

// ── AUTH MIDDLEWARE ──
function authMiddleware(req, res, next) {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'No token' });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ error: 'Invalid token' });
  }
}

// ════════════════════════════════════════
// ROUTES
// ════════════════════════════════════════

// Регистрация
app.post('/api/register', async (req, res) => {
  const { username, password, displayName } = req.body;
  if (!username || !password || !displayName)
    return res.status(400).json({ error: 'All fields required' });

  // Проверяем уникальность username
  for (const u of users.values()) {
    if (u.username.toLowerCase() === username.toLowerCase())
      return res.status(400).json({ error: 'Username already taken' });
  }

  const userId = uuidv4();
  const hashedPassword = await bcrypt.hash(password, 10);
  const user = {
    id: userId,
    username: username.toLowerCase(),
    displayName,
    password: hashedPassword,
    avatar: `https://api.dicebear.com/8.x/avataaars/svg?seed=${username}`,
    createdAt: new Date().toISOString(),
    status: 'Hey, I am using Nexus-V2!'
  };
  users.set(userId, user);

  const token = jwt.sign({ userId, username: user.username }, JWT_SECRET, { expiresIn: '30d' });
  const { password: _, ...safeUser } = user;
  res.json({ token, user: safeUser });
});

// Вход
app.post('/api/login', async (req, res) => {
  const { username, password } = req.body;
  let foundUser = null;
  for (const u of users.values()) {
    if (u.username === username.toLowerCase()) { foundUser = u; break; }
  }
  if (!foundUser) return res.status(400).json({ error: 'User not found' });

  const valid = await bcrypt.compare(password, foundUser.password);
  if (!valid) return res.status(400).json({ error: 'Wrong password' });

  const token = jwt.sign({ userId: foundUser.id, username: foundUser.username }, JWT_SECRET, { expiresIn: '30d' });
  const { password: _, ...safeUser } = foundUser;
  res.json({ token, user: safeUser });
});

// Поиск пользователей
app.get('/api/search', authMiddleware, (req, res) => {
  const q = (req.query.q || '').toLowerCase();
  if (!q) return res.json([]);
  const results = [];
  for (const u of users.values()) {
    if (u.id === req.user.userId) continue;
    if (u.username.includes(q) || u.displayName.toLowerCase().includes(q)) {
      const { password: _, ...safe } = u;
      results.push({ ...safe, online: onlineUsers.has(u.id) });
    }
  }
  res.json(results);
});

// Получить текущего пользователя
app.get('/api/me', authMiddleware, (req, res) => {
  const user = users.get(req.user.userId);
  if (!user) return res.status(404).json({ error: 'Not found' });
  const { password: _, ...safe } = user;
  res.json({ ...safe, online: true });
});

// Получить историю чата
app.get('/api/messages/:chatId', authMiddleware, (req, res) => {
  const msgs = messages.get(req.params.chatId) || [];
  res.json(msgs);
});

// Загрузка медиафайла
app.post('/api/upload', authMiddleware, upload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file' });
  const url = `/uploads/${req.file.filename}`;
  const type = req.file.mimetype.startsWith('image/') ? 'image' :
               req.file.mimetype.startsWith('video/') ? 'video' : 'file';
  res.json({ url, type, name: req.file.originalname, size: req.file.size });
});

// ════════════════════════════════════════
// SOCKET.IO — реальное время
// ════════════════════════════════════════
io.use((socket, next) => {
  const token = socket.handshake.auth.token;
  try {
    socket.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    next(new Error('Authentication error'));
  }
});

io.on('connection', (socket) => {
  const { userId } = socket.user;
  onlineUsers.set(userId, socket.id);
  io.emit('user:online', { userId, online: true });

  // Сообщение
  socket.on('message:send', (data) => {
    const { toUserId, text, media } = data;
    const chatId = [userId, toUserId].sort().join('_');
    const msg = {
      id: uuidv4(),
      chatId,
      fromId: userId,
      toId: toUserId,
      text: text || '',
      media: media || null,
      timestamp: new Date().toISOString(),
      read: false
    };
    if (!messages.has(chatId)) messages.set(chatId, []);
    messages.get(chatId).push(msg);

    // Доставить обоим
    socket.emit('message:receive', msg);
    const toSocket = onlineUsers.get(toUserId);
    if (toSocket) io.to(toSocket).emit('message:receive', msg);
  });

  // Прочитано
  socket.on('message:read', ({ chatId }) => {
    const msgs = messages.get(chatId) || [];
    msgs.forEach(m => { if (m.toId === userId) m.read = true; });
    const partner = chatId.replace(userId, '').replace('_', '');
    const partnerSocket = onlineUsers.get(partner);
    if (partnerSocket) io.to(partnerSocket).emit('message:read', { chatId });
  });

  // ── WebRTC сигналинг для звонков ──
  socket.on('call:offer', ({ toUserId, offer, type }) => {
    const toSocket = onlineUsers.get(toUserId);
    if (toSocket) {
      io.to(toSocket).emit('call:incoming', {
        fromUserId: userId,
        fromUser: (() => { const u = users.get(userId); return { id: u.id, displayName: u.displayName, avatar: u.avatar }; })(),
        offer,
        type // 'video' | 'audio'
      });
    } else {
      socket.emit('call:unavailable', { toUserId });
    }
  });

  socket.on('call:answer', ({ toUserId, answer }) => {
    const toSocket = onlineUsers.get(toUserId);
    if (toSocket) io.to(toSocket).emit('call:answer', { fromUserId: userId, answer });
  });

  socket.on('call:ice', ({ toUserId, candidate }) => {
    const toSocket = onlineUsers.get(toUserId);
    if (toSocket) io.to(toSocket).emit('call:ice', { fromUserId: userId, candidate });
  });

  socket.on('call:reject', ({ toUserId }) => {
    const toSocket = onlineUsers.get(toUserId);
    if (toSocket) io.to(toSocket).emit('call:rejected', { fromUserId: userId });
  });

  socket.on('call:end', ({ toUserId }) => {
    const toSocket = onlineUsers.get(toUserId);
    if (toSocket) io.to(toSocket).emit('call:ended', { fromUserId: userId });
  });

  socket.on('typing:start', ({ toUserId }) => {
    const toSocket = onlineUsers.get(toUserId);
    if (toSocket) io.to(toSocket).emit('typing:start', { fromUserId: userId });
  });

  socket.on('typing:stop', ({ toUserId }) => {
    const toSocket = onlineUsers.get(toUserId);
    if (toSocket) io.to(toSocket).emit('typing:stop', { fromUserId: userId });
  });

  socket.on('disconnect', () => {
    onlineUsers.delete(userId);
    io.emit('user:online', { userId, online: false });
  });
});

const PORT = process.env.PORT || 3001;
server.listen(PORT, () => console.log(`✅ Nexus-V2 server running on port ${PORT}`));
