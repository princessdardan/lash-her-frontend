# Academy product design

This is the agreed design for the first Academy release. The [execution tracker](../../API-INTEGRATION-EXECUTION.md) records implementation and rollout status.

## Academy and storefront

- The Academy lives at `/academy` on the Lash Her storefront domain. It has its own app layout and navigation, uses Lash Her typography, colors, and editorial style, and provides a clear link back to the storefront.
- The storefront links into the Academy. The course catalog, course pages, previews, and enrollment all live inside the Academy.
- Launch the learner experience and all three Manage Academy sections together.

## Learner landing and course workspace

| Signed-in customer | Academy landing |
| --- | --- |
| At least one active enrollment | Lead with **Continue learning**, which resumes the last lesson where the learner left off. Show **Other courses** and **Recent community activity** below it. Hide **Other courses** when the learner has only one enrollment or the Academy has only one course. Recent community activity can appear for a single-course learner. |
| No active enrollment, multiple available courses | Open the Academy catalog to browse, preview, and enroll. |
| No active enrollment, one available course | Open its Academy course page directly to preview and enroll. |

Each enrolled course has one workspace with **Lessons**, **Posts**, **Course chat**, and **Members** tabs. Learners can switch between them while staying in the same course.

- Switching away from **Lessons** pauses playback and saves the current lesson position. Returning to **Lessons** lets the learner resume from that position.
- Learners can ask a question from a lesson. The question goes into the shared **Course chat** and automatically includes a link back to that lesson.

## Global chat

- **Global chat** is a top-level Academy navigation item accessible from anywhere in the Academy. It also appears as a sidebar on the signed-in customer's landing page, including when that page is the catalog or a single-course page.
- Any signed-in customer can read Global chat. A customer needs at least one active course enrollment to reply. Customers without an active enrollment have read-only access.
- Only authorized staff can start threads. Learner replies appear within the selected staff-started thread.

## Academy notifications

- Provide one **Notifications** inbox across the Academy.
- A course update notification is sent only when an author explicitly announces the change. Editing or publishing course material alone does not send a course update notification. New course posts have their own separate notifications.
- Notify a learner of each new reply in a Global chat thread they have participated in. Learners can mute individual threads and turn off all Global chat reply notifications in Academy settings.
- Keep regular chat messages in chat without per-message inbox notifications.

## Manage Academy

The owner lands directly in **Manage Academy** when entering the Academy as owner. This area is inside the Academy and has a clear link back to the learner-facing Academy.

| Section | Access and workflow |
| --- | --- |
| **Course authoring** | The owner is the sole author today and can edit all Academy courses. Any existing course-author or editor role can edit every Academy course. Authors have a dedicated workspace and can switch to learner preview and back without leaving the course. Authors choose when to announce changes. |
| **Community moderation** | Owner-only for the first release. A dedicated workspace handles Community reports and moderation actions. |
| **Enrollment support** | Owner-only for the first release. A dedicated workspace handles manual course access grants and revocations. |
