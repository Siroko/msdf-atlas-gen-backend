import { createApp } from './app.mjs';

const PORT = Number.parseInt(process.env.PORT || '9090', 10) || 9090;
const HOST = process.env.HOST || undefined;

const { app } = createApp();

const server = HOST
  ? app.listen(PORT, HOST, () => {
      console.log(`Server is running on ${HOST}:${PORT}`);
    })
  : app.listen(PORT, () => {
      console.log(`Server is running on port ${PORT}`);
    });

function shutdown(signal) {
  console.log(`Received ${signal}, shutting down...`);
  server.close(() => {
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
