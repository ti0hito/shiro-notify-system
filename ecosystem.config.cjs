module.exports = {
  apps: [
    {
      name: "shiro-live-notify",
      script: "./node_modules/.bin/tsx",
      args: "worker.ts",
      interpreter: "none",
      cwd: __dirname,
      instances: 1,
      exec_mode: "fork",
      autorestart: true,
      watch: false,
      max_memory_restart: "300M",
      kill_timeout: 35000,
      env: {
        NODE_ENV: "production",
        // Opcional: ajuste o intervalo em ms (padrão: 120000 = 2 min)
        // CHECK_INTERVAL_MS: "60000",
      },
    },
  ],
};
