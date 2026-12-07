import VehicleType from '../models/VehicleType.model.js';

export const INITIAL_VEHICLE_TYPES = Object.freeze([
  Object.freeze({
    key: 'EMERGENCY',
    displayName: 'Emergency',
    priority: 100,
    preemptionLevel: 3,
    enabled: true,
  }),
  Object.freeze({
    key: 'TRUCK',
    displayName: 'Truck',
    priority: 70,
    preemptionLevel: 2,
    enabled: true,
  }),
  Object.freeze({
    key: 'FORKLIFT',
    displayName: 'Forklift',
    priority: 50,
    preemptionLevel: 1,
    enabled: true,
  }),
  Object.freeze({
    key: 'EMPLOYEE_VEHICLE',
    displayName: 'Employee Vehicle',
    priority: 20,
    preemptionLevel: 0,
    enabled: true,
  }),
]);

export async function seedInitialVehicleTypes(options = {}) {
  const session = options.session;
  const results = [];
  for (const type of INITIAL_VEHICLE_TYPES) {
    const result = await VehicleType.updateOne(
      { key: type.key },
      { $setOnInsert: type },
      { upsert: true, runValidators: true, ...(session ? { session } : {}) },
    );
    results.push(result);
  }
  return results;
}
