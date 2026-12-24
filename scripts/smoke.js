#!/usr/bin/env node
/* Smoke test for the archive site. Usage: node scripts/smoke.js [baseUrl] */
const base = (process.argv[2] || 'http://127.0.0.1:3002').replace(/\/+$/, '');
const checks = [];
let failures = 0;

async function check(name, fn) {
    try {
        const ok = await fn();
        checks.push({ name, ok });
        if (!ok) failures++;
        console.log((ok ? 'PASS' : 'FAIL') + '  ' + name);
    } catch (error) {
        failures++;
        checks.push({ name, ok: false });
        console.log('FAIL  ' + name + '  (' + error.message + ')');
    }
}

async function get(path, options) {
    return fetch(base + path, options);
}

(async () => {
    await check('healthz returns 200 JSON', async () => {
        const r = await get('/healthz');
        const d = await r.json();
        return r.status === 200 && d.ok === true;
    });
    await check('api/data returns public data with counts', async () => {
        const r = await get('/api/data');
        const d = await r.json();
        return r.status === 200 && Array.isArray(d.movies) && Array.isArray(d.blogs) && Array.isArray(d.books);
    });
    await check('api/data supports ETag 304', async () => {
        const first = await get('/api/data');
        const etag = first.headers.get('etag');
        if (!etag) return false;
        const second = await get('/api/data', { headers: { 'if-none-match': etag } });
        return second.status === 304;
    });
    await check('api/admin/data requires auth', async () => {
        const r = await get('/api/admin/data');
        return r.status === 401;
    });
    await check('home page has app shell', async () => {
        const r = await get('/');
        const t = await r.text();
        return r.status === 200 && t.includes('page-home') && !t.includes('page-admin');
    });
    for (const path of ['/cinema', '/bookshelf', '/blog', '/projects', '/tools', '/github', '/mood']) {
        await check('spa route ' + path, async () => {
            const r = await get(path);
            const t = await r.text();
            return r.status === 200 && t.includes('id="page-' + path.slice(1) + '"');
        });
    }
    await check('blocked files return 404', async () => {
        const results = await Promise.all(['/data.json', '/server.js', '/package.json', '/README.md'].map(async p => (await get(p)).status === 404));
        return results.every(Boolean);
    });
    await check('rss/sitemap/robots return 200', async () => {
        const results = await Promise.all(['/rss.xml', '/sitemap.xml', '/robots.txt'].map(async p => (await get(p)).status === 200));
        return results.every(Boolean);
    });
    await check('missing vendor asset returns 404', async () => {
        return (await get('/vendor/nope.min.js')).status === 404;
    });
    await check('cover proxy rejects disallowed host', async () => {
        return (await get('/cover?u=' + encodeURIComponent('https://evil.example.com/x.jpg'))).status === 404;
    });
    console.log('\n' + (failures ? failures + ' failed' : 'all checks passed') + ' (' + checks.length + ' checks)');
    process.exit(failures ? 1 : 0);
})();
