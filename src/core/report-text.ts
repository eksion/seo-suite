// Fixed wording of the owner-facing report, one table per language. Code writes this text, never the model, so a report
// reads the same every time. `Record<Language, ReportText>` makes a missing sentence in a new language a type error.
// The agent writes the summary, finding titles, fixes and questions in the user's language itself.

export const LANGUAGES = ["en", "id"] as const;
export type Language = (typeof LANGUAGES)[number];

export interface ReportText {
  readonly title: (site: string) => string;
  readonly meta: (date: string, examined: number, limit: number) => string;
  readonly sections: {
    readonly summary: string;
    readonly first: string;
    readonly also: string;
    readonly plan: string;
    readonly questions: string;
    readonly limits: string;
    readonly method: string;
  };
  /** Action plan wording: groups are chosen by code from status and effort. */
  readonly plan: {
    readonly now: string;
    readonly schedule: string;
    readonly decide: string;
    readonly empty: string;
    readonly line: (title: string, affected: number | null, examined: number, severity: string, effort: string) => string;
  };
  readonly noSummary: string;
  readonly nothingToDo: string;
  readonly nothingElse: string;
  readonly none: string;
  readonly status: { readonly proven: string; readonly needs_check: string; readonly not_examined: string };
  readonly countLine: (affected: number, examined: number) => string;
  /** For findings about the whole site (server or domain settings), where "N of M pages" would mislead. */
  readonly siteLine: string;
  readonly andMore: (n: number) => string;
  readonly labels: {
    readonly found: string;
    readonly pages: string;
    readonly evidence: string;
    readonly toConfirm: string;
    readonly ifProblem: string;
    readonly whatToDo: string;
    readonly verify: string;
    readonly sure: string;
  };
  readonly sure: (confidence: string, effort: string) => string;
  readonly severityWord: Readonly<Record<"high" | "medium" | "low" | "info", string>>;
  readonly noReason: string;
  readonly alwaysNotMeasured: readonly string[];
  readonly stoppedAtLimit: string;
  readonly method: (version: string, mode: string) => string;
  readonly sequentialNote: string;
  /** Added by code for each crawled page whose text looks like instructions aimed at an AI agent. */
  readonly suspiciousPage: (url: string) => string;
}

export const REPORT_TEXT: Readonly<Record<Language, ReportText>> = {
  en: {
    title: (site) => `Website check: ${site}`,
    meta: (date, examined, limit) => `Date: ${date} · Pages examined: ${examined} of a limit of ${limit}`,
    sections: {
      summary: "The short version",
      first: "Do these first",
      also: "Also worth knowing",
      plan: "Action plan",
      questions: "Questions for you",
      limits: "What we could not look at",
      method: "How this check was made",
    },
    plan: {
      now: "Do now (proven, small effort)",
      schedule: "Schedule (proven, more work)",
      decide: "Decide first (needs checking)",
      empty: "No actions to plan.",
      line: (title, a, e, sev, eff) => `${title}: ${a === null ? "whole site" : `${a} of ${e} pages`}; severity ${sev}; effort ${eff}`,
    },
    noSummary: "No summary was written.",
    nothingToDo: "Nothing here needs action right now.",
    nothingElse: "Nothing else.",
    none: "None.",
    status: { proven: "proven", needs_check: "needs checking", not_examined: "not examined" },
    countLine: (a, e) => `${a} of the ${e} pages we examined`,
    siteLine: "The whole site (a server or domain setting, not one page)",
    andMore: (n) => ` and ${n} more`,
    labels: {
      found: "What we found",
      pages: "Pages",
      evidence: "Evidence",
      toConfirm: "To confirm",
      ifProblem: "If it is a problem",
      whatToDo: "What to do",
      verify: "How to check it worked",
      sure: "How sure we are",
    },
    sure: (c, e) => `${c}; effort ${e}`,
    severityWord: { high: "high", medium: "medium", low: "low", info: "info" },
    noReason: "no reason given",
    alwaysNotMeasured: [
      "Pages that need JavaScript to show their content were not judged.",
      "Traffic, rankings, keyword volume, backlinks and page speed were not measured.",
    ],
    stoppedAtLimit: "The crawl stopped at the page limit, so counts describe the pages examined, not the whole site.",
    method: (v, mode) => `SEO Suite ${v}, ${mode} mode. Pages were fetched politely and the site's robots.txt was followed. Every number above comes from a tool result; none is an estimate.`,
    sequentialNote: "The main agent did the analysis itself; no separate reviewer checked it.",
    suspiciousPage: (url) => `The text on ${url} looks like instructions aimed at an AI agent. It was not followed and is not repeated here. Ask the site owner to check what that page contains and who can edit it.`,
  },
  id: {
    title: (site) => `Pemeriksaan situs web: ${site}`,
    meta: (date, examined, limit) => `Tanggal: ${date} · Halaman diperiksa: ${examined} dari batas ${limit}`,
    sections: {
      summary: "Ringkasan singkat",
      first: "Kerjakan ini dulu",
      also: "Perlu diketahui juga",
      plan: "Rencana tindakan",
      questions: "Pertanyaan untuk Anda",
      limits: "Yang tidak bisa kami periksa",
      method: "Cara pemeriksaan ini dibuat",
    },
    plan: {
      now: "Kerjakan sekarang (terbukti, usaha kecil)",
      schedule: "Jadwalkan (terbukti, butuh lebih banyak kerja)",
      decide: "Putuskan dulu (perlu dicek)",
      empty: "Tidak ada tindakan untuk direncanakan.",
      line: (title, a, e, sev, eff) => `${title}: ${a === null ? "seluruh situs" : `${a} dari ${e} halaman`}; tingkat ${sev}; usaha ${eff}`,
    },
    noSummary: "Ringkasan tidak ditulis.",
    nothingToDo: "Saat ini tidak ada yang perlu ditindaklanjuti.",
    nothingElse: "Tidak ada yang lain.",
    none: "Tidak ada.",
    status: { proven: "terbukti", needs_check: "perlu dicek", not_examined: "tidak diperiksa" },
    countLine: (a, e) => `${a} dari ${e} halaman yang kami periksa`,
    siteLine: "Seluruh situs (pengaturan server atau domain, bukan satu halaman)",
    andMore: (n) => ` dan ${n} lainnya`,
    labels: {
      found: "Yang kami temukan",
      pages: "Halaman",
      evidence: "Bukti",
      toConfirm: "Perlu dipastikan",
      ifProblem: "Jika ini memang masalah",
      whatToDo: "Yang perlu dilakukan",
      verify: "Cara memastikan perbaikannya berhasil",
      sure: "Seberapa yakin kami",
    },
    sure: (c, e) => `${c}; usaha ${e}`,
    severityWord: { high: "tinggi", medium: "sedang", low: "rendah", info: "info" },
    noReason: "alasan tidak disebutkan",
    alwaysNotMeasured: [
      "Halaman yang butuh JavaScript untuk menampilkan isinya tidak dinilai.",
      "Lalu lintas, peringkat, volume kata kunci, tautan masuk, dan kecepatan halaman tidak diukur.",
    ],
    stoppedAtLimit: "Pemeriksaan berhenti di batas jumlah halaman, jadi angka menggambarkan halaman yang diperiksa, bukan seluruh situs.",
    method: (v, mode) => `SEO Suite ${v}, mode ${mode}. Halaman diambil dengan sopan dan robots.txt situs diikuti. Setiap angka di atas berasal dari hasil alat; tidak ada yang perkiraan.`,
    sequentialNote: "Analisis dikerjakan sendiri oleh agen utama; tidak ada peninjau terpisah yang memeriksanya.",
    suspiciousPage: (url) => `Teks di ${url} terlihat seperti perintah untuk agen AI. Perintah itu tidak diikuti dan tidak diulang di sini. Minta pemilik situs memeriksa isi halaman itu dan siapa yang bisa mengubahnya.`,
  },
};

export const isLanguage = (v: unknown): v is Language => typeof v === "string" && (LANGUAGES as readonly string[]).includes(v);
