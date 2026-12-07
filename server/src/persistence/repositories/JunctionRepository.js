import Junction from '../models/Junction.model.js';
import { queryOptions } from './base.js';

export class JunctionRepository {
  constructor(model = Junction) {
    this.model = model;
  }

  create(data, session) {
    return this.model.create([data], queryOptions(session)).then((docs) => docs[0]);
  }

  findById(id, session) {
    return this.model.findById(id, null, queryOptions(session)).lean();
  }

  findByCode(code, session) {
    return this.model.findOne({ code }, null, queryOptions(session)).lean();
  }

  findAll(filter = {}, session) {
    return this.model.find(filter, null, queryOptions(session)).lean();
  }

  updateById(id, update, expectedVersion, session) {
    const filter = expectedVersion == null ? { _id: id } : { _id: id, version: expectedVersion };
    return this.model.findOneAndUpdate(
      filter,
      update,
      { returnDocument: 'after', runValidators: true, ...queryOptions(session) },
    ).lean();
  }

  enable(id, enabled, session) {
    return this.updateById(id, { $set: { enabled } }, null, session);
  }
}

export default JunctionRepository;
