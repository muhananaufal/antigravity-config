---
name: meta-review
description: Gunakan di akhir setiap tugas yang mengubah kode (kecuali perubahan sepele seperti typo), saat user meminta "review", "walkthrough", "jelaskan perubahannya", "review PR #12", "coba PR-nya Andi", atau menempel URL pull request, saat user menulis umpan balik review untuk agen, dan saat user mengulang komentar review yang sama. Gunakan juga saat Anda tergoda menyerahkan hasil kerja hanya dengan "sudah selesai, test hijau", mengirim komentar ke PR orang lain tanpa izin, atau menjalankan skrip dari kode teman tanpa membacanya.
---

> **Selalu baca berkas ini utuh sebelum menyerahkan hasil kerja atau me-review PR.** User tidak lagi menulis kode; pekerjaannya membaca hasil kerja agen dan PR rekan, lalu memutuskan. Skill ini ada supaya bagian yang mekanis dikerjakan agen dan bagian yang butuh penilaian tetap di tangan user, dengan bahan yang cukup untuk menilai.

# meta-review — Walkthrough, Review PR, dan Umpan Balik

Tiga keadaan memakai skill ini:

| Keadaan | Bagian |
| :--- | :--- |
| Agen selesai mengubah kode di tugas mana pun | §1 Walkthrough |
| User meminta review PR rekan | §2 Review PR rekan |
| User menulis umpan balik, atau mengulang komentar yang sama | §3 Umpan balik dan §4 Aturan proyek dari review |

---

## §0. Hukum

1. **Hasil kerja diserahkan dengan walkthrough, bukan dengan "sudah selesai".** Berlaku untuk setiap tugas yang mengubah kode, kecuali perubahan sepele (typo, satu baris yang jelas) yang cukup disebut dalam satu kalimat.
2. **Setiap langkah walkthrough menunjuk baris kode dan bukti.** Kalimat seperti "sudah aman" atau "sudah sesuai" tanpa rujukan DILARANG. Agen bisa merasionalisasi pekerjaannya sendiri; bukti yang bisa diperiksa adalah satu-satunya penangkalnya.
3. **Keraguan agen ditulis terang di bagiannya sendiri**, bukan diselipkan di tengah kalimat atau disembunyikan.
4. **Agen berhenti sebelum apa pun yang menyentuh orang lain:** mengirim komentar ke PR, push ke branch orang lain, merge, menyetujui PR. Draf disiapkan, keputusan dan pengiriman milik user.
5. **Kode rekan belum dipercaya.** Skrip pemasangan, migrasi, seeder, hook, dan skrip `package.json`/`composer.json` di PR rekan dibaca dulu sebelum dijalankan; yang mencurigakan (mengunduh dan menjalankan sesuatu, menyentuh berkas di luar repo, mengirim data keluar) membuat agen berhenti dan bertanya.
6. **Folder kerja utama user tidak disentuh** saat me-review PR rekan. Semua dikerjakan di worktree terpisah (`skills/meta-git/SKILL.md`, bagian Bekerja di worktree).

---

## §1. Walkthrough hasil kerja agen

**Kapan:** di akhir setiap tugas yang mengubah kode, setelah exit gate `AGENTS.md` §5.7 (test dan bukti segar sudah ada). Walkthrough tidak menggantikan exit gate; ia menyajikan hasilnya untuk dibaca user.

**Review mandiri dulu.** Sebelum walkthrough ditulis, baca diff sendiri dari awal sampai akhir (`git diff <base>..HEAD`) sebagai reviewer, bukan sebagai penulisnya, dan cari empat hal: berkas atau baris yang berubah di luar permintaan; sisa kerja (log debug, kode yang dikomentari, berkas sementara); nama dan pesan yang tidak mengikuti pola repo; jalur gagal yang tidak punya test. Yang ditemukan diperbaiki dulu, lalu disebut di baris **Bukti** ("review mandiri: 2 temuan, diperbaiki di `<commit>`"). Tidak menemukan apa-apa → tulis "review mandiri: nihil, <jumlah> berkas dibaca". Review mandiri tidak menggantikan review user; ia hanya membuang hal yang tidak layak menyita waktu user.

**Disusun menurut alur, bukan menurut berkas.** Diff disusun per berkas; user perlu memahami jalannya perubahan dari pintu masuk sampai data.

**Isi, dengan urutan tetap:**

```markdown
**Walkthrough: <judul perubahan>** (tiket <kunci> bila ada)

**Intinya:** <satu sampai dua kalimat: apa yang sekarang bisa atau berubah, untuk siapa>. <jumlah berkas>, <migrasi ya/tidak>, test <bertambah/berubah berapa>.

**Ikuti alurnya:**
1. **<Pintu masuk>** — `<berkas>:<baris>` <apa yang terjadi>. *Cek:* <hal yang perlu user nilai di sini>.
2. **<Lapisan berikutnya>** — `<berkas>:<baris>` ... *Pola:* meniru `<berkas sejenis>:<baris>`.
3. ... ⚠️ **Merah:** <risiko konkret> (bila ada).

**Bukti:** <perintah yang dijalankan dan hasilnya, misalnya "php artisan test --filter=Claim: 12 passed">; <swipe atau screenshot bila ada>.

**Agen tidak yakin:** <hal yang tidak bisa diputuskan dari kode atau permintaan>. Kosong → tulis "tidak ada".

**Coba sendiri (± menit):** <langkah singkat: peran login, halaman, aksi, hasil yang diharapkan>.
```

**Penanda risiko** ditempel di langkah alur, diurutkan supaya yang merah dibaca dulu:

| Tanda | Untuk | Contoh |
| :--- | :--- | :--- |
| 🔴 Merah | Autentikasi, izin, uang, migrasi dan penghapusan data, query tanpa batas, konfigurasi production, kode yang menyentuh data milik user lain | Middleware izin baru, `DELETE` massal, kolom saldo |
| 🟡 Kuning | Logika bisnis, alur baru, perubahan perilaku yang terlihat user | Aturan batas klaim, validasi baru |
| 🟢 Hijau | Perubahan mekanis | Rename, format, pindah berkas tanpa ubah isi, test tambahan |

Tanda diberikan menurut **jenis perubahan dan path-nya**, bukan menurut seberapa yakin agen; perubahan di folder auth, migrasi, atau pembayaran selalu merah walau agen yakin benar.

**Pola yang ditiru:** setiap langkah yang menambah kode baru menyebut implementasi sejenis di repo yang ditiru, dengan berkas dan barisnya. Pola ini sudah disebut di panel (`skills/meta-panel/SKILL.md` bagian 0c butir 2); walkthrough menunjukkan apakah kodenya memang mengikutinya. Menyimpang dari pola → disebut terang beserta alasannya.

**Panjang:** perubahan kecil cukup tiga sampai lima langkah alur.

**Di mana walkthrough ditulis** (keputusan user 13 November 2026, tiket `personal-aether-board-11`):

| Pekerjaan | Walkthrough |
| :--- | :--- |
| Punya tiket papan yang masuk `review` | **Dokumen**, dibuat lewat `skills/meta-prd/SKILL.md` (`doc-tools new`, `check`, render), di folder dokumen proyek: `.docs/<proyek>/<proyek>-review-<kunci tiket>.html`. Satu berkas per tiket. Sesudah ditulis, tautkan ke tiketnya (`board link <kunci> --label "Walkthrough review" --target <path>`) supaya terbuka dari halaman tiket, termasuk dari HP. Di chat cukup ringkasan tiga sampai lima baris dan path lengkap berkasnya. |
| Tanpa tiket (perubahan kecil, proyek tanpa papan) | Di chat, dengan format di atas. |

Walkthrough DILARANG ditulis ke dalam repo proyek (ia catatan kerja, bukan bagian produk yang dilihat rekan tim di pull request) dan DILARANG ditinggal di folder sementara (scratchpad, `%TEMP%`): tautan di tiket harus tetap hidup setelah sesinya berakhir. Diff tidak disalin ke dokumen; ia dibaca dari halaman tiket ("View changes") atau `git diff`.

---

## §2. Review PR rekan

**Pemicu:** "review PR #12", "coba PR-nya Andi", atau URL pull request.

**Langkah, berhenti di titik yang ditandai:**

1. **Baca PR-nya dulu:** `gh pr view <nomor>` dan `gh pr diff <nomor> --name-only`. Catat tujuan PR dari deskripsinya dan tiket yang dirujuknya.
2. **Siapkan worktree terpisah** di luar folder kerja utama, misalnya `../<repo>-pr-<nomor>`, lewat tool worktree harness bila ada, atau `git worktree add` lalu `gh pr checkout <nomor>` di dalamnya. Ikuti isolasi di meta-git bagian Bekerja di worktree: dependency sendiri, `.env` sendiri, database terpisah, port sendiri.
3. **Baca skrip berisiko sebelum dijalankan** (§0 butir 5): migrasi, seeder, skrip pemasangan, hook. **BERHENTI bila ada yang mencurigakan** dan sebut barisnya ke user.
4. **Kumpulkan bukti:** jalankan test dan linter di worktree, lalu baca status CI PR (`gh pr checks <nomor>`).
5. **Coba perilakunya** bila PR mengubah tampilan atau alur: jalankan aplikasinya dari worktree dan pakai `skills/meta-swipe/SKILL.md` untuk jalur yang disentuh PR, di alamat lokal. Login memakai Chrome user yang sudah masuk; agen tidak mengetik password.
6. **Susun walkthrough** dengan format §1, ditambah satu baris di atas: **"Tujuan PR menurut deskripsinya"** dan apakah diff-nya memang menjawab tujuan itu. Menilai apakah tujuan itu benar secara bisnis adalah bagian user.
7. **Siapkan draf komentar** dengan format §3, masing-masing menunjuk berkas dan baris.
8. **BERHENTI.** Sajikan walkthrough dan draf. Komentar dikirim (`gh pr review` atau `gh pr comment`) hanya setelah user menyunting dan menyetujui teks persisnya.
9. **Bersihkan setelah user bilang selesai:** hapus worktree dan database ujinya. Berkas yang tidak dikenal di worktree ditunjukkan dulu, tidak dihapus diam-diam.

**Yang tidak dilakukan tanpa izin eksplisit:** commit atau push ke branch rekan, approve atau request changes, merge, menutup PR.

---

## §3. Umpan balik dan review ulang

**Format umpan balik** (dipakai user, dan dipakai agen saat menyusun draf komentar):

| Tingkat | Artinya |
| :--- | :--- |
| **Menghalangi** | Harus diperbaiki sebelum diterima: salah perilaku, data bocor atau hilang, tidak bisa dibalik |
| **Sebaiknya** | Lebih baik diperbaiki, boleh dengan alasan untuk tidak |
| **Kecil** | Gaya atau nama; tidak menghalangi |

**Saat menerima umpan balik dari user:** ikuti `AGENTS.md` §5.10 (baca, nyatakan ulang, verifikasi, nilai, jawab, perbaiki satu per satu). Jawab **per butir** dengan nomor yang sama: apa yang diubah, di `berkas:baris` mana, dan bukti (test atau perintah). Butir yang tidak disetujui dijawab dengan alasan teknis, bukan diam-diam dilewati.

**Review ulang hanya menampilkan perubahan sejak review terakhir.** Sebut rentang commit-nya (`git diff <commit review terakhir>..HEAD`) dan susun walkthrough pendek hanya untuk bagian itu, dengan butir umpan balik yang dijawab di tiap langkah. User tidak perlu membaca ulang semuanya. Bila walkthrough-nya berupa dokumen (§1), review ulang ditulis sebagai **bagian baru di berkas yang sama** ("Review ulang <tanggal>", dengan rentang commit-nya), di bawah bagian sebelumnya; bagian lama DILARANG ditimpa atau dihapus, dan tiket tetap punya satu tautan.

---

## §4. Aturan proyek dari review

Komentar yang sama muncul dua kali atau lebih di proyek yang sama (dari user ke agen, atau ke PR rekan) adalah tanda aturan yang belum tertulis.

1. **Usulkan aturannya** dalam satu kalimat yang bisa diperiksa, dengan dua contoh kejadiannya (tanggal dan berkas).
2. **Tunjuk tempatnya:** `AGENTS.md` di root proyek itu, bagian konvensi. Aturan lintas proyek tetap di `~/.gemini/config/AGENTS.md` dan lewat panel.
3. **Tulis hanya setelah user setuju** dengan kalimat persisnya. Aturan proyek dibaca semua model di setiap sesi (`AGENTS.md` §7), jadi aturan yang keliru menyebar ke semua pekerjaan berikutnya.

Kesalahan agen yang bukan konvensi proyek (misalnya salah memakai alat) tetap ke `shared/LEARNED.md`, bukan ke `AGENTS.md` proyek.

---

## §5. Anti-Pattern

| DILARANG | Kenapa |
| :--- | :--- |
| Menyerahkan hasil kerja hanya dengan "selesai, test hijau" | User harus membuka seluruh diff untuk paham; justru itu yang ingin dihindari |
| Walkthrough yang mengulang diff baris per baris | Itu diff dengan kalimat tambahan, bukan alur |
| "Sudah aman", "sudah sesuai pola" tanpa berkas dan baris | Klaim tanpa bukti; agen menilai pekerjaannya sendiri |
| Menandai hijau karena merasa yakin | Tanda risiko mengikuti jenis perubahan, bukan perasaan agen |
| Menjalankan migrasi atau skrip PR rekan sebelum dibaca | Kode rekan bisa melakukan apa saja di laptop user |
| Me-review PR di folder kerja utama | Perubahan user yang belum di-commit ikut terganggu |
| Mengirim komentar ke PR tanpa persetujuan teks persisnya | Tindakan keluar yang dilihat orang lain |
| Membaca ulang seluruh diff saat review ulang | Membuang waktu user; tunjukkan hanya yang berubah |
| Menulis aturan ke `AGENTS.md` proyek tanpa persetujuan | Aturan proyek memengaruhi semua sesi berikutnya |

---

## §6. Sebelum Menyerahkan

```
[ ] Exit gate AGENTS.md §5.7 sudah lewat; buktinya segar
[ ] Walkthrough disusun menurut alur, tiap langkah punya berkas:baris
[ ] Langkah merah ada di urutan awal; tanda mengikuti jenis perubahan
[ ] Pola yang ditiru disebut dengan berkas:baris; penyimpangan disebut
[ ] Bagian "Agen tidak yakin" ada (atau "tidak ada")
[ ] Ada langkah "Coba sendiri" yang singkat
[ ] Review PR rekan: worktree terpisah, skrip berisiko dibaca, tidak ada yang terkirim
[ ] Review ulang: hanya perubahan sejak review terakhir, dijawab per butir
```
