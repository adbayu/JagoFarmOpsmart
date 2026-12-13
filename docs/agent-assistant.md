# Asisten Agen (agentic AI dengan persetujuan manusia)

Keputusan 2026-12-13: inti judul TA ("Otomatisasi Alur Kerja Berbasis Agentic AI")
diwujudkan sebagai agen AI dengan tool-calling dan pola _human-in-the-loop_. Ini
menggantikan batas "AI hanya baca" pada rencana RAG lama untuk modul agen.
Provider awal: Google Gemini (adapter Anthropic dan OpenAI juga tersedia).

## Alur

```mermaid
flowchart LR
  U[Anggota farm] -->|pesan| L[Loop agen di server]
  L -->|request + tool spec| M[Model AI]
  M -->|tool call| L
  L -->|tool baca| Q[Query farm-scoped yang ada]
  L -->|tool aksi| P[Usulan PENDING]
  P -->|Setujui| X[Service command() yang ada]
  P -->|Tolak| R[REJECTED]
  X --> E[EXECUTED / FAILED]
```

1. Pesan pengguna disimpan, lalu server memanggil model (di luar transaksi DB)
   paling banyak `maxAgentSteps` (6) kali per pesan.
2. **Tool baca** dijalankan langsung lewat query farm-scoped:
   `ringkasan_farm`, `daftar_siklus`, `daftar_jadwal`, `daftar_stok`.
3. **Tool aksi** (`buat_jadwal`, `ubah_status_jadwal`, `catat_biaya`) tidak
   mengubah data. Argumen divalidasi Zod dan dicek terhadap data farm, lalu
   disimpan sebagai usulan `PENDING` dengan ringkasan yang ditulis server, bukan
   teks model.
4. Pengguna menekan **Setujui** atau **Tolak** pada kartu usulan. Persetujuan
   menjalankan service yang sudah ada (`createActivity`, `transitionActivity`,
   `recordCost`) dengan id usulan sebagai idempotency key, sehingga retry tidak
   menggandakan aksi.
5. `ubah_status_jadwal` mengunci status yang terlihat saat usulan dibuat; jika
   status berubah sebelum disetujui, eksekusi menjadi `FAILED` (`CONFLICT`).
6. `catat_biaya` selalu `UNCLASSIFIED` dengan `sourceKey = agent:<id usulan>`;
   klasifikasi akuntansi tetap keputusan manusia (aturan 7).

## Keamanan

- Actor dan farm berasal dari sesi server; model tidak bisa memilih farm.
- Percakapan privat per anggota; anggota lain mendapat `NOT_FOUND`, bukan anggota
  farm mendapat `FORBIDDEN`.
- Hasil tool diperlakukan sebagai data; system prompt melarang mengikuti instruksi
  di dalamnya. Hasil tool dibatasi 20.000 karakter.
- Kunci API hanya di `.env` server. Data asli provider (mis. thought signature
  Gemini) disimpan untuk replay tetapi tidak dikirim ke browser.
- Pesan append-only; usulan hanya bisa berubah status (grant kolom di
  `db/runtime-grants.sql`).

## Konfigurasi

```sh
AGENT_PROVIDER=gemini
AGENT_API_KEY=...        # dari Google AI Studio
AGENT_MODEL=...          # nama model Gemini yang mendukung function calling
```

Tanpa konfigurasi, `GET /api/farms/:farmId/agent` mengembalikan
`available: false` dan pengiriman pesan menjawab 503 `AGENT_UNAVAILABLE`.

## API

| Method   | Path                                                  | Fungsi                     |
| -------- | ----------------------------------------------------- | -------------------------- |
| GET      | `/api/farms/:farmId/agent`                            | Status agen dan nama model |
| GET/POST | `/api/farms/:farmId/agent/conversations`              | Daftar/buat percakapan     |
| GET      | `/api/farms/:farmId/agent/conversations/:id`          | Pesan dan usulan           |
| POST     | `/api/farms/:farmId/agent/conversations/:id/messages` | Kirim pesan, jalankan loop |
| POST     | `/api/farms/:farmId/agent/proposals/:id/approve`      | Setujui dan jalankan       |
| POST     | `/api/farms/:farmId/agent/proposals/:id/reject`       | Tolak (alasan opsional)    |

## Batas saat ini

- Belum diuji terhadap API Gemini sungguhan (adapter diuji dengan fetch palsu).
- Belum ada alur otomatis terjadwal (agen berjalan hanya saat diajak bicara).
- Belum ada tool konsumsi stok, panen, atau penjualan.
- Pengiriman dua pesan bersamaan pada percakapan yang sama dapat menyelang urutan.
