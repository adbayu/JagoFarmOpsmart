import { useCallback, useEffect, useRef, useState } from "react";
import type {
  ConversationDetail,
  ConversationSummary,
  ProposalSummary,
} from "../modules/agent/contracts.js";
import { PageHeader, StatePanel } from "./components/primitives.js";
import { request, useFarms } from "./farms.js";

type AgentStatus = { available: boolean; model: string | null };

const proposalLabels: Record<ProposalSummary["status"], string> = {
  PENDING: "Menunggu persetujuan",
  APPROVED: "Disetujui, sedang dijalankan",
  REJECTED: "Ditolak",
  EXECUTED: "Sudah dijalankan",
  FAILED: "Gagal dijalankan",
};
const errorLabels: Record<string, string> = {
  CONFLICT: "data sudah berubah sejak usulan dibuat",
  NOT_FOUND: "data tidak ditemukan",
  VALIDATION: "data usulan tidak valid",
  FORBIDDEN: "tidak ada akses",
  INSUFFICIENT_STOCK: "stok tidak mencukupi",
};
const toolLabels: Record<string, string> = {
  ringkasan_farm: "Membaca ringkasan farm",
  daftar_siklus: "Membaca daftar siklus",
  daftar_jadwal: "Membaca jadwal",
  daftar_stok: "Membaca persediaan",
  buat_jadwal: "Menyusun usulan jadwal",
  ubah_status_jadwal: "Menyusun usulan status jadwal",
  catat_biaya: "Menyusun usulan biaya",
};
const examples = [
  "Apa saja jadwal hari ini dan besok?",
  "Stok apa yang sudah di bawah minimum? Usulkan langkahnya.",
  "Jadwalkan pemberian pakan besok jam 07.00 untuk siklus ikan yang aktif.",
  "Catat biaya listrik Rp 350.000 hari ini.",
];

function ProposalCard({
  proposal,
  busy,
  onDecide,
}: {
  proposal: ProposalSummary;
  busy: boolean;
  onDecide: (proposal: ProposalSummary, approve: boolean) => void;
}) {
  return (
    <article
      className={`agent-proposal is-${proposal.status.toLowerCase()}`}
      aria-label="Usulan aksi agen"
    >
      <p className="agent-proposal-status">{proposalLabels[proposal.status]}</p>
      <p className="agent-proposal-summary">{proposal.summary}</p>
      {proposal.status === "FAILED" && (
        <p className="agent-proposal-error">
          Alasan: {errorLabels[proposal.errorCode ?? ""] ?? proposal.errorCode}
        </p>
      )}
      {proposal.status === "REJECTED" && proposal.rejectReason && (
        <p className="agent-proposal-error">Alasan: {proposal.rejectReason}</p>
      )}
      {(proposal.status === "PENDING" || proposal.status === "APPROVED") && (
        <div className="agent-proposal-actions">
          <button
            type="button"
            disabled={busy}
            onClick={() => onDecide(proposal, true)}
          >
            {proposal.status === "APPROVED" ? "Jalankan ulang" : "Setujui"}
          </button>
          {proposal.status === "PENDING" && (
            <button
              type="button"
              className="secondary"
              disabled={busy}
              onClick={() => onDecide(proposal, false)}
            >
              Tolak
            </button>
          )}
        </div>
      )}
    </article>
  );
}

function Transcript({
  detail,
  busyProposal,
  onDecide,
}: {
  detail: ConversationDetail;
  busyProposal: string | null;
  onDecide: (proposal: ProposalSummary, approve: boolean) => void;
}) {
  const byCall = new Map(detail.proposals.map((p) => [p.toolCallId, p]));
  return (
    <ol className="agent-transcript">
      {detail.messages.map((message) => {
        const turn = message.turn;
        if (turn.role === "user")
          return (
            <li key={message.id} className="agent-turn is-user">
              <p>{turn.text}</p>
            </li>
          );
        if (turn.role === "assistant")
          return (
            <li key={message.id} className="agent-turn is-assistant">
              {turn.text && <p>{turn.text}</p>}
              {turn.toolCalls.map((call) => {
                const proposal = byCall.get(call.id);
                return proposal ? (
                  <ProposalCard
                    key={call.id}
                    proposal={proposal}
                    busy={busyProposal === proposal.id}
                    onDecide={onDecide}
                  />
                ) : (
                  <p key={call.id} className="agent-tool-note">
                    {toolLabels[call.name] ?? call.name}
                  </p>
                );
              })}
            </li>
          );
        return null;
      })}
    </ol>
  );
}

export function AgentPage({ state }: { state: ReturnType<typeof useFarms> }) {
  const farmId = state.activeId;
  const [status, setStatus] = useState<AgentStatus | null>(null);
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [detail, setDetail] = useState<ConversationDetail | null>(null);
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [busyProposal, setBusyProposal] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const endRef = useRef<HTMLDivElement>(null);

  const loadList = useCallback(async () => {
    if (!farmId) return;
    const [agent, list] = await Promise.all([
      request<AgentStatus>(`/api/farms/${farmId}/agent`),
      request<ConversationSummary[]>(
        `/api/farms/${farmId}/agent/conversations`,
      ),
    ]);
    setStatus(agent);
    setConversations(list);
  }, [farmId]);

  useEffect(() => {
    setDetail(null);
    setError(null);
    loadList().catch((cause) =>
      setError(cause instanceof Error ? cause.message : "Gagal memuat agen."),
    );
  }, [loadList]);
  useEffect(() => {
    endRef.current?.scrollIntoView?.({ block: "end" });
  }, [detail?.messages.length]);

  async function open(id: string) {
    if (!farmId) return;
    setError(null);
    try {
      setDetail(
        await request<ConversationDetail>(
          `/api/farms/${farmId}/agent/conversations/${id}`,
        ),
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Gagal membuka.");
    }
  }

  async function send(message: string) {
    if (!farmId || !message.trim() || sending) return;
    setSending(true);
    setError(null);
    try {
      let conversationId = detail?.id;
      if (!conversationId) {
        const created = await request<ConversationSummary>(
          `/api/farms/${farmId}/agent/conversations`,
          "POST",
          { title: message.trim().slice(0, 120) },
        );
        conversationId = created.id;
      }
      setText("");
      setDetail(
        await request<ConversationDetail>(
          `/api/farms/${farmId}/agent/conversations/${conversationId}/messages`,
          "POST",
          { text: message.trim() },
        ),
      );
      await loadList();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Pesan gagal dikirim.");
      if (detail) await open(detail.id);
    } finally {
      setSending(false);
    }
  }

  async function decide(proposal: ProposalSummary, approve: boolean) {
    if (!farmId || !detail) return;
    setBusyProposal(proposal.id);
    setError(null);
    try {
      await request<ProposalSummary>(
        `/api/farms/${farmId}/agent/proposals/${proposal.id}/${approve ? "approve" : "reject"}`,
        "POST",
        {},
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Gagal memproses.");
    } finally {
      setBusyProposal(null);
      await open(detail.id);
    }
  }

  const header = (
    <PageHeader
      eyebrow="Ringkasan"
      title="Asisten Agen"
      description="Agen AI membaca data farm dan menyusun usulan aksi. Tidak ada yang tersimpan sebelum Anda menyetujuinya."
      visual="education"
    />
  );
  if (!farmId)
    return (
      <>
        {header}
        <StatePanel kind="empty" title="Belum ada farm aktif">
          Pilih atau buat farm terlebih dahulu.
        </StatePanel>
      </>
    );
  return (
    <>
      {header}
      {status && !status.available && (
        <StatePanel kind="empty" title="Agen belum dikonfigurasi">
          Isi AGENT_PROVIDER, AGENT_API_KEY, dan AGENT_MODEL di .env server,
          lalu jalankan ulang API. Riwayat percakapan tetap dapat dibaca.
        </StatePanel>
      )}
      <div className="agent-layout">
        <aside className="agent-sidebar" aria-label="Riwayat percakapan">
          <button
            type="button"
            onClick={() => {
              setDetail(null);
              setError(null);
            }}
          >
            Percakapan baru
          </button>
          <ul>
            {conversations.map((c) => (
              <li key={c.id}>
                <button
                  type="button"
                  className={detail?.id === c.id ? "is-active" : ""}
                  aria-current={detail?.id === c.id ? "true" : undefined}
                  onClick={() => void open(c.id)}
                >
                  {c.title}
                </button>
              </li>
            ))}
          </ul>
        </aside>
        <section className="agent-chat" aria-label="Percakapan agen">
          {detail ? (
            <Transcript
              detail={detail}
              busyProposal={busyProposal}
              onDecide={(p, approve) => void decide(p, approve)}
            />
          ) : (
            <div className="agent-examples">
              <p>Contoh permintaan:</p>
              {examples.map((example) => (
                <button
                  key={example}
                  type="button"
                  className="secondary"
                  disabled={sending || status?.available === false}
                  onClick={() => void send(example)}
                >
                  {example}
                </button>
              ))}
            </div>
          )}
          {sending && (
            <p role="status" className="agent-thinking">
              Agen sedang bekerja…
            </p>
          )}
          {error && (
            <p role="alert" className="agent-error">
              {error}
            </p>
          )}
          <div ref={endRef} />
          <form
            className="agent-composer"
            onSubmit={(event) => {
              event.preventDefault();
              void send(text);
            }}
          >
            <label htmlFor="agent-input">Pesan untuk agen</label>
            <textarea
              id="agent-input"
              value={text}
              maxLength={4000}
              rows={3}
              onChange={(event) => setText(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  void send(text);
                }
              }}
            />
            <button
              type="submit"
              disabled={sending || !text.trim() || status?.available === false}
            >
              Kirim
            </button>
          </form>
        </section>
      </div>
    </>
  );
}
