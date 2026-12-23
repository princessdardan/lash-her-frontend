# Community integration

The [Academy product design](academy-design.md) defines navigation and permissions for the first Academy release. The API notes below describe the Community integration and its existing endpoints.

Each enabled course space has one persistent chat and a separate feed of posts. Shared course membership is required for member discovery. Community uses the enrollment projection for discovery and notification delivery, then checks current Course access before serving protected course content. A Course outage blocks member access to that content.

## Global chat

Global chat uses a reserved Community space. Only the global feed endpoints select it directly. Content operations use the stored parent and space. Existing editor and member account checks, moderation, retry IDs for replies, and account deletion apply.

For the Academy release, keep signed-in reads independent of Course enrollment and require current active Course enrollment for customer replies. Staff start threads. Reply notifications go to learners who participated in the thread, subject to their thread mute and Academy notification settings.

## Permissions

- Enrolled learners can send text in chat and comment directly on posts. They can edit or delete their own messages, react to posts and report content. There is no member endpoint for publishing, attaching images or creating another room.
- An active staff account with `courses:edit` can publish and manage posts, comment and chat in any enabled course without learner enrollment. The original publisher can add images from the published post detail page when media is enabled.
- The frontend issues exactly one Community administrator capability per request. The API requires `community-editor` under `/v1/admin` and `community-moderator` under `/v1/moderation`. Moderators configure course spaces and handle reports. The learner interface always uses member permissions.

## Reading and writing

- Read the feed at `GET /v1/spaces/{courseId}/posts`. Editors publish at `POST /v1/admin/spaces/{courseId}/posts`. The existing discussion URLs identify individual posts. Comments have one level. Closing comments leaves chat available.
- Read or send messages at `/v1/spaces/{courseId}/chat` or the equivalent editor path under `/v1/admin`. The initial response returns up to 50 messages. Pass `before` for older history or `since` with the change cursor for updates. Drain pages while `more` is true. Merge by ID, apply removals and sort by position.
- The browser polls every five seconds while chat is visible, backs off after failures and clears history on failed access checks. The unread marker stores only the last seen position per account and course in that browser.
- Send a stable `messageId` for chat and reuse the optional `replyId` for comment retries. Regular chat messages generate no per-message inbox notifications.

## Academy release integration

The Academy uses the Community Academy routes for Global replies, thread mutes, inbox preferences, and author announcements. Pin the matching Community OpenAPI source in the [Phase 2 bundle](../../contracts/api-integration/p2-candidate/README.md), refresh its compatibility inventory, and run `npm run contracts:generate` and `npm run contracts:check`.

Release the frontend, gateway routes, Community API, and Community migration `0017_academy_notifications` as a coordinated set. The migration adds nullable, default-free columns for Academy preferences, notification kinds and account-export snapshots. An unset reply preference allows notifications and an unset mute list is empty.

The original notification kind and account-export schema stay readable by the predecessor. A course update is stored as a post and a Global chat reply as a reply, with the Academy kind stored separately. The protected Academy export endpoint returns the full notification preferences and kinds from the same immutable snapshot. The existing account-export endpoint reads the legacy snapshot. Application rollback retains the migration and both snapshots. The development down migration refuses to discard populated Academy notifications, export snapshots or mute settings.

## December 18 staging release

The [December 18 evidence](../../API-INTEGRATION-EXECUTION.md#active-staging-work) covers the matching Community API, gateway and frontend for that review window. Community migration 0016 applied to an isolated staging copy and cleared old forum content, reports, moderation actions, reactions and notifications. Erased attachment references remained for worker cleanup. The down migration refuses populated communities, and reverting the schema cannot recover deleted records.
