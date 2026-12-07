# Implementation Plan

## 1. Development Goal

The implementation phase should produce a working, testable backend core. Frontend work is not part of this phase.

Recommended implementation order:

1. Project structure and configuration.
2. Domain Engine foundation.
3. MongoDB models, indexes, and repositories.
4. State machine and safety invariants.
5. Traffic scheduler.
6. Controller adapter contract and Outbox design.
7. Queue and telemetry event processing.
8. Concurrency and MongoDB transaction coordination.
9. Application services.
10. Outbox Dispatcher and controller simulation.
11. Emergency and manual arbitration.
12. REST API routes and controllers.
13. Audit logging and crash recovery.
14. Testing, validation, and documentation.

## 2. Project Structure and Configuration

### What to implement

- Node.js package setup.
- Express application.
- Environment configuration.
- MongoDB/Mongoose connection.
- Base error middleware.
- Request JSON limits.
- Folder structure from `ARCHITECTURE.md`.
- Server startup and graceful shutdown.

### Why

The server, database, and configuration are foundational dependencies for every later module.

### Dependencies

- None before this step.

### Expected outcome

- The application starts.
- `/health` can confirm process and database status.
- Invalid environment configuration fails clearly.
- MongoDB disconnect behavior is visible.

### Test

- Start without required environment values and verify clear failure.
- Start with MongoDB available and verify connection.
- Stop the server and verify no unhandled shutdown failure.

## 3. MongoDB Models and Schemas

### What to implement

- Mongoose schemas and models for:
  - junctions,
  - vehicles,
  - vehicle types,
  - traffic events,
  - traffic states,
    - audit logs,
    - OutboxCommand.
- Required fields and enums.
- Unique and compound indexes.
- Junction version field.
  - Outbox fields for command ID, junction, command type/payload, status, delivery attempts, next retry deadline, processing lease, created and updated timestamps, and resolved/failed information.
  - `OutboxRepository` operations for atomic creation, duplicate-safe lookup, eligible command claiming, lease release/renewal, acknowledgement resolution, temporary failure scheduling, and permanent failure blocking.

### Why

Persistence must match the domain and support validation, deduplication, recovery, and optimistic locking.

### Dependencies

- Project structure and MongoDB configuration.

### Expected outcome

- Models validate invalid documents.
- Indexes are created.
- Duplicate event IDs are rejected.
- Junction versions are initialized.

### Test

- Create valid and invalid documents.
- Verify a duplicate event ID is rejected.
- Verify a negative queue update is rejected or blocked.
- Verify junction code uniqueness.

## 4. Domain Engine Foundation

### What to implement

- Plain JavaScript domain types.
- Junction state object.
- Signal-state representation.
- Domain command and event parsers.
- Domain result type.
- No Express or Mongoose imports.

### Why

Business decisions must be testable and remain independent from infrastructure.

### Dependencies

- Database design, but domain tests should not require MongoDB.

### Expected outcome

- The domain can apply in-memory commands.
- Domain operations return explicit accepted/rejected results.
- Domain state is serializable to Mongoose documents.

### Test

- Unit-test domain creation.
- Verify the domain has no framework imports.
- Run a small in-memory transition.

## 5. State Machine

### What to implement

- Green/yellow/all-red/green stage state.
- Persisted transition ID and stage.
- Dispatch YELLOW and wait for a valid ACK confirming YELLOW.
- Start a persisted minimum 5-second YELLOW hold deadline only after that ACK.
- Persist the YELLOW ACK confirmation timestamp.
- After the deadline expires and the ACK remains valid, dispatch ALL_RED.
- Wait for a valid ACK confirming ALL_RED before starting a persisted minimum 2-second ALL_RED hold deadline.
- Persist the ALL_RED ACK confirmation timestamp.
- After the deadline expires and the ACK remains valid, dispatch TARGET_GREEN.
- Wait for a valid ACK confirming TARGET_GREEN before considering the target signal actual.
- Target-signal calculation.
- Transition timer completion using a fake clock or injectable time provider.
- Stale timer callback rejection and delayed-ACK handling.

### Why

Every green-to-green change must use the clearance sequence.

### Dependencies

- Domain Engine foundation.

### Expected outcome

- A valid transition changes state through each ACK-confirmed stage.
- Direct green-to-green attempts are rejected.
- Stale transition callbacks do not advance the wrong stage.
- Delayed ACK does not start a hold timer early.
- Missing ACK, timeout, NACK, OFFLINE, or uncertain actual state prevents advancement.

### Test

- Advance a north/south green to east/west green.
- Verify YELLOW is held for at least 5 seconds only after valid ACK.
- Verify ALL_RED is held for at least 2 seconds only after valid ACK.
- Verify delayed YELLOW/ALL_RED ACK delays timer start.
- Verify timer expiration without ACK never dispatches the next stage.
- Verify TARGET_GREEN requires ACK before it becomes actual.
- Attempt direct green-to-green and verify rejection.
- Repeat a timer callback and verify no duplicate transition.

## 6. Safety Rules

### What to implement

- No conflicting-green validation.
- Complete green-to-green clearance validation.
- Raw state write rejection.
- Desired/actual divergence checks.
- Fail-safe mode entry.
- Controller timeout enforcement.

### Why

Safety invariants must be centralized and checked by every transition path.

### Dependencies

- Domain Engine and state machine.

### Expected outcome

- No domain operation can return a conflicting green state.
- Unsafe states enter degraded/fail-safe handling.
- Safety checks apply to automatic, emergency, and manual operations.

### Test

- Test north/south and east/west green combinations.
- Test yellow-to-all-red and all-red-to-green transitions.
- Test desired and actual state divergence.
- Test manual, emergency, and automatic attempts to bypass safety.

## 7. Traffic Scheduler

### What to implement

- Vehicle priority configuration.
- Queue scoring.
- Waiting-time calculation.
- Starvation bonus.
- Deterministic tie-breaking.
- Configurable weights.
- Eligibility checks.

### Why

The scheduler chooses the next safe automatic phase without embedding rules in routes or services.

### Dependencies

- Domain state.
- Vehicle type configuration.
- Safety rules.

### Expected outcome

- One deterministic direction is selected.
- Empty and invalid directions are excluded.
- Starvation is represented.
- Score logic is unit-testable.

### Test

- Queue only in one direction.
- Equal scores across directions.
- High waiting time.
- Starvation threshold.
- Emergency queue.
- Active transition prevents scheduling.

### Suggested scoring formula

```text
score =
  queueSize * queueWeight
  + highestPriority * priorityWeight
  + waitingSeconds * waitingWeight
  + starvationBonus
```

The exact weights are configuration values.

## 8. Queue and Event Processing

### What to implement

- Vehicle arrival processing.
- Vehicle clearance processing.
- Event ID deduplication and replay of the existing stored result.
- Sequence number storage and monotonic cursor validation per `externalVehicleId` across all junctions.
- Sequence gaps allowed; equal or lower sequence numbers rejected except for same-`eventId` replay.
- Negative-queue protection.
- Unknown vehicle type rejection.
- Out-of-order event handling.
- Accepted-event transaction coordination for deduplication claim, cursor update, vehicle update, queue update, event status, optional Outbox command, and audit entry.
- Rejected-event transaction outcome with audit only and no operational queue or signal mutation.
- Duplicate-key and optimistic concurrency handling by re-reading existing data outside aborted transactions and retrying only when appropriate.
- For each accepted telemetry event, commit atomically where applicable:
  - Event deduplication/claim.
  - Vehicle sequence cursor validation and advancement.
  - Vehicle record update.
  - Junction queue update.
  - Traffic event processing status.
  - Corresponding Outbox command creation if a controller action is required.
  - Corresponding audit entry.
- Roll back the transaction if any required operation fails, without partial queue, vehicle, event, Outbox, or audit effects.
- MongoDB transactions require a replica set or sharded deployment.
- Duplicate `eventId` detection must occur before sequence validation and must return the existing stored result.
- Sequence numbers are monotonically increasing per `externalVehicleId` across all junctions; sequence gaps are allowed.

### Why

Telemetry is the primary external data feed and must be idempotent.

### Dependencies

- Traffic models.
- Domain Engine.
- Scheduling configuration.
- MongoDB replica-set or sharded transaction support.

### Expected outcome

- A replayed event has no effect.
- A clearance cannot reduce a count below zero.
- Arrivals and clearances update active vehicle data consistently.
- Accepted events trigger scheduling decisions.

### Test

- Duplicate event ID replay.
- Same vehicle events across different junctions.
- Concurrent sequence updates.
- Transaction rollback after partial workflow failure.
- Out-of-order sequence numbers.
- Clearance without arrival.
- Arrival and clearance milliseconds apart.
- Unknown vehicle type.
- Two clearances for the same vehicle.

## 9. Concurrency Management

### What to implement

- Per-junction lock manager.
- Lock release guarantees.
- MongoDB transactions for accepted event workflows.
- Junction and vehicle optimistic version checks across application processes.
- Unique event ID index handling.
- Stale transition/ACK verification.
- Coordination of Outbox command creation in the same transaction as the business state change.
- Safe re-read/retry or conflict after duplicate-key or optimistic concurrency conflicts.

### Why

Concurrent requests must not corrupt queue or signal state.

### Dependencies

- Junction repository.
- Telemetry event model.
- Application service structure.
- MongoDB transaction support.

### Expected outcome

- A junction operation is serialized.
- Stale junction saves fail or retry.
- Duplicate events are never applied twice.
- Timer callbacks cannot corrupt the state.

### Test

- Fire 20 arrivals to the same junction simultaneously.
- Fire emergency, truck, and manual commands together.
- Verify one accepted event for each unique event ID.
- Force an optimistic-lock mismatch and verify reload/retry or conflict.
- Verify an aborted transaction leaves no partial vehicle, queue, event, audit, or Outbox state.

## 10. Application Services

### What to implement

- `TelemetryService`
- `JunctionService`
- `ControllerService`
- `RecoveryService`
- Application error classes.
- Controller adapter contract and command interface.
- Outbox persistence and dispatch contracts.
- Stable unique command ID generation for each new logical command.
- Reuse of the command ID for retries.
- Application workflow methods that persist junction state, audit entries, and Outbox commands atomically where applicable.

### Why

Services coordinate HTTP-independent workflows across domain and persistence.

### Dependencies

- Persistence repositories.
- Domain Engine.
- Concurrency manager.
- Controller adapter contract.
- Outbox persistence contract.

### Expected outcome

- Routes contain little workflow logic.
- Services acquire locks and persist atomic operation outcomes.
- Controller and timer operations use the same mutation flow.

### Test

- Duplicate telemetry.
- Invalid manual command.
- Emergency preemption.
- Controller timeout.
- Junction creation.

## 11. REST API Routes and Controllers

### What to implement

- `POST /api/telemetry/events`
- `POST /api/junctions/:id/commands`
- `POST /api/controller/ack`
- `POST /api/junctions`
- `GET /api/junctions`
- `GET /api/junctions/:id`
- `PATCH /api/junctions/:id`
- `PATCH /api/junctions/:id/status`
- `GET /api/junctions/:id/history`
- Validation middleware.
- Consistent error middleware.
- Optional read endpoint for junction state.

### Why

The API exposes the backend to operators and tests.

### Dependencies

- Application services.
- Controller model and audit repository.

### Expected outcome

- Routes call controllers.
- Controllers call services.
- Raw signal writes are unavailable.
- Junction configuration updates do not write raw signal states.
- Unsafe configuration updates are rejected during active transitions or unresolved commands unless a documented safe policy permits them.
- Junction enable/disable operations follow documented safe operational rules.
- Controller routes do not contain domain or persistence business logic.
- API validation is clear.
- Audit filtering works.

### Test

- Malformed payload.
- Unknown junction.
- Unsupported command.
- Duplicate event.
- History filtering.
- Controller ACK/NACK/OFFLINE.

## 12. Controller Simulation

### What to implement

- Adapter for desired-state command dispatch.
- Command ID generation.
- ACK/NACK/OFFLINE outcome handling.
- Delayed ACK behavior.
- ACK deadline tracking.
- Optional controller status controls.
- Concrete Controller Adapter implementation after application-service contracts exist.
- `OutboxDispatcher` implementation for claiming and dispatching OutboxCommand records.
- Safe claiming that prevents concurrent dispatch of the same command.
- Per-junction ordering across multiple dispatcher instances.
- No later-command dispatch while an earlier command remains unresolved.
- Temporary failure retry using persisted `nextRetryAt`.
- Lease-expiration recovery for abandoned `PROCESSING` commands.
- FAILED command blocking until explicit safe recovery or reconciliation.
- Stable command ID reuse across retries.
- Dispatcher safety decisions remain limited to transport and ordering; traffic safety stays in domain/application logic.
- MongoDB transactions and the Outbox ensure durable, effectively-once business processing and delivery coordination, but they do not guarantee exactly-once physical controller execution; reconciliation or controller idempotency is required for that guarantee.

### Why

The controller adapter demonstrates that dispatch is not execution.

### Dependencies

- Application service and Outbox contracts.
- Outbox repository.
- State machine.

### Expected outcome

- Desired state is separate from actual state.
- ACK updates actual state.
- NACK and OFFLINE enter degraded mode.
- Timeout enters fail-safe/degraded mode.

### Test

- ACK before deadline.
- ACK after deadline.
- NACK.
- OFFLINE.
- Simultaneous ACK and mode change.
- Desired/actual mismatch.
- Duplicate dispatch attempts.
- Two dispatchers claiming concurrently.
- Per-junction ordering.
- Temporary failure and retry.
- Lease expiration and abandoned command recovery.
- Failed command blocking later commands.
- Stable command ID across retries.

## 13. Audit Logging

### What to implement

- Append-only audit repository.
- Audit entries for:
  - accepted/rejected telemetry,
  - manual commands,
  - state transitions,
  - emergency events,
  - controller outcomes,
  - recovery actions.
- History filters.

### Why

Audit logs provide operational evidence and assessment traceability.

### Dependencies

- Audit model.
- Application services.
- Mongoose persistence.

### Expected outcome

- Every important operation is recorded.
- Rejected operations include a reason.
- History can be filtered.

### Test

- Create and reject events.
- Filter by event type, direction, and mode.
- Verify audit entries do not mutate after creation.
- Verify controller ACK/NACK entries.

## 14. Emergency and Manual Override

### What to implement

- Emergency mode entry.
- Emergency direction handling.
- Manual override storage and expiry.
- Conflicting operator command policy.
- Emergency/manual arbitration.
- Return to automatic.

### Why

Safety and operational priorities are core domain behavior.

### Dependencies

- State machine.
- Safety rules.
- Scheduler.
- Controller state.

### Expected outcome

- Emergency overrides manual and automatic phases.
- Manual green uses the clearance sequence.
- Manual override expires.
- Emergency clearance restores the valid prior mode.

### Test

- Emergency during automatic mode.
- Emergency during manual mode.
- Two manual commands.
- Manual override expiry.
- Return to automatic.

## 15. Crash Recovery

### What to implement

- Startup recovery pass.
- Active transition restoration.
- Pending Outbox command restoration.
- Abandoned PROCESSING commands with expired leases.
- DISPATCHED commands awaiting ACK.
- Retry deadline restoration.
- Per-junction command ordering.
- Failed commands requiring explicit reconciliation.
- ACK confirmation timestamp and stage-deadline reconstruction.
- Manual override expiry restoration.
- Emergency state restoration.
- Fail-safe/degraded entry for unknown actual state.
- Recovery audit entries.

### Why

The assessment requires state and behavior to survive process restart.

### Dependencies

- Persistence.
- State machine.
- Controller status handling.
- Background timer scheduling.

### Expected outcome

- The system reconstructs known state and deadlines.
- An expired transition does not resume unsafely.
- Unknown actual state is degraded.
- Stale timers are ignored.

### Test

- Kill process during YELLOW.
- Restart and verify recovery state.
- Kill process during ALL_RED.
- Kill process with pending ACK.
- Restart with abandoned PROCESSING command and verify lease recovery.
- Restart with DISPATCHED command and verify ACK timeout handling.
- Verify retry deadlines and per-junction ordering survive restart.
- Verify failed-command blocking remains until reconciliation.
- Verify persisted ACK timestamps correctly reconstruct hold remaining time.
- Verify manual override expiry and emergency state during restart.
- Verify no direct green-to-green after recovery.

## 16. Testing and Validation

### Unit tests

- Safety invariants.
- Mandatory transition sequence.
- Delayed YELLOW ACK and ACK-driven timer start.
- Delayed ALL_RED ACK and ACK-driven timer start.
- Timer expiration without ACK.
- Stale timer callbacks.
- Restart during YELLOW or ALL_RED hold.
- Scheduling formula.
- Queue operations.
- Waiting time.
- Starvation.
- Emergency preemption.
- Manual arbitration.
- ACK/NACK/OFFLINE handling.
- Desired/actual divergence.

### Integration tests

- Express route to MongoDB.
- Telemetry idempotency.
- Duplicate event replay.
- Same vehicle events across different junctions.
- Transaction rollback after partial workflow failure.
- Junction optimistic-lock conflicts.
- Concurrent dispatcher and controller ACK handling.
- Junction creation.
- Concurrent event handling.
- History filtering.
- Controller ACK flow.
- Recovery startup.

### API validation

- API collection or documented request/response examples.
- Rejection status codes.
- Duplicate event behavior.
- Raw signal write prevention.

### Minimum acceptance test

The core passes only if all of the following are demonstrated:

1. A north/south green transition to east/west follows yellow/all-red/green.
2. Conflicting greens are impossible.
3. Repeated telemetry event IDs apply once.
4. Clearances do not produce negative queues.
5. Emergency overrides manual mode.
6. Manual expiration returns to automatic.
7. ACK, NACK, OFFLINE, timeout, and delayed ACK behave consistently.
8. A concurrent stress test leaves consistent state.
9. Restart recovery leaves junction state safe.
10. Audit history is persistent and filterable.
11. Persistent Outbox ordering and ACK-based timing prevent unsafe advancement.
12. Accepted telemetry workflows commit atomically; duplicate replay repeats no business effects.

## 17. Suggested 5-6 Hour Sequence

### Hours 0-1: Foundation

- Project structure.
- Environment configuration.
- MongoDB connection.
- Junction, vehicle, telemetry, audit, and Outbox models.
- Basic repositories.

### Hours 1-2: Domain Core

- Safety rules.
- Signal state.
- Mandatory state machine.
- ACK-confirmed YELLOW/ALL_RED holds using an injectable clock.
- Queue operations.
- Scheduler.

### Hours 2-3: Events and Concurrency

- Telemetry route and service.
- Durable deduplication and atomic sequence/queue processing.
- Per-junction lock.
- Optimistic locking.
- Basic audit persistence.

### Hours 3-4: Manual and Controller

- Manual commands.
- Controller ACK/NACK/OFFLINE.
- Persistent Outbox and dispatcher.
- Controller simulation and retry handling.
- Desired/actual reconciliation.
- Emergency preemption.
- Transition timers.

### Hours 4-5: API and Recovery

- Junction create/list/retrieve/update/status endpoints.
- History filters.
- Startup recovery pass.
- Pending and DISPATCHED Outbox command recovery.
- Controller timeout handling.
- Error middleware.

### Hours 5-6: Validation

- Domain unit tests.
- API smoke tests.
- Concurrent stress test.
- Crash-restart test.
- README/API documentation and implementation status.

If time is limited, the core priority order is:

1. Dynamically configured junction.
2. Domain safety invariants and ACK-based transition state machine.
3. Telemetry ingestion with durable idempotency.
4. MongoDB transaction and concurrency protection.
5. Persistent Outbox and controller simulation.
6. Emergency preemption.
7. Basic audit logging and crash recovery.

Advanced manual override behavior, additional read APIs, and extended fault-injection scenarios are subsequent work if the assessment time is limited. Mandatory safety requirements must not be weakened. Any incomplete feature must be reported clearly in the implementation status.

## 18. Implementation Status Convention

The final implementation README should classify each feature as:

- completed,
- partially completed,
- designed but not implemented,
- not implemented.

The README should include:

- assumptions,
- unresolved ambiguities,
- trade-offs,
- AI/tool usage,
- completed and remaining work,
- next implementation steps.
