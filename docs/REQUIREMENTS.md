# Requirements

## 1. Project Overview

The Factory Floor Traffic & Bay Interlock System manages vehicle movement through dynamically configured factory junctions. The system arbitrates North/South and East/West traffic, protects against unsafe simultaneous signals, records operations, and exposes REST APIs for operators and controller simulation.

The implementation is a single Node.js backend using Express.js, MongoDB, and Mongoose. It is not a microservice system and is not a frontend implementation. The core is the framework-independent Domain Engine.

### Objectives

- Prevent unsafe conflicting traffic signals.
- Preserve the correct clearance sequence on every green-to-green change.
- Apply emergency and manual operational priorities safely.
- Process concurrent events consistently with Effectively-once event processing through durable idempotency, unique event identifiers, and atomic database transactions.
- Persist junction, queue, transition, and audit state across restarts.
- Keep junction and vehicle behavior data-driven.
- Present clear implementation status and unresolved decisions in documentation.

## 2. Mandatory and Optional Requirements

### Mandatory requirements

The following are required by the assessment:

- Express.js REST API transport.
- MongoDB persistence using Mongoose.
- Framework-independent Domain Engine.
- Event-driven controller and telemetry handling.
- Dynamic junction support.
- Dynamic vehicle type support.
- Safety invariants and manual/arbitration rules.
- Desired and actual controller state tracking.
- Junction and audit persistence across restarts.
- Concurrency protection.
- No blocking sleep calls inside HTTP handlers.
- API collection or API documentation.
- README.md and implementation status (to be supplied in the implementation phase).

### Optional features

- MQTT transport.
- WebSocket or SSE updates; polling is sufficient for the backend-only phase.
- Advanced distributed locking.
- Kubernetes or container orchestration.
- Authentication and role-based authorization.
- Physical PLC integration. This implementation uses a controller adapter and may simulate it.

The frontend, real-time browser behavior, and MQTT are out of scope for this documentation phase.

## 3. Functional Requirements

### 3.1 Vehicle Management

The system must maintain vehicle records and support:

- Vehicle identification.
- Vehicle type.
- Direction or route at a junction.
- Arrival and clearance state.
- Dynamic registration of new vehicle types.
- Priority configuration by vehicle type.
- Data-driven future vehicle types without Domain Engine code changes.

The base supported types and default priorities are:

| Vehicle type | Default priority |
|---|---:|
| EMERGENCY | 100 |
| TRUCK | 70 |
| FORKLIFT | 50 |
| EMPLOYEE_VEHICLE | 20 |

These values are configuration data. The system must not hardcode vehicle-type branches in scheduling or queue logic.

### 3.2 Dynamic Junction Management

- Junctions may be created, updated, enabled, and queried through the API.
- Configuration updates must not directly modify operational signal states.
- Unsafe configuration changes must be rejected while an active transition or unresolved controller command exists, unless a documented safe configuration-update policy explicitly permits them.
- Enabling or disabling a junction must follow documented operational safety rules. A disabled junction must not accept unsafe automatic or manual command execution, and enabling must only make the junction operational after its configuration and actual or conservatively reconciled signal state are safe.
- Junction names and identifiers must not be hardcoded.
- Junction A must not be a special case.
- Junction B-D and arbitrary future junctions must use the same domain engine.
- Each junction has independent:
  - queues,
  - mode,
  - desired signals,
  - actual signals,
  - transition,
  - controller status,
  - audit history,
  - configuration.
- Junction configuration must define directions and any enabled/manual settings.

### 3.3 Telemetry Ingestion

`POST /api/telemetry/events` must accept:

- `event_id`
- `vehicle_id`
- `vehicle_type`
- `sequence_no`
- `timestamp`
- `junctionId`
- `direction`
- `eventType`

The event type must be `VEHICLE_ARRIVED` or `VEHICLE_CLEARED`.

The REST API should preserve the assessment field names above. Internal domain and Mongoose field names may use camelCase with explicit mapping in the controller or validation layer.

Required behavior:

- Reject malformed payloads.
- Reject unknown directions or disabled junctions.
- Reject unknown vehicle types unless the vehicle type is configured as valid.
- Deduplicate events by `eventId`.
- Process the business effects of an event at most once using Effectively-once event processing through durable idempotency, unique event identifiers, and atomic database transactions.
- `sequenceNo` must increase monotonically per `externalVehicleId` across all junctions. Moving between junctions must not reset the vehicle's sequence number.
- Reject a sequence number lower than or equal to the last successfully processed sequence for that `externalVehicleId`, except for replay of an existing event with the same `eventId`, which must return the previously stored result.
- Sequence gaps are allowed.
- Sequence validation and cursor advancement must be atomic with event processing.
- Safely handle out-of-order `sequenceNo` values. An out-of-order event may be rejected or reconciled only through a documented safe policy; it must not bypass sequence validation or create duplicate business effects.
- Return the existing stored result for duplicate replay with the same `eventId`; duplicate requests must not repeat business effects.
- Prevent queues from becoming negative.
- Serialize updates for a junction.
- Emit an audit entry for accepted and rejected events.

If an arrival references a vehicle record that does not exist, the vehicle service may create or associate the vehicle data from the event. Duplicate event replay must not create duplicate vehicles or queues.

### 3.4 Traffic Scheduling

The scheduler must:

- Score every eligible direction.
- Use queue size.
- Use vehicle priority.
- Use waiting time.
- Use starvation protection.
- Return one deterministic direction.
- Avoid always choosing one frequent high-priority direction.
- Be independent of Express.js and persistence.

The scheduler must not select a direction with no eligible waiting vehicles unless a safe fallback is configured.

A suggested formula is:

```text
score =
  queueSize * queueWeight
  + highestVehiclePriority * priorityWeight
  + waitingSeconds * waitingWeight
  + starvationBonus
```

All weights and starvation thresholds must be configuration data. Equal scores must use a documented deterministic tie-breaker. Example tie-breaker order is direction order and then stable direction name.

### 3.5 Emergency Preemption

- `EMERGENCY` arrival is the highest-priority event.
- It must immediately enter or preserve the safe preemption sequence.
- Emergency mode supersedes automatic scheduling.
- Emergency mode also supersedes manual override.
- The system must not bypass mandatory yellow/all-red timing.
- Emergency must not produce conflicting greens.
- Emergency mode remains active until the corresponding emergency clearance or an explicit configured timeout policy is satisfied.
- Conflicting emergency events must be serialized and evaluated deterministically.

### 3.6 Manual Override

The API must support:

- `MANUAL_GREEN_REQUEST`
- `RETURN_TO_AUTOMATIC`

Manual behavior:

- Manual green requests must use the normal safe transition sequence.
- Manual mode must not create conflicting greens.
- Manual mode must expire after a configurable duration.
- Expiration returns the junction to automatic mode.
- Conflicting operator requests must follow a last-valid-command policy documented for the implementation.
- An emergency arrival suspends manual mode and takes priority.
- After emergency clearance, manual mode may resume only if the override is still active and its expiration has not passed.

### 3.7 State and Controller Requirements

The system must maintain:

- `desiredState`
- `actualState`
- `mode`
- `controllerStatus`
- `activeTransition`
- `pendingControllerCommand`

Supported controller outcomes:

- `ACK`
- `NACK`
- `OFFLINE`
- Delayed ACK

The system must:

- Never interpret successful command dispatch as controller success.
- Keep desired and actual states separate.
- Match ACK/NACK responses to command identifiers.
- Use the required physical sequence `GREEN -> YELLOW (minimum 5 seconds) -> ALL_RED (minimum 2 seconds) -> TARGET_GREEN`.
- Start the YELLOW timer only after a valid controller ACK confirms the YELLOW state.
- Start the ALL_RED timer only after a valid controller ACK confirms the ALL_RED state.
- If an ACK is delayed, the corresponding stage timer must not begin until valid ACK confirmation is received.
- A timer expiring before the required ACK must never authorize the next transition.
- Execute the next stage only when both valid ACK for the previous stage and the minimum hold duration are satisfied.
- Persist stage deadlines so they survive process restarts.
- Controller timeout, NACK, OFFLINE, or uncertain actual state must prevent unsafe advancement and trigger degraded/fail-safe handling.
- Enter `DEGRADED` or `FAIL_SAFE` on timeout.
- Enter `DEGRADED` or `FAIL_SAFE` on desired/actual divergence.
- Handle NACK and OFFLINE safely.
- Record every outcome in the audit log.

### 3.8 Audit Logging

The system must preserve an immutable append-only audit history that includes:

- event type,
- junction,
- direction,
- mode,
- previous state,
- new state,
- source command or event,
- controller response,
- result,
- timestamp,
- actor or service identity,
- rejection reason when applicable.

The history API must support filtering by event type, direction, and mode.

### 3.9 Junction and Traffic State APIs

Required endpoints:

| Method | Endpoint | Purpose |
|---|---|---|
| POST | `/api/telemetry/events` | Submit vehicle arrivals and clearances |
| POST | `/api/junctions/:id/commands` | Submit manual or automatic-mode commands |
| POST | `/api/controller/ack` | Submit controller ACK/NACK/OFFLINE/delayed outcomes |
| POST | `/api/junctions` | Create a junction |
| GET | `/api/junctions` | List junctions |
| GET | `/api/junctions/:id` | Retrieve a junction |
| PATCH | `/api/junctions/:id` | Update junction configuration |
| PATCH | `/api/junctions/:id/status` | Enable or disable a junction |
| GET | `/api/junctions/:id/history` | Retrieve filtered immutable audit history |

Additional read endpoints may be added for UI and testing, but no endpoint may write raw signal states.
No API may directly write raw signal states.

## 4. Non-Functional Requirements

### Reliability

- Safety decisions must work independently of controller success.
- State corruption must be prevented during concurrent requests.
- Persistence failures must not silently report success.
- An interrupted transition must not result in an unsafe transition or direct green-to-green state.
- The system must fail closed: controller or state uncertainty must enter degraded/fail-safe handling.

### Performance and Concurrency

- The system must handle events arriving milliseconds apart.
- Per-junction in-process queues or locks coordinate operations inside one Node.js process only.
- MongoDB transactions and optimistic version checks protect persistent state from stale or conflicting writes across multiple application processes.
- Event idempotency and unique event identifiers prevent duplicate business processing.
- The persistent Outbox must enforce per-junction command ordering across multiple dispatchers.
- A later controller command must not be dispatched while an earlier command remains unresolved.
- A failed command must block subsequent commands until an explicit safe recovery or reconciliation decision is made.
- Controller command delivery may be retried.
- Exactly-once physical controller execution cannot be guaranteed unless the controller supports idempotency or execution-status reconciliation.
- HTTP handlers must not block on timers or wait for controller acknowledgement in-band.
- Queue values must be non-negative.

### Persistence

- Junction state, queues, modes, transitions, and audit history must survive restart.
- Deduplication records must survive restart.
- Desired and actual states must be persisted separately.
- Transition deadlines must be persisted rather than relying solely on in-memory timers.
- MongoDB write failures must be returned as service errors.

### Maintainability

- Domain Engine code must not import Express, Mongoose, or HTTP types.
- Routes must only define endpoints.
- Controllers must only handle HTTP concerns.
- Services must coordinate workflows.
- Persistence must not decide traffic safety.
- Junction and vehicle types must be configuration data.
- Module boundaries must allow unit testing of the domain without MongoDB or HTTP.

## 5. Mandatory Safety Invariants

1. **No conflicting greens**
   - North/South must not be green while East/West is green.
   - The domain state must enforce this invariant at every state and transition.

2. **Mandatory clearance sequence**
   - Every target green change must use:
     - current axis `GREEN`
     - `YELLOW` for a minimum of 5 seconds after a valid ACK confirms the YELLOW state
     - `ALL_RED` for a minimum of 2 seconds after a valid ACK confirms the ALL_RED state
     - target direction axis `GREEN`
   - Direct `GREEN -> GREEN` is forbidden.
   - Delayed ACK, timeout, NACK, OFFLINE, or uncertain actual state prevents advancement and requires degraded/fail-safe handling.
   - A stage timer expiration alone is not sufficient; both the previous stage ACK and minimum hold duration must be satisfied before executing the next stage.

3. **No direct state writes**
   - API clients submit telemetry or commands.
   - They cannot set raw signal values directly.
   - Only domain/controller coordination may create desired signals.

4. **Desired versus actual**
   - Sending a command does not prove execution.
   - Desired and actual states are tracked separately.
   - Divergence or timeout enters fail-safe/degraded mode.

Additional safety rules:

- All active green directions must be mutually compatible.
- The state machine must reject out-of-sequence stage advancement.
- Stale transition timers must not apply after a command or mode change.
- Emergency and manual arbitration must not bypass the clearance sequence.

## 6. Concurrency Requirements

The implementation should use:

- Per-junction in-process queues or locks for coordination inside one Node.js process.
- MongoDB transactions and optimistic locking using a junction or vehicle version for stale/conflicting writes across application processes.
- Unique event deduplication by `eventId` to prevent duplicate business processing.
- Persisted transition identifiers and stage deadlines.
- Re-reading the latest junction state after locking and before mutation.
- A persistent Outbox that serializes commands for each junction across all dispatchers.

Multiple application processes may operate against the same database. MongoDB transactions and optimistic version checks must cause an operation to reload and retry or return a conflict instead of overwriting stale state. Distributed locking is not mandatory.

A later controller command must not be dispatched while an earlier command remains unresolved. A failed command must block subsequent commands until an explicit safe recovery or reconciliation decision is made. Controller delivery may be retried, while effective business-event processing remains provided by durable idempotency and unique event identifiers.

## 7. Crash Recovery Requirements

On startup:

1. Load persisted junction documents.
2. Load active transitions and deadlines.
3. Load controller status and pending commands.
4. Load or reconstruct queues.
5. Determine if deadlines have elapsed.
6. Reconcile desired and actual state conservatively.
7. Resume only safe, expected transition stages for which valid stage ACK persists and both the corresponding minimum hold duration and next-stage authorization are satisfied.
8. Never begin or advance a stage timer solely from elapsed wall-clock time if the required valid controller ACK is missing.
9. Enter fail-safe/degraded mode where controller state is unknown.
10. Register future timeout and transition jobs.
11. Record a recovery audit entry.

The system must not assume that signals remained in a known state across process restart. Actual state is authoritative only after a valid persisted controller acknowledgement or a conservative recovery decision.

## 8. API Requirements

The API must:

- Validate all request bodies.
- Return consistent JSON error responses.
- Use appropriate status codes.
- Reject unsafe commands.
- Keep controller outcomes separate from transport delivery.
- Support filtering for audit history.
- Avoid exposing raw MongoDB internals.
- Preserve effectively-once event processing through durable idempotency, unique event identifiers, and atomic database transactions.
- Duplicate telemetry requests must return the existing event result without repeating business effects.

Recommended response envelope:

```json
{
  "success": true,
  "data": {},
  "error": null
}
```

Error details should include a machine-readable code and readable message.

## 9. Assumptions and Ambiguities

- `sequenceNo` is monotonically scoped across all junctions per `externalVehicleId`; it must not reset when a vehicle moves between junctions.
- Sequence gaps are allowed, while sequence numbers lower than or equal to the vehicle's last successfully processed sequence are rejected except for same-`eventId` replay.
- Sequence validation and cursor advancement are performed atomically with event processing.
- An out-of-order clearance does not produce a negative queue; it is logged and ignored or reconciled only after safe validation.
- Junction identifiers are MongoDB ObjectIds in REST responses.
- The controller timeout duration and ack deadlines are configuration values.
- Yellow and all-red durations are mandatory minimum hold values of 5 and 2 seconds.
- Manual override expiration uses a junction configuration value.
- Emergency mode exits after all emergency vehicles for the requested direction are cleared and no higher-priority event remains.
- If manual and emergency compete, emergency always wins.
- If two manual requests arrive concurrently, the last valid command applied under the junction lock wins.
- Dynamic vehicle types use configuration records or vehicle configuration fields; unknown types are rejected unless explicitly added.

## 10. Submission Requirements

The implementation submission will include:

- Source code.
- `README.md`.
- API collection or API documentation.
- Implementation status.
- Assumptions and unresolved issues.
- AI/tool usage details.
- Remaining work and next steps.

The implementation README must contain the following sections:

1. Architecture and concurrency strategy.
2. Scheduling and state machine rules.
3. Crash recovery protocol.
4. Assumptions, questions, requirement issues, and trade-offs.
5. Implementation status and next steps.
6. AI/tool usage and how any tools were used.
