'use strict';

var assert = require('assert');
var path = require('path');
var fs = require('fs');
var os = require('os');

var packageJson = require('../package.json');
var installer = require('../tools/install-prebuild');
var installArgs = installer.installArgs;
var versioning = require('../vendor/node-pre-gyp/lib/util/versioning');

describe('package lifecycle scripts', function() {
    it('does not dispatch to an injected external node-gyp', async function() {
        var directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite3-compiler-test-'));
        var injected = path.join(directory, 'node-gyp.js');
        fs.writeFileSync(injected, 'throw new Error("external compiler invoked");\n');
        var previous = process.env.npm_config_node_gyp;
        process.env.npm_config_node_gyp = injected;
        try {
            var compile = require('../vendor/node-pre-gyp/lib/util/compile');
            await new Promise(function(resolve, reject) {
                compile.run_gyp(['--version'], {}, error => error ? reject(error) : resolve());
            });
        } finally {
            if (previous === undefined) delete process.env.npm_config_node_gyp;
            else process.env.npm_config_node_gyp = previous;
            fs.rmSync(directory, { recursive: true, force: true });
        }
    });

    it('uses the bundled patched installer and compiler', function() {
        ['build', 'build:debug', 'pack'].forEach(function(script) {
            assert.match(packageJson.scripts[script], /^node vendor\/node-pre-gyp\/bin\/node-pre-gyp(?:\s|$)/);
            assert.equal(
                packageJson.scripts[script].includes('node_modules/'),
                false,
                script + ' must not assume a hoisted node_modules layout'
            );
        });

        assert.equal(packageJson.dependencies['@mapbox/node-pre-gyp'], undefined);
        assert.equal(packageJson.dependencies.tar, undefined);
        assert.equal(packageJson.optionalDependencies, undefined);
        assert.ok(packageJson.files.includes('vendor/'));
        assert.ok(packageJson.files.includes('tools/archive.js'));

        var nodePreGypPackage = require.resolve('../vendor/node-pre-gyp/package.json');
        var nodePreGyp = require(nodePreGypPackage);
        assert.equal(nodePreGyp.bin, './bin/node-pre-gyp');
        assert.ok(path.isAbsolute(nodePreGypPackage));
        assert.equal(packageJson.scripts.install, 'node tools/install-prebuild.js');
        assert.ok(packageJson.files.includes('tools/install-prebuild.js'));
    });

    it('selects distinct musl ARM prebuilds and keeps other platforms unchanged', function() {
        assert.equal(installer.muslArmVersion(6, function() {
            return 'armv7';
        }), 6);
        assert.equal(installer.muslArmVersion(7, function() {
            return 'armhf';
        }), 7);
        assert.equal(installer.muslArmVersion(NaN, function() {
            return 'armhf';
        }), 6);
        assert.equal(installer.muslArmVersion(NaN, function() {
            return 'armv7';
        }), 7);
        assert.ok(Number.isNaN(installer.muslArmVersion(NaN, function() {
            return 'unknown';
        })));
        assert.deepEqual(installArgs('linux', 'arm', 'musl', 6), [
            'install', '--fallback-to-build', '--target_libc=musl-armv6'
        ]);
        assert.deepEqual(installArgs('linux', 'arm', 'musl', 7), [
            'install', '--fallback-to-build', '--target_libc=musl-armv7'
        ]);
        assert.deepEqual(installArgs('linux', 'arm', 'musl', NaN), [
            'install', '--fallback-to-build', '--build-from-source'
        ]);
        assert.deepEqual(installArgs('linux', 'arm', 'glibc', 6), [
            'install', '--fallback-to-build'
        ]);

        var armv6 = versioning.evaluate(packageJson, {
            target_platform: 'linux', target_arch: 'arm', target_libc: 'musl-armv6'
        }, 6);
        var armv7 = versioning.evaluate(packageJson, {
            target_platform: 'linux', target_arch: 'arm', target_libc: 'musl-armv7'
        }, 6);
        assert.equal(armv6.package_name, 'napi-v6-linux-arm-musl-armv6.tar.gz');
        assert.equal(armv7.package_name, 'napi-v6-linux-arm-musl-armv7.tar.gz');
        assert.equal(armv6.module_path, armv7.module_path);
    });
});
