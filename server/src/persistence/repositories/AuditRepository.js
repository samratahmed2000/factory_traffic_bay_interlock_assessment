import AuditLog from '../models/AuditLog.model.js';
import { queryOptions } from './base.js';

export class AuditRepository {
  constructor(model = AuditLog) {
    this.model = model;
  }

  append(data, session) {
    return this.model.create([data], queryOptions(session)).then((docs) => docs[0]);
  }

  findByIdempotencyKey(idempotencyKey, session) {
    return this.model.findOne({ idempotencyKey }, null, queryOptions(session)).lean();
  }

  findByJunction(junctionId, filter = {}, limit = 100, session) {
    return this.model
      .find({ junctionId, ...filter }, null, queryOptions(session))
      .sort({ createdAt: -1 })
      .limit(limit)
      .lean();
  }

  findHistory(junctionId, { eventType, direction, mode } = {}, limit = 100, session) {
    const filter = {};
    if (eventType) filter.eventType = eventType;
    if (direction) filter.direction = direction;
    if (mode) filter.mode = mode;
    return this.findByJunction(junctionId, filter, limit, session);
  }
}

export default AuditRepository;
