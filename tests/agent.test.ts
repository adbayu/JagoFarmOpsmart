import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import type { Database } from "../src/server/db.js";
import { createApp } from "../src/server/app.js";
import {
  approveProposal,
  createConversation,
  getConversation,
  maxAgentSteps,
  rejectProposal,
  sendMessage,
} from "../src/modules/agent/service.js";
import type {
  ChatModel,
  ModelReply,
  ModelRequest,
} from "../src/modules/agent/contracts.js";
import {
  chatModelFromEnv,
  createChatModel,
} from "../src/modules/agent/providers.js";
import { fixture } from "./fixture.js";

let sql: PGlite;
let db: Database;
before(async () => {
  sql = new PGlite();
  for (const name of (await readdir("db/migrations"))
    .filter((item) => item.endsWith(".sql"))
    .sort())
    await sql.exec(await readFile(`db/migrations/${name}`, "utf8"));
  db = { transaction: (work) => sql.transaction((tx) => work(tx)) };
});
after(async () => {
  await sql.close();
});

/** Scripted model: each step returns the next reply and records requests. */
function scripted(
  steps: (ModelReply | ((request: ModelRequest) => ModelReply))[],
) {
  const requests: ModelRequest[] = [];
  const model: ChatModel = {
    name: "test:scripted",
    async complete(request) {
      requests.push(structuredClone(request));
      const step = steps.shift();
      if (!step) return { text: "Selesai.", toolCalls: [] };
      return typeof step === "function" ? step(request) : step;
    },
  };
  return { model, requests };
}
const call = (name: string, args: unknown = {}) => ({
  id: `call_${randomUUID()}`,
  name,
  arguments: args,
});

async function addMember(farmId: string) {
  const userId = randomUUID();
  await sql.query(
    "INSERT INTO app_user(id,auth_subject,display_name) VALUES($1,$2,'Anggota')",
    [userId, `test:${userId}`],
  );
  await sql.query(
    "INSERT INTO farm_membership(farm_id,user_id,added_by) VALUES($1,$2,$2)",
    [farmId, userId],
  );
  return userId;
}

test("agent reads farm data, proposes a schedule, and runs it only after approval", async () => {
  const f = await fixture(sql);
  const scheduledAt = "2026-12-14T08:00:00+07:00";
  const { model, requests } = scripted([
    { text: "", toolCalls: [call("daftar_siklus")] },
    (request) => {
      const tool = request.turns.at(-1);
      assert.equal(tool?.role, "tool");
      const cycles = (tool as { result: { id: string }[] }).result;
      return {
        text: "Saya usulkan jadwal pakan.",
        toolCalls: [
          call("buat_jadwal", {
            cycleId: cycles[0]!.id,
            kind: "FEEDING",
            scheduledAt,
            notes: "Pakan pagi",
          }),
        ],
      };
    },
    { text: "Silakan setujui usulan.", toolCalls: [] },
  ]);
  const conversation = await createConversation(db, f.actorId, f.farmId, {});
  const detail = await sendMessage(
    db,
    model,
    f.actorId,
    f.farmId,
    conversation.id,
    { text: "Jadwalkan pakan besok pagi" },
  );
  assert.equal(requests.length, 3);
  assert.match(requests[0]!.system, /USULAN/);
  assert.deepEqual(
    detail.messages.map((m) => m.turn.role),
    ["user", "assistant", "tool", "assistant", "tool", "assistant"],
  );
  assert.equal(detail.proposals.length, 1);
  const proposal = detail.proposals[0]!;
  assert.equal(proposal.status, "PENDING");
  assert.match(proposal.summary, /Pemberian pakan untuk siklus Siklus Uji/);
  const before = await sql.query(
    "SELECT count(*)::int AS n FROM activity WHERE farm_id=$1",
    [f.farmId],
  );
  assert.equal((before.rows[0] as { n: number }).n, 1);

  const executed = await approveProposal(db, f.actorId, f.farmId, proposal.id);
  assert.equal(executed.status, "EXECUTED");
  const { activityId } = executed.result as { activityId: string };
  const row = await sql.query<{ kind: string; notes: string }>(
    "SELECT kind,notes FROM activity WHERE farm_id=$1 AND id=$2",
    [f.farmId, activityId],
  );
  assert.deepEqual(row.rows[0], { kind: "FEEDING", notes: "Pakan pagi" });

  const again = await approveProposal(db, f.actorId, f.farmId, proposal.id);
  assert.equal(again.status, "EXECUTED");
  const after = await sql.query(
    "SELECT count(*)::int AS n FROM activity WHERE farm_id=$1",
    [f.farmId],
  );
  assert.equal((after.rows[0] as { n: number }).n, 2);
});

test("rejected proposals never execute and cannot be approved later", async () => {
  const f = await fixture(sql);
  const { model } = scripted([
    {
      text: "",
      toolCalls: [
        call("catat_biaya", {
          category: "Pakan",
          amountMinor: "150000",
          costDate: "2026-12-13",
        }),
      ],
    },
  ]);
  const c = await createConversation(db, f.actorId, f.farmId, {});
  const detail = await sendMessage(db, model, f.actorId, f.farmId, c.id, {
    text: "Catat biaya pakan 150 ribu",
  });
  const id = detail.proposals[0]!.id;
  const rejected = await rejectProposal(db, f.actorId, f.farmId, id, {
    reason: "Nominal salah",
  });
  assert.equal(rejected.status, "REJECTED");
  assert.equal(rejected.rejectReason, "Nominal salah");
  await assert.rejects(approveProposal(db, f.actorId, f.farmId, id), {
    code: "CONFLICT",
  });
  const costs = await sql.query(
    "SELECT count(*)::int AS n FROM cost_entry WHERE farm_id=$1",
    [f.farmId],
  );
  assert.equal((costs.rows[0] as { n: number }).n, 0);
});

test("approved cost stays UNCLASSIFIED and is traceable to the proposal", async () => {
  const f = await fixture(sql);
  const { model } = scripted([
    {
      text: "",
      toolCalls: [
        call("catat_biaya", {
          category: "Listrik",
          amountMinor: "250000",
          costDate: "2026-12-13",
          cycleId: f.cycleId,
        }),
      ],
    },
  ]);
  const c = await createConversation(db, f.actorId, f.farmId, {});
  const detail = await sendMessage(db, model, f.actorId, f.farmId, c.id, {
    text: "Catat listrik",
  });
  const proposal = detail.proposals[0]!;
  assert.match(proposal.summary, /Rp 250\.000/);
  const done = await approveProposal(db, f.actorId, f.farmId, proposal.id);
  assert.equal(done.status, "EXECUTED");
  const cost = done.result as {
    treatment: string;
    sourceKey: string;
    amountMinor: string;
  };
  assert.equal(cost.treatment, "UNCLASSIFIED");
  assert.equal(cost.sourceKey, `agent:${proposal.id}`);
  assert.equal(cost.amountMinor, "250000");
});

test("invalid tool arguments return an error to the model without a proposal", async () => {
  const f = await fixture(sql);
  const { model, requests } = scripted([
    {
      text: "",
      toolCalls: [
        call("buat_jadwal", { cycleId: "bukan-uuid", kind: "FEEDING" }),
        call("hapus_semua"),
      ],
    },
    { text: "Maaf, data kurang.", toolCalls: [] },
  ]);
  const c = await createConversation(db, f.actorId, f.farmId, {});
  const detail = await sendMessage(db, model, f.actorId, f.farmId, c.id, {
    text: "Buat jadwal",
  });
  assert.equal(detail.proposals.length, 0);
  const toolTurns = requests[1]!.turns.filter((t) => t.role === "tool");
  assert.equal(
    (toolTurns[0] as { result: { error: string } }).result.error,
    "VALIDATION",
  );
  assert.equal(
    (toolTurns[1] as { result: { error: string } }).result.error,
    "UNKNOWN_TOOL",
  );
});

test("status change pins the status seen at proposal time", async () => {
  const f = await fixture(sql);
  const { model } = scripted([
    {
      text: "",
      toolCalls: [
        call("ubah_status_jadwal", {
          activityId: f.activityId,
          status: "COMPLETED",
        }),
      ],
    },
  ]);
  const c = await createConversation(db, f.actorId, f.farmId, {});
  const detail = await sendMessage(db, model, f.actorId, f.farmId, c.id, {
    text: "Tandai pakan selesai",
  });
  const proposal = detail.proposals[0]!;
  assert.deepEqual(proposal.input, {
    activityId: f.activityId,
    status: "COMPLETED",
    expectedStatus: "SCHEDULED",
  });
  await sql.query(
    "UPDATE activity SET status='CANCELLED',cancelled_at=now(),cancelled_by=$3 WHERE farm_id=$1 AND id=$2",
    [f.farmId, f.activityId, f.actorId],
  );
  const failed = await approveProposal(db, f.actorId, f.farmId, proposal.id);
  assert.equal(failed.status, "FAILED");
  assert.equal(failed.errorCode, "CONFLICT");
});

test("conversations are private to their member and closed to other farms", async () => {
  const f = await fixture(sql);
  const other = await addMember(f.farmId);
  const stranger = (await fixture(sql)).actorId;
  const { model } = scripted([
    {
      text: "",
      toolCalls: [
        call("catat_biaya", {
          category: "Pakan",
          amountMinor: "1000",
          costDate: "2026-12-13",
        }),
      ],
    },
  ]);
  const c = await createConversation(db, f.actorId, f.farmId, {});
  const detail = await sendMessage(db, model, f.actorId, f.farmId, c.id, {
    text: "x",
  });
  const id = detail.proposals[0]!.id;
  await assert.rejects(getConversation(db, other, f.farmId, c.id), {
    code: "NOT_FOUND",
  });
  await assert.rejects(approveProposal(db, other, f.farmId, id), {
    code: "NOT_FOUND",
  });
  await assert.rejects(getConversation(db, stranger, f.farmId, c.id), {
    code: "FORBIDDEN",
  });
  await assert.rejects(createConversation(db, stranger, f.farmId, {}), {
    code: "FORBIDDEN",
  });
});

test("agent stops after the step limit and reports unavailability without a model", async () => {
  const f = await fixture(sql);
  const looping: ChatModel = {
    name: "test:loop",
    complete: async () => ({ text: "", toolCalls: [call("ringkasan_farm")] }),
  };
  const c = await createConversation(db, f.actorId, f.farmId, {});
  const detail = await sendMessage(db, looping, f.actorId, f.farmId, c.id, {
    text: "Ringkas",
  });
  const assistants = detail.messages.filter((m) => m.turn.role === "assistant");
  assert.equal(assistants.length, maxAgentSteps + 1);
  assert.match((assistants.at(-1)!.turn as { text: string }).text, /batas/);
  await assert.rejects(
    sendMessage(db, null, f.actorId, f.farmId, c.id, { text: "halo" }),
    { code: "AGENT_UNAVAILABLE" },
  );
  const failing: ChatModel = {
    name: "test:fail",
    complete: async () => {
      throw new Error("network");
    },
  };
  await assert.rejects(
    sendMessage(db, failing, f.actorId, f.farmId, c.id, { text: "halo" }),
    { code: "AGENT_UNAVAILABLE" },
  );
});

test("agent HTTP routes expose status, hide provider replay data, and approve", async () => {
  const f = await fixture(sql);
  const { model } = scripted([
    {
      text: "Usulan dibuat.",
      toolCalls: [
        call("buat_jadwal", {
          cycleId: f.cycleId,
          kind: "INSPECTION",
          scheduledAt: "2026-12-15T07:00:00+07:00",
        }),
      ],
      raw: { provider: "gemini", value: [{ thoughtSignature: "secret" }] },
    },
  ]);
  const server = createApp(
    db,
    async () => ({ userId: f.actorId }),
    undefined,
    undefined,
    model,
  ).listen(0, "127.0.0.1");
  try {
    await new Promise((resolve) => server.once("listening", resolve));
    const { port } = server.address() as { port: number };
    const base = `http://127.0.0.1:${port}/api/farms/${f.farmId}/agent`;
    const post = (path: string, body: unknown = {}) =>
      fetch(`${base}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const status = await (await fetch(base)).json();
    assert.deepEqual(status.data, { available: true, model: "test:scripted" });
    const created = await (await post("/conversations", {})).json();
    const sent = await post(`/conversations/${created.data.id}/messages`, {
      text: "Periksa kolam",
    });
    assert.equal(sent.status, 200);
    const body = await sent.json();
    assert.doesNotMatch(JSON.stringify(body), /thoughtSignature/);
    const approved = await (
      await post(`/proposals/${body.data.proposals[0].id}/approve`)
    ).json();
    assert.equal(approved.data.status, "EXECUTED");
    const empty = await post(`/conversations/${created.data.id}/messages`, {
      text: "",
    });
    assert.equal(empty.status, 422);
  } finally {
    server.close();
  }
});

test("provider adapters map turns to each API and read tool calls back", async () => {
  const bodies: { url: string; headers: Headers; body: any }[] = [];
  const replies: Record<string, unknown> = {
    gemini: {
      candidates: [
        {
          content: {
            parts: [
              { text: "Cek stok", thoughtSignature: "sig" },
              { functionCall: { name: "daftar_stok", args: {} } },
            ],
          },
        },
      ],
    },
    anthropic: {
      content: [
        { type: "text", text: "Cek stok" },
        { type: "tool_use", id: "tu_1", name: "daftar_stok", input: {} },
      ],
    },
    openai: {
      choices: [
        {
          message: {
            content: "Cek stok",
            tool_calls: [
              {
                id: "oc_1",
                type: "function",
                function: { name: "daftar_stok", arguments: "{}" },
              },
            ],
          },
        },
      ],
    },
  };
  for (const provider of ["gemini", "anthropic", "openai"] as const) {
    const model = createChatModel({
      provider,
      apiKey: "test-key",
      model: "test-model",
      fetch: (async (url: string, init: RequestInit) => {
        bodies.push({
          url,
          headers: new Headers(init.headers),
          body: JSON.parse(String(init.body)),
        });
        return new Response(JSON.stringify(replies[provider]));
      }) as typeof fetch,
    });
    const reply = await model.complete({
      system: "sys",
      tools: [
        {
          name: "daftar_stok",
          description: "d",
          parameters: { type: "object", properties: {} },
        },
      ],
      turns: [
        { role: "user", text: "halo" },
        {
          role: "assistant",
          text: "",
          toolCalls: [
            { id: "a", name: "ringkasan_farm", arguments: {} },
            { id: "b", name: "daftar_siklus", arguments: {} },
          ],
          raw:
            provider === "gemini"
              ? {
                  provider,
                  value: [
                    { functionCall: { name: "x" }, thoughtSignature: "s1" },
                  ],
                }
              : undefined,
        },
        { role: "tool", toolCallId: "a", name: "ringkasan_farm", result: 1 },
        { role: "tool", toolCallId: "b", name: "daftar_siklus", result: [] },
      ],
    });
    assert.equal(reply.text, "Cek stok");
    assert.equal(reply.toolCalls[0]!.name, "daftar_stok");
  }
  const [gemini, anthropic, openai] = bodies;
  assert.equal(gemini!.headers.get("x-goog-api-key"), "test-key");
  assert.match(gemini!.url, /models\/test-model:generateContent$/);
  assert.equal(gemini!.body.contents[1].parts[0].thoughtSignature, "s1");
  assert.equal(gemini!.body.contents[2].parts.length, 2);
  assert.equal(anthropic!.headers.get("x-api-key"), "test-key");
  assert.equal(anthropic!.body.messages.length, 3);
  assert.equal(anthropic!.body.messages[2].content.length, 2);
  assert.equal(anthropic!.body.messages[2].content[0].tool_use_id, "a");
  assert.equal(openai!.headers.get("authorization"), "Bearer test-key");
  assert.equal(openai!.body.messages[0].role, "system");
  assert.equal(openai!.body.messages[3].tool_call_id, "a");
  assert.equal(chatModelFromEnv({}), null);
  assert.throws(() =>
    chatModelFromEnv({
      AGENT_PROVIDER: "lain",
      AGENT_API_KEY: "k",
      AGENT_MODEL: "m",
    }),
  );
});
