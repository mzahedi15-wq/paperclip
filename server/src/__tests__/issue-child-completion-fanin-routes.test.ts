import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockWakeup = vi.hoisted(() => vi.fn(async () => undefined));
const mockIssueService = vi.hoisted(() => ({
  getAncestors: vi.fn(),
  getById: vi.fn(),
  getByIdentifier: vi.fn(async () => null),
  getComment: vi.fn(),
  getCommentCursor: vi.fn(),
  getRelationSummaries: vi.fn(),
  update: vi.fn(),
  addComment: vi.fn(),
  listWakeableBlockedDependents: vi.fn(),
  getWakeableParentAfterChildCompletion: vi.fn(),
  getParentForChildCompletionFanIn: vi.fn(),
  findMentionedAgents: vi.fn(async () => []),
}));

vi.mock("../services/index.js", () => ({
  accessService: () => ({
    canUser: vi.fn(),
    hasPermission: vi.fn(),
  }),
  agentService: () => ({
    getById: vi.fn(),
  }),
  documentService: () => ({
    getIssueDocumentPayload: vi.fn(async () => ({})),
  }),
  executionWorkspaceService: () => ({
    getById: vi.fn(),
  }),
  feedbackService: () => ({}),
  goalService: () => ({
    getById: vi.fn(),
    getDefaultCompanyGoal: vi.fn(),
  }),
  heartbeatService: () => ({
    wakeup: mockWakeup,
    reportRunActivity: vi.fn(async () => undefined),
  }),
  getIssueContinuationSummaryDocument: vi.fn(async () => null),
  instanceSettingsService: () => ({
    get: vi.fn(),
    listCompanyIds: vi.fn(),
  }),
  issueApprovalService: () => ({}),
  issueReferenceService: () => ({
    deleteDocumentSource: async () => undefined,
    diffIssueReferenceSummary: () => ({
      addedReferencedIssues: [],
      removedReferencedIssues: [],
      currentReferencedIssues: [],
    }),
    emptySummary: () => ({ outbound: [], inbound: [] }),
    listIssueReferenceSummary: async () => ({ outbound: [], inbound: [] }),
    syncComment: async () => undefined,
    syncDocument: async () => undefined,
    syncIssue: async () => undefined,
  }),
  issueService: () => mockIssueService,
  logActivity: vi.fn(async () => undefined),
  projectService: () => ({
    getById: vi.fn(),
    listByIds: vi.fn(async () => []),
  }),
  routineService: () => ({
    syncRunStatusForIssue: vi.fn(async () => undefined),
  }),
  workProductService: () => ({
    listForIssue: vi.fn(async () => []),
  }),
}));

async function createApp() {
  const [{ issueRoutes }, { errorHandler }] = await Promise.all([
    vi.importActual<typeof import("../routes/issues.js")>("../routes/issues.js"),
    vi.importActual<typeof import("../middleware/index.js")>("../middleware/index.js"),
  ]);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = {
      type: "board",
      userId: "local-board",
      companyIds: ["company-1"],
      source: "local_implicit",
      isInstanceAdmin: false,
    };
    next();
  });
  app.use("/api", issueRoutes({} as any, {} as any));
  app.use(errorHandler);
  return app;
}

function makeChildIssue(overrides: Record<string, unknown> = {}) {
  return {
    id: "child-1",
    companyId: "company-1",
    identifier: "UND-200",
    title: "Implement child feature",
    description: null,
    status: "in_progress",
    priority: "medium",
    parentId: "parent-1",
    assigneeAgentId: "agent-child",
    assigneeUserId: null,
    createdByAgentId: null,
    createdByUserId: null,
    executionWorkspaceId: null,
    completedAt: null,
    updatedAt: new Date("2026-04-25T12:00:00.000Z"),
    labels: [],
    labelIds: [],
    ...overrides,
  };
}

describe("child-issue completion fan-in", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.doUnmock("../routes/issues.js");
    vi.doUnmock("../routes/authz.js");
    vi.doUnmock("../middleware/index.js");
    vi.resetAllMocks();
    mockIssueService.getAncestors.mockResolvedValue([]);
    mockIssueService.getComment.mockResolvedValue(null);
    mockIssueService.getCommentCursor.mockResolvedValue({
      totalComments: 0,
      latestCommentId: null,
      latestCommentAt: null,
    });
    mockIssueService.getRelationSummaries.mockResolvedValue({ blockedBy: [], blocks: [] });
    mockIssueService.listWakeableBlockedDependents.mockResolvedValue([]);
    mockIssueService.getWakeableParentAfterChildCompletion.mockResolvedValue(null);
    mockIssueService.getParentForChildCompletionFanIn.mockResolvedValue(null);
    mockIssueService.addComment.mockResolvedValue({
      id: "fan-in-comment-1",
      companyId: "company-1",
      issueId: "parent-1",
      body: "**Child issue completed:**",
      authorAgentId: null,
      authorUserId: null,
      createdByRunId: null,
      createdAt: new Date("2026-04-25T12:00:00.000Z"),
    });
    mockIssueService.findMentionedAgents.mockResolvedValue([]);
  });

  it("posts a comment on the parent when child transitions to done", async () => {
    mockIssueService.getById.mockResolvedValue(makeChildIssue());
    mockIssueService.update.mockResolvedValue(
      makeChildIssue({
        status: "done",
        completedAt: new Date("2026-04-25T12:00:00.000Z"),
      }),
    );
    mockIssueService.getParentForChildCompletionFanIn.mockResolvedValue({
      id: "parent-1",
      companyId: "company-1",
      identifier: "UND-100",
      title: "Parent task",
      assigneeAgentId: "agent-parent",
    });

    const res = await request(await createApp()).patch("/api/issues/child-1").send({ status: "done" });
    expect(res.status).toBe(200);

    await vi.waitFor(() => {
      expect(mockIssueService.addComment).toHaveBeenCalledWith(
        "parent-1",
        expect.stringContaining("UND-200"),
        expect.objectContaining({ agentId: undefined, userId: undefined }),
      );
    });

    const commentBody: string = mockIssueService.addComment.mock.calls[0][1];
    expect(commentBody).toContain("Implement child feature");
    expect(commentBody).toContain("/UND/issues/UND-200");
  });

  it("wakes the parent assignee agent with reason child_issue_completed", async () => {
    mockIssueService.getById.mockResolvedValue(makeChildIssue());
    mockIssueService.update.mockResolvedValue(
      makeChildIssue({
        status: "done",
        completedAt: new Date("2026-04-25T12:00:00.000Z"),
      }),
    );
    mockIssueService.getParentForChildCompletionFanIn.mockResolvedValue({
      id: "parent-1",
      companyId: "company-1",
      identifier: "UND-100",
      title: "Parent task",
      assigneeAgentId: "agent-parent",
    });

    const res = await request(await createApp()).patch("/api/issues/child-1").send({ status: "done" });
    expect(res.status).toBe(200);

    await vi.waitFor(() => {
      expect(mockWakeup).toHaveBeenCalledWith(
        "agent-parent",
        expect.objectContaining({
          reason: "child_issue_completed",
          payload: expect.objectContaining({
            issueId: "parent-1",
            parentIssueId: "parent-1",
            childIssueId: "child-1",
            commentId: "fan-in-comment-1",
          }),
          contextSnapshot: expect.objectContaining({
            issueId: "parent-1",
            taskId: "parent-1",
            commentId: "fan-in-comment-1",
            wakeCommentId: "fan-in-comment-1",
            wakeReason: "child_issue_completed",
            childIssueId: "child-1",
            parentIssueId: "parent-1",
          }),
        }),
      );
    });
  });

  it("does not post a fan-in comment when child was already done (no duplicate)", async () => {
    // existing.status === "done" -> becameDone is false -> fan-in guard never fires
    mockIssueService.getById.mockResolvedValue(makeChildIssue({ status: "done" }));
    mockIssueService.update.mockResolvedValue(makeChildIssue({ status: "done" }));
    mockIssueService.getParentForChildCompletionFanIn.mockResolvedValue({
      id: "parent-1",
      companyId: "company-1",
      identifier: "UND-100",
      title: "Parent task",
      assigneeAgentId: "agent-parent",
    });

    // Patch the priority (not status) so the route processes a legitimate update
    const res = await request(await createApp())
      .patch("/api/issues/child-1")
      .send({ priority: "high" });
    expect(res.status).toBe(200);

    // Give the async wakeup block time to run
    await new Promise((r) => setTimeout(r, 50));

    expect(mockIssueService.getParentForChildCompletionFanIn).not.toHaveBeenCalled();
    expect(mockWakeup).not.toHaveBeenCalledWith(
      "agent-parent",
      expect.objectContaining({ reason: "child_issue_completed" }),
    );
  });

  it("does not post or wake when the issue has no parent", async () => {
    mockIssueService.getById.mockResolvedValue(makeChildIssue({ parentId: null }));
    mockIssueService.update.mockResolvedValue(
      makeChildIssue({ parentId: null, status: "done" }),
    );

    const res = await request(await createApp()).patch("/api/issues/child-1").send({ status: "done" });
    expect(res.status).toBe(200);

    await new Promise((r) => setTimeout(r, 50));

    expect(mockIssueService.getParentForChildCompletionFanIn).not.toHaveBeenCalled();
    expect(mockIssueService.addComment).not.toHaveBeenCalled();
  });

  it("does not wake when parent has no assignee agent, but still posts the comment", async () => {
    mockIssueService.getById.mockResolvedValue(makeChildIssue());
    mockIssueService.update.mockResolvedValue(makeChildIssue({ status: "done" }));
    mockIssueService.getParentForChildCompletionFanIn.mockResolvedValue({
      id: "parent-1",
      companyId: "company-1",
      identifier: "UND-100",
      title: "Parent task",
      assigneeAgentId: null,
    });

    const res = await request(await createApp()).patch("/api/issues/child-1").send({ status: "done" });
    expect(res.status).toBe(200);

    await vi.waitFor(() => {
      expect(mockIssueService.addComment).toHaveBeenCalledWith(
        "parent-1",
        expect.stringContaining("UND-200"),
        expect.anything(),
      );
    });

    expect(mockWakeup).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ reason: "child_issue_completed" }),
    );
  });

  it("does not throw when getParentForChildCompletionFanIn returns null (fail closed)", async () => {
    mockIssueService.getById.mockResolvedValue(makeChildIssue());
    mockIssueService.update.mockResolvedValue(makeChildIssue({ status: "done" }));
    mockIssueService.getParentForChildCompletionFanIn.mockResolvedValue(null);

    const res = await request(await createApp()).patch("/api/issues/child-1").send({ status: "done" });
    expect(res.status).toBe(200);

    await new Promise((r) => setTimeout(r, 50));

    expect(mockIssueService.addComment).not.toHaveBeenCalled();
    expect(mockWakeup).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ reason: "child_issue_completed" }),
    );
  });

  it("does not throw when getParentForChildCompletionFanIn rejects (fail closed)", async () => {
    mockIssueService.getById.mockResolvedValue(makeChildIssue());
    mockIssueService.update.mockResolvedValue(makeChildIssue({ status: "done" }));
    mockIssueService.getParentForChildCompletionFanIn.mockRejectedValue(new Error("DB error"));

    const res = await request(await createApp()).patch("/api/issues/child-1").send({ status: "done" });
    expect(res.status).toBe(200);
  });
});
