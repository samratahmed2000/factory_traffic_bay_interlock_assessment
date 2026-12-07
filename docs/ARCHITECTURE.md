# Backend Architecture

## 1. Architectural Summary

The system follows this execution flow:

```text
REST Route
  -> Controller
  -> Application Service
  -> Domain Engine
  -> Persistence Layer
  -> MongoDB
```

Controller acknowledgement, timer, and telemetry events may enter the architecture through services rather than HTTP routes. The internal flow remains:

```text
Event or Command
  -> Application Service
  -> Concurrency Lock
  -> Domain Engine
  -> Persistence Repositories
  -> MongoDB
```

The architecture is modular but intentionally small. It does not require microservices, dependency injection containers, event buses, or domain frameworks.

Controller commands use a Persistent Outbox. The Domain Engine generates a command, and the application workflow persists the Junction state change and Outbox command in the same MongoDB transaction. An `Outbox Dispatcher` later dispatches the command and reconciles delivery status.

## 2. Layer Responsibilities

### 2.1 REST API Layer

Routes define Express endpoints and select controllers.

Controllers:

- validate Express request and parameter shape,
- call one application service,
- translate service results into HTTP responses,
- avoid traffic-rule decisions,
- avoid direct MongoDB access,
- return consistent errors.

Routes are responsible for HTTP endpoint definitions, middleware registration, and controller binding.

### 2.2 Application Services

Application services coordinate workflows across the domain and persistence layers.

They:

- acquire junction concurrency locks,
- load and save junction state,
- call domain functions,
- append audit records,
- persist Outbox commands for controller delivery,
- schedule in-process timers,
- translate infrastructure failures into application errors.

Example services:

- `TelemetryService`
- `JunctionService`
- `ControllerService`
- `RecoveryService`

Services must not implement signal safety rules; safety rules belong in the Domain Engine.

### 2.3 Domain Engine

The Domain Engine is a plain JavaScript module set with no Express or Mongoose imports.

It contains:

- junction state representation,
- traffic state machine,
- safety invariants,
- scheduling,
- queue operations,
- emergency arbitration,
- manual override arbitration,
- desired/actual state reconciliation,
- controller outcome validation,
- recovery decisions.

The Domain Engine may return events or commands describing what the service should persist or dispatch. It must not write MongoDB documents or call HTTP APIs.

### 2.4 Persistence Layer

The persistence layer owns Mongoose models and repository methods.

Repositories:

- load MongoDB documents,
- map documents to domain state,
- persist domain state,
- append audit records,
- process deduplication records,
- apply optimistic concurrency updates.

Repositories must not make scheduling or safety decisions.

The Persistence Layer also includes an `OutboxCommand` Mongoose model and an `OutboxRepository`.

`OutboxCommand` represents one deliverable controller command. It contains at least:

- a command identifier,
- junction identifier,
- desired signal state,
- current delivery status,
- delivery attempts,
- next retry deadline,
- last error,
- command ordering position or sequence,
- acknowledgements or completion status,
- created and updated timestamps.

`OutboxRepository` provides Outbox-specific operations without containing traffic safety rules, such as creating commands, selecting eligible pending commands, claiming abandoned or expired commands, updating delivery status, and marking acknowledgements.

### 2.5 Concurrency Management

Concurrency management owns per-junction serialization.

It provides a simple lock keyed by junction identifier. Every operation that mutates a junction must acquire the same lock. The lock ensures a request, timer callback, telemetry event, or controller acknowledgement sees a consistent in-memory operation order.

MongoDB optimistic locking provides protection against stale writes and multiple application processes.

Junction state updates and newly created Outbox commands must be persisted atomically using a MongoDB transaction. MongoDB transaction support requires the database deployment to use a replica set or sharded cluster. An in-process lock and optimistic Junction version remain useful for application concurrency, but they do not replace transaction guarantees for persistence.

### 2.6 Controller Adapter

The controller adapter models command delivery and is replaceable in future implementations.

It:

- receives desired signal state commands,
- receives the existing Outbox command identifier,
- dispatches to the simulation,
- recognizes ACK/NACK/OFFLINE/delayed ACK,
- associates responses with commands,
- reports timeout through the service flow.

The HTTP controller acknowledgement endpoint does not directly update desired or actual signals. It calls `ControllerService`, which validates the response and invokes domain logic.

### 2.7 Outbox Dispatcher

The `Outbox Dispatcher` is a small application component that provides reliable delivery from MongoDB to the Controller Adapter.

It:

- retrieves pending commands from the `outbox_commands` collection,
- claims eligible commands before dispatch,
- dispatches commands to the Controller Adapter,
- tracks `PENDING`, `PROCESSING`, `DISPATCHED`, `ACKNOWLEDGED`, and `FAILED` delivery status,
- retries temporary failures using a bounded retry policy,
- stops repeated retries after the configured retry or acknowledgement deadline,
- recovers pending or abandoned commands after server restart,
- uses the command identifier for duplicate execution protection,
- preserves command ordering for each junction.

The dispatcher does not decide traffic safety or state-machine transitions. It only delivers an already-approved desired-state command and reports the delivery outcome. Controller acknowledgement processing remains in `ControllerService` and the Domain Engine.

## 3. Request Processing Flow

### 3.1 Telemetry Request

```text
POST /api/telemetry/events
  -> telemetry route
  -> telemetry controller
  -> validation middleware/controller
  -> TelemetryService
  -> per-junction lock
  -> repository checks eventId before sequence validation
  -> MongoDB transaction
       claim or return existing event result
       validate sequence and advance vehicle cursor when accepted
       update vehicle, Junction queue/state, and event status
       create corresponding Outbox command if required
       append the corresponding accepted/rejected audit entry
  -> return stored duplicate/replay result or transaction outcome
  -> if a controller command was committed:
       Outbox Dispatcher
       Controller Adapter
  -> controller response
```

Duplicate events are detected before domain mutation.

### 3.2 Manual Command

```text
POST /api/junctions/:id/commands
  -> junction route
  -> junction controller
  -> JunctionService
  -> per-junction lock
  -> repository load
  -> domain command validation
  -> transition/override update
  -> Domain Engine returns controller command
  -> MongoDB transaction
       junction state save
       OutboxRepository creates Outbox command
  -> Outbox Dispatcher
  -> Controller Adapter
  -> delivery status update
  -> audit append
  -> controller response
```

Raw signal values are never accepted. The transaction makes Junction state and the corresponding delivery command durable together.

The complete controller-command flow is:

```text
Application Service
  -> Domain Engine
  -> MongoDB Transaction (Junction State + Outbox Command)
  -> Outbox Dispatcher
  -> Controller Adapter
```

The Domain Engine generates and returns controller commands but never accesses the database or Outbox.

### 3.3 Controller ACK

```text
POST /api/controller/ack
  -> controller route
  -> controller
  -> ControllerService
  -> command lookup
  -> per-junction lock
  -> repository load
  -> domain reconciliation
  -> MongoDB transaction
       Junction actual-state update
       OutboxRepository marks ACKNOWLEDGED or reconciles failure
  -> audit append
  -> controller response
```

### 3.4 Transition Timer

```text
Transition deadline reached
  -> recovery/timer service
  -> per-junction lock
  -> repository load
  -> verify transition ID and stage
  -> verify matching stage command is acknowledged
  -> verify ACK-confirmed actual state matches the stage
  -> verify stage ACK confirmation timestamp and deadline
  -> refuse advancement if ACK is missing, stale, timed out, NACKED, OFFLINE, or uncertain
  -> domain stage advancement
  -> Domain Engine returns desired-state command
  -> MongoDB transaction
       persist next state and deadline
       OutboxRepository creates Outbox command
  -> Outbox Dispatcher
  -> Controller Adapter
  -> append audit record
```

Timers must never call blocking sleep functions. Timer callbacks acquire the standard junction lock.

## 4. Module Organization

```text
src/
  app.js
  server.js
  config/
    env.js
    mongo.js
  api/
    routes/
    controllers/
    middleware/
    validators/
  application/
    telemetryService.js
    junctionService.js
    controllerService.js
    recoveryService.js
  domain/
    junction/
    stateMachine/
    safety/
    scheduler/
    traffic/
    controller/
  concurrency/
    junctionLockManager.js
  persistence/
    models/
      OutboxCommand.model.js
    repositories/
      OutboxRepository.js
  controller/
    controllerAdapter.js
  dispatcher/
    OutboxDispatcher.js
  utils/
tests/
  domain/
  application/
  api/
```

The exact file names may be simplified. The key requirement is that each major responsibility remains in a separate module.

`OutboxService.js` is not required at this stage. `OutboxRepository` may be called directly by application services and the `Outbox Dispatcher`, keeping the architecture smaller.

## 5. Component Interactions

| Caller | Callee | Allowed interaction |
|---|---|---|
| Route | Controller | HTTP routing |
| Controller | Application Service | Workflow call |
| Application Service | Lock Manager | Acquire/release junction lock |
| Application Service | Domain Engine | Apply commands and events |
| Application Service | Repository | Load/save Junction and audit state |
| Application Service | Outbox Repository | Atomically persist Outbox commands |
| Outbox Dispatcher | Outbox Repository | Claim and update command status |
| Outbox Dispatcher | Controller Adapter | Dispatch controller commands |
| Controller Adapter | Controller Service | Report ACK/NACK/OFFLINE/timeout |
| Domain Engine | None | Pure types and domain helpers only |
| Repository | Mongoose | Database operations only |

No lower layer should import or return Express objects.

## 6. Concurrency Architecture

### Per-junction lock

Use a lock map keyed by junction ObjectId string:

1. Acquire the junction lock.
2. Load the junction and active state.
3. Apply the domain operation.
4. Save with an expected version.
5. Append audit entries.
6. Release the lock.

The lock prevents millisecond-level operations from interleaving inside one Node process.

### Optimistic versioning

Every junction document has a version field. Repository updates use:

- the junction identifier,
- the expected version,
- the complete permitted state update.

If MongoDB reports no matching document, the operation is stale and must reload and retry, or return a concurrency conflict.

### Telemetry deduplication

The `traffic_events` collection uses a unique index on `eventId`. The service must:

1. check or insert the event ID,
2. ensure exactly one operation claims the event,
3. process the event while the junction lock is held,
4. record the processed outcome.

MongoDB unique-index enforcement is the final exact-once protection.

### Timer and command serialization

Transition callbacks and controller acknowledgements use the same per-junction lock. A stale, duplicate, or late transition callback must verify the active transition ID, current stage, matching acknowledged stage command, ACK-confirmed actual state, and elapsed stage deadline before changing state.

For YELLOW, the persisted minimum 5000 ms deadline starts only after a valid YELLOW ACK. For ALL_RED, the persisted minimum 2000 ms deadline starts only after a valid ALL_RED ACK. A pending or unacknowledged command has no active hold deadline. Timer expiration never replaces the ACK requirement, and ACK confirmation never bypasses the minimum hold duration.

### Outbox command ordering

Outbox commands must be ordered for each junction. The domain operation uses a persisted junction version or command sequence to assign a monotonic order. The dispatcher claims commands in order and does not dispatch a later command while an earlier command for the same junction remains pending or processing.

Command status transitions are:

```text
PENDING -> PROCESSING -> DISPATCHED
PROCESSING -> PENDING (confirmed-not-dispatched safe retry only)
PENDING -> PENDING (temporary failure; persisted nextRetryAt)
DISPATCHED -> ACKNOWLEDGED (valid matching ACK)
DISPATCHED -> FAILED (ACK timeout, permanent NACK/OFFLINE, or terminal reconciliation)
PENDING/PROCESSING -> FAILED (retry exhaustion or other permanent terminal failure)
```

`PENDING` represents a new command or retryable command waiting for dispatch. Temporary transport or processing failures return it to `PENDING` with a persisted `nextRetryAt`; they must not leave ordinary retries in `FAILED`.

`PROCESSING` represents a dispatcher lease. It is uncertain execution evidence, not confirmed dispatch failure. An expired `PROCESSING` lease must become terminal `FAILED/STALE`, preserve the uncertain evidence, block later commands, and require reconciliation; it must never be blindly returned to `PENDING`.

`DISPATCHED` represents controller delivery awaiting a valid matching outcome/ACK. ACK timeout and reconciliation follow the controller failure policy.

`ACKNOWLEDGED` requires a valid matching ACK confirming the actual signal state.

`FAILED` is terminal pending explicit safe recovery or reconciliation. Permanent NACK, retry exhaustion, ACK timeout, permanent OFFLINE, uncertain expired leases, or another terminal failure enters `FAILED` and blocks later commands for the same junction. Retries always reuse the stable command ID and per-junction order. The configured/default maximum delivery attempt count is `MAX_DELIVERY_ATTEMPTS`, default `3`, validated as a positive integer. Only confirmed-not-dispatched failures may use bounded retries. The architecture does not claim exactly-once physical controller execution.

## 7. Error Handling Strategy

Use application errors with machine-readable codes:

- `VALIDATION_ERROR`
- `JUNCTION_NOT_FOUND`
- `VEHICLE_TYPE_NOT_FOUND`
- `DUPLICATE_EVENT`
- `UNSAFE_COMMAND`
- `CONFLICTING_COMMAND`
- `CONTROLLER_TIMEOUT`
- `CONTROLLER_DIVERGENCE`
- `CONTROLLER_OFFLINE`
- `CONCURRENT_UPDATE`
- `PERSISTENCE_ERROR`
- `TRANSITION_NOT_FOUND`
- `OUTBOX_DISPATCH_FAILED`
- `OUTBOX_RETRY_LIMIT_REACHED`

Controllers map these codes to HTTP statuses:

| Status | Use |
|---|---|
| 400 | Invalid or malformed request |
| 404 | Missing junction or resource |
| 409 | Stale update or rejected state conflict |
| 422 | Semantically invalid or duplicate event |
| 503 | Persistence/controller unavailable |
| 500 | Unexpected infrastructure error |

The API should not expose stack traces. Logs may include operation and correlation identifiers.

## 8. Persistence Coordination

The service and repository must ensure state changes and Outbox commands describe the same operation.

When the Domain Engine approves a controller command:

1. the application service acquires the junction lock,
2. the latest Junction document is loaded,
3. the Domain Engine produces the new Junction state and controller command,
4. a MongoDB transaction updates the Junction and creates the Outbox command,
5. the transaction commits both changes or neither change,
6. the corresponding audit entry is committed in the same transaction,
7. the Outbox Dispatcher retrieves the durable command asynchronously.

Junction state and Outbox command persistence is mandatory whenever a domain operation requires a controller command. The Junction state change and corresponding Outbox command therefore cannot be partially committed.

For every accepted telemetry event, the following operations must commit atomically in the same MongoDB transaction where applicable:

- event deduplication/claim,
- vehicle sequence-cursor validation and advancement,
- vehicle record update,
- Junction queue/state update,
- traffic event processing status,
- corresponding Outbox command creation,
- corresponding audit entry.

If any required operation fails, the transaction rolls back without partial business effects.

For a rejected telemetry event, the rejection result and audit entry are committed, but no operational queue, signal, vehicle activity, or sequence cursor is mutated. A duplicate `eventId` replay returns the existing stored result and performs no business mutation.

MongoDB transactions require a replica set or sharded cluster. This must be stated in deployment documentation. If the core is run with a standalone MongoDB instance, transaction-based delivery cannot be enabled and the implementation must use another assessed limitation or explicitly reject startup rather than silently losing delivery guarantees.

The Junction version and per-junction lock remain in place for concurrency. The Outbox ID is the command-level idempotency key: the Controller Adapter and dispatcher must ignore or de-duplicate delivery attempts with the same Outbox command ID.

Crash recovery must persist transition deadlines and pending commands. In-memory timers are only scheduling accelerators.

## 9. Recovery Architecture

The `RecoveryService` is run by the server startup process.

It:

1. loads active junctions,
2. detects active transitions,
3. compares persisted stage and ACK deadlines against current time,
4. verifies stage-specific ACK confirmation and confirmed actual state,
5. acquires the junction lock,
6. applies only a domain recovery decision authorized by valid ACK and minimum hold state,
7. persists new state,
8. records recovery audit entries,
9. registers only remaining transition timers.

Recovery must never assume a physical signal state changed merely because a timer elapsed.

The `Outbox Dispatcher` performs a separate startup recovery pass:

1. inspect commands with `PENDING`, `PROCESSING`, `DISPATCHED`, or an expired retry status,
2. convert abandoned `PROCESSING` commands to terminal `FAILED/STALE` because execution is uncertain,
3. preserve the original command ID and junction order,
4. restore a bounded retry deadline in `PENDING` using `nextRetryAt` only for confirmed-not-dispatched commands,
5. resume dispatching only commands eligible for delivery,
6. keep acknowledged commands as `ACKNOWLEDGED` and do not resend them,
7. mark commands as `FAILED` only for permanent NACK/OFFLINE, retry exhaustion, or another terminal reconciliation result,
8. keep `FAILED` commands blocking later commands until explicit safe recovery/reconciliation closes or supersedes them.

If the process stops after an Outbox command is dispatched but before an acknowledgement is received, or if a `PROCESSING` lease expires, the command is an uncertain execution outcome. It must become terminal `FAILED/STALE`, preserve uncertainty evidence, block later commands, and require reconciliation. It must not return blindly to `PENDING` or be retried.

The Controller Adapter dispatch uses the Outbox command ID. A repeated delivery attempt is still represented by the same command ID and must be idempotent at the controller boundary.

Acknowledgement reconciliation works as follows:

- `ACK` includes or maps to the original command ID; `ControllerService` updates actual state only after the command is matched,
- matching `ACK` changes Outbox status to `ACKNOWLEDGED`,
- desired and actual states are compared in the Domain Engine,
- `NACK` or `OFFLINE` marks controller failure and enters the existing degraded/fail-safe policy,
- missing acknowledgement before the persisted deadline enters controller timeout handling,
- a late acknowledgement is matched but rejected as stale when the command timeout has already been processed.

## 10. Recommended Project Boundaries

### What is framework-independent

- state machine,
- safety rules,
- scheduling,
- queue behavior,
- emergency rules,
- manual rules,
- controller-state reconciliation.

### What is framework-dependent

- Express routes,
- Express controllers,
- Mongoose models,
- MongoDB repositories,
- HTTP validation,
- process startup,
- timer scheduling,
- Outbox Dispatcher,
- Controller Adapter.
