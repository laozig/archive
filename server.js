const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3002;
const STORAGE_DIR = path.join(__dirname, '.storage');
const BACKUP_DIR = path.join(STORAGE_DIR, 'backups');
const LEGACY_DATA_FILE = path.join(__dirname, 'data.json');
const DATA_FILE = path.join(STORAGE_DIR, 'data.json');
const ADMIN_KEY_FILE = path.join(STORAGE_DIR, 'admin.key');
const MAX_DATA_BACKUPS = 10;
const ADMIN_ROUTE_FILE = path.join(STORAGE_DIR, 'admin.route');
const PUBLIC_ASSETS = {
    '/app.js': 'app.js',
    '/style.css': 'style.css',
    '/manifest.json': 'manifest.json',
    '/sw.js': 'sw.js'
};
const COVER_CACHE_DIR = path.join(STORAGE_DIR, 'covers');
const COVER_HOST_ALLOWLIST = [
    'm.media-amazon.com',
    'covers.openlibrary.org',
    'archive.org'
];
const COVER_MAX_BYTES = 2 * 1024 * 1024;
const COVER_CACHE_MAX_FILES = 400;
const ADMIN_FAIL_WINDOW_MS = 10 * 60 * 1000;
const ADMIN_FAIL_LIMIT = 8;
const ADMIN_BLOCK_MS = 15 * 60 * 1000;
const coverInFlight = new Map();
const adminFailures = new Map();
const bookCoverLookupCache = new Map();
const BOOK_COVER_LOOKUP_TTL_MS = 30 * 60 * 1000;
const CONTENT_SECURITY_POLICY = [
    "default-src 'self'",
    "img-src 'self' data: https: blob:",
    "connect-src 'self' https://api.github.com",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self' data:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'"
].join('; ');

const DEFAULT_DATA = {
    about: '一个热爱逆向工程与安全研究的开发者。专注于 Web 安全、移动安全、恶意代码分析。',
    subtitle: 'Security Researcher · Reverse Engineer · CTF Player',
    tags: ['#逆向工程', '#Web 安全', '#CTF', '#AI'],
    blogs: [],
    drafts: [],
    projects: [],
    tools: [],
    books: [],
    movies: [],
    moods: [],
    skills: [
        { name: 'Python', level: 90, color: 'cyan' },
        { name: 'JavaScript', level: 85, color: 'cyan' },
        { name: '逆向工程', level: 88, color: 'pink' },
        { name: 'Web 安全', level: 82, color: 'purple' },
        { name: 'Frida', level: 80, color: 'green' },
        { name: 'C/C++', level: 70, color: 'orange' }
    ],
    theme: 'default',
    ghUsername: '',
    lang: 'zh'
};

function ensureStorageDir() {
    if (!fs.existsSync(STORAGE_DIR)) {
        fs.mkdirSync(STORAGE_DIR, { recursive: true });
    }
}

function clone(value) {
    return JSON.parse(JSON.stringify(value));
}

function genId() {
    return Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
}

function toText(value, maxLength) {
    if (typeof value !== 'string') return '';
    return value.trim().slice(0, maxLength);
}

function toList(value) {
    return Array.isArray(value) ? value : [];
}

function toInt(value, min, max, fallback) {
    const num = parseInt(value, 10);
    if (Number.isNaN(num)) return fallback;
    return Math.max(min, Math.min(max, num));
}

function toTimestamp(value) {
    const num = Number(value);
    return Number.isFinite(num) && num > 0 ? num : Date.now();
}

function toId(value) {
    const raw = toText(value, 64).replace(/[^a-zA-Z0-9_-]/g, '');
    return raw || genId();
}

function toBlogSlug(value) {
    const slug = toText(value, 160)
        .normalize('NFKC')
        .toLowerCase()
        .replace(/[\s_]+/g, '-')
        .replace(/[^a-z0-9\u3400-\u9fff-]+/g, '-')
        .replace(/-{2,}/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 100)
        .replace(/-$/g, '');
    return slug || 'blog';
}

function reserveBlogSlug(value, usedSlugs) {
    const base = toBlogSlug(value);
    let slug = base;
    let suffix = 2;
    while (usedSlugs.has(slug)) {
        slug = `${base}-${suffix++}`;
    }
    usedSlugs.add(slug);
    return slug;
}

function toTheme(value) {
    const allowed = ['default', 'neon-green', 'violet', 'amber', 'red', 'disguise'];
    return allowed.includes(value) ? value : DEFAULT_DATA.theme;
}

function toLang(value) {
    return value === 'en' ? 'en' : 'zh';
}

function toSkillColor(value) {
    const allowed = ['cyan', 'pink', 'purple', 'green', 'orange'];
    return allowed.includes(value) ? value : 'cyan';
}

function normalizeTags(value) {
    return toList(value)
        .map(item => toText(item, 32))
        .filter(Boolean)
        .slice(0, 20);
}

function normalizeBlog(item, usedSlugs) {
    const id = toId(item && item.id);
    const title = toText(item && item.title, 160);
    const slugSource = toText(item && item.slug, 160) || title || id;
    const slug = usedSlugs ? reserveBlogSlug(slugSource, usedSlugs) : toBlogSlug(slugSource);
    const aliasSet = new Set([slug]);
    const aliases = toList(item && item.aliases)
        .map(toBlogSlug)
        .filter(alias => {
            if (aliasSet.has(alias)) return false;
            aliasSet.add(alias);
            return true;
        })
        .slice(0, 20);
    return {
        id,
        slug,
        aliases,
        title,
        content: typeof (item && item.content) === 'string' ? item.content.slice(0, 200000) : '',
        category: toText(item && item.category, 40),
        tags: normalizeTags(item && item.tags),
        created: toTimestamp(item && item.created)
    };
}

function normalizeProject(item) {
    return {
        id: toId(item && item.id),
        name: toText(item && item.name, 120),
        desc: toText(item && item.desc, 600),
        url: toText(item && item.url, 500),
        tags: normalizeTags(item && item.tags),
        stars: toInt(item && item.stars, 0, 1000000, 0),
        created: toTimestamp(item && item.created)
    };
}

function normalizeTool(item) {
    return {
        id: toId(item && item.id),
        name: toText(item && item.name, 120),
        desc: toText(item && item.desc, 600),
        url: toText(item && item.url, 500),
        category: toText(item && item.category, 40),
        created: toTimestamp(item && item.created)
    };
}

function normalizeBook(item) {
    const allowedStatus = ['reading', 'finished', 'wishlist'];
    return {
        id: toId(item && item.id),
        title: toText(item && item.title, 160),
        author: toText(item && item.author, 120),
        cover: toText(item && item.cover, 500),
        status: allowedStatus.includes(item && item.status) ? item.status : 'reading',
        rating: toInt(item && item.rating, 0, 5, 0),
        note: toText(item && item.note, 1200),
        created: toTimestamp(item && item.created)
    };
}

function normalizeMovie(item) {
    const allowedType = ['movie', 'tv', 'anime', 'docu'];
    const allowedStatus = ['watched', 'watching', 'wishlist'];
    const rating = Number(item && item.rating);
    return {
        id: toId(item && item.id),
        title: toText(item && item.title, 160),
        director: toText(item && item.director, 120),
        cast: toText(item && item.cast, 200),
        url: toText(item && item.url, 500),
        cover: toText(item && item.cover, 500),
        type: allowedType.includes(item && item.type) ? item.type : 'movie',
        status: allowedStatus.includes(item && item.status) ? item.status : 'watched',
        rating: Number.isFinite(rating) ? Math.round(Math.max(0, Math.min(10, rating)) * 10) / 10 : 0,
        note: toText(item && item.note, 1200),
        created: toTimestamp(item && item.created)
    };
}

function normalizeMood(item) {
    return {
        id: toId(item && item.id),
        text: toText(item && item.text, 500),
        emoji: toText(item && item.emoji, 8) || '💭',
        created: toTimestamp(item && item.created)
    };
}

function normalizeSkill(item) {
    return {
        name: toText(item && item.name, 60),
        level: toInt(item && item.level, 0, 100, 0),
        color: toSkillColor(item && item.color)
    };
}

function normalizeData(input) {
    const base = clone(DEFAULT_DATA);
    const source = input && typeof input === 'object' ? input : {};

    base.about = toText(source.about, 1000) || DEFAULT_DATA.about;
    base.subtitle = toText(source.subtitle, 160) || DEFAULT_DATA.subtitle;
    base.tags = normalizeTags(source.tags);
    const usedBlogSlugs = new Set();
    base.blogs = toList(source.blogs).map(item => normalizeBlog(item, usedBlogSlugs)).filter(item => item.title);
    base.drafts = toList(source.drafts).map(item => normalizeBlog(item)).filter(item => item.title || item.content);
    base.projects = toList(source.projects).map(normalizeProject).filter(item => item.name);
    base.tools = toList(source.tools).map(normalizeTool).filter(item => item.name);
    base.books = toList(source.books).map(normalizeBook).filter(item => item.title);
    base.movies = toList(source.movies).map(normalizeMovie).filter(item => item.title);
    base.moods = toList(source.moods).map(normalizeMood).filter(item => item.text);
    base.skills = toList(source.skills).map(normalizeSkill).filter(item => item.name);
    base.theme = toTheme(source.theme);
    base.ghUsername = toText(source.ghUsername, 60);
    base.lang = toLang(source.lang);

    return base;
}

function ensureAdminKey() {
    ensureStorageDir();
    if (!fs.existsSync(ADMIN_KEY_FILE)) {
        fs.writeFileSync(ADMIN_KEY_FILE, crypto.randomBytes(24).toString('hex'));
    }
    return fs.readFileSync(ADMIN_KEY_FILE, 'utf8').trim();
}

function normalizeAdminRoute(value) {
    if (typeof value !== 'string') return '/admin';
    const raw = value.trim();
    if (!raw) return '/admin';
    const prefixed = raw.startsWith('/') ? raw : `/${raw}`;
    const sanitized = prefixed.replace(/[^a-zA-Z0-9/_-]/g, '').replace(/\/{2,}/g, '/');
    if (!sanitized || sanitized === '/') return '/admin';
    return sanitized.endsWith('/') ? sanitized.slice(0, -1) : sanitized;
}

function ensureAdminRoute() {
    ensureStorageDir();
    if (!fs.existsSync(ADMIN_ROUTE_FILE)) {
        fs.writeFileSync(ADMIN_ROUTE_FILE, `/_${crypto.randomBytes(12).toString('hex')}`);
    }
    const route = normalizeAdminRoute(fs.readFileSync(ADMIN_ROUTE_FILE, 'utf8'));
    fs.writeFileSync(ADMIN_ROUTE_FILE, route);
    return route;
}

const ADMIN_KEY = process.env.LAOZIG_ADMIN_KEY || ensureAdminKey();
const ADMIN_ROUTE = process.env.LAOZIG_ADMIN_ROUTE
    ? normalizeAdminRoute(process.env.LAOZIG_ADMIN_ROUTE)
    : ensureAdminRoute();

function writeJsonAtomically(filePath, data) {
    ensureStorageDir();
    const tempPath = path.join(path.dirname(filePath), `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`);
    const content = JSON.stringify(data, null, 2);
    const fd = fs.openSync(tempPath, 'w');
    try {
        fs.writeFileSync(fd, content, 'utf8');
        fs.fsyncSync(fd);
    } finally {
        fs.closeSync(fd);
    }
    try {
        fs.renameSync(tempPath, filePath);
    } catch (error) {
        if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
        throw error;
    }
}

function backupCurrentData() {
    if (!fs.existsSync(DATA_FILE)) return;
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    fs.copyFileSync(DATA_FILE, path.join(BACKUP_DIR, `data-${timestamp}.json`));
    const backups = fs.readdirSync(BACKUP_DIR)
        .filter(name => /^data-.*\.json$/.test(name))
        .sort()
        .reverse();
    backups.slice(MAX_DATA_BACKUPS).forEach(name => {
        fs.unlinkSync(path.join(BACKUP_DIR, name));
    });
}

function initData() {
    ensureStorageDir();
    if (!fs.existsSync(DATA_FILE)) {
        if (fs.existsSync(LEGACY_DATA_FILE)) {
            const legacyRaw = fs.readFileSync(LEGACY_DATA_FILE, 'utf8');
            const normalized = normalizeData(JSON.parse(legacyRaw));
            writeJsonAtomically(DATA_FILE, normalized);
            console.log('[DATA] 已迁移旧 data.json 到 .storage/data.json');
        } else {
            writeJsonAtomically(DATA_FILE, DEFAULT_DATA);
            console.log('[DATA] 初始化 .storage/data.json');
        }
    }
}

function readData() {
    const raw = fs.readFileSync(DATA_FILE, 'utf8');
    return normalizeData(JSON.parse(raw));
}

function writeData(data) {
    const normalized = normalizeData(data);
    backupCurrentData();
    writeJsonAtomically(DATA_FILE, normalized);
    return normalized;
}

function readIndexHtml() {
    return fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
}

function stripAdminSection(html) {
    const start = html.indexOf('<section class="page" id="page-admin"');
    if (start === -1) return html;
    const end = html.indexOf('\n    </section>', start);
    if (end === -1) return html;
    return html.slice(0, start) + html.slice(end + '\n    </section>'.length);
}

function replaceMetaContent(html, attribute, key, value) {
    const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(`<meta\\s+${attribute}=["']${escapedKey}["'][^>]*>`, 'i');
    const tag = `<meta ${attribute}="${escapeXml(key)}" content="${escapeXml(value)}">`;
    if (pattern.test(html)) return html.replace(pattern, () => tag);
    return html.replace('</head>', `    ${tag}\n</head>`);
}

function replaceCanonicalLink(html, url) {
    const tag = `<link rel="canonical" href="${escapeXml(url)}">`;
    const pattern = /<link\s+rel=["']canonical["'][^>]*>/i;
    if (pattern.test(html)) return html.replace(pattern, () => tag);
    return html.replace('</head>', `    ${tag}\n</head>`);
}

function getBlogDescription(blog) {
    const text = String((blog && blog.content) || '')
        .replace(/```[\s\S]*?```/g, ' ')
        .replace(/`([^`]*)`/g, '$1')
        .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
        .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
        .replace(/<[^>]*>/g, ' ')
        .replace(/[#>*_~|\-]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    return text.slice(0, 160) || 'LAOZIG 博客文章';
}

function applyPageMetadata(html, siteOrigin, blog) {
    const canonicalUrl = blog ? siteOrigin + getBlogCanonicalPath(blog) : siteOrigin + '/';
    const title = blog ? `${blog.title} | LAOZIG` : 'LAOZIG | 个人综合站';
    const description = blog ? getBlogDescription(blog) : 'LAOZIG 的个人综合站 - Security Researcher · Reverse Engineer · CTF Player';
    html = html.replace(/<title>[\s\S]*?<\/title>/i, () => `<title>${escapeXml(title)}</title>`);
    html = replaceMetaContent(html, 'name', 'description', description);
    html = replaceMetaContent(html, 'property', 'og:title', title);
    html = replaceMetaContent(html, 'property', 'og:description', description);
    html = replaceMetaContent(html, 'property', 'og:type', blog ? 'article' : 'website');
    html = replaceMetaContent(html, 'property', 'og:url', canonicalUrl);
    html = replaceMetaContent(html, 'name', 'twitter:title', title);
    html = replaceMetaContent(html, 'name', 'twitter:description', description);
    html = replaceCanonicalLink(html, canonicalUrl);
    if (blog) {
        html = replaceMetaContent(html, 'property', 'article:published_time', new Date(blog.created).toISOString());
    }
    return html;
}

function sendAppShell(req, res, isAdminEntry, blog) {
    let html = readIndexHtml();
    const siteOrigin = getSiteOrigin(req);
    html = applyPageMetadata(html, siteOrigin, blog || null);
    if (isAdminEntry) {
        html = html.replace('<body>', '<body data-entry="admin">');
        html = html.replace('class="page active" id="page-home"', 'class="page" id="page-home"');
        html = html.replace('class="page" id="page-admin"', 'class="page active" id="page-admin"');
    } else {
        html = html.replace(/<section class="page(?: active)?" id="page-admin"[\s\S]*?<\/section>/, '');
    }
    res.type('html').send(html);
}

function getPublicData(data) {
    const safe = clone(data);
    safe.drafts = [];
    return safe;
}

function sendPublicAsset(res, assetPath) {
    res.sendFile(path.join(__dirname, assetPath));
}

function isAllowedCoverUrl(value) {
    if (typeof value !== 'string') return false;
    let parsed;
    try {
        parsed = new URL(value);
    } catch (e) {
        return false;
    }
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return COVER_HOST_ALLOWLIST.some(allowed => host === allowed || host.endsWith('.' + allowed));
}

function coverCacheKey(url) {
    return crypto.createHash('sha1').update(url).digest('hex').slice(0, 24);
}

async function fetchCoverToCache(url) {
    const key = coverCacheKey(url);
    const existing = fs.existsSync(COVER_CACHE_DIR) ? fs.readdirSync(COVER_CACHE_DIR).find(name => name === key || name.startsWith(key + '.')) : null;
    if (existing) return path.join(COVER_CACHE_DIR, existing);
    if (coverInFlight.has(key)) return coverInFlight.get(key);

    const task = (async () => {
        fs.mkdirSync(COVER_CACHE_DIR, { recursive: true });
        let lastError = null;
        for (let attempt = 0; attempt < 2; attempt++) {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 15000);
            try {
                const response = await fetch(url, {
                    signal: controller.signal,
                    redirect: 'follow',
                    headers: { 'User-Agent': 'Mozilla/5.0 (laozig archive cover cache)' }
                });
                if (!response.ok) throw new Error(`cover_http_${response.status}`);
                const contentType = (response.headers.get('content-type') || '').toLowerCase();
                if (contentType && !contentType.startsWith('image/')) throw new Error('cover_not_image');
                const buffer = Buffer.from(await response.arrayBuffer());
                if (!buffer.length || buffer.length > COVER_MAX_BYTES) throw new Error('cover_size_invalid');
                const ext = contentType.includes('png') ? '.png' : contentType.includes('webp') ? '.webp' : contentType.includes('gif') ? '.gif' : '.jpg';
                const target = path.join(COVER_CACHE_DIR, key + ext);
                const tempPath = `${target}.${process.pid}.${Date.now()}.tmp`;
                fs.writeFileSync(tempPath, buffer);
                fs.renameSync(tempPath, target);
                pruneCoverCache();
                return target;
            } catch (error) {
                lastError = error;
            } finally {
                clearTimeout(timer);
                coverInFlight.delete(key);
            }
        }
        throw lastError || new Error('cover_fetch_failed');
    })();

    coverInFlight.set(key, task);
    return task;
}

function pruneCoverCache() {
    try {
        const names = fs.readdirSync(COVER_CACHE_DIR).filter(name => !name.endsWith('.tmp'));
        if (names.length <= COVER_CACHE_MAX_FILES) return;
        const entries = names.map(name => {
            const full = path.join(COVER_CACHE_DIR, name);
            let mtime = 0;
            try { mtime = fs.statSync(full).mtimeMs; } catch (e) {}
            return { full, mtime };
        }).sort((a, b) => a.mtime - b.mtime);
        entries.slice(0, entries.length - COVER_CACHE_MAX_FILES).forEach(entry => {
            try { fs.unlinkSync(entry.full); } catch (e) {}
        });
    } catch (e) {}
}

function getSiteOrigin(req) {
    const forwardedProto = (req.get('x-forwarded-proto') || '').split(',')[0].trim();
    const protocol = forwardedProto || req.protocol || 'http';
    const host = req.get('x-forwarded-host') || req.get('host') || `127.0.0.1:${PORT}`;
    return `${protocol}://${host}`;
}

function getBlogCanonicalPath(blog) {
    const segment = blog && (blog.slug || blog.title || blog.id);
    return `/blog/${encodeURIComponent(toBlogSlug(segment || 'blog'))}`;
}

function findBlogByPath(data, value) {
    const direct = data.blogs.find(blog => blog.id === value || blog.slug === value);
    if (direct) return direct;
    return data.blogs.find(blog => (blog.aliases || []).includes(value));
}

function escapeXml(value) {
    return String(value || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
}

function safeKeyEqual(requestKey) {
    if (typeof requestKey !== 'string' || !requestKey) return false;
    const expected = Buffer.from(ADMIN_KEY, 'utf8');
    const actual = Buffer.from(requestKey, 'utf8');
    if (expected.length !== actual.length) return false;
    return crypto.timingSafeEqual(expected, actual);
}

function getClientIp(req) {
    const forwarded = (req.get('x-forwarded-for') || '').split(',')[0].trim();
    return forwarded || req.ip || 'unknown';
}

function isAdminBlocked(ip) {
    const entry = adminFailures.get(ip);
    if (!entry) return false;
    if (entry.blockedUntil && entry.blockedUntil > Date.now()) return true;
    if (Date.now() - entry.firstAt > ADMIN_FAIL_WINDOW_MS) {
        adminFailures.delete(ip);
        return false;
    }
    return false;
}

function recordAdminFailure(ip) {
    const now = Date.now();
    const entry = adminFailures.get(ip) || { count: 0, firstAt: now, blockedUntil: 0 };
    if (now - entry.firstAt > ADMIN_FAIL_WINDOW_MS) {
        entry.count = 0;
        entry.firstAt = now;
        entry.blockedUntil = 0;
    }
    entry.count += 1;
    if (entry.count >= ADMIN_FAIL_LIMIT) {
        entry.blockedUntil = now + ADMIN_BLOCK_MS;
    }
    adminFailures.set(ip, entry);
    if (adminFailures.size > 5000) {
        const cutoff = Date.now() - ADMIN_FAIL_WINDOW_MS;
        for (const [key, value] of adminFailures.entries()) {
            if (value.blockedUntil < cutoff && value.firstAt < cutoff) adminFailures.delete(key);
        }
    }
}

function requireAdmin(req, res, next) {
    const ip = getClientIp(req);
    const requestKey = req.get('x-admin-key');
    if (safeKeyEqual(requestKey)) {
        adminFailures.delete(ip);
        return next();
    }
    if (isAdminBlocked(ip)) {
        res.set('Retry-After', String(Math.ceil((adminFailures.get(ip).blockedUntil - Date.now()) / 1000)));
        return res.status(429).json({ error: '尝试次数过多，请稍后再试' });
    }
    recordAdminFailure(ip);
    return res.status(401).json({ error: '未授权' });
}

initData();

app.disable('x-powered-by');
app.use(express.json({ limit: '10mb' }));
app.use((req, res, next) => {
    res.set({
        'Content-Security-Policy': CONTENT_SECURITY_POLICY,
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY'
    });
    next();
});

app.get('/', (req, res) => {
    sendAppShell(req, res, false);
});

const SPA_PAGES = {
    '/cinema': { title: '影视柜 | LAOZIG', description: 'LAOZIG 的影视记录与短评' },
    '/bookshelf': { title: '书架 | LAOZIG', description: 'LAOZIG 的书架与读书笔记' },
    '/blog': { title: '博客 | LAOZIG', description: 'LAOZIG 的博客文章' },
    '/projects': { title: '项目 | LAOZIG', description: 'LAOZIG 的项目列表' },
    '/tools': { title: '工具箱 | LAOZIG', description: 'LAOZIG 的常用工具箱' },
    '/github': { title: 'GitHub | LAOZIG', description: 'LAOZIG 的 GitHub 资料' },
    '/mood': { title: '碎碎念 | LAOZIG', description: 'LAOZIG 的碎碎念动态' }
};

Object.entries(SPA_PAGES).forEach(([routePath, meta]) => {
    app.get(routePath, (req, res) => {
        let html = readIndexHtml();
        html = html.replace(/<title>[\s\S]*?<\/title>/i, () => `<title>${escapeXml(meta.title)}</title>`);
        html = replaceMetaContent(html, 'name', 'description', meta.description);
        html = replaceMetaContent(html, 'property', 'og:title', meta.title);
        html = replaceMetaContent(html, 'property', 'og:description', meta.description);
        html = html.replace(/<section class="page(?: active)?" id="page-admin"[\s\S]*?<\/section>/, '');
        res.type('html').send(html);
    });
});

app.get('/index.html', (req, res) => {
    res.redirect(302, '/');
});

app.get(ADMIN_ROUTE, (req, res) => {
    res.set({
        'Cache-Control': 'no-store, no-cache, must-revalidate, private',
        'Pragma': 'no-cache',
        'X-Robots-Tag': 'noindex, nofollow, noarchive'
    });
    sendAppShell(req, res, true);
});

if (ADMIN_ROUTE !== '/admin') {
    app.get('/admin', (req, res) => {
        res.status(404).send('Not Found');
    });
}

app.get(['/data.json', '/package.json', '/package-lock.json', '/server.js', '/admin.html', '/README.md'], (req, res) => {
    res.status(404).send('Not Found');
});

function getDataEtag() {
    const stat = fs.statSync(DATA_FILE);
    return `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
}

app.get('/api/data', (req, res) => {
    try {
        res.set('Cache-Control', 'public, max-age=0, must-revalidate');
        const etag = getDataEtag();
        res.set('ETag', etag);
        const ifNoneMatch = req.get('if-none-match');
        if (ifNoneMatch && ifNoneMatch.split(/\s*,\s*/).includes(etag)) {
            res.status(304).end();
            return;
        }
        res.json(getPublicData(readData()));
    } catch (e) {
        res.status(500).json({ error: '读取数据失败' });
    }
});

app.get('/api/admin/data', requireAdmin, (req, res) => {
    try {
        res.set('Cache-Control', 'no-store, private');
        res.json(readData());
    } catch (e) {
        res.status(500).json({ error: '读取管理数据失败' });
    }
});

app.post('/api/admin/data', requireAdmin, (req, res) => {
    try {
        res.set('Cache-Control', 'no-store, private');
        const saved = writeData(req.body);
        res.json({ success: true, data: saved });
    } catch (e) {
        res.status(500).json({ error: '保存数据失败' });
    }
});

app.get('/api/blogs/:id', (req, res) => {
    try {
        const data = readData();
        const blog = findBlogByPath(data, req.params.id);
        if (blog) res.json(blog);
        else res.status(404).json({ error: '博客不存在' });
    } catch (e) {
        res.status(500).json({ error: '读取失败' });
    }
});

function normalizeAuthorTokens(author) {
    return String(author || "")
        .split(/[()\/,]/)
        .map(part => part.trim().toLowerCase())
        .filter(Boolean);
}

function normalizeCoverText(value) {
    return String(value || "")
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase()
        .replace(/[^a-z0-9\u4e00-\u9fff]+/g, " ")
        .trim();
}

function authorMatches(author, doc) {
    const tokens = normalizeAuthorTokens(author).map(normalizeCoverText).filter(Boolean);
    if (!tokens.length) return false;
    const names = normalizeCoverText((doc.author_name || []).join(" "));
    return tokens.some(token => {
        if (!token) return false;
        if (names.includes(token)) return true;
        const words = token.split(/\s+/).filter(Boolean);
        return words.length > 1 && words.every(word => names.includes(word));
    });
}

function titleQueries(title) {
    const raw = String(title || "").trim();
    const base = raw.replace(/\s*\([^)]*\)\s*$/, "");
    const parts = base.split(/\s*\/\s*/).map(part => part.trim()).filter(Boolean);
    const queries = [];
    if (parts.length > 1) {
        queries.push(parts.slice(1).join(" "));
        queries.push(parts[0]);
    } else {
        queries.push(base);
    }
    return [...new Set(queries.slice(0, 3))];
}

async function lookupBookCover(title, author) {
    const queries = titleQueries(title).map(q => q.slice(0, 120)).filter(Boolean);
    if (!queries.length) return "";
    const cacheKey = (title + "|" + (author || "")).toLowerCase();
    const cached = bookCoverLookupCache.get(cacheKey);
    if (cached && Date.now() - cached.at < BOOK_COVER_LOOKUP_TTL_MS) return cached.cover;
    let fallbackCover = "";
    for (const queryTitle of queries) {
        const url = "https://openlibrary.org/search.json?title=" + encodeURIComponent(queryTitle) + "&limit=8";
        try {
            const response = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0 (laozig archive)" } });
            if (!response.ok) continue;
            const data = await response.json();
            const docs = (data.docs || []).filter(doc => doc && doc.cover_i);
            if (!docs.length) continue;
            const matched = docs.find(doc => authorMatches(author, doc));
            const chosen = matched || docs[0];
            const cover = "https://covers.openlibrary.org/b/id/" + chosen.cover_i + "-L.jpg";
            if (matched) {
                bookCoverLookupCache.set(cacheKey, { cover, at: Date.now() });
                return cover;
            }
            if (!fallbackCover) fallbackCover = cover;
        } catch (e) {}
    }
    bookCoverLookupCache.set(cacheKey, { cover: fallbackCover, at: Date.now() });
    if (bookCoverLookupCache.size > 500) {
        for (const [key, value] of bookCoverLookupCache.entries()) {
            if (Date.now() - value.at > BOOK_COVER_LOOKUP_TTL_MS) bookCoverLookupCache.delete(key);
        }
    }
    return fallbackCover;
}

app.get("/api/book-cover", async (req, res) => {
    const title = typeof req.query.title === "string" ? req.query.title.trim() : "";
    const author = typeof req.query.author === "string" ? req.query.author.trim() : "";
    if (!title) {
        res.status(400).json({ error: "缺少书名" });
        return;
    }
    try {
        const cover = await lookupBookCover(title, author);
        res.json({ cover: cover });
    } catch (e) {
        res.json({ cover: "" });
    }
});

app.get('/api/stats', (req, res) => {
    try {
        const data = readData();
        res.json({
            blogs: data.blogs.length,
            projects: data.projects.length,
            tools: data.tools.length,
            books: data.books.length,
            movies: (data.movies || []).length,
            moods: data.moods.length,
            skills: (data.skills || []).length
        });
    } catch (e) {
        res.status(500).json({ error: '统计失败' });
    }
});

app.get('/healthz', (req, res) => {
    try {
        const data = readData();
        const storageStat = fs.statSync(DATA_FILE);
        res.json({
            ok: true,
            timestamp: new Date().toISOString(),
            dataFile: DATA_FILE,
            counts: {
                blogs: data.blogs.length,
                projects: data.projects.length,
                tools: data.tools.length,
                books: data.books.length,
                movies: (data.movies || []).length,
                moods: data.moods.length
            },
            storage: {
                bytes: storageStat.size,
                updatedAt: storageStat.mtime.toISOString()
            }
        });
    } catch (e) {
        res.status(500).json({ ok: false, error: 'healthcheck_failed' });
    }
});

app.get('/robots.txt', (req, res) => {
    const siteOrigin = getSiteOrigin(req);
    const content = [
        'User-agent: *',
        'Allow: /',
        'Disallow: /api/',
        '',
        `Sitemap: ${siteOrigin}/sitemap.xml`
    ].join('\n');
    res.type('text/plain').send(content);
});

app.get('/blog/:id', (req, res) => {
    try {
        const data = readData();
        const blog = findBlogByPath(data, req.params.id);
        if (!blog) {
            res.status(404).send('Not Found');
            return;
        }
        if (req.params.id !== blog.slug) {
            res.redirect(301, getBlogCanonicalPath(blog));
            return;
        }
        sendAppShell(req, res, false, blog);
    } catch (e) {
        res.status(500).send('Internal Server Error');
    }
});

app.get('/rss.xml', (req, res) => {
    try {
        const data = readData();
        const items = data.blogs.slice().reverse().slice(0, 20);
        const now = new Date().toUTCString();
        const siteOrigin = getSiteOrigin(req);
        let rss = '<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">\n  <channel>\n    <title>LAOZIG | 个人综合站</title>\n    <link>' + escapeXml(siteOrigin) + '</link>\n    <description>Security Researcher · Reverse Engineer · CTF Player</description>\n    <language>zh-CN</language>\n    <lastBuildDate>' + now + '</lastBuildDate>\n    <atom:link href="' + escapeXml(siteOrigin + '/rss.xml') + '" rel="self" type="application/rss+xml"/>';
        items.forEach(item => {
            const date = new Date(item.created).toUTCString();
            const desc = item.content.replace(/<[^>]*>/g, '').replace(/[#*`\[\]()!>_~\-|]/g, '').replace(/\s+/g, ' ').trim().slice(0, 200);
            const permalink = siteOrigin + getBlogCanonicalPath(item);
            rss += '\n    <item>\n      <title>' + escapeXml(item.title) + '</title>\n      <link>' + escapeXml(permalink) + '</link>\n      <description>' + escapeXml(desc) + '</description>\n      <pubDate>' + date + '</pubDate>\n      <guid>' + escapeXml(permalink) + '</guid>\n    </item>';
        });
        rss += '\n  </channel>\n</rss>';
        res.type('application/xml').send(rss);
    } catch (e) {
        res.status(500).send('RSS 生成失败');
    }
});

app.get('/sitemap.xml', (req, res) => {
    try {
        const data = readData();
        const siteOrigin = getSiteOrigin(req);
        const pages = [
            '/',
            '/rss.xml'
        ];
        const staticUrls = pages.map(page => ({
            loc: siteOrigin + page,
            lastmod: new Date().toISOString()
        }));
        const blogUrls = data.blogs.map(blog => ({
            loc: siteOrigin + getBlogCanonicalPath(blog),
            lastmod: new Date(blog.created).toISOString()
        }));
        const urls = staticUrls.concat(blogUrls);
        const body = [
            '<?xml version="1.0" encoding="UTF-8"?>',
            '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
            ...urls.map(entry => `  <url><loc>${escapeXml(entry.loc)}</loc><lastmod>${escapeXml(entry.lastmod)}</lastmod></url>`),
            '</urlset>'
        ].join('\n');
        res.type('application/xml').send(body);
    } catch (e) {
        res.status(500).send('Sitemap 生成失败');
    }
});

app.get('/cover', async (req, res) => {
    const target = typeof req.query.u === 'string' ? req.query.u : '';
    if (!isAllowedCoverUrl(target)) {
        res.set('Cache-Control', 'no-store');
        res.status(404).type('text/plain').send('Not Found');
        return;
    }
    try {
        const filePath = await fetchCoverToCache(target);
        const head = Buffer.alloc(12);
        const fd = fs.openSync(filePath, 'r');
        try { fs.readSync(fd, head, 0, 12, 0); } finally { fs.closeSync(fd); }
        let mime = 'image/jpeg';
        if (head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) mime = 'image/png';
        else if (head[0] === 0x47 && head[1] === 0x49 && head[2] === 0x46) mime = 'image/gif';
        else if (head[0] === 0x52 && head[1] === 0x49 && head[2] === 0x46 && head[3] === 0x46) mime = 'image/webp';
        res.set({
            'Cache-Control': 'public, max-age=31536000, immutable',
            'X-Content-Type-Options': 'nosniff',
            'Content-Type': mime
        });
        res.sendFile(filePath);
    } catch (e) {
        res.set('Cache-Control', 'no-store');
        res.status(404).type('text/plain').send('Not Found');
    }
});

Object.entries(PUBLIC_ASSETS).forEach(([routePath, assetPath]) => {
    app.get(routePath, (req, res) => {
        if (routePath === '/sw.js' || routePath === '/app.js' || routePath === '/style.css') {
            res.set('Cache-Control', 'no-cache');
        }
        sendPublicAsset(res, assetPath);
    });
});

app.use('/vendor', express.static(path.join(__dirname, 'vendor'), {
    fallthrough: true,
    immutable: true,
    maxAge: '30d'
}));

app.use((req, res) => {
    res.status(404).type('text/plain').send('Not Found');
});

app.use((err, req, res, next) => {
    if (err && (err.status === 404 || err.statusCode === 404)) {
        res.status(404).type('text/plain').send('Not Found');
        return;
    }
    console.error('[ERROR]', req.method, req.originalUrl, err && err.message);
    if (res.headersSent) return next(err);
    res.status(500).type('text/plain').send('Internal Server Error');
});

app.listen(PORT, () => {
    console.log(`[LAOZIG] 服务器启动 http://localhost:${PORT}`);
    console.log(`[LAOZIG] 数据存储: ${DATA_FILE}`);
    console.log(`[LAOZIG] 管理密钥文件: ${ADMIN_KEY_FILE}`);
    console.log(`[LAOZIG] 管理路由文件: ${ADMIN_ROUTE_FILE}`);
    if (!process.env.LAOZIG_ADMIN_KEY) {
        console.log('[LAOZIG] 未检测到环境变量 LAOZIG_ADMIN_KEY，已使用本地随机管理密钥文件。');
    }
    if (process.env.LAOZIG_ADMIN_ROUTE) {
        console.log(`[LAOZIG] 使用环境变量管理入口: ${ADMIN_ROUTE}`);
    }
});
