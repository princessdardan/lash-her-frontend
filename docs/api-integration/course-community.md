# Course chat and editor posts

Each enabled course space has one persistent chat and a separate feed of posts. Members enter through the course outline or `/community`. Shared course membership is required for member discovery. Community uses the enrollment projection for discovery and notification delivery, then checks current Course access before serving protected content. A Course outage blocks member access.

## Global chat

Every active signed-in customer can open `/community/global`, even with no enrollments. Editors start text threads from `/admin/community?global=1`. The global feed and reply page refresh every five seconds. Replies appear only under the selected message.

Global chat uses a reserved Community space. Only the global endpoints select it directly. Content operations use the stored parent and space. The global feed needs no synthetic enrollment, directory, or per-customer notification fan-out. Existing editor and member account checks, moderation, retry IDs for replies, and account deletion apply.

## Permissions

- Enrolled learners can send text in chat and comment directly on posts. They can edit or delete their own messages, react to posts and report content. There is no member endpoint for publishing, attaching images or creating another room.
- Staff enter through `/admin/community`. An active staff account with `courses:edit` can publish and manage posts, comment and chat in any enabled course without learner enrollment. The original publisher can add images from the published post detail page when media is enabled.
- The frontend issues exactly one Community administrator capability per request. The API requires `community-editor` under `/v1/admin` and `community-moderator` under `/v1/moderation`. Moderators configure course spaces and handle reports. The learner interface always uses member permissions.

## Reading and writing

- Read the feed at `GET /v1/spaces/{courseId}/posts`. Editors publish at `POST /v1/admin/spaces/{courseId}/posts`. The existing discussion URLs identify individual posts. Comments have one level. Closing comments leaves chat available.
- Read or send messages at `/v1/spaces/{courseId}/chat` or the equivalent editor path under `/v1/admin`. The initial response returns up to 50 messages. Pass `before` for older history or `since` with the change cursor for updates. Drain pages while `more` is true. Merge by ID, apply removals and sort by position.
- The browser polls every five seconds while chat is visible, backs off after failures and clears history on failed access checks. The unread marker stores only the last seen position per account and course in that browser.
- Send a stable `messageId` for chat and reuse the optional `replyId` for comment retries. In-app preferences control new posts, staff comments on posts a learner commented on, and moderation notices. Chat sends no per-message notifications.

## Coordinated release

1. Pin the reviewed API revisions and source hashes in the Phase 2 candidate bundle. Refresh its compatibility review and run `npm run contracts:p2:generate` and `npm run contracts:check`. Keep the archived v1 bundle immutable.
2. Confirm the target and recovery point. Disable Community traffic during the transition. Community migration 0016 **deletes old forum content, reports, moderation actions, reactions and notifications**. Erased attachment references remain for worker cleanup. No Course data reset is needed.
3. Release the matching Community API, gateway and frontend. Verify permissions, enrollment revocation, private media processing, polling capacity and moderation before enabling traffic. The down migration refuses populated communities. Reverting the schema cannot recover deleted records.
