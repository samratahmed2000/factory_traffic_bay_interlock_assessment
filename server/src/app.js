import express from 'express';
import AppError from './utils/AppError.js';
import errorHandler from './api/middleware/errorHandler.js';
import healthRoutes from './api/routes/health.routes.js';

const app = express();

app.disable('x-powered-by');
app.use(express.json({ limit: '1mb' }));
app.use('/health', healthRoutes);

app.use((req, res, next) => {
  next(new AppError(`Route not found: ${req.method} ${req.path}`, 404, 'NOT_FOUND'));
});
app.use(errorHandler);

export default app;
