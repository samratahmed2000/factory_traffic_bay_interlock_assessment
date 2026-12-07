import TrafficEvent from '../models/TrafficEvent.model.js';
import { queryOptions } from './base.js';

export class TrafficEventRepository {
  constructor(model = TrafficEvent) {
    this.model = model;
  }

  create(data, session) {
    return this.model.create([data], queryOptions(session)).then((docs) => docs[0]);
  }

  findByEventId(eventId, session) {
    return this.model.findOne({ eventId }, null, queryOptions(session)).lean();
  }

  findById(id, session) {
    return this.model.findById(id, null, queryOptions(session)).lean();
  }

  findByVehicle(junctionId, externalVehicleId, session) {
    return this.model
      .find({ junctionId, externalVehicleId }, null, queryOptions(session))
      .sort({ eventTimestamp: 1 })
      .lean();
  }

  findByJunction(junctionId, filter = {}, session) {
    return this.model.find({ junctionId, ...filter }, null, queryOptions(session)).sort({ eventTimestamp: 1 }).lean();
  }

  updateById(id, update, session) {
    return this.model.findOneAndUpdate(
      { _id: id },
      update,
      { returnDocument: 'after', runValidators: true, ...queryOptions(session) },
    ).lean();
  }
}

export default TrafficEventRepository;
