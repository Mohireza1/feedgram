const { join } = require('node:path');
const { homedir } = require('node:os');

const configDir = join(homedir(), '.config', 'tgreadbot');
const serviceDir = join(homedir(), '.local', 'share', 'tgreadbot');
const proxy = process.env.TGREADBOT_HTTPS_PROXY;

module.exports = {
  apps: [{
    name: 'tgreadbot',
    cwd: join(__dirname, '..'),
    script: './src/index.js',
    interpreter: join(serviceDir, 'node24', 'bin', 'node'),
    node_args: [`--env-file=${join(configDir, 'bot.env')}`],
    env: {
      STATE_DIR: join(serviceDir, 'state'),
      ...(proxy && { NODE_USE_ENV_PROXY: '1', HTTP_PROXY: proxy, HTTPS_PROXY: proxy }),
    },
    instances: 1,
    exec_mode: 'fork',
    kill_timeout: 45_000,
    restart_delay: 5_000,
  }],
};
