'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const tar = require('tar-stream');
const archive = require('../tools/archive');

async function fixture(entries, gzip = false) {
    const pack = tar.pack();
    const chunks = [];
    const reading = (async () => {
        for await (const chunk of pack) chunks.push(chunk);
    })();
    for (const entry of entries) {
        const content = entry.content || '';
        await new Promise((resolve, reject) => pack.entry({
            name: entry.name, type: entry.type || 'file',
            linkname: entry.linkname, size: Buffer.byteLength(content),
            pax: entry.pax
        }, content, error => error ? reject(error) : resolve()));
    }
    pack.finalize();
    await reading;
    const result = Buffer.concat(chunks);
    return gzip ? zlib.gzipSync(result) : result;
}

describe('bounded archive extraction', function() {
    let root;
    let output;
    beforeEach(function() {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite3-archive-test-'));
        output = path.join(root, 'output');
    });
    afterEach(function() { fs.rmSync(root, { recursive: true, force: true }); });

    async function unpack(buffer, options = {}) {
        return pipeline(Readable.from([buffer]), archive.extract({ cwd: output, ...options }));
    }

    it('waits for gzip extraction and supports filtering and stripping', async function() {
        const data = await fixture([
            { name: 'node/include/node/node.h', content: 'header' },
            { name: 'node/README', content: 'skip' }
        ], true);
        const file = path.join(root, 'headers.tar.gz');
        fs.writeFileSync(file, data);
        await archive.extract({ file, cwd: output, strip: 1, filter: name => name.endsWith('.h') });
        assert.strictEqual(fs.readFileSync(path.join(output, 'include/node/node.h'), 'utf8'), 'header');
        assert(!fs.existsSync(path.join(output, 'README')));
    });

    it('handles a gzip header split across input chunks', async function() {
        const data = await fixture([{ name: 'file', content: 'hello' }], true);
        await pipeline(Readable.from([data.subarray(0, 1), data.subarray(1)]),
            archive.extract({ cwd: output }));
        assert.strictEqual(fs.readFileSync(path.join(output, 'file'), 'utf8'), 'hello');
    });

    for (const name of ['../escape', 'base/../../escape', '/escape', 'C:/escape',
        'C:escape', '..\\escape', 'base/file:stream', 'base/.. /escape', 'base/CON.txt']) {
        it('rejects unsafe effective path ' + JSON.stringify(name), async function() {
            await assert.rejects(unpack(await fixture([{ name, content: 'unsafe' }])));
            assert(!fs.existsSync(path.join(root, 'escape')));
        });
    }

    it('validates PAX path overrides', async function() {
        await assert.rejects(unpack(await fixture([
            { name: 'safe', content: 'unsafe', pax: { path: '../escape' } }
        ])), /Unsafe archive path/);
    });

    for (const type of ['symlink', 'link']) {
        it('rejects ' + type + ' entries without exposing preceding files', async function() {
            await assert.rejects(unpack(await fixture([
                { name: 'safe', content: 'not committed' },
                { name: 'escape', type, linkname: '../outside' }
            ])), /Unsupported archive entry type/);
            assert(!fs.existsSync(path.join(output, 'safe')));
        });
    }

    it('rejects a file with a PAX link target', async function() {
        await assert.rejects(unpack(await fixture([
            { name: 'safe', content: 'unsafe', pax: { linkpath: '../escape' } }
        ])), /Unsupported archive entry type/);
    });

    it('does not follow a pre-existing destination directory symlink', async function() {
        fs.mkdirSync(output);
        fs.mkdirSync(path.join(root, 'outside'));
        fs.symlinkSync(path.join(root, 'outside'), path.join(output, 'linked'), 'junction');
        await assert.rejects(unpack(await fixture([{ name: 'linked/file', content: 'unsafe' }])));
        assert(!fs.existsSync(path.join(root, 'outside/file')));
    });

    it('does not overwrite a pre-existing destination file symlink', async function() {
        if (process.platform === 'win32') this.skip();
        fs.mkdirSync(output);
        fs.writeFileSync(path.join(root, 'outside'), 'original');
        fs.symlinkSync(path.join(root, 'outside'), path.join(output, 'file'));
        await assert.rejects(unpack(await fixture([{ name: 'file', content: 'unsafe' }])));
        assert.strictEqual(fs.readFileSync(path.join(root, 'outside'), 'utf8'), 'original');
    });

    it('rejects case-insensitive duplicate files', async function() {
        await assert.rejects(unpack(await fixture([
            { name: 'File', content: 'a' }, { name: 'file', content: 'b' }
        ])), /Duplicate archive file/);
        assert(!fs.existsSync(path.join(output, 'File')));
    });

    it('bounds entry size, total expanded bytes, compressed bytes and entry count', async function() {
        const data = await fixture([{ name: 'file', content: 'x'.repeat(4096) }], true);
        await assert.rejects(unpack(data, { maxEntryBytes: 1024 }), /entry size/);
        await assert.rejects(unpack(data, { maxExpandedBytes: 1024 }), /Expanded archive/);
        await assert.rejects(unpack(data, { maxArchiveBytes: 10 }), /Compressed archive/);
        const two = await fixture([{ name: 'one' }, { name: 'two' }]);
        await assert.rejects(unpack(two, { maxEntries: 1 }), /too many entries/);
    });

    it('rejects truncated data without committing a partial file', async function() {
        const data = await fixture([{ name: 'file', content: 'x'.repeat(1024) }]);
        await assert.rejects(unpack(data.subarray(0, 600)));
        assert(!fs.existsSync(path.join(output, 'file')));
    });

    it('rejects unsupported zstd input as a catchable error', async function() {
        await assert.rejects(unpack(Buffer.from([0x28, 0xb5, 0x2f, 0xfd])));
    });

    it('can skip links while selecting regular build artifacts', async function() {
        await unpack(await fixture([
            { name: 'root/link', type: 'symlink', linkname: '/outside' },
            { name: 'root/usr/share/example/aux.txt', content: 'ignored Linux-only filename' },
            { name: 'root/build/stage/prebuild.tar.gz', content: 'artifact' }
        ]), { strip: 3, filter: name => name.endsWith('.tar.gz') });
        assert.strictEqual(fs.readFileSync(path.join(output, 'prebuild.tar.gz'), 'utf8'), 'artifact');
    });

    it('round-trips packaged binaries through the callback API', async function() {
        const input = path.join(root, 'input');
        fs.mkdirSync(path.join(input, 'base'), { recursive: true });
        fs.writeFileSync(path.join(input, 'base', 'binary.node'), 'binary');
        const file = path.join(root, 'binary.tar.gz');
        await new Promise((resolve, reject) => archive.create({ file, cwd: input, gzip: true },
            [path.join('base', 'binary.node')], error => error ? reject(error) : resolve()));
        await archive.extract({ file, cwd: output });
        assert.strictEqual(fs.readFileSync(path.join(output, 'base', 'binary.node'), 'utf8'), 'binary');
    });
});
