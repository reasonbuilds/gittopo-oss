const { appendFileSync } = require("node:fs");

function record(options) {
  appendFileSync(
    process.env.CHILD_DUMP,
    `${JSON.stringify({ file: options.file, args: options.args, env: options.envPairs })}\n`,
  );
}

const sync = process.binding("spawn_sync");
const spawnSync = sync.spawn;
sync.spawn = function (options) {
  record(options);
  return spawnSync.call(this, options);
};

const { Process } = process.binding("process_wrap");
const spawn = Process.prototype.spawn;
Process.prototype.spawn = function (options) {
  record(options);
  return spawn.call(this, options);
};
