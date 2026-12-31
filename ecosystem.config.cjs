module.exports = {
  apps: [
    {
      name: "heyreach-web",
      cwd: __dirname,
      script: "npm",
      args: "start",
      exec_mode: "fork",
      instances: 1,
      autorestart: true,
      out_file: "./logs/heyreach-web.out.log",
      error_file: "./logs/heyreach-web.err.log",
      merge_logs: true,
      time: true,
      env: {
        NODE_ENV: "production",
        PORT: "3000",
        HOST: "0.0.0.0",
      },
    },
    {
      name: "heyreach-worker",
      cwd: __dirname,
      script: "npm",
      args: "run worker",
      exec_mode: "fork",
      instances: 1,
      autorestart: true,
      out_file: "./logs/heyreach-worker.out.log",
      error_file: "./logs/heyreach-worker.err.log",
      merge_logs: true,
      time: true,
      env: {
        NODE_ENV: "production",
      },
    },
  ],
};
