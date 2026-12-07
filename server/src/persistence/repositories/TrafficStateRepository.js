import TrafficState from '../models/TrafficState.model.js';
import { queryOptions } from './base.js';

export class TrafficStateRepository {
  constructor(model = TrafficState) {
    this.model = model;
  }

  create(data, session) {
    return this.model.create([data], queryOptions(session)).then((docs) => docs[0]);
  }

  findById(id, session) {
    return this.model.findById(id, null, queryOptions(session)).lean();
  }

  findLatestByJunction(junctionId, session) {
    return this.model.findOne({ junctionId }, null, queryOptions(session)).sort({ createdAt: -1 }).lean();
  }

  findHistory(junctionId, limit = 100, session) {
    return this.model
      .find({ junctionId }, null, queryOptions(session))
      .sort({ createdAt: -1 })
      .limit(limit)
      .lean();
  }
}

export default TrafficStateRepository;
