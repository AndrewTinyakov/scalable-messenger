# Latest subscriptions with ordered revocation

Status: accepted. Supersedes the sidebar watch and activity channel in ADR 0003.

The original sidebar forwarded every group message hint to every watcher. Membership removal arrived on a separate channel, so a removed member could receive a later preview. Frequent grant renewal and per-frame checks added work without ordering those events.

Publish compact group values and revocations in room order on a companion channel. A latest subscription conflates busy channels while delivering promptly after quiet periods. This bounds fanout by the delivery window at the cost of skipping intermediate values. Controls bypass conflation, and a feed gap pauses delivery until the gateway reauthorizes. Authorizing after feed subscription and tail sampling closes the gap between a membership check and the first observed control. [Latest subscription tests](../../ws/internal/latest/engine_test.go)

A skip can make an unread badge approximate because some skipped messages may be the viewer's own. Edits and deletions can invalidate a preview even without a new message. A stale marker or feed gap triggers batched summary repair, with one request in flight. A shared preview cannot encode personal visibility, so the client fences obsolete previews and pending summary responses after a personal history change. [Client reconciliation tests](../../client/src/app/useMessenger.test.tsx)

A publication before the feed becomes ready can be missed until the next publication or refresh. Opening a chat uses its full stream and authoritative history because a latest value cannot establish recovery coverage.

## Rollout

Across versions that predate latest mode, deploy the API and publisher before the gateway, then deploy the client. Across versions that already support latest mode but lack stale markers, deploy the API, client and gateway before enabling markers in the publisher. Older gateways reject marker envelopes and older clients reject their frames.
