//! The Team conversation owns this plan. Each attempt identifies an authenticated
//! Session exchange, whose target registration owns the actual execution.
use crate::error::{ApiError, Result};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashSet;
use uuid::Uuid;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReportSource {
    pub objective_id: Uuid,
    pub report_id: Uuid,
    #[serde(default)]
    pub offset: usize,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum AssignmentContext {
    Worktree,
    Directory,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Assignment {
    pub key: String,
    pub role: Role,
    pub scope: String,
    pub machine_id: String,
    pub workspace_id: String,
    pub provider: String,
    pub depends_on: Vec<String>,
    pub required: bool,
    #[serde(default)]
    pub source_reports: Vec<ReportSource>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context: Option<AssignmentContext>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub configuration: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub yolo: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow_concurrent_directory: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resource_locks: Option<Vec<String>>,
}

impl Assignment {
    pub fn effective_context(&self) -> AssignmentContext {
        if let Some(context) = self.context {
            context
        } else if self.base_branch.is_some() {
            AssignmentContext::Worktree
        } else {
            AssignmentContext::Directory
        }
    }
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Role {
    Implement,
    Verify,
    Work,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Plan {
    pub user_request: String,
    pub criteria: String,
    pub shared_constraints: Vec<String>,
    pub assignments: Vec<Assignment>,
}
#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AttemptSessionSpec {
    pub machine_id: String,
    pub workspace_id: String,
    pub provider: String,
    pub context: AssignmentContext,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub configuration: Option<Value>,
    #[serde(default)]
    pub yolo: bool,
}
impl AttemptSessionSpec {
    pub fn from_plan(plan: &Assignment) -> Self {
        Self {
            machine_id: plan.machine_id.clone(),
            workspace_id: plan.workspace_id.clone(),
            provider: plan.provider.clone(),
            context: plan.effective_context(),
            base_branch: plan.base_branch.clone(),
            configuration: plan.configuration.clone(),
            yolo: plan.yolo.unwrap_or(false),
        }
    }
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Attempt {
    pub request_id: String,
    pub revision: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_spec: Option<AttemptSessionSpec>,
    pub prerequisites: Vec<String>,
    pub feedback: Option<String>,
    pub evidence: Option<Evidence>,
    pub active: bool,
    pub command: Option<Value>,
    #[serde(default)]
    pub sources_bound: bool,
    pub outcome: Option<Value>,
    pub stop_status: Option<String>,
}
impl Attempt {
    pub fn machine_id<'a>(&'a self, fallback: &'a str) -> &'a str {
        self.session_spec
            .as_ref()
            .map(|spec| spec.machine_id.as_str())
            .unwrap_or(fallback)
    }
    pub fn invalidate(&mut self) {
        self.active = false;
        if self.evidence.is_none() && self.outcome.is_none() && self.stop_status.is_none() {
            self.stop_status = Some("pending".into());
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Evidence {
    pub worker: Value,
    pub artifact: String,
    pub conclusion: String,
    pub references: Vec<String>,
    pub verdict: String,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Branch {
    pub plan: Assignment,
    #[serde(default)]
    pub stopped: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_feedback: Option<String>,
    pub attempts: Vec<Attempt>,
}
impl Branch {
    pub fn current(&self) -> Option<&Attempt> {
        self.attempts.last().filter(|a| a.active)
    }
    pub fn evidence(&self) -> Option<&Evidence> {
        self.current()?.evidence.as_ref()
    }
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Objective {
    pub revision: u32,
    pub criteria: String,
    pub shared_constraints: Vec<String>,
    pub branches: Vec<Branch>,
    pub stopped: bool,
    pub conclusion: Option<String>,
    pub accepted_at: Option<i64>,
    pub revision_edit: Option<Value>,
    pub blocker: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blocker_branch: Option<String>,
}
pub fn valid_constraints(request: &str, constraints: &[String]) -> bool {
    !request.trim().is_empty()
        && constraints.len() <= 32
        && constraints
            .iter()
            .all(|s| !s.trim().is_empty() && request.contains(s))
}
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RetryBranch {
    pub assignment_key: String,
    #[serde(default)]
    pub feedback: Option<String>,
    #[serde(default)]
    pub machine_id: Option<String>,
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub context: Option<AssignmentContext>,
    #[serde(default)]
    pub base_branch: Option<String>,
    #[serde(default)]
    pub configuration: Option<Value>,
    #[serde(default)]
    pub yolo: Option<bool>,
    #[serde(default)]
    pub allow_concurrent_directory: Option<bool>,
    #[serde(default)]
    pub resource_locks: Option<Vec<String>>,
}

fn validate_assignments(assignments: &[Assignment]) -> Result<()> {
    let mut prior = HashSet::new();
    for (idx, b) in assignments.iter().enumerate() {
        if [
            &b.key,
            &b.scope,
            &b.machine_id,
            &b.workspace_id,
            &b.provider,
        ]
        .iter()
        .any(|s| s.trim().is_empty())
            || b.depends_on.iter().any(|dep| !prior.contains(dep.as_str()))
            || !prior.insert(b.key.as_str())
            || b.role == Role::Verify
                && assignments[..idx]
                    .iter()
                    .filter(|dep| dep.role == Role::Implement && b.depends_on.contains(&dep.key))
                    .count()
                    != 1
        {
            return Err(ApiError::bad(
                "Use unique assignment keys and known earlier prerequisites. Each independent verification must depend on one implementation",
            ));
        }
        if b.base_branch
            .as_deref()
            .is_some_and(|s| s.trim().is_empty())
        {
            return Err(ApiError::bad("baseBranch must be nonempty when provided"));
        }
        if b.base_branch.is_some() && b.context == Some(AssignmentContext::Directory) {
            return Err(ApiError::bad("baseBranch requires context='worktree'"));
        }
        if b.configuration.as_ref().is_some_and(|v| !v.is_object()) {
            return Err(ApiError::bad("configuration must be a JSON object"));
        }
    }
    // Reject concurrent directory assignments on the same (machine, workspace)
    // unless explicitly opted in, so parallel branches do not corrupt one checkout.
    let mut ancestors: Vec<HashSet<&str>> = Vec::with_capacity(assignments.len());
    for (idx, b) in assignments.iter().enumerate() {
        let mut set = HashSet::new();
        for dep in &b.depends_on {
            set.insert(dep.as_str());
            if let Some(pos) = assignments[..idx].iter().position(|p| p.key == *dep) {
                set.extend(ancestors[pos].iter().copied());
            }
        }
        ancestors.push(set);
    }
    for i in 0..assignments.len() {
        let left = &assignments[i];
        for j in (i + 1)..assignments.len() {
            let right = &assignments[j];
            if left.machine_id != right.machine_id || ancestors[j].contains(left.key.as_str()) {
                continue;
            }
            if let (Some(left_locks), Some(right_locks)) =
                (&left.resource_locks, &right.resource_locks)
            {
                let right_normalized: HashSet<String> = right_locks
                    .iter()
                    .map(|lock| lock.trim().to_ascii_lowercase())
                    .filter(|lock| !lock.is_empty())
                    .collect();
                if let Some(overlap) = left_locks
                    .iter()
                    .map(|lock| lock.trim().to_ascii_lowercase())
                    .find(|lock| !lock.is_empty() && right_normalized.contains(lock))
                {
                    return Err(ApiError::bad(format!(
                        "Concurrent assignments '{}' and '{}' both claim resource lock '{}' on machine '{}'; schedule them on different machines or add a dependency",
                        left.key, right.key, overlap, left.machine_id
                    )));
                }
            }
            if left.effective_context() != AssignmentContext::Directory
                || right.effective_context() != AssignmentContext::Directory
                || left.workspace_id != right.workspace_id
            {
                continue;
            }
            if left.allow_concurrent_directory == Some(true)
                && right.allow_concurrent_directory == Some(true)
            {
                continue;
            }
            return Err(ApiError::bad(format!(
                "Concurrent assignments '{}' and '{}' target the same machine and Workspace in directory mode; use context='worktree', separate machines, add a dependency, or set allowConcurrentDirectory=true",
                left.key, right.key
            )));
        }
    }
    Ok(())
}

fn extract_result_payload(envelope: &Value) -> Option<Value> {
    if envelope["structuredResult"].is_object() {
        return Some(envelope["structuredResult"].clone());
    }
    let body = envelope["result"].as_str().unwrap_or_default();
    if let Some(parsed) = body
        .rsplit_once("```deskfleet-result")
        .and_then(|(_, tail)| tail.split_once("```"))
        .and_then(|(v, _)| serde_json::from_str::<Value>(v.trim()).ok())
    {
        return Some(parsed);
    }
    // Fallback: accept a trailing fenced JSON block carrying all required structured fields.
    body.rsplit_once("```json")
        .and_then(|(_, tail)| tail.split_once("```"))
        .and_then(|(v, _)| serde_json::from_str::<Value>(v.trim()).ok())
        .filter(|v| {
            v["verdict"].is_string()
                && v["artifact"].is_string()
                && v["conclusion"].is_string()
                && v["references"].is_array()
        })
}

impl Objective {
    pub fn start(plan: Plan) -> Result<Self> {
        if plan.criteria.trim().is_empty()
            || !valid_constraints(&plan.user_request, &plan.shared_constraints)
            || plan.assignments.is_empty()
            || plan.assignments.len() > 16
            || !plan.assignments.iter().any(|b| b.required)
        {
            return Err(ApiError::bad(
                "Give an acceptance criterion, verbatim shared constraints and required assignments",
            ));
        }
        validate_assignments(&plan.assignments)?;
        Ok(Self {
            revision: 1,
            criteria: plan.criteria,
            shared_constraints: plan.shared_constraints,
            stopped: false,
            conclusion: None,
            accepted_at: None,
            revision_edit: None,
            blocker: None,
            blocker_branch: None,
            branches: plan
                .assignments
                .into_iter()
                .map(|plan| Branch {
                    stopped: false,
                    pending_feedback: None,
                    plan,
                    attempts: vec![],
                })
                .collect(),
        })
    }
    pub fn status(&self) -> &'static str {
        if self.stopped {
            "stopped"
        } else if self.conclusion.is_some() {
            "accepted"
        } else if self.blocker.is_some()
            || self.branches.iter().any(|b| b.plan.required && b.stopped)
                && self
                    .branches
                    .iter()
                    .all(|b| b.stopped || b.evidence().is_some())
        {
            "blocked"
        } else if self
            .branches
            .iter()
            .filter(|b| b.plan.required)
            .all(|b| b.evidence().is_some())
        {
            "awaiting_owner"
        } else {
            "working"
        }
    }
    pub fn schedule(&mut self) {
        if self.status() != "working" {
            return;
        }
        for i in 0..self.branches.len() {
            if self.branches[i].stopped || self.branches[i].current().is_some() {
                continue;
            }
            let prerequisites: Option<Vec<_>> = self.branches[i]
                .plan
                .depends_on
                .iter()
                .map(|key| {
                    let a = self
                        .branches
                        .iter()
                        .find(|b| b.plan.key == *key)?
                        .current()?;
                    a.evidence.as_ref().map(|_| a.request_id.clone())
                })
                .collect();
            if let Some(prerequisites) = prerequisites {
                let feedback = self.branches[i].pending_feedback.take().or_else(|| {
                    self.branches[i]
                        .attempts
                        .last()
                        .and_then(|a| a.feedback.clone())
                });
                let session_spec = Some(AttemptSessionSpec::from_plan(&self.branches[i].plan));
                self.branches[i].attempts.push(Attempt {
                    request_id: Uuid::new_v4().to_string(),
                    revision: self.revision,
                    session_spec,
                    prerequisites,
                    evidence: None,
                    active: true,
                    command: None,
                    sources_bound: false,
                    outcome: None,
                    stop_status: None,
                    feedback,
                })
            }
        }
    }
    pub fn observe(&mut self, i: usize, envelope: &Value) {
        if self.status() != "working"
            || self.branches[i]
                .current()
                .is_none_or(|a| a.evidence.is_some())
        {
            return;
        }
        let parsed = extract_result_payload(envelope);
        let evidence = parsed.and_then(|v| {
            Some(Evidence {
                worker: envelope["worker"].clone(),
                artifact: v["artifact"].as_str()?.into(),
                conclusion: v["conclusion"].as_str()?.into(),
                references: serde_json::from_value(v["references"].clone()).ok()?,
                verdict: v["verdict"].as_str()?.into(),
            })
        });
        let Some(e) = evidence.filter(|e| {
            envelope["state"] == "completed"
                && e.worker["sessionId"].is_string()
                && e.worker["turnId"].is_string()
                && e.worker["machineId"] == self.branches[i].plan.machine_id
                && !e.artifact.trim().is_empty()
                && !e.conclusion.trim().is_empty()
                && !e.references.is_empty()
                && e.references.iter().all(|r| !r.trim().is_empty())
        }) else {
            self.blocker = Some(format!(
                "Assignment {} needs a completed, attributable artifact report",
                self.branches[i].plan.key
            ));
            self.blocker_branch = Some(self.branches[i].plan.key.clone());
            return;
        };
        if self.branches[i].plan.role == Role::Verify {
            let Some(implementation) = self.branches.iter().position(|b| {
                b.plan.role == Role::Implement
                    && self.branches[i].plan.depends_on.contains(&b.plan.key)
            }) else {
                return;
            };
            let ok = self.branches[implementation].evidence().is_some_and(|p| {
                p.artifact == e.artifact
                    && (p.worker["sessionId"] != e.worker["sessionId"]
                        || p.worker["machineId"] != e.worker["machineId"])
            });
            if !ok || !matches!(e.verdict.as_str(), "verified" | "rejected") {
                self.blocker =
                    Some("Independent review must identify the exact delivered revision".into());
                self.blocker_branch = Some(self.branches[i].plan.key.clone());
                return;
            }
            if e.verdict == "rejected" {
                let key = self.branches[implementation].plan.key.clone();
                let reason = e.conclusion.clone();
                self.branches[i].attempts.last_mut().unwrap().evidence = Some(e);
                let mut invalidated = HashSet::from([key.clone()]);
                for branch in &mut self.branches {
                    if branch.plan.key != key
                        && !branch
                            .plan
                            .depends_on
                            .iter()
                            .any(|d| invalidated.contains(d))
                    {
                        continue;
                    }
                    invalidated.insert(branch.plan.key.clone());
                    if let Some(last) = branch.attempts.last_mut() {
                        last.invalidate();
                        if branch.plan.key == key {
                            last.feedback = Some(reason.clone());
                        }
                    }
                }
                return;
            }
        } else if e.verdict != "delivered" {
            self.blocker = Some("The worker did not deliver its assigned artifact".into());
            self.blocker_branch = Some(self.branches[i].plan.key.clone());
            return;
        }
        self.branches[i].attempts.last_mut().unwrap().evidence = Some(e);
    }
    pub fn retry(&mut self, retry: RetryBranch) -> Result<()> {
        if self.stopped || self.conclusion.is_some() {
            return Err(ApiError::bad(
                "A closed objective cannot retry an assignment",
            ));
        }
        let Some(index) = self
            .branches
            .iter()
            .position(|b| b.plan.key == retry.assignment_key)
        else {
            return Err(ApiError::bad("Unknown assignment to retry"));
        };
        let mut updated_plans: Vec<Assignment> =
            self.branches.iter().map(|b| b.plan.clone()).collect();
        let plan = &mut updated_plans[index];
        if let Some(machine_id) = retry.machine_id {
            plan.machine_id = machine_id;
        }
        if let Some(workspace_id) = retry.workspace_id {
            plan.workspace_id = workspace_id;
        }
        if let Some(provider) = retry.provider {
            plan.provider = provider;
        }
        if let Some(context) = retry.context {
            plan.context = Some(context);
            if context == AssignmentContext::Directory && retry.base_branch.is_none() {
                plan.base_branch = None;
            }
        }
        if let Some(base_branch) = retry.base_branch {
            plan.base_branch = Some(base_branch);
        }
        if let Some(configuration) = retry.configuration {
            plan.configuration = Some(configuration);
        }
        if let Some(yolo) = retry.yolo {
            plan.yolo = Some(yolo);
        }
        if let Some(allow) = retry.allow_concurrent_directory {
            plan.allow_concurrent_directory = Some(allow);
        }
        if let Some(locks) = retry.resource_locks {
            plan.resource_locks = Some(locks);
        }
        if let Some(stopped_dep) = self.branches[index].plan.depends_on.iter().find(|dep| {
            self.branches
                .iter()
                .any(|b| b.plan.key == **dep && b.stopped)
        }) {
            return Err(ApiError::bad(format!(
                "Cannot retry assignment '{}' while prerequisite '{}' is stopped",
                self.branches[index].plan.key, stopped_dep
            )));
        }
        validate_assignments(&updated_plans)?;
        let key = self.branches[index].plan.key.clone();
        let mut invalidated = HashSet::from([key.clone()]);
        for branch in &self.branches {
            if branch.plan.key != key
                && branch
                    .plan
                    .depends_on
                    .iter()
                    .any(|d| invalidated.contains(d))
            {
                invalidated.insert(branch.plan.key.clone());
            }
        }
        if self.blocker.is_some()
            && self.blocker_branch.is_none()
            && invalidated.len() < self.branches.len()
        {
            return Err(ApiError::bad(
                "This objective has an unscoped blocker; run a full revise (without affectedAssignments) to clear it before partial retry",
            ));
        }
        // Freeze historical attempt targeting before mutating the plan so legacy
        // attempts without session_spec still cancel on the original machine.
        let prior_plan = self.branches[index].plan.clone();
        for attempt in &mut self.branches[index].attempts {
            if attempt.session_spec.is_none() {
                attempt.session_spec = Some(AttemptSessionSpec::from_plan(&prior_plan));
            }
        }
        self.branches[index].plan = updated_plans.swap_remove(index);
        for branch in &mut self.branches {
            if !invalidated.contains(&branch.plan.key) {
                continue;
            }
            branch.stopped = false;
            if branch.plan.key == key && retry.feedback.is_some() {
                branch.pending_feedback = retry.feedback.clone();
            }
            if let Some(last) = branch.attempts.last_mut() {
                last.invalidate();
                if branch.plan.key == key && retry.feedback.is_some() {
                    last.feedback = retry.feedback.clone();
                }
            }
        }
        if invalidated.len() == self.branches.len()
            || self
                .blocker_branch
                .as_deref()
                .is_some_and(|blocked_key| invalidated.contains(blocked_key))
        {
            self.blocker = None;
            self.blocker_branch = None;
        }
        Ok(())
    }

    pub fn stop(&mut self, key: Option<&str>) -> Result<()> {
        if self.conclusion.is_some() {
            return Ok(());
        }
        if let Some(key) = key {
            if !self.branches.iter().any(|b| b.plan.key == key) {
                return Err(ApiError::bad("Unknown assignment to stop"));
            }
        } else {
            self.stopped = true;
        }
        let mut stopped = HashSet::new();
        for branch in &mut self.branches {
            if key.is_some_and(|k| k != branch.plan.key)
                && !branch.plan.depends_on.iter().any(|d| stopped.contains(d))
            {
                continue;
            }
            stopped.insert(branch.plan.key.clone());
            branch.stopped = true;
            for a in &mut branch.attempts {
                a.invalidate();
            }
        }
        Ok(())
    }
    /// Freeze the authorized target and input before exposing the operation ID to the caller.
    pub fn bind_commands(&mut self, local: Option<&str>) {
        for i in 0..self.branches.len() {
            let b = &self.branches[i];
            let Some(a) = b.current() else { continue };
            if a.command.is_some() || b.stopped {
                continue;
            }
            let deps: Vec<_> = self
                .branches
                .iter()
                .filter(|p| b.plan.depends_on.contains(&p.plan.key))
                .filter_map(Branch::evidence)
                .collect();
            let prompt = format!(
                concat!(
                    "Assigned scope: {}\nAcceptance criteria (revision {}): {}\n",
                    "Shared user constraints:\n{}\nPrerequisite reports: {}\nFindings requiring correction: {}\n",
                    "Return your own inspection as a fenced deskfleet-result JSON object with verdict ",
                    "(delivered for work; verified or rejected for independent review), exact artifact ",
                    "revision, conclusion, and references (array of retrievable sources)."
                ),
                b.plan.scope,
                self.revision,
                self.criteria,
                self.shared_constraints.join("\n"),
                json!(deps),
                a.feedback.as_deref().unwrap_or("none")
            );
            let mut args = json!({"requestId":a.request_id,"prompt":prompt});
            let desired_spec = AttemptSessionSpec::from_plan(&b.plan);
            let desired_context_str = match desired_spec.context {
                AssignmentContext::Directory => "directory",
                AssignmentContext::Worktree => "worktree",
            };
            let prior_reusable = b.attempts.iter().rev().skip(1).find_map(|p| {
                let e = p.evidence.as_ref()?;
                if e.worker["machineId"] != b.plan.machine_id {
                    return None;
                }
                let matches_spec = if let Some(spec) = &p.session_spec {
                    spec == &desired_spec
                } else {
                    // Legacy persisted attempt before session_spec existed: locate the
                    // create command for this worker session and compare normalized fields.
                    let create_cmd = p
                        .command
                        .as_ref()
                        .filter(|c| c["tool"].as_str().is_some_and(|t| t.ends_with("_create")))
                        .or_else(|| {
                            b.attempts.iter().find_map(|older| {
                                let same_session = older.evidence.as_ref().is_some_and(|oe| {
                                    oe.worker["sessionId"] == e.worker["sessionId"]
                                });
                                if !same_session {
                                    return None;
                                }
                                older.command.as_ref().filter(|c| {
                                    c["tool"].as_str().is_some_and(|t| t.ends_with("_create"))
                                })
                            })
                        });
                    create_cmd.is_some_and(|c| {
                        let c_ctx = c["arguments"]
                            .get("context")
                            .and_then(Value::as_str)
                            .unwrap_or("directory");
                        let c_yolo = c["arguments"]
                            .get("yolo")
                            .and_then(Value::as_bool)
                            .unwrap_or(false);
                        c["arguments"]["workspaceId"] == b.plan.workspace_id
                            && c["arguments"]["provider"] == b.plan.provider
                            && c_ctx == desired_context_str
                            && c["arguments"].get("baseBranch").and_then(Value::as_str)
                                == b.plan.base_branch.as_deref()
                            && c["arguments"].get("configuration") == b.plan.configuration.as_ref()
                            && c_yolo == desired_spec.yolo
                    })
                };
                matches_spec.then_some((p, e))
            });
            let op = if let Some((p, e)) = prior_reusable {
                args["sessionId"] = e.worker["sessionId"].clone();
                args["supersedesRequestId"] = json!(p.request_id);
                args["delivery"] = json!("backlog");
                // session_send also enforces the directory guard; keep the override.
                if b.plan.allow_concurrent_directory == Some(true)
                    && b.plan.effective_context() == AssignmentContext::Directory
                {
                    args["allowConcurrentDirectory"] = json!(true);
                }
                if let Some(locks) = &b.plan.resource_locks
                    && !locks.is_empty()
                {
                    args["resourceLocks"] = json!(locks);
                }
                "send"
            } else {
                let context = b.plan.effective_context();
                // Only supersede via the create command when the prior attempt remains
                // current (completed with evidence/outcome). In-flight priors are
                // stopped via stop_status before this command returns;
                // dispatchAssignment rejects superseding an already-stopped assignment.
                if let Some(prev) = b
                    .attempts
                    .iter()
                    .rev()
                    .skip(1)
                    .find(|p| p.command.is_some())
                    && prev.stop_status.is_none()
                {
                    args["supersedesRequestId"] = json!(prev.request_id);
                }
                args["provider"] = json!(b.plan.provider);
                args["workspaceId"] = json!(b.plan.workspace_id);
                args["title"] = json!(b.plan.key);
                args["context"] = json!(context);
                if let Some(base_branch) = &b.plan.base_branch {
                    args["baseBranch"] = json!(base_branch);
                }
                if let Some(configuration) = &b.plan.configuration {
                    args["configuration"] = configuration.clone();
                }
                if b.plan.allow_concurrent_directory == Some(true)
                    && context == AssignmentContext::Directory
                {
                    args["allowConcurrentDirectory"] = json!(true);
                }
                if let Some(locks) = &b.plan.resource_locks
                    && !locks.is_empty()
                {
                    args["resourceLocks"] = json!(locks);
                }
                args["yolo"] = json!(b.plan.yolo.unwrap_or(false));
                "create"
            };
            let prefix = if local == Some(&b.plan.machine_id) {
                ""
            } else {
                args["machineId"] = json!(b.plan.machine_id);
                "remote_"
            };
            let cmd = json!({"assignment":b.plan.key,"tool":format!("deskfleet_{prefix}session_{op}"),"arguments":args});
            self.branches[i].attempts.last_mut().unwrap().command = Some(cmd);
        }
    }
    pub fn commands(&self) -> Vec<Value> {
        if self.status() != "working" {
            return vec![];
        }
        self.branches
            .iter()
            .filter(|b| !b.stopped)
            .filter_map(|b| b.current())
            .filter(|a| a.evidence.is_none())
            .filter_map(|a| a.command.clone())
            .collect()
    }
    pub fn view(&self, id: &str) -> Value {
        let assignments: Vec<_> = self
            .branches
            .iter()
            .map(|b| {
                let attempts: Vec<_> = b
                    .attempts
                    .iter()
                    .map(|a| {
                        json!({
                            "requestId": a.request_id,
                            "revision": a.revision,
                            "active": a.active,
                            "outcome": a.outcome,
                            "stopStatus": a.stop_status,
                        })
                    })
                    .collect();
                let reports: Vec<_> = b
                    .attempts
                    .iter()
                    .filter_map(|a| {
                        Some(json!({
                            "reportId": a.request_id,
                            "revision": a.revision,
                            "current": a.active,
                            "evidence": a.evidence.as_ref()?,
                        }))
                    })
                    .collect();
                json!({
                    "key": b.plan.key, "role": b.plan.role, "required": b.plan.required,
                    "scope": b.plan.scope, "sourceReports": b.plan.source_reports,
                    "stopped": b.stopped, "machineId": b.plan.machine_id,
                    "workspaceId": b.plan.workspace_id, "provider": b.plan.provider,
                    "context": b.plan.effective_context(), "baseBranch": b.plan.base_branch,
                    "dependsOn": b.plan.depends_on, "requestId": b.current().map(|a| &a.request_id),
                    "attempts": attempts, "reports": reports,
                })
            })
            .collect();
        json!({
            "objectiveId": id, "revision": self.revision, "criteria": self.criteria,
            "sharedConstraints": self.shared_constraints, "status": self.status(),
            "assignments": assignments, "commands": self.commands(),
            "conclusion": self.conclusion, "blocker": self.blocker,
        })
    }
}
