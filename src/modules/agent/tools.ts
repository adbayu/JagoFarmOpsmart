import { z } from "zod";
import type { Database } from "../../server/db.js";
import { activityKinds } from "../../shared/domain.js";
import { DomainError } from "../../shared/errors.js";
import { dateOnly, moneyMinor, uuid } from "../../shared/validation.js";
import { getDashboard } from "../analytics/dashboard-queries.js";
import { getCycle, listCycles } from "../farming/cycle-queries.js";
import { recordCost } from "../finance/cost-service.js";
import { listItems } from "../inventory/queries.js";
import { createActivity, transitionActivity } from "../schedules/service.js";
import { getActivity, listActivities } from "../schedules/queries.js";
import type { ToolSpec } from "./contracts.js";

/** Actor and farm always come from the verified session, never from the model. */
export type ToolScope = { db: Database; actorId: string; farmId: string };

type ReadTool = {
  kind: "read";
  spec: ToolSpec;
  input: z.ZodType;
  run(scope: ToolScope, input: never): Promise<unknown>;
};
/**
 * An action tool never runs when the model calls it. prepare() validates the
 * arguments against current farm data and returns the exact input to store and
 * a server-written summary; execute() runs only after a member approves.
 */
type ActionTool = {
  kind: "action";
  spec: ToolSpec;
  input: z.ZodType;
  prepare(
    scope: ToolScope,
    input: never,
  ): Promise<{ input: Record<string, unknown>; summary: string }>;
  execute(
    scope: ToolScope,
    stored: never,
    idempotencyKey: string,
  ): Promise<unknown>;
};
export type AgentTool = ReadTool | ActionTool;

const kindLabels: Record<(typeof activityKinds)[number], string> = {
  STOCKING: "Tebar bibit",
  PLANTING: "Tanam",
  FEEDING: "Pemberian pakan",
  WATERING: "Penyiraman",
  FERTILIZING: "Pemupukan",
  MAINTENANCE: "Perawatan",
  INSPECTION: "Pemeriksaan",
  TREATMENT: "Pengobatan",
  HARVESTING: "Panen",
};
const statusLabels = {
  IN_PROGRESS: "sedang berjalan",
  COMPLETED: "selesai",
  MISSED: "terlewat",
  CANCELLED: "dibatalkan",
} as const;

const jakarta = (iso: string) =>
  new Intl.DateTimeFormat("id-ID", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "Asia/Jakarta",
  }).format(new Date(iso));
const rupiah = (minor: string) =>
  `Rp ${new Intl.NumberFormat("id-ID").format(BigInt(minor))}`;

const isoDateTime = z.iso.datetime({ offset: true });
const listActivitiesInput = z.strictObject({
  from: isoDateTime,
  to: isoDateTime,
});
const createActivityArgs = z.strictObject({
  cycleId: uuid,
  kind: z.enum(activityKinds),
  scheduledAt: isoDateTime,
  notes: z.string().trim().max(2000).optional(),
});
const transitionActivityArgs = z.strictObject({
  activityId: uuid,
  status: z.enum(["IN_PROGRESS", "COMPLETED", "MISSED", "CANCELLED"]),
});
const recordCostArgs = z.strictObject({
  category: z.string().trim().min(1).max(100),
  amountMinor: moneyMinor,
  costDate: dateOnly,
  cycleId: uuid.optional(),
  notes: z.string().trim().max(2000).optional(),
});

export const agentTools: AgentTool[] = [
  {
    kind: "read",
    spec: {
      name: "ringkasan_farm",
      description:
        "Ringkasan farm aktif: unit dan siklus aktif, jadwal hari ini, produksi, revenue, HPP, biaya bulan ini.",
      parameters: { type: "object", properties: {} },
    },
    input: z.strictObject({}),
    run: ({ db, actorId, farmId }) => getDashboard(db, actorId, farmId),
  },
  {
    kind: "read",
    spec: {
      name: "daftar_siklus",
      description:
        "Daftar siklus budidaya farm (id, nama, unit, komoditas, status, tanggal). Pakai id dari sini untuk tool lain.",
      parameters: { type: "object", properties: {} },
    },
    input: z.strictObject({}),
    run: ({ db, actorId, farmId }) => listCycles(db, actorId, farmId),
  },
  {
    kind: "read",
    spec: {
      name: "daftar_jadwal",
      description:
        "Daftar aktivitas terjadwal dalam rentang waktu [from, to). Waktu ISO 8601 dengan offset, misalnya 2026-12-14T00:00:00+07:00.",
      parameters: {
        type: "object",
        properties: {
          from: { type: "string", description: "Awal rentang, ISO 8601" },
          to: { type: "string", description: "Akhir rentang, ISO 8601" },
        },
        required: ["from", "to"],
      },
    },
    input: listActivitiesInput,
    run: (
      { db, actorId, farmId },
      input: z.infer<typeof listActivitiesInput>,
    ) => listActivities(db, actorId, farmId, input.from, input.to),
  },
  {
    kind: "read",
    spec: {
      name: "daftar_stok",
      description:
        "Daftar item persediaan dengan saldo, satuan, dan stok minimum. isLow=true berarti saldo di bawah atau sama dengan minimum.",
      parameters: { type: "object", properties: {} },
    },
    input: z.strictObject({}),
    async run({ db, actorId, farmId }) {
      const { items } = await listItems(db, actorId, farmId, 100, 0);
      return items
        .filter((item) => item.active)
        .map((item) => ({
          ...item,
          isLow:
            Number(item.minimumStock) > 0 &&
            Number(item.quantity) <= Number(item.minimumStock),
        }));
    },
  },
  {
    kind: "action",
    spec: {
      name: "buat_jadwal",
      description:
        "USULKAN aktivitas baru pada siklus ACTIVE. Tidak langsung tersimpan: pengguna harus menyetujui.",
      parameters: {
        type: "object",
        properties: {
          cycleId: { type: "string", description: "id siklus ACTIVE" },
          kind: { type: "string", enum: [...activityKinds] },
          scheduledAt: {
            type: "string",
            description: "ISO 8601 dengan offset",
          },
          notes: { type: "string" },
        },
        required: ["cycleId", "kind", "scheduledAt"],
      },
    },
    input: createActivityArgs,
    async prepare(
      { db, actorId, farmId },
      input: z.infer<typeof createActivityArgs>,
    ) {
      const cycle = await getCycle(db, actorId, farmId, input.cycleId);
      if (cycle.status !== "ACTIVE") throw new DomainError("CONFLICT");
      return {
        input,
        summary: `Buat jadwal ${kindLabels[input.kind]} untuk siklus ${cycle.name} pada ${jakarta(input.scheduledAt)}${input.notes ? ` (catatan: ${input.notes})` : ""}`,
      };
    },
    execute: (
      { db, actorId, farmId },
      stored: z.infer<typeof createActivityArgs>,
      idempotencyKey,
    ) => createActivity(db, { actorId, farmId }, { ...stored, idempotencyKey }),
  },
  {
    kind: "action",
    spec: {
      name: "ubah_status_jadwal",
      description:
        "USULKAN perubahan status aktivitas (IN_PROGRESS, COMPLETED, MISSED, CANCELLED). Perlu persetujuan pengguna.",
      parameters: {
        type: "object",
        properties: {
          activityId: { type: "string" },
          status: {
            type: "string",
            enum: ["IN_PROGRESS", "COMPLETED", "MISSED", "CANCELLED"],
          },
        },
        required: ["activityId", "status"],
      },
    },
    input: transitionActivityArgs,
    async prepare(
      { db, actorId, farmId },
      input: z.infer<typeof transitionActivityArgs>,
    ) {
      const activity = await getActivity(db, actorId, farmId, input.activityId);
      // Pin the status seen now; execution fails safely if it changed meanwhile.
      return {
        input: { ...input, expectedStatus: activity.status },
        summary: `Ubah status ${kindLabels[activity.kind]} (${activity.cycleName}, ${jakarta(activity.scheduledAt)}) menjadi ${statusLabels[input.status]}`,
      };
    },
    execute: (
      { db, actorId, farmId },
      stored: z.infer<typeof transitionActivityArgs> & {
        expectedStatus: string;
      },
      idempotencyKey,
    ) =>
      transitionActivity(
        db,
        { actorId, farmId },
        { ...stored, idempotencyKey },
      ),
  },
  {
    kind: "action",
    spec: {
      name: "catat_biaya",
      description:
        "USULKAN pencatatan biaya operasional (nominal rupiah bulat, tanpa desimal). Klasifikasi akuntansi dibiarkan UNCLASSIFIED untuk ditinjau manusia. Perlu persetujuan pengguna.",
      parameters: {
        type: "object",
        properties: {
          category: { type: "string", description: "Misalnya Pakan, Listrik" },
          amountMinor: {
            type: "string",
            description: "Nominal rupiah sebagai string angka, misal 150000",
          },
          costDate: { type: "string", description: "YYYY-MM-DD" },
          cycleId: { type: "string", description: "Opsional, id siklus" },
          notes: { type: "string" },
        },
        required: ["category", "amountMinor", "costDate"],
      },
    },
    input: recordCostArgs,
    async prepare(
      { db, actorId, farmId },
      input: z.infer<typeof recordCostArgs>,
    ) {
      const cycle = input.cycleId
        ? await getCycle(db, actorId, farmId, input.cycleId)
        : null;
      return {
        input,
        summary: `Catat biaya ${input.category} ${rupiah(input.amountMinor)} tanggal ${input.costDate}${cycle ? ` untuk siklus ${cycle.name}` : ""}${input.notes ? ` (catatan: ${input.notes})` : ""}`,
      };
    },
    execute: (
      { db, actorId, farmId },
      stored: z.infer<typeof recordCostArgs>,
      idempotencyKey,
    ) =>
      recordCost(
        db,
        { actorId, farmId },
        {
          ...stored,
          idempotencyKey,
          sourceKey: `agent:${idempotencyKey}`,
          treatment: "UNCLASSIFIED",
        },
      ),
  },
];

export function findTool(name: string): AgentTool | undefined {
  return agentTools.find((tool) => tool.spec.name === name);
}
