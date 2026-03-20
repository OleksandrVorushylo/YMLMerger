const axios = require('axios');
const { translate } = require('@vitalets/google-translate-api');
const fs = require('fs');
const path = require('path');

const DICT_FILE = path.join(process.cwd(), 'dictionary.json');
let customDict = {};
let customDictMap = null;

try {
    if (fs.existsSync(DICT_FILE)) {
        customDict = JSON.parse(fs.readFileSync(DICT_FILE, 'utf8'));
        // Convert to Map for faster lookups
        customDictMap = new Map(Object.entries(customDict));
    }
} catch (e) {
    console.error('Failed to load dictionary.json:', e);
}

const TAG_REGEXES = [
    /§[a-zA-Z0-9!]/g,
    /\[[a-zA-Z0-9_:.?|@%+= -]+\]/g,
    /\$[a-zA-Z0-9_:.|@%+= -]+\$/g,
    /£[a-zA-Z0-9_]+/g,
    /@([A-Z]{3})/g,
    /\b[a-zA-Z0-9]*_[a-zA-Z0-9_]+\b/g // Technical IDs (e.g. OCfA_battalion)
].map(regex => new RegExp(regex));

// Simple LRU cache for shieldTags results
class LRUCache {
    constructor(maxSize = 1000) {
        this.cache = new Map();
        this.maxSize = maxSize;
    }
    
    get(key) {
        if (!this.cache.has(key)) return null;
        const value = this.cache.get(key);
        // Move to end (most recently used)
        this.cache.delete(key);
        this.cache.set(key, value);
        return value;
    }
    
    set(key, value) {
        if (this.cache.has(key)) {
            this.cache.delete(key);
        } else if (this.cache.size >= this.maxSize) {
            // Remove least recently used (first item)
            const firstKey = this.cache.keys().next().value;
            this.cache.delete(firstKey);
        }
        this.cache.set(key, value);
    }
}

const shieldTagsCache = new LRUCache(500);

async function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function shieldTags(text) {
    // Check cache first
    const cached = shieldTagsCache.get(text);
    if (cached) {
        return cached;
    }

    let shieldedText = text;
    const placeholders = [];
    let counter = 0;

    // 1. Shield glossary terms FIRST
    if (customDictMap) {
        for (const [en, ru] of customDictMap) {
            if (!en) continue;
            // Escape regex chars just in case, use word boundaries
            const escapedEn = en.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const regex = new RegExp(`\\b${escapedEn}\\b`, 'g');
            shieldedText = shieldedText.replace(regex, (match) => {
                const placeholder = `{${counter++}}`;
                // Push the Russian translation so it gets inserted on unshield
                placeholders.push(ru); 
                return placeholder;
            });
        }
    }

    // 2. Shield game tags
    for (const regex of TAG_REGEXES) {
        shieldedText = shieldedText.replace(regex, (match) => {
            const placeholder = `{${counter++}}`;
            placeholders.push(match);
            return placeholder;
        });
    }
    
    const result = { shieldedText, placeholders };
    shieldTagsCache.set(text, result);
    return result;
}

function unshieldTags(text, placeholders) {
    let result = text;
    // Replace from the end to avoid issues with overlapping indices (e.g., {0} and {00})
    for (let i = placeholders.length - 1; i >= 0; i--) {
        result = result.split(`{${i}}`).join(placeholders[i]);
    }
    return result;
}

async function translateGoogle(text) {
    try {
        const res = await translate(text, { to: 'ru', client: 'gtx' });
        return res.text;
    } catch (err) {
        // Treat any Google error as rate-limit to trigger MyMemory fallback
        throw new Error('GOOGLE_LIMIT');
    }
}

// Multiple public Lingva instances to rotate between (Google proxy, different IPs)
const LINGVA_INSTANCES = [
    'https://lingva.ml',
    'https://lingva.garudalinux.org',
    'https://translate.projectsegfau.lt',
    'https://lingva.lunar.icu',
    'https://translate.plausibility.cloud',
    'https://lingva.recloud.me'
];
let lingvaIdx = 0;

async function translateLingva(text) {
    const base = LINGVA_INSTANCES[lingvaIdx % LINGVA_INSTANCES.length];
    lingvaIdx++;
    try {
        const url = `${base}/api/v1/en/ru/${encodeURIComponent(text)}`;
        const res = await axios.get(url, { timeout: 10000 });
        if (res.data && res.data.translation) return res.data.translation;
        throw new Error('LINGVA_ERROR');
    } catch (err) {
        throw new Error(`LINGVA_FAIL: ${err.message}`);
    }
}

async function translateMyMemory(text) {
    try {
        const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(text)}&langpair=en|ru`;
        const res = await axios.get(url, { timeout: 10000 });
        if (res.data && res.data.responseData) {
            const translated = res.data.responseData.translatedText;
            if (
                !translated ||
                translated.toUpperCase().includes('QUERY LENGTH LIMIT') ||
                translated.toUpperCase().includes('PLEASE SELECT TWO DISTINCT LANGUAGES')
            ) {
                throw new Error('MYMEMORY_BAD_RESPONSE');
            }
            return translated;
        }
        throw new Error('MYMEMORY_ERROR');
    } catch (err) {
        if (err.message === 'MYMEMORY_BAD_RESPONSE') throw err;
        throw new Error(`MYMEMORY_FAIL: ${err.message}`);
    }
}

async function translateLibre(text) {
    const instances = [
        'https://translate.argosopentech.com',
        'https://libretranslate.pussthecat.org',
    ];
    for (const base of instances) {
        try {
            const res = await axios.post(`${base}/translate`, {
                q: text, source: 'en', target: 'ru', format: 'text'
            }, { timeout: 12000, headers: { 'Content-Type': 'application/json' } });
            if (res.data && res.data.translatedText) return res.data.translatedText;
        } catch (err) {
            // try next libre instance
        }
    }
    throw new Error('LIBRE_FAIL: no working instance');
}

async function translateTencent(text) {
    try {
        const res = await axios.post('https://transmart.qq.com/api/imt', {
            header: {
                fn: 'auto_translation_block',
                client_key: 'browser-chrome-116.0.0.0-Windows10-uuid-1234'
            },
            source: { lang: 'en', text_block: text },
            target: { lang: 'ru' },
            model_category: 'normal'
        }, { timeout: 10000, headers: { 'Content-Type': 'application/json' } });
        const d = res.data;
        const result =
            d?.auto_translation ||
            d?.translate_result?.[0]?.target_text ||
            d?.result ||
            d?.translation;
        if (result && typeof result === 'string' && result.trim()) return result;
        console.error('[TRANSLATE] tencent - unknown response:', JSON.stringify(d).slice(0, 200));
        throw new Error('TENCENT_ERROR');
    } catch (err) {
        if (err.message === 'TENCENT_ERROR') throw err;
        throw new Error(`TENCENT_FAIL: ${err.message}`);
    }
}

async function translateHuggingFace(text) {
    // Try multiple models/endpoints
    const attempts = [
        {
            url: 'https://api-inference.huggingface.co/models/Helsinki-NLP/opus-mt-tc-big-en-ru',
            body: { inputs: text },
            extract: (d) => Array.isArray(d) ? d[0]?.translation_text : null
        },
        {
            url: 'https://api-inference.huggingface.co/models/Helsinki-NLP/opus-mt-en-ru',
            body: { inputs: text },
            extract: (d) => Array.isArray(d) ? d[0]?.translation_text : null
        },
    ];
    for (const attempt of attempts) {
        try {
            const res = await axios.post(attempt.url, attempt.body, {
                timeout: 20000,
                headers: { 'Content-Type': 'application/json' }
            });
            // If model is loading, skip
            if (res.data?.error?.toLowerCase().includes('loading')) continue;
            const result = attempt.extract(res.data);
            if (result) return result;
        } catch (err) {
            // try next
        }
    }
    throw new Error('HF_FAIL: no model responded');
}

async function translateApertium(text) {
    try {
        const url = `https://www.apertium.org/apu/translate?langpair=eng|rus&q=${encodeURIComponent(text)}`;
        const res = await axios.get(url, { timeout: 10000 });
        if (res.data && res.data.responseData) {
            const translated = res.data.responseData.translatedText;
            if (translated && typeof translated === 'string') return translated;
        }
        throw new Error('APERTIUM_API_ERROR');
    } catch (err) {
        throw new Error(`APERTIUM_FAIL: ${err.message}`);
    }
}

async function translateYandex(text) {
    try {
        const url = `https://translate.yandex.net/api/v1/tr.json/translate?srv=android&lang=en-ru`;
        const res = await axios.post(url, `text=${encodeURIComponent(text)}`, {
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            timeout: 10000
        });
        if (res.data && res.data.text && res.data.text.length > 0) {
            return res.data.text[0];
        }
        throw new Error('YANDEX_API_ERROR');
    } catch (err) {
        throw new Error(`YANDEX_FAIL: ${err.message}`);
    }
}

async function translateSimply(text) {
    const instances = ['https://simplytranslate.ai', 'https://simplytranslate.pussthecat.org'];
    for (const base of instances) {
        try {
            const res = await axios.post(`${base}/api/translate`, {
                text, from: 'en', to: 'ru', engine: 'google'
            }, { timeout: 10000 });
            if (res.data && res.data.translated_text) return res.data.translated_text;
        } catch (e) {}
    }
    throw new Error('SIMPLY_FAIL');
}

async function translateDuckDuckGo(text) {
    try {
        // DDG uses its own token system
        const vqdRes = await axios.get('https://duckduckgo.com/?q=translate', { timeout: 5000 });
        const vqdMatch = vqdRes.data.match(/vqd=['"]([^'"]+)['"]/);
        if (!vqdMatch) throw new Error('NO_VQD');
        
        const url = `https://duckduckgo.com/translation.js?vqd=${vqdMatch[1]}&query=en-ru`;
        const res = await axios.post(url, text, { timeout: 10000 });
        if (res.data && res.data.translated) return res.data.translated;
        throw new Error('DDG_ERROR');
    } catch (err) {
        throw new Error(`DDG_FAIL: ${err.message}`);
    }
}

async function translateDeepL(text) {
    // Using a public DeepLx proxy if available, or fallback
    const proxies = ['https://deeplx.owo.network/translate', 'https://api.deeplx.org/translate'];
    for (const url of proxies) {
        try {
            const res = await axios.post(url, {
                text, source_lang: 'EN', target_lang: 'RU'
            }, { timeout: 10000 });
            const result = res.data && res.data.data ? res.data.data : null;
            // Reject if it's the linux.do link or any other URL
            if (result && (result.includes('linux.do') || result.startsWith('http'))) {
                continue;
            }
            if (result) return result;
        } catch (e) {}
    }
    throw new Error('DEEPL_FAIL');
}

async function translateArgos(text) {
    try {
        const res = await axios.post('https://translate.argosopentech.com/translate', {
            q: text, source: 'en', target: 'ru'
        }, { timeout: 10000 });
        if (res.data && res.data.translatedText) return res.data.translatedText;
        throw new Error('ARGOS_ERROR');
    } catch (err) {
        throw new Error(`ARGOS_FAIL: ${err.message}`);
    }
}


async function translateGemini(text, apiKey) {
    if (!apiKey) throw new Error('NO_API_KEY');
    
    // Оптимальный порядок по критерию "Цена/Качество/Лимиты Бесплатного тарифа":
    // Сначала Flash-серия (быстрые, дешёвые, 15 запросов в минуту бесплатно)
    // Затем старые стабильные версии
    // В самом конце тяжёлые Pro-модели (умнее, но 2 запроса в минуту бесплатно)
    const models = [
        'gemini-1.5-flash', 'gemini-2.0-flash', 'gemini-2.5-flash', 'gemini-3.0-flash', 'gemini-3.1-flash',
        'gemini-1.5-flash-latest', 'gemini-pro',
        'gemini-1.5-pro', 'gemini-2.0-pro', 'gemini-3.0-pro', 'gemini-3.1-pro'
    ];
    let lastErr = null;

    for (const model of models) {
        let retries = 0;
        while (retries < 3) {
            try {
                const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
                const body = {
                    contents: [{
                        parts: [{ text: `Translate the following game localization text from English to Russian. You MUST strictly preserve all special formatting, including \\n, \\t, and color codes like §Y, §G, §H, §!, etc. Preserve all $\{...\} or {0} placeholders exactly as they are without translating them. Do not output anything else except the exact translated text. DO NOT add quotes or markdown blocks.\n\nText to translate:\n${text}` }]
                    }],
                    generationConfig: { temperature: 0.1 }
                };
                const res = await axios.post(url, body, {
                    headers: { 'Content-Type': 'application/json' },
                    timeout: 45000
                });
                
                const candidates = res.data?.candidates;
                if (candidates && candidates.length > 0 && candidates[0].content?.parts?.length > 0) {
                    let translated = candidates[0].content.parts[0].text;
                    return translated.trim();
                }
                throw new Error('GEMINI_INVALID_RESPONSE');
            } catch (err) {
                const msg = err.response?.data?.error?.message || err.message;
                
                // Rate limit handling (Wait and Retry)
                if (err.response?.status === 429 || msg.includes('Quota') || msg.includes('Too Many Requests')) {
                    // If the limit is literally 0, the account/region has no free tier for this specific model. 
                    // Do not sleep, just skip to the next model instantly.
                    if (msg.includes('limit: 0')) {
                        console.log(`[TRANSLATE] Gemini model ${model} has 0 free quota. Skipping to next...`);
                        break; // break the while-loop, advance to the next model in the for-loop
                    }

                    let waitTime = 60000; // Default 1 minute
                    const timeMatch = msg.match(/retry in ([\d\.]+)s/);
                    if (timeMatch) waitTime = Math.ceil(parseFloat(timeMatch[1])) * 1000 + 2000; // Add 2s padding
                    
                    console.log(`[TRANSLATE] Gemini rate limit! Sleeping for ${Math.round(waitTime/1000)}s...`);
                    await new Promise(r => setTimeout(r, waitTime));
                    retries++;
                    continue; // Try the exact same model again
                }

                // If the error is about model not found, try the next one
                lastErr = msg;
                if (msg.includes('not found') || msg.includes('not supported') || err.response?.status === 404) {
                    break; // break the while-loop, advance to the next model in the for-loop
                }
                
                throw new Error(`GEMINI_FAIL: ${msg}`);
            }
        }
    }
    throw new Error(`GEMINI_FAIL: Exhausted models or retries. Last error: ${lastErr}`);
}

async function tryEngineWithTimeout(engineFn, timeoutMs = 4000) {
    let timeoutId;
    const timeoutPromise = new Promise((_, reject) => {
        timeoutId = setTimeout(() => reject(new Error('TIMEOUT')), timeoutMs);
    });
    try {
        const result = await Promise.race([engineFn(), timeoutPromise]);
        clearTimeout(timeoutId);
        return result;
    } catch (err) {
        clearTimeout(timeoutId);
        throw err;
    }
}

async function translateText(originalValue, key, onKey, selectedEngine = 'auto', apiKey = '', cache = {}) {
    const match = originalValue.match(/^"(.*)"$|^'(.*)'$/);
    if (!match) return { text: originalValue, engine: null };
    const textToTranslate = match[1] || match[2] || '';
    if (!textToTranslate.trim()) return { text: originalValue, engine: null };

    // COPY MODE: no translation, paste English as-is
    if (selectedEngine === 'copy') {
        return { text: originalValue, engine: 'copy', isNew: false };
    }

    // 1. Exact Glossary Match
    if (customDict[textToTranslate]) {
        return { text: `"${customDict[textToTranslate]}"`, engine: 'dict' };
    }

    const { shieldedText, placeholders } = shieldTags(textToTranslate);

    // 2. Translation Memory Cache Bypass
    if (cache[shieldedText]) {
        const unshielded = unshieldTags(cache[shieldedText], placeholders);
        return { text: `"${unshielded}"`, engine: 'cache', isNew: false };
    }

    // If after shielding there's no real text left — skip translation
    const strippedText = shieldedText.replace(/\{\d+\}/g, '').trim();
    if (!strippedText) return { text: originalValue, engine: null };

    // 1. Definition of all available engines
    const allEngines = [
        { name: 'google',     fn: () => translateGoogle(shieldedText) },
        { name: 'duckduckgo', fn: () => translateDuckDuckGo(shieldedText) },
        { name: 'mymemory',   fn: () => translateMyMemory(shieldedText) },
        { name: 'deepl',      fn: () => translateDeepL(shieldedText) },
        { name: 'simplytranslate', fn: () => translateSimply(shieldedText) },
        { name: 'lingva',     fn: () => translateLingva(shieldedText) },
        { name: 'libre',      fn: () => translateLibre(shieldedText) },
        { name: 'argos',      fn: () => translateArgos(shieldedText) },
        { name: 'tencent',    fn: () => translateTencent(shieldedText) },
        { name: 'huggingface',fn: () => translateHuggingFace(shieldedText) },
        { name: 'apertium',   fn: () => translateApertium(shieldedText) },
        { name: 'yandex',     fn: () => translateYandex(shieldedText) }
    ];

    let engines = [];
    const hasValidKey = apiKey && apiKey.length > 10;
    const geminiEngine = { name: 'gemini', fn: () => translateGemini(shieldedText, apiKey) };

    if (selectedEngine === 'gemini' && hasValidKey) {
        engines = [geminiEngine];
    } else if (selectedEngine === 'auto') {
        engines = [...allEngines];
        if (hasValidKey) {
            // If a key is provided, insert Gemini at the VERY END of the cascade
            engines.push(geminiEngine);
        }
    } else {
        engines = allEngines.filter(e => e.name === selectedEngine);
        if (engines.length === 0) {
            // Fallback to DuckDuckGo if selected engine is not found
            engines = [{ name: 'duckduckgo', fn: () => translateDuckDuckGo(shieldedText) }];
        }
    }

    // Calculate dynamic timeout: 5s base + 2s per 500 characters
    const dynamicTimeout = Math.max(5000, Math.ceil(shieldedText.length / 500) * 2000);

    for (const eng of engines) {
        if (onKey) onKey(key, 'trying', eng.name);
        try {
            // Gemini needs a much longer window because it's a "heavy" model
            const timeout = eng.name === 'gemini' ? 60000 : dynamicTimeout;
            const translated = await tryEngineWithTimeout(eng.fn, timeout);
            
            // SECURITY: Reject "translations" that are actually links or garbage (e.g. linux.do link)
            if (!translated || typeof translated !== 'string' || translated.startsWith('http') || translated.length < 1) {
                throw new Error('INVALID_RESULT');
            }

            // Signal that this was a fresh translation (to be saved by caller)
            const unshielded = unshieldTags(translated, placeholders);
            return { text: `"${unshielded}"`, engine: eng.name, isNew: true, shieldedText, translated };
        } catch (err) {
            const errMsg = err.message || 'unknown error';
            if (onKey) onKey(key, 'failed', eng.name, errMsg);
        }
    }

    throw new Error('ALL_ENGINES_FAILED');
}

function parseKeys(text) {
    const cleanText = text.replace(/^\ufeff/, '');
    const lines = cleanText.split(/\r?\n/);
    const result = [];
    for (const line of lines) {
        // Correct Paradox/HOI4 format: "  key:0 "value"" or "  key: "value""
        // One colon, optional version number immediately after it.
        const match = line.match(/^(\s+)([\w.-]+):(\d+)?\s*(.*)/);
        if (match) {
            // match[2] = key name, match[3] = version (optional), match[4] = value
            result.push({ type: 'key', key: match[2], line, indent: match[1], value: match[4] });
        } else if (line.trim().startsWith('l_')) {
            result.push({ type: 'header', line });
        } else if (line.trim().startsWith('#')) {
            result.push({ type: 'comment', line });
        } else {
            result.push({ type: 'other', line });
        }
    }
    return result;
}

/**
 * Merges English parsed content into Russian content.
 * @param {string} enContent - English file text
 * @param {string} ruContent - Russian file text
 * @param {Function} onKey - callback(key, status, engine) for each translated key
 * @returns {{ content: string, addedCount: number, newTranslations: object }}
 */
async function mergeContents(enContent, ruContent, onKey, selectedEngine = 'auto', apiKey = '', initialCache = {}) {
    const enLines = parseKeys(enContent);
    const ruLines = [...parseKeys(ruContent)];
    const ruKeysMap = new Map();
    ruLines.forEach((item, idx) => { if (item.type === 'key') ruKeysMap.set(item.key, idx); });

    const jobCache = { ...initialCache };
    const newTranslations = {};
    const addedKeys = [];

    // 1. Identify missing keys
    const missingItems = [];
    for (let i = 0; i < enLines.length; i++) {
        const item = enLines[i];
        if (item.type === 'key' && !ruKeysMap.has(item.key)) {
            missingItems.push(item);
        }
    }

    // 2. Translate concurrently (Higher concurrency for copy mode)
    const IS_COPY = selectedEngine === 'copy';
    const CONCURRENCY_LIMIT = IS_COPY ? 50 : 3;
    let currentIndex = 0;

    const translateWorker = async () => {
        while (currentIndex < missingItems.length) {
            const idx = currentIndex++;
            const item = missingItems[idx];
            
            if (onKey) onKey(item.key, 'trying', 'start');
            try {
                const result = await translateText(item.value, item.key, onKey, selectedEngine, apiKey, jobCache);
                item.translatedLine = `${item.indent}${item.key}: ${result.text}`;
                item.engine = result.engine;
                
                if (result.isNew) {
                    jobCache[result.shieldedText] = result.translated;
                    newTranslations[result.shieldedText] = result.translated;
                }
                
                if (onKey) onKey(item.key, 'ok', result.engine);
                
                // Sleep to avoid rate limits, unless it was a fast local hit or copy
                if (result.engine !== 'cache' && result.engine !== 'dict' && result.engine !== 'copy') {
                    await sleep(1000);
                }
            } catch (e) {
                item.translatedLine = `${item.indent}${item.key}: ${item.value}`;
                const reason = e.message || 'error';
                if (onKey) onKey(item.key, 'fail', reason);
                await sleep(2000); // Cool down after failure
            }
        }
    };

    const workers = Array.from({ length: CONCURRENCY_LIMIT }, () => translateWorker());
    await Promise.all(workers);

    // 3. Assemble final RU content sequentially
    for (let i = 0; i < enLines.length; i++) {
        const item = enLines[i];
        if (item.type !== 'key' || !item.translatedLine) continue;

        item.line = item.translatedLine; // Swap original line with translated
        
        // Find where to insert
        let insertAfterKey = null;
        for (let j = i - 1; j >= 0; j--) {
            const prev = enLines[j];
            if (prev.type === 'key' && ruKeysMap.has(prev.key)) {
                insertAfterKey = prev.key;
                break;
            }
        }

        if (insertAfterKey) {
            const ruIdx = ruLines.findIndex(it => it.type === 'key' && it.key === insertAfterKey);
            ruLines.splice(ruIdx + 1, 0, { ...item });
        } else {
            const headerIdx = ruLines.findIndex(it => it.type === 'header');
            if (headerIdx !== -1) ruLines.splice(headerIdx + 1, 0, { ...item });
            else ruLines.push({ ...item });
        }

        // Rebuild map for next insertions
        ruKeysMap.clear();
        ruLines.forEach((it, idx) => { if (it.type === 'key') ruKeysMap.set(it.key, idx); });
        addedKeys.push(item.key);
    }

    const content = '\ufeff' + ruLines.map(it => it.line).join('\n');
    return { content, addedCount: addedKeys.length, newTranslations };
}

/**
 * Creates a new Russian file content from an English one.
 */
async function createRuFromEn(enContent, onKey, selectedEngine = 'auto', apiKey = '', initialCache = {}) {
    const ruContent = 'l_russian:\n';
    return mergeContents(enContent, ruContent, onKey, selectedEngine, apiKey, initialCache);
}

module.exports = { mergeContents, createRuFromEn, parseKeys };
