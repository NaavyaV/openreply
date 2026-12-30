import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const db = vi.hoisted(() => ({
  instagramAccount: { findUnique: vi.fn() },
  automation: { findMany: vi.fn(), create: vi.fn() },
}));
const invalidate = vi.hoisted(() => vi.fn());
vi.mock("@/lib/db/client", () => ({ prisma: db }));
vi.mock("@/lib/polling/active-automations", () => ({
  invalidateActiveAutomationsCache: invalidate,
}));

import { POST } from "../app/api/integrations/campaigns/route";

const KEY = "k".repeat(40);
const body = {
  instagramId: "1", postId: "99", name: "Reel", keywords: ["JOB"],
  destinationUrl: "https://example.com", dmMessage: "Here you go! {link}",
  openingDmMessage: "Hey!", openingDmButtonLabel: "Send me the link",
};
const call = (b: unknown = body, auth = `Bearer ${KEY}`) =>
  POST(new NextRequest("http://x/api/integrations/campaigns", {
    method: "POST", headers: { authorization: auth }, body: JSON.stringify(b),
  }));

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("INTEGRATION_API_KEY", KEY);
  db.instagramAccount.findUnique.mockResolvedValue({ id: "acc", workspaceId: "ws" });
  db.automation.findMany.mockResolvedValue([]);
  db.automation.create.mockResolvedValue({ id: "new" });
});

describe("POST /api/integrations/campaigns", () => {
  it("rejects a wrong key and is off when no key is configured", async () => {
    expect((await call(body, "Bearer nope")).status).toBe(401);
    vi.stubEnv("INTEGRATION_API_KEY", "");
    expect((await call(body, "Bearer ")).status).toBe(401);
    expect(db.automation.create).not.toHaveBeenCalled();
  });

  it("creates a campaign on the post without a follow requirement", async () => {
    expect((await call()).status).toBe(201);
    const { data } = db.automation.create.mock.calls[0][0];
    expect(data).toMatchObject({
      postId: "99", requireFollow: false, openingDmEnabled: true, workspaceId: "ws",
    });
    expect(data.trackedLinks.create.destinationUrl).toBe("https://example.com");
    expect(invalidate).toHaveBeenCalledOnce();
  });

  it("does not create a duplicate when retried", async () => {
    db.automation.findMany.mockResolvedValue([{ id: "old", keywords: ["job"], matchAnyWord: false }]);
    const res = await call();
    expect(await res.json()).toEqual({ success: true, data: { id: "old", created: false } });
    expect(db.automation.create).not.toHaveBeenCalled();
  });

  it("rejects bad input and unknown accounts", async () => {
    expect((await call({ ...body, destinationUrl: "javascript:alert(1)" })).status).toBe(400);
    expect((await call({ ...body, keywords: [] })).status).toBe(400);
    db.instagramAccount.findUnique.mockResolvedValue(null);
    expect((await call()).status).toBe(404);
  });
});
