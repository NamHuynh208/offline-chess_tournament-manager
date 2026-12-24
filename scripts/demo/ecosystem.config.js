/* eslint-disable @typescript-eslint/no-require-imports */
const path = require("node:path");

const root = path.join(__dirname, "../..");
module.exports = {
  apps: [
    {
      name: "uscc-giaidau-demo",
      cwd: root,
      script: path.join(__dirname, "server.mjs"),
      node_args: "--max-old-space-size=256",
      exec_mode: "fork",
      instances: 1, // DB của từng khách nằm trong một tiến trình
      autorestart: true,
      restart_delay: 3000,
      max_memory_restart: "700M",
      time: true,
      env: { TZ: "Asia/Ho_Chi_Minh", DEMO_PORT: "3006" },
    },
  ],
};
