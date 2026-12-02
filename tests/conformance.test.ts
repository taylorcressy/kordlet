import { afterAll, beforeAll, expect, test } from "vitest";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { validate } from "@scalar/openapi-parser";
import SQLite from "better-sqlite3";
import { startService } from "../packages/service/http";
import { openStore } from "../packages/service/store";
import { apiClient, ApiError } from "../packages/client";
import {
  entries,
  commandName,
  toolName,
  type Input,
  type Output,
  type Operation,
} from "../packages/contracts";

const execute = promisify(execFile);
const cliPath = resolve("dist/kordlet.mjs");
const dir = mkdtempSync(join(tmpdir(), "kordlet parity ü "));
const previous = process.env.KORDLET_DATA_DIR;
process.env.KORDLET_DATA_DIR = dir;
let service: Awaited<ReturnType<typeof startService>>;
let call: ReturnType<typeof apiClient>;
let sdk: Client;
let cliEnv: NodeJS.ProcessEnv;
let ownerToken: string;
beforeAll(async () => {
  service = await startService({ mode: "headless" });
  ownerToken = readFileSync(join(dir, "owner.token"), "utf8");
  call = apiClient(service.runtime.endpoint, ownerToken);
  cliEnv = { ...process.env, KORDLET_DATA_DIR: dir, KORDLET_TOKEN: ownerToken };
  sdk = new Client({ name: "parity-test", version: "1" });
  await sdk.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [cliPath, "mcp"],
      env: cliEnv as Record<string, string>,
    }),
  );
});
afterAll(async () => {
  await sdk?.close();
  await service?.close();
  rmSync(dir, { force: true, recursive: true });
  if (previous === undefined) delete process.env.KORDLET_DATA_DIR;
  else process.env.KORDLET_DATA_DIR = previous;
});
test("actual adapter inventories match the canonical registry", async () => {
  const { stdout } = await execute(process.execPath, [cliPath, "help"], {
    env: cliEnv,
  });
  expect(JSON.parse(stdout).commands.sort()).toEqual(
    entries.map(([id]) => commandName(id)).sort(),
  );
  expect((await sdk.listTools()).tools.map((t) => t.name).sort()).toEqual(
    entries.map(([id]) => toolName(id)).sort(),
  );
  const lifecycle = [
    "GET /health",
    "POST /session/launch",
    "POST /session",
    "POST /session/projects/:projectId/delete",
    "GET /stream",
  ];
  expect([...service.routes].sort()).toEqual(
    [
      ...lifecycle,
      ...entries.map(([, meta]) => meta.method + " /api/v1" + meta.path),
    ].sort(),
  );
  const spec = JSON.parse(readFileSync("generated/openapi.json", "utf8"));
  const validation = await validate(spec);
  expect(validation.valid, JSON.stringify(validation.errors)).toBe(true);
  expect(
    Object.values(spec.paths)
      .flatMap((path) =>
        Object.values(path as Record<string, { operationId: string }>).map(
          (method) => method.operationId,
        ),
      )
      .sort(),
  ).toEqual(entries.map(([id]) => id).sort());
});
test("REST, CLI subprocess and MCP SDK round-trip equivalent isolated projects", async () => {
  const seen = new Set<Operation>();
  type Invoke = <K extends Operation>(
    op: K,
    input: Input<K>,
    token?: string,
  ) => Promise<Output<K>>;
  async function scenario(prefix: string, transport: Invoke) {
    const invoke: Invoke = (op, input, token) => {
      seen.add(op);
      return transport(op, input, token);
    };
    const project = await invoke("project.create", {
      name: "Data & unicode ✓",
      prefix,
    });
    const projectId = project.id;
    expect(
      (await invoke("project.list", {})).items.some((p) => p.id === projectId),
    ).toBe(true);
    const changed = await invoke("project.update", {
      projectId,
      expectedRevision: 0,
      name: "Updated project",
    });
    expect(await invoke("project.get", { projectId })).toEqual(changed);
    expect((await invoke("workspace.instructions", {})).workflow).toContain(
      "Claim",
    );
    const actor = await invoke("credential.create", {
      projectId,
      kind: "agent",
    });
    const { token, credential } = actor;
    const input = {
      projectId,
      title: "Wire data ☃",
      labels: ["x"],
      criteria: ["Retain the full title"],
      assignee: null,
    };
    const issue = await invoke("issue.create", input);
    const issueId = issue.id;
    const edited = await invoke("issue.update", {
      issueId,
      expectedRevision: 0,
      description: "**Markdown**",
    });
    const result = await invoke("issue.list", {
      projectId,
      blocked: false,
      search: "Wire data",
      limit: 1,
    });
    expect(result.items).toEqual([edited]);
    const prerequisite = await invoke("issue.create", {
      projectId,
      title: "Prerequisite",
    });
    await invoke("dependency.add", { issueId, requiresId: prerequisite.id });
    const blocked = await invoke("issue.context", { issueId });
    expect(blocked).toMatchObject({
      issue: { blocked: true },
      dependencies: [{ title: "Prerequisite" }],
    });
    await invoke("dependency.remove", { issueId, requiresId: prerequisite.id });
    const complete = await invoke("issue.complete", {
      issueId: prerequisite.id,
      expectedRevision: 0,
    });
    expect(complete.status).toBe("Done");
    const archived = await invoke("issue.archive", {
      issueId: prerequisite.id,
      expectedRevision: complete.revision,
      archived: true,
    });
    expect(archived.archived).toBe(true);
    const unblocked = await invoke("issue.get", { issueId });
    await invoke("issue.transition", {
      issueId,
      expectedRevision: unblocked.revision,
      status: "Ready",
    });
    const localClaim = await invoke("issue.claim", { issueId });
    const transferred = await invoke("claim.reassign", {
      issueId,
      generation: localClaim.generation,
      actorId: credential.id,
      reason: "Transfer to scoped agent",
    });
    expect(transferred.generation).toBeGreaterThan(localClaim.generation);
    await invoke("claim.release", {
      issueId,
      generation: transferred.generation,
      reason: "Queue for pickup",
    });
    const claim = await invoke("issue.claimNext", { projectId }, token);
    expect(claim?.issueId).toBe(issueId);
    const generation = claim!.generation;
    expect(
      (await invoke("claim.heartbeat", { issueId, generation }, token))
        .generation,
    ).toBe(generation);
    await invoke(
      "comment.add",
      { issueId, generation, body: "Agent progress" },
      token,
    );
    expect((await invoke("comment.list", { issueId })).items[0].body).toBe(
      "Agent progress",
    );
    const current = await invoke("issue.get", { issueId });
    const review = await invoke(
      "review.submit",
      {
        issueId,
        generation,
        expectedRevision: current.revision,
        evidence: {
          summary: "Implemented",
          criteria: [current.criteria[0].id],
          checks: ["fixture check"],
          limitations: "",
          references: ["integration build log"],
        },
      },
      token,
    );
    expect(
      (await invoke("review.list", { projectId, pending: true })).items,
    ).toEqual([review]);
    const downstream = await invoke("issue.create", { projectId, title: "Downstream" });
    await invoke("dependency.add", { issueId: downstream.id, requiresId: issueId });
    const target = await invoke("issue.get", { issueId: downstream.id });
    const verified = await invoke("dependency.verifyDevelopment", {
      issueId: target.id, requiresId: issueId, reviewId: review.id,
      expectedRevision: target.revision,
      integrations: [{ repository: "app", commit: "a".repeat(40), passedChecks: ["unit tests passed on main"] }],
    });
    expect(await invoke("issue.context", { issueId: target.id })).toMatchObject({
      issue: { blocked: false }, developmentVerifications: [{ ...verified, currentReview: true }],
    });
    const approved = await invoke("review.decide", {
      reviewId: review.id,
      decision: "approve",
      reason: "Verified evidence",
    });
    expect(approved.decision).toBe("approve");
    const final = await invoke("issue.context", { issueId });
    expect(final).toMatchObject({
      claim: null,
      issue: { status: "Done", criteria: [{ accepted: true }] },
    });
    expect((await invoke("credential.list", { projectId })).items).toEqual([
      credential,
    ]);
    expect(
      (
        await invoke("credential.revoke", {
          projectId,
          credentialId: credential.id,
        })
      ).revoked,
    ).toBe(true);
    const portable = await invoke("project.export", { projectId });
    const imported = await invoke("project.import", {
      name: "Imported",
      prefix: prefix + "IMP",
      data: portable,
    });
    expect(imported.remapped).toHaveLength(3);
    const events = await invoke("event.list", { projectId, limit: 100 });
    return {
      title: final.issue.title,
      description: final.issue.description,
      assignee: final.issue.assignee,
      labels: final.issue.labels,
      revision: final.issue.revision,
      audit: events.items.map((e) => e.operation),
      accepted: final.issue.criteria.map((c) => c.accepted),
    };
  }
  async function fresh<T>(
    run: (
      endpoint: string,
      env: Record<string, string>,
      owner: string,
    ) => Promise<T>,
  ) {
    const directory = mkdtempSync(join(tmpdir(), "kordlet adapter ü "));
    const previous = process.env.KORDLET_DATA_DIR;
    let instance: Awaited<ReturnType<typeof startService>> | undefined;
    try {
      process.env.KORDLET_DATA_DIR = directory;
      try {
        instance = await startService({ mode: "headless" });
      } finally {
        if (previous === undefined) delete process.env.KORDLET_DATA_DIR;
        else process.env.KORDLET_DATA_DIR = previous;
      }
      const owner = readFileSync(join(directory, "owner.token"), "utf8");
      const env = {
        ...cliEnv,
        KORDLET_DATA_DIR: directory,
        KORDLET_TOKEN: owner,
      } as Record<string, string>;
      seen.clear();
      const result = await run(instance.runtime.endpoint, env, owner);
      expect([...seen].sort()).toEqual(entries.map(([op]) => op).sort());
      return result;
    } finally {
      await instance?.close();
      rmSync(directory, { force: true, recursive: true });
    }
  }
  const http = await fresh((endpoint, _, owner) =>
    scenario("ADAPT", (op, input, token) =>
      apiClient(endpoint, token ?? owner)(op, input),
    ),
  );
  const cli = await fresh((_, env) =>
    scenario("ADAPT", async (op, input, token) => {
      const { stdout } = await execute(
        process.execPath,
        [
          cliPath,
          ...commandName(op).split(" "),
          "--input",
          JSON.stringify(input),
          "--json",
        ],
        { env: token ? { ...env, KORDLET_TOKEN: token } : env },
      );
      return JSON.parse(stdout);
    }),
  );
  const mcp = await fresh(async (_, env) => {
    const clients = new Map<string, Client>();
    try {
      return await scenario("ADAPT", async (op, input, token) => {
        const credential = token ?? env.KORDLET_TOKEN;
        let client = clients.get(credential);
        if (!client) {
          client = new Client({ name: "isolated-parity-test", version: "1" });
          clients.set(credential, client);
          await client.connect(
            new StdioClientTransport({
              command: process.execPath,
              args: [cliPath, "mcp"],
              env: { ...env, KORDLET_TOKEN: credential },
            }),
          );
        }
        const result = await client.callTool({
          name: toolName(op),
          arguments: input as Record<string, unknown>,
        });
        expect(result.isError, JSON.stringify(result.structuredContent)).toBe(
          false,
        );
        return (result.structuredContent as { result: never }).result;
      });
    } finally {
      await Promise.all([...clients.values()].map((client) => client.close()));
    }
  });
  expect(cli).toEqual(http);
  expect(mcp).toEqual(http);
}, 30000);
test("rejects unknown inputs, query coercion and updates with an old revision", async () => {
  const query = await fetch(
    service.runtime.endpoint + "/api/v1/issues?limit=1&limit=2",
    { headers: { Authorization: "Bearer " + ownerToken } },
  );
  expect((await query.json()).code).toBe("invalid_input");
  await expect(
    call("issue.list", { unknown: true } as never),
  ).rejects.toMatchObject({ failure: { code: "invalid_input" } });
  const mcp = await sdk.callTool({
    name: "issue_list",
    arguments: { limit: "1" },
  });
  expect(mcp.structuredContent).toMatchObject({
    error: { code: "invalid_input" },
  });
  await expect(
    execute(
      process.execPath,
      [cliPath, "issue", "list", "--input", '{"limit":"1"}', "--json"],
      { env: cliEnv },
    ),
  ).rejects.toMatchObject({ stdout: expect.stringContaining("invalid_input") });
  const p = await call("project.create", { name: "Revisions", prefix: "REV" });
  await call("project.update", {
    projectId: p.id,
    expectedRevision: 0,
    name: "Revision one",
  });
  await expect(
    call("project.update", {
      projectId: p.id,
      expectedRevision: 0,
      name: "Old revision",
    }),
  ).rejects.toMatchObject({
    failure: { code: "revision_conflict", currentRevision: 1 },
  });
});
test("claims are exclusive, reviews are fenced and mutations replay atomically", async () => {
  const p = await call("project.create", {
    name: "Coordination",
    prefix: "ATOM",
  });
  const q = await call("project.create", {
    name: "Other project",
    prefix: "ELSE",
  });
  const first = await call("credential.create", {
    projectId: p.id,
    kind: "agent",
  });
  const second = await call("credential.create", {
    projectId: p.id,
    kind: "agent",
  });
  const agent = apiClient(service.runtime.endpoint, first.token);
  const other = apiClient(service.runtime.endpoint, second.token);
  await expect(agent("project.get", { projectId: q.id })).rejects.toMatchObject(
    { failure: { code: "scope_denied" } },
  );
  const i = await call(
    "issue.create",
    { projectId: p.id, title: "Work", criteria: ["Result"] },
    "once",
  );
  expect(
    await call(
      "issue.create",
      { title: "Work", criteria: ["Result"], projectId: p.id },
      "once",
    ),
  ).toEqual(i);
  await expect(
    call("issue.create", { projectId: p.id, title: "Changed" }, "once"),
  ).rejects.toMatchObject({ failure: { code: "idempotency_conflict" } });
  const prerequisite = await call("issue.create", {
    projectId: p.id,
    title: "Prerequisite",
  });
  await call("dependency.add", { issueId: i.id, requiresId: prerequisite.id });
  await expect(
    call("dependency.add", { issueId: prerequisite.id, requiresId: i.id }),
  ).rejects.toBeInstanceOf(ApiError);
  const blocked = await call("issue.get", { issueId: i.id });
  await call("issue.transition", {
    issueId: i.id,
    expectedRevision: blocked.revision,
    status: "Ready",
  });
  expect(await agent("issue.claimNext", { projectId: p.id })).toBeNull();
  await call("issue.complete", {
    issueId: prerequisite.id,
    expectedRevision: 0,
  });
  const attempts = await Promise.allSettled([
    agent("issue.claimNext", { projectId: p.id }),
    other("issue.claim", { issueId: i.id }),
  ]);
  const claims = attempts.flatMap((result) =>
    result.status === "fulfilled" && result.value ? [result.value] : [],
  );
  expect(claims).toHaveLength(1);
  const c = claims[0];
  const replacement = c.actor === first.credential.id ? second : first;
  const loser = c.actor === first.credential.id ? agent : other;
  const replacementClient = apiClient(
    service.runtime.endpoint,
    replacement.token,
  );
  const fenced = await call("claim.reassign", {
    issueId: i.id,
    generation: c.generation,
    actorId: replacement.credential.id,
    reason: "Owner recovered interrupted work",
  });
  await expect(
    loser("comment.add", {
      issueId: i.id,
      generation: c.generation,
      body: "Old owner",
    }),
  ).rejects.toMatchObject({ failure: { code: "stale_claim" } });
  const current = await replacementClient("issue.get", { issueId: i.id });
  const review = await replacementClient("review.submit", {
    issueId: i.id,
    generation: fenced.generation,
    expectedRevision: current.revision,
    evidence: {
      summary: "Implemented",
      criteria: [current.criteria[0].id],
      checks: ["local test"],
      references: [],
      limitations: "",
    },
  });
  await expect(
    replacementClient("review.decide", {
      reviewId: review.id,
      decision: "approve",
      reason: "Self",
    }),
  ).rejects.toMatchObject({ failure: { code: "permission_denied" } });
  await call("review.decide", {
    reviewId: review.id,
    decision: "changes",
    reason: "Cover the alternate path",
  });
  await expect(
    call("review.decide", {
      reviewId: review.id,
      decision: "approve",
      reason: "Old submission",
    }),
  ).rejects.toMatchObject({ failure: { code: "review_conflict" } });
  const revision = (await call("issue.get", { issueId: i.id })).revision;
  const submitted = await replacementClient("review.submit", {
    issueId: i.id,
    generation: fenced.generation,
    expectedRevision: revision,
    evidence: review.evidence,
  });
  await call("review.decide", {
    reviewId: submitted.id,
    decision: "approve",
    reason: "Criteria met",
  });
  expect(await call("issue.context", { issueId: i.id })).toMatchObject({
    claim: null,
    issue: { status: "Done", criteria: [{ accepted: true }] },
  });
  const exported = await call("project.export", { projectId: p.id });
  const imported = await call("project.import", {
    name: "Transferred",
    prefix: "COPY",
    data: exported,
  });
  expect(imported.remapped).toHaveLength(2);
  const events = (await call("event.list", { projectId: p.id, limit: 100 }))
    .items;
  expect(events.filter((e) => e.operation === "issue.create")).toHaveLength(2);
  expect(events.filter((e) => e.operation === "dependency.add")).toHaveLength(
    1,
  );
});
test("directory ownership and claim state survive a service restart", async () => {
  const p = await call("project.create", { name: "Durability", prefix: "DUR" });
  const i = await call("issue.create", {
    projectId: p.id,
    title: "Persistent claim",
  });
  await call("issue.transition", {
    issueId: i.id,
    expectedRevision: 0,
    status: "Ready",
  });
  const c = await call("issue.claim", { issueId: i.id });
  await expect(startService({ mode: "headless" })).rejects.toMatchObject({
    code: "service_owned",
  });
  await service.close();
  service = await startService({ mode: "headless" });
  call = apiClient(service.runtime.endpoint, ownerToken);
  expect((await call("issue.context", { issueId: i.id })).claim).toEqual(c);
});

test("bootstrap preserves unmanaged MCP configuration and supports scoped requests", async () => {
  const p = await call("project.create", { name: "Bootstrap", prefix: "BOOT" });
  const root = mkdtempSync(join(tmpdir(), "kordlet bootstrap ü "));
  const config = join(root, ".mcp.json");
  const unrelated = { mcpServers: { other: { command: "other" } } };
  writeFileSync(config, JSON.stringify(unrelated));
  const cli = (...args: string[]) =>
    execute(
      process.execPath,
      [
        cliPath,
        "bootstrap",
        "--tool",
        "claude",
        "--scope",
        "project",
        "--project",
        p.id,
        "--json",
        ...args,
      ],
      { cwd: root, env: cliEnv },
    );
  try {
    expect(JSON.parse((await cli("--dry-run")).stdout).files).toContain(
      ".mcp.json",
    );
    expect(JSON.parse(readFileSync(config, "utf8"))).toEqual(unrelated);
    await cli();
    const settings = JSON.parse(readFileSync(config, "utf8"));
    expect(settings.mcpServers.other).toEqual(unrelated.mcpServers.other);
    expect(settings.mcpServers.kordlet.args).toContain(p.id);
    expect(JSON.parse((await cli()).stdout).files).toEqual([]);
    const connected = new Client({ name: "bootstrap-test", version: "1" });
    try {
      await connected.connect(
        new StdioClientTransport({
          ...settings.mcpServers.kordlet,
          env: cliEnv as Record<string, string>,
        }),
      );
      const result = await connected.callTool({
        name: "project_get",
        arguments: { projectId: p.id },
      });
      expect(result.structuredContent).toMatchObject({ result: { id: p.id } });
      // ADR 0003: every poster is trusted, so a project-scoped agent may create projects.
      const allowed = await connected.callTool({
        name: "project_create",
        arguments: { name: "Allowed", prefix: "NEW" },
      });
      expect(allowed.structuredContent).toMatchObject({
        result: { name: "Allowed", prefix: "NEW" },
      });
    } finally {
      await connected.close();
    }
    await cli("--remove");
    expect(JSON.parse(readFileSync(config, "utf8"))).toEqual(unrelated);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test("backup and restore preserve persistent records and reject newer schema", async () => {
  const p = await call("project.create", {
    name: "Backup fixture",
    prefix: "BAK",
  });
  const protectedClaim = (await call("issue.list", { projectId: p.id })).items
    .length;
  expect(protectedClaim).toBe(0);
  const backup = join(dir, "round trip ü.sqlite");
  await service.close();
  await execute(process.execPath, [cliPath, "backup", backup, "--json"], {
    env: cliEnv,
  });
  service = await startService({ mode: "headless" });
  call = apiClient(service.runtime.endpoint, ownerToken);
  const changed = await call("project.update", {
    projectId: p.id,
    expectedRevision: 0,
    name: "Discard on restore",
  });
  expect(changed.name).toBe("Discard on restore");
  await service.close();
  const unsupported = join(dir, "newer.sqlite");
  const future = new SQLite(unsupported);
  future.pragma("user_version=999");
  future.close();
  await expect(
    execute(process.execPath, [cliPath, "restore", unsupported, "--json"], {
      env: cliEnv,
    }),
  ).rejects.toMatchObject({ stdout: expect.stringContaining("unsupported") });
  await execute(process.execPath, [cliPath, "restore", backup, "--json"], {
    env: cliEnv,
  });
  service = await startService({ mode: "headless" });
  call = apiClient(service.runtime.endpoint, ownerToken);
  expect(await call("project.get", { projectId: p.id })).toEqual(p);
});

test("workspace MCP discovers and creates projects without an owner or project profile", async () => {
  const client = new Client({ name: "workspace-agent-test", version: "1" });
  const { KORDLET_TOKEN: _, ...env } = cliEnv;
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [cliPath, "mcp"],
    env: env as Record<string, string>,
  }));
  try {
    expect(client.getInstructions()).toContain("project_list");
    expect(client.getInstructions()).toContain("review_feedback");
    const created = await client.callTool({
      name: "project_create",
      arguments: { name: "Workspace agent", prefix: "WORKSPACE", repository: dir },
    });
    expect(created.isError).toBe(false);
    const { result: project } = created.structuredContent as { result: Output<"project.create"> };
    const listed = await client.callTool({ name: "project_list", arguments: {} });
    expect(listed.structuredContent).toMatchObject({ result: { items: expect.arrayContaining([project]) } });
    // ADR 0003: credential management is open to every poster.
    const issued = await client.callTool({
      name: "credential_create",
      arguments: { projectId: project.id, kind: "reviewer" },
    });
    expect(issued.isError).toBe(false);
    const issue = await call("issue.create", { projectId: project.id, title: "Owner approval only" });
    const completion = await client.callTool({
      name: "issue_complete",
      arguments: { issueId: issue.id, expectedRevision: issue.revision },
    });
    expect(completion.structuredContent).toMatchObject({ error: { code: "permission_denied" } });
  } finally {
    await client.close();
  }
});

test("local MCP sessions can review each other without manually issued credentials", async () => {
  const worker = new Client({ name: "local-worker", version: "1" });
  const reviewer = new Client({ name: "local-peer", version: "1" });
  const { KORDLET_TOKEN: _, KORDLET_AGENT_SESSION: __, ...env } = cliEnv;
  try {
    for (const client of [worker, reviewer]) {
      await client.connect(new StdioClientTransport({
        command: process.execPath,
        args: [cliPath, "mcp", "--profile", "workspace-agent"],
        env: env as Record<string, string>,
      }));
    }
    const project = await call("project.create", { name: "Peer review", prefix: "PEER" });
    const draft = await call("issue.create", { projectId: project.id, title: "Two agents" });
    const ready = await call("issue.transition", { issueId: draft.id, expectedRevision: draft.revision, status: "Ready" });
    const claimed = await worker.callTool({ name: "issue_claim", arguments: { issueId: ready.id } });
    expect(claimed.isError).toBe(false);
    const { result: claim } = claimed.structuredContent as { result: Output<"issue.claim"> };
    // ADR 0003: any poster may comment without holding the claim.
    const progress = await reviewer.callTool({ name: "comment_add", arguments: { issueId: ready.id, body: "Progress" } });
    expect(progress.isError).toBe(false);
    const feedback = await reviewer.callTool({ name: "comment_add", arguments: { issueId: ready.id, kind: "review_feedback", body: "Check the cutoff." } });
    expect(feedback.isError).toBe(false);
    const { result: comment } = feedback.structuredContent as { result: Output<"comment.add"> };
    expect(comment.actor).not.toBe(claim.actor);
    const issue = await call("issue.get", { issueId: ready.id });
    const submitted = await worker.callTool({
      name: "review_submit",
      arguments: {
        issueId: issue.id, expectedRevision: issue.revision, generation: claim.generation,
        evidence: { summary: "Ready for inspection", criteria: [], checks: [], references: [], limitations: "" },
      },
    });
    expect(submitted.isError).toBe(false);
    const { result: review } = submitted.structuredContent as { result: Output<"review.submit"> };
    const decide = (client: Client, decision: "changes" | "approve") => client.callTool({
      name: "review_decide", arguments: { reviewId: review.id, decision, reason: "Check the cutoff." },
    });
    expect((await decide(worker, "changes")).isError).toBe(true);
    expect((await decide(reviewer, "approve")).isError).toBe(true);
    expect((await decide(reviewer, "changes")).isError).toBe(false);
    const context = await call("issue.context", { issueId: issue.id });
    expect(context.issue.status).toBe("In progress");
    expect(context.claim).toMatchObject({ id: claim.id, actor: claim.actor });
  } finally {
    await Promise.all([worker.close(), reviewer.close()]);
  }
});

test("opening a version 1 database preserves its existing unverified dependencies", () => {
  const filename = join(dir, "historical-database.db");
  const old = openStore(filename).db;
  old.exec(`ALTER TABLE dependencies DROP COLUMN development;
    PRAGMA user_version=1;
    INSERT INTO projects(id,prefix,data) VALUES ('project','MIG','{}');
    INSERT INTO issues(id,project_id,data) VALUES ('dependent','project','{}'), ('prerequisite','project','{}');
    INSERT INTO dependencies VALUES ('dependent','prerequisite');`);
  old.close();
  const migrated = openStore(filename).db;
  try {
    expect(migrated.pragma("user_version", { simple: true })).toBe(2);
    expect(migrated.prepare("SELECT * FROM dependencies").all()).toEqual([
      { issue_id: "dependent", requires_id: "prerequisite", development: null },
    ]);
  } finally {
    migrated.close();
  }
});

test("every poster may plan and edit work, but agents cannot approve without an owner acknowledgement (ADR 0003)", async () => {
  const p = await call("project.create", { name: "Open posting", prefix: "OPEN" });
  const credentials = await call("credential.create", { projectId: p.id, kind: "agent" });
  const agent = apiClient(service.runtime.endpoint, credentials.token);
  const first = await agent("issue.create", { projectId: p.id, title: "First", criteria: ["Done"] });
  const second = await agent("issue.create", { projectId: p.id, title: "Second" });
  await agent("dependency.add", { issueId: second.id, requiresId: first.id });
  const ready = await agent("issue.transition", { issueId: first.id, expectedRevision: (await agent("issue.get", { issueId: first.id })).revision, status: "Ready" });
  const claim = await call("issue.claim", { issueId: ready.id });
  const claimed = await agent("issue.get", { issueId: ready.id });
  const edited = await agent("issue.update", { issueId: ready.id, expectedRevision: claimed.revision, title: "First, edited" });
  expect(edited.title).toBe("First, edited");
  await expect(agent("issue.update", { issueId: ready.id, expectedRevision: ready.revision, title: "Stale" }))
    .rejects.toMatchObject({ failure: { code: "revision_conflict" } });
  await agent("comment.add", { issueId: ready.id, body: "Progress from a non-claimant" });
  await expect(agent("issue.update", { issueId: ready.id, expectedRevision: edited.revision, title: "x", generation: claim.generation + 1 }))
    .rejects.toMatchObject({ failure: { code: "stale_claim" } });
  const review = await call("review.submit", { issueId: ready.id, generation: claim.generation, expectedRevision: edited.revision, evidence: {
    summary: "Done", criteria: edited.criteria.map(c => c.id), references: [], checks: [], limitations: "",
  } });
  await expect(agent("review.decide", { reviewId: review.id, decision: "approve", reason: "self-approval" }))
    .rejects.toMatchObject({ failure: { code: "permission_denied" } });
  await expect(agent("issue.complete", { issueId: ready.id, expectedRevision: (await call("issue.get", { issueId: ready.id })).revision }))
    .rejects.toMatchObject({ failure: { code: "permission_denied" } });
});

test("an agent approves only with a recorded owner acknowledgement (ADR 0004)", async () => {
  const p = await call("project.create", { name: "Owner acknowledgement", prefix: "ACK" });
  const credentials = await call("credential.create", { projectId: p.id, kind: "agent" });
  const agent = apiClient(service.runtime.endpoint, credentials.token);
  const created = await call("issue.create", { projectId: p.id, title: "Ship it", criteria: ["Done"] });
  const ready = await call("issue.transition", { issueId: created.id, expectedRevision: created.revision, status: "Ready" });
  const claim = await call("issue.claim", { issueId: ready.id });
  const claimed = await call("issue.get", { issueId: ready.id });
  const review = await call("review.submit", { issueId: ready.id, generation: claim.generation, expectedRevision: claimed.revision, evidence: {
    summary: "Done", criteria: claimed.criteria.map(c => c.id), references: [], checks: [], limitations: "",
  } });
  await expect(agent("review.decide", { reviewId: review.id, decision: "approve", reason: "No instruction" }))
    .rejects.toMatchObject({ failure: { code: "permission_denied" } });
  await expect(agent("review.decide", { reviewId: review.id, decision: "approve", reason: "Blank", ownerAcknowledgement: "   " }))
    .rejects.toMatchObject({ failure: { code: "permission_denied" } });
  const approved = await agent("review.decide", {
    reviewId: review.id, decision: "approve", reason: "Owner approved", ownerAcknowledgement: "Owner: \"Approve the in-review tickets.\"",
  });
  expect(approved).toMatchObject({ decision: "approve", ownerAcknowledgement: "Owner: \"Approve the in-review tickets.\"" });
  expect((await call("issue.get", { issueId: ready.id })).status).toBe("Done");
  const events = await call("event.list", { projectId: p.id, limit: 100 });
  expect(events.items.find(e => e.operation === "review.decide")).toMatchObject({ ownerAcknowledgement: "Owner: \"Approve the in-review tickets.\"" });

  const other = await call("issue.create", { projectId: p.id, title: "Complete directly" });
  const otherReady = await call("issue.transition", { issueId: other.id, expectedRevision: other.revision, status: "Ready" });
  await expect(agent("issue.complete", { issueId: otherReady.id, expectedRevision: otherReady.revision }))
    .rejects.toMatchObject({ failure: { code: "permission_denied" } });
  const completed = await agent("issue.complete", { issueId: otherReady.id, expectedRevision: otherReady.revision, ownerAcknowledgement: "Owner: \"Close it.\"" });
  expect(completed.status).toBe("Done");
});

test("development verification is scoped to one edge and submission while approval requires Done", async () => {
  const p = await call("project.create", { name: "Parallel development", prefix: "DEV" });
  const projectId = p.id;
  const credentials = await call("credential.create", { projectId, kind: "agent" });
  const agent = apiClient(service.runtime.endpoint, credentials.token);
  const create = (title: string) => call("issue.create", { projectId, title, criteria: ["Acceptance"] });
  const a = await create("Prerequisite");
  const b = await create("Dependent");
  const c = await create("Transitive dependent");
  const other = await create("Unverified sibling");
  const intent = async (issueId: string, requiresId: string) => {
    await call("dependency.add", { issueId, requiresId });
    const i = await call("issue.get", { issueId });
    return call("issue.transition", { issueId, expectedRevision: i.revision, status: "Ready" });
  };
  await intent(b.id, a.id);
  await intent(c.id, b.id);
  await intent(other.id, a.id);
  await call("issue.transition", { issueId: a.id, expectedRevision: a.revision, status: "Ready" });
  const ca = await agent("issue.claim", { issueId: a.id });
  const submit = async (issueId: string, generation: number, complete = true) => {
    const i = await call("issue.get", { issueId });
    return agent("review.submit", { issueId, generation, expectedRevision: i.revision, evidence: {
      summary: "Implemented and checked", criteria: complete ? i.criteria.map(c => c.id) : [],
      references: ["main integration record"], checks: ["unit on main"], limitations: "",
    } });
  };
  const verifyArgs = async (issueId: string, requiresId: string, reviewId: string) => ({
    issueId, requiresId, reviewId, expectedRevision: (await call("issue.get", { issueId })).revision,
    integrations: [{ repository: "app", commit: "b".repeat(40), passedChecks: ["unit on main passed"] }],
  });
  const partial = await submit(a.id, ca.generation, false);
  await expect(call("dependency.verifyDevelopment", await verifyArgs(b.id, a.id, partial.id)))
    .rejects.toMatchObject({ failure: { code: "review_conflict" } });
  await call("review.decide", { reviewId: partial.id, decision: "changes", reason: "Missing criterion" });
  const ra = await submit(a.id, ca.generation);
  const args = await verifyArgs(b.id, a.id, ra.id);
  // ADR 0003: agents pass the role gate; the handler's own validation still applies.
  await expect(agent("dependency.verifyDevelopment", { ...args, integrations: [] }))
    .rejects.toMatchObject({ failure: { code: "invalid_input" } });
  await expect(call("dependency.verifyDevelopment", { ...args, integrations: [] }))
    .rejects.toMatchObject({ failure: { code: "invalid_input" } });
  await expect(call("dependency.verifyDevelopment", await verifyArgs(c.id, a.id, ra.id)))
    .rejects.toMatchObject({ failure: { code: "not_found" } });
  const receipt = await call("dependency.verifyDevelopment", args, "verified-once");
  expect(await call("dependency.verifyDevelopment", args, "verified-once")).toEqual(receipt);
  expect((await call("event.list", { projectId, entity: b.id })).items).toContainEqual(
    expect.objectContaining({ operation: "dependency.verifyDevelopment", developmentVerification: receipt }));
  expect((await agent("issue.list", { projectId, ready: true })).items.map(i => i.id)).toEqual([b.id]);
  const testDirectCompletion = async () => {
    const i = await call("issue.get", { issueId: b.id });
    await expect(call("issue.complete", { issueId: b.id, expectedRevision: i.revision }))
      .rejects.toMatchObject({ failure: { code: "invalid_transition" } });
  };
  await testDirectCompletion();
  const cb = await agent("issue.claimNext", { projectId });
  expect(cb?.issueId).toBe(b.id);
  const rb = await submit(b.id, cb!.generation);
  await call("dependency.verifyDevelopment", await verifyArgs(c.id, b.id, rb.id));
  expect((await call("issue.get", { issueId: c.id })).blocked).toBe(false);
  const cc = await agent("issue.claim", { issueId: c.id });
  await expect(call("review.decide", { reviewId: rb.id, decision: "approve", reason: "Too early" }))
    .rejects.toMatchObject({ failure: { code: "review_conflict" } });

  const exported = await call("project.export", { projectId });
  expect(exported.version).toBe(2);
  const imported = await call("project.import", { name: "Imported review", prefix: "DEVIMP", data: exported });
  const importedB = imported.remapped.find(entry => entry.from === b.id)!.to;
  const importedA = imported.remapped.find(entry => entry.from === a.id)!.to;
  const context = await call("issue.context", { issueId: importedB });
  expect(context.issue.blocked).toBe(true);
  expect(context.developmentVerifications?.[0]).toMatchObject({ issueId: importedB, requiresId: importedA, currentReview: false });
  expect(context.developmentVerifications?.[0]?.reviewId).not.toBe(ra.id);
  // Imported issues restart at revision zero. A fresh submission can reach the
  // exact revision number that belonged to a different, historical review.
  await call("issue.transition", { issueId: importedA, expectedRevision: 0, status: "Ready" });
  const importedClaim = await call("issue.claim", { issueId: importedA });
  let importedIssue = await call("issue.get", { issueId: importedA });
  while (importedIssue.revision < ra.revision - 1) {
    importedIssue = await call("issue.update", { issueId: importedA, expectedRevision: importedIssue.revision,
      generation: importedClaim.generation, description: `Locally revised ${importedIssue.revision}` });
  }
  const newReview = await call("review.submit", { issueId: importedA, expectedRevision: importedIssue.revision,
    generation: importedClaim.generation, evidence: { ...ra.evidence, criteria: importedIssue.criteria.map(c => c.id) } });
  expect(newReview.revision).toEqual(ra.revision);
  expect(await call("issue.context", { issueId: importedB })).toMatchObject({
    issue: { blocked: true }, developmentVerifications: [{ currentReview: false }],
  });

  await call("review.decide", { reviewId: ra.id, decision: "changes", reason: "Recheck upstream merge" });
  expect((await call("issue.get", { issueId: b.id })).blocked).toBe(true);
  expect((await call("issue.get", { issueId: c.id })).blocked).toBe(true);
  await expect(submit(c.id, cc.generation)).rejects.toMatchObject({ failure: { code: "not_claimable" } });
  await agent("claim.release", { issueId: c.id, generation: cc.generation, reason: "Upstream changes requested" });
  await expect(agent("issue.claim", { issueId: c.id })).rejects.toMatchObject({ failure: { code: "not_claimable" } });
  const revised = await submit(a.id, ca.generation);
  await expect(call("dependency.verifyDevelopment", await verifyArgs(b.id, a.id, ra.id)))
    .rejects.toMatchObject({ failure: { code: "review_conflict" } });
  const verified = await call("dependency.verifyDevelopment", await verifyArgs(b.id, a.id, revised.id));
  expect(verified.reviewId).toBe(revised.id);
  expect((await call("issue.get", { issueId: other.id })).blocked).toBe(true);
  await call("review.decide", { reviewId: revised.id, decision: "approve", reason: "Accepted independently" });
  // Reopening requires another submission. Neither historical receipt can qualify this revision.
  const done = await call("issue.get", { issueId: a.id });
  const reopened = await call("issue.transition", { issueId: a.id, expectedRevision: done.revision, status: "Ready" });
  expect((await call("issue.get", { issueId: b.id })).blocked).toBe(true);
  const reClaim = await agent("issue.claim", { issueId: reopened.id });
  const last = await submit(a.id, reClaim.generation);
  await call("dependency.verifyDevelopment", await verifyArgs(b.id, a.id, last.id));
  await call("issue.archive", { issueId: a.id, expectedRevision: last.revision, archived: true });
  expect((await call("issue.get", { issueId: b.id })).blocked).toBe(true);
});
