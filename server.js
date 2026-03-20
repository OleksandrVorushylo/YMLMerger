const express = require('express');
const multer = require('multer');
const archiver = require('archiver');
const path = require('path');
const { mergeContents, createRuFromEn } = require('./merger-core');

const app = express();
const upload = multer({ storage: multer.memoryStorage() });

app.use(express.static(path.join(__dirname, 'public')));

// SSE clients registry
const sseClients = new Map();

app.get('/progress/:jobId', (req, res) => {
    const jobId = req.params.jobId;
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();
    sseClients.set(jobId, res);
    req.on('close', () => sseClients.delete(jobId));
});

function sendEvent(jobId, data) {
    const client = sseClients.get(jobId);
    if (client) {
        client.write(`data: ${JSON.stringify(data)}\n\n`);
    }
}

app.post('/merge', upload.fields([
    { name: 'en', maxCount: 1000 },
    { name: 'ru', maxCount: 1000 }
]), async (req, res) => {
    const jobId = req.body.jobId;
    const selectedEngine = req.body.engine || 'auto';
    const apiKey = req.body.apiKey || '';
    if (!jobId) return res.status(400).json({ error: 'Missing jobId' });

    const enFiles = req.files['en'] || [];
    const ruFiles = req.files['ru'] || [];

    // Build maps: relativePath -> buffer
    const enMap = new Map();
    for (const f of enFiles) {
        enMap.set(f.originalname, f.buffer);
    }

    const ruMap = new Map();
    for (const f of ruFiles) {
        ruMap.set(f.originalname, f.buffer);
    }

    // Collect all EN files (using their relative paths as keys)
    const enPaths = Array.from(enMap.keys()).filter(p => p.endsWith('.yml'));
    const totalFiles = enPaths.length;

    const results = []; // { relativePath, content, addedCount, isNew }
    let allNewTranslations = {};
    let initialCache = {};
    try {
        if (req.body.cache) initialCache = JSON.parse(req.body.cache);
    } catch (e) { console.error('Error parsing initial cache:', e); }

    sendEvent(jobId, { type: 'start', total: totalFiles });

    let fileIndex = 0;
    for (const enRelPath of enPaths) {
        fileIndex++;
        const enContent = enMap.get(enRelPath).toString('utf8');

        // Derive Russian path: replace filename portion
        const enBasename = path.basename(enRelPath);
        const ruBasename = enBasename.replace('l_english', 'l_russian');
        
        // Robust matching: try full derived path first, then just the filename
        const ruRelPath = path.join(path.dirname(enRelPath), ruBasename).replace(/\\/g, '/');
        
        // Robust fuzzy matching: ignore case and space/underscore/dash differences
        const normalize = n => n.toLowerCase().replace(/[\s_-]/g, '');
        const targetRuNorm = normalize(ruBasename);
        
        let ruContent = null;
        let ruUsedPath = '';

        if (ruMap.has(ruRelPath)) {
            ruContent = ruMap.get(ruRelPath).toString('utf8');
            ruUsedPath = ruRelPath;
        } else {
            for (const [p, buf] of ruMap.entries()) {
                if (normalize(path.basename(p)) === targetRuNorm) {
                    ruContent = buf.toString('utf8');
                    ruUsedPath = p;
                    break;
                }
            }
        }

        const isNew = ruContent === null;
        sendEvent(jobId, { type: 'file_start', file: ruBasename, index: fileIndex, total: totalFiles, isNew });

        let addedCount = 0;
        let content = '';

        const onKey = (key, status, engine) => {
            sendEvent(jobId, { type: 'key', key, status, engine });
        };

        try {
            let result;
            if (isNew) {
                result = await createRuFromEn(enContent, onKey, selectedEngine, apiKey, initialCache);
            } else {
                result = await mergeContents(enContent, ruContent, onKey, selectedEngine, apiKey, initialCache);
            }
            content = result.content;
            addedCount = result.addedCount;
            // Aggregate translations found in this file
            if (result.newTranslations) {
                allNewTranslations = { ...allNewTranslations, ...result.newTranslations };
            }
        } catch (e) {
            sendEvent(jobId, { type: 'file_error', file: ruBasename, error: e.message });
            continue;
        }

        results.push({ relativePath: ruRelPath, content, addedCount, isNew });
        sendEvent(jobId, { type: 'file_done', file: ruBasename, addedCount, isNew });
    }

    // Build ZIP
    const archive = archiver('zip', { zlib: { level: 6 } });
    const chunks = [];
    archive.on('data', chunk => chunks.push(chunk));

    console.log(`[ZIP] Building archive for job ${jobId} with ${results.length} files...`);
    await new Promise((resolve, reject) => {
        archive.on('end', resolve);
        archive.on('error', (err) => {
            console.error(`[ZIP] Archive error for job ${jobId}:`, err);
            reject(err);
        });

        for (const { relativePath, content } of results) {
            archive.append(Buffer.from(content, 'utf8'), { name: relativePath });
        }

        archive.finalize();
    });

    const zipBuffer = Buffer.concat(chunks);
    console.log(`[ZIP] Archive ready for job ${jobId} (${zipBuffer.length} bytes)`);

    // Summary
    const totalAdded = results.reduce((s, r) => s + r.addedCount, 0);
    const changedFiles = results.filter(r => r.addedCount > 0 || r.isNew);
    const summary = {
        filesProcessed: results.length,
        filesChanged: changedFiles.length,
        keysAdded: totalAdded,
        details: changedFiles.map(r => ({
            file: r.relativePath,
            keysAdded: r.addedCount,
            isNew: r.isNew
        }))
    };

    jobZips.set(jobId, zipBuffer);
    jobFiles.set(jobId, results);

    sendEvent(jobId, { type: 'done', summary, zipReady: true, newTranslations: allNewTranslations });

    // Close SSE connection so the browser does NOT auto-reconnect
    const sseRes = sseClients.get(jobId);
    if (sseRes) {
        sseRes.end();
        sseClients.delete(jobId);
    }

    // Store zip temporarily
    setTimeout(() => {
        jobZips.delete(jobId);
        jobFiles.delete(jobId);
    }, 10 * 60 * 1000); // cleanup after 10 min
});

const jobZips = new Map();
const jobFiles = new Map();

app.get('/download-file/:jobId', (req, res) => {
    const results = jobFiles.get(req.params.jobId);
    if (!results) return res.status(404).send('Not found');
    const relPath = req.query.path;
    const item = results.find(r => r.relativePath === relPath);
    if (!item) return res.status(404).send('Not found');

    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    const filename = encodeURIComponent(path.basename(item.relativePath));
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${filename}`);
    res.send(item.content);
});

app.get('/download/:jobId', (req, res) => {
    const jobId = req.params.jobId;
    console.log(`[DOWNLOAD] Request for ZIP job ${jobId}`);
    const zip = jobZips.get(jobId);
    if (!zip) {
        console.error(`[DOWNLOAD] ZIP not found for job ${jobId}. Available:`, Array.from(jobZips.keys()));
        return res.status(404).send('Not found or expired');
    }
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename="ru_localization.zip"');
    res.send(zip);
});

const PORT = 3000;
app.listen(PORT, () => {
    console.log(`\x1b[32mYML Merger Web UI запущен: \x1b[1mhttp://localhost:${PORT}\x1b[0m`);
});
