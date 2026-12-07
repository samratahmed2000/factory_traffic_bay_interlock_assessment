import mongoose from 'mongoose';
import { createServer } from 'node:http';
import app from './app.js';
import { env } from './config/env.js';
import { connectToDatabase } from './config/mongo.js';
import createGracefulShutdown from './utils/gracefulShutdown.js';

const server = createServer(app);

await new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(env.PORT, () => {
    server.removeListener('error', reject);
    resolve();
  });
});

console.info(`HTTP server listening on port ${env.PORT} (${env.NODE_ENV}).`);

void connectToDatabase(env.MONGODB_URI).catch((error) => {
  console.error('Initial MongoDB connection failed:', error.message);
});

const shutdown = createGracefulShutdown(server, () => mongoose.disconnect());

process.on('SIGINT', () => {
  void shutdown('SIGINT');
});

process.on('SIGTERM', () => {
  void shutdown('SIGTERM');
});