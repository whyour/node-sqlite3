'use strict';

module.exports = exports;

const path = require('path');
const cp = require('child_process');

// Always use the bundled, patched compiler. npm_config_node_gyp and npm's
// bundled node-gyp may still depend on vulnerable tar versions.
function which_node_gyp() {
  return path.resolve(__dirname, '../../../node-gyp/bin/node-gyp.js');
}

module.exports.run_gyp = function(args, opts, callback) {
  let shell_cmd = '';
  const cmd_args = [];
  shell_cmd = process.execPath;
  cmd_args.push(which_node_gyp());
  const final_args = cmd_args.concat(args);
  const cmd = cp.spawn(shell_cmd, final_args, { cwd: undefined, env: process.env, stdio: [0, 1, 2] });
  cmd.on('error', (err) => {
    if (err) {
      return callback(new Error("Failed to execute '" + shell_cmd + ' ' + final_args.join(' ') + "' (" + err + ')'));
    }
    callback(null, opts);
  });
  cmd.on('close', (code) => {
    if (code && code !== 0) {
      return callback(new Error("Failed to execute '" + shell_cmd + ' ' + final_args.join(' ') + "' (" + code + ')'));
    }
    callback(null, opts);
  });
};
