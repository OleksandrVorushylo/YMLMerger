const express = require('express');
const multer = require('multer');
const archiver = require('archiver');
const AdmZip = require('adm-zip');
const path = require('path');
const { mergeContents, createRuFromEn, parseKeys } = require('./merger-core');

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

function extractZipFiles(buffer) {
    const zip = new AdmZip(buffer);
    const entries = zip.getEntries();
    const fileMap = new Map();
    
    for (const entry of entries) {
        if (entry.isDirectory || !entry.entryName.endsWith('.yml')) continue;
        const normalizedPath = entry.entryName.replace(/\\/g, '/');
        fileMap.set(normalizedPath, entry.getData());
    }
    
    return fileMap;
}

app.post('/merge', upload.fields([
    { name: 'en', maxCount: 1000 },
    { name: 'ru', maxCount: 1000 },
    { name: 'en_zip', maxCount: 1 },
    { name: 'ru_zip', maxCount: 1 }
]), async (req, res) => {
    const jobId = req.body.jobId;
    const selectedEngine = req.body.engine || 'auto';
    const apiKey = req.body.apiKey || '';
    const includeUnchanged = req.body.includeUnchanged === 'true';
    if (!jobId) return res.status(400).json({ error: 'Missing jobId' });

    const enFiles = req.files['en'] || [];
    const ruFiles = req.files['ru'] || [];
    const enZipFiles = req.files['en_zip'] || [];
    const ruZipFiles = req.files['ru_zip'] || [];

    // Validate file sizes
    const allFiles = [...enFiles, ...ruFiles, ...enZipFiles, ...ruZipFiles];
    for (const file of allFiles) {
        if (file.size > MAX_FILE_SIZE) {
            return res.status(400).json({ 
                error: `File ${file.originalname} exceeds maximum size of ${MAX_FILE_SIZE / (1024*1024)} MB` 
            });
        }
    }

    // Build maps: relativePath -> buffer
    const enMap = new Map();
    const ruMap = new Map();

    // Handle ZIP files (priority - preserves folder structure)
    if (enZipFiles.length > 0) {
        console.log('[ZIP] Extracting EN ZIP with structure');
        const zipMap = extractZipFiles(enZipFiles[0].buffer);
        for (const [filePath, buffer] of zipMap) {
            enMap.set(filePath, buffer);
        }
        console.log('[ZIP] EN ZIP extracted:', zipMap.size, 'files');
    } else {
        // Handle regular folder upload (no structure preservation)
        for (const f of enFiles) {
            const relPath = (f.webkitRelativePath || f.originalname).replace(/\\/g, '/');
            enMap.set(relPath, f.buffer);
        }
    }

    if (ruZipFiles.length > 0) {
        console.log('[ZIP] Extracting RU ZIP with structure');
        const zipMap = extractZipFiles(ruZipFiles[0].buffer);
        for (const [filePath, buffer] of zipMap) {
            ruMap.set(filePath, buffer);
        }
        console.log('[ZIP] RU ZIP extracted:', zipMap.size, 'files');
    } else {
        for (const f of ruFiles) {
            const relPath = (f.webkitRelativePath || f.originalname).replace(/\\/g, '/');
            ruMap.set(relPath, f.buffer);
        }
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
        
        const enItems = parseKeys(enContent);
        const enKeys = new Set(enItems.filter(item => item.type === 'key').map(i => i.key));
        const ruItems = ruContent ? parseKeys(ruContent) : [];
        const ruKeys = new Set(ruItems.filter(item => item.type === 'key').map(i => i.key));
        
        let totalKeys;
        if (isNew) {
            totalKeys = enKeys.size;
        } else {
            totalKeys = [...enKeys].filter(k => !ruKeys.has(k)).length;
        }
        let processedKeys = 0;
        const keyProgress = new Map();
        
        sendEvent(jobId, { type: 'file_start', file: ruBasename, index: fileIndex, total: totalFiles, isNew, totalKeys, processedKeys: 0 });

        let addedCount = 0;
        let content = '';

        const onKey = (key, status, engine) => {
            if (!keyProgress.has(key)) {
                keyProgress.set(key, 1);
                processedKeys++;
            } else {
                keyProgress.set(key, keyProgress.get(key) + 1);
            }
            const displayKeys = Math.min(processedKeys, totalKeys);
            sendEvent(jobId, { type: 'key', key, status, engine, processedKeys: displayKeys, totalKeys });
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

        const finalPath = isNew ? ruRelPath : ruUsedPath;
        results.push({ relativePath: finalPath, content, addedCount, isNew });
        sendEvent(jobId, { type: 'file_done', file: ruBasename, addedCount, isNew });
    }

    // Include unchanged files if option is enabled
    console.log(`[DEBUG] includeUnchanged: ${includeUnchanged}, ruMap.size: ${ruMap.size}, results.length: ${results.length}`);
    
    if (includeUnchanged && ruMap.size > 0) {
        const processedPaths = new Set(results.map(r => r.relativePath.toLowerCase()));
        
        let addedCount = 0;
        for (const [ruPath, ruBuffer] of ruMap) {
            const ruPathLower = ruPath.toLowerCase();
            if (!processedPaths.has(ruPathLower)) {
                // This RU file wasn't processed - add it unchanged
                results.push({ 
                    relativePath: ruPath, 
                    content: ruBuffer.toString('utf8'), 
                    addedCount: 0, 
                    isNew: false,
                    unchanged: true 
                });
                addedCount++;
            }
        }
        console.log(`[ZIP] Added ${addedCount} unchanged files (total: ${results.length})`);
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
        filesInArchive: results.length,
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

const MAX_FILE_SIZE = 50 * 1024 * 1024; // 50 MB

const PORT = 3000;
app.listen(PORT, () => {
    console.log(`\x1b[32mYML Merger Web UI запущен: \x1b[1mhttp://localhost:${PORT}\x1b[0m`);
});
