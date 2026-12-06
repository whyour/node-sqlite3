'use strict';

// A deliberately small tar-stream adapter for our installers. Only regular
// files and directories may reach the filesystem; links are never followed.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const zlib = require('zlib');
const { Readable, Duplex, Transform } = require('stream');
const { pipeline } = require('stream/promises');
const tar = require('tar-stream');

const defaults = {
    maxArchiveBytes: 512 * 1024 * 1024,
    maxExpandedBytes: 512 * 1024 * 1024,
    maxEntryBytes: 256 * 1024 * 1024,
    maxEntries: 20000
};

function byteLimit(limit, description) {
    let size = 0;
    return new Transform({
        transform(chunk, encoding, callback) {
            size += chunk.length;
            callback(size > limit ? new Error(description + ' exceeds size limit') : null,
                chunk);
        }
    });
}

function archivePath(name, strip = 0) {
    if (typeof name !== 'string' || !name || name.length > 4096 ||
        /[\\:\0]/.test(name) || name.startsWith('/')) {
        throw new Error('Unsafe archive path: ' + String(name));
    }
    const parts = name.split('/').filter(part => part && part !== '.');
    if (parts.some(part => part === '..' || /[. ]$/.test(part) ||
        /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(part))) {
        throw new Error('Unsafe archive path: ' + name);
    }
    if (!Number.isSafeInteger(strip) || strip < 0) throw new Error('Invalid strip count');
    return parts.slice(strip).join('/');
}

async function drain(stream) {
    for await (const chunk of stream) { void chunk; }
}

async function readEntries(input, visitor, options = {}) {
    const limits = { ...defaults, ...options };
    for (const key of Object.keys(defaults)) {
        if (!Number.isSafeInteger(limits[key]) || limits[key] <= 0) {
            throw new Error('Invalid archive limit: ' + key);
        }
    }
    if (Buffer.isBuffer(input)) input = Readable.from([input]);
    const iterator = input[Symbol.asyncIterator]();
    let first = Buffer.alloc(0);
    // Sniff only gzip. Unsupported compression goes through the tar parser and
    // rejects as an ordinary error, without invoking optional native codecs.
    try {
        while (first.length < 2) {
            const item = await iterator.next();
            if (item.done) throw new Error('Truncated archive');
            first = Buffer.concat([first, item.value]);
        }
        const source = Readable.from((async function*() {
            yield first;
            for (;;) {
                const item = await iterator.next();
                if (item.done) return;
                yield item.value;
            }
        })());
        const parser = tar.extract();
        let entries = 0;
        parser.on('entry', (header, stream, next) => {
            (async () => {
                if (++entries > limits.maxEntries) throw new Error('Archive has too many entries');
                if (!Number.isSafeInteger(header.size) || header.size < 0 ||
                    header.size > limits.maxEntryBytes) throw new Error('Invalid archive entry size');
                if (!options.filter || options.filter(header.name, header)) {
                    archivePath(header.name);
                    await visitor(header, stream);
                }
                await drain(stream);
            })().then(() => next(), error => parser.destroy(error));
        });
        const stages = [source, byteLimit(limits.maxArchiveBytes, 'Compressed archive')];
        if (first[0] === 0x1f && first[1] === 0x8b) stages.push(zlib.createGunzip());
        stages.push(byteLimit(limits.maxExpandedBytes, 'Expanded archive'), parser);
        await pipeline(...stages);
    } finally {
        if (iterator.return) await iterator.return();
    }
}

async function directory(root, relative) {
    let current = root;
    for (const part of relative.split('/').filter(Boolean)) {
        current = path.join(current, part);
        try { await fs.promises.mkdir(current, { mode: 0o755 }); }
        catch (error) { if (error.code !== 'EEXIST') throw error; }
        const stat = await fs.promises.lstat(current);
        if (!stat.isDirectory() || stat.isSymbolicLink()) {
            throw new Error('Archive destination is not a real directory: ' + current);
        }
    }
}

function extract(options = {}) {
    if (options.sync) throw new Error('Synchronous archive extraction is not supported');
    const consume = async input => {
        const requestedRoot = path.resolve(options.cwd || '.');
        await fs.promises.mkdir(requestedRoot, { recursive: true });
        if ((await fs.promises.lstat(requestedRoot)).isSymbolicLink()) {
            throw new Error('Archive destination must not be a symbolic link');
        }
        const destinationRoot = await fs.promises.realpath(requestedRoot);
        const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sqlite3-archive-'));
        const names = new Set();
        const extracted = [];
        try {
            await readEntries(input, async (header, stream) => {
                // readEntries discards filtered Docker filesystem entries.
                // No discarded entry is materialized or used as a link target.
                if (!['file', 'directory'].includes(header.type) || header.linkname) {
                    throw new Error('Unsupported archive entry type: ' + header.type);
                }
                const relative = archivePath(header.name, options.strip || 0);
                if (!relative) return;
                if (options.onentry) options.onentry({ ...header, path: header.name });
                if (header.type === 'directory') {
                    if (header.size) throw new Error('Directory entry has a body');
                    await directory(root, relative);
                    extracted.push({ relative, directory: true });
                    return;
                }
                // Case folding prevents collisions on Windows and default macOS.
                const key = relative.normalize('NFC').toLowerCase();
                if (names.has(key)) throw new Error('Duplicate archive file: ' + relative);
                names.add(key);
                await directory(root, path.posix.dirname(relative) === '.' ? '' : path.posix.dirname(relative));
                const destination = path.join(root, relative);
                try {
                    const stat = await fs.promises.lstat(destination);
                    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Unsafe archive destination');
                } catch (error) { if (error.code !== 'ENOENT') throw error; }
                const temporary = destination + '.' + crypto.randomUUID() + '.tmp';
                try {
                    await pipeline(stream, fs.createWriteStream(temporary, { flags: 'wx', mode: 0o600 }));
                    await fs.promises.chmod(temporary, (header.mode & 0o777) || 0o644);
                    // Replace the directory entry, never open an existing link.
                    await fs.promises.rename(temporary, destination);
                    extracted.push({ relative, mode: (header.mode & 0o777) || 0o644 });
                } finally {
                    await fs.promises.rm(temporary, { force: true });
                }
            }, options);
            // Do not expose any files from a malformed/truncated archive. Parsing
            // and validation finish in a private directory before installation.
            for (const entry of extracted) {
                if (entry.directory) {
                    await directory(destinationRoot, entry.relative);
                    continue;
                }
                const parent = path.posix.dirname(entry.relative);
                await directory(destinationRoot, parent === '.' ? '' : parent);
                const destination = path.join(destinationRoot, entry.relative);
                try {
                    const stat = await fs.promises.lstat(destination);
                    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Unsafe archive destination');
                } catch (error) { if (error.code !== 'ENOENT') throw error; }
                const temporary = destination + '.' + crypto.randomUUID() + '.tmp';
                try {
                    await fs.promises.copyFile(path.join(root, entry.relative), temporary, fs.constants.COPYFILE_EXCL);
                    await fs.promises.chmod(temporary, entry.mode);
                    await fs.promises.rename(temporary, destination);
                } finally {
                    await fs.promises.rm(temporary, { force: true });
                }
            }
        } finally {
            await fs.promises.rm(root, { recursive: true, force: true });
        }
    };
    if (options.file) return consume(fs.createReadStream(options.file));
    return Duplex.from(consume);
}

function create(options, files, callback) {
    const operation = (async () => {
        const pack = tar.pack();
        const stages = [pack];
        if (options.gzip) stages.push(zlib.createGzip());
        stages.push(fs.createWriteStream(options.file));
        const output = pipeline(...stages);
        const write = (async () => {
            try {
                for (const name of files) {
                    // node-pre-gyp supplies native filesystem paths on Windows.
                    const archiveName = name.split(path.sep).join('/');
                    archivePath(archiveName);
                    if (options.filter && !options.filter(name)) continue;
                    const filename = path.resolve(options.cwd || '.', name);
                    const stat = await fs.promises.lstat(filename);
                    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Can only pack regular files');
                    const entry = pack.entry({ name: archiveName, size: stat.size, type: 'file',
                        mode: stat.mode & 0o777, mtime: stat.mtime });
                    await pipeline(fs.createReadStream(filename), entry);
                }
                pack.finalize();
            } catch (error) { pack.destroy(error); throw error; }
        })();
        await Promise.all([output, write]);
    })();
    if (callback) operation.then(() => callback(), callback);
    return operation;
}

module.exports = { extract, create, readEntries, archivePath };
