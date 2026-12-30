import { createHash, timingSafeEqual } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db/client";
import { invalidateActiveAutomationsCache } from "@/lib/polling/active-automations";
import { generateReportShareSlug } from "@/lib/reports/share";
import { generateTrackedLinkSlug } from "@/lib/tracking/server";

/**
 * Lets an external publisher attach a comment-to-DM campaign to a post it has
 * just published. Authenticated with INTEGRATION_API_KEY; disabled when unset.
 *
 * Safe to retry: a post that already has a campaign from the same keywords
 * returns that campaign instead of creating a second one, which would
 * otherwise DM each commenter twice.
 */

export const dynamic = "force-dynamic";

const bodySchema = z.object({
  instagramId: z.string().min(1),
  postId: z.string().regex(/^\d+$/),
  postUrl: z.string().url().optional().nullable(),
  name: z.string().trim().min(1).max(100),
  keywords: z.array(z.string().trim().min(1).max(50)).min(1).max(10),
  destinationUrl: z.url({ protocol: /^https?$/ }),
  dmMessage: z.string().trim().min(1).max(1000),
  linkButtonLabel: z.string().trim().min(1).max(20).default("Open link"),
  openingDmMessage: z.string().trim().min(1).max(1000),
  openingDmButtonLabel: z.string().trim().min(1).max(20),
  publicReplyMessages: z.array(z.string().trim().min(1).max(1000)).max(10).default([]),
});

function isAuthorized(request: NextRequest): boolean {
  const key = process.env.INTEGRATION_API_KEY;
  if (!key || key.length < 32) return false;
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(
    digest(request.headers.get("authorization") ?? ""),
    digest(`Bearer ${key}`)
  );
}

const fail = (error: string, status: number, details?: unknown) =>
  NextResponse.json({ success: false, error, details }, { status });

export async function POST(request: NextRequest) {
  if (!isAuthorized(request)) return fail("Unauthorized", 401);

  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return fail("Invalid input", 400, z.flattenError(parsed.error));
  const input = parsed.data;

  const account = await prisma.instagramAccount.findUnique({
    where: { instagramId: input.instagramId },
    select: { id: true, workspaceId: true },
  });
  if (!account) return fail("Instagram account is not connected", 404);

  const wanted = new Set(input.keywords.map((k) => k.toLowerCase()));
  const onPost = await prisma.automation.findMany({
    where: { instagramAccountId: account.id, postId: input.postId },
    select: { id: true, keywords: true, matchAnyWord: true },
  });
  const existing = onPost.find(
    (a) => a.matchAnyWord || a.keywords.some((k) => wanted.has(k.toLowerCase()))
  );
  if (existing) {
    return NextResponse.json({ success: true, data: { id: existing.id, created: false } });
  }

  const automation = await prisma.automation.create({
    data: {
      workspaceId: account.workspaceId,
      instagramAccountId: account.id,
      name: input.name,
      postId: input.postId,
      postUrl: input.postUrl ?? null,
      keywords: input.keywords,
      dmMessage: input.dmMessage,
      linkButtonLabel: input.linkButtonLabel,
      openingDmEnabled: true,
      openingDmMessage: input.openingDmMessage,
      openingDmButtonLabel: input.openingDmButtonLabel,
      requireFollow: false,
      publicReplyEnabled: input.publicReplyMessages.length > 0,
      publicReplyMessages: input.publicReplyMessages,
      publicReplyMessage: input.publicReplyMessages[0] ?? null,
      reportShareSlug: generateReportShareSlug(),
      trackedLinks: {
        create: {
          workspaceId: account.workspaceId,
          slug: generateTrackedLinkSlug(),
          label: "Primary campaign link",
          destinationUrl: input.destinationUrl,
        },
      },
    },
    select: { id: true },
  });
  await invalidateActiveAutomationsCache();

  return NextResponse.json(
    { success: true, data: { id: automation.id, created: true } },
    { status: 201 }
  );
}
