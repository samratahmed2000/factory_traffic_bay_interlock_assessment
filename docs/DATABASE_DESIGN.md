# MongoDB Database Design

## 1. Database Overview

MongoDB is the persistence store. Mongoose provides schemas, validation, indexes, and ObjectId references.

The primary consistency boundary is a junction document. The database also includes:

- `vehicles`
- `traffic_events`
- `traffic_states`
- `audit_logs`
- `outbox_commands`
- `vehicle_types`

Use ObjectIds for internal MongoDB relationships and stable string or ObjectId identifiers for API references.

Sample documents are illustrative. The `junctions`, `vehicles`, `traffic_events`, `traffic_states`, and `outbox_commands` samples are related and aligned at the logical commit point shown; other samples are independent unless explicitly related.

## 2. `junctions` Collection

### Purpose

Stores each dynamically configured junction and its complete operational state.

### Fields

| Field | Type | Required | Description |
|---|---|---:|---|
| `_id` | ObjectId | Yes | Junction identifier |
| `name` | String | Yes | Operator-visible name |
| `code` | String | Yes | Stable unique junction code |
| `enabled` | Boolean | Yes | Whether the junction accepts events |
| `directions` | Array of objects | Yes | Configured directions: `{ key, axis, enabled }`; `enabled` defaults to true |
| `mode` | String enum | Yes | `AUTOMATIC`, `MANUAL`, `EMERGENCY`, or `DEGRADED` |
| `queues` | Map/Embedded object | Yes | Vehicle queue data per direction, including `activeVehicleIds` |
| `desiredState` | Object | Yes | Last requested signal state |
| `actualState` | Object | Yes | Most recent confirmed signal state |
| `controllerStatus` | String enum | Yes | `ONLINE`, `OFFLINE`, `UNKNOWN`, `DEGRADED` |
| `activeTransition` | Object or null | No | Persisted transition progress: stage command, ACK confirmation, hold duration, and stage deadline |
| `pendingControllerCommand` | Object or null | No | Lightweight reference/snapshot of the authoritative Outbox command |
| `manualOverride` | Object or null | No | Manual mode owner, direction, and expiry |
| `emergencyState` | Object or null | No | Active emergency data |
| `schedulerConfig` | Object | Yes | Weights and starvation settings |
| `manualOverrideDurationMs` | Number | Yes | Manual override lifetime |
| `controllerAckTimeoutMs` | Number | Yes | Controller ACK timeout |
| `version` | Number | Yes | Optimistic-lock version |
| `createdAt` | Date | Yes | Creation time |
| `updatedAt` | Date | Yes | Last update time |

### Validation

- `code` must be unique and trim-whitespace.
- `name` must be non-empty.
- `directions` must contain at least one object.
- each direction object must have a unique, non-empty `key` and a non-empty `axis`.
- each direction's `enabled` flag must be Boolean; omitted values default to true.
- telemetry targeting a configured but disabled direction is rejected and audited.
- each `key` must be unique within the junction.
- `axis` may be shared by multiple compatible directions.
- direction objects must not contain conflicting axis assignments for the same key.
- `mode` must be one of the supported values.
- `manualOverrideDurationMs` and `controllerAckTimeoutMs` must be positive.
- queue counts must never be negative.
- each `activeVehicleIds` entry must be unique within a directional queue.
- queue `count` must equal the number of unique `activeVehicleIds`.
- version must be a non-negative integer.
- `pendingControllerCommand.commandId` must match an `outbox_commands.commandId` when present.
- `activeTransition.stageCommandId`, when set, must match the authoritative Outbox command `commandId` for the current stage.
- `activeTransition.stageAcknowledgedAt` and `stageAcknowledgedActualState` must both be set or both be null.
- While awaiting ACK, `activeTransition.stageAcknowledgedAt`, `stageAcknowledgedActualState`, and `stageDeadline` must be null.
- On a valid ACK, `stageAcknowledgedAt` and `stageAcknowledgedActualState` must be persisted atomically with the corresponding Outbox `acknowledgedAt` and `acknowledgedActualState`.
- `stageDeadline` must equal `stageAcknowledgedAt + minimumHoldDurationMs` for YELLOW and ALL_RED.
- YELLOW must use a minimum `minimumHoldDurationMs` of 5000.
- ALL_RED must use a minimum `minimumHoldDurationMs` of 2000.
- TARGET_GREEN does not require an additional hold deadline after valid actual-state ACK.

### Indexes

- unique index on `code`
- index on `enabled`
- index on `mode`
- index on `updatedAt`

### Sample document

```json
{
  "_id": "64f000000000000000000001",
  "name": "North-South / East-West Junction",
  "code": "JUNCTION-A",
  "enabled": true,
  "directions": [
    { "key": "NORTH", "axis": "NORTH_SOUTH" },
    { "key": "SOUTH", "axis": "NORTH_SOUTH" },
    { "key": "EAST", "axis": "EAST_WEST" },
    { "key": "WEST", "axis": "EAST_WEST" }
  ],
  "mode": "AUTOMATIC",
  "queues": {
    "NORTH": { "count": 2, "activeVehicleIds": ["64f000000000000000000101", "64f000000000000000000102"], "waitStartedAt": "2026-12-07T17:30:00Z" },
    "SOUTH": { "count": 1, "activeVehicleIds": ["64f000000000000000000103"], "waitStartedAt": "2026-12-07T17:31:00Z" },
    "EAST": { "count": 0, "activeVehicleIds": [], "waitStartedAt": null },
    "WEST": { "count": 0, "activeVehicleIds": [], "waitStartedAt": null }
  },
  "desiredState": {
    "NORTH": "YELLOW",
    "SOUTH": "YELLOW",
    "EAST": "RED",
    "WEST": "RED"
  },
  "actualState": {
    "NORTH": "GREEN",
    "SOUTH": "GREEN",
    "EAST": "RED",
    "WEST": "RED"
  },
  "controllerStatus": "ONLINE",
  "activeTransition": {
    "transitionId": "transition-9001",
    "stage": "YELLOW",
    "targetAxis": "EAST_WEST",
    "stageCommandId": "JUNCTION-A:transition-9001:YELLOW",
    "stageAcknowledgedAt": null,
    "stageAcknowledgedActualState": null,
    "minimumHoldDurationMs": 5000,
    "stageDeadline": null
  },
  "pendingControllerCommand": {
    "commandId": "JUNCTION-A:transition-9001:YELLOW",
    "outboxId": "64f000000000000000000501",
    "status": "PENDING",
    "desiredState": {
      "NORTH": "YELLOW",
      "SOUTH": "YELLOW",
      "EAST": "RED",
      "WEST": "RED"
    },
    "transitionId": "transition-9001",
    "stage": "YELLOW",
    "order": 9,
    "ackDeadline": null
  },
  "manualOverride": null,
  "emergencyState": null,
  "schedulerConfig": {
    "queueWeight": 3,
    "priorityWeight": 2,
    "waitingWeight": 1,
    "starvationThresholdSeconds": 300,
    "starvationBonus": 200
  },
  "manualOverrideDurationMs": 300000,
  "controllerAckTimeoutMs": 5000,
  "version": 13,
  "createdAt": "2026-12-07T17:20:00Z",
  "updatedAt": "2026-12-07T17:37:00Z"
}
```

## 3. `vehicles` Collection

### Purpose

Stores vehicle identity and the current vehicle-to-type/direction association.

### Fields

| Field | Type | Required | Description |
|---|---|---:|---|
| `_id` | ObjectId | Yes | Vehicle record |
| `externalVehicleId` | String | Yes | Identifier supplied by telemetry |
| `vehicleTypeKey` | String | Yes | Data-driven vehicle type key |
| `vehicleTypeRef` | ObjectId or null | No | Optional reference to the vehicle type configuration |
| `prioritySnapshot` | Number | Yes | Priority captured when the vehicle became active |
| `prioritySnapshotAt` | Date | Yes | Event occurrence time when the vehicle became active at this priority |
| `lastProcessedSequenceNo` | Number or null | No | Highest telemetry sequence successfully processed for this vehicle |
| `priority` | Number | No | Optional compatibility/current configured priority |
| `active` | Boolean | Yes | Whether the vehicle is in an active queue |
| `currentJunctionId` | ObjectId or null | No | Current junction reference |
| `currentDirection` | String or null | No | Current requested direction |
| `arrivedAt` | Date or null | No | Most recent arrival |
| `clearedAt` | Date or null | No | Most recent clearance |
| `createdAt` | Date | Yes | Record creation |
| `updatedAt` | Date | Yes | Record update |

### Validation

- `externalVehicleId` must be trimmed and non-empty.
- `externalVehicleId` must be globally unique within `vehicles`.
- `vehicleTypeKey` must resolve to a configured vehicle type.
- `vehicleTypeRef`, when present, must reference the configured vehicle type matching `vehicleTypeKey`.
- A new vehicle arrival must use an enabled vehicle type. Disabling a type does not by itself invalidate an already active vehicle or change its priority snapshot.
- `prioritySnapshot` must be a non-negative integer.
- `prioritySnapshotAt` must be a valid date.
- `lastProcessedSequenceNo`, when present, must be an integer. It is advanced only in the same transaction that successfully processes the corresponding event.
- queue priority should use `prioritySnapshot` for a stable in-progress vehicle.
- an inactive vehicle's snapshot is refreshed from the enabled vehicle type's current priority on its next accepted arrival; a vehicle already active in a queue retains its snapshot until cleared.
- `prioritySnapshotAt` records the accepted arrival event timestamp. Each accepted arrival event also stores the priority snapshot used for that activation.
- `currentDirection` must be a valid configured junction direction.

### Indexes

- unique index on `externalVehicleId`
- index on `vehicleTypeKey`
- index on `vehicleTypeRef`
- compound index on `currentJunctionId`, `currentDirection`, `active`

### Sample document

```json
{
  "_id": "64f000000000000000000101",
  "externalVehicleId": "FORKLIFT-17",
  "vehicleTypeKey": "FORKLIFT",
  "vehicleTypeRef": "64f000000000000000000601",
  "prioritySnapshot": 50,
  "prioritySnapshotAt": "2026-12-07T17:31:00Z",
  "lastProcessedSequenceNo": 482,
  "priority": 50,
  "active": true,
  "currentJunctionId": "64f000000000000000000001",
  "currentDirection": "NORTH",
  "arrivedAt": "2026-12-07T17:31:00Z",
  "clearedAt": null,
  "createdAt": "2026-12-07T17:31:00Z",
  "updatedAt": "2026-12-07T17:37:00Z"
}
```

## 4. `vehicle_types` Collection

Although not listed in the five primary collections, a vehicle-type configuration collection is recommended to keep priorities dynamic.

Fields:

- `key`
- `displayName`
- `priority`
- `preemptionLevel`
- `enabled`
- `createdAt`
- `updatedAt`

Indexes:

- unique index on `key`
- index on `priority`

Validation:

- `key` must be trimmed, non-empty, and unique.
- `priority` must be a non-negative integer.
- `preemptionLevel` must be an integer from 0 through 3: 0 means no preemption, and higher values indicate increasing preemption strength, with 3 the highest. This level informs application scheduling policy and never bypasses safety or interlock checks.
- `enabled` must be a Boolean.
- Disabled vehicle types must not be accepted for new vehicle arrivals. Existing active vehicles retain their captured `prioritySnapshot`; disabling a type does not silently alter an in-progress queue.

This collection allows new vehicle types without Domain Engine code changes.

## 5. `traffic_events` Collection

### Purpose

Stores telemetry ingestion records and provides event deduplication and sequence diagnostics.

### Fields

| Field | Type | Required | Description |
|---|---|---:|---|
| `_id` | ObjectId | Yes | MongoDB record |
| `eventId` | String | Yes | External unique event identifier |
| `junctionId` | ObjectId | Yes | Junction reference |
| `vehicleId` | ObjectId | Yes | Internal vehicle record reference |
| `externalVehicleId` | String | Yes | External telemetry vehicle identifier |
| `vehicleType` | String | Yes | Vehicle type key |
| `eventType` | String enum | Yes | `VEHICLE_ARRIVED` or `VEHICLE_CLEARED` |
| `direction` | String | Yes | Traffic direction |
| `sequenceNo` | Number | Yes | Sequence number |
| `eventTimestamp` | Date | Yes | Event timestamp |
| `requestPayload` | Object | Yes | Canonical immutable copy of the eight contract fields, used to detect event-ID payload conflicts |
| `prioritySnapshot` | Number or null | No | Priority evidence used for the accepted arrival, if any |
| `processedAt` | Date | No | Processing timestamp |
| `status` | String enum | Yes | `PENDING`, `PROCESSED`, or `REJECTED` |
| `rejectionReason` | String or null | No | Validation or safety rejection |
| `processingVersion` | Number or null | No | Junction version committed by the event-processing transaction |
| `processingResult` | Object or null | Conditional | Complete original accepted/rejected response; immutable after completion |

### Validation

- `eventId` must be non-empty and globally unique.
- An existing record with the same `eventId` must be returned as the duplicate result; never insert a second document with that ID.
- A completed record must contain an immutable `processingResult`; replay of the same canonical payload returns that exact result without recalculation. Reuse of the event ID with a different payload returns an idempotency conflict and performs no business mutation.
- `PENDING` records have no completed result. If one is encountered, return an unresolved-processing conflict rather than treating it as success.
- `junctionId`, `vehicleId`, and `externalVehicleId` must consistently resolve to the same vehicle at the time of processing.
- `externalVehicleId` is globally unique in `vehicles` and must match the vehicle record copied into `traffic_events`.
- `vehicleId` must reference an existing or transactionally created `vehicles` record.
- `externalVehicleId` must match `vehicles.externalVehicleId`.
- `vehicleId` is the internal identity; `externalVehicleId` is a denormalized, consistency-checked display and diagnostic copy.
- `eventType` must be supported.
- `sequenceNo` must be an integer.
- `eventTimestamp` must be a valid date.
- `direction` must be a valid direction for the junction.
- For a new event, compare `sequenceNo` with `vehicles.lastProcessedSequenceNo`; null means no event has yet been successfully processed. Process only a strictly greater sequence; sequence gaps are allowed. This cursor represents the highest successfully processed sequence for the vehicle.
- A sequence lower than the last processed sequence is stale and must be recorded as `REJECTED` without changing the vehicle, queue, Junction, or controller state. An equal sequence with a different `eventId` is also `REJECTED` as a sequence conflict. Retries with the same `eventId` return the existing event result and are never processed twice.
- `timestamp` is the event occurrence time and is used for arrival, queue-wait, and priority-snapshot timestamps. `processedAt` and audit timestamps use the processing clock. Future event timestamps are rejected; older timestamps remain valid and waiting duration is clamped at zero.
- Apply sequence validation and the corresponding vehicle, queue, Junction, event, Outbox, and audit updates in the same transaction so concurrent events cannot move vehicle state backwards. On a transaction/write conflict, retry from a fresh read and re-check the sequence against the current vehicle cursor.
- For a successfully processed event, `processingVersion` records the resulting Junction version committed by that transaction. A rejected event that does not change the Junction may leave `processingVersion` null.

### Indexes

- unique index on `eventId`
- compound index on `junctionId`, `externalVehicleId`, `eventTimestamp`
- compound index on `junctionId`, `sequenceNo`, `eventTimestamp`
- compound index on `junctionId`, `vehicleId`, `eventTimestamp`
- index on `status`

### Sample document

```json
{
  "_id": "64f000000000000000000201",
  "eventId": "evt-2026-12-07-001",
  "junctionId": "64f000000000000000000001",
  "vehicleId": "64f000000000000000000101",
  "externalVehicleId": "FORKLIFT-17",
  "vehicleType": "FORKLIFT",
  "eventType": "VEHICLE_ARRIVED",
  "direction": "NORTH",
  "sequenceNo": 482,
  "eventTimestamp": "2026-12-07T17:31:00Z",
  "requestPayload": {
    "event_id": "evt-2026-12-07-001",
    "vehicle_id": "FORKLIFT-17",
    "vehicle_type": "FORKLIFT",
    "sequence_no": 482,
    "timestamp": "2026-12-07T17:31:00.000Z",
    "junctionId": "JUNCTION-A",
    "direction": "NORTH",
    "eventType": "VEHICLE_ARRIVED"
  },
  "prioritySnapshot": 50,
  "processedAt": "2026-12-07T17:37:00Z",
  "status": "PROCESSED",
  "rejectionReason": null,
  "processingVersion": 13,
  "processingResult": {
    "outcome": "ACCEPTED",
    "eventId": "evt-2026-12-07-001",
    "status": "PROCESSED",
    "vehicleId": "FORKLIFT-17",
    "junctionId": "JUNCTION-A",
    "direction": "NORTH",
    "eventType": "VEHICLE_ARRIVED",
    "sequenceNo": 482,
    "outboxCommandId": null,
    "rejectionReason": null,
    "prioritySnapshot": 50,
    "schedulerDecision": null
  }
}
```

## 6. `traffic_states` Collection

### Purpose

Stores transition and state snapshots for recovery and diagnostic history. It complements the live junction document.

### Fields

| Field | Type | Required | Description |
|---|---|---:|---|
| `_id` | ObjectId | Yes | Snapshot identifier |
| `junctionId` | ObjectId | Yes | Junction reference |
| `mode` | String enum | Yes | Active mode |
| `desiredState` | Object | Yes | Desired signal state |
| `actualState` | Object | Yes | Actual or confirmed signal state |
| `controllerStatus` | String | Yes | Controller status |
| `activeTransition` | Object or null | No | Transition identifier and stage-specific command, ACK, hold, and deadline confirmation |
| `pendingControllerCommand` | Object or null | No | Reference/snapshot of the authoritative Outbox command |
| `queues` | Object | Yes | Queue snapshot |
| `reason` | String | Yes | State-change reason |
| `version` | Number | Yes | Junction version |
| `createdAt` | Date | Yes | Snapshot time |

### Indexes

- compound index on `junctionId`, `createdAt`
- compound index on `junctionId`, `version`
- index on `mode`

### Sample document

```json
{
  "_id": "64f000000000000000000301",
  "junctionId": "64f000000000000000000001",
  "mode": "AUTOMATIC",
  "desiredState": {
    "NORTH": "YELLOW",
    "SOUTH": "YELLOW",
    "EAST": "RED",
    "WEST": "RED"
  },
  "actualState": {
    "NORTH": "GREEN",
    "SOUTH": "GREEN",
    "EAST": "RED",
    "WEST": "RED"
  },
  "controllerStatus": "ONLINE",
  "activeTransition": {
    "transitionId": "transition-9001",
    "stage": "YELLOW",
    "targetAxis": "EAST_WEST",
    "stageCommandId": "JUNCTION-A:transition-9001:YELLOW",
    "stageAcknowledgedAt": null,
    "stageAcknowledgedActualState": null,
    "minimumHoldDurationMs": 5000,
    "stageDeadline": null
  },
  "pendingControllerCommand": {
    "commandId": "JUNCTION-A:transition-9001:YELLOW",
    "outboxId": "64f000000000000000000501",
    "status": "PENDING",
    "transitionId": "transition-9001",
    "stage": "YELLOW",
    "order": 9,
    "ackDeadline": null
  },
  "queues": {
    "NORTH": { "count": 2, "activeVehicleIds": ["64f000000000000000000101", "64f000000000000000000102"], "waitStartedAt": "2026-12-07T17:30:00Z" },
    "SOUTH": { "count": 1, "activeVehicleIds": ["64f000000000000000000103"], "waitStartedAt": "2026-12-07T17:31:00Z" },
    "EAST": { "count": 0, "activeVehicleIds": [], "waitStartedAt": null },
    "WEST": { "count": 0, "activeVehicleIds": [], "waitStartedAt": null }
  },
  "reason": "SCHEDULE_NEXT_PHASE",
  "version": 13,
  "createdAt": "2026-12-07T17:37:00Z"
}
```

### Snapshot policy

- Create snapshots for major state changes, controller outcomes, active transition stages, recovery actions, and manual/emergency mode changes.
- Do not create a snapshot for every audit-only read or duplicate telemetry event.
- Retain the latest snapshot per junction and optional bounded historical snapshots for diagnostic recovery.
- A snapshot must include desired state, confirmed actual state, controller status, active transition, and the reference/snapshot of the pending Outbox command.
- `stageCommandId` correlates the active transition stage with the authoritative Outbox command.
- `stageAcknowledgedAt` is set only from a valid matching ACK for `stageCommandId`; `stageAcknowledgedActualState` is the actual signal state confirmed by that ACK.
- `stageDeadline` is calculated from `stageAcknowledgedAt + minimumHoldDurationMs`; reaching it only makes stage advancement eligible.
- `stageDeadline` and `stageAcknowledgedAt` remain null while the stage command is awaiting ACK. They are not evidence that dispatch or timer expiration alone changed physical state.
- YELLOW uses at least 5000 ms and ALL_RED uses at least 2000 ms. TARGET_GREEN needs valid ACK confirmation of actual state but no additional clearance hold.
- Outbox `acknowledgedAt` and `acknowledgedActualState` preserve command-delivery evidence; the active transition copies the same confirmation into `stageAcknowledgedAt` and `stageAcknowledgedActualState` during the same reconciliation transaction.
- `ackDeadline` is the deadline for receiving a valid acknowledgement of the specific pending command. A later controller command must not be created or dispatched until a valid ACK confirms the pending command's actual signal state, even if `stageDeadline` has passed.
- Advance a transition stage and create its next command only after both the `stageDeadline` has elapsed and a valid ACK for the previous command has confirmed its actual state. An ACK received before the stage deadline does not shorten the stage; a stage deadline reached before the ACK does not permit advancement.
- The live `junctions` document remains authoritative. `traffic_states` is a diagnostic and recovery snapshot.
- Snapshot creation is performed in the same MongoDB transaction as a recovery or major Junction state update when the snapshot is required.

## 7. `outbox_commands` Collection

### Purpose

Stores controller commands atomically with Junction state changes and provides reliable, retryable, per-junction delivery and acknowledgement reconciliation.

### Fields

| Field | Type | Required | Description |
|---|---|---:|---|
| `_id` | ObjectId | Yes | Outbox record |
| `commandId` | String | Yes | Stable unique ID for one logical controller command |
| `junctionId` | ObjectId | Yes | Junction receiving the command |
| `desiredState` | Object | Yes | Complete safe desired signal state |
| `transitionId` | String or null | No | Related state-machine transition |
| `stage` | String or null | No | `YELLOW`, `ALL_RED`, or target `GREEN` stage |
| `order` | Number | Yes | Monotonic ordering position within the junction |
| `correlationId` | String | Yes | Trace and audit correlation identifier |
| `status` | String enum | Yes | `PENDING`, `PROCESSING`, `DISPATCHED`, `ACKNOWLEDGED`, or `FAILED` |
| `deliveryAttempts` | Number | Yes | Number of dispatch attempts |
| `nextAttemptAt` | Date or null | Conditional | Earliest permitted retry time; required for retriable `PENDING` commands, otherwise null |
| `ackDeadline` | Date or null | Conditional | Latest valid controller acknowledgement deadline; required for `DISPATCHED`, otherwise null |
| `lastError` | String or null | No | Latest temporary delivery error |
| `workerId` | String or null | No | Dispatcher instance holding the processing lease |
| `claimedAt` | Date or null | No | Processing lease claim time |
| `leaseExpiresAt` | Date or null | No | Processing lease expiration time |
| `dispatchIdempotencyKey` | String | Yes | Stable key used to prevent duplicate physical dispatch |
| `acknowledgedAt` | Date or null | No | Confirmed acknowledgement time |
| `acknowledgedActualState` | Object or null | No | Actual state reported by the controller |
| `terminalOutcome` | String or null | No | `ACK`, `NACK`, `OFFLINE`, `TIMEOUT`, or `STALE` |
| `createdAt` | Date | Yes | Outbox creation time |
| `updatedAt` | Date | Yes | Last status update |

### Validation

- `commandId` must be non-empty and unique.
- `dispatchIdempotencyKey` must be non-empty and unique.
- The Application Layer generates `commandId` once when it creates a logical command and reuses it for all retries and recovery.
- `dispatchIdempotencyKey` must equal or otherwise deterministically derive from `commandId` and remain stable for every delivery attempt.
- The same logical command must retain the same `commandId` and `dispatchIdempotencyKey` across every retry and recovery attempt; a retry must not create a new logical command or key.
- Deterministic command IDs may use a globally unique `transitionId` plus stage, but the chosen format must guarantee one unique ID per junction and transition stage.
- The controller/adapter must deduplicate repeated delivery attempts using `dispatchIdempotencyKey` and treat them as the same physical command.
- Exactly-once physical execution cannot be guaranteed if the real controller does not support idempotent command handling or execution-status reconciliation. In that case, an uncertain delivery outcome may require explicit recovery; the Outbox can provide reliable retries but cannot determine whether the controller physically executed an unacknowledged command.
- `junctionId` must reference a configured junction.
- `desiredState` must contain only signal values for the junction's configured directions.
- `order` must be a positive integer.
- `order` is allocated only by the application transaction from `junctions.outboxSequence`; callers cannot supply it. `junctions.outboxSequence` and Outbox creation commit together, and `(junctionId, order)` is unique.
- `MAX_DELIVERY_ATTEMPTS` is a positive-integer configuration, default `3`. The claim count is the actual delivery attempt count. Confirmed-not-dispatched failures may retry only while `deliveryAttempts < MAX_DELIVERY_ATTEMPTS`; exhaustion transitions the command to terminal `FAILED` with an explicit retry-exhaustion reason and blocks later commands.
- `deliveryAttempts` must be a non-negative integer.
- `nextAttemptAt`, when present, must not precede `createdAt`.
- `nextAttemptAt` is required for retriable `PENDING` commands and null for `PROCESSING`, `DISPATCHED`, `ACKNOWLEDGED`, and `FAILED`.
- `ackDeadline` is required for `DISPATCHED` commands and null for `PENDING`, `PROCESSING`, `ACKNOWLEDGED`, and `FAILED`.
- `leaseExpiresAt` must be later than `claimedAt` when a lease is active.
- `workerId`, `claimedAt`, and `leaseExpiresAt` must all be present together or all be null.
- `status === PROCESSING` requires an active lease.
- `status === ACKNOWLEDGED` requires `acknowledgedAt`.
- `status === ACKNOWLEDGED` requires `acknowledgedActualState`, null `nextAttemptAt`, and null `ackDeadline`.
- `FAILED` requires a terminal failure reason or exhausted retry policy.
- `FAILED` timeout recovery requires `terminalOutcome: "TIMEOUT"` and no active lease.
- `DISPATCHED` requires a valid `ackDeadline` and null `nextAttemptAt`.
- A valid ACK must match the pending `commandId` and report an actual signal state matching that command's `desiredState`. Never infer a physical signal change from dispatch, elapsed time, or a stage deadline.
- `PENDING` with `nextAttemptAt` must not have an active lease.
- `PROCESSING` must not remain active beyond `leaseExpiresAt`. An expired `PROCESSING` lease is an uncertain execution outcome: it becomes terminal `FAILED/STALE`, preserves `failureEvidence`, blocks later commands, and requires reconciliation. It is never blindly returned to `PENDING` or retried.

### Indexes

- unique index on `commandId`
- unique index on `dispatchIdempotencyKey`
- compound unique index on `junctionId`, `order`
- compound index on `junctionId`, `status`, `order`
- compound index on `status`, `nextAttemptAt`
- compound index on `status`, `leaseExpiresAt`
- compound index on `junctionId`, `createdAt`

### FAILED recovery and ordering policy

Status semantics:

- `PENDING`: the command is valid and eligible for the next controlled delivery attempt. Set `nextAttemptAt` for temporary failures.
- `PROCESSING`: a dispatcher has leased the command and is in the delivery operation. `workerId`, `claimedAt`, and `leaseExpiresAt` identify the active lease.
- `DISPATCHED`: the adapter accepted the command for delivery, but no valid ACK has reconciled the actual state.
- `ACKNOWLEDGED`: a matching, timely controller ACK confirmed the actual signal state for the command; the command is terminal and not resent.
- `FAILED`: delivery or controller recovery exhausted the permitted policy or reached a permanent controller outcome.

Temporary and permanent failure handling:

- A confirmed-not-dispatched temporary dispatcher failure returns the command to `PENDING` with `nextAttemptAt` according to the bounded retry policy. An expired `PROCESSING` lease is uncertain and does not use this retry path.
- Temporary OFFLINE may remain retryable only when the controller policy marks it temporary. Keep the command `PENDING`, set `nextAttemptAt`, and do not infer physical execution until a matching ACK confirms actual state.
- Permanent OFFLINE, including a controller that remains offline beyond the configured limit, marks `FAILED` with `terminalOutcome: "OFFLINE"`, sets the Junction mode to `DEGRADED`, and applies the configured FAIL_SAFE response when required. It does not dispatch later commands.
- Temporary NACK is handled by the bounded retry policy; permanent NACK marks `FAILED` with `terminalOutcome: "NACK"`, sets the Junction mode to `DEGRADED`, and applies the configured FAIL_SAFE response when required.
- Exhausted ACK timeout marks `FAILED` with `terminalOutcome: "TIMEOUT"`, sets the Junction mode to `DEGRADED`, and applies the configured FAIL_SAFE response when required. It does not introduce a separate timeout status, infer physical execution, or authorize transition advancement or a later command.
- On timeout or any unconfirmed outcome, retain `actualState` as the last state confirmed by a valid ACK. Do not assume that a signal physically changed.
- Stale or unmatched ACK is rejected and not converted to `ACKNOWLEDGED`.
- An ACK is not `ACKNOWLEDGED` unless the command ID matches and the controller confirms an actual signal state matching the command's `desiredState`.

After the bounded retry policy is exhausted, mark `FAILED` and require recovery before any later command is dispatched.
- A `FAILED` command remains the earliest unreconciled command for that junction unless an explicit safe recovery action closes or supersedes it.
- Later commands must not be dispatched while an earlier command is `PENDING`, `PROCESSING`, `DISPATCHED`, or remains `FAILED` and unacknowledged.
- - On restart, convert expired `PROCESSING` leases to terminal `FAILED/STALE`, preserve uncertainty evidence, and require reconciliation.
- `FAILED` commands require explicit recovery or timeout reconciliation; they must not be retried beyond the configured limit.
- ACK/NACK/OFFLINE and timeout reconciliation update the Outbox record and Junction state consistently.

### Sample document

```json
{
  "_id": "64f000000000000000000501",
  "commandId": "JUNCTION-A:transition-9001:YELLOW",
  "junctionId": "64f000000000000000000001",
  "desiredState": {
    "NORTH": "YELLOW",
    "SOUTH": "YELLOW",
    "EAST": "RED",
    "WEST": "RED"
  },
  "transitionId": "transition-9001",
  "stage": "YELLOW",
  "order": 9,
  "correlationId": "telemetry-evt-2026-12-07-001",
  "status": "PENDING",
  "deliveryAttempts": 0,
  "nextAttemptAt": "2026-12-07T17:37:00Z",
  "ackDeadline": null,
  "lastError": null,
  "workerId": null,
  "claimedAt": null,
  "leaseExpiresAt": null,
  "dispatchIdempotencyKey": "JUNCTION-A:transition-9001:YELLOW",
  "acknowledgedAt": null,
  "acknowledgedActualState": null,
  "terminalOutcome": null,
  "createdAt": "2026-12-07T17:37:00Z",
  "updatedAt": "2026-12-07T17:37:00Z"
}
```

## 8. `audit_logs` Collection

### Purpose

Stores append-only operational history.

### Fields

| Field | Type | Required | Description |
|---|---|---:|---|
| `_id` | ObjectId | Yes | Audit record |
| `junctionId` | ObjectId | Yes | Junction reference |
| `eventType` | String | Yes | Audit category |
| `direction` | String or null | No | Configured direction key, or null for axis/junction-wide audit |
| `axis` | String or null | No | Optional configured axis name |
| `mode` | String | Yes | Mode after or during event |
| `actorType` | String | Yes | `OPERATOR`, `SYSTEM`, `CONTROLLER`, `TELEMETRY` |
| `actorId` | String or ObjectId or null | No | Source identity |
| `correlationId` | String | Yes | Command/event correlation |
| `idempotencyKey` | String | Yes | Stable unique key for one logical audit operation |
| `previousState` | Object or null | No | State before operation |
| `newState` | Object or null | No | State after operation |
| `controllerResponse` | String or null | No | ACK, NACK, OFFLINE, timeout |
| `outcome` | String enum | Yes | `ACCEPTED`, `REJECTED`, `DEGRADED`, `FAIL_SAFE` |
| `reason` | String or null | No | Rejection or recovery reason |
| `createdAt` | Date | Yes | Audit timestamp |

### Validation

- Audit records must not be modified by normal application paths.
- `eventType`, `mode`, and `outcome` must be non-empty known values.
- `correlationId` must be non-empty.
- `direction`, when present, must match a key in the Junction `directions` configuration.
- `axis`, when present, must match an axis assigned to the Junction directions.
- `idempotencyKey` must be non-empty and unique.
- The same logical audit operation must reuse the same `idempotencyKey` across transaction retries; a distinct logical operation must use a distinct key.
- Recommended format: `junctionId:eventType:correlationId:sequenceOrVersion`, where `sequenceOrVersion` distinguishes a later operation from a retry.
- If an insert encounters an existing `idempotencyKey`, abort the transaction. Outside the aborted transaction, load the existing audit record: if it represents the same logical operation, return its prior result without reapplying state changes; if it represents a different operation, report an idempotency conflict. Never silently treat a conflicting record as success.

### Indexes

- compound index on `junctionId`, `createdAt`
- compound index on `junctionId`, `eventType`, `createdAt`
- compound index on `junctionId`, `direction`, `createdAt`
- compound index on `junctionId`, `mode`, `createdAt`
- unique index on `idempotencyKey`
- compound index on `junctionId`, `correlationId`, `eventType`

### Sample document

```json
{
  "_id": "64f000000000000000000401",
  "junctionId": "64f000000000000000000001",
  "eventType": "CONTROLLER_ACK",
  "mode": "AUTOMATIC",
  "actorType": "CONTROLLER",
  "actorId": "SIM-CONTROLLER-1",
  "correlationId": "cmd-9001",
  "direction": "EAST",
  "axis": "EAST_WEST",
  "idempotencyKey": "64f000000000000000000001:CONTROLLER_ACK:cmd-9001:13",
  "previousState": {
    "mode": "AUTOMATIC",
    "desiredState": {
      "NORTH": "RED",
      "SOUTH": "RED",
      "EAST": "RED",
      "WEST": "RED"
    },
    "actualState": {
      "NORTH": "RED",
      "SOUTH": "RED",
      "EAST": "RED",
      "WEST": "RED"
    },
    "controllerStatus": "ONLINE"
  },
  "newState": {
    "mode": "AUTOMATIC",
    "desiredState": {
      "NORTH": "RED",
      "SOUTH": "RED",
      "EAST": "GREEN",
      "WEST": "GREEN"
    },
    "actualState": {
      "NORTH": "RED",
      "SOUTH": "RED",
      "EAST": "GREEN",
      "WEST": "GREEN"
    },
    "controllerStatus": "ONLINE"
  },
  "controllerResponse": "ACK",
  "outcome": "ACCEPTED",
  "reason": null,
  "createdAt": "2026-12-07T17:37:06Z"
}
```

## 9. Relationships

- `junctions` owns live queue and transition state.
- `vehicles` references one current junction and one direction.
- `traffic_events` references a junction and vehicle.
- `traffic_states` references a junction and captures recovery snapshots.
- `outbox_commands` references a junction and correlates to a transition or correlation ID.
- `audit_logs` references a junction and correlates to events or commands.

Data duplication is intentionally limited to snapshots and audit evidence.

## 10. MongoDB Transaction Policy

MongoDB transactions require a replica set or sharded cluster. Standalone MongoDB deployments cannot provide the atomicity guarantees required for coordinated state and Outbox writes. The implementation should document this deployment requirement and should not silently claim atomic persistence on a standalone deployment.

Use transactions for operations that must commit together:

- telemetry event claim and Junction queue/state update,
- Junction state change and new Outbox command creation,
- traffic event status and audit record creation,
- controller ACK/NACK/OFFLINE reconciliation and Outbox status update,
- transition stage advancement and new Outbox command creation,
- recovery state update and recovery audit/snapshot creation.

For telemetry ingestion, the transaction should:

1. look for an existing `traffic_events` record by unique `eventId`;
2. if found, return the existing duplicate/processed/rejected result and do not insert or mutate state;
3. otherwise, claim the event by inserting the `traffic_events` record with the unique `eventId`;
4. compare the event sequence with the vehicle's last processed sequence; if it is stale or duplicates that sequence under a different `eventId`, mark the event `REJECTED` with a reason and do not change vehicle, queue, Junction, or Outbox state;
5. for a valid new sequence, update the Junction queue and version and set `processingVersion` to the resulting Junction version,
6. update or create the vehicle active identity and set `lastProcessedSequenceNo` to the accepted event's `sequenceNo`,
7. create a corresponding Outbox command if the Domain Engine approves a phase change,
8. append the idempotent audit record required for the operation.

If another transaction wins the unique `eventId` insert between the lookup and insert, the failed transaction must abort immediately due to duplicate-key error. The Application Service must then fetch the existing `traffic_events` record in a new read operation outside the aborted transaction and return that existing duplicate/processed/rejected result. It must not apply queue, Junction, vehicle, Outbox, or audit mutations.

If a Junction update and Outbox command are both required, they must commit atomically. The Outbox command never becomes available outside the transaction if the Junction state update fails.

Audit idempotency uses `idempotencyKey`, and telemetry deduplication uses the unique `eventId`. The operational state change, event result, Outbox write when required, and required audit record commit in the same transaction. A transaction retry must reuse both logical idempotency keys; it must not apply the state change again or create a second audit record.

If a duplicate-key error occurs for `audit_logs.idempotencyKey`, abort the transaction and resolve the existing record outside that transaction. Return the prior result only when the key belongs to the same logical operation; otherwise report a conflict. The failed transaction must leave no partial operational state update. A duplicate-key error for `traffic_events.eventId` follows the existing event lookup path and likewise must not apply state or audit mutations.

An Mongoose session should coordinate all documents participating in the same logical transaction. Optimistic Junction versions remain an additional stale-write check.

### Application Service transaction validation

Before committing telemetry or controller-related transactions, the Application Service must validate persisted references and counters:

- every directional queue `count` equals `activeVehicleIds.length`,
- every `activeVehicleIds` entry is unique within the queue and references an existing active `vehicles` record,
- the referenced vehicle `currentJunctionId` and `currentDirection` match the Junction and queue key,
- each new arrival's `vehicleTypeKey` resolves to an enabled vehicle type; an already active vehicle may retain its snapshot if that type is later disabled, and every vehicle must have a valid `prioritySnapshot`,
- an accepted event's `sequenceNo` is greater than `vehicles.lastProcessedSequenceNo` (or the cursor is null), and its successful commit advances the cursor to that sequence; rejected stale or conflicting events do not advance it,
- `traffic_events.vehicleId` resolves to the same record identified by `traffic_events.externalVehicleId`,
- `traffic_events.junctionId` matches the Junction being updated,
- arrival and clearance operations do not create negative or duplicate queue membership,
- an arrival may add a vehicle only once to a directional queue,
- a clearance may remove only an existing active vehicle reference,
- `pendingControllerCommand.commandId` and `pendingControllerCommand.outboxId` match the authoritative Outbox record,
- `pendingControllerCommand.ackDeadline` matches the Outbox `ackDeadline`,
- the Outbox `junctionId`, `transitionId`, `stage`, `desiredState`, and `order` match the Junction transition being persisted.

These checks are Application Service transaction validation. Mongoose schema validation provides field-level protection, but it does not replace reference and queue consistency checks before commit.

## 11. Optimistic Locking

Every junction document includes `version`.

An update filter should require:

- `_id` equals the junction ObjectId,
- `version` equals the expected version.

On success:

- increment `version`,
- set `updatedAt`,
- persist the complete safe domain state.

On mismatch:

- reload the junction,
- reapply or retry the operation,
- or return a concurrency conflict.

## 12. Recovery Persistence

For restart recovery, retain:

- active transition,
- transition stage,
- transition ID,
- stage command ID,
- stage ACK confirmation timestamp,
- stage ACK-confirmed actual state,
- minimum hold duration,
- persisted stage deadline,
- desired state,
- actual state,
- pending controller command,
- authoritative Outbox command status,
- Outbox command lease fields,
- Outbox `nextAttemptAt`,
- Outbox `ackDeadline`,
- controller status,
- queue snapshot,
- manual override expiry,
- emergency state.

Crash recovery must calculate or preserve the remaining hold duration from `stageAcknowledgedAt` and `stageDeadline`; it must never restart the hold from process restart time. In-memory timers are never the only source of transition timing.
