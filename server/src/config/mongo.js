import mongoose from 'mongoose';

let hasConnected = false;

mongoose.connection.on('connected', () => {
  hasConnected = true;
  console.info('MongoDB connected.');
});

mongoose.connection.on('disconnected', () => {
  if (hasConnected) {
    console.warn('MongoDB disconnected.');
  }
});

mongoose.connection.on('error', (error) => {
  if (hasConnected) {
    console.error('MongoDB connection error:', error.message);
  }
});

export async function connectToDatabase(uri) {
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 5000 });
}

export function databaseStatusForState(readyState) {
  const states = ['disconnected', 'connected', 'connecting', 'disconnecting'];
  return states[readyState] ?? 'unknown';
}

export function getDatabaseStatus() {
  return databaseStatusForState(mongoose.connection.readyState);
}
