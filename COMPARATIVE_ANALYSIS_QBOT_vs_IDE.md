# QBot vs Our IDE: Multi-Agent Architecture Comparative Analysis

**Date:** 2026-12-02  
**Focus:** Multi-agent orchestration, peer coordination, execution resilience, and cloud-persistent patterns

---

## Executive Summary

QBot (Alibaba Qoder) and our IDE both implement multi-agent team orchestration with centralized coordination. QBot emphasizes **bounded communication** (hop/message limits, non-transitive authorization) and **cloud-persistent execution** (24/7 without local machine), while our IDE focuses on **deep context preservation** and **recovery-first design**. We share similar mailbox-based routing but differ significantly in authorization scope, execution persistence, and skill evolution.

**Key recommendation:** Adopt QBot's hop/message limits and non-transitive authorization model to prevent runaway multi-agent loops; integrate persistent cloud execution and domain-specific model routing.

---

## 1. Centralized Coordination & Peer Routing

### QBot's Approach
- **Main bot + specialist bots** architecture
- All peer communication routed through **central mailbox**
- **Non-transitive authorization:** A → B → C communication requires explicit relay approval; B cannot forward A's authority to C
- **Hop limit:** Maximum 4 hops in a message chain
- **Message chain cap:** Maximum 12 messages per conversation thread
- **Full-duplex mid-task guidance:** User can interrupt and modify agent execution mid-way

### Our IDE's Implementation
**Files:** `peer-mailbox.js` (343 lines), `codex-coordinator.js` (5207 lines)

**Current state:**
```javascript
// peer-mailbox.js: Centralized routing
const incoming = run.peerMessages.filter(m => m.toTaskId === job.taskId);
const outgoing = run.peerMessages.filter(m => m.fromTaskId === job.taskId);

// Routing via split-child consumer detection
function noticeConsumer(run, message) {
  const consumers = leaves.filter(job => 
    job.taskId !== message.fromTaskId && 
    artifacts.every(file => (job.inputPaths || []).some(input => ... ))
  );
  return consumers.length === 1 ? consumers[0] : null;
}

// Message types: questions (need reply), notices (fire-and-forget)
const PEER_EXCHANGE_TOOL = {
  questions: [{toTaskId, question, key, evidence}],
  notices: [{toTaskId, key, content}]
};
```

**Similarities:**
- ✅ Centralized mailbox routing through `toTaskId`/`fromTaskId`
- ✅ Message routing logic to single consumer (like QBot's non-transitive model)
- ✅ Separation of questions vs. notices (questions need reply, notices don't)
- ✅ Communication state tracking: `pendingIncoming`, `waitingForReply`, etc.

**Gaps vs QBot:**
- ❌ **No explicit hop limit:** Messages can chain indefinitely
- ❌ **No message chain cap:** No maximum thread length enforcement
- ❌ **Authorization model unclear:** Not explicitly non-transitive (message.requestedToTaskId suggests some tracking, but no enforcement of scope)
- ❌ **No visible mid-task guidance integration:** Full duplex capability not documented in current code

---

## 2. Cloud-Persistent Execution

### QBot's Approach
- **24/7 cloud execution** without requiring local machine to stay on
- **Device/cloud sharing:** Seamlessly hand off execution between local and cloud
- **Persistent memory** of execution state in cloud
- **Auto-resume from cloud** when local machine reconnects
- **Model-agnostic task coordination** (tasks persist independent of model lifetime)

### Our IDE's Implementation
**Files:** `codex-coordinator.js` (recovery), `agent-controls.js` (orphan detection)

**Current state:**
```javascript
// codex-coordinator.js: Recovery from interruption
async recoverInterrupted({ownedRunIds = new Set()} = {}) {
  const orphanedJobs = run.jobs.filter(j => 
    ['running','preparing'].includes(j.status) && j.resumeAfterRestart
  );
  if(orphanedJobs.length && !pending.has(run.id)) {
    for(const job of orphanedJobs) { job.status = 'queued'; }
    event(run, 'orphaned_jobs_reset_on_startup', {...});
    await persist(run);
  }
}

// agent-controls.js: Orphan exposure to user
const orphaned = ['running','preparing'].includes(job.status) && Boolean(job.resumeAfterRestart);
return {
  canResume: job.status === 'paused' || recover || orphaned,
  messageMode: recover || orphaned ? 'recover' : ...
};
```

**Similarities:**
- ✅ Orphaned job detection and recovery (`resumeAfterRestart` flag)
- ✅ Persistent run storage with automatic re-queueing
- ✅ User-visible recovery action (`canResume` in UI)
- ✅ Run state saved to disk for recovery after restart

**Gaps vs QBot:**
- ❌ **Local-only by default:** No explicit cloud execution layer (relies on external deployment)
- ❌ **No device/cloud handoff UI:** No visible mechanism to pause locally and resume in cloud
- ❌ **No persistent skill storage:** Each run starts fresh; learned patterns not saved across sessions
- ❌ **No model rotation on unavailability:** Code doesn't route to alternative models when primary is unavailable

---

## 3. Task Decomposition & Parallel Execution

### QBot's Approach
- **Task DAGs with dependency tracking**
- **Parallel execution by default** (async, not sequential)
- **Domain-specific model routing:** Best-fit model selected per specialist role
- **Tool restrictions per agent role:** Not all tools available to all agents
- **Automatic sub-task generation** for complex problems

### Our IDE's Implementation
**Files:** `adaptive-node-execution.js`, `parallel-branch-tree.js`, `agent-directory.js`

**Current state:**
```javascript
// From agent-directory.js: Agent capability tracking
// From parallel-branch-tree.js: Parallel branch materialization
export { materializeParallelBranches, readParallelSource, recordParallelBranchResults }

// From adaptive-node-execution.js: Worker split/delegate tools
export { WORKER_SPLIT_TOOL, WORKER_DELEGATE_TOOL }
```

**Similarities:**
- ✅ Parallel branch execution infrastructure (`materializeParallelBranches`)
- ✅ Agent directory and capability tracking
- ✅ Split/delegate tools for work distribution

**Gaps vs QBot:**
- ❌ **No visible domain-specific model routing:** No code selecting "best model per specialist"
- ❌ **No tool restrictions per role:** All agents see same tool set
- ❌ **Task DAG dependencies less explicit:** Dependency tracking exists but not as first-class DAG structure
- ❌ **No automatic sub-task generation** based on problem complexity

---

## 4. Skill Storage & Self-Evolution

### QBot's Approach
- **Persistent memory of what works:** Skills stored in cloud
- **Self-evolution:** Agents learn patterns and store optimizations
- **Reuse across sessions:** Learned skills available to future runs
- **Cost optimization:** Avoid re-solving equivalent problems

### Our IDE's Implementation
**Current state:** No explicit skill storage mechanism visible in core files.

**Gaps vs QBot:**
- ❌ **No persistent skill cache:** Each agent run starts without memory of similar past work
- ❌ **No learned pattern storage:** No repository of "this approach worked well for X"
- ❌ **No cost optimization learning:** No tracking of token usage per approach to find efficient patterns
- ❌ **No cross-session knowledge persistence:** Knowledge is ephemeral within a run

---

## 5. Execution Resilience & Error Recovery

### QBot's Approach
- **Quota/auth block auto-resume:** Automatically resumes after quota refresh or login
- **Stale cooldown bypass:** User can manually override wait timers
- **Chrome login caching:** Keychain prompt appears only once per boot
- **Periodic Chrome login refresh:** Keeps authentication fresh

### Our IDE's Implementation
**Files:** `codex-coordinator.js`, `agent-controls.js`

**Current state:**
```javascript
// Orphaned job recovery is automatic
// User can manually trigger with canResume button
// But no explicit cooldown bypass or quota auto-resume
```

**Similarities:**
- ✅ Automatic recovery detection
- ✅ User manual recovery option
- ✅ Persistent state across restarts

**Gaps vs QBot:**
- ❌ **No quota auto-resume:** Users must manually retry if rate-limited
- ❌ **No cooldown bypass:** No user override for stale wait timers
- ❌ **No auth credential caching:** Each boot may require re-authentication
- ❌ **No proactive auth refresh:** Credentials may expire mid-execution

---

## 6. Mid-Task Guidance & User Interruption

### QBot's Approach
- **Full-duplex guidance during execution:** User messages don't interrupt the model loop
- **Model request boundary delivery:** Guidance arrives at next token boundary (non-blocking)
- **User can redirect execution:** Modify strategy mid-way without stopping
- **Guidance context preserved:** All prior guidance available to agent in next turn

### Our IDE's Implementation
**Files:** `agent-controls.js`, `dialogue-state.js`

**Current state:**
```javascript
const messageMode = recover || orphaned ? 'recover' 
  : paused ? 'guidance' 
  : active ? 'guidance' 
  : 'continue';
// Messages sent to model at boundary
```

**Similarities:**
- ✅ Guidance mode tracking
- ✅ Delivery at model boundary concept
- ✅ State preservation across guidance

**Gaps vs QBot:**
- ❌ **Limited mid-task redirection:** Less clear if user can change approach mid-execution
- ❌ **No explicit token boundary timing:** Delivery timing not explicitly managed
- ❌ **Limited context for guidance:** Unclear if full execution history available to guidance handler

---

## Recommendations for IDE Improvements

### Priority 1: Bounded Communication (High Impact, Medium Effort)

**Implement:**
1. **Hop limit tracking** - Add `hopCount` field to messages; reject hops > 4
2. **Message chain cap** - Track message thread length; cap at 12 per conversation
3. **Non-transitive authorization** - Enforce: B cannot forward A's authority to C without explicit relay approval
4. **Detection & logging** - Alert when communication patterns approach limits

**Files to modify:** `peer-mailbox.js`

**Expected outcome:** Prevent runaway multi-agent loops; enforce communication discipline similar to QBot.

---

### Priority 2: Persistent Skill Storage (High Impact, High Effort)

**Implement:**
1. **Skill registry** - Store successful patterns with token usage metadata
2. **Cross-session recall** - Query skill cache before solving new problems
3. **Cost tracking** - Log token efficiency per approach
4. **Similarity matching** - Find semantically similar past solutions

**Files to create:** `skill-registry.js`, `skill-learner.js`

**Expected outcome:** Reduce repeated work; optimize token usage across runs; enable self-evolution.

---

### Priority 3: Cloud-Persistent Execution (High Impact, Very High Effort)

**Implement:**
1. **Cloud execution backend** - Persistent task queue in cloud (not local)
2. **Device/cloud handoff UI** - User can pause locally and resume in cloud
3. **Execution checkpoint** - Save full context at pause points
4. **Auto-cloud-fallback** - If local machine sleeps, automatically resume in cloud

**Files to modify:** `codex-coordinator.js`, agent-controls UI

**Expected outcome:** 24/7 execution without local machine; seamless device switching.

---

### Priority 4: Domain-Specific Model Routing (Medium Impact, Medium Effort)

**Implement:**
1. **Model selector per agent role** - Map `{role: 'code-reviewer'}` → `claude-opus-5-5`
2. **Capability-based routing** - Route to smallest capable model for cost optimization
3. **Fallback chain** - If primary unavailable, route to alternative

**Files to create:** `model-router.js`

**Expected outcome:** Better cost efficiency; faster specialist execution; reduced token waste.

---

### Priority 5: Quota & Auth Auto-Resume (Medium Impact, Low Effort)

**Implement:**
1. **Quota block detection** - Catch 429 rate-limit errors
2. **Auto-retry schedule** - Retry after quota window refresh time
3. **Cooldown bypass UI** - User button to override stale wait timers
4. **Auth credential refresh** - Refresh credentials proactively before expiry

**Files to modify:** `codex-coordinator.js`, error handlers

**Expected outcome:** Reduce manual intervention; improve reliability under rate-limiting.

---

## Comparison Matrix

| Capability | QBot | Our IDE | Gap | Priority |
|---|---|---|---|---|
| Centralized mailbox routing | ✅ | ✅ | - | - |
| Hop limit enforcement | ✅ | ❌ | Yes | 1 |
| Message chain cap | ✅ | ❌ | Yes | 1 |
| Non-transitive auth | ✅ | ⚠️ | Partial | 1 |
| Cloud-persistent execution | ✅ | ❌ | Yes | 3 |
| Device/cloud handoff | ✅ | ❌ | Yes | 3 |
| Persistent skill storage | ✅ | ❌ | Yes | 2 |
| Domain-specific model routing | ✅ | ❌ | Yes | 4 |
| Tool restrictions per role | ✅ | ❌ | Yes | 4 |
| Orphaned job recovery | ✅ | ✅ | - | - |
| Mid-task guidance | ✅ | ⚠️ | Partial | 5 |
| Quota auto-resume | ✅ | ❌ | Yes | 5 |
| Auth credential refresh | ✅ | ❌ | Yes | 5 |

---

## Implementation Roadmap

**Phase 1 (Weeks 1-2):** Bounded communication + hop/message limits
- Modify `peer-mailbox.js`; add tests for limit enforcement
- Estimated effort: 2 days

**Phase 2 (Weeks 3-4):** Persistent skill storage
- Create `skill-registry.js`, `skill-learner.js`
- Integrate with execution-completion flow
- Estimated effort: 5 days

**Phase 3 (Weeks 5-8):** Cloud-persistent execution
- Backend integration with cloud task queue
- Device/cloud handoff UI
- Estimated effort: 10 days

**Phase 4 (Weeks 9-10):** Domain-specific model routing
- Create `model-router.js`
- Route based on agent role and capability
- Estimated effort: 3 days

**Phase 5 (Week 11):** Quota & auth auto-resume
- Error handler improvements
- Cooldown bypass UI
- Estimated effort: 2 days

---

## Conclusion

Our IDE's multi-agent architecture is **solid on recovery and local orchestration** but lags in **bounded communication**, **persistent learning**, and **cloud-persistent execution**. By adopting QBot's patterns for hop limits, non-transitive auth, and cloud handoff, we can build a more resilient, cost-efficient, and scalable multi-agent system while preserving our strengths in deep context preservation and execution transparency.
