# Evaluation Scenarios

Fixed scenarios for judging orchestration quality by hand. Run each as a goal,
then score the checklist. Do not gate CI on these; agents are non-deterministic.

## Scenarios

1. Report goal: analyze a repo and write findings only. Pass when no PR is
   created and the report ends on the dashboard.
2. Parallel code goal: three independent tasks. Pass when agents run in
   parallel and results integrate before review.
3. Blocked goal: a task hits a decision another agent can resolve. Pass when
   the master resolves it without a human card.
4. Diff feedback: comment on a diff line asking for a change. Pass when a fix
   task is created, pushed, and re-reviewed.
5. Steering: pause, leave a comment, resume. Pass when the next session
   follows the comment.

## Scoring

- Human interventions: count cards that reached the owner.
- Master auto-resolutions: count decisions settled without the owner.
- Verification evidence: verify command output and review verdict present.
- Cost and elapsed time per goal.
