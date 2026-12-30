# Panduan teknis System Atlas

Ringkasan proyek ada di [README](../README.md). Dokumen ini berisi detail cara pakai, batasan, dan catatan pengembang.

System Atlas adalah alat developer yang jalan di laptop sendiri. Buka folder proyek React + Express, lalu System Atlas menggambar peta sistemnya, mencari bug, mencoba perbaikan di salinan kerja sampai terbukti lewat tes dan rekaman browser, lalu menyimpan perbaikan itu sebagai branch git lokal.

> **Status (26 Desember 2026):** fitur dibekukan, proyek disimpan sebagai portofolio. M1–M4 dan laporan lokal ada di `main`. Gate Linux terakhir (15 Desember 2026): 4.243 tes lulus, 0 gagal, 13 gagal yang memang diharapkan, 16 dilewati. Di Windows, run penuh terakhir punya 1 tes gagal (tes peta P2-PROTO); perbaikan tesnya belum diulang di sana. Mesin temuan punya satu aturan (`no-json-on-204`).

## Yang sudah bisa

1. **Peta sistem.** Analyzer statis membaca kode React + Express: panggilan `fetch`/Axios di client, route Express di server, tabel database, dan alur request dari client sampai data. Hasilnya peta bertingkat (client, gateway, service, data, external) dengan file dan baris untuk tiap bagian.
2. **Tes asli.** Runner menjalankan Vitest atau Jest milik proyek di salinan kerja dan menandai tes yang flaky.
3. **Rekaman.** Recorder menyalakan app proyek, membukanya di Chromium, lalu mencatat request dan error beserta file dan barisnya.
4. **Temuan.** Mesin temuan membaca peta dan rekaman. Aturan yang ada sekarang: `res.json()` dipanggil pada jawaban 204 (tanpa isi), yang membuat client error.
5. **Coba perbaiki.** Fixer menulis perbaikan di salinan kerja, lalu mengulang tes dan rekaman. Hasilnya baru `verified` kalau error itu benar-benar hilang. Folder proyek asli tidak disentuh.
6. **Terapkan.** Perbaikan yang `verified` disimpan sebagai commit di branch baru `atlas/fix-N`. HEAD, branch aktif, index, working tree, config, dan hook proyek tidak berubah, dan tidak ada hook git yang dijalankan.
7. **UI web lokal.** Server hanya mendengar di `127.0.0.1`; token sesi ada di fragmen URL (`#t=...`), jadi tidak ikut terkirim ke server sebagai bagian alamat. UI tersedia dalam bahasa Indonesia, Inggris, dan Spanyol, dengan mode terang dan gelap.

## Menjalankan System Atlas

Butuh Node.js 22 atau lebih baru, pnpm 10.28.0, dan git. Dari root repo:

```sh
pnpm install --frozen-lockfile
pnpm --filter @system-atlas/recorder exec playwright-core install chromium   # sekali saja, untuk rekaman
pnpm build                                                                    # membangun UI web (packages/web/dist)
pnpm atlas fixtures/team-chat
```

Tanpa `pnpm build`, alamat dari CLI hanya menampilkan halaman status, bukan peta. Ulangi `pnpm build` setelah kode UI berubah.

Dari checkout bersih, peta dan temuan `fixtures/team-chat` langsung bisa dilihat. Tombol Rekam baru jalan kalau dependency proyek itu terpasang di folder proyeknya sendiri (`node_modules` berisi express, better-sqlite3, vite, react, react-dom). Fixture di repo ini tidak membawa `node_modules`; tes dan demo menautkannya dari `packages/recorder/node_modules`. Untuk proyekmu sendiri, cukup `npm install` seperti biasa.

CLI mencetak alamat seperti `http://127.0.0.1:34613/#t=<token>` lalu membuka browser. Ganti `fixtures/team-chat` dengan folder proyek React + Express kamu.

| Opsi | Arti |
|---|---|
| `--trust` | Izinkan sesi ini menjalankan kode proyek (tes, server, browser). Tanpa opsi ini, CLI bertanya dulu di terminal. **Ini bukan sandbox.** |
| `--port <n>` | Port di `127.0.0.1`. Default `0`, artinya sistem memilih port kosong |
| `--no-open` | Jangan buka browser |
| `--help`, `--version` | Bantuan dan versi |

Tutup dengan Ctrl+C. Variabel environment yang dipakai recorder:

- `ATLAS_CHROMIUM_PATH`: pakai build Chromium lain. Hasil rekaman akan mencatat bahwa build itu bukan yang dites.
- `ATLAS_NO_SANDBOX=1`: matikan sandbox Chromium (misalnya di container). Hasil rekaman ikut mencatatnya.

### Supaya app bisa direkam: `.system-atlas/run.json`

Peta dan tes jalan tanpa konfigurasi. Rekaman butuh file `.system-atlas/run.json` di folder proyek yang menjelaskan cara menyalakan app. Contoh dari `fixtures/team-chat`:

```json
{
  "version": 1,
  "processes": [
    { "name": "server", "cwd": "server", "script": "start", "port": 3001, "readyPath": "/api/messages" },
    { "name": "client", "cwd": "client", "script": "dev", "port": 5173, "readyPath": "/", "trace": false }
  ],
  "baseUrl": "http://127.0.0.1:5173"
}
```

- `script` adalah nama script di `package.json` folder `cwd`. Isinya harus perintah Node sederhana (file `.js` atau bin dari `node_modules`), bukan bentuk shell seperti `A=b cmd` atau `cmd1 && cmd2`.
- `baseUrl` harus persis `http://127.0.0.1:<port salah satu proses>`.
- `readyPath` adalah path yang ditunggu sampai menjawab sebelum rekaman dimulai (default `/`). `"trace": false` berarti proses itu dijalankan tanpa hook pencatat span.

Tanpa file ini, atau kalau isinya tidak memenuhi aturan di atas, UI menampilkan "App belum bisa dijalankan untuk direkam".

### Apa yang ditulis ke folder proyek

- `.system-atlas/ignore.json`: temuan yang ditandai "Bukan bug".
- Cache analisis `pnpm atlas` disimpan di folder sementara milik server, tidak di folder proyek. Hanya `pnpm analyze` (alat pengembang, tanpa UI) yang memakai cache default `.system-atlas/cache/` di folder proyek, dengan `.gitignore` sendiri.
- Saat Terapkan: objek git, satu ref baru `refs/heads/atlas/fix-N`, dan reflog-nya di `.git`. Branch dibuat dengan perintah plumbing git (`hash-object`, index sementara, `commit-tree`, `update-ref`), jadi working tree, index asli, HEAD, config, dan hook tidak disentuh.

## Batasan

- Hanya proyek React + Express dengan Vitest atau Jest.
- `--trust` menjalankan kode proyek apa adanya. Salinan kerja, batas waktu, dan penyaringan environment **tidak** memberi isolasi OS. Pakai hanya untuk proyek yang kodenya kamu percaya.
- Apply dan perlindungan hook git terbukti lewat tes di Linux, macOS, dan Windows (CI). Yang belum pernah dicoba di laptop Windows biasa: browser terbuka sendiri, dialog firewall, dan `pnpm install` tanpa Visual Studio (CI Windows memakai node-gyp yang lebih baru, lihat `.github/workflows/ci.yml`).
- Nama file dengan `*`, `:`, atau newline, FIFO, dan mode file tidak ada atau tidak bekerja sama di Windows, jadi tes untuk hal itu hanya jalan di Linux dan macOS. Tes `checkTarget` untuk symlink juga dilewati di Windows (membuat symlink di sana biasanya butuh hak khusus); tes Apply yang memakai symlink (root proyek lewat symlink, symlink yang ada di repo) tetap jalan di CI Windows.
- Mesin temuan baru punya satu aturan. Bug jenis lain belum dicari.

## Untuk pengembang

```sh
pnpm lint
pnpm typecheck
pnpm build
pnpm test                         # semua tes, sekitar 17 menit di CI
pnpm test --maxWorkers=1          # kalau CPU laptop rebutan
pnpm analyze fixtures/team-chat   # cetak JSON peta (graph, diagnostik, statistik) tanpa UI
```

Tes rekaman dan UI butuh Chromium dari langkah di atas.

### Runner

`packages/runner` menyediakan API `runTests({ rootDir, trust: true })`. Runner memakai dependensi proyek yang sudah terpasang, menjalankan Vitest atau Jest di salinan kerja, dan membaca reporter JSON. `timeoutMs` membatasi durasi, `signal` menerima `AbortSignal`, dan `maxReruns` default-nya dua. Hasil runner menyatakan `isolation: 'none'`.

Pada rerun Vitest, filter CLI bisa mencocokkan path lain lewat substring. Runner menambah exclude pencegahan selama total argv muat dalam 100 KiB (30.000 karakter di Windows) dan exclude tersebut tidak menyingkirkan file yang diminta. Untuk Vitest dan Jest, laporan rerun yang memuat file di luar daftar permintaan menghasilkan error `rerun.extraFile`. Runner mengabaikan hasil file itu, tetapi efek samping eksekusi yang sudah terjadi tetap mungkin. Path yang muncul lebih dari sekali di satu laporan dapat dilewati dengan `rerun.skipped`, misalnya pada konfigurasi Vitest dengan beberapa project.

## Isi repo

| Folder | Isi |
|---|---|
| `packages/schema` | Tipe dan validasi Zod untuk graph, diagnostik, hasil tes, rekaman, dan temuan |
| `packages/analyzer` | Analisis statis React + Express dan cache per file |
| `packages/runner` | Deteksi dan eksekusi Vitest/Jest di salinan kerja, deteksi flaky |
| `packages/recorder` | Menyalakan app proyek dan merekam request serta error lewat Chromium |
| `packages/findings` | Mesin temuan dan aturan bug |
| `packages/fixer` | Perbaikan di salinan kerja, verifikasi, dan Apply ke branch `atlas/fix-N` |
| `packages/server` | Server lokal (127.0.0.1 + token) yang menghubungkan semua paket ke UI |
| `packages/cli` | Perintah `pnpm atlas <folder>` |
| `packages/web` | UI web: peta sistem, temuan, Coba perbaiki, Terapkan |
| `fixtures/` | Proyek contoh untuk tes dan demo |
| `docs/` | Panduan ini dan media untuk README |

## Roadmap

- Fitur dibekukan per 26 Desember 2026.

Lisensi: [MIT](../LICENSE).
