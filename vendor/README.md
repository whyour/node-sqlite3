# Patched installation toolchain

This directory contains the runtime files from `@mapbox/node-pre-gyp@2.0.3`
and `node-gyp@12.4.0`. Each `UPSTREAM.json` records the npm archive's original
version, SHA-1 and SHA-512 integrity; upstream licenses are retained.
These are internal runtime files, not independently installed npm packages.
Their runtime dependencies are declared in the root package.json and locked
by the root npm/Yarn lockfiles.

The versions are retained because the newer node-gyp requires Node 22 and
still depends on tar 7. Replacing tar 7 with tar 8 through an override is not
compatible: tar 8 requires Node 22 and changes the stream and synchronous APIs.
This package must continue to install and build on Node 20.18.1 and ARMv6.

## Local patches

- All tar imports in the two tools use `tools/archive.js`. It supports only
  the async file/stream extraction and regular-file creation operations used
  by these tools. No tar 7 code or dependency is retained.
- HTTP prebuild installation waits for the extraction pipeline to finish,
  including all filesystem writes, before testing/loading the binary.
- Source compilation always dispatches to the local patched node-gyp. It does
  not honor `npm_config_node_gyp`, search npm's own node-gyp, or execute a
  node-gyp/nw-gyp from PATH. Node headers, Python/Visual Studio discovery,
  checksum verification, target/architecture flags and proxy behavior remain
  implemented by upstream node-gyp. Legacy external nw-gyp dispatch is not
  supported by this bundled toolchain.
- node-gyp's nopt 9 dependency is named `node-gyp-nopt` to preserve node-pre-gyp's
  separate nopt 8 API. Its HTTP client uses patched undici 6.29.1 or newer.
- SQLite source extraction and release verification also use the same archive
  adapter; synchronous tar extraction is no longer used.

## Archive policy

The adapter uses tar-stream 3.3+ and Node's gzip decoder. Archives are parsed
and extracted in a private temporary directory before files are installed.
Only selected regular files and directories may be installed; symbolic links,
hardlinks, special files, absolute/traversal paths, Windows drive/ADS/reserved
paths, duplicate files and symlink destinations are rejected. Existing regular
files are replaced through temporary files rather than opened through links.
Do not extract into a destination concurrently writable by an untrusted actor.

Defaults: 512 MiB input, 512 MiB expanded stream, 256 MiB per entry and 20,000
entries. These cover the prebuilds, SQLite source and official Node headers.
`tools/extract-tar.js` explicitly allows larger trusted Docker filesystem
exports and filters them to staged prebuild archives; discarded filesystem
links are never materialized. Unsupported compression is rejected as a normal
error. All temporary extraction directories are removed on success or error.

## Updating

1. Download the intended upstream npm archives with scripts disabled; verify
   their registry integrity and preserve the licenses and UPSTREAM metadata.
2. Copy only upstream runtime files, then reapply the patches above. Do not
   restore a `tar` dependency or external compiler discovery.
3. Update both vendored dependency declarations and the root declarations;
   keep nopt major versions separate. Refresh both lockfiles and run a
   production dependency audit.
4. Run the archive regressions and full suite on Node 20.18.1. Test a packed
   package in an empty project: prebuild download, unavailable-prebuild source
   fallback, fresh Node header download/checksum validation, SQLite source
   extraction, packaging and database I/O. Include Linux musl ARMv6/ARMv7 and
   Windows/macOS when those runners are available.

No native SQLite or N-API source changes are part of this toolchain patch.
