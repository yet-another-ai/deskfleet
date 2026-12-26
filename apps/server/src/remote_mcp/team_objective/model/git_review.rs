//! A Git reviewer gets the immutable commit attested by the execution host.
//! Reports from directory-only workflows can refer to non-Git artifacts.
use super::{ApiError, Assignment, AssignmentContext, Branch, Evidence, Objective, Result, Role};

pub(super) fn validate_context(plan: &Assignment, prior: &[Assignment]) -> Result<()> {
    if plan.role == Role::Verify
        && prior.iter().any(|dependency| {
            dependency.role == Role::Implement
                && plan.depends_on.contains(&dependency.key)
                && dependency.effective_context() != plan.effective_context()
        })
    {
        return Err(ApiError::bad(
            "Use worktree context for both sides of a Git review, or directory for both sides of a non-Git review",
        ));
    }
    Ok(())
}

fn attested(report: &Evidence) -> bool {
    let id = &report.artifact;
    matches!(id.len(), 40 | 64)
        && id
            .bytes()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
        && report.worker["checkoutRevision"].as_str() == Some(id.as_str())
}

impl Objective {
    pub(super) fn git_review_role(&self, assignment: &Assignment) -> Option<Role> {
        if assignment.effective_context() != AssignmentContext::Worktree {
            return None;
        }
        match assignment.role {
            Role::Verify => Some(Role::Verify),
            Role::Implement
                if self.branches.iter().any(|b| {
                    b.plan.role == Role::Verify && b.plan.depends_on.contains(&assignment.key)
                }) =>
            {
                Some(Role::Implement)
            }
            _ => None,
        }
    }

    pub(super) fn check_checkout(&self, branch: &Branch, evidence: &Evidence) -> Result<()> {
        let Some(role) = self.git_review_role(&branch.plan) else {
            return Ok(());
        };
        if !attested(evidence) {
            return Err(ApiError::bad(
                "Git review requires a clean Session worktree at the full commit ID in the artifact report",
            ));
        }
        if role == Role::Implement
            && self.branches.iter().any(|review| {
                review.plan.role == Role::Verify
                    && review.plan.depends_on.contains(&branch.plan.key)
                    && review.attempts.iter().any(|a| {
                        a.revision == self.revision
                            && a.evidence.as_ref().is_some_and(|e| {
                                e.verdict == "rejected" && e.artifact == evidence.artifact
                            })
                    })
            })
        {
            return Err(ApiError::bad(
                "Deliver a new commit to address the independent review findings",
            ));
        }
        if role == Role::Verify
            && branch
                .current()
                .and_then(|attempt| attempt.command.as_ref())
                .and_then(|cmd| cmd["arguments"]["reviewRevision"].as_str())
                != Some(evidence.artifact.as_str())
        {
            return Err(ApiError::bad(
                "Reviewer did not report the assigned Git commit",
            ));
        }
        Ok(())
    }

    pub(super) fn prepare_git_review(
        &self,
        plan: &Assignment,
        prompt: &mut String,
    ) -> Result<Option<String>> {
        match self.git_review_role(plan) {
            Some(Role::Verify) => {
                let implementation = self
                    .branches
                    .iter()
                    .find(|b| {
                        b.plan.role == Role::Implement && plan.depends_on.contains(&b.plan.key)
                    })
                    .and_then(Branch::evidence)
                    .filter(|report| attested(report))
                    .ok_or_else(|| {
                        ApiError::bad("No verified implementation commit is available for review")
                    })?;
                prompt.push_str("\nInspect and test the supplied clean checkout without switching revisions. Return the full Git HEAD commit ID as artifact. Leave the checkout clean.");
                Ok(Some(implementation.artifact.clone()))
            }
            Some(Role::Implement) => {
                prompt.push_str("\nCommit your own changes locally for the independent reviewer, unless constraints prohibit it. Return the full Git HEAD commit ID as artifact. Leave the worktree clean. Report a blocker if you cannot supply this commit.");
                Ok(None)
            }
            _ => Ok(None),
        }
    }
}
