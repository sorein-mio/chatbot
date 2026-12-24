'use strict';

require('dotenv').config();

const crypto = require('crypto');
const http = require('http');
const fs = require('fs');
const path = require('path');

const API_ONLY = process.argv.includes('--api-only');
const PORT = API_ONLY
    ? Number(process.env.API_PORT) || 3001
    : Number(process.env.PORT) || 8080;
const API_KEY = process.env.API_KEY;
const CHAT_ACCESS_PASSWORD = process.env.CHAT_ACCESS_PASSWORD;
const API_ENDPOINT = process.env.API_ENDPOINT || 'https://api.openai.com/v1/chat/completions';
const TEMPERATURE = Number(process.env.TEMPERATURE);
const temperature = Number.isFinite(TEMPERATURE) ? TEMPERATURE : 0.5;
const DIST_DIR = path.resolve(__dirname, 'dist');
const MAX_BODY_BYTES = 32 * 1024;
const MAX_MESSAGES = 40;
const MAX_CONTENT_LENGTH = 8000;
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_MAX = 30;
const LOGIN_RATE_LIMIT_MAX = 10;
const SESSION_COOKIE_NAME = 'chatbot_session';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const SESSION_SECRET = crypto.randomBytes(32);
const ALLOWED_MODELS = new Set([
    'gpt-4',
    'gpt-4o',
    'gpt-4o-mini',
    'gpt-3.5-turbo',
    'o1-preview',
    'o1-mini',
]);
const ALLOWED_ROLES = new Set(['system', 'user', 'assistant']);
const MIME_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.map': 'application/json; charset=utf-8',
    '.txt': 'text/plain; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
    '.otf': 'font/otf',
};
const rateLimitHits = new Map();
const loginRateLimitHits = new Map();
const sessions = new Map();

function sendJson(res, statusCode, payload) {
    const body = JSON.stringify(payload);
    res.writeHead(statusCode, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
        'Cache-Control': 'no-store',
    });
    res.end(body);
}

function getClientIp(req) {
    return req.socket.remoteAddress || 'unknown';
}

function isRateLimited(ip, store = rateLimitHits, max = RATE_LIMIT_MAX) {
    const now = Date.now();
    const current = store.get(ip);

    if (!current || now - current.start >= RATE_LIMIT_WINDOW_MS) {
        store.set(ip, { count: 1, start: now });
        return false;
    }

    current.count += 1;
    return current.count > max;
}

function parseCookies(header) {
    const cookies = {};
    if (!header) {
        return cookies;
    }

    for (const part of header.split(';')) {
        const separatorIndex = part.indexOf('=');
        if (separatorIndex === -1) {
            continue;
        }
        const name = part.slice(0, separatorIndex).trim();
        const value = part.slice(separatorIndex + 1).trim();
        if (!name) {
            continue;
        }
        try {
            cookies[name] = decodeURIComponent(value);
        } catch (error) {
            cookies[name] = value;
        }
    }

    return cookies;
}

function hashPassword(password) {
    return crypto.createHash('sha256').update(String(password), 'utf8').digest();
}

function passwordsMatch(provided, expected) {
    if (typeof provided !== 'string' || typeof expected !== 'string' || expected.length === 0) {
        return false;
    }

    return crypto.timingSafeEqual(hashPassword(provided), hashPassword(expected));
}

function signSession(sessionId, expiresAt) {
    return crypto
        .createHmac('sha256', SESSION_SECRET)
        .update(`${sessionId}.${expiresAt}`)
        .digest('hex');
}

function createSession() {
    const sessionId = crypto.randomBytes(32).toString('hex');
    const expiresAt = Date.now() + SESSION_TTL_MS;
    sessions.set(sessionId, expiresAt);
    return `${sessionId}.${expiresAt}.${signSession(sessionId, expiresAt)}`;
}

function readSession(req) {
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE_NAME];
    if (!token) {
        return null;
    }

    const parts = token.split('.');
    if (parts.length !== 3) {
        return null;
    }

    const [sessionId, expiresAtRaw, signature] = parts;
    const expiresAt = Number(expiresAtRaw);
    if (!sessionId || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
        sessions.delete(sessionId);
        return null;
    }

    const expectedSignature = signSession(sessionId, expiresAt);
    const signatureBuffer = Buffer.from(signature, 'utf8');
    const expectedBuffer = Buffer.from(expectedSignature, 'utf8');
    if (signatureBuffer.length !== expectedBuffer.length || !crypto.timingSafeEqual(signatureBuffer, expectedBuffer)) {
        return null;
    }

    const storedExpiry = sessions.get(sessionId);
    if (!storedExpiry || storedExpiry !== expiresAt) {
        return null;
    }

    return sessionId;
}

function isAuthenticated(req) {
    return Boolean(CHAT_ACCESS_PASSWORD) && Boolean(readSession(req));
}

function isTrustedBrowserOrigin(req) {
    const origin = req.headers.origin;
    if (!origin) {
        return true;
    }

    try {
        return new URL(origin).host === req.headers.host;
    } catch (error) {
        return false;
    }
}

function buildSessionCookie(req, value, maxAgeSeconds) {
    const parts = [
        `${SESSION_COOKIE_NAME}=${encodeURIComponent(value)}`,
        'HttpOnly',
        'SameSite=Strict',
        'Path=/',
        `Max-Age=${maxAgeSeconds}`,
    ];

    if (req.headers['x-forwarded-proto'] === 'https') {
        parts.push('Secure');
    }

    return parts.join('; ');
}

function sendJsonWithCookie(res, statusCode, payload, cookie) {
    const body = JSON.stringify(payload);
    res.writeHead(statusCode, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
        'Cache-Control': 'no-store',
        'Set-Cookie': cookie,
    });
    res.end(body);
}

function readRequestBody(req) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;

        req.on('data', (chunk) => {
            size += chunk.length;
            if (size > MAX_BODY_BYTES) {
                reject(Object.assign(new Error('Payload too large'), { statusCode: 413 }));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        req.on('error', reject);
    });
}

function validateChatPayload(payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return 'リクエスト形式が不正です。';
    }

    if (typeof payload.model !== 'string' || !ALLOWED_MODELS.has(payload.model)) {
        return '指定されたモデルは利用できません。';
    }

    if (!Array.isArray(payload.messages) || payload.messages.length === 0 || payload.messages.length > MAX_MESSAGES) {
        return 'メッセージ形式が不正です。';
    }

    for (const message of payload.messages) {
        if (!message || typeof message !== 'object') {
            return 'メッセージ形式が不正です。';
        }
        if (!ALLOWED_ROLES.has(message.role) || typeof message.content !== 'string') {
            return 'メッセージ形式が不正です。';
        }
        if (message.content.length === 0 || message.content.length > MAX_CONTENT_LENGTH) {
            return 'メッセージ形式が不正です。';
        }
    }

    return null;
}

function handleSession(req, res) {
    sendJson(res, 200, { authenticated: isAuthenticated(req) });
}

async function handleLogin(req, res) {
    if (!isTrustedBrowserOrigin(req)) {
        sendJson(res, 403, { error: '不正なオリジンからのリクエストです。' });
        return;
    }

    if (isRateLimited(getClientIp(req), loginRateLimitHits, LOGIN_RATE_LIMIT_MAX)) {
        sendJson(res, 429, { error: 'リクエストが多すぎます。しばらくしてから再度お試しください。' });
        return;
    }

    if (!CHAT_ACCESS_PASSWORD) {
        sendJson(res, 503, { error: 'サーバーにチャットのアクセスパスワードが設定されていません。' });
        return;
    }

    let payload;
    try {
        const rawBody = await readRequestBody(req);
        payload = rawBody ? JSON.parse(rawBody) : null;
    } catch (error) {
        const statusCode = error.statusCode || 400;
        sendJson(res, statusCode, { error: statusCode === 413 ? 'リクエストが大きすぎます。' : 'JSONの解析に失敗しました。' });
        return;
    }

    if (!payload || typeof payload !== 'object' || Array.isArray(payload) || typeof payload.password !== 'string') {
        sendJson(res, 400, { error: 'リクエスト形式が不正です。' });
        return;
    }

    if (!passwordsMatch(payload.password, CHAT_ACCESS_PASSWORD)) {
        sendJson(res, 401, { error: 'パスワードが正しくありません。' });
        return;
    }

    const sessionToken = createSession();
    sendJsonWithCookie(
        res,
        200,
        { authenticated: true },
        buildSessionCookie(req, sessionToken, Math.floor(SESSION_TTL_MS / 1000)),
    );
}

async function handleChat(req, res) {
    if (!isTrustedBrowserOrigin(req)) {
        sendJson(res, 403, { error: '不正なオリジンからのリクエストです。' });
        return;
    }

    if (!CHAT_ACCESS_PASSWORD) {
        sendJson(res, 503, { error: 'サーバーにチャットのアクセスパスワードが設定されていません。' });
        return;
    }

    if (!isAuthenticated(req)) {
        sendJson(res, 401, { error: '認証が必要です。' });
        return;
    }

    if (isRateLimited(getClientIp(req))) {
        sendJson(res, 429, { error: 'リクエストが多すぎます。しばらくしてから再度お試しください。' });
        return;
    }

    if (!API_KEY) {
        sendJson(res, 500, { error: 'サーバーにOpenAI APIキーが設定されていません。' });
        return;
    }

    let payload;
    try {
        const rawBody = await readRequestBody(req);
        payload = rawBody ? JSON.parse(rawBody) : null;
    } catch (error) {
        const statusCode = error.statusCode || 400;
        sendJson(res, statusCode, { error: statusCode === 413 ? 'リクエストが大きすぎます。' : 'JSONの解析に失敗しました。' });
        return;
    }

    const validationError = validateChatPayload(payload);
    if (validationError) {
        sendJson(res, 400, { error: validationError });
        return;
    }

    try {
        const upstream = await fetch(API_ENDPOINT, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${API_KEY}`,
            },
            body: JSON.stringify({
                model: payload.model,
                messages: payload.messages,
                temperature,
            }),
        });

        const data = await upstream.json().catch(() => null);
        if (!upstream.ok) {
            sendJson(res, upstream.status, {
                error: 'OpenAI APIの呼び出しに失敗しました。',
            });
            return;
        }

        sendJson(res, 200, data);
    } catch (error) {
        console.error('OpenAI proxy error:', error);
        sendJson(res, 502, { error: 'OpenAI APIへの接続に失敗しました。' });
    }
}

function resolveStaticPath(urlPath) {
    let decodedPath;
    try {
        decodedPath = decodeURIComponent((urlPath || '/').split('?')[0]);
    } catch (error) {
        return null;
    }
    if (decodedPath.includes('\0')) {
        return null;
    }
    const relativePath = decodedPath === '/' ? '/index.html' : decodedPath;
    const resolvedPath = path.normalize(path.join(DIST_DIR, relativePath));

    if (resolvedPath !== DIST_DIR && !resolvedPath.startsWith(DIST_DIR + path.sep)) {
        return null;
    }

    return resolvedPath;
}

function serveStatic(req, res) {
    const filePath = resolveStaticPath(req.url);
    if (!filePath) {
        res.writeHead(400);
        res.end('Bad Request');
        return;
    }

    try {
        fs.stat(filePath, (statError, stats) => {
            const targetPath = !statError && stats.isFile()
                ? filePath
                : path.join(DIST_DIR, 'index.html');

            fs.readFile(targetPath, (readError, content) => {
                if (readError) {
                    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
                    res.end('Not Found');
                    return;
                }

                const ext = path.extname(targetPath).toLowerCase();
                res.writeHead(200, {
                    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
                });
                res.end(content);
            });
        });
    } catch (error) {
        res.writeHead(400);
        res.end('Bad Request');
    }
}

const server = http.createServer((req, res) => {
    const urlPath = (req.url || '/').split('?')[0];

    if (req.method === 'GET' && urlPath === '/api/session') {
        handleSession(req, res);
        return;
    }

    if (req.method === 'POST' && urlPath === '/api/login') {
        handleLogin(req, res);
        return;
    }

    if (urlPath === '/api/session' || urlPath === '/api/login') {
        sendJson(res, 405, { error: 'Method Not Allowed' });
        return;
    }

    if (req.method === 'POST' && urlPath === '/api/chat') {
        handleChat(req, res);
        return;
    }

    if (urlPath === '/api/chat') {
        sendJson(res, 405, { error: 'Method Not Allowed' });
        return;
    }

    if (API_ONLY) {
        sendJson(res, 404, { error: 'Not Found' });
        return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405);
        res.end('Method Not Allowed');
        return;
    }

    serveStatic(req, res);
});

if (!CHAT_ACCESS_PASSWORD) {
    console.error('CHAT_ACCESS_PASSWORDが設定されていません。/api/chat は利用できません。');
    process.exit(1);
}

server.listen(PORT, () => {
    const mode = API_ONLY ? 'API proxy' : 'app';
    console.log(`Chatbot ${mode} server listening on http://localhost:${PORT}`);
    if (!API_KEY) {
        console.error('OpenAI APIキーが設定されていません。');
    }
});
