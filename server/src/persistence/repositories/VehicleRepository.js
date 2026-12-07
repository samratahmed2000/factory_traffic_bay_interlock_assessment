import Vehicle from '../models/Vehicle.model.js';
import { queryOptions } from './base.js';

export class VehicleRepository {
  constructor(model = Vehicle) {
    this.model = model;
  }

  create(data, session) {
    return this.model.create([data], queryOptions(session)).then((docs) => docs[0]);
  }

  findById(id, session) {
    return this.model.findById(id, null, queryOptions(session)).lean();
  }

  findByExternalId(externalVehicleId, session) {
    return this.model.findOne({ externalVehicleId }, null, queryOptions(session)).lean();
  }

  findActiveByJunction(junctionId, session) {
    return this.model.find({ currentJunctionId: junctionId, active: true }, null, queryOptions(session)).lean();
  }

  updateById(id, update, session) {
    return this.model.findOneAndUpdate(
      { _id: id },
      update,
      { returnDocument: 'after', runValidators: true, ...queryOptions(session) },
    ).lean();
  }

  advanceSequenceIfHigher(externalVehicleId, sequenceNo, update, session) {
    if (!Number.isInteger(sequenceNo) || sequenceNo < 1) {
      throw new TypeError('sequenceNo must be a positive integer');
    }
    return this.model.findOneAndUpdate(
      {
        externalVehicleId,
        $or: [
          { lastProcessedSequenceNo: null },
          { lastProcessedSequenceNo: { $lt: sequenceNo } },
        ],
      },
      update,
      { returnDocument: 'after', runValidators: true, timestamps: false, ...queryOptions(session) },
    ).lean();
  }
}

export default VehicleRepository;
