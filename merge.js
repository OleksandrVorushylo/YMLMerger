const fs = require('fs');
const path = require('path');
const { mergeContents } = require('./merger-core');

const EN_DIR = path.join(__dirname, 'en');
const RU_DIR = path.join(__dirname, 'ru');

const GREEN = '\x1b[32m';
const YELLOW = '\x1b[33m';
const GRAY = '\x1b[90m';
const RESET = '\x1b[0m';
const BOLD = '\x1b[1m';
const BLUE = '\x1b[34m';

async function mergeFiles(enFile, ruFile) {
    const enContent = fs.readFileSync(enFile, 'utf8');
    const ruContent = fs.readFileSync(ruFile, 'utf8');

    const onKey = (key, status, engine) => {
        const fallback = engine === 'mymemory' ? ` ${YELLOW}(MyMemory)${RESET}` : '';
        if (status === 'ok') {
            process.stdout.write(`${GRAY}Перевод [${key}]...${RESET}${fallback} ${GREEN}OK${RESET}\n`);
        } else {
            process.stdout.write(`${GRAY}Перевод [${key}]...${RESET} ${YELLOW}FAIL${RESET}\n`);
        }
    };

    const { content, addedCount } = await mergeContents(enContent, ruContent, onKey);

    if (addedCount > 0) {
        fs.writeFileSync(ruFile, content, 'utf8');
        console.log(`${GREEN}✔${RESET} ${BOLD}${path.basename(ruFile)}${RESET}: добавлено ${GREEN}${addedCount}${RESET} ключей`);
    } else {
        console.log(`${GRAY}• ${path.basename(ruFile)}: без изменений${RESET}`);
    }
    return addedCount;
}

async function main() {
    console.log(`${BLUE}${BOLD}YML Merger & Translator CLI${RESET}\n---------------------------`);
    if (!fs.existsSync(EN_DIR) || !fs.existsSync(RU_DIR)) {
        console.error(`${YELLOW}[!] Папки en или ru не найдены${RESET}`);
        return;
    }

    const enFiles = fs.readdirSync(EN_DIR).filter(f => f.endsWith('.yml'));
    let totalAdded = 0, filesEdited = 0;

    for (const enFileName of enFiles) {
        const ruFileName = enFileName.replace('l_english', 'l_russian');
        const enPath = path.join(EN_DIR, enFileName);
        const ruPath = path.join(RU_DIR, ruFileName);

        if (fs.existsSync(ruPath)) {
            const count = await mergeFiles(enPath, ruPath);
            if (count > 0) { totalAdded += count; filesEdited++; }
        }
    }

    console.log(`\n${BOLD}Готово!${RESET}`);
    console.log(`Изменено файлов: ${filesEdited}`);
    console.log(`Добавлено ключей: ${totalAdded}`);
}

main();
