import VehicleType from '../models/VehicleType.model.js';
import { queryOptions } from './base.js';

export class VehicleTypeRepository {
  constructor(model = VehicleType) {
    this.model = model;
  }

  create(data, session) {
    return this.model.create([data], queryOptions(session)).then((docs) => docs[0]);
  }

  findById(id, session) {
    return this.model.findById(id, null, queryOptions(session)).lean();
  }

  findByKey(key, session) {
    return this.model.findOne({ key }, null, queryOptions(session)).lean();
  }

  findAll(filter = {}, session) {
    return this.model.find(filter, null, queryOptions(session)).lean();
  }

  updateById(id, update, session) {
    return this.model.findOneAndUpdate(
      { _id: id },
      update,
      { returnDocument: 'after', runValidators: true, ...queryOptions(session) },
    ).lean();
  }
}

export default VehicleTypeRepository;
