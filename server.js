const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const jwt = require('jsonwebtoken');
const fetch = require('node-fetch');
const Joi = require('joi');
const sanitizeHtml = require('sanitize-html');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
    maxHttpBufferSize: 1e8,
    cors: { origin: "*", methods: ["GET", "POST"] }
});

// --- CONFIG & SECRETS ---
const ACCESS_SECRET = "sahari_access_secret_123";
const REFRESH_SECRET = "sahari_refresh_secret_456";

app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json());

// --- IN-MEMORY DB & STATE ---
// Simulating DBs
let serverSettings = {
    name: "Sahari Server",
    icon: null, // Base64 string
    defaultChannel: "general"
};

let users = {}; 
let refreshTokens = []; // Store valid refresh tokens
let auditLogs = []; // { action, user, target, timestamp, details }
let messagesDB = []; 
let socketToRoom = {};
let roomUsers = {};

// Rate Limiting Map: socketId -> { count, startTime }
const rateLimits = new Map();

const ROLES_CONFIG = {
    'Owner': { priority: 4, color: '#e91e63', permissions: ['ALL'] },
    'Admin': { priority: 3, color: '#f1c40f', permissions: ['manage_server', 'view_audit_log', 'kick_members', 'mute_members', 'send_messages'] },
    'Moderator': { priority: 2, color: '#2ecc71', permissions: ['kick_members', 'mute_members', 'send_messages'] },
    'User': { priority: 1, color: '#99aab5', permissions: ['send_messages'] },
    'Muted': { priority: 0, color: '#4f545c', permissions: [] }
};

// --- HELPERS ---

function checkPermission(role, permission) {
    const config = ROLES_CONFIG[role] || ROLES_CONFIG['User'];
    if (config.permissions.includes('ALL')) return true;
    return config.permissions.includes(permission);
}

function logAudit(action, user, details) {
    const log = {
        id: Date.now(),
        action,
        user: user.username,
        details,
        timestamp: new Date().toLocaleString()
    };
    auditLogs.unshift(log);
    // Notify Admins immediately
    io.emit('audit_log_update', log); 
}

// Joi Schemas
const messageSchema = Joi.object({
    text: Joi.string().max(2000).allow('').optional(),
    channelId: Joi.string().required(),
    image: Joi.string().allow(null).optional()
});

const userSchema = Joi.object({
    username: Joi.string().min(2).max(32).required(),
    avatar: Joi.string().required()
});

// --- AUTH ROUTES ---

app.post('/auth/refresh', (req, res) => {
    const { token } = req.body;
    if (!token || !refreshTokens.includes(token)) return res.sendStatus(403);

    jwt.verify(token, REFRESH_SECRET, (err, user) => {
        if (err) return res.sendStatus(403);
        const accessToken = jwt.sign(
            { username: user.username, role: user.role }, 
            ACCESS_SECRET, 
            { expiresIn: '15m' }
        );
        res.json({ accessToken });
    });
});

// --- API ROUTES ---

app.get('/api/search', (req, res) => {
    const { q, channel } = req.query;
    if (!q) return res.json([]);
    // Simple text search
    const results = messagesDB.filter(m => 
        m.text.toLowerCase().includes(q.toLowerCase()) && 
        (!channel || m.channelId === channel)
    );
    res.json(results.reverse().slice(0, 20));
});

app.get('/api/messages', (req, res) => {
    const { channel, beforeId } = req.query;
    const channelMsgs = messagesDB.filter(m => m.channelId === channel);
    let sliceEnd = channelMsgs.length;
    if (beforeId) {
        const idx = channelMsgs.findIndex(m => m.id === beforeId);
        if (idx !== -1) sliceEnd = idx;
    }
    const start = Math.max(0, sliceEnd - 20);
    setTimeout(() => { // Artificial delay to show skeleton loader
        res.json(channelMsgs.slice(start, sliceEnd));
    }, 300);
});

app.get('/api/server-info', (req, res) => {
    res.json(serverSettings);
});

app.get('/api/audit-logs', (req, res) => {
    // In real app, check auth header here
    res.json(auditLogs);
});

// --- SOCKET.IO ---

io.on('connection', (socket) => {

    // 1. Rate Limiter Middleware Logic
    const checkRateLimit = () => {
        const now = Date.now();
        const limit = rateLimits.get(socket.id) || { count: 0, startTime: now };
        
        if (now - limit.startTime > 1000) {
            limit.count = 1;
            limit.startTime = now;
        } else {
            limit.count++;
        }
        
        rateLimits.set(socket.id, limit);
        return limit.count <= 5;
    };

    // 2. Login / Auth
    socket.on('login', ({ username, avatar, token }) => {
        let role = 'User';
        if (Object.keys(users).length === 0) role = 'Owner';

        // Validation
        if (!token) {
            const { error } = userSchema.validate({ username, avatar });
            if (error) return socket.emit('login_error', error.details[0].message);
        }

        if (token) {
            try {
                const decoded = jwt.verify(token, ACCESS_SECRET);
                username = decoded.username;
                role = decoded.role || role;
            } catch (e) {
                return socket.emit('auth_failed'); // Trigger refresh on client
            }
        }

        const accessToken = jwt.sign({ username, role }, ACCESS_SECRET, { expiresIn: '15m' });
        const refreshToken = jwt.sign({ username, role }, REFRESH_SECRET, { expiresIn: '7d' });
        refreshTokens.push(refreshToken);

        users[socket.id] = { id: socket.id, username, avatar, role, isSpeaking: false };

        socket.emit('login_success', { 
            accessToken, refreshToken, 
            username, avatar, role, 
            id: socket.id,
            permissions: checkPermission(role, 'ALL') ? ['ALL'] : ROLES_CONFIG[role].permissions,
            serverSettings
        });
        
        io.emit('update_member_list', getMemberList());
        socket.join(serverSettings.defaultChannel);
    });

    // 3. Messages & Commands
    socket.on('send_message', async (data) => {
        if (!checkRateLimit()) return socket.emit('system_error', "Rate limit exceeded. Slow down.");
        
        const user = users[socket.id];
        if (!user) return;
        if (!checkPermission(user.role, 'send_messages')) return;

        // Validation
        const { error } = messageSchema.validate({ text: data.text, channelId: data.channelId, image: data.image });
        if (error) return socket.emit('system_error', error.details[0].message);

        // Sanitization
        let cleanText = sanitizeHtml(data.text || '', { 
            allowedTags: [], 
            allowedAttributes: {} 
        });

        // Slash Commands
        if (cleanText.startsWith('/')) {
            handleSlashCommand(socket, user, data.channelId, cleanText);
            return;
        }

        const msgData = {
            id: Date.now().toString(),
            channelId: data.channelId,
            username: user.username,
            avatar: user.avatar,
            text: cleanText,
            image: data.image,
            timestamp: new Date().toLocaleTimeString(),
            role: user.role,
            roleColor: ROLES_CONFIG[user.role].color
        };

        messagesDB.push(msgData);
        io.to(data.channelId).emit('receive_message', msgData);
    });

    // 4. Server Management (Owner/Admin)
    socket.on('update_server_settings', (settings) => {
        const user = users[socket.id];
        if (!user || !checkPermission(user.role, 'manage_server')) return;

        // Update State
        if (settings.name) serverSettings.name = sanitizeHtml(settings.name);
        if (settings.icon) serverSettings.icon = settings.icon; // Base64
        if (settings.defaultChannel) serverSettings.defaultChannel = settings.defaultChannel;

        logAudit('Server Settings Updated', user, `Changed name to ${serverSettings.name}`);
        io.emit('server_settings_updated', serverSettings);
    });

    // 5. Admin Actions
    socket.on('admin_action', ({ action, targetId }) => {
        const admin = users[socket.id];
        const target = users[targetId];
        if (!admin || !target) return;

        if (action === 'kick' && checkPermission(admin.role, 'kick_members')) {
            logAudit('Kick Member', admin, `Kicked ${target.username}`);
            io.to(targetId).emit('force_disconnect', 'Kicked by admin.');
            io.sockets.sockets.get(targetId)?.disconnect();
        }
        if (action === 'mute' && checkPermission(admin.role, 'mute_members')) {
            const isMuted = target.role === 'Muted';
            target.role = isMuted ? 'User' : 'Muted';
            logAudit(isMuted ? 'Unmute' : 'Mute', admin, `Target: ${target.username}`);
            io.emit('update_member_list', getMemberList());
        }
    });

    // 6. Voice & WebRTC (Standard)
    socket.on('join_voice_channel', (roomId) => {
        if (!roomUsers[roomId]) roomUsers[roomId] = [];
        socket.emit('all_voice_users', roomUsers[roomId]);
        roomUsers[roomId].push(socket.id);
        socketToRoom[socket.id] = roomId;
        socket.join(roomId);
    });
    socket.on('sending_signal', p => io.to(p.userToSignal).emit('user_joined_voice', { signal: p.signal, callerID: p.callerID }));
    socket.on('returning_signal', p => io.to(p.callerID).emit('receiving_returned_signal', { signal: p.signal, id: socket.id }));
    socket.on('voice_speaking', (val) => { if(users[socket.id]) users[socket.id].isSpeaking = val; });

    // Disconnect
    socket.on('disconnect', () => {
        const room = socketToRoom[socket.id];
        if (room && roomUsers[room]) {
            roomUsers[room] = roomUsers[room].filter(id => id !== socket.id);
            socket.to(room).emit('user_left_voice', socket.id);
        }
        delete users[socket.id];
        delete socketToRoom[socket.id];
        io.emit('update_member_list', getMemberList());
    });
});

function getMemberList() {
    return Object.values(users).map(u => ({
        id: u.id, username: u.username, avatar: u.avatar, role: u.role,
        roleColor: ROLES_CONFIG[u.role].color, priority: ROLES_CONFIG[u.role].priority,
        isSpeaking: u.isSpeaking
    })).sort((a,b) => b.priority - a.priority || a.username.localeCompare(b.username));
}

function handleSlashCommand(socket, user, channelId, cmdStr) {
    const [cmd, ...args] = cmdStr.split(' ');
    let response = null;

    switch(cmd) {
        case '/dice':
            const roll = Math.floor(Math.random() * 6) + 1;
            io.to(channelId).emit('system_message', { text: `🎲 ${user.username} rolled a ${roll}` });
            break;
        case '/shrug':
            const text = args.join(' ') + " ¯\\_(ツ)_/¯";
            messagesDB.push({ id: Date.now(), channelId, username: user.username, avatar: user.avatar, text, timestamp: new Date().toLocaleTimeString(), role: user.role, roleColor: ROLES_CONFIG[user.role].color });
            io.to(channelId).emit('receive_message', { id: Date.now(), channelId, username: user.username, avatar: user.avatar, text, timestamp: new Date().toLocaleTimeString(), role: user.role, roleColor: ROLES_CONFIG[user.role].color });
            break;
        case '/me':
            const action = args.join(' ');
            messagesDB.push({ id: Date.now(), channelId, username: user.username, avatar: user.avatar, text: `_${action}_`, timestamp: new Date().toLocaleTimeString(), role: user.role, roleColor: ROLES_CONFIG[user.role].color });
            io.to(channelId).emit('receive_message', { id: Date.now(), channelId, username: user.username, avatar: user.avatar, text: `_${action}_`, timestamp: new Date().toLocaleTimeString(), role: user.role, roleColor: ROLES_CONFIG[user.role].color });
            break;
        default:
            socket.emit('system_error', 'Unknown command.');
    }
}

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Sahari Discord v4 running on port ${PORT}`));