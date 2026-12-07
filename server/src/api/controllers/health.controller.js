import { getDatabaseStatus } from '../../config/mongo.js';

export default function getHealth(req, res) {
  const database = getDatabaseStatus();
  const healthy = database === 'connected';

  res.status(healthy ? 200 : 503).json({
    success: healthy,
    data: {
      status: healthy ? 'healthy' : 'degraded',
      application: 'running',
      database,
    },
    error: null,
  });
}
