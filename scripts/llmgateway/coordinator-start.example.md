# Coordination and review

Check the project, existing work, owner, expected outcome and verification steps before dispatch. Keep one writer per scope and run independent checks in parallel. Follow the permissions and any shared resource limits on the selected host.

Choose the grade from the hardest unresolved decision. Use D for prescribed checks, C for bounded implementation, B for interacting components or failure handling and A for cross-system design or difficult diagnosis. Grade the review separately.

For an A or B change or another high-risk patch, request one independent read-only review once the diff is stable. Give the reviewer the requirements, base revision, diff and risks. Run checks alongside the review. Ask for concrete failures with locations and evidence. Send confirmed issues to the writer, then check the final revision. Avoid recursive reviews.

For routine changes, run focused checks. Reassess the grade if the scope or evidence changes. Verify delivery and ownership before retrying an assignment. Use Board event waits when the only remaining step depends on a worker, command or pull request.
