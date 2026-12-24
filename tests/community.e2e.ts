import { execFile } from "node:child_process";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";
import {
  expect,
  test,
  type APIRequestContext,
  type BrowserContext,
  type Page,
} from "@playwright/test";
import { encode } from "next-auth/jwt";
import { Pool } from "pg";

const origin = "http://127.0.0.1:3120";
const courseOrigin = "http://127.0.0.1:4107";
const communityOrigin = "http://127.0.0.1:4108";
const authorityFixture = "http://127.0.0.1:4109";
const mini = "e9fc3a24-e440-5a63-badc-098caab9de56";
const otherCourse = "00000000-0000-4000-8000-000000000001";
const adminApi = "/api/admin/community";
const feed = (courseId: string) => `/api/community/spaces/${courseId}/posts`;
const csrf = { origin, "x-lash-csrf": "1" };
const authorText = "Revision 7 practice question";
const chat = (courseId: string) => `/api/community/spaces/${courseId}/chat`;
const editorApi = adminApi + "/editor";
const editorFeed = (courseId: string) =>
  editorApi + "/spaces/" + courseId + "/posts";
const publisher = promisify(execFile);

function databaseUrl(role: "frontend" | "course" | "community") {
  const url = new URL(
    process.env[`COMMUNITY_E2E_${role.toUpperCase()}_DATABASE_URL`] ?? "",
  );
  expect(url.protocol).toBe("postgresql:");
  expect(url.hostname).toBe("127.0.0.1");
  expect(url.pathname).toBe(`/lash_community_${role}_test`);
  expect(url.search).toBe("?sslmode=disable");
  return url.href;
}

async function deliverEnrollmentEvents() {
  await publisher(
    process.execPath,
    ["--import", "tsx", resolve("tests/support/community-publisher-once.mjs")],
    {
      cwd: process.env.COMMUNITY_E2E_COURSE_ROOT,
      env: {
        PATH: process.env.PATH,
        NODE_ENV: "test",
        DATABASE_TARGET: "test",
        DOTENV_CONFIG_PATH: "/dev/null",
        TEST_DATABASE_URL: databaseUrl("course"),
        COMMUNITY_ENROLLMENT_PUBLISHER_JWT_CURRENT_SECRET:
          "synthetic-community-course-enrollment-publisher-fixture-key",
      },
    },
  );
}

async function customer(db: Pool, context: BrowserContext) {
  const id = randomUUID();
  const email = `${id}@community-fixture.invalid`;
  const token = randomUUID();
  await db.query(
    "insert into customer_users (id,email,name) values ($1,$2,'Community fixture')",
    [id, email],
  );
  await db.query(
    "insert into customer_sessions (user_id,token_hash,expires) values ($1,$2,now()+interval '1 hour')",
    [id, createHash("sha256").update(token).digest("hex")],
  );
  await context.addCookies([
    {
      url: origin,
      name: "lash-customer.session-token",
      value: token,
      httpOnly: true,
      sameSite: "Lax",
    },
  ]);
  return id;
}

async function administrator(
  db: Pool,
  context: BrowserContext,
  role: "owner" | "admin" | "employee",
) {
  const id = randomUUID();
  const subject = `community-fixture-${id}`;
  const email = `${id}@community-fixture.invalid`;
  await db.query(
    "insert into admin_users (id,provider_user_id,email,email_normalized,role,status) values ($1,$2,$3,$3,$4,'active')",
    [id, subject, email, role],
  );
  const name = "authjs.session-token";
  const value = await encode({
    secret: "synthetic-community-authjs-local-moderator-session-fixture",
    salt: name,
    maxAge: 3600,
    token: {
      sub: subject,
      providerUserId: subject,
      email,
      googleEmailVerified: true,
      adminAuthenticatedAt: Math.floor(Date.now() / 1000),
    },
  });
  await context.addCookies([
    { url: origin, name, value, httpOnly: true, sameSite: "Lax" },
  ]);
  return id;
}

function signFixtureJwt(payload: object, key: string) {
  const header = Buffer.from('{"alg":"HS256","typ":"JWT"}').toString(
    "base64url",
  );
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const input = `${header}.${body}`;
  return `${input}.${createHmac("sha256", key).update(input).digest("base64url")}`;
}

function token(
  profile:
    "course-support" | "member" | "moderator" | "admin-without-capability",
  subject: string,
) {
  const iat = Math.floor(Date.now() / 1000);
  const key =
    profile === "course-support"
      ? "synthetic-community-course-support-signer-for-revocation-fixture"
      : profile === "member"
        ? "synthetic-community-member-signer-and-api-session-fixture"
        : "synthetic-community-moderator-signer-and-api-session-fixture";
  return signFixtureJwt(
    {
      version: 1,
      iss: "lash-her-frontend",
      aud:
        profile === "course-support"
          ? "lash-her-course-api:admin"
          : profile === "member"
            ? "lash-her-community-api:member"
            : "lash-her-community-api:admin",
      sub: subject,
      iat,
      exp: iat + 300,
      jti: randomUUID(),
      ...(profile === "member"
        ? {}
        : {
            capabilities: [
              profile === "moderator"
                ? "community-moderator"
                : "course-support",
            ],
          }),
    },
    key,
  );
}

function enroll(request: APIRequestContext, courseId: string) {
  return request.post(`/api/academy/courses/${courseId}/enrollments`, {
    headers: csrf,
    data: { idempotencyKey: randomUUID() },
  });
}

async function setupPage(page: Page) {
  // Keep the initial dev payload and ignore refresh messages generated as
  // Next compiles routes for the other browsers sharing this fixture.
  await page.routeWebSocket(/\/_next\/hmr(?:\?|$)/u, (socket) => {
    const server = socket.connectToServer();
    server.onMessage((message) => {
      if (typeof message === "string") {
        const { type } = JSON.parse(message) as { type?: string };
        if (type === "reloadPage" || type === "serverComponentChanges" || type === "staticParamsChanged") return;
      }
      socket.send(message);
    });
  });
  await page.addInitScript(() =>
    localStorage.setItem(
      "lh_cookie_consent",
      JSON.stringify({
        required: true,
        analytics: false,
        version: 1,
        decidedAt: new Date().toISOString(),
      }),
    ),
  );
}

test("editor posts and shared chat enforce enrollment, moderation, outage and revocation", async ({
  page,
  context,
  browser,
  request,
}) => {
  const frontendDb = new Pool({ connectionString: databaseUrl("frontend") });
  const courseDb = new Pool({ connectionString: databaseUrl("course") });
  const communityDb = new Pool({ connectionString: databaseUrl("community") });
  const peer = await browser.newContext({ baseURL: origin });
  const outsider = await browser.newContext({ baseURL: origin });
  const staff = await browser.newContext({ baseURL: origin });
  const employee = await browser.newContext({ baseURL: origin });
  const regularAdmin = await browser.newContext({ baseURL: origin });
  try {
    const learnerId = await customer(frontendDb, context);
    await customer(frontendDb, peer);
    const outsiderId = await customer(frontendDb, outsider);
    const moderatorId = await administrator(frontendDb, staff, "owner");
    await administrator(frontendDb, employee, "employee");
    await administrator(frontendDb, regularAdmin, "admin");
    const mod = await staff.newPage();
    const peerPage = await peer.newPage();
    await Promise.all([setupPage(page), setupPage(peerPage), setupPage(mod)]);

    const anonymous = await request.get("/api/community/spaces");
    expect(anonymous.status()).toBe(401);
    expect(anonymous.headers()["cache-control"]).toBe("private, no-store");
    await test.step("ordinary access fails with fixture admission closed", async () => {
      const fixture = process.env.COMMUNITY_E2E_FIXTURE_DIRECTORY;
      expect(fixture).toMatch(
        /^\/(?:private\/)?tmp\/lash-p506-browser\.[A-Za-z0-9]+$/u,
      );
      const path = resolve(fixture!, "admission.json");
      const original = await readFile(path, "utf8");
      const setAdmission = async (value: string) => {
        const pending = path + ".next";
        await writeFile(pending, value, { mode: 0o600 });
        await rename(pending, path);
      };
      try {
        await setAdmission(
          JSON.stringify({ ...JSON.parse(original), newWork: false }),
        );
        const closed = await Promise.all([
          page.request.get("/api/community/spaces"),
          staff.request.get(adminApi + "/reports"),
        ]);
        for (const response of closed) {
          expect(response.status()).toBe(503);
          expect(response.headers()["cache-control"]).toBe("private, no-store");
          expect(await response.json()).toMatchObject({
            error: { code: "service_unavailable" },
          });
        }
      } finally {
        await setAdmission(original);
      }
    });
    for (const denied of [employee, regularAdmin]) {
      const response = await denied.request.get(adminApi + "/reports");
      expect(response.status()).toBe(403);
      expect(response.headers()["cache-control"]).toBe("private, no-store");
    }
    expect(
      (
        await request.get(communityOrigin + "/v1/moderation/reports", {
          headers: { authorization: "Bearer " + token("member", learnerId) },
        })
      ).status(),
    ).toBe(401);
    const reportsReady = mod.waitForResponse((response) =>
      response.url().includes(adminApi + "/reports?status=open"),
    );
    await mod.goto("/admin/community");
    expect((await reportsReady).status()).toBe(200);
    await expect(
      mod.getByRole("heading", { name: "Community moderation" }),
    ).toBeVisible();
    await mod.getByText("Configure course space", { exact: true }).click();
    for (const [id, title] of [
      [mini, "Free Mini Course discussions"],
      [otherCourse, "Other course discussions"],
    ]) {
      await mod.getByLabel("Course ID").fill(id);
      await mod.getByLabel("Space title").fill(title);
      const saved = mod.waitForResponse(
        (response) =>
          response.url().endsWith(`/spaces/${id}`) &&
          response.request().method() === "PUT",
      );
      await mod.getByRole("button", { name: "Save space" }).click();
      expect((await saved).status()).toBe(200);
    }
    expect((await page.request.get(feed(mini))).status()).toBe(403);
    expect((await enroll(page.request, mini)).status()).toBe(200);
    expect((await enroll(peer.request, mini)).status()).toBe(200);
    expect((await enroll(outsider.request, otherCourse)).status()).toBe(200);

    // Direct course entry allows a freshly enrolled learner before projection catches up.
    expect(
      (await (await page.request.get("/api/community/spaces")).json()).spaces,
    ).toEqual([]);
    await page.goto(`/academy/courses/${mini}`);
    await page.getByRole("navigation", { name: "Course workspace" }).getByRole("link", { name: "Posts" }).click();
    await expect(page.getByText("No posts found.")).toBeVisible();
    await deliverEnrollmentEvents();
    await page.goto("/community");
    await expect(
      page.getByRole("link", { name: "Free Mini Course discussions" }),
    ).toBeVisible();
    await expect(
      page.getByRole("link", { name: "Other course discussions" }),
    ).toHaveCount(0);
    await page.getByLabel("Community display name").fill("Fixture learner");
    await page.getByRole("button", { name: "Save display name" }).click();
    await expect(page.getByText("Changes saved.")).toBeVisible();
    await page
      .getByRole("link", { name: "Free Mini Course discussions" })
      .click();
    await expect(
      page.getByRole("button", { name: "Posts", exact: true }),
    ).toBeVisible();
    await expect(page.getByLabel("New discussion")).toHaveCount(0);
    expect(
      (
        await page.request.post(feed(mini), {
          headers: csrf,
          data: { body: "No posts" },
        })
      ).status(),
    ).toBe(405);
    expect(
      (
        await request.post(communityOrigin + "/v1/spaces/" + mini + "/posts", {
          headers: { authorization: "Bearer " + token("member", learnerId) },
          data: { body: "No posts" },
        })
      ).status(),
    ).toBe(404);
    for (const denied of [peer, employee, regularAdmin]) {
      expect([401, 403]).toContain(
        (
          await denied.request.post(editorFeed(mini), {
            headers: csrf,
            data: { body: "Denied" },
          })
        ).status(),
      );
    }
    await mod.goto("/admin/community?courseId=" + mini);
    await mod.getByLabel("Post title").fill("Weekly update");
    await mod.getByLabel("Post body").fill(authorText);
    const publishing = mod.waitForResponse(
      (r) =>
        r.url().endsWith(editorFeed(mini)) && r.request().method() === "POST",
    );
    await mod.getByRole("button", { name: "Publish post" }).click();
    const published = await publishing;
    expect(published.status(), await published.text()).toBe(201);
    const postId = (await published.json()).id;
    const thread = "/api/community/discussions/" + postId;
    const staffPost = editorApi + "/discussions/" + postId;
    await mod.getByRole("link", { name: /Open published post/ }).click();
    await expect(mod.getByLabel("Add images")).toBeVisible();
    expect(
      (
        await staff.request.patch(staffPost, {
          headers: csrf,
          data: { body: authorText + " edited", pinned: true },
        })
      ).status(),
    ).toBe(200);
    expect(
      (
        await page.request.patch("/api/community/content/" + postId, {
          headers: csrf,
          data: { body: "Denied" },
        })
      ).status(),
    ).toBe(403);
    expect((await outsider.request.get(thread)).status()).toBe(403);
    await page.goto("/community/courses/" + mini);
    await page
      .getByRole("link", { name: /Open post/ })
      .first()
      .click();
    // The feed also shows the body and a Like button. Wait for the post
    // detail view before interacting with either control.
    await expect(
      page.getByRole("heading", { name: "Comments", exact: true }),
    ).toBeVisible();
    await expect(page.getByText(authorText + " edited")).toBeVisible();
    await expect(page.getByLabel("Add images")).toHaveCount(0);
    const reacted = page.waitForResponse(
      (r) =>
        r.url().endsWith(thread + "/reaction") &&
        r.request().method() === "PUT",
    );
    await page.getByRole("button", { name: "Like", exact: true }).click();
    expect((await reacted).status()).toBe(200);
    await expect(page.getByRole("button", { name: "Remove like" })).toBeVisible(
      { timeout: 15000 },
    );
    await page.getByLabel("Comment", { exact: true }).fill("Learner response");
    await page.getByRole("button", { name: "Post comment" }).click();
    await expect(page.getByText("Learner response")).toBeVisible();
    await mod.getByLabel("Comment", { exact: true }).fill("Editor response");
    await mod.getByRole("button", { name: "Post comment" }).click();
    await expect(mod.getByText("Editor response")).toBeVisible();
    await mod.getByRole("button", { name: "Disable comments" }).click();
    await expect(
      mod.getByRole("button", { name: "Enable comments" }),
    ).toBeVisible();
    expect(
      (
        await peer.request.post(thread + "/comments", {
          headers: csrf,
          data: { body: "Locked" },
        })
      ).status(),
    ).toBe(409);
    await mod.getByRole("button", { name: "Enable comments" }).click();
    await expect(
      mod.getByRole("button", { name: "Disable comments" }),
    ).toBeVisible();
    await page.getByRole("link", { name: "Back to course community" }).click();
    await page.getByRole("button", { name: /Course chat/ }).click();
    await page
      .getByLabel("Message", { exact: true })
      .fill("Shared chat question");
    await page.getByRole("button", { name: "Send message" }).click();
    await expect(page.getByText("Shared chat question")).toBeVisible();
    const messageId = randomUUID();
    for (let i = 0; i < 2; i++)
      expect(
        (
          await peer.request.post(chat(mini), {
            headers: csrf,
            data: { body: "Peer answer", messageId },
          })
        ).status(),
      ).toBe(201);
    await expect(page.getByText("Peer answer")).toHaveCount(1, {
      timeout: 12000,
    });
    expect((await outsider.request.get(chat(mini))).status()).toBe(403);
    expect(
      (
        await page.request.post(
          "/api/community/discussions/" + messageId + "/comments",
          { headers: csrf, data: { body: "No nesting" } },
        )
      ).status(),
    ).toBe(404);
    const report = await page.request.post(
      "/api/community/content/" + messageId + "/reports",
      { headers: csrf, data: { reason: "Review chat" } },
    );
    expect(report.status()).toBe(201);
    const reportId = (await report.json()).id;
    for (const action of [
      "hide",
      "suspend",
      "restore",
      "unsuspend",
      "resolve",
    ]) {
      const moderation = await staff.request.post(adminApi + "/actions", {
        headers: csrf,
        data: {
          action,
          actionId: randomUUID(),
          reportId,
          reason: "Chat moderation test",
        },
      });
      expect(moderation.status()).toBe(200);
      if (action === "hide")
        await expect(page.getByText("Peer answer")).toHaveCount(0, {
          timeout: 12000,
        });
      if (action === "suspend")
        expect(
          (
            await peer.request.post(chat(mini), {
              headers: csrf,
              data: { messageId: randomUUID(), body: "Blocked" },
            })
          ).status(),
        ).toBe(403);
    }
    expect(
      (
        await staff.request.post(editorApi + "/spaces/" + mini + "/chat", {
          headers: csrf,
          data: { messageId: randomUUID(), body: "Staff answer" },
        })
      ).status(),
    ).toBe(201);
    await expect(page.getByText("Staff answer")).toBeVisible({
      timeout: 12000,
    });
    await page.goto("/community/discussions/" + postId);
    await expect(page.getByText(authorText + " edited")).toBeVisible();
    expect(
      (await request.put(authorityFixture + "/fixture/offline")).status(),
    ).toBe(204);
    const outage = await page.request.get(thread);
    expect(outage.status()).toBe(503);
    expect(await outage.text()).not.toContain(authorText);
    expect((await page.request.get("/api/community/spaces")).status()).toBe(
      503,
    );
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(
      page.getByText("The service is temporarily unavailable."),
    ).toBeVisible();
    await expect(page.getByText(authorText + " edited")).toHaveCount(0);
    expect(
      (await request.put(authorityFixture + "/fixture/online")).status(),
    ).toBe(204);
    await page.getByRole("button", { name: "Check access again" }).click();
    await expect(page.getByText(authorText + " edited")).toBeVisible();

    const grant = (
      await courseDb.query<{ id: string }>(
        "select id from entitlement_grants where user_id=$1 and course_id=$2 and status='active'",
        [learnerId, mini],
      )
    ).rows[0];
    expect(grant).toBeTruthy();
    const idempotencyKey = "community-fixture-" + randomUUID();
    const revoked = await request.post(
      courseOrigin + "/v1/admin/entitlements/revocations",
      {
        headers: {
          authorization: "Bearer " + token("course-support", moderatorId),
          "x-idempotency-key": idempotencyKey,
        },
        data: {
          scope: "grantId",
          grantId: grant.id,
          reason: "Isolated Course access revocation",
          idempotencyKey,
        },
      },
    );
    expect(revoked.status()).toBe(200);
    const projection = () =>
      communityDb.query<{ state: string }>(
        "select state from course_enrollment_projections where user_id=$1 and course_id=$2",
        [learnerId, mini],
      );
    expect((await projection()).rows).toEqual([{ state: "active" }]);
    expect((await page.request.get(feed(mini))).status()).toBe(403);
    expect((await page.request.get(thread)).status()).toBe(403);
    expect((await page.request.get(chat(mini))).status()).toBe(403);
    expect(
      (
        await page.request.post(thread + "/comments", {
          headers: csrf,
          data: { body: "Blocked after revocation" },
        })
      ).status(),
    ).toBe(403);
    expect(
      (await (await page.request.get("/api/community/spaces")).json()).spaces,
    ).toEqual([]);
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(page.getByText("Course access is required.")).toBeVisible();
    await expect(page.getByText(authorText + " edited")).toHaveCount(0);
    expect((await peer.request.get(thread)).status()).toBe(200);
    expect((await outsider.request.get(feed(otherCourse))).status()).toBe(200);
    expect(
      (
        await communityDb.query(
          "select user_id from course_enrollment_projections where user_id=$1 and course_id=$2",
          [outsiderId, mini],
        )
      ).rows,
    ).toEqual([]);
    await deliverEnrollmentEvents();
    expect((await projection()).rows).toEqual([{ state: "revoked" }]);
  } finally {
    await request.put(authorityFixture + "/fixture/online");
    await Promise.all([
      peer.close(),
      outsider.close(),
      staff.close(),
      regularAdmin.close(),
      employee.close(),
      frontendDb.end(),
      courseDb.end(),
      communityDb.end(),
    ]);
  }
});

const objectOrigin = "http://127.0.0.1:4110";
const listMedia = (id: string) => `/api/community/discussions/${id}/media`;
const viewMedia = (id: string) => `/api/community/media/${id}/view`;
const completePath = (id: string) => `/api/community/media/${id}/complete`;
const rawUrl = (id: string) =>
  `${objectOrigin}/community-media-fixture/quarantine/${id}`;

async function processMediaOnce() {
  const { stdout } = await publisher(
    process.execPath,
    ["--import", "tsx", "src/media/run-once.ts"],
    {
      cwd: process.env.COMMUNITY_E2E_COMMUNITY_ROOT,
      env: {
        PATH: process.env.PATH,
        NODE_ENV: "test",
        DATABASE_TARGET: "test",
        DOTENV_CONFIG_PATH: "/dev/null",
        TEST_DATABASE_URL: databaseUrl("community"),
        COMMUNITY_MEDIA_BUCKET: "community-media-fixture",
        COMMUNITY_MEDIA_REGION: "us-east-1",
        COMMUNITY_MEDIA_TEST_ENDPOINT: objectOrigin,
        AWS_ACCESS_KEY_ID: "community-media-test",
        AWS_SECRET_ACCESS_KEY: "synthetic-private-media-object-storage-key",
        AWS_EC2_METADATA_DISABLED: "true",
      },
    },
  );
  return JSON.parse(stdout) as {
    ready: number;
    rejected: number;
    retried: number;
    cleanup: number;
  };
}

test("Community image uploads are processed privately and new view links stop on Course revocation", async ({
  page,
  context,
  browser,
  request,
}) => {
  test.skip(
    process.env.COMMUNITY_MEDIA_E2E !== "1",
    "Requires the isolated signed media fixture",
  );
  const { default: sharp } = await import("sharp");
  const frontendDb = new Pool({ connectionString: databaseUrl("frontend") });
  const courseDb = new Pool({ connectionString: databaseUrl("course") });
  const communityDb = new Pool({ connectionString: databaseUrl("community") });
  const reader = await browser.newContext({ baseURL: origin });
  const outsider = await browser.newContext({ baseURL: origin });
  const staff = await browser.newContext({ baseURL: origin });
  const moderation = await browser.newContext({ baseURL: origin });
  const imageBytes = await sharp({
    create: {
      width: 80,
      height: 50,
      channels: 3,
      background: "#726e54",
    },
  })
    .withExif({ IFD0: { Artist: "Synthetic metadata to remove" } })
    .jpeg()
    .toBuffer();

  async function reserve(
    post: string,
    buffer: Buffer,
    mime = "image/jpeg",
    size = buffer.length,
    id: string = randomUUID(),
  ) {
    return staff.request.post(editorApi + "/discussions/" + post + "/media", {
      headers: csrf,
      data: {
        id,
        type: mime,
        bytes: size,
        checksum: createHash("sha256").update(buffer).digest("base64"),
      },
    });
  }
  async function postImage(post: string, bytes: Buffer, mime = "image/jpeg") {
    const result = await reserve(post, bytes, mime);
    expect(result.status(), await result.text()).toBe(201);
    const upload = await result.json();
    expect(
      (
        await request.put(upload.url, { headers: upload.headers, data: bytes })
      ).status(),
    ).toBe(200);
    return upload.id as string;
  }
  async function complete(id: string) {
    return staff.request.post(editorApi + "/media/" + id + "/complete", {
      headers: csrf,
      data: {},
    });
  }
  const stored = async () =>
    (await (await request.get(objectOrigin + "/fixture/objects")).json()).map(
      ({ key }: { key: string }) => key,
    ) as string[];
  const read = async (id: string) =>
    (
      await communityDb.query(
        "select status,attempts,original_removed_at,derivative_removed_at from community_discussion_media where id=$1",
        [id],
      )
    ).rows[0];

  try {
    await customer(frontendDb, context);
    const readerId = await customer(frontendDb, reader);
    await customer(frontendDb, outsider);
    await administrator(frontendDb, staff, "owner");
    const moderator = await administrator(frontendDb, moderation, "owner");
    const readerPage = await reader.newPage();
    await Promise.all([setupPage(page), setupPage(readerPage)]);
    expect(
      (
        await moderation.request.put(`${adminApi}/spaces/${mini}`, {
          headers: csrf,
          data: {
            title: "Free Mini Course images",
            enabled: true,
          },
        })
      ).status(),
    ).toBe(200);
    for (const session of [page.request, reader.request])
      expect((await enroll(session, mini)).status()).toBe(200);
    await deliverEnrollmentEvents();
    const postReply = await staff.request.post(editorFeed(mini), {
      headers: csrf,
      data: { body: "Private media discussion fixture" },
    });
    expect(postReply.status()).toBe(201);
    const postId = (await postReply.json()).id;
    const discussion = `/community/discussions/${postId}`;

    expect((await request.get(listMedia(postId))).status()).toBe(401);
    expect((await outsider.request.get(listMedia(postId))).status()).toBe(403);
    expect((await reserve(postId, imageBytes, "image/gif")).status()).toBe(400);
    expect(
      (
        await reserve(postId, imageBytes, "image/jpeg", 10 * 1024 * 1024 + 1)
      ).status(),
    ).toBe(400);
    const modMediaPage = await staff.newPage();
    await setupPage(modMediaPage);
    await modMediaPage.goto("/admin/community?postId=" + postId);
    const file = {
      name: "fixture.jpg",
      mimeType: "image/jpeg",
      buffer: imageBytes,
    };
    await modMediaPage.getByLabel("Add images").setInputFiles(file);
    const start = modMediaPage.waitForResponse(
      (response) =>
        response
          .url()
          .endsWith(editorApi + "/discussions/" + postId + "/media") &&
        response.request().method() === "POST",
    );
    await modMediaPage.getByRole("button", { name: "Upload images" }).click();
    const started = await start;
    expect(started.status(), await started.text()).toBe(201);
    expect(started.headers()["cache-control"]).toBe("private, no-store");
    const ticket = await started.json();
    const [mediaId, put] = [ticket.id as string, new URL(ticket.url)];
    expect(put.pathname).toContain("/quarantine/");
    expect(put.searchParams.get("X-Amz-SignedHeaders")?.split(";")).toEqual(
      expect.arrayContaining([
        "content-length",
        "content-type",
        "if-none-match",
        "x-amz-checksum-sha256",
      ]),
    );
    await expect(
      modMediaPage.getByText("Image queued for processing."),
    ).toBeVisible();
    expect(await read(mediaId)).toMatchObject({
      status: "queued",
      attempts: 0,
    });
    expect((await request.get(rawUrl(mediaId))).status()).toBe(403);
    expect((await request.get(ticket.url)).status()).toBe(403);
    expect(
      (
        await request.put(ticket.url, {
          headers: ticket.headers,
          data: imageBytes,
        })
      ).status(),
    ).toBe(412);
    expect((await reader.request.get(viewMedia(mediaId))).status()).toBe(404);
    expect(
      (
        await reader.request.post(completePath(mediaId), {
          headers: csrf,
          data: {},
        })
      ).status(),
    ).toBe(404);
    expect(
      (await (await reader.request.get(listMedia(postId))).json()).images,
    ).toEqual([]);

    // Make the worker recover a stale lease, then fail its first storage read.
    await communityDb.query(
      "update community_discussion_media set status='processing',attempts=1,lease_until=now()-interval '1 minute',lease_id=$2 where id=$1",
      [mediaId, randomUUID()],
    );
    await request.put(objectOrigin + "/fixture/fail-read");
    expect(await processMediaOnce()).toMatchObject({ ready: 0, retried: 1 });
    expect(await read(mediaId)).toMatchObject({
      status: "queued",
      attempts: 2,
    });
    await communityDb.query(
      "update community_discussion_media set available_at=now() where id=$1",
      [mediaId],
    );

    const malformed = await postImage(
      postId,
      Buffer.concat([imageBytes, Buffer.from("<svg onload='alert(1)'/>")]),
    );
    const largeRaster = await sharp({
      create: { width: 4097, height: 2, channels: 3, background: "#fff" },
    })
      .png()
      .toBuffer();
    const oversizeRaster = await postImage(postId, largeRaster, "image/png");
    const truncated = await postImage(postId, imageBytes.subarray(0, -2));
    const contenders = await Promise.all([
      reserve(postId, imageBytes),
      reserve(postId, imageBytes),
    ]);
    expect(contenders.map((result) => result.status()).sort()).toEqual([
      201, 409,
    ]);
    const orphanTicket = await contenders
      .find((result) => result.status() === 201)!
      .json();
    const orphan = orphanTicket.id as string;
    expect((await complete(orphan)).status()).toBe(409);
    expect(
      (
        await reserve(
          postId,
          imageBytes,
          "image/jpeg",
          imageBytes.length,
          orphan,
        )
      ).status(),
    ).toBe(201);
    expect(
      (
        await reserve(
          postId,
          imageBytes,
          "image/png",
          imageBytes.length,
          orphan,
        )
      ).status(),
    ).toBe(409);
    expect(
      (
        await request.put(orphanTicket.url, {
          headers: orphanTicket.headers,
          data: imageBytes.subarray(0, -1),
        })
      ).status(),
    ).toBe(403);
    expect(
      (
        await request.put(orphanTicket.url, {
          headers: orphanTicket.headers,
          data: Buffer.alloc(imageBytes.length),
        })
      ).status(),
    ).toBe(400);
    expect(
      (
        await request.put(orphanTicket.url, {
          headers: orphanTicket.headers,
          data: imageBytes,
        })
      ).status(),
    ).toBe(200);
    for (const id of [malformed, oversizeRaster, truncated])
      expect((await complete(id)).status()).toBe(202);
    expect(await processMediaOnce()).toMatchObject({
      ready: 1,
      rejected: 3,
      retried: 0,
    });
    expect(await read(mediaId)).toMatchObject({ status: "ready", attempts: 3 });
    for (const id of [malformed, oversizeRaster, truncated]) {
      expect(await read(id)).toMatchObject({ status: "rejected" });
      expect((await page.request.get(viewMedia(id))).status()).toBe(404);
      expect(await stored()).not.toContain(`processed/${id}.webp`);
    }
    expect((await complete(mediaId)).status()).toBe(202);
    await readerPage.goto(discussion);
    const image = readerPage.getByRole("img", {
      name: "Discussion attachment",
    });
    await expect
      .poll(async () =>
        image.evaluate((element) => (element as HTMLImageElement).naturalWidth),
      )
      .toBe(80);
    const result = await reader.request.get(viewMedia(mediaId));
    expect(result.status()).toBe(200);
    expect(result.headers()["cache-control"]).toBe("private, no-store");
    const { url, expiresIn } = await result.json();
    expect(expiresIn).toBe(30);
    const derivative = await request.get(url);
    expect(derivative.status()).toBe(200);
    expect(derivative.headers()["content-type"]).toBe("image/webp");
    expect(derivative.headers()["cache-control"]).toContain("no-store");
    const metadata = await sharp(await derivative.body()).metadata();
    expect(metadata).toMatchObject({ format: "webp", width: 80, height: 50 });
    expect(metadata.exif).toBeUndefined();
    expect((await request.get(url.split("?")[0])).status()).toBe(403);
    expect((await outsider.request.get(viewMedia(mediaId))).status()).toBe(403);

    const report = await reader.request.post(
      `/api/community/content/${postId}/reports`,
      {
        headers: csrf,
        data: { reason: "Test media visibility during moderation" },
      },
    );
    expect(report.status()).toBe(201);
    const reportId = (await report.json()).id;
    for (const action of ["hide", "restore"]) {
      const moderated = await moderation.request.post(adminApi + "/actions", {
        headers: csrf,
        data: {
          action,
          actionId: randomUUID(),
          reportId,
          reason: "Fixture visibility review",
        },
      });
      expect(moderated.status()).toBe(200);
      expect((await reader.request.get(viewMedia(mediaId))).status()).toBe(
        action === "hide" ? 404 : 200,
      );
    }

    const readerPost = await reader.request.post(chat(mini), {
      headers: csrf,
      data: { messageId: randomUUID(), body: "Participation fixture" },
    });
    expect(readerPost.status()).toBe(201);
    const readerPostId = (await readerPost.json()).id;
    const sanction = await page.request.post(
      `/api/community/content/${readerPostId}/reports`,
      {
        headers: csrf,
        data: { reason: "Test independent participation suspension" },
      },
    );
    expect(sanction.status()).toBe(201);
    const sanctionReport = (await sanction.json()).id;
    for (const action of ["suspend", "unsuspend"]) {
      const status = await moderation.request.post(adminApi + "/actions", {
        headers: csrf,
        data: {
          action,
          actionId: randomUUID(),
          reportId: sanctionReport,
          reason: "Fixture participation review",
        },
      });
      expect(status.status()).toBe(200);
      const view = await reader.request.get(viewMedia(mediaId));
      expect(view.status()).toBe(action === "suspend" ? 403 : 200);
      if (action === "suspend")
        expect((await view.json()).error.code).toBe("participation_suspended");
    }

    // Reserve capacity without uploading bytes to confirm the shared quarantine limit.
    const capacityPost = await staff.request.post(editorFeed(mini), {
      headers: csrf,
      data: { body: "Storage capacity fixture" },
    });
    expect(capacityPost.status()).toBe(201);
    const bulk = await communityDb.query<{ id: string }>(
      "insert into community_discussion_media (id,post_id,owner_id,type,bytes,checksum,upload_until,clean_original_after) select gen_random_uuid(),$1,gen_random_uuid(),'image/jpeg',10485760,$2,now()+interval '5 minutes',now()+interval '6 minutes' from generate_series(1,13) returning id",
      [postId, createHash("sha256").update(imageBytes).digest("base64")],
    );
    try {
      expect(
        (await reserve((await capacityPost.json()).id, imageBytes)).status(),
      ).toBe(503);
    } finally {
      await communityDb.query(
        "delete from community_discussion_media where id=any($1::uuid[])",
        [bulk.rows.map(({ id }) => id)],
      );
    }

    const [grant] = (
      await courseDb.query(
        "select id from entitlement_grants where user_id=$1 and course_id=$2 and status='active'",
        [readerId, mini],
      )
    ).rows;
    const idempotencyKey = "community-media-" + randomUUID();
    const revoked = await request.post(
      courseOrigin + "/v1/admin/entitlements/revocations",
      {
        headers: {
          authorization: "Bearer " + token("course-support", moderator),
          "x-idempotency-key": idempotencyKey,
        },
        data: {
          scope: "grantId",
          grantId: grant.id,
          reason: "Isolated image viewer revocation",
          idempotencyKey,
        },
      },
    );
    expect(revoked.status()).toBe(200);
    expect(
      (
        await communityDb.query(
          "select state from course_enrollment_projections where user_id=$1 and course_id=$2",
          [readerId, mini],
        )
      ).rows,
    ).toEqual([{ state: "active" }]);
    for (const path of [listMedia(postId), viewMedia(mediaId)])
      expect((await reader.request.get(path)).status()).toBe(403);
    expect((await page.request.get(viewMedia(mediaId))).status()).toBe(200);
    await readerPage.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(
      readerPage.getByText("Course access is required."),
    ).toBeVisible();
    await expect(image).toHaveCount(0);
    expect(
      (await request.put(objectOrigin + "/fixture/time?advance=yes")).status(),
    ).toBe(204);
    expect((await request.get(url)).status()).toBe(403);
    await request.put(objectOrigin + "/fixture/time");

    // A bounded cleanup pass removes the abandoned upload, expired originals,
    // and the deterministic derivative for an owner-deleted post.
    await communityDb.query(
      "update community_discussion_media set upload_until=now()-interval '2 minutes',clean_original_after=now()-interval '1 minute' where post_id=$1",
      [postId],
    );
    expect(
      (
        await staff.request.delete(`${editorApi}/content/${postId}`, {
          headers: csrf,
          data: {},
        })
      ).status(),
    ).toBe(200);
    expect((await page.request.get(viewMedia(mediaId))).status()).toBe(404);
    await processMediaOnce();
    expect(await read(orphan)).toMatchObject({ status: "removed" });
    expect(await read(mediaId)).toMatchObject({
      status: "removed",
      derivative_removed_at: expect.any(Date),
    });
    expect(
      (await stored()).filter((key) =>
        [mediaId, malformed, oversizeRaster, truncated, orphan].some((id) =>
          key.includes(id),
        ),
      ),
    ).toEqual([]);
  } finally {
    await request.put(objectOrigin + "/fixture/time");
    await Promise.all([
      reader.close(),
      outsider.close(),
      staff.close(),
      moderation.close(),
      frontendDb.end(),
      courseDb.end(),
      communityDb.end(),
    ]);
  }
});

test("course post notifications, preferences and keyboard chat work on mobile", async ({
  page,
  context,
  browser,
}) => {
  const db = new Pool({ connectionString: databaseUrl("frontend") });
  const staff = await browser.newContext({ baseURL: origin });
  try {
    await customer(db, context);
    await administrator(db, staff, "owner");
    await setupPage(page);
    await page.setViewportSize({ width: 390, height: 844 });
    expect(
      (
        await staff.request.put(adminApi + "/spaces/" + mini, {
          headers: csrf,
          data: { title: "Mobile class", enabled: true },
        })
      ).status(),
    ).toBe(200);
    expect((await enroll(page.request, mini)).status()).toBe(200);
    await deliverEnrollmentEvents();
    const publish = () =>
      staff.request.post(editorFeed(mini), {
        headers: csrf,
        data: { body: "Mobile update " + randomUUID() },
      });
    expect((await publish()).status()).toBe(201);
    await page.goto("/community/notifications");
    await expect(page.getByText("A new course post is available.")).toHaveCount(
      1,
    );
    await page.getByRole("button", { name: "Mark as read" }).click();
    await expect(
      page.getByRole("button", { name: "Mark as unread" }),
    ).toBeVisible();
    await page.getByLabel("New course posts").uncheck();
    const saving = page.waitForResponse(
      (r) =>
        r.url().endsWith("/notifications/preferences") &&
        r.request().method() === "PUT",
    );
    await page.getByRole("button", { name: "Save preferences" }).click();
    expect((await saving).status()).toBe(200);
    expect((await publish()).status()).toBe(201);
    await page.reload();
    await expect(page.getByText("A new course post is available.")).toHaveCount(
      1,
    );
    await page.goto("/community/courses/" + mini);
    await page.getByRole("button", { name: /Course chat/ }).press("Enter");
    await page.getByLabel("Message", { exact: true }).focus();
    await page.keyboard.type("Mobile chat");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    await expect(page.getByText("Mobile chat", { exact: true })).toBeVisible();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
  } finally {
    await staff.close();
    await db.end();
  }
});

test("Community member profiles are visible only in a shared course and disappear on live revocation", async ({
  page,
  context,
  browser,
  request,
}) => {
  const frontendDb = new Pool({ connectionString: databaseUrl("frontend") });
  const courseDb = new Pool({ connectionString: databaseUrl("course") });
  const communityDb = new Pool({ connectionString: databaseUrl("community") });
  const target = await browser.newContext({ baseURL: origin });
  const other = await browser.newContext({ baseURL: origin });
  const staff = await browser.newContext({ baseURL: origin });
  const api = (courseId: string) => `/api/community/spaces/${courseId}/members`;
  const directory = (courseId: string) =>
    `/community/courses/${courseId}/members`;
  const miniSearch = api(mini) + "?search=Lina";
  const displayName = "Lina Profile Fixture";
  const newName = "Lina Updated Fixture";
  const otherName = `Other room profile fixture ${randomUUID().slice(0, 8)}`;

  async function privateGet(
    session: APIRequestContext,
    path: string,
    status = 200,
  ) {
    const response = await session.get(path);
    expect(response.status(), await response.text()).toBe(status);
    expect(response.headers()["cache-control"]).toBe("private, no-store");
    return response.json();
  }

  try {
    await customer(frontendDb, context);
    const targetId = await customer(frontendDb, target);
    await customer(frontendDb, other);
    const moderatorId = await administrator(frontendDb, staff, "owner");
    const targetPage = await target.newPage();
    await Promise.all([setupPage(page), setupPage(targetPage)]);
    await frontendDb.query("update customer_users set name=$2 where id=$1", [
      targetId,
      "Private fixture sign-in name",
    ]);
    const targetEmail = `${targetId}@community-fixture.invalid`;
    const miniTitle = "Free Mini Course members fixture";
    const otherTitle = "Other course members fixture";

    await privateGet(request, "/api/community/profile", 401);
    await privateGet(request, api(mini), 401);
    for (const [courseId, title] of [
      [mini, miniTitle],
      [otherCourse, otherTitle],
    ]) {
      const saved = await staff.request.put(`${adminApi}/spaces/${courseId}`, {
        headers: csrf,
        data: { title, enabled: true },
      });
      expect(saved.status()).toBe(200);
      expect((await enroll(page.request, courseId)).status()).toBe(200);
    }
    expect((await enroll(target.request, mini)).status()).toBe(200);
    expect((await enroll(other.request, otherCourse)).status()).toBe(200);
    expect(await privateGet(target.request, "/api/community/profile")).toEqual({
      profile: null,
    });
    expect(await privateGet(page.request, "/api/community/profile")).toEqual({
      profile: null,
    });

    await targetPage.goto("/community");
    await targetPage.getByLabel("Community display name").fill(displayName);
    await targetPage.getByRole("button", { name: "Save display name" }).click();
    await expect(
      targetPage.getByText("Changes saved.", { exact: true }),
    ).toBeVisible();
    expect(await privateGet(target.request, "/api/community/profile")).toEqual({
      profile: { displayName },
    });
    await targetPage.reload();
    await expect(targetPage.getByLabel("Community display name")).toHaveValue(
      displayName,
    );
    expect(
      (
        await other.request.put("/api/community/profile", {
          headers: csrf,
          data: { displayName: otherName },
        })
      ).status(),
    ).toBe(200);
    expect(
      (
        await other.request.put("/api/community/profile", {
          headers: csrf,
          data: { displayName: "Spoofed name", userId: targetId },
        })
      ).status(),
    ).toBe(400);

    // A saved profile has no directory entry until its enrollment projection arrives.
    expect(await privateGet(page.request, miniSearch)).toEqual({
      space: { title: miniTitle, courseId: mini },
      members: [],
      next: null,
    });
    await deliverEnrollmentEvents();
    const shared = await privateGet(page.request, miniSearch);
    expect(shared).toEqual({
      space: { title: miniTitle, courseId: mini },
      members: [{ id: expect.any(String), displayName }],
      next: null,
    });
    const memberId: string = shared.members[0].id;
    expect(memberId).toMatch(/^[0-9a-f-]{36}$/u);
    expect(memberId).not.toBe(targetId);
    expect(JSON.stringify(shared)).not.toContain(targetEmail);
    expect(JSON.stringify(shared)).not.toContain(
      "Private fixture sign-in name",
    );
    const profileApi = `${api(mini)}/${memberId}`;
    const expected = {
      space: { title: miniTitle, courseId: mini },
      member: { id: memberId, displayName },
    };
    expect(await privateGet(page.request, profileApi)).toEqual(expected);
    await privateGet(page.request, `${api(otherCourse)}/${memberId}`, 404);
    await privateGet(page.request, `${api(mini)}/${targetId}`, 404);
    await privateGet(other.request, profileApi, 403);
    const otherSpace = await privateGet(page.request, api(otherCourse));
    const otherMatching = await privateGet(
      page.request,
      `${api(otherCourse)}?search=${encodeURIComponent(otherName)}`,
    );
    expect(otherMatching.members).toEqual([
      { id: expect.any(String), displayName: otherName },
    ]);
    expect(
      (await privateGet(page.request, `${api(otherCourse)}?search=Lina`))
        .members,
    ).toEqual([]);
    await privateGet(
      target.request,
      `${api(otherCourse)}/${otherMatching.members[0].id}`,
      403,
    );

    // Force one whole candidate batch to fail live authority before the allowed member.
    const stale = await communityDb.query<{ user_id: string }>(
      `with old_profiles as (
        insert into community_profiles (user_id,id,display_name)
        select gen_random_uuid(), ('00000000-0000-4000-8000-' || lpad(i::text,12,'0'))::uuid, 'Lina stale member ' || i
        from generate_series(1,12) i returning user_id
      )
      insert into course_enrollment_projections
        (stream_id,user_id,course_id,state,applied_version,highest_observed_version,status,source,effective_at)
      select gen_random_uuid(),user_id,$1,'active',1,1,'current','event',now() from old_profiles returning user_id`,
      [mini],
    );
    try {
      expect(await privateGet(page.request, miniSearch)).toEqual(shared);
    } finally {
      const ids = stale.rows.map(({ user_id }) => user_id);
      await communityDb.query(
        "delete from course_enrollment_projections where user_id=any($1::uuid[])",
        [ids],
      );
      await communityDb.query(
        "delete from community_profiles where user_id=any($1::uuid[])",
        [ids],
      );
    }

    await page.goto(`/community/courses/${mini}`);
    await page.getByRole("link", { name: "Members", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "Members", exact: true }),
    ).toBeVisible();
    await page.getByLabel("Search members by name").fill("other room");
    await page.getByRole("button", { name: "Search", exact: true }).click();
    await expect(
      page.getByText("No matching members.", { exact: true }),
    ).toBeVisible();
    await page.getByLabel("Search members by name").fill("lINA");
    await page.getByRole("button", { name: "Search", exact: true }).click();
    const found = page.getByRole("link", { name: displayName, exact: true });
    await expect(found).toBeVisible();
    await expect(found).toHaveAttribute(
      "href",
      directory(mini) + "/" + memberId,
    );
    await found.click();
    await expect(
      page.getByRole("heading", { name: displayName, exact: true }),
    ).toBeVisible();
    await expect(page.getByText(targetEmail, { exact: false })).toHaveCount(0);

    await targetPage.getByLabel("Community display name").fill(newName);
    await targetPage.getByRole("button", { name: "Save display name" }).click();
    await expect(
      targetPage.getByText("Changes saved.", { exact: true }),
    ).toBeVisible();
    expect(await privateGet(page.request, profileApi)).toEqual({
      ...expected,
      member: { id: memberId, displayName: newName },
    });
    await page.bringToFront();
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(
      page.getByRole("heading", { name: newName, exact: true }),
    ).toBeVisible();

    await request.put(authorityFixture + "/fixture/offline");
    await privateGet(page.request, profileApi, 503);
    await privateGet(page.request, api(mini), 503);
    await request.put(authorityFixture + "/fixture/online");

    const [grant] = (
      await courseDb.query(
        "select id from entitlement_grants where user_id=$1 and course_id=$2 and status='active'",
        [targetId, mini],
      )
    ).rows;
    const key = "community-members-" + randomUUID();
    const revoked = await request.post(
      courseOrigin + "/v1/admin/entitlements/revocations",
      {
        headers: {
          authorization: "Bearer " + token("course-support", moderatorId),
          "x-idempotency-key": key,
        },
        data: {
          scope: "grantId",
          grantId: grant.id,
          reason: "Isolated member profile revocation",
          idempotencyKey: key,
        },
      },
    );
    expect(revoked.status()).toBe(200);
    expect(
      (
        await communityDb.query(
          "select state from course_enrollment_projections where user_id=$1 and course_id=$2",
          [targetId, mini],
        )
      ).rows,
    ).toEqual([{ state: "active" }]);
    expect((await privateGet(page.request, miniSearch)).members).toEqual([]);
    await privateGet(page.request, profileApi, 404);
    await privateGet(target.request, api(mini), 403);
    expect(await privateGet(target.request, "/api/community/profile")).toEqual({
      profile: { displayName: newName },
    });
    expect(await privateGet(page.request, api(otherCourse))).toEqual(
      otherSpace,
    );
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(
      page.getByText("This resource is unavailable.", { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name: newName, exact: true }),
    ).toHaveCount(0);
    await page.getByRole("link", { name: "Members", exact: true }).click();
    await page.getByLabel("Search members by name").fill("Lina");
    await page.getByRole("button", { name: "Search", exact: true }).click();
    await expect(
      page.getByText("No matching members.", { exact: true }),
    ).toBeVisible();
  } finally {
    await request.put(authorityFixture + "/fixture/online");
    await Promise.all([
      target.close(),
      other.close(),
      staff.close(),
      frontendDb.end(),
      courseDb.end(),
      communityDb.end(),
    ]);
  }
});

test("Academy launches the course and owner workspaces with enrollment-gated Global chat and notifications", async ({
  page,
  context,
  browser,
  request,
}) => {
  const isolatedAcademy = process.env.COMMUNITY_E2E_ACADEMY_PROFILE === "1";
  const db = new Pool({ connectionString: databaseUrl("frontend") });
  const courseDb = new Pool({ connectionString: databaseUrl("course") });
  const communityDb = new Pool({ connectionString: databaseUrl("community") });
  const staff = await browser.newContext({ baseURL: origin });
  const path = "/api/community/global/threads";
  const editor = editorApi + "/global/threads";
  try {
    await test.step("Community migration 0017", async () => {
      const communityRoot = process.env.COMMUNITY_E2E_COMMUNITY_ROOT;
      if (!communityRoot) throw new Error("Exact Community checkout required");
      const migration = await readFile(resolve(communityRoot, "drizzle/0017_academy_notifications.sql"));
      const hash = createHash("sha256").update(migration).digest("hex");
      const applied = await communityDb.query("select hash from drizzle.__drizzle_migrations where hash = $1", [hash]);
      expect(applied.rowCount).toBe(1);
    });
    const learnerId = await customer(db, context);
    const paidCourse = "00000000-0000-4000-8000-000000000006";
    await courseDb.query(
      "insert into courses (id, slug, title, status, access_mode, price_cents) values ($1, $2, $3, 'published', 'paid', 10000)",
      [paidCourse, "academy-paid-support-fixture", "Academy paid support fixture"],
    );
    await administrator(db, staff, "owner");
    const author = await staff.newPage();
    await Promise.all([setupPage(page), setupPage(author)]);
    expect((await request.get(path)).status()).toBe(401);
    expect(
      (await (await page.request.get("/api/community/spaces")).json()).spaces,
    ).toEqual([]);
    await page.goto("/academy");
    await expect(page).toHaveURL(/\/academy\/catalog$/);
    await expect(page.getByRole("complementary", { name: "Global chat" })).toBeVisible({ timeout: isolatedAcademy ? 60_000 : 15_000 });
    await page.getByRole("navigation", { name: "Academy", exact: true }).getByRole("link", { name: "Global chat", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "Global chat", exact: true }),
    ).toBeVisible();
    await expect(page.getByLabel("Message to everyone")).toHaveCount(0);
    expect(
      (
        await page.request.post(path, {
          headers: csrf,
          data: { body: "Not allowed" },
        })
      ).status(),
    ).toBe(405);
    expect([401, 403]).toContain(
      (
        await page.request.post(editor, {
          headers: csrf,
          data: { body: "Not allowed" },
        })
      ).status(),
    );
    await author.goto("/academy");
    await expect(author).toHaveURL(/\/academy\/manage$/);
    const management = author.getByRole("navigation", { name: "Manage Academy" });
    await test.step("Course authoring", async () => {
      await management.getByRole("link", { name: "Course authoring" }).click();
      await expect(author.getByRole("heading", { name: "Course catalog" })).toBeVisible();
      await author.getByRole("link", { name: "Draft Course", exact: true }).click();
      const introduction = "Saved Academy authoring fixture";
      await author.getByRole("button", { name: "Course details", exact: true }).click();
      await author.getByLabel("Introduction", { exact: true }).fill(introduction);
      await author.getByRole("button", { name: "Save course details" }).click();
      await expect(author.getByText("Course details saved.")).toBeVisible();
      await author.getByRole("button", { name: "Learner preview" }).click();
      await expect(author.getByRole("article", { name: "Learner preview" })).toContainText(introduction);
      await author.getByRole("button", { name: "Back to authoring" }).click();
      await expect(author.getByRole("button", { name: "Learner preview" })).toBeVisible();
    });
    await management.getByRole("link", { name: "Community moderation" }).click();
    await expect(author.getByRole("heading", { name: "Community moderation" })).toBeVisible();
    await management.getByRole("link", { name: "Enrollment support" }).click();
    await expect(author.getByRole("heading", { name: "Enrollment support" })).toBeVisible();
    const supportCatalog = author.getByRole("region", { name: "Course catalog" });
    await expect(supportCatalog).toContainText("Academy paid support fixture");
    await staff.request.put(adminApi + "/spaces/" + mini, { headers: csrf, data: { title: "Free Mini Course", enabled: true } });
    await author.goto("/academy/manage/community?global=1");
    const text = "Question for everyone " + randomUUID();
    await author.getByLabel("Message to everyone").fill(text);
    const sent = author.waitForResponse(
      (r) => r.url().endsWith(editor) && r.request().method() === "POST",
    );
    await author.getByRole("button", { name: "Start thread" }).click();
    const root = await sent;
    expect(root.status()).toBe(201);
    const id = (await root.json()).id;
    // Park the staff tab until it participates again so its list polling does not
    // contend with the learner's cold fixture routes and entitlement request.
    await author.goto("about:blank");
    await expect(page.getByText(text)).toBeVisible({ timeout: isolatedAcademy ? 60_000 : 12_000 });
    await page
      .getByRole("article")
      .filter({ hasText: text })
      .getByRole("link", { name: /Open thread/ })
      .click();
    await expect(
      page.getByRole("heading", { name: "Thread replies" }),
    ).toBeVisible();
    await expect(page.getByRole("link", { name: "Members" })).toHaveCount(0);
    await expect(page.getByText("An active course enrollment is required to reply.")).toBeVisible();
    await expect(page.getByLabel("Reply to thread")).toHaveCount(0);
    const replyPath = "/api/community/academy/global/threads/" + id + "/replies";
    if (isolatedAcademy) {
      // Compile the cold Next route without making an enrollment decision or a write.
      expect((await page.request.get(replyPath)).status()).toBe(405);
    }
    const expectNoPersistedReplies = async () => {
      const rows = await communityDb.query("select id from community_content where parent_id = $1", [id]);
      expect(rows.rowCount).toBe(0);
    };
    const denied = await page.request.post(replyPath, {
      headers: csrf, data: { body: "Enrollment required", enrollmentCourseId: mini },
    });
    expect(denied.status()).toBe(403);
    await expectNoPersistedReplies();
    expect((await (await page.request.get(`/api/community/discussions/${id}`)).json()).comments).toEqual([]);
    expect((await request.put(authorityFixture + "/fixture/offline")).status()).toBe(204);
    try {
      const unavailable = await page.request.post(replyPath, {
        headers: csrf, data: { body: "Authority unavailable", enrollmentCourseId: mini },
      });
      expect(unavailable.status()).toBe(503);
    } finally {
      expect((await request.put(authorityFixture + "/fixture/online")).status()).toBe(204);
    }
    await expectNoPersistedReplies();
    expect((await (await page.request.get(`/api/community/discussions/${id}`)).json()).comments).toEqual([]);

    await test.step("Learner Academy", async () => {
      await page.goto("/academy/catalog/free-mini-course");
      await page.getByRole("button", { name: "Enroll for free" }).click();
      await expect(page).toHaveURL(new RegExp(`/academy/courses/${mini}$`));
      const courseNav = page.getByRole("navigation", { name: "Course workspace" });
      await expect(courseNav.getByRole("link")).toHaveText(["Lessons", "Posts", "Course chat", "Members"]);
      await page.getByRole("link", { name: /How to Elevate Your Lash Sets/ }).click();
      await expect(page).toHaveURL(new RegExp(`/academy/courses/${mini}/lessons/[^/]+$`));
      const lessonUrl = new URL(page.url()).pathname;
      await page.getByRole("link", { name: "Ask about this lesson" }).click();
      await page.getByLabel("Question about this lesson").fill("Can you explain this lesson?");
      await page.getByRole("button", { name: "Send question" }).click();
      await expect(page.getByRole("link", { name: "Open lesson", exact: true })).toHaveAttribute("href", lessonUrl);
      await courseNav.getByRole("link", { name: "Lessons" }).click();
      await expect(page).toHaveURL(origin + lessonUrl);
      await page.goto("/academy");
      await expect(page.getByRole("heading", { name: "Continue learning" })).toBeVisible();
      await expect(page.getByRole("heading", { name: "Other courses" })).toHaveCount(0);

      await page.goto(`/academy/global/${id}`);
      await page.getByLabel("Reply to thread").fill("An enrolled learner reply");
      await page.getByRole("button", { name: "Send reply" }).click();
      await expect(page.getByText("An enrolled learner reply")).toBeVisible();
      const reply = (
        await (await page.request.get("/api/community/discussions/" + id)).json()
      ).comments[0];
      expect(
        (
          await page.request.post(
            "/api/community/discussions/" + reply.id + "/comments",
            { headers: csrf, data: { body: "Nested" } },
          )
        ).status(),
      ).toBe(404);
      const another = await staff.request.post(editor, {
        headers: csrf,
        data: { body: "Second announcement" },
      });
      expect(
        (
          await (
            await page.request.get(
              "/api/community/discussions/" + (await another.json()).id,
            )
          ).json()
        ).comments,
      ).toEqual([]);
      await author.goto("/academy/manage/community?postId=" + id);
      await expect(author.getByText("An enrolled learner reply")).toBeVisible();
      await author.getByLabel("Reply to thread").fill("Hello from staff");
      await author.getByRole("button", { name: "Send reply" }).click();
      await expect(page.getByText("Hello from staff")).toBeVisible({
        timeout: isolatedAcademy ? 60_000 : 12_000,
      });
      const inbox = "/api/community/academy/notifications";
      const notifications = async () => (await (await page.request.get(inbox)).json()).notifications;
      expect((await notifications()).map((entry: { kind: string }) => entry.kind)).toContain("global_reply");
      await page.getByRole("button", { name: "Mute thread" }).click();
      await expect(page.getByRole("button", { name: "Unmute thread" })).toBeVisible();
      const staffReply = editorApi + `/discussions/${id}/comments`;
      expect((await staff.request.post(staffReply, { headers: csrf, data: { body: "Muted reply" } })).status()).toBe(201);
      expect((await notifications()).filter((entry: { kind: string }) => entry.kind === "global_reply")).toHaveLength(1);
      await page.getByRole("button", { name: "Unmute thread" }).click();
      await expect(page.getByRole("button", { name: "Mute thread" })).toBeVisible();
      await page.goto("/academy/notifications");
      await page.getByLabel("Replies to Global chat threads I joined").uncheck();
      await page.getByRole("button", { name: "Save preferences" }).click();
      await expect(page.getByText("Preferences saved.")).toBeVisible();
      expect((await staff.request.post(staffReply, { headers: csrf, data: { body: "Account-muted reply" } })).status()).toBe(201);
      expect((await notifications()).filter((entry: { kind: string }) => entry.kind === "global_reply")).toHaveLength(1);
      await deliverEnrollmentEvents();
      expect((await staff.request.post(editorFeed(mini), { headers: csrf, data: { body: "Ordinary post" } })).status()).toBe(201);
      const announcePath = editorApi + `/academy/spaces/${mini}/announcements`;
      const announcement = { headers: csrf, data: { body: "Explicit update", announcementId: randomUUID() } };
      const announced = await staff.request.post(announcePath, announcement);
      expect(announced.status()).toBe(201);
      expect(await (await staff.request.post(announcePath, announcement)).json()).toEqual(await announced.json());
      expect((await notifications()).filter((entry: { kind: string }) => entry.kind === "update")).toHaveLength(1);
      expect((await notifications()).map((entry: { kind: string }) => entry.kind))
        .toEqual(expect.arrayContaining(["update", "post", "global_reply"]));
    });
    if (isolatedAcademy) await page.goto("about:blank");
    await test.step("Community moderation", async () => {
      const messageId = randomUUID();
      expect((await staff.request.post(editorApi + `/spaces/${mini}/chat`, {
        headers: csrf, data: { messageId, body: "Moderation fixture message" },
      })).status()).toBe(201);
      expect((await page.request.post(`/api/community/content/${messageId}/reports`, {
        headers: csrf, data: { reason: "Academy moderation fixture" },
      })).status()).toBe(201);
      await management.getByRole("link", { name: "Community moderation" }).click();
      const report = author.getByRole("article").filter({ hasText: "Academy moderation fixture" });
      await report.getByLabel("Action").selectOption("hide");
      await report.getByLabel("Moderation reason").fill("Reviewed in Manage Academy");
      await report.getByRole("button", { name: "Apply action" }).click();
      await expect(author.getByText("Moderation action recorded.")).toBeVisible();
      await expect(report.getByText("hidden · open")).toBeVisible();
    });
    await test.step("Enrollment support", async () => {
      await author.goto("/academy/manage/enrollment");
      await expect(supportCatalog).toContainText("Academy paid support fixture");
      await supportCatalog.getByRole("link", { name: "Academy paid support fixture" }).click();
      await author.getByLabel("Customer UUID").fill(learnerId);
      await author.getByLabel("Grant reason").fill("Academy enrollment support fixture");
      const grantResponse = author.waitForResponse(response =>
        response.url().endsWith(`/api/admin/courses/${paidCourse}/manual-grants`) && response.request().method() === "POST");
      await author.getByRole("button", { name: "Grant manual access" }).click();
      const grant = await (await grantResponse).json();
      expect(grant.state).toBe("confirmed");
      await expect(author.getByText(/Manual grant and audit confirmed/)).toBeVisible();
      await author.getByRole("link", { name: "Revoke a manual grant" }).click();
      await author.getByLabel("Customer UUID").fill(learnerId);
      await author.getByLabel("Grant UUID").fill(grant.command.effects[0].grantId);
      await author.getByLabel("Revocation reason").fill("Academy enrollment support fixture completed");
      await author.getByLabel("Confirm grant revocation").check();
      await author.getByRole("button", { name: "Revoke manual access" }).click();
      await expect(author.getByText(/Manual revocation and audit confirmed/)).toBeVisible();
      const revoked = await courseDb.query(
        "select status, revoke_reason from entitlement_grants where id = $1 and course_id = $2 and user_id = $3",
        [grant.command.effects[0].grantId, paidCourse, learnerId],
      );
      expect(revoked.rows).toEqual([{ status: "revoked", revoke_reason: "manual" }]);
    });
  } finally {
    await Promise.all([staff.close(), db.end(), courseDb.end(), communityDb.end()]);
  }
});
