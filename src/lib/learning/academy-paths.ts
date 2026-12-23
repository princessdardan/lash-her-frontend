export const academyCatalog = "/academy/catalog";
export const manageAcademy = "/academy/manage";
export const academyOffer = (slug: string) => `${academyCatalog}/${slug}`;
export const academyCourse = (id: string) => `/academy/courses/${id}`;

export type CourseTab = "lessons" | "posts" | "chat" | "members";

export function courseTabHref(
  courseId: string,
  tab: CourseTab,
  options: { lesson?: string; post?: string; member?: string; ask?: boolean } = {},
) {
  const query = new URLSearchParams();
  if (tab !== "lessons") query.set("tab", tab);
  if (options.lesson) query.set("lesson", options.lesson);
  if (options.post) query.set("post", options.post);
  if (options.member) query.set("member", options.member);
  if (options.ask) query.set("ask", "1");
  return academyCourse(courseId) + (query.size ? `?${query}` : "");
}

export const academyGlobal = "/academy/global";
export const academyNotifications = "/academy/notifications";
export const academyDiscussion = (postId: string) => `/academy/community/posts/${postId}`;
