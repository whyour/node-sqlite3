'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const [asset, version] = process.argv.slice(2);
if (!asset || !version) {
    throw new Error('Usage: node verify-release-package.js <asset> <version>');
}

const packageRoot = path.dirname(require.resolve('@whyour/sqlite3/package.json', {
    paths: [process.cwd()]
}));
const metadata = require(path.join(packageRoot, 'package.json'));
assert.strictEqual(metadata.version, version);
assert.ok(asset.startsWith('napi-v6-' + process.platform + '-' + process.arch + '-'),
    'asset does not match the runtime platform and architecture: ' + asset);

if (asset.includes('-musl-armv6')) {
    assert.strictEqual(fs.readFileSync('/etc/apk/arch', 'utf8').trim(), 'armhf');
} else if (asset.includes('-musl-armv7')) {
    assert.strictEqual(fs.readFileSync('/etc/apk/arch', 'utf8').trim(), 'armv7');
}

const binary = path.join(packageRoot, 'lib', 'binding',
    'napi-v6-' + process.platform + '-' + process.arch, 'node_sqlite3.node');
assert.ok(fs.existsSync(binary), 'prebuilt binary was not installed: ' + binary);

function hash(data) {
    return crypto.createHash('sha256').update(data).digest('hex');
}

async function releaseBinary() {
    const url = 'https://github.com/whyour/node-sqlite3/releases/download/v' +
        version + '/' + asset;
    const response = await fetch(url, { signal: AbortSignal.timeout(120000) });
    assert.ok(response.ok, 'release download failed: HTTP ' + response.status);
    const archive = Buffer.from(await response.arrayBuffer());
    const { readEntries } = require(path.join(packageRoot, 'tools/archive'));
    const binaries = [];
    await readEntries(archive, async (header, stream) => {
        if (header.type !== 'file' || header.linkname ||
            !header.name.endsWith('/node_sqlite3.node')) return;
        const chunks = [];
        for await (const chunk of stream) chunks.push(chunk);
        binaries.push(Buffer.concat(chunks));
    });
    assert.strictEqual(binaries.length, 1, 'expected one binary in ' + asset);
    return binaries[0];
}

async function smokeTest() {
    const sqlite3 = require(packageRoot);
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite3-release-'));
    const filename = path.join(directory, 'smoke.db');
    let db;
    try {
        db = await new Promise(function(resolve, reject) {
            const database = new sqlite3.Database(filename, function(error) {
                if (error) reject(error);
                else resolve(database);
            });
        });
        const run = (sql, params) => new Promise((resolve, reject) => {
            db.run(sql, params || [], error => error ? reject(error) : resolve());
        });
        const get = sql => new Promise((resolve, reject) => {
            db.get(sql, (error, row) => error ? reject(error) : resolve(row));
        });
        await run('PRAGMA journal_mode=WAL');
        await run('CREATE TABLE smoke (value INTEGER NOT NULL)');
        await run('INSERT INTO smoke VALUES (?)', [42]);
        assert.strictEqual((await get('SELECT value FROM smoke')).value, 42);
        assert.strictEqual((await get('PRAGMA integrity_check')).integrity_check, 'ok');
    } finally {
        if (db) {
            await new Promise((resolve, reject) => db.close(error =>
                error ? reject(error) : resolve()));
        }
        fs.rmSync(directory, { recursive: true, force: true });
    }
}

(async function() {
    await smokeTest();
    console.log('SQLite read/write PASS on ' + process.platform + '/' + process.arch);
    const expected = hash(await releaseBinary());
    const actual = hash(fs.readFileSync(binary));
    assert.strictEqual(actual, expected,
        'installed binary differs from the GitHub release asset ' + asset);
    console.log('PASS ' + asset + ' on ' + process.platform + '/' + process.arch +
        ' (' + process.version + '), sha256=' + actual);
})().catch(function(error) {
    console.error(error);
    process.exitCode = 1;
});
