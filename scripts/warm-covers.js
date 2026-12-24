#!/usr/bin/env node
/* Pre-warm the server cover cache. Usage: node scripts/warm-covers.js [baseUrl] */
const fs = require('fs');
const path = require('path');
const base = (process.argv[2] || 'http://127.0.0.1:3002').replace(/\/+$/, '');
const dataFile = path.join(__dirname, '..', '.storage', 'data.json');

function urlsFrom(data) {
    const list = [];
    (data.movies || []).forEach(m => { if (m.cover) list.push(m.cover); });
    (data.books || []).forEach(b => { if (b.cover) list.push(b.cover); });
    return [...new Set(list)];
}

async function warm(url, retry) {
    const target = base + '/cover?u=' + encodeURIComponent(url);
    try {
        const r = await fetch(target);
        if (r.ok) { await r.arrayBuffer(); return true; }
        if (retry > 0) return warm(url, retry - 1);
        return false;
    } catch (e) {
        if (retry > 0) return warm(url, retry - 1);
        return false;
    }
}

(async () => {
    if (!fs.existsSync(dataFile)) { console.error('data file not found:', dataFile); process.exit(1); }
    const data = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
    const urls = urlsFrom(data);
    console.log('warming', urls.length, 'covers via', base);
    let ok = 0, failed = 0, index = 0;
    const concurrency = 6;
    async function worker() {
        while (index < urls.length) {
            const url = urls[index++];
            if (await warm(url, 1)) ok++; else failed++;
            if ((ok + failed) % 25 === 0) console.log('  progress', ok + failed, '/', urls.length);
        }
    }
    await Promise.all(Array.from({ length: concurrency }, worker));
    console.log('done: ok=' + ok + ' failed=' + failed);
    process.exit(failed ? 1 : 0);
})();
