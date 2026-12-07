# Domain Logic

## 1. Domain Boundary

The Domain Engine owns all traffic decisions. It must not import Express.js, Mongoose, timers, HTTP types, or MongoDB documents.

It receives plain domain events and returns domain results such as:

- accepted or rejected,
- new mode,
- desired state,
- actual-state expectations,
- transition stage,
- controller command,
- audit reason,
- queue changes.

Persistence and timer dispatch happen after the domain result is calculated.

## 2. Directions and Signals

The assessment requires:

- North/South green
- East/West green

North and South may be green together. East and West may be green together.

The domain must use a generic directional model. Junction configuration determines:

- valid directions,
- direction groups or axes,
- default active axis,
- whether both directions in an axis are active together.

The implementation must not hardcode `NORTH` as the only lawful default or `Junction A` as the only owner of logic.

## 3. Traffic States

The supported logical modes are:

- `AUTOMATIC`
- `MANUAL`
- `EMERGENCY`
- `DEGRADED`

The signal state includes a state for each configured direction:

- `GREEN`
- `YELLOW`
- `RED`

The aggregate operational stages are:

- `GREEN`
- `YELLOW`
- `ALL_RED`
- `TARGET_GREEN`

No raw signal state can be supplied by the API.

## 4. Mandatory Traffic State Machine

Every green-to-green transition must follow:

```text
CURRENT GREEN
  -> YELLOW for 5 seconds
  -> ALL_RED for 2 seconds
  -> TARGET GREEN
```

The exact stages are:

1. `GREEN`
2. `YELLOW`
3. `ALL_RED`
4. `TARGET_GREEN`

The target green stage sets the selected axis green and all conflicting directions red.

### Mandatory state machine rules

- Direct green-to-green transitions are forbidden.
- A transition cannot start while another transition is active.
- If a stage is not expected, the timer callback is stale and ignored.
- YELLOW requires 5 seconds.
- ALL_RED requires 2 seconds.
- Timers use deadlines, not blocking sleep calls.
- Controller command ACK and desired/actual reconciliation do not shorten the clearance durations.
- Emergency preemption cannot bypass YELLOW or ALL_RED.
- A timer callback must acquire the junction lock before advancing.
- A timer callback may advance only after valid ACK confirmation and deadline expiration; neither condition alone is sufficient.

## 5. Safety Invariants

The Domain Engine must enforce every invariant before and after a state change.

### Hard invariant: no conflicting greens

Two incompatible axes must never be green together.

North/South and East/West are incompatible for the default junction model.

The engine must validate the complete next signal state, not only the newly changed direction.

### Hard invariant: mandatory clearance

Every phase change must:

- move the departing axis to yellow,
- hold all-red,
- move the target axis to green.

A controller cannot be sent a direct green-to-green desired state.

### Hard invariant: no raw state writes

The API may request:

- a manual green,
- return to automatic,
- a vehicle arrival,
- a vehicle clearance,
- a controller response.

It may not set `NORTH=GREEN` or any equivalent raw signal state.

### Hard invariant: desired and actual must agree

Desired and actual states are separate fields.

- Dispatching a desired-state command is not execution.
- Missing ACK before timeout enters DEGRADED or FAIL_SAFE.
- NACK enters DEGRADED or FAIL_SAFE.
- OFFLINE enters DEGRADED or FAIL_SAFE.
- Actual state differing from desired state enters DEGRADED or FAIL_SAFE.
- The domain must reject a second unsafe command while degraded unless the command is a safe recovery command.

## 6. Vehicle Priority System

Vehicle types are configured data.

The default priority order is:

| Type | Priority |
|---|---:|
| EMERGENCY | 100 |
| TRUCK | 70 |
| FORKLIFT | 50 |
| EMPLOYEE_VEHICLE | 20 |

Vehicle priority must be:

- loaded from configuration,
- usable in scheduling,
- usable in emergency detection,
- not hardcoded in `if/else` domain branches.

The system may add a new vehicle type with:

- key,
- display name,
- numeric priority,
- enabled flag,
- optional preemption level.

The Domain Engine must process unknown types as invalid unless the type exists in configuration.

## 7. Queue Management

Each direction maintains:

- count,
- first arrival time,
- set of active vehicle IDs,
- optional sequence information.

Arrival behavior:

1. Validate the event.
2. Deduplicate event ID.
3. Ensure the vehicle is not already counted for the direction.
4. Increment count by one.
5. Record waiting start if count was zero.
6. Persist queue and event.

Clearance behavior:

1. Validate the event.
2. Deduplicate event ID.
3. If the vehicle is not counted, do not decrement below zero.
4. If counted, decrement once.
5. If count becomes zero, clear the waiting start.
6. Persist queue and event.

Queue counts must never be negative.

Out-of-order sequence numbers must not override newer processed state. The event log may detect gaps, but the system must not reorder or mutate historical event records.

The authoritative sequence rule is:

- `sequenceNo` is monotonically increasing per `externalVehicleId` across all junctions; it does not reset when a vehicle moves between junctions.
- Sequence gaps are allowed.
- A new event with a sequence lower than or equal to the vehicle's last successfully processed sequence is rejected, except when replaying the same `eventId`.
- Duplicate `eventId` detection happens before sequence validation and returns the existing stored event result.
- Sequence validation and cursor advancement occur atomically with accepted event processing in the Application Service/persistence transaction.
- The Domain Engine may validate an already-resolved event against supplied sequence/cursor information, but it must not maintain a competing global cursor.
- Queue mutation occurs only for an accepted event. A clearance for a vehicle not present is rejected or handled as a harmless duplicate without creating a negative count.

## 8. Waiting-Time Calculation

Waiting time is calculated from the earliest active vehicle wait start:

```text
waitingSeconds =
  (currentTime - earliestVehicleWaitingSince) / 1000
```

If the earliest waiting time is missing:

- use the oldest arrival timestamp,
- otherwise waiting time is zero.

Waiting time must not continue increasing after clearance.

Telemetry `timestamp` is the event occurrence time and is used for vehicle `arrivedAt`,
priority snapshot time, and the first queue `waitStartedAt`. `processedAt` and audit
timestamps use the application processing clock. A well-formed event timestamp later
than the processing clock is rejected; this avoids future-dated events starting a
negative or misleading wait interval. Older event timestamps remain valid and scheduler
waiting duration is calculated from occurrence time, bounded below at zero.

## 9. Scheduling Formula

The recommended formula is:

```text
score =
  queueSize * queueWeight
  + highestVehiclePriority * priorityWeight
  + waitingSeconds * waitingWeight
  + starvationBonus
```

### Scoring factors

- **Queue size**: favors directions with more vehicles.
- **Highest vehicle priority**: favors a direction containing urgent vehicles.
- **Waiting time**: favors vehicles that have waited longer.
- **Starvation bonus**: prevents a direction from being repeatedly bypassed.

Configuration example:

```text
queueWeight = 3
priorityWeight = 2
waitingWeight = 1
starvationThresholdSeconds = 300
starvationBonus = 200
```

The starvation bonus applies when waiting time meets or exceeds the configured threshold.

### Tie-breaker

The scheduler must return a deterministic result:

1. highest score,
2. highest waiting time,
3. highest queue size,
4. configured direction order,
5. stable direction name.

The scheduler must not rely on JavaScript object insertion order.

### Scheduling constraints

- Do not schedule a direction with zero waiting vehicles.
- Do not schedule if a transition is active.
- Do not schedule if the junction is in emergency, manual override, or degraded state.
- Manual or emergency policy may replace automatic scheduling.

## 10. Starvation Protection

A direction receives an additional starvation bonus when:

- a configured waiting threshold is exceeded, or
- the direction has not received green for a configured number of scheduling cycles.

This bonus must be configurable and documented.

The scheduler must ensure that a high-priority recurring direction cannot continuously bypass a low-priority direction.

## 11. Emergency Preemption

An emergency vehicle arrival must:

1. increment or associate the emergency vehicle in the requested direction,
2. enter `EMERGENCY` mode,
3. suspend normal scheduling,
4. suspend manual override while active,
5. validate that no conflicting green is currently allowed,
6. start or complete the yellow/all-red/target-green transition,
7. persist mode and transition state before response,
8. remain emergency until a clearance or configured timeout policy is satisfied.

Emergency does not bypass the physical clearance sequence.

If one emergency vehicle arrives while another emergency is active:

- the existing direction remains serialized,
- a different emergency direction may queue,
- both events are audited,
- conflicting emergency directions are resolved by arrival order under the junction lock unless policy later defines priority.

Emergency exits only when no emergency vehicle is active in the junction and no higher-priority event remains.

## 12. Manual Override Arbitration

Manual override is accepted only when:

- the junction is enabled,
- no active transition is unmanageable,
- no emergency preemption is active,
- controller status is not offline/unknown,
- no safety invariant is violated.

`MANUAL_GREEN_REQUEST` must contain the requested axis or direction.

It starts the normal green transition and sets manual mode.

`RETURN_TO_AUTOMATIC`:

- cancels manual ownership,
- leaves the current safe signal state unchanged,
- schedules or starts return to automatic when no transition is active.

Manual override expires at a persisted deadline.

When manual expires:

- manual mode returns to automatic,
- automatic scheduling may resume,
- no direct green-to-green transition occurs.

Conflicting operator commands:

- The last valid command applied while holding the junction lock wins.
- A command that arrives during an active transition is rejected or becomes pending only if explicitly supported.
- Emergency always overrides manual.
- After emergency, manual mode resumes only if the override remains valid and unexpired.

## 13. Desired State vs Actual State

The Domain Engine maintains:

- `desiredState`
- `actualState`
- `pendingControllerCommand`
- `controllerStatus`

The desired state is the state the controller is instructed to achieve.

The actual state is the most recent state confirmed by controller acknowledgement or authoritative recovery.

They may diverge temporarily during a transition.

If they remain divergent beyond ACK timeout:

- mode becomes `DEGRADED`,
- active scheduling pauses,
- controller command is marked timed out,
- audit log records the fault.

No automatic green is selected in this state until controller status and actual state are safely reconciled.

## 14. Controller ACK/NACK/OFFLINE Handling

### ACK

ACK is valid only when it matches the expected command ID, junction ID, transition ID/stage when applicable, and the persisted acknowledgement deadline.

The Domain Engine must distinguish a matching acknowledgement from:

- an acknowledgement for another command,
- an acknowledgement for a command no longer pending,
- an acknowledgement after the timeout deadline,
- an acknowledgement that does not report the actual signal state expected for that stage.

The last two cases are stale and must be rejected or marked for degraded/fail-safe reconciliation. A stale command must not advance the transition or permit a later command.

ACK must not automatically imply that the requested physical state was achieved unless the controller ACK payload confirms or reports that exact actual state. If the reported actual state differs from the desired state or is unknown, the Domain Engine enters DEGRADED or FAIL_SAFE and does not continue automatic scheduling.

On a matching and timely ACK:

- set actual state only to the state confirmed by the controller,
- clear pending command,
- set controller status online,
- compare confirmed actual state with the desired state,
- preserve the active transition stage until its own clearance deadline permits advancement,
- return to automatic only if the recovery policy permits it.

ACK handling must not shorten or bypass YELLOW or ALL_RED. A valid ACK may confirm a stage, but timer-based safety intervals remain mandatory.

### NACK

On NACK:

- mark command rejected,
- preserve desired state as a requested but unexecuted state,
- set controller status degraded,
- enter fail-safe/degraded mode,
- do not reschedule or change to another conflicting green.

### OFFLINE

On OFFLINE:

- set controller status offline,
- enter degraded mode,
- pause scheduling,
- preserve no assumption of actual signal state.

### Delayed ACK

- An acknowledgement after the timeout deadline is stale or late.
- It must not be treated as a successful active command.
- The system enters degraded mode and requires explicit recovery or controller reconciliation.
- An ACK received before the deadline may update actual state only if it matches the command and confirms the actual signal state.

### Command timeout

At deadline:

1. verify the command is still pending,
2. mark it timed out,
3. preserve desired and actual separately,
4. enter degraded mode,
5. return the timeout result for the application layer to persist,
6. return the audit reason for the application layer to record.

## 15. Controller Commands

The controller receives desired state changes only.

Every command contains:

- stable unique command ID,
- junction ID,
- desired state,
- transition ID,
- transition stage,
- per-junction ordering position,
- command deadline,
- correlation ID.

The Domain Engine creates safe desired states and returns a command result containing the command fields listed above. It does not assign or persist delivery IDs.

The Application/Persistence layer assigns the stable unique command ID at the Outbox persistence boundary before the atomic transaction. A deterministic responsibility is to derive the ID from the junction ID, transition ID, and transition stage, and reject creation when the same key already exists. This stable ID remains unchanged across delivery retries and recovery.

The command ID is the command-level idempotency key. Repeated delivery attempts use the same ID and must not execute the physical state change again. The controller or Controller Adapter must ignore or de-duplicate repeated execution for that ID.

The persisted ordering position is monotonic per junction. One later command must not be dispatched or executed while an earlier unacknowledged command remains pending or processing. A stale command is one whose:

- command ID is not in the current pending set,
- junction ID differs from the receiving junction,
- transition ID or stage differs from the persisted active transition,
- ordering position is not next for that junction,
- acknowledgement deadline has expired,
- desired state conflicts with the persisted or confirmed state.

Stale commands must be rejected from advancement and must not create a second physical transition.

Delivery retries, abandoned-command recovery, and Outbox status transitions are infrastructure/application responsibilities. The Domain Engine validates command identity and outcome only. It does not retry, persist, or dispatch commands.

## 16. Event Processing and Idempotency

An event has:

- event ID,
- vehicle ID,
- vehicle type,
- junction,
- direction,
- sequence number,
- event timestamp,
- event type.

The processing sequence is:

1. Controller/route validates structure.
2. Service acquires junction lock.
3. Persistence checks event ID uniqueness.
4. Domain validates payload, junction, direction, and vehicle type.
5. Domain applies arrival or clearance.
6. Persistence saves state and event status.
7. Audit entry is appended.

The event is processed effectively once by application idempotency: event ID uniqueness and the junction lock prevent duplicate queue mutation. Replayed event IDs return duplicate status and do not modify state.

The processing sequence is:

1. Detect an existing `eventId` first and return its stored result.
2. Claim a new event ID.
3. Validate `sequenceNo` against `externalVehicleId`'s persisted `lastProcessedSequenceNo` in the same transaction.
4. Reject stale or conflicting sequences without mutating the vehicle, queue, Junction, Outbox, or cursor.
5. Advance the vehicle cursor and mutate the queue only for an accepted event.

The Application Service and persistence layer own durable sequence-cursor validation and transactional advancement. The Domain Engine receives resolved event and cursor information to decide valid queue or state effects, but it must not maintain or assume a separate global cursor.

## 17. Simultaneous Event Processing

Every operation must follow the junction lock order:

```text
acquire junction lock
  -> load latest junction
  -> apply event or command
  -> persist versioned state
  -> append audit
  -> release lock
```

MongoDB optimistic locking is a second protection.

Controller commands follow the same junction serialization boundary:

```text
domain result creates a command template
  -> application service assigns the stable command ID
  -> transaction persists Junction state and command atomically
  -> infrastructure dispatch retries use the same command ID
  -> domain reconciliation accepts only a matching, current, timely outcome
```

A later per-junction command does not bypass an earlier unacknowledged command. The Outbox ordering position remains a persisted domain concept, while delivery claim and retry are application responsibilities.

Examples:

- Arrival and clearance for the same vehicle: serialized, so the last valid operation determines active count.
- Emergency and manual command: emergency wins if emergency is applied according to lock order.
- Timer callback and manual command: stale timer is ignored if mode or transition ID changed.
- Two manual commands: last valid command wins.
- ACK and telemetry: ACK reconciliation occurs using the latest persisted state.

## 18. Transition and Timer Rules

Timers must only schedule future callbacks. They must never block HTTP requests.

Persisted transition fields include:

- transition ID,
- stage,
- target axis,
- stage command ID,
- stage ACK confirmation timestamp,
- confirmed actual state for that stage,
- minimum hold duration,
- stage deadline calculated from the ACK confirmation timestamp,
- expected desired state,
- originating mode.

At callback:

1. lock the junction,
2. load the latest document,
3. verify transition ID,
4. verify stage,
5. verify the matching stage command remains acknowledged,
6. verify the ACK-confirmed actual state matches the stage,
7. verify the stage deadline has elapsed,
8. advance with domain logic,
9. persist the next stage and leave its ACK/hold fields unset until that command receives a valid ACK,
10. return a new desired controller state to the application layer,
11. append audit record.

YELLOW uses a minimum 5000 ms hold measured from the valid YELLOW ACK. ALL_RED uses a minimum 2000 ms hold measured from the valid ALL_RED ACK. TARGET_GREEN requires valid ACK confirmation before actual state is considered confirmed and has no additional clearance hold.

The timer callback or recovery process is responsible for persistence and Outbox creation. The Domain Engine only validates and produces the next stage and command template.

## 19. Fault Tolerance and Recovery

On startup:

- load active junctions,
- restore queues,
- restore mode,
- restore desired and actual states,
- inspect active transitions,
- inspect pending controller commands,
- restore manual and emergency deadlines,
- enter fail-safe when state is uncertain.

Conservative recovery policy:

- UNKNOWN actual state means DEGRADED.
- A pending unacknowledged command remains pending only within its persisted deadline.
- A dispatched command with no acknowledgement remains reconcileable until timeout; it must not be treated as executed merely because delivery reached the adapter.
- An acknowledged command is valid only if it matches the command ID and confirms the actual state for the active stage.
- A timed-out command enters DEGRADED or FAIL_SAFE; the Domain Engine does not infer actual state from the missing acknowledgement.
- A stale command or stale acknowledgement is rejected and cannot advance the transition or clear a different pending command.
- YELLOW may advance to ALL_RED only after a valid matching YELLOW ACK, the current transition/stage match, and the 5000 ms minimum hold deadline from the ACK timestamp has elapsed.
- ALL_RED may advance to TARGET_GREEN only after a valid matching ALL_RED ACK, the current transition/stage match, and the 2000 ms minimum hold deadline from the ACK timestamp has elapsed.
- A pending or unacknowledged command must not have an active hold deadline.
- Deadline expiration alone never authorizes advancement; missing ACK, delayed ACK, NACK, OFFLINE, timeout, or uncertain actual state prevents advancement.
- Stale or duplicate transition callbacks are ignored.

The system must not infer that physical signals changed because a controller ACK is missing.
The system must not infer physical state changed because an Outbox delivery status changed to `DISPATCHED`.

## 20. Data-Driven Configuration

The domain must avoid hardcoded vehicle types and junction names.

Configuration data may include:

- vehicle type key,
- priority,
- junction code,
- enabled directions,
- scheduler weights,
- timeout values,
- manual override duration,
- emergency clear timeout.
