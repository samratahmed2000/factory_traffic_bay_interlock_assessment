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

  updateInTransaction(id, update, expectedVersion, session) {
    if (!session?.inTransaction?.()) {
      throw new Error('Junction state updates require an active MongoDB transaction');
    }
    if (!Number.isInteger(expectedVersion) || expectedVersion < 0) {
      throw new TypeError('expectedVersion must be a non-negative integer');
    }
    return this.model.findOneAndUpdate(
      { _id: id, version: expectedVersion },
      update,
      { returnDocument: 'after', runValidators: true, ...queryOptions(session) },
    ).lean();
  }

  enable(id, enabled, session) {
    return this.updateById(id, { $set: { enabled } }, null, session);
  }
}

export default JunctionRepository;
