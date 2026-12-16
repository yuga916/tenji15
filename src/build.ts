/**
 * 静的サイトジェネレータ。
 * data/latest-races.json + テンプレート → dist/ (GitHub Pages 配信物) を生成。
 * リンクはページ深度に応じた相対パス(ローカルで直接開いても表示可能)。
 *
 * レースページは同一URLで 事前(pre) → シグナル(signal) → 結果確定(verified) と進化する。
 *
 * 環境変数:
 * - SITE_URL: 本番URL (canonical / sitemap / JSON-LD 用)
 */
import { mkdir, writeFile, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Race, Entry, Signal, RaceStatus } from "./types.ts";
import { loadAllRaces } from "./store.ts";
import { GUIDE_TERMS } from "./guideTerms.ts";
import { venueBySlug, VENUES } from "./venues.ts";
import { normalizeAgg, type HistoryAgg } from "./backfill.ts";
import { gradeOf } from "./dataSource.ts";
import { buildTiers, collectTierStats, rates, exactaTop, SHIBORI_MIN, type Tiers, type TierKey, type TierStats, type Combo } from "./betTiers.ts";

/** 買い目の段階別・過去成績(main()で全確定レースから集計) */
let TIER_STATS: TierStats | null = null;
/** llms.txtに差し込む「使い方・今日の開催」(main()で生成) */
let LLMS_TODAY = "";
/** 選手の実測データ(過去分バックフィル集計)。出走表の「このコース1着率」「平均ST」に使う */
let HIST_RACERS: HistoryAgg["racers"] | null = null;
let HIST_PERIOD = "";
/** 風速帯別のイン1着率(会場別・全場合算)。レースページの「風の影響」注記に使う */
let HIST_WIND: { byVenue: Record<string, Record<string, { races: number; lane1Win: number }>>; total: Record<string, { races: number; lane1Win: number }> } | null = null;
const windBucket = (m: number) => (m <= 2 ? "0-2" : m <= 5 ? "3-5" : "6+");
/** 当日の風が3m以上のとき、実測のイン1着率の変化を注記する(AIのイン逃げ確率には風は未反映であることも明記) */
function windNote(r: Race): string {
  if (!HIST_WIND || typeof r.windSpeed !== "number" || !Number.isFinite(r.windSpeed) || r.windSpeed < 3) return "";
  const b = windBucket(r.windSpeed);
  const jcd = venueBySlug.get(r.venueSlug)?.jcd ?? "";
  const vw = HIST_WIND.byVenue[jcd];
  const useVenue = !!vw && (vw[b]?.races ?? 0) >= 300 && (vw["0-2"]?.races ?? 0) >= 300;
  const src = useVenue ? vw : HIST_WIND.total;
  const cur = src[b], calm = src["0-2"];
  if (!cur || !calm || cur.races === 0 || calm.races === 0) return "";
  const pc = (x: { races: number; lane1Win: number }) => ((100 * x.lane1Win) / x.races).toFixed(1);
  const label = b === "3-5" ? "3〜5m" : "6m以上";
  return `<br><span style="display:inline-block; margin-top:8px; color:var(--text);">風の影響: 当日は${esc(r.windDir)}${r.windSpeed}m。過去の実測では${useVenue ? `${esc(r.venue)}で` : "全場合算で"}風${label}のときのイン(1号艇)1着率は<strong>${pc(cur)}%</strong>(微風0〜2mのときは${pc(calm)}%、${cur.races.toLocaleString()}レース集計)。${Number(pc(cur)) < Number(pc(calm)) - 1.5 ? "AI勝率は風を補正済みですが(1号艇を割引)、イン逃げ確率には風を含めていないため、イン逃げ確率はやや割り引いて見てください。" : "この程度の風ではイン成績に大きな差は出ていません。"}</span>`;
}
let UPCOMING: { path?: string; title: string; venue?: string; start: string; end: string; grade: string }[] = [];
/** 女子選手の登録番号(公式の期別成績の性別欄から。data/female-racers.json) */
let FEMALE: Set<string> = new Set();
const isFemale = (e: Entry): boolean => !!e.regNo && FEMALE.has(e.regNo);
const femaleCount = (r: Race): number => r.entries.filter((e) => !e.scratched && isFemale(e)).length;
const HEART = `<span class="fem-mark" title="女子選手" aria-label="女子選手">💛</span>`;
const heartIf = (r: Race): string => (femaleCount(r) > 0 ? `<span class="fem-mark" title="女子選手が出走" aria-label="女子選手が出走">💛</span>` : "");

/** 節タイトルの正規化: 公式データの「ボートレース三 国 9月25日 ○○ 第 6日」形式から日付・日目を除去して節名だけにする */
export function cleanSeriesTitle(t?: string): string | undefined {
  if (!t) return t;
  let s = t.replace(/^ボートレース.*?\d{1,2}月\s*\d{1,2}日\s*/, "").replace(/\s*第\s*\d+\s*日\s*$/, "");
  s = s.replace(/[\s　]+/g, " ").trim();
  // 番組表の節名は固定幅で切れるため、末尾に残った区切り記号(「第41回グランプリ／」等)を落とす
  s = s.replace(/[／/・,、\-－]+$/, "").trim();
  return s || t.trim();
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");
const DIST = path.join(ROOT, "dist");

const SITE_URL = (process.env.SITE_URL ?? "https://kyotei-chokuzen.com").replace(/\/$/, "");
const GA_ID = process.env.GA_MEASUREMENT_ID ?? "";
/** ご意見箱(Googleフォーム・匿名) */
const FEEDBACK_FORM_URL = "https://docs.google.com/forms/d/e/1FAIpQLSfMY46L7RjktI-R9kf9Y950HT8-jA6-C0OydswF3xTqRYDs5w/viewform";

/* ---------- みなさんの声と対応(content/voices.json) ---------- */
interface VoiceItem { id: string; date: string; question?: string; voice: string; reply: string; status: "検討中" | "対応中" | "対応済み" | "見送り"; links?: { label: string; href: string }[] }
interface Voices { votes?: { updated?: string; counts?: Record<string, number> }; items: VoiceItem[] }
async function loadVoices(): Promise<Voices> {
  try {
    const v = JSON.parse(await readFile(path.join(ROOT, "content", "voices.json"), "utf-8")) as Voices;
    return { votes: v.votes ?? {}, items: Array.isArray(v.items) ? v.items : [] };
  } catch {
    return { votes: {}, items: [] };
  }
}
const VOICE_STATUS_COLOR: Record<string, string> = { "検討中": "#e8b04b", "対応中": "#4dd8ff", "対応済み": "#3ddc97", "見送り": "#7a8a96" };
function voiceLinkHref(href: string, base: string): string {
  return /^https?:\/\//.test(href) ? href : `${base}${href.replace(/^\//, "")}`;
}
function voicesSectionHtml(v: Voices, base: string): string {
  const counts = Object.entries(v.votes?.counts ?? {}).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]);
  const max = counts.length > 0 ? counts[0][1] : 0;
  const ranking = counts.length === 0 ? "" : `<div class="card" style="margin-bottom:14px;"><h3 style="font-size:15px; margin:0 0 10px;">要望の多い順(これまでの投票)</h3>
${counts.map(([label, n], i) => `<div style="display:flex; align-items:center; gap:10px; margin:6px 0; font-size:13px;"><span style="width:18px; color:var(--dim);">${i + 1}</span><span style="flex:0 0 46%;">${esc(label)}</span><span style="flex:1; height:8px; background:rgba(255,255,255,.08); border-radius:4px; overflow:hidden;"><span style="display:block; height:100%; width:${Math.round((100 * n) / max)}%; background:var(--cyan);"></span></span><span style="width:42px; text-align:right; color:var(--muted);">${n}票</span></div>`).join("")}
${v.votes?.updated ? `<p style="color:var(--dim); font-size:11.5px; margin:8px 0 0;">${dateLabel(v.votes.updated)}時点の集計</p>` : ""}</div>`;
  const items = v.items.map((it) => `<article id="voice-${esc(it.id)}" class="card" style="margin-bottom:12px;">
<div style="display:flex; justify-content:space-between; align-items:center; gap:10px; flex-wrap:wrap; margin-bottom:8px;">
<span style="color:var(--dim); font-size:12px;">${dateLabel(it.date)} にいただいた声</span>
<span style="border:1px solid ${VOICE_STATUS_COLOR[it.status] ?? "#7a8a96"}; color:${VOICE_STATUS_COLOR[it.status] ?? "#7a8a96"}; border-radius:20px; padding:2px 10px; font-size:11.5px;">${esc(it.status)}</span>
</div>
<p style="margin:0 0 10px; font-size:14px;"><span style="color:var(--dim); font-size:12px;">いただいた声</span><br><strong>${esc(it.voice)}</strong></p>
<p style="margin:0; font-size:13.5px; color:#cfdde6; line-height:1.8;"><span style="color:var(--dim); font-size:12px;">運営からの回答</span><br>${esc(it.reply)}</p>
${it.links && it.links.length > 0 ? `<p style="margin:10px 0 0; font-size:12.5px;">${it.links.map((l) => `<a href="${voiceLinkHref(l.href, base)}">${esc(l.label)} →</a>`).join("　")}</p>` : ""}
</article>`).join("\n");
  return `<section id="voices"><h2>みなさんの声と対応</h2>
<p style="color:var(--muted); font-size:13px;">ご意見箱に届いた声と、運営からの回答・対応状況です(内容は個人が特定されない形に要約しています)。状況は「検討中・対応中・対応済み・見送り」で表示します。</p>
${ranking}
${items || `<p style="color:var(--muted);">まだ掲載できる声はありません。最初のひと言をお待ちしています。</p>`}
</section>`;
}
function voicesFaqLd(v: Voices): object | null {
  const qs = v.items.filter((it) => it.question);
  if (qs.length === 0) return null;
  return {
    "@context": "https://schema.org",
    "@type": "FAQPage",
    mainEntity: qs.map((it) => ({ "@type": "Question", name: it.question, acceptedAnswer: { "@type": "Answer", text: it.reply } })),
  };
}

/** GA4スニペット(測定ID未設定なら空=タグを出さない) */
function gaSnippet(): string {
  if (!/^G-[A-Z0-9]+$/.test(GA_ID)) return "";
  return `<script async src="https://www.googletagmanager.com/gtag/js?id=${GA_ID}"></script>
<script>
  window.dataLayer = window.dataLayer || [];
  function gtag(){dataLayer.push(arguments);}
  gtag('js', new Date());
  // 運営者の端末を内部トラフィックとして除外(?kc_internal=on で登録、?kc_internal=off で解除。端末ごとに保存)
  var kcInternal = false, kcSwitch = null;
  try {
    kcSwitch = new URLSearchParams(location.search).get('kc_internal');
    if (kcSwitch === 'on') localStorage.setItem('kc_internal', '1');
    if (kcSwitch === 'off') localStorage.removeItem('kc_internal');
    kcInternal = localStorage.getItem('kc_internal') === '1';
  } catch (e) {}
  gtag('config', '${GA_ID}', kcInternal ? { traffic_type: 'internal' } : {});
  if (kcSwitch === 'on' || kcSwitch === 'off') {
    document.addEventListener('DOMContentLoaded', function () {
      var d = document.createElement('div');
      d.textContent = kcInternal ? 'この端末を「内部(運営者)」として計測から除外しました' : 'この端末の除外設定を解除しました';
      d.setAttribute('style', 'position:fixed;left:50%;top:14px;transform:translateX(-50%);z-index:2000;background:#0f1a24;color:#e6eef5;border:1px solid #4dd8ff;border-radius:10px;padding:10px 16px;font-size:13px;box-shadow:0 8px 24px rgba(0,0,0,.5);');
      document.body.appendChild(d);
      setTimeout(function () { d.remove(); }, 6000);
    });
  }
</script>
<script>
// カスタムイベント計測: サイトの価値提供の瞬間をキーイベント候補として送る
(function(){
  if (typeof window.gtag !== 'function') return;
  // ① 要素が画面に入ったら1回だけ発火([data-ev]付き要素)
  // ※このスクリプトは<head>で実行されるため、本文の解析完了(DOMContentLoaded)を待ってから要素を探す。
  //   (2026-09-26修正: 以前は本文が無い時点で探しており、view_bet_suggestionが一度も送られていなかった)
  function observeEv(){
    try {
      var seen = new WeakSet();
      var io = new IntersectionObserver(function(entries){
        entries.forEach(function(e){
          if (e.isIntersecting && !seen.has(e.target)) {
            seen.add(e.target);
            var name = e.target.getAttribute('data-ev');
            var params = {};
            if (e.target.getAttribute('data-race-status')) params.race_status = e.target.getAttribute('data-race-status');
            window.gtag('event', name, params);
          }
        });
      }, { threshold: 0.3 });
      document.querySelectorAll('[data-ev]').forEach(function(el){ io.observe(el); });
    } catch(_) {}
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', observeEv); else observeEv();
  // ② レース詳細ページへの遷移クリックを計測(トップの注目・一覧・会場ページ等から)
  document.addEventListener('click', function(ev){
    var a = ev.target.closest ? ev.target.closest('a[href]') : null;
    if (!a) return;
    var m = a.getAttribute('href').match(/races\\/([a-z]+)\\/\\d{4}-\\d{2}-\\d{2}\\/(\\d+)\\/?$/);
    if (m) window.gtag('event', 'select_race', { venue_slug: m[1], race_no: Number(m[2]) });
  }, true);
})();
</script>`;
}

/* ---------- helpers ---------- */
const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const dateLabel = (iso: string) => {
  const [y, m, d] = iso.split("-").map(Number);
  return `${y}年${m}月${d}日`;
};

const racePath = (r: Race) => `races/${r.venueSlug}/${r.dateISO}/${r.raceNo}/`;
const closeIso = (r: Race) => `${r.dateISO}T${r.closeTime}:00+09:00`;
const baseFor = (depth: number) => (depth === 0 ? "./" : "../".repeat(depth));
const pct = (p: number) => `${Math.round(p * 100)}%`;

function fill(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_, k) => vars[k] ?? "");
}

const STATUS_META: Record<RaceStatus, { cls: string; label: string }> = {
  pre: { cls: "status-pre", label: "展示待ち・事前評価" },
  signal: { cls: "status-signal", label: "シグナル点灯中" },
  verified: { cls: "status-verified", label: "結果確定" },
};

function gapOf(e: Entry): number | undefined {
  if (e.marketProb === undefined) return undefined;
  return e.aiProb - e.marketProb;
}

function maxGap(r: Race): number {
  return Math.max(...r.entries.map((e) => Math.abs(gapOf(e) ?? 0)));
}

function topPick(r: Race): Entry {
  return [...r.entries].sort((a, b) => b.aiProb - a.aiProb)[0];
}

/* ---------- fragments ---------- */
function exDevCell(e: Entry): string {
  if (e.exDev === undefined) return `<span class="exdev-none">—</span>`;
  const v = e.exDev;
  const cls = v >= 1 ? "exdev-hot" : v <= -1 ? "exdev-cold" : "exdev-mid";
  const sign = v > 0 ? `+${v.toFixed(1)}` : v.toFixed(1);
  return `<span class="exdev ${cls}">${sign}σ</span>`;
}

function gapCell(e: Entry): string {
  const g = gapOf(e);
  if (g === undefined) return `<span class="gap gap-flat">—</span>`;
  const cls = g >= 0.05 ? "gap-plus" : g <= -0.05 ? "gap-minus" : "gap-flat";
  const sign = g > 0 ? "+" : "";
  return `<span class="gap ${cls}">${sign}${(g * 100).toFixed(0)}pt</span>`;
}

/** 出走表用: 今回入るコースでの1着率・平均ST(実測。母数が少ない時は「—」) */
function racerStats(r: Race, e: Entry): { courseCell: string; stCell: string } {
  const h = e.regNo ? HIST_RACERS?.[e.regNo] : undefined;
  // 今回のコース: 展示の進入 → (確定前は)反映済みの進入 → 枠なり想定
  const course = e.exCourse ?? (r.status !== "verified" ? e.course : undefined) ?? e.lane;
  let courseCell = '<span style="color:var(--dim);">—</span>';
  if (h) {
    const c = h.byCourse[course - 1];
    if (c && c[0] >= 5) courseCell = `<strong>${Math.round((100 * c[1]) / c[0])}%</strong><span style="color:var(--dim); font-size:10.5px;"> ${course}コース${c[0]}走</span>`;
    else if (c) courseCell = `<span style="color:var(--dim); font-size:11px;">${course}コース${c[0]}走のみ</span>`;
  }
  const stCell = h && h.stCnt >= 10 ? (h.stSum / h.stCnt).toFixed(2) : '<span style="color:var(--dim);">—</span>';
  return { courseCell, stCell };
}

function entriesRows(r: Race, base: string): string {
  const best = topPick(r);
  return r.entries
    .map((e) => {
      const topClass = e.lane === best.lane ? ` class="top-pick"` : "";
      const nameLink = e.regNo
        ? `<a href="${base}racers/${e.regNo}/" style="color:inherit; border-bottom:1px dotted var(--dim);" title="${esc(e.name)}選手の成績・AI評価">${esc(e.name)}</a>`
        : esc(e.name);
      const more = e.regNo ? ` <a href="${base}racers/${e.regNo}/" class="racer-more" style="font-size:11px; color:var(--cyan); white-space:nowrap;">詳しく →</a>` : "";
      const nameCell = `<span style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">${racerAvatar(e.name, e.racerClass, 26)}${nameLink}${isFemale(e) ? HEART : ""}${more}</span>`;
      const st = racerStats(r, e);
      if (e.scratched) {
        return `<tr style="opacity:.5;">
        <td><span class="boat boat-${e.lane}">${e.lane}</span></td>
        <td class="racer-name">${nameCell}</td>
        <td>${esc(e.racerClass)}</td>
        <td>${e.natWinRate.toFixed(2)}</td>
        <td>${e.motorRate.toFixed(1)}%</td>
        <td>${st.courseCell}</td>
        <td>${st.stCell}</td>
        <td colspan="5" style="color:var(--signal); font-weight:700;">欠場(残り艇でAI勝率を再計算)</td>
      </tr>`;
      }
      return `<tr${topClass}>
        <td><span class="boat boat-${e.lane}">${e.lane}</span></td>
        <td class="racer-name">${nameCell}</td>
        <td>${esc(e.racerClass)}</td>
        <td>${e.natWinRate.toFixed(2)}</td>
        <td>${e.motorRate.toFixed(1)}%</td>
        <td>${st.courseCell}</td>
        <td>${st.stCell}</td>
        <td>${e.exTime !== undefined ? e.exTime.toFixed(2) : "—"}</td>
        <td>${exDevCell(e)}</td>
        <td style="font-weight:700;">${pct(e.aiProb)}</td>
        <td>${e.marketProb !== undefined ? pct(e.marketProb) : "—"}</td>
        <td>${gapCell(e)}</td>
      </tr>`;
    })
    .join("\n");
}

function signalFeed(r: Race): string {
  if (r.signals.length === 0) {
    return `<div class="diff-item"><span class="diff-icon diff-neutral">…</span><span class="diff-text">展示航走の情報待ちです。展示確定後、変化があればここに表示されます。</span></div>`;
  }
  const icon = { up: ["diff-up", "▲"], down: ["diff-down", "▼"], neutral: ["diff-neutral", "="] } as const;
  return r.signals
    .map((s: Signal) => {
      const [cls, mark] = icon[s.impact];
      return `<div class="diff-item">
        <span class="diff-time">${s.time}</span>
        <span class="diff-icon ${cls}">${mark}</span>
        <span class="diff-text">${esc(s.text)}</span>
      </div>`;
    })
    .join("\n");
}

function kimariteBar(r: Race): string {
  const k = r.kimarite;
  const seg = (cls: string, label: string, v: number) =>
    v > 0 ? `<span class="${cls}" style="width:${Math.round(v * 100)}%">${label}${Math.round(v * 100)}%</span>` : "";
  return (
    seg("k-nige", "逃げ", k.nige) +
    seg("k-makuri", "まくり", k.makuri) +
    seg("k-sashi", "差し", k.sashi) +
    seg("k-other", "他", k.other)
  );
}

/** 算出ファクターのチップ表示(予想の透明性・説得力のため) */
function factorChips(status: RaceStatus): string {
  const chip = (label: string, live = false) =>
    `<span style="border:1px solid ${live ? "rgba(255,138,61,.5)" : "rgba(77,216,255,.4)"}; color:${live ? "var(--signal)" : "var(--cyan)"}; border-radius:20px; padding:2px 10px; font-size:11px; white-space:nowrap;">${label}</span>`;
  const base = ["全国勝率", "当地勝率", "2連率", "モーター", "ボート", "級別", "コース×会場イン強度"].map((f) => chip(f)).join("");
  const live =
    status === "signal"
      ? ["展示タイム", "進入", "部品交換・チルト・体重", "直前オッズ"].map((f) => chip(`${f}✓反映済`, true)).join("")
      : ["展示タイム", "進入", "部品交換・チルト・体重", "直前オッズ"].map((f) => chip(`${f}(展示後に反映)`, true)).join("");
  return `<div style="display:flex; flex-wrap:wrap; gap:6px; margin-top:12px; align-items:center;">
    <span style="color:var(--dim); font-size:11px;">算出ファクター:</span>${base}${live}
  </div>`;
}

/** AIの結論(買い目候補)。断定表現を避け、評価順+根拠を簡潔に提示する */
function betSuggestion(r: Race): string {
  const sorted = [...r.entries].sort((a, b) => b.aiProb - a.aiProb);
  const [a, b, c, d] = sorted;
  if (!a || !b || !c) return "";

  const line = (lanes: number[]) =>
    lanes.map((l) => `<span class="boat boat-${l}" style="width:26px; height:26px; font-size:13px;">${l}</span>`).join(`<span style="color:var(--dim);">-</span>`);

  // 歪み艇(市場が織り込んでいない妙味)があれば3着候補として提示
  const gapBoat = r.entries
    .filter((e) => e.marketProb !== undefined && e.aiProb - e.marketProb! >= 0.07 && e.lane !== a.lane && e.lane !== b.lane)
    .sort((x, y) => (y.aiProb - (y.marketProb ?? 0)) - (x.aiProb - (x.marketProb ?? 0)))[0];

  void d;
  const tiers = buildTiers(r);

  const reasons: string[] = [];
  reasons.push(`◎${a.lane}号艇・${esc(a.name)}のAI勝率${Math.round(a.aiProb * 100)}%(2位${b.lane}号艇と${Math.round((a.aiProb - b.aiProb) * 100)}pt差)`);
  reasons.push(
    r.inEscapeProb >= 65
      ? `イン逃げ確率${r.inEscapeProb}%でイン信頼のレース`
      : r.inEscapeProb >= 50
        ? `イン逃げ確率${r.inEscapeProb}%で本線はイン、対抗の頭も一考`
        : `イン逃げ確率${r.inEscapeProb}%と低く波乱含み`
  );
  const hotEx = r.entries.filter((e) => e.exDev !== undefined && e.exDev >= 1.3).sort((x, y) => (y.exDev ?? 0) - (x.exDev ?? 0))[0];
  if (hotEx) reasons.push(`${hotEx.lane}号艇の展示偏差+${hotEx.exDev}σ(当日気配が上向き)`);
  if (gapBoat) reasons.push(`${gapBoat.lane}号艇に+${Math.round((gapBoat.aiProb - gapBoat.marketProb!) * 100)}ptの歪み(市場が過小評価)→3着候補に`);

  const lt = liveTime(r);
  const statusNote =
    r.status === "signal"
      ? `<span class="status status-signal" style="font-size:11px;">${r.entries.some((e) => e.exTime !== undefined) ? "展示後の最新予想" : "直前オッズ反映・展示タイム公開待ち"}${lt ? `(${esc(lt)})` : ""}・${pickChangeLabel(r)}</span>`
      : r.status === "pre"
        ? `<span class="status status-pre" style="font-size:11px;">展示前の予想(締切15分前ごろ更新)</span>`
        : `<span class="status status-verified" style="font-size:11px;">締切時点の最終評価</span>`;

  // 結果確定後も「締切時点のチョクゼン予想」を残し、どの買い目が当たったかを示す(意見箱の要望・2026-12-09)
  const done = r.status === "verified" && !!r.result && r.result.finish.length >= 3;
  const win: WinInfo | undefined = done
    ? { k3: r.result!.finish.slice(0, 3).join("-"), k2: r.result!.finish.slice(0, 2).join("-"), pay3: r.result!.payout3t, pay2: r.result!.payout2t }
    : undefined;

  const hasEx = r.entries.some((e) => e.exTime !== undefined);
  const autoNote = hasEx || r.status === "verified" ? "" : `<p style="color:var(--signal); font-size:12px; margin:0 0 10px;">開いたままでOK: 展示タイムが公開されて予想が更新されると、このページは自動で最新に切り替わります。</p>`;

  return `<section data-ev="${win ? "view_past_bets" : "view_bet_suggestion"}" data-race-status="${r.status}">
    <h2>${win ? `チョクゼン予想(締切時点の買い目)と結果 — 3連単 ${win.k3}` : "買い目の目安 — 3連単(本命・対抗・穴)と2連単"}</h2>
    <div class="card">
      <div style="display:flex; align-items:center; gap:10px; flex-wrap:wrap; margin-bottom:12px;">
        <span style="color:var(--muted); font-size:12.5px;">本線</span>
        <span style="display:inline-flex; align-items:center; gap:4px; font-size:18px; font-weight:900;">3連単 ${line([a.lane, b.lane, c.lane])}</span>
        ${statusNote}
      </div>
      ${autoNote}
      ${win ? `<p style="font-size:12.5px; color:var(--muted); margin:0 0 8px;">締切時点でこのページに出していた買い目です。<span style="color:#46e0a3; font-weight:700;">緑の枠</span>が結果と一致した組み合わせです(払戻は100円あたり)。</p>` : ""}
      ${tiers ? tierTable(tiers, line, win) : ""}
      ${exactaRow(r, line, win)}
      ${gapBoat ? `<p style="color:var(--muted); font-size:12.5px; margin:0 0 10px;">歪み狙い(市場が過小評価): ${a.lane}-${b.lane}-${gapBoat.lane}</p>` : ""}
      <p style="font-size:13px; color:#cfdde6; margin-bottom:4px;">根拠:</p>
      <ul style="font-size:13px; color:#cfdde6; padding-left:18px; line-height:1.9;">
        ${reasons.map((x) => `<li>${x}</li>`).join("\n")}
      </ul>
      ${factorChips(r.status)}
      <p style="color:var(--dim); font-size:11.5px; margin-top:10px;">※AI評価の高い順の組み合わせであり、的中を保証するものではありません。「推定」はAI勝率から計算した目安、「過去」は当サイトの確定レースに同じ選び方を当てはめた実測です(回収率100%未満は長期的にはマイナス)。オッズは締切まで変動します。選び方は<a href="${baseFor(4)}stats/methodology/#bets">買い目の段階表示について</a>をご覧ください。</p>
    </div>
  </section>`;
}

/** 2連単(推定確率の上位3点)。回収率は払戻の記録がたまるまで「集計中」 */
function exactaRow(r: Race, line: (lanes: number[]) => string, win?: WinInfo): string {
  const ex = exactaTop(r, 3);
  if (ex.length < 3) return "";
  const pct = (v: number) => (v * 100 >= 10 ? Math.round(v * 100) : Math.round(v * 1000) / 10);
  const st = TIER_STATS?.exacta;
  const past = st && st.n >= 30
    ? `過去${st.n.toLocaleString()}レース: 的中${((100 * st.hit) / st.n).toFixed(1)}%・回収${st.nPay >= 300 ? `${Math.round(st.ret / (st.nPay * 3))}%` : "は集計中(2連単の払戻は11月7日から記録)"}`
    : "過去成績は集計中";
  const sum = ex.reduce((a, x) => a + x.prob, 0);
  return `<div style="padding:10px 0; border-top:1px solid rgba(255,255,255,.08); margin-bottom:12px;">
<div style="display:flex; align-items:baseline; gap:8px; flex-wrap:wrap; margin-bottom:6px;"><strong style="color:#b39dff; font-size:14px;">2連単</strong><span style="color:var(--dim); font-size:11.5px;">3点(推定確率の上位)・どれかが当たる推定 約${pct(sum)}%</span>${win ? hitBadge(ex.some((x) => x.lanes.join("-") === win.k2), win.pay2) : ""}</div>
<div style="display:flex; flex-wrap:wrap; gap:8px 14px;">${ex.map((x) => comboChip(line(x.lanes), pct(x.prob), !!win && x.lanes.join("-") === win.k2)).join("")}</div>
<div style="color:var(--dim); font-size:11px; margin-top:5px;">${past}</div>
</div>`;
}

/** 本命・対抗・穴の段階表(推定確率と過去成績つき) */
interface WinInfo { k3: string; k2: string; pay3: number; pay2?: number }
/** 結果確定後の「的中/不的中」バッジ */
function hitBadge(hit: boolean, pay?: number): string {
  return hit
    ? `<span style="font-size:11.5px; font-weight:700; color:#05131c; background:#46e0a3; border-radius:999px; padding:1px 9px;">的中${pay ? ` ¥${pay.toLocaleString()}` : ""}</span>`
    : `<span style="font-size:11.5px; color:var(--dim); border:1px solid rgba(255,255,255,.15); border-radius:999px; padding:1px 9px;">不的中</span>`;
}
/** 買い目1点の表示(結果と一致したら緑の枠) */
function comboChip(lineHtml: string, pctTxt: number, hit: boolean): string {
  return `<span style="display:inline-flex; align-items:center; gap:3px; font-size:14px; font-weight:700;${hit ? " outline:2px solid #46e0a3; outline-offset:3px; border-radius:6px;" : ""}">${lineHtml}<span style="color:var(--dim); font-size:11px; font-weight:400; margin-left:4px;">${pctTxt}%</span></span>`;
}
function tierTable(t: Tiers, line: (lanes: number[]) => string, win?: WinInfo): string {
  const pct = (v: number) => (v * 100 >= 10 ? Math.round(v * 100) : Math.round(v * 1000) / 10);
  const past = (k: TierKey) => {
    const rt = TIER_STATS ? rates(TIER_STATS[k]) : null;
    return rt ? `過去${TIER_STATS![k].n.toLocaleString()}レース: 的中${rt.hit.toFixed(1)}%・回収${Math.round(rt.ret)}%` : "過去成績は集計中";
  };
  const row = (label: string, color: string, k: TierKey, combos: Combo[], note = "") => {
    if (combos.length === 0) return "";
    const sum = combos.reduce((s, c) => s + c.prob, 0);
    return `<div style="padding:10px 0; border-top:1px solid rgba(255,255,255,.08);">
<div style="display:flex; align-items:baseline; gap:8px; flex-wrap:wrap; margin-bottom:6px;"><strong style="color:${color}; font-size:14px;">${label}</strong><span style="color:var(--dim); font-size:11.5px;">${combos.length}点${note}・どれかが当たる推定 約${pct(sum)}%</span>${win ? hitBadge(combos.some((c) => c.lanes.join("-") === win.k3), win.pay3) : ""}</div>
<div style="display:flex; flex-wrap:wrap; gap:8px 14px;">${combos.map((c) => comboChip(line(c.lanes), pct(c.prob), !!win && c.lanes.join("-") === win.k3)).join("")}</div>
<div style="color:var(--dim); font-size:11px; margin-top:5px;">${past(k)}</div>
</div>`;
  };
  return `<div style="margin:0 0 12px;">
${row("本命", "var(--cyan)", "honmei", t.honmei, "(推定確率の上位)")}
${row("対抗", "#3ddc97", "taikou", t.taikou, "(AI評価2位の艇が1着)")}
${row("穴", "var(--signal)", "ana", t.ana, "(AI上位2艇以外が1着)")}
${t.shibori ? `<div style="padding:10px 12px; border-radius:10px; background:rgba(77,216,255,.07); border:1px dashed rgba(77,216,255,.4); font-size:12.5px; color:#cfdde6;">絞るなら2点: <strong>${t.shibori.map((c) => c.lanes.join("-")).join(" / ")}</strong>${win ? ` ${hitBadge(t.shibori.some((c) => c.lanes.join("-") === win.k3), win.pay3)}` : ""}(AI本命の勝率が${Math.round(SHIBORI_MIN * 100)}%以上のレースのみ表示)<br><span style="color:var(--dim); font-size:11px;">${past("shibori")}</span></div>` : ""}
</div>`;
}

/* ---------- 展示前 → 展示後の比較(変動の根拠つき) ---------- */
/** 展示(直前)情報が反映されているか */
function hasLiveData(r: Race): boolean {
  return (r.signals?.length ?? 0) > 0 || r.entries.some((e) => e.exDev !== undefined || e.course !== undefined);
}
/** 展示反映の時刻(シグナル生成時刻)。無ければ空 */
function liveTime(r: Race): string {
  return r.signals?.[0]?.time ?? "";
}
function topBy(r: Race, key: "preProb" | "aiProb"): Entry[] {
  return [...r.entries].sort((a, b) => b[key] - a[key]);
}
/** 本命の変化の短い説明(バッジ用) */
function pickChangeLabel(r: Race): string {
  const pre = topBy(r, "preProb")[0];
  const post = topBy(r, "aiProb")[0];
  if (!pre || !post) return "";
  return pre.lane === post.lane ? "本命変わらず" : `本命が${pre.lane}→${post.lane}号艇に変更`;
}

/** スタート展示での進入コース。確定後はcourseが実際の進入で上書きされるため、exCourse→(未確定ならcourse)→保存済みシグナル文の順で復元 */
function exhibitionCourse(r: Race, e: Entry): number | undefined {
  if (e.exCourse !== undefined) return e.exCourse;
  if (r.status !== "verified") return e.course;
  const f = r.signals?.find((s) => s.type === "formation");
  if (f) {
    const m = f.text.match(new RegExp(`${e.lane}号艇→(\\d)コース`));
    return m ? Number(m[1]) : e.lane;
  }
  return e.exTime !== undefined ? e.lane : undefined;
}

function prePostSection(r: Race): string {
  if (!hasLiveData(r)) return "";
  const preOrder = topBy(r, "preProb");
  const postOrder = topBy(r, "aiProb");
  const pre1 = preOrder[0], post1 = postOrder[0];
  const t = liveTime(r);
  const pct = (v: number) => Math.round(v * 100);
  // 展示タイムの順位(速い順)
  const timed = r.entries.filter((e) => e.exTime !== undefined).sort((a, b) => (a.exTime ?? 0) - (b.exTime ?? 0));
  const exRank = (e: Entry) => (e.exTime === undefined ? 0 : timed.findIndex((x) => x.lane === e.lane) + 1);
  const anyCourseChange = r.entries.some((e) => { const c = exhibitionCourse(r, e); return c !== undefined && c !== e.lane; });

  const hasExTime = timed.length > 0;
  const reasonOf = (e: Entry): string => {
    const d = e.aiProb - e.preProb;
    const parts: string[] = [];
    const xc = exhibitionCourse(r, e);
    const moved = xc !== undefined && xc !== e.lane;
    if (moved) parts.push(`展示の進入で${xc}コースへ(枠は${e.lane}号艇)`);
    if (e.exDev !== undefined && e.exTime !== undefined) {
      const rk = exRank(e);
      const desc = e.exDev >= 1.0 ? "と速い" : e.exDev <= -1.0 ? "と遅い" : "";
      parts.push(`展示タイム${e.exTime.toFixed(2)}秒(レース内${rk}位${desc})`);
    }
    const adj = (e.liveNotes ?? []).filter((n) => /プラス|マイナス/.test(n));
    for (const n of e.liveNotes ?? []) parts.push(n);
    if (Math.abs(d) >= 0.02 && !moved && adj.length === 0 && !(e.exDev !== undefined && Math.abs(e.exDev) >= 1.0)) {
      parts.push(d > 0 ? "他艇の展示が振るわず相対的に上昇" : "他艇の展示が良く相対的に低下");
    }
    if (parts.length === 0) return `<span style="color:var(--dim);">${hasExTime ? "大きな変化なし" : "展示タイム公開待ち"}</span>`;
    return parts.map(esc).join("、");
  };

  const rows = [...r.entries].sort((a, b) => a.lane - b.lane).map((e) => {
    const d = pct(e.aiProb) - pct(e.preProb);
    const color = d >= 2 ? "#3ddc97" : d <= -2 ? "#ff8a3d" : "var(--muted)";
    const arrow = d >= 2 ? "▲" : d <= -2 ? "▼" : "→";
    const isPost1 = e.lane === post1.lane;
    return `<tr${isPost1 ? ' style="background:rgba(77,216,255,.06);"' : ""}>
<td style="padding:7px 6px; white-space:nowrap;"><span class="boat boat-${e.lane}" style="width:22px; height:22px; font-size:12px;">${e.lane}</span></td>
<td style="padding:7px 6px; font-size:12.5px; white-space:nowrap;">${esc(e.name)}${isPost1 ? ' <span style="color:var(--cyan); font-size:11px;">◎</span>' : ""}</td>
<td style="padding:7px 6px; text-align:right; color:var(--muted);">${pct(e.preProb)}%</td>
<td style="padding:7px 6px; text-align:right; font-weight:700;">${pct(e.aiProb)}%</td>
<td style="padding:7px 6px; text-align:right; color:${color}; white-space:nowrap;">${arrow} ${d > 0 ? "+" : ""}${d}pt</td>
<td style="padding:7px 6px; font-size:12px; color:#cfdde6; line-height:1.6;">${reasonOf(e)}</td>
</tr>`;
  }).join("");

  const liveApplied = hasExTime || r.entries.some((e) => exhibitionCourse(r, e) !== undefined);
  const headline = pre1.lane === post1.lane
    ? `${liveApplied ? "展示後も" : "現時点でも"}本命は<strong>${post1.lane}号艇・${esc(post1.name)}</strong>で変わらず(AI勝率 ${pct(pre1.preProb)}% → ${pct(post1.aiProb)}%)。`
    : `展示を受けて本命が<strong>${pre1.lane}号艇 → ${post1.lane}号艇・${esc(post1.name)}</strong>に変わりました(${post1.lane}号艇のAI勝率 ${pct(post1.preProb)}% → ${pct(post1.aiProb)}%)。`;
  const pendingNote = hasExTime ? "" : `<p style="color:var(--signal); font-size:12.5px; margin:0 0 8px;">展示タイムはまだ公開されていません。展示タイムは締切の15〜20分前ごろに公開され、公開後5分以内に再計算します。このページを開いたままにしておけば、反映された時点で自動で最新に切り替わります。現在は${r.entries.some((e) => exhibitionCourse(r, e) !== undefined) ? "進入と" : ""}直前オッズのみ反映しています。</p>`;
  const lineTxt = (o: Entry[]) => o.slice(0, 3).map((e) => e.lane).join("-");
  const lineChanged = lineTxt(preOrder) !== lineTxt(postOrder);

  let resultLine = "";
  if (r.status === "verified" && r.result) {
    const w = r.result.finish[0];
    const mark = (e: Entry) => (e.lane === w ? `<span style="color:#3ddc97;">1着</span>` : r.result!.finish.slice(0, 3).includes(e.lane) ? `${r.result!.finish.indexOf(e.lane) + 1}着` : "着外");
    const actualDiff = anyCourseChange && r.entries.every((e) => e.course !== undefined) && r.entries.some((e) => e.course !== exhibitionCourse(r, e));
    resultLine = `<p style="font-size:12.5px; margin:10px 0 0; color:#cfdde6;">結果 ${r.result.finish.join("-")}: 展示前の本命(${pre1.lane}号艇)は${mark(pre1)}、展示後の本命(${post1.lane}号艇)は${mark(post1)}。${actualDiff ? `<br><span style="color:var(--muted);">※本番の進入は展示と異なり、${r.entries.every((e) => e.course === e.lane) ? "枠なり" : [...r.entries].sort((a, b) => (a.course ?? 9) - (b.course ?? 9)).map((e) => e.lane).join("")}でした。</span>` : ""}</p>`;
  }

  return `<section>
<h2>展示前 → 展示後で、予想はどう変わったか</h2>
<div class="card">
${pendingNote}<p style="font-size:13.5px; margin:0 0 6px; line-height:1.8;">${headline}</p>
<p style="color:var(--muted); font-size:12.5px; margin:0 0 10px;">本線(AI評価上位3艇): 展示前 ${lineTxt(preOrder)} → 展示後 <strong style="color:var(--text);">${lineTxt(postOrder)}</strong>${lineChanged ? "" : "(変わらず)"}${t ? ` ・ 展示反映 ${esc(t)}` : ""}</p>
<div style="overflow-x:auto;"><table style="width:100%; border-collapse:collapse; font-size:13px;">
<thead><tr style="color:var(--dim); font-size:11px; text-align:left; border-bottom:1px solid rgba(255,255,255,.12);"><th style="padding:6px;">艇</th><th style="padding:6px;">選手</th><th style="padding:6px; text-align:right;">展示前</th><th style="padding:6px; text-align:right;">展示後</th><th style="padding:6px; text-align:right;">変化</th><th style="padding:6px;">変動の根拠</th></tr></thead>
<tbody>${rows}</tbody></table></div>
${resultLine}
<p style="color:var(--dim); font-size:11.5px; margin:10px 0 0; line-height:1.7;">※数値はAI勝率。展示後の値は、展示航走(本番前の試運転)のタイムをレース内で比べた速さ、スタート展示の進入コース、公式の直前情報にある部品交換・チルト角度・体重の変化で更新しています${anyCourseChange ? "(今回は進入の変化あり)" : ""}。オッズはAI勝率には含めず、「歪み」の判定にのみ使っています。</p>
</div>
</section>`;
}

/** 結果の振り返り文(中立的な事実のみ。保存済みの旧文言は使わずビルド時に生成) */
function neutralRecap(r: Race): string {
  const res = r.result!;
  const parts: string[] = [];
  parts.push(`結果は${res.finish.join("-")}、決まり手は${esc(res.kimarite)}。3連単は¥${res.payout3t.toLocaleString()}(${res.popularity}番人気)。`);
  const winner = r.entries.find((e) => e.lane === res.finish[0]);
  const wName = winner ? `・${esc(winner.name)}` : "";
  if (res.finish[0] === 1 && res.kimarite === "逃げ") {
    parts.push(`1号艇${wName}が逃げ切る決着。`);
  } else if (res.finish[0] === 1) {
    parts.push(`1号艇${wName}が${esc(res.kimarite)}で1着。`);
  } else {
    const lane1pos = res.finish.indexOf(1);
    parts.push(
      `インは${lane1pos >= 0 ? `${lane1pos + 1}着` : "3着以内に入れず"}、${res.finish[0]}号艇${wName}が${esc(res.kimarite)}で制した。`
    );
  }
  if (res.popularity <= 3) parts.push("人気サイドの順当な決着。");
  else if (res.popularity <= 10) parts.push("中穴の決着。");
  else parts.push("波乱の決着となった。");
  return parts.join("");
}

function resultSection(r: Race): string {
  if (r.status !== "verified" || !r.result) return "";
  const res = r.result;
  const order = res.finish
    .map((lane, i) => `<span class="boat boat-${lane}">${lane}</span>${i < res.finish.length - 1 ? `<span class="arrow">→</span>` : ""}`)
    .join("");
  return `<section>
    <h2>レース結果</h2>
    <div class="result-box">
      <h3>RESULT</h3>
      <div class="finish-order">${order}
        <span style="color:var(--muted); font-size:13px; margin-left:8px;">決まり手: ${esc(res.kimarite)}</span>
        <span class="payout" style="margin-left:auto;">3連単 ¥${res.payout3t.toLocaleString()} (${res.popularity}番人気)</span>
      </div>
      <p style="color:#cfdde6; font-size:14.5px;">${neutralRecap(r)}</p>
    </div>
  </section>`;
}

/* ---------- index fragments ---------- */
function statusBadge(r: Race): string {
  const m = STATUS_META[r.status];
  return `<span class="status ${m.cls}">${m.label}</span>`;
}

function raceCardForIndex(r: Race, base: string): string {
  const best = topPick(r);
  const grade = r.grade ? `<span class="grade-badge">${esc(r.grade)}</span> ` : "";
  const foot =
    r.status === "verified" && r.result
      ? `<span style="color:var(--green); font-size:12.5px;">結果・払戻を見る → 3連単 ¥${r.result.payout3t.toLocaleString()}</span>`
      : `<span style="color:var(--signal); font-size:12.5px;">直前分析を見る →</span>`;
  return `<a class="card race-card" href="${base}${racePath(r)}" style="color:var(--text);">
    <div class="head"><span class="venue">${esc(r.venue)} ${r.raceNo}R</span><span class="countdown" data-close="${closeIso(r)}">--:--</span></div>
    <div>${grade}${statusBadge(r)}</div>
    <div class="picks">
      <span style="font-size:12px; color:var(--muted);">◎</span><span class="boat boat-${best.lane}">${best.lane}</span>
      <span style="font-size:13px;">${esc(best.name)}</span>
      <span class="gap ${maxGap(r) >= 0.05 ? "gap-plus" : "gap-flat"}" style="margin-left:auto;">歪み ${(maxGap(r) * 100).toFixed(0)}pt</span>
    </div>
    ${foot}
  </a>`;
}

function nextRacePanel(races: Race[], base: string): string {
  const now = Date.now();
  const candidates = races.filter((r) => r.status !== "verified").sort((a, b) => closeIso(a).localeCompare(closeIso(b)));
  // 締切が未来のレースを優先し、なければ直近のもの
  const next = candidates.find((r) => new Date(closeIso(r)).getTime() > now) ?? candidates[0];
  if (!next) return "";
  const best = topPick(next);
  return `<a class="next-race-panel" href="${base}${racePath(next)}" style="color:var(--text);">
    <div>
      <div class="label">NEXT CLOSE</div>
      <div class="race-name">${esc(next.venue)} ${next.raceNo}R ${esc(next.name)}</div>
      <div style="color:var(--muted); font-size:13px;">締切 ${next.closeTime}・AI本命 ${best.lane}号艇 ${esc(best.name)}・イン逃げ ${next.inEscapeProb}%</div>
    </div>
    <span class="countdown" data-close="${closeIso(next)}">--:--</span>
  </a>`;
}

function signalRaces(races: Race[], base: string): string {
  const lit = races.filter((r) => r.status === "signal").sort((a, b) => maxGap(b) - maxGap(a));
  if (lit.length === 0) return `<p style="color:var(--muted); font-size:13px;">現在シグナル点灯中のレースはありません。展示確定後に更新されます。</p>`;
  return lit.map((r) => raceCardForIndex(r, base)).join("\n");
}

function reviewRaces(races: Race[], base: string): string {
  // 全日付のverifiedから新しい順に(高配当を優先的に上へ)
  const done = races
    .filter((r) => r.status === "verified")
    .sort((a, b) => b.dateISO.localeCompare(a.dateISO) || (b.result?.payout3t ?? 0) - (a.result?.payout3t ?? 0));
  if (done.length === 0)
    return `<p style="color:var(--muted); font-size:13px;">確定した結果はまだありません。レース確定後、結果・払戻が順次ここに蓄積されます。</p>`;
  return done.slice(0, 18).map((r) => raceCardForIndex(r, base)).join("\n");
}

function otherRacesHtml(all: Race[], current: Race, base: string): string {
  const sameDay = all.filter((r) => r.dateISO === current.dateISO);
  if (sameDay.length <= 1) return `<p style="color:var(--muted); font-size:13px;">同日の他レースはありません。</p>`;

  // 同じ場の他レース: レース番号のカードを並べる(現在のレースは強調表示)
  const sameVenue = sameDay
    .filter((r) => r.venueSlug === current.venueSlug)
    .sort((a, b) => a.raceNo - b.raceNo);
  const sameCards = sameVenue
    .map((r) => {
      const isCurrent = r.raceId === current.raceId;
      const label = r.status === "verified" ? "済" : r.closeTime;
      return isCurrent
        ? `<span style="display:inline-block; padding:8px 12px; border-radius:8px; background:var(--cyan); color:#05131c; font-weight:700; font-size:13px;">${r.raceNo}R</span>`
        : `<a href="${base}${racePath(r)}" style="display:inline-block; padding:8px 12px; border-radius:8px; border:1px solid rgba(255,255,255,.14); color:var(--text); font-size:13px;">${r.raceNo}R${heartIf(r)} <span style="color:var(--dim); font-size:11px;">${label}</span></a>`;
    })
    .join("\n");

  // 他の開催場: 場単位のリンクカード(全レースを並べない)
  const byVenue = new Map<string, Race[]>();
  for (const r of sameDay) {
    if (r.venueSlug === current.venueSlug) continue;
    const l = byVenue.get(r.venueSlug) ?? [];
    l.push(r);
    byVenue.set(r.venueSlug, l);
  }
  const now = Date.now();
  const venueCards = [...byVenue.values()]
    .map((list) => {
      const sorted = [...list].sort((a, b) => a.closeTime.localeCompare(b.closeTime));
      const next = sorted.find((r) => new Date(closeIso(r)).getTime() > now && r.status !== "verified");
      const v = sorted[0];
      const note = next ? `次の締切 ${next.raceNo}R ${next.closeTime}` : "全レース終了・結果公開中";
      return { html: `<a class="card race-card" href="${base}races/${v.venueSlug}/${v.dateISO}/" style="color:var(--text);">
        <div class="head"><span class="venue">${esc(v.venue)}</span></div>
        <div style="color:var(--muted); font-size:12.5px;">${note}</div>
      </a>`, done: !next, key: next ? next.closeTime : "99:99" };
    })
    .sort((a, b) => Number(a.done) - Number(b.done) || a.key.localeCompare(b.key))
    .map((x) => x.html)
    .join("\n");

  return `<h3 style="font-size:14px; margin-bottom:10px;">${esc(current.venue)}の全レース</h3>
<div style="display:flex; flex-wrap:wrap; gap:8px; margin-bottom:22px;">${sameCards}</div>
<h3 style="font-size:14px; margin-bottom:10px;">他の開催場</h3>
<div class="grid grid-3">${venueCards}</div>`;
}

/* ---------- 会場特性セクション(予想根拠の明示) ---------- */
interface VenueStat { n: number; inWin: number; inNige: number; manshu: number; paySum: number; kimarite: Map<string, number> }

function collectVenueStats(races: Race[]): Map<string, VenueStat> {
  const map = new Map<string, VenueStat>();
  for (const r of races) {
    if (r.status !== "verified" || !r.result) continue;
    let s = map.get(r.venueSlug);
    if (!s) { s = { n: 0, inWin: 0, inNige: 0, manshu: 0, paySum: 0, kimarite: new Map() }; map.set(r.venueSlug, s); }
    s.n++;
    if (r.result.finish[0] === 1) s.inWin++;
    if (r.result.finish[0] === 1 && r.result.kimarite === "逃げ") s.inNige++;
    if (r.result.payout3t >= 10000) s.manshu++;
    s.paySum += r.result.payout3t;
    s.kimarite.set(r.result.kimarite, (s.kimarite.get(r.result.kimarite) ?? 0) + 1);
  }
  return map;
}

function venueSectionHtml(r: Race, stat: VenueStat | undefined, inEscapeBase: number | undefined, base: string): string {
  const character =
    inEscapeBase === undefined ? "" :
    inEscapeBase >= 60 ? `<strong style="color:var(--cyan);">イン天国</strong>(全国有数のイン水面)` :
    inEscapeBase >= 48 ? `<strong>標準的な水面</strong>` :
    `<strong style="color:var(--signal);">難水面</strong>(インが崩れやすく波乱型)`;
  const baseLine =
    inEscapeBase === undefined ? "" :
    `<p style="font-size:13.5px; color:#cfdde6; margin-bottom:10px;">${esc(r.venue)}はイン基準${inEscapeBase}%(全国平均55%)の${character}。この会場特性がAI評価のコース基準補正に反映されています。</p>`;

  let measured = `<p style="color:var(--muted); font-size:12.5px;">実測データは蓄積中です(確定レースが増えると自動表示)。</p>`;
  if (stat && stat.n >= 5) {
    const pct = (a: number) => Math.round((a / stat.n) * 100);
    const topKim = [...stat.kimarite.entries()].sort((a, b) => b[1] - a[1])[0];
    const cell = (v: string, l: string) =>
      `<div style="min-width:110px;"><div style="font-size:19px; font-weight:900;">${v}</div><div style="color:var(--dim); font-size:11px;">${l}</div></div>`;
    measured = `<div style="display:flex; flex-wrap:wrap; gap:18px;">
      ${cell(`${pct(stat.inWin)}%`, "1号艇1着率(実測)")}
      ${cell(`${pct(stat.inNige)}%`, "イン逃げ率(実測)")}
      ${cell(esc(topKim?.[0] ?? "—"), "最多決まり手")}
      ${cell(`${pct(stat.manshu)}%`, "万舟券率")}
      ${cell(`¥${Math.round(stat.paySum / stat.n).toLocaleString()}`, "3連単平均払戻")}
    </div>
    <p style="color:var(--dim); font-size:11.5px; margin-top:8px;">※当サイトが記録した${esc(r.venue)}の確定${stat.n}レースの集計(毎日自動更新)。</p>`;
  }

  return `<section>
    <h2>${esc(r.venue)}の水面特性 — この予想の前提</h2>
    <div class="card">
      ${baseLine}
      ${measured}
      <p style="font-size:12px; margin-top:10px;"><a href="${base}races/${r.venueSlug}/">${esc(r.venue)}の会場データをもっと見る →</a></p>
    </div>
  </section>`;
}

/* ---------- JSON-LD ---------- */
function breadcrumbJsonLd(r: Race): string {
  return JSON.stringify({
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: [
      { "@type": "ListItem", position: 1, name: "ホーム", item: `${SITE_URL}/` },
      { "@type": "ListItem", position: 2, name: `${r.venue}競艇`, item: `${SITE_URL}/races/${r.venueSlug}/` },
      { "@type": "ListItem", position: 3, name: dateLabel(r.dateISO), item: `${SITE_URL}/races/${r.venueSlug}/${r.dateISO}/` },
      { "@type": "ListItem", position: 4, name: `第${r.raceNo}R`, item: `${SITE_URL}/${racePath(r)}` },
    ],
  });
}

/** 会場→都道府県(構造化データのaddress用) */
const VENUE_PREF: Record<string, string> = {
  桐生: "群馬県", 戸田: "埼玉県", 江戸川: "東京都", 平和島: "東京都", 多摩川: "東京都",
  浜名湖: "静岡県", 蒲郡: "愛知県", 常滑: "愛知県", 津: "三重県", 三国: "福井県",
  びわこ: "滋賀県", 住之江: "大阪府", 尼崎: "兵庫県", 鳴門: "徳島県", 丸亀: "香川県",
  児島: "岡山県", 宮島: "広島県", 徳山: "山口県", 下関: "山口県", 若松: "福岡県",
  芦屋: "福岡県", 福岡: "福岡県", 唐津: "佐賀県", 大村: "長崎県",
};

function sportsEventJsonLd(r: Race): string {
  const start = closeIso(r);
  // レースは締切の約5分後に発走し数分で終了するため、終了は締切+15分とする
  const end = new Date(new Date(start).getTime() + 15 * 60000).toISOString();
  const event = {
    "@context": "https://schema.org",
    "@type": "SportsEvent",
    "@id": `${SITE_URL}/${racePath(r)}#event`,
    name: `${r.venue} 第${r.raceNo}R ${r.name}`,
    description: `${r.venue}競艇(ボートレース${r.venue})第${r.raceNo}R「${r.name}」。締切予定${r.closeTime}。AI直前予想とレース結果・払戻を掲載。`,
    sport: "Motorboat racing",
    startDate: start,
    endDate: end,
    eventStatus: "https://schema.org/EventScheduled",
    image: `${SITE_URL}/assets/og-image.png`,
    location: {
      "@type": "Place",
      name: `ボートレース${r.venue}`,
      address: {
        "@type": "PostalAddress",
        ...(VENUE_PREF[r.venue] ? { addressRegion: VENUE_PREF[r.venue] } : {}),
        addressCountry: "JP",
      },
    },
    organizer: { "@type": "Organization", name: `ボートレース${r.venue}`, url: `${SITE_URL}/races/${r.venueSlug}/` },
    performer: r.entries.map((e) => ({ "@type": "Person", name: e.name })),
  };
  // 鮮度シグナル: dateModified=実際にデータが変わった時刻 / lastReviewed=公式情報を最後に確認した時刻(5分ごと)
  const page = {
    "@context": "https://schema.org",
    "@type": "WebPage",
    url: `${SITE_URL}/${racePath(r)}`,
    name: `${r.venue}競艇 ${r.raceNo}R ${r.status === "verified" ? "結果・払戻" : "直前予想"}(${dateLabel(r.dateISO)})`,
    datePublished: `${r.dateISO}T00:00:00+09:00`,
    dateModified: r.updatedAt,
    lastReviewed: BUILD_ISO,
    inLanguage: "ja",
    isPartOf: { "@type": "WebSite", name: "競艇チョクゼン", url: SITE_URL },
    // 同じイベントを入れ子で重複定義すると「location等が無い不完全なEvent」と判定されるため、@idで参照する
    about: { "@id": `${SITE_URL}/${racePath(r)}#event` },
    publisher: { "@type": "Organization", name: "競艇チョクゼン", url: SITE_URL },
  };
  return JSON.stringify([event, page, raceFaqLd(r)]);
}

/* ---------- page builders ---------- */
/** 保存済みデータの文言補正: 展示タイムが未公開なのに「展示反映」と書かれた旧文言を、事実どおりに直す */
function liveTextFix(r: Race, text: string): string {
  if (r.status !== "signal" || r.entries.some((e) => e.exTime !== undefined) || r.entries.some((e) => e.course !== undefined && e.course !== e.lane)) return text;
  return text
    .replace(/^直前最終評価: /, "直前評価(展示タイム公開待ち): ")
    .replace("展示反映後AI勝率", "現時点のAI勝率")
    .replace(/^事前(\d+)%から展示反映で(\d+)%に更新。.*$/, (_m, _a, b) => `展示タイム公開前のため、現在は事前評価ベースの${b}%です(展示公開後5分以内に更新)。`)
    .replace("展示ST・展示タイムを反映した展開確率です。", "展示タイム公開前のため、事前評価ベースの展開確率です(展示公開後に更新)。");
}

function verdictTitle(r: Race): string {
  const status = r.status;
  if (status === "pre") return "事前評価（展示前・確定前の暫定）";
  if (status === "signal") {
    return r.entries.some((e) => e.exTime !== undefined)
      ? "直前最終結論（展示反映済み）"
      : "直前評価（直前オッズ反映・展示タイム公開待ち）";
  }
  return "このレースの結論はこうだった";
}

/** ビルド(=公式情報の最終確認)時刻。全ページ共通 */
const BUILD_ISO = new Date().toISOString();
const hmJst = (iso: string) => new Date(iso).toLocaleTimeString("ja-JP", { timeZone: "Asia/Tokyo", hour: "2-digit", minute: "2-digit" });
const dateJst = (iso: string) => new Date(new Date(iso).getTime() + 9 * 3600 * 1000).toISOString().slice(0, 10);

/** 鮮度バッジの文言とクラス(サーバー生成。表示時刻は実際のデータ更新時刻とビルド時刻) */
function freshness(r: Race): { cls: string; text: string } {
  const upd = dateJst(r.updatedAt) === dateJst(BUILD_ISO) ? hmJst(r.updatedAt) : `${dateLabel(dateJst(r.updatedAt))} ${hmJst(r.updatedAt)}`;
  if (r.status === "verified") return { cls: "done", text: `結果確定 <strong>${upd}</strong> ・ このページの更新は完了しています` };
  const closed = new Date(closeIso(r)).getTime() <= Date.now();
  if (closed) return { cls: "", text: `締切済み ・ 結果は確定後に自動反映 ・ 最終確認 ${hmJst(BUILD_ISO)}` };
  const kind = r.status === "signal" ? "直前情報" : "事前評価";
  return { cls: "live", text: `${kind} <strong>${upd}</strong> 更新 ・ 最終確認 ${hmJst(BUILD_ISO)} ・ 5分ごとに自動更新` };
}

/**
 * このレースの要点(AI検索・ChatGPTに引用されやすい1段落)。
 * 「いつ時点の・どのレースの・何という結論か」を数字つきの平文で冒頭に置く。
 */
function raceSummary(r: Race): { lead: string; body: string; plain: string } {
  const pct = (v: number) => Math.round(v * 100);
  const post = topBy(r, "aiProb");
  const pre = topBy(r, "preProb");
  const [a, b, c] = post;
  const line = post.slice(0, 3).map((e) => e.lane).join("-");
  const when = `${dateLabel(r.dateISO)} ${r.venue}${r.raceNo}R`;
  const upd = hmJst(r.updatedAt);
  const hasEx = r.entries.some((e) => e.exTime !== undefined);
  const scr = r.entries.filter((e) => e.scratched);
  const scrNote = scr.length > 0 ? `${scr.map((e) => `${e.lane}号艇・${e.name}`).join("、")}は欠場のため、残り${r.entries.length - scr.length}艇で計算しています。` : "";
  let lead: string, body: string;
  if (r.status === "verified" && r.result) {
    const res = r.result;
    const pos = res.finish.indexOf(a.lane);
    lead = `${when}の結果`;
    body = `結果は${res.finish.join("-")}(決まり手:${res.kimarite})、3連単の払戻は${res.payout3t.toLocaleString()}円(${res.popularity}番人気)。締切時点のAI本命は${a.lane}号艇・${a.name}(AI勝率${pct(a.aiProb)}%)で、${pos >= 0 ? `${pos + 1}着` : "4着以下"}でした。`;
  } else if (r.status === "signal" && hasEx) {
    const fastest = [...r.entries].filter((e) => e.exTime !== undefined).sort((x, y) => (x.exTime ?? 9) - (y.exTime ?? 9))[0];
    const changed = pre[0].lane !== a.lane;
    lead = `${when}の直前予想(展示反映済み・${upd}更新)`;
    body = `${scrNote}展示航走を反映したAIの本命は${a.lane}号艇・${a.name}(AI勝率${pct(a.aiProb)}%)、対抗は${b.lane}号艇・${b.name}(${pct(b.aiProb)}%)。本線は3連単${line}、イン逃げ確率は${r.inEscapeProb}%。${changed ? `展示前の本命${pre[0].lane}号艇から変わりました。` : "展示前から本命は変わっていません。"}${fastest ? `展示タイム1位は${fastest.lane}号艇(${fastest.exTime!.toFixed(2)}秒)。` : ""}締切は${r.closeTime}です。`;
  } else {
    lead = `${when}の直前予想(展示前・${upd}時点)`;
    body = `${scrNote}現時点のAIの本命は${a.lane}号艇・${a.name}(AI勝率${pct(a.aiProb)}%)、対抗は${b.lane}号艇・${b.name}(${pct(b.aiProb)}%)、3番手は${c.lane}号艇。本線は3連単${line}、イン逃げ確率は${r.inEscapeProb}%。締切${r.closeTime}の15〜20分前に展示航走が公開され、その5分以内に予想を更新します。`;
  }
  return { lead, body, plain: `${lead}: ${body}` };
}

function answerBox(r: Race): string {
  const s = raceSummary(r);
  return `<div class="answer-box speakable-summary" style="margin:12px 0 4px; padding:12px 14px; border-left:3px solid var(--cyan); background:rgba(77,216,255,.06); border-radius:0 10px 10px 0; font-size:14px; line-height:1.8;"><strong>${esc(s.lead)}</strong><br>${esc(s.body)}</div>`;
}

/** レースページのFAQ(AI検索向けに、よく聞かれる質問と答えを機械可読で) */
function raceFaqLd(r: Race): object {
  const pct = (v: number) => Math.round(v * 100);
  const [a, b] = topBy(r, "aiProb");
  const name = `${r.venue}競艇${r.raceNo}R(${dateLabel(r.dateISO)})`;
  const qa: [string, string][] = [
    [`${name}のAI予想の本命は?`, `${r.status === "verified" ? "締切時点" : `${hmJst(r.updatedAt)}時点(${r.entries.some((e) => e.exTime !== undefined) ? "展示反映済み" : "展示前"})`}のAI本命は${a.lane}号艇・${a.name}(AI勝率${pct(a.aiProb)}%)、対抗は${b.lane}号艇・${b.name}(${pct(b.aiProb)}%)です。本線は3連単${topBy(r, "aiProb").slice(0, 3).map((e) => e.lane).join("-")}。`],
    [`${name}のイン逃げ確率は?`, `${r.inEscapeProb}%です(展示前の事前評価は${r.inEscapeProbPre}%)。`],
  ];
  if (r.status === "verified" && r.result) {
    qa.push([`${name}の結果と払戻は?`, `${r.result.finish.join("-")}(${r.result.kimarite})、3連単${r.result.payout3t.toLocaleString()}円(${r.result.popularity}番人気)でした。`]);
  } else {
    qa.push([`${name}の締切と予想の更新時刻は?`, `締切は${r.closeTime}です。予想は5分ごとに自動更新され、展示航走の公開(締切の15〜20分前ごろ)から5分以内に展示を反映した最終予想に切り替わります。`]);
  }
  return {
    "@context": "https://schema.org",
    "@type": "FAQPage",
    mainEntity: qa.map(([q, ans]) => ({ "@type": "Question", name: q, acceptedAnswer: { "@type": "Answer", text: ans } })),
  };
}

async function buildRacePage(template: string, r: Race, all: Race[], vStats: Map<string, VenueStat>): Promise<void> {
  const base = baseFor(4);
  const m = STATUS_META[r.status];
  const inDelta = r.inEscapeProb - r.inEscapeProbPre;
  const fr = freshness(r);
  const title =
    r.status === "verified"
      ? `${r.venue}競艇 ${r.raceNo}R 結果・払戻 ${dateLabel(r.dateISO)}｜競艇チョクゼン`
      : `${r.venue}競艇 ${r.raceNo}R 直前予想【締切15分前に最終更新】${dateLabel(r.dateISO)}｜競艇チョクゼン`;
  // 検索結果・AI検索のスニペットにそのまま結論が出るよう、要点(日時・本命・本線/結果)を先頭に置く
  const metaDesc = (() => {
    const s = raceSummary(r);
    const head = `${s.lead}。${s.body}`;
    return head.length > 150 ? head.slice(0, 148) + "…" : head;
  })();

  const html = fill(template, {
    FRESH_CLASS: fr.cls,
    FRESH_TEXT: fr.text,
    CHECKED_ISO: BUILD_ISO,
    STATUS_RAW: r.status,
    RACE_ID: esc(r.raceId),
    UPD_ISO: esc(r.updatedAt),
    HAS_EX: r.entries.some((e) => e.exTime !== undefined) ? "1" : "0",
    BASE: base,
    SITE_URL,
    GA_SNIPPET: gaSnippet(),
    TITLE: esc(title),
    META_DESC: esc(metaDesc),
    CANONICAL: `${SITE_URL}/${racePath(r)}`,
    OG_TAGS: ogTags(title, metaDesc, racePath(r)),
    VENUE: esc(r.venue),
    VENUE_SLUG: r.venueSlug,
    DATE_ISO: r.dateISO,
    DATE_LABEL: dateLabel(r.dateISO),
    RACE_NO: String(r.raceNo),
    RACE_NAME: esc(r.name),
    GRADE_BADGE: (r.grade ? `<span class="grade-badge">${esc(r.grade)}</span>` : "") + (femaleCount(r) > 0 ? ` <span class="fem-badge">💛 女子選手${femaleCount(r)}名</span>` : ""),
    STATUS_CLASS: m.cls,
    STATUS_LABEL: m.label,
    TIME_LABEL: `締切 ${r.closeTime}`,
    WIND: esc(`${r.windDir}${r.windSpeed}m`),
    WAVE: `${r.wave}cm`,
    CLOSE_ISO: closeIso(r),
    VERDICT_TITLE: verdictTitle(r),
    VERDICT_TEXT: esc(liveTextFix(r, r.verdict)),
    RESULT_SECTION: resultSection(r),
    IN_ESCAPE: String(r.inEscapeProb),
    IN_DELTA_CLASS: inDelta > 0 ? "up" : inDelta < 0 ? "down" : "",
    IN_DELTA_LABEL:
      inDelta === 0
        ? `事前と同じ (${r.inEscapeProbPre}%)`
        : `事前 ${r.inEscapeProbPre}% → ${inDelta > 0 ? "+" : ""}${inDelta}pt`,
    IN_NOTE: esc(liveTextFix(r, r.inNote)) + windNote(r),
    SIGNAL_FEED: signalFeed(r),
    BET_SECTION: betSuggestion(r) + prePostSection(r),
    VENUE_SECTION: venueSectionHtml(r, vStats.get(r.venueSlug), venueBySlug.get(r.venueSlug)?.inEscapeBase, base),
    KIMARITE_BAR: kimariteBar(r),
    KIMARITE_NOTE: esc(liveTextFix(r, r.kimariteNote)),
    ENTRIES_ROWS: entriesRows(r, base),
    AVATAR_LEGEND: avatarLegend(),
    OTHER_RACES_HTML: otherRacesHtml(all, r, base),
    UPDATED_AT: new Date(r.updatedAt).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" }),
    MODEL_VERSION: esc(r.modelVersion),
    BREADCRUMB_JSONLD: breadcrumbJsonLd(r),
    SPORTSEVENT_JSONLD: sportsEventJsonLd(r),
    ANSWER_BOX: answerBox(r),
  });

  const dir = path.join(DIST, racePath(r));
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "index.html"), html, "utf-8");
}

/** OGP/Twitterカードのメタタグ */
function ogTags(title: string, desc: string, urlPath: string): string {
  return `<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(desc)}">
<meta property="og:type" content="article">
<meta property="og:url" content="${SITE_URL}/${urlPath}">
<meta property="og:image" content="${SITE_URL}/assets/og-image.png">
<meta property="og:site_name" content="競艇チョクゼン">
<meta name="twitter:card" content="summary_large_image">`;
}

/** 実コンテンツ用のページシェル(canonical・meta description・パンくず付き) */
function articlePage(opts: {
  title: string;
  metaDesc: string;
  path: string;        // 例 "racers/4444/" (末尾スラッシュ)
  base: string;
  crumbs: [string, string?][]; // [ラベル, href?]
  bodyHtml: string;
  jsonLd?: object[];   // 追加の構造化データ(Article/FAQ等)
}): string {
  const crumbHtml = opts.crumbs
    .map(([label, href]) => (href ? `<a href="${href}">${esc(label)}</a>` : esc(label)))
    .join(`<span class="sep">›</span>`);
  // パンくずの構造化データ(相対hrefを絶対URLへ変換)
  const toAbs = (href?: string) =>
    href === undefined ? `${SITE_URL}/${opts.path}` : `${SITE_URL}/${href.startsWith(opts.base) ? href.slice(opts.base.length) : href}`;
  const breadcrumbLd = {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: opts.crumbs.map(([label, href], i) => ({
      "@type": "ListItem",
      position: i + 1,
      name: label,
      item: toAbs(href),
    })),
  };
  const ldScripts = [breadcrumbLd, ...(opts.jsonLd ?? [])]
    .map((o) => `<script type="application/ld+json">${JSON.stringify(o)}</script>`)
    .join("\n");
  return `<!DOCTYPE html><html lang="ja"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${esc(opts.title)}</title>
<meta name="description" content="${esc(opts.metaDesc)}">
<link rel="canonical" href="${SITE_URL}/${opts.path}">
${ogTags(opts.title, opts.metaDesc, opts.path)}
${ldScripts}
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@500;700&family=Zen+Kaku+Gothic+New:wght@400;500;700;900&display=swap" rel="stylesheet">
<link rel="icon" href="${opts.base}assets/favicon.ico" sizes="48x48">
<link rel="icon" type="image/png" sizes="512x512" href="${opts.base}assets/favicon-512.png">
<link rel="apple-touch-icon" href="${opts.base}assets/apple-touch-icon.png">
<link rel="manifest" href="/manifest.webmanifest">
<meta name="theme-color" content="#050b12">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="チョクゼン">
<link rel="stylesheet" href="${opts.base}assets/styles.css?v=20261210">
${gaSnippet()}</head><body>
<header class="site"><div class="wrap"><a class="logo" href="${opts.base}" title="競艇チョクゼン">競艇<span class="num">チョクゼン</span></a>
<nav class="global"><a href="${opts.base}guide/kanzen-guide/">予想ガイド</a><a href="${opts.base}stats/">データ</a><a href="${opts.base}results/">結果まとめ</a><a href="${opts.base}racers/">選手</a><a href="${opts.base}guide/">用語</a></nav></div></header>
<main class="wrap article">
<nav class="breadcrumb" aria-label="パンくずリスト">${crumbHtml}</nav>
${opts.bodyHtml}
<div class="age-note"><strong>20歳未満の方は舟券を購入できません。</strong>分析情報は的中を保証するものではありません。無理のない金額で計画的にお楽しみください。</div>
</main>
<footer class="site"><div class="wrap"><div class="legal"><p>【免責事項】当サイトの分析情報は的中を保証するものではありません。当サイトはBOATRACE公式とは無関係の非公式メディアです。</p><p>© 2026 競艇チョクゼン ｜ <a href="https://blog.with2.net/link/?id=2141472" rel="nofollow" target="_blank" style="color:var(--dim);">人気ブログランキング</a> ｜ <a href="${opts.base}feedback/" data-feedback-open="footer" style="color:var(--dim);">ご意見箱</a></p></div></div></footer>
<script defer src="${opts.base}assets/home.js?v=20261022"></script>
<script defer src="${opts.base}assets/fav.js?v=20261031"></script>
<script defer src="${opts.base}assets/feedback.js?v=20261031"></script>
</body></html>`;
}

/* ---------- 選手集計(A1) ---------- */
interface RacerAppearance {
  race: Race;
  entry: Entry;
  pos?: number; // 1-3=確定着(上位3着のみ判明) / undefined=未確定or圏外
  isAiPick: boolean;
}
interface RacerAgg {
  regNo: string;
  name: string;
  racerClass: string;
  natWinRate: number;
  appearances: RacerAppearance[];
  starts: number;   // 結果確定済みの出走数
  wins: number;
  seconds: number;
  thirds: number;
  aiPicks: number;      // AI本命に指名された回数(確定分)
  aiPickTop2: number;   // うち2着以内
}

/** トップの実績の帯(数字は毎ビルドで自動集計。公開した予想=結果確定済みレース数を100単位で切り捨て) */
function trustStrip(races: Race[]): string {
  const published = Math.floor(races.filter((r) => r.status === "verified" && r.result).length / 100) * 100;
  const racers = new Set(races.flatMap((r) => r.entries.map((e) => e.regNo).filter(Boolean))).size;
  const items = ["全24場・毎日全レース", "5分ごとに更新", `公開した予想 ${published.toLocaleString()}レース`, `選手${racers.toLocaleString()}人分のデータ`];
  return `<p class="trust-strip" style="margin:8px 0 0; display:flex; flex-wrap:wrap; gap:4px 0; font-size:12.5px; font-weight:700; color:var(--text);">${items.map((x, i) => `<span style="white-space:nowrap;">${i > 0 ? '<span style="color:var(--dim); font-weight:400; margin:0 8px;">｜</span>' : ""}${x}</span>`).join("")}</p>`;
}

function collectRacers(races: Race[]): Map<string, RacerAgg> {
  const map = new Map<string, RacerAgg>();
  const sorted = [...races].sort((a, b) => a.dateISO.localeCompare(b.dateISO));
  for (const r of sorted) {
    const best = topPick(r);
    for (const e of r.entries) {
      if (!e.regNo) continue;
      let agg = map.get(e.regNo);
      if (!agg) {
        agg = { regNo: e.regNo, name: e.name, racerClass: e.racerClass, natWinRate: e.natWinRate,
          appearances: [], starts: 0, wins: 0, seconds: 0, thirds: 0, aiPicks: 0, aiPickTop2: 0 };
        map.set(e.regNo, agg);
      }
      // プロフィールは最新の出走で更新
      agg.name = e.name;
      agg.racerClass = e.racerClass;
      agg.natWinRate = e.natWinRate;

      const verified = r.status === "verified" && !!r.result;
      const idx = verified ? r.result!.finish.indexOf(e.lane) : -1;
      const pos = verified && idx >= 0 ? idx + 1 : undefined;
      const isAiPick = best.lane === e.lane;
      agg.appearances.push({ race: r, entry: e, pos, isAiPick });
      if (verified) {
        agg.starts++;
        if (pos === 1) agg.wins++;
        if (pos === 2) agg.seconds++;
        if (pos === 3) agg.thirds++;
        if (isAiPick) {
          agg.aiPicks++;
          if (pos === 1 || pos === 2) agg.aiPickTop2++;
        }
      }
    }
  }
  return map;
}

/** 選手アバター(級別カラー+名前の頭文字)。公式写真は著作物のため使わない */
const CLASS_COLOR: Record<string, string> = { A1: "#e8b04b", A2: "#b8c4cf", B1: "#4dd8ff", B2: "#7a8a96" };
function racerAvatar(name: string, racerClass: string, size = 64): string {
  const color = CLASS_COLOR[racerClass] ?? "#4dd8ff";
  const initial = esc(name.slice(0, 1));
  return `<span style="display:inline-flex; align-items:center; justify-content:center; width:${size}px; height:${size}px; border-radius:50%; background:linear-gradient(145deg, ${color}33, ${color}18); border:2px solid ${color}; color:${color}; font-size:${Math.round(size * 0.45)}px; font-weight:900; flex-shrink:0;">${initial}</span>`;
}

/** アイコン色の凡例(控えめな小さい表示) */
function avatarLegend(): string {
  const dot = (c: string, label: string) =>
    `<span style="display:inline-flex; align-items:center; gap:4px; margin-right:10px; white-space:nowrap;"><span style="width:9px; height:9px; border-radius:50%; border:2px solid ${c}; display:inline-block;"></span>${label}</span>`;
  return `<p style="color:var(--dim); font-size:11px; margin-top:6px;">選手アイコンの色=級別: ${dot("#e8b04b", "A1")}${dot("#b8c4cf", "A2")}${dot("#4dd8ff", "B1")}${dot("#7a8a96", "B2")}</p>`;
}

function racerPageHtml(agg: RacerAgg, hist?: HistoryAgg["racers"][string], histPeriod?: string): string {
  const base = baseFor(2);
  const top3Rate = agg.starts > 0 ? Math.round(((agg.wins + agg.seconds + agg.thirds) / agg.starts) * 100) : 0;

  // 過去分バックフィル集計による実測セクション+Q&A(30走以上で表示)
  const hp = (a: number, b: number) => (b > 0 ? ((100 * a) / b).toFixed(1) : "0.0");
  let histSection = "";
  let histFaq: { q: string; a: string }[] = [];
  if (hist && hist.starts >= 30 && histPeriod) {
    const courseRows = hist.byCourse
      .map((c, i) => ({ course: i + 1, starts: c[0], wins: c[1], top2: c[2] }))
      .filter((c) => c.starts > 0);
    const best = [...courseRows].filter((c) => c.starts >= 5).sort((a, b) => b.wins / b.starts - a.wins / a.starts)[0];
    const avgSt = hist.stCnt >= 10 ? (hist.stSum / hist.stCnt).toFixed(3) : null;
    const tbl = courseRows
      .map((c) => `<tr><td><span class="boat boat-${c.course}">${c.course}</span></td><td>${c.starts}</td><td>${hp(c.wins, c.starts)}%</td><td>${hp(c.top2, c.starts)}%</td></tr>`)
      .join("\n");
    histSection = `<section><h2>実測データ(${histPeriod}・${hist.starts}走)</h2><div class="card">
<p style="margin-bottom:10px;">1着率 <strong>${hp(hist.wins, hist.starts)}%</strong> / 2連対率 <strong>${hp(hist.top2, hist.starts)}%</strong> / 3連対率 ${hp(hist.top3, hist.starts)}%${avgSt ? ` / 平均ST <strong>${avgSt}</strong>` : ""}${hist.f > 0 ? ` / F${hist.f}本` : ""}</p>
<div class="table-scroll"><table class="entries"><thead><tr><th>進入コース</th><th>出走</th><th>1着率</th><th>2連対率</th></tr></thead><tbody>${tbl}</tbody></table></div>
<p style="color:var(--dim); font-size:12px; margin-top:8px;">公式配布の競走成績から自動集計した実測値(実際の進入コース基準)。</p></div></section>`;
    histFaq = [
      { q: `${agg.name}選手の勝率は?`, a: `競艇チョクゼンの実測集計(${histPeriod}・${hist.starts}走)では、1着率${hp(hist.wins, hist.starts)}%・2連対率${hp(hist.top2, hist.starts)}%です。` },
      ...(best ? [{ q: `${agg.name}選手の得意コースは?`, a: `同集計では${best.course}コースが最も高く、1着率${hp(best.wins, best.starts)}%(${best.starts}走)です。` }] : []),
      ...(avgSt ? [{ q: `${agg.name}選手のスタート(ST)は速い?`, a: `平均STは${avgSt}(${hist.stCnt}計測)です。全国的にはおおむね0.15前後が平均とされます。${hist.f > 0 ? `期間中のフライングは${hist.f}本。` : "期間中のフライングはありません。"}` }] : []),
    ];
  }
  const histFaqHtml = histFaq.length > 0
    ? `<section><h2>よくある質問</h2>${histFaq.map((x) => `<h3 style="font-size:14.5px; margin:14px 0 6px;">${esc(x.q)}</h3><p style="color:var(--muted);">${esc(x.a)}</p>`).join("\n")}</section>`
    : "";
  const rows = [...agg.appearances]
    .sort((a, b) => b.race.dateISO.localeCompare(a.race.dateISO) || b.race.raceNo - a.race.raceNo)
    .slice(0, 60)
    .map((a) => {
      const r = a.race;
      const resLabel =
        r.status === "verified" && r.result
          ? a.pos
            ? `${a.pos}着`
            : "4着以下"
          : "予定/未確定";
      return `<tr><td>${dateLabel(r.dateISO)}</td><td>${esc(r.venue)}</td><td>${r.raceNo}R</td>
        <td><span class="boat boat-${a.entry.lane}">${a.entry.lane}</span></td>
        <td>${pct(a.entry.preProb)}${a.isAiPick ? " ◎" : ""}</td>
        <td>${resLabel}</td>
        <td><a href="${base}${racePath(r)}">${r.status === "verified" ? "結果" : "直前分析"}</a></td></tr>`;
    })
    .join("\n");
  const aiNote =
    agg.aiPicks > 0
      ? `当サイトのAIが本命(◎)に指名したのは${agg.aiPicks}回、うち2着以内${agg.aiPickTop2}回。`
      : `当サイトのAI本命への指名はまだありません。`;
  const body = `
<div style="display:flex; align-items:center; gap:18px; margin-bottom:6px;">
  ${racerAvatar(agg.name, agg.racerClass, 72)}
  <div>
    <h1 style="margin:0;">${esc(agg.name)}(登番${agg.regNo})の成績・出走予定・AI評価</h1>
    <p style="color:var(--muted); margin:6px 0 0;">級別 <span style="color:${CLASS_COLOR[agg.racerClass] ?? "var(--cyan)"}; font-weight:700;">${esc(agg.racerClass)}</span>・全国勝率 ${agg.natWinRate.toFixed(2)}。当サイトのアーカイブ(公式配布データ)に基づく記録です。</p>
    ${avatarLegend()}
  </div>
</div>
<section><h2>当サイト集計の成績</h2><div class="card">
<p>結果確定済み ${agg.starts}走: <strong>1着${agg.wins}回・2着${agg.seconds}回・3着${agg.thirds}回</strong>(3連対率${top3Rate}%)。${aiNote}</p>
<p style="color:var(--dim); font-size:12px;">※当サイトが記録を開始した2026年7月以降の出走のみを集計した参考値です。通算成績は公式をご確認ください。</p>
</div></section>
${histSection}
<section><h2>出走履歴と結果</h2><div class="table-scroll"><table class="entries">
<thead><tr><th>日付</th><th>場</th><th>R</th><th>枠</th><th>AI事前勝率</th><th>結果</th><th>分析</th></tr></thead>
<tbody>${rows}</tbody></table></div></section>
${histFaqHtml}`;
  return articlePage({
    title: `${agg.name}(登番${agg.regNo})の成績・勝率・得意コース｜競艇チョクゼン`,
    metaDesc: hist && hist.starts >= 30
      ? `ボートレーサー${agg.name}(登番${agg.regNo}・${agg.racerClass})の勝率・コース別成績・平均ST・出走予定。実測${hist.starts}走で1着率${hp(hist.wins, hist.starts)}%(競艇チョクゼン自動集計)。`
      : `ボートレーサー${agg.name}(登番${agg.regNo}・${agg.racerClass})の出走予定・直近成績・AI事前評価と結果記録。1着${agg.wins}回/3連対率${top3Rate}%(当サイト集計)。`,
    path: `racers/${agg.regNo}/`,
    base,
    crumbs: [["ホーム", base], ["選手一覧", `${base}racers/`], [`${agg.name}`]],
    jsonLd: histFaq.length > 0
      ? [{
          "@context": "https://schema.org",
          "@type": "FAQPage",
          mainEntity: histFaq.map((x) => ({ "@type": "Question", name: x.q, acceptedAnswer: { "@type": "Answer", text: x.a } })),
        }]
      : undefined,
    bodyHtml: body,
  });
}

/* ---------- 日次結果まとめ(A2) ---------- */
function dailyPageHtml(dateISO: string, dayRaces: Race[]): string {
  const base = baseFor(2);
  const done = dayRaces.filter((r) => r.status === "verified" && r.result);
  const byPayout = [...done].sort((a, b) => (b.result!.payout3t ?? 0) - (a.result!.payout3t ?? 0));
  const manshu = byPayout.filter((r) => r.result!.payout3t >= 10000);
  const inLose = done.filter((r) => r.result!.finish[0] !== 1);
  const kimarite = new Map<string, number>();
  for (const r of done) kimarite.set(r.result!.kimarite, (kimarite.get(r.result!.kimarite) ?? 0) + 1);

  const rowOf = (r: Race) => `<tr><td>${esc(r.venue)}</td><td>${r.raceNo}R</td>
    <td>${r.result!.finish.join("-")}</td><td>${esc(r.result!.kimarite)}</td>
    <td>¥${r.result!.payout3t.toLocaleString()}</td><td>${r.result!.popularity}番人気</td>
    <td><a href="${base}${racePath(r)}">結果詳細</a></td></tr>`;

  const table = (rs: Race[]) => `<div class="table-scroll"><table class="entries">
<thead><tr><th>場</th><th>R</th><th>3連単</th><th>決まり手</th><th>払戻</th><th>人気</th><th>詳細</th></tr></thead>
<tbody>${rs.map(rowOf).join("\n")}</tbody></table></div>`;

  const kimariteHtml = [...kimarite.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([k, n]) => `${esc(k)} ${n}回`)
    .join(" / ");

  const body = `
<h1>${dateLabel(dateISO)}の競艇 結果まとめ — 高配当・万舟・イン逃げ崩れ</h1>
<p style="color:var(--muted);">確定${done.length}レースの結果・払戻を自動集計しています。</p>
<section><h2>高配当ランキング TOP5</h2>${table(byPayout.slice(0, 5))}</section>
<section><h2>万舟券(3連単1万円以上) — ${manshu.length}本</h2>${manshu.length ? table(manshu) : `<p style="color:var(--muted);">この日の万舟券はありませんでした。</p>`}</section>
<section><h2>イン逃げ崩れ — ${inLose.length}レース</h2>${inLose.length ? table(inLose.slice(0, 20)) : `<p style="color:var(--muted);">この日はインが崩れたレースはありませんでした。</p>`}</section>
<section><h2>決まり手の内訳</h2><div class="card"><p>${kimariteHtml || "—"}</p></div></section>
<section><h2>全レース結果</h2>${table(done)}</section>`;
  return articlePage({
    title: `${dateLabel(dateISO)}の競艇結果まとめ｜高配当・万舟・イン逃げ崩れ一覧｜競艇チョクゼン`,
    metaDesc: `${dateLabel(dateISO)}の競艇(ボートレース)全場の結果・払戻まとめ。高配当ランキング、万舟券${manshu.length}本、イン逃げ崩れ${inLose.length}レース、決まり手内訳を自動集計。`,
    path: `results/${dateISO}/`,
    base,
    crumbs: [["ホーム", base], ["結果まとめ", `${base}results/`], [dateLabel(dateISO)]],
    bodyHtml: body,
  });
}

/* ---------- 会場実測データ(A3) ---------- */
/** 過去分バックフィル集計による会場の長期実測セクション(データ未蓄積なら空文字) */
function venueHistoryHtml(history: HistoryAgg | null, slug: string, base: string): string {
  if (!history) return "";
  const jcd = VENUES.find((v) => v.slug === slug)?.jcd;
  if (!jcd) return "";
  const v = history.venues[jcd];
  if (!v || v.races < 100) return "";
  const p = (a: number, b: number) => (b > 0 ? (100 * a / b).toFixed(1) : "—");
  const kimTop = Object.entries(v.kimarite).sort((a, b) => b[1] - a[1]).slice(0, 3)
    .map(([k, n]) => `${k} ${(100 * n / Math.max(1, v.races)).toFixed(1)}%`).join(" / ");
  const cell = (label: string, val: string) => `<div style="flex:1; min-width:120px;"><div style="color:var(--dim); font-size:11px;">${label}</div><div style="font-size:16px; font-weight:700;">${val}</div></div>`;
  return `<section><h2>長期実測データ(過去${history.races.toLocaleString()}レース集計中)</h2>
<div class="card"><div style="display:flex; flex-wrap:wrap; gap:14px;">
${cell("集計レース", v.races.toLocaleString())}
${cell("イン1着率(実測)", `${p(v.laneWins[0], v.races)}%`)}
${cell("万舟率", `${p(v.manshu, Math.max(1, v.payoutCnt))}%`)}
${cell("平均3連単", `¥${Math.round(v.payoutSum / Math.max(1, v.payoutCnt)).toLocaleString()}`)}
${cell("期間内最高配当", `¥${v.maxPayout.toLocaleString()}`)}
</div>
<p style="color:var(--muted); font-size:12.5px; margin-top:10px;">決まり手上位: ${kimTop || "集計中"}。全24場の比較は<a href="${base}stats/manshu/">万舟券統計</a>へ。</p></div></section>`;
}

function venueStatsHtml(venue: string, list: Race[], base: string): string {
  const done = list.filter((r) => r.status === "verified" && r.result);
  if (done.length === 0) {
    return `<div class="card"><p style="color:var(--muted);">実測データは蓄積中です。結果データが増えると、イン逃げ実測率・決まり手分布・平均配当がここに表示されます。</p></div>`;
  }
  const n = done.length;
  const inWin = done.filter((r) => r.result!.finish[0] === 1).length;
  const inNige = done.filter((r) => r.result!.finish[0] === 1 && r.result!.kimarite === "逃げ").length;
  const avgPay = Math.round(done.reduce((a, r) => a + r.result!.payout3t, 0) / n);
  const manshu = done.filter((r) => r.result!.payout3t >= 10000).length;
  const kimarite = new Map<string, number>();
  for (const r of done) kimarite.set(r.result!.kimarite, (kimarite.get(r.result!.kimarite) ?? 0) + 1);
  const kHtml = [...kimarite.entries()].sort((a, b) => b[1] - a[1]).map(([k, c]) => `${esc(k)} ${Math.round((c / n) * 100)}%`).join(" / ");
  const caveat = n < 30 ? `<p style="color:var(--dim); font-size:12px;">※まだ${n}レースの集計のため参考値です。蓄積とともに精度が上がります。</p>` : "";
  return `<div class="card">
<p><strong>${esc(venue)}の実測データ(当サイト集計${n}レース)</strong></p>
<p>1号艇1着率 <strong>${Math.round((inWin / n) * 100)}%</strong>(うちイン逃げ ${Math.round((inNige / n) * 100)}%) / 決まり手: ${kHtml}</p>
<p>3連単平均払戻 <strong>¥${avgPay.toLocaleString()}</strong> / 万舟券率 ${Math.round((manshu / n) * 100)}%</p>
${caveat}</div>`;
}

function stubPage(title: string, body: string, base: string): string {
  return `<!DOCTYPE html><html lang="ja"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${title} - 競艇チョクゼン</title>
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@500;700&family=Zen+Kaku+Gothic+New:wght@400;500;700;900&display=swap" rel="stylesheet">
<link rel="icon" href="${base}assets/favicon.ico" sizes="48x48">
<link rel="icon" type="image/png" sizes="512x512" href="${base}assets/favicon-512.png">
<link rel="apple-touch-icon" href="${base}assets/apple-touch-icon.png">
<link rel="manifest" href="/manifest.webmanifest">
<meta name="theme-color" content="#050b12">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="チョクゼン">
<link rel="stylesheet" href="${base}assets/styles.css?v=20261210">
${gaSnippet()}</head><body>
<header class="site"><div class="wrap"><a class="logo" href="${base}" title="競艇チョクゼン">競艇<span class="num">チョクゼン</span></a></div></header>
<main class="wrap article"><h1>${title}</h1><p style="color:var(--muted);">${body}</p>
<p><a href="${base}">← トップへ戻る</a></p></main>
<footer class="site"><div class="wrap"><div class="legal"><p>© 2026 競艇チョクゼン</p></div></div></footer></body></html>`;
}

/* ---------- グレードレース特設(SG/G1等) ---------- */
interface Feature {
  path: string;        // features/sg-omura-2026-07-10/
  title: string;       // 節タイトル
  grade: string;       // SG/G1/G2/G3
  venue: string;
  venueSlug: string;
  dates: string[];
  races: Race[];
}

function collectFeatures(races: Race[]): Feature[] {
  const map = new Map<string, Feature>();
  for (const r of races) {
    if (!r.grade || !r.seriesTitle) continue;
    const k = `${r.venueSlug}::${r.seriesTitle}`;
    let f = map.get(k);
    if (!f) {
      f = { path: "", title: r.seriesTitle, grade: r.grade, venue: r.venue, venueSlug: r.venueSlug, dates: [], races: [] };
      map.set(k, f);
    }
    f.races.push(r);
  }
  // 同じ会場・同じ節名でも、開催日が3日以上離れていれば別の節として分割する(毎年恒例の周年記念など)
  const out: Feature[] = [];
  const dayDiff = (a: string, b: string) => (Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000;
  for (const g of map.values()) {
    const ds = [...new Set(g.races.map((r) => r.dateISO))].sort();
    let run: string[] = [];
    const flush = () => {
      if (run.length === 0) return;
      const set = new Set(run);
      const f: Feature = { ...g, dates: run, races: g.races.filter((r) => set.has(r.dateISO)), path: "" };
      f.path = `features/${f.grade.toLowerCase()}-${f.venueSlug}-${f.dates[0]}/`;
      out.push(f);
      run = [];
    };
    for (const d of ds) {
      if (run.length > 0 && dayDiff(run[run.length - 1], d) > 2) flush();
      run.push(d);
    }
    flush();
  }
  return out.sort((a, b) => b.dates[b.dates.length - 1].localeCompare(a.dates[a.dates.length - 1]));
}

/** 特設ページ用「優勝戦に向けた見どころ」。数字はすべて当サイトの記録(番組表・競走成績)から自動集計 */
function featureOutlook(f: Feature, currentDate: string, finalRace: Race | undefined, base: string): { html: string; answer: string; faq: { q: string; a: string }[] } {
  const done = f.races.filter((r) => r.status === "verified" && r.result && r.result.finish.length >= 3);
  const faq: { q: string; a: string }[] = [];
  const parts: string[] = [];
  let answer = "";
  // 1) 節間の好調選手(当サイト集計の着順。公式の予選得点とは異なる)
  type Agg = { name: string; regNo?: string; runs: number; w1: number; w2: number; w3: number; sum: number };
  const agg = new Map<string, Agg>();
  for (const r of done) {
    for (const e of r.entries) {
      if (e.scratched) continue;
      const k = e.regNo ?? e.name;
      const pos = r.result!.finish.indexOf(e.lane) + 1; // 0=着外(記録なし)
      const a = agg.get(k) ?? { name: e.name, regNo: e.regNo, runs: 0, w1: 0, w2: 0, w3: 0, sum: 0 };
      a.runs++;
      if (pos === 1) a.w1++;
      if (pos >= 1 && pos <= 2) a.w2++;
      if (pos >= 1 && pos <= 3) a.w3++;
      a.sum += pos >= 1 ? pos : 6;
      agg.set(k, a);
    }
  }
  const hot = [...agg.values()].filter((a) => a.runs >= 3).sort((a, b) => a.sum / a.runs - b.sum / b.runs || b.w1 - a.w1).slice(0, 6);
  if (hot.length > 0) {
    const rows = hot.map((a, i) => `<tr><td>${i + 1}</td><td>${a.regNo ? `<a href="${base}racers/${a.regNo}/">${esc(a.name)}</a>` : esc(a.name)}${a.regNo && FEMALE.has(a.regNo) ? HEART : ""}</td><td>${a.runs}走</td><td>${a.w1}勝</td><td>${Math.round((100 * a.w2) / a.runs)}%</td><td>${(a.sum / a.runs).toFixed(2)}</td></tr>`).join("");
    parts.push(`<h3 style="font-size:14.5px; margin:14px 0 6px;">この節で好調な選手(節間の平均着順・上位6名)</h3>
<div class="table-scroll"><table class="entries"><thead><tr><th>#</th><th>選手</th><th>出走</th><th>1着</th><th>2連対率</th><th>平均着順</th></tr></thead><tbody>${rows}</tbody></table></div>
<p style="color:var(--dim); font-size:11.5px;">当サイトに記録のある確定レース(${done.length}レース)から集計。着外・事故は6着扱い。公式の予選得点・順位とは異なります。</p>`);
    const hotTxt = hot.slice(0, 3).map((a) => `${a.name}(${a.runs}走${a.w1}勝・平均${(a.sum / a.runs).toFixed(2)}着)`).join("、");
    faq.push({ q: `${f.title}で好調な選手は?`, a: `当サイトの集計(確定${done.length}レース・平均着順)では、${hotTxt}が上位です。公式の予選得点とは異なります。` });
    answer += `節間の好調選手は${hotTxt}。`;
  }
  // 2) 優勝戦(番組公開後)または準優勝戦のAI評価
  const pct = (x: number) => `${Math.round(x * 100)}%`;
  const evalTable = (r: Race) => {
    const t = buildTiers(r);
    const rows = [...r.entries].sort((a, b) => a.lane - b.lane).map((e) => `<tr${e.scratched ? ' style="opacity:.5;"' : ""}><td><span class="boat boat-${e.lane}">${e.lane}</span></td><td>${e.regNo ? `<a href="${base}racers/${e.regNo}/">${esc(e.name)}</a>` : esc(e.name)}${isFemale(e) ? HEART : ""}</td><td>${esc(e.racerClass)}</td><td>${e.scratched ? "欠場" : pct(e.aiProb)}</td><td>${e.marketProb !== undefined ? pct(e.marketProb) : "—"}</td></tr>`).join("");
    const bets = t ? `本命3点: ${t.honmei.map((c) => c.lanes.join("-")).join(" / ")}` : "";
    return `<div class="table-scroll"><table class="entries"><thead><tr><th>艇</th><th>選手</th><th>級</th><th>AI勝率</th><th>市場勝率</th></tr></thead><tbody>${rows}</tbody></table></div>
<p style="font-size:12.5px; color:var(--muted);">イン逃げ確率 ${r.inEscapeProb}% ${bets ? `/ ${bets}` : ""} / <a href="${base}${racePath(r)}">${r.raceNo}Rの詳細・展示反映 →</a></p>`;
  };
  const pickTxt = (r: Race) => { const t = topAiOf(r); return `${t.lane}号艇・${t.name}(AI勝率${Math.round(t.aiProb * 100)}%)`; };
  if (finalRace && finalRace.status !== "verified") {
    parts.push(`<h3 style="font-size:14.5px; margin:16px 0 6px;">優勝戦(${dateLabel(finalRace.dateISO)} ${finalRace.raceNo}R 締切${finalRace.closeTime})のAI評価</h3>${evalTable(finalRace)}
<p style="color:var(--dim); font-size:11.5px;">${finalRace.status === "signal" ? "展示反映済みの評価です。" : "番組表にもとづく事前評価です。締切15分前の展示反映で更新されます。"}</p>`);
    faq.push({ q: `${f.title}の優勝戦のAI本命は?`, a: `${finalRace.raceNo}R(締切${finalRace.closeTime})のAI本命は${pickTxt(finalRace)}。イン逃げ確率は${finalRace.inEscapeProb}%です(展示反映で更新)。` });
    if (finalRace.dateISO !== currentDate) answer += `優勝戦のAI本命は${pickTxt(finalRace)}。`;
  } else if (!finalRace || finalRace.dateISO !== currentDate) {
    const semis = f.races.filter((r) => r.dateISO === currentDate && /準優/.test(r.name)).sort((a, b) => a.raceNo - b.raceNo);
    if (semis.length > 0) {
      parts.push(`<h3 style="font-size:14.5px; margin:16px 0 6px;">本日の準優勝戦(優勝戦の枠をかけた勝負)</h3>${semis.map((r) => `<p style="font-size:13px; margin:10px 0 4px;"><strong>${r.raceNo}R ${esc(r.name)}</strong>(締切${r.closeTime})${r.result ? ` — 結果 ${r.result.finish.slice(0, 3).join("-")}` : ""}</p>${evalTable(r)}`).join("")}
<p style="color:var(--dim); font-size:11.5px;">準優勝戦の各上位2名が優勝戦に進出します。優勝戦の番組は公式の発表後、このページに自動で掲載します。</p>`);
      answer += `本日は準優勝戦(${semis.map((r) => `${r.raceNo}R`).join("・")})。AI本命は${semis.map((r) => `${r.raceNo}R ${pickTxt(r)}`).join("、")}。`;
    }
  }
  // 3) この節でのAI成績(外れも含めて正直に)
  if (done.length >= 12) {
    const aiHit = done.filter((r) => topAiOf(r).lane === r.result!.finish[0]).length;
    const in1 = done.filter((r) => r.result!.finish[0] === 1).length;
    parts.push(`<p style="font-size:12.5px; color:var(--muted); margin-top:12px;">この節のAI成績: AI本命の1着 ${aiHit}/${done.length}レース(${Math.round((100 * aiHit) / done.length)}%)。参考までに1号艇の1着は${in1}/${done.length}レース(${Math.round((100 * in1) / done.length)}%)。AIの評価は判断材料の一つとしてご利用ください。</p>`);
  }
  if (parts.length === 0) return { html: "", answer: "", faq };
  return { html: `<section><h2>優勝戦に向けた見どころ</h2><div class="card">${parts.join("\n")}</div></section>`, answer, faq };
}

/* ---------- 開催前の特設ページ(content/upcoming-features.json) ---------- */
interface UpcomingFeature { grade: string; title: string; venueSlug: string; start: string; end: string; lead?: string; checkedAt?: string; path?: string; venue?: string }
async function loadUpcoming(): Promise<UpcomingFeature[]> {
  try {
    const j = JSON.parse(await readFile(path.join(ROOT, "content", "upcoming-features.json"), "utf-8")) as { items?: UpcomingFeature[] };
    return (j.items ?? []).filter((u) => u.grade && u.title && u.venueSlug && /^\d{4}-\d{2}-\d{2}$/.test(u.start) && /^\d{4}-\d{2}-\d{2}$/.test(u.end));
  } catch { return []; }
}
function upcomingPageHtml(u: UpcomingFeature, currentDate: string, history: HistoryAgg | null, features: Feature[]): string {
  const base = baseFor(2);
  const v = venueBySlug.get(u.venueSlug)!;
  const days = Math.round((Date.parse(`${u.start}T00:00:00Z`) - Date.parse(`${currentDate}T00:00:00Z`)) / 86400000);
  const span = `${dateLabel(u.start)}〜${dateLabel(u.end)}`;
  const nameL = `${u.grade}「${esc(u.title)}」(ボートレース${esc(v.name)})`;
  const countdown = days > 0 ? `開幕まであと${days}日。` : "まもなく開幕します。";
  // 会場データ(公式の競走成績から当サイトが集計)
  const va = history?.venues?.[v.jcd];
  const pctOf = (a: number, b: number) => (b > 0 ? `${((100 * a) / b).toFixed(1)}%` : "—");
  let venueHtml = "";
  let venueTxt = "";
  const faq: { q: string; a: string }[] = [];
  if (va && va.races > 0) {
    const in1 = pctOf(va.laneWins[0], va.races);
    const man = pctOf(va.manshu, va.races);
    const kim = Object.entries(va.kimarite).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, n]) => `${k} ${pctOf(n, va.races)}`).join("・");
    const r12 = va.byRaceNo?.["12"];
    const dec = va.byMonth?.["12"];
    const rows: [string, string][] = [
      ["1号艇の1着率(全レース)", in1],
      ...(r12 && r12.races > 0 ? [["12Rの1号艇1着率(優勝戦などの最終レース)", pctOf(r12.lane1Win, r12.races)] as [string, string]] : []),
      ...(dec && dec.races > 0 ? [["12月の1号艇1着率", pctOf(dec.lane1Win, dec.races)] as [string, string]] : []),
      ["万舟率(3連単1万円以上)", man],
      ["決まり手の上位", kim],
    ];
    venueHtml = `<section><h2>${esc(v.name)}の水面データ(開催前に知っておきたいこと)</h2><div class="card"><table class="entries"><tbody>${rows.map(([k, x]) => `<tr><td style="text-align:left;">${k}</td><td><strong>${x}</strong></td></tr>`).join("")}</tbody></table>
<p style="color:var(--dim); font-size:11.5px; margin-top:8px;">公式の競走成績から当サイトが集計(${dateLabel(history!.from)}〜${dateLabel(history!.to)}・${va.races.toLocaleString()}レース)。グレードを問わない全レースの値です。<a href="${base}races/${v.slug}/">${esc(v.name)}競艇の特徴データをもっと見る →</a></p></div></section>`;
    venueTxt = `${v.name}は1号艇の1着率が${in1}、万舟率は${man}の水面です。`;
    faq.push({ q: `${v.name}競艇はインが強い?`, a: `当サイトの集計(${va.races.toLocaleString()}レース)では、1号艇の1着率は${in1}、万舟率は${man}です。決まり手の上位は${kim}。` });
  }
  const past = features.filter((f) => f.venueSlug === v.slug).slice(0, 5);
  const pastHtml = past.length > 0 ? `<section><h2>${esc(v.name)}で最近行われたグレードレース</h2><ul style="list-style:none;">${past.map((f) => `<li style="margin-bottom:6px;"><a href="${base}${f.path}"><span class="grade-badge">${esc(f.grade)}</span> ${esc(f.title)}</a> <span style="color:var(--dim); font-size:12px;">${dateLabel(f.dates[0])}〜</span></li>`).join("")}</ul></section>` : "";
  const answer = `${nameL}は${span}に開催されます(優勝戦は最終日の${dateLabel(u.end)})。${countdown}${venueTxt}番組表が公開され次第(初日の前日夜ごろ)、このページで全レースのAI評価を掲載し、開催中は締切15分前の展示反映まで5分ごとに更新します。`;
  faq.unshift(
    { q: `${u.title}はいつ・どこで開催?`, a: `${span}に、ボートレース${v.name}で開催されます。優勝戦は最終日の${dateLabel(u.end)}です。` },
    { q: `${u.title}のAI予想はいつ見られる?`, a: `初日の番組表が公開され次第(前日夜ごろ)、このページに全レースのAI評価を自動で掲載します。開催中は展示航走の反映まで5分ごとに更新し、結果・払戻も外れを含めて掲載します。` },
  );
  const ld: object[] = [
    { "@context": "https://schema.org", "@type": "SportsEvent", name: `${u.grade} ${u.title}`, sport: "Motorboat racing", startDate: `${u.start}T00:00:00+09:00`, endDate: `${u.end}T23:59:00+09:00`, eventStatus: "https://schema.org/EventScheduled", eventAttendanceMode: "https://schema.org/OfflineEventAttendanceMode", location: { "@type": "Place", name: `ボートレース${v.name}`, address: { "@type": "PostalAddress", addressCountry: "JP" } }, url: `${SITE_URL}/${u.path}` },
    { "@context": "https://schema.org", "@type": "Article", headline: `${u.title}(${v.name})の直前予想・AI評価【開催前特集】`, description: answer.slice(0, 200), datePublished: `${u.checkedAt ?? currentDate}T00:00:00+09:00`, dateModified: BUILD_ISO, image: `${SITE_URL}/assets/og-image.png`, author: { "@type": "Organization", name: "競艇チョクゼン", url: SITE_URL }, publisher: { "@type": "Organization", name: "競艇チョクゼン", url: SITE_URL }, mainEntityOfPage: `${SITE_URL}/${u.path}`, speakable: { "@type": "SpeakableSpecification", cssSelector: [".speakable-summary"] } },
    { "@context": "https://schema.org", "@type": "FAQPage", mainEntity: faq.map((x) => ({ "@type": "Question", name: x.q, acceptedAnswer: { "@type": "Answer", text: x.a } })) },
  ];
  return articlePage({
    title: `${u.title}2026(${v.name})の直前予想・AI評価【開催前特集】｜競艇チョクゼン`,
    metaDesc: `${u.grade}「${u.title}」(ボートレース${v.name}・${span})の開催前特集。${v.name}の水面データと、開催中の全レースAI評価・展示反映・結果を1ページで。${countdown}`,
    path: u.path!,
    base,
    crumbs: [["ホーム", base], ["特設一覧", `${base}features/`], [`${u.grade} ${v.name}`]],
    jsonLd: ld,
    bodyHtml: `<h1>${esc(u.title)} — ${esc(v.name)}競艇の直前予想・AI評価【開催前特集】</h1>
<p style="color:var(--muted);"><span class="grade-badge">${esc(u.grade)}</span> <span class="status status-pre" style="font-size:11px;">開催前</span> 開催期間: ${span}(ボートレース${esc(v.name)})</p>
<p class="speakable-summary" style="border-left:3px solid var(--signal); padding:10px 14px; background:rgba(255,138,61,.06); border-radius:0 8px 8px 0; font-size:13.5px; line-height:1.8; margin:12px 0;">${answer}</p>
${u.lead ? `<section><h2>どんなレース?</h2><p>${esc(u.lead)}</p></section>` : ""}
<section><h2>開催中にこのページで見られること</h2><ul style="color:var(--muted); font-size:13.5px;">
<li>その日の全レースのAI本命・イン逃げ確率(締切15分前の展示反映で自動更新)</li>
<li>節間で好調な選手の一覧と、準優勝戦・優勝戦のAI評価</li>
<li>結果・払戻・決まり手(外れも含めて全レース掲載)と、この節でのAIの成績</li>
</ul><p style="color:var(--dim); font-size:12px;">出場選手は番組表の公開後に自動で掲載します。日程は${dateLabel(u.checkedAt ?? currentDate)}時点のBOATRACE公式のスケジュールにもとづきます。</p></section>
${venueHtml}
${pastHtml}
<section><h2>よくある質問</h2>${faq.map((x) => `<h3 style="font-size:14px; margin-top:12px;">${esc(x.q)}</h3><p style="color:var(--muted);">${esc(x.a)}</p>`).join("")}</section>
<p style="font-size:12.5px; color:var(--muted); margin-top:16px;"><a href="${base}races/${v.slug}/">${esc(v.name)}競艇の特徴データ</a> / <a href="${base}features/">グレードレース特設一覧</a> / <a href="${base}">今日のレース</a></p>`,
  });
}

function featurePageHtml(f: Feature, currentDate: string): string {
  const base = baseFor(2);
  const done = f.races.filter((r) => r.status === "verified" && r.result);
  // ---- 「今日のこの節」を1ページで答えるブロック(AI検索・音声アシスタントの引用先として) ----
  const first = f.dates[0];
  const last = f.dates[f.dates.length - 1];
  const finalRace = [...f.races].filter((r) => /優勝/.test(r.name)).sort((a, b) => b.dateISO.localeCompare(a.dateISO) || b.raceNo - a.raceNo)[0];
  const dayIdx = f.dates.indexOf(currentDate);
  const ongoing = dayIdx >= 0;
  const upcoming = !ongoing && first > currentDate;
  const ended = !ongoing && !upcoming;
  const nameL = `${f.grade}「${esc(f.title)}」(ボートレース${esc(f.venue)})`;
  const pickTxt = (r: Race) => { const t = topAiOf(r); return `${t.lane}号艇・${esc(t.name)}(AI勝率${Math.round(t.aiProb * 100)}%)`; };
  let answer = "";
  let todayBlock = "";
  const faq: { q: string; a: string }[] = [];
  if (ongoing) {
    const tb = venueDayBlock(f.races.filter((r) => r.dateISO === currentDate), base);
    const isFinalDay = !!finalRace && finalRace.dateISO === currentDate;
    answer = `本日(${dateLabel(currentDate)})は${nameL}の${dayIdx + 1}日目${isFinalDay ? "・最終日(優勝戦)" : ""}です。${tb.summary.replace(/^.*?\)は/, "")}${isFinalDay && finalRace.status !== "verified" ? ` 優勝戦(${finalRace.raceNo}R 締切${finalRace.closeTime})のAI本命は${pickTxt(finalRace)}。` : ""}`;
    todayBlock = `<section><h2>本日(${dateLabel(currentDate)})の${esc(f.title)} — ${dayIdx + 1}日目 全レースAI本命</h2>${tb.table}
<p style="color:var(--dim); font-size:11.5px; margin-top:10px;">※5分ごとに自動更新。締切15分前の展示反映で各レースの評価が更新されます。的中を保証するものではありません。</p></section>`;
    faq.push({ q: `今日の${f.title}(${f.venue})の予想は?`, a: answer.replace(/<[^>]+>/g, "") });
  } else if (upcoming) {
    const fb = venueDayBlock(f.races.filter((r) => r.dateISO === first), base);
    answer = `${nameL}は${dateLabel(first)}に開幕します。初日の番組は公開済みで、AIの事前評価を先行掲載しています。`;
    todayBlock = `<section><h2>初日 ${dateLabel(first)} の事前評価(番組公開済み)</h2>${fb.table}</section>`;
  } else {
    answer = `${nameL}は${dateLabel(first)}〜${dateLabel(last)}に開催されました。`;
    if (finalRace?.result) {
      answer += `優勝戦(${dateLabel(finalRace.dateISO)} ${finalRace.raceNo}R)は${finalRace.result.finish.join("-")}で決着、決まり手は${esc(finalRace.result.kimarite)}、3連単は¥${finalRace.result.payout3t.toLocaleString()}でした。`;
    }
  }
  if (finalRace) {
    faq.push({
      q: `${f.title}の優勝戦はいつ?`,
      a: `${dateLabel(finalRace.dateISO)}の${finalRace.raceNo}R(締切${finalRace.closeTime})です。${finalRace.result ? `結果は${finalRace.result.finish.join("-")}(${finalRace.result.kimarite})、3連単¥${finalRace.result.payout3t.toLocaleString()}。` : `AI本命は${pickTxt(finalRace).replace(/<[^>]+>/g, "")}(展示反映で更新)。`}`,
    });
  }
  if (done.length > 0) {
    const m = done.filter((r) => r.result!.payout3t >= 10000).length;
    faq.push({ q: `${f.title}は荒れていますか?`, a: `ここまで確定${done.length}レースで万舟券(3連単1万円以上)は${m}本、発生率${((100 * m) / done.length).toFixed(1)}%です。` });
  }
  // ---- 優勝戦に向けた見どころ(開催中のみ): 節間の好調選手・優勝戦/準優のAI評価・この節のAI成績 ----
  let outlookHtml = "";
  if (ongoing) {
    const ol = featureOutlook(f, currentDate, finalRace, base);
    outlookHtml = ol.html;
    if (ol.answer) answer += ` ${ol.answer}`;
    faq.push(...ol.faq);
  }
  const answerBox = `<p class="speakable-summary" style="border-left:3px solid var(--signal); padding:10px 14px; background:rgba(255,138,61,.06); border-radius:0 8px 8px 0; font-size:13.5px; line-height:1.8; margin:12px 0;">${answer}</p>`;
  const faqHtml = faq.length > 0 ? `<section><h2>よくある質問</h2>${faq.map((x) => `<h3 style="font-size:14px; margin-top:12px;">${esc(x.q)}</h3><p style="color:var(--muted);">${esc(x.a)}</p>`).join("")}</section>` : "";
  const ld: object[] = [
    {
      "@context": "https://schema.org",
      "@type": "Article",
      headline: `${f.title}(${f.venue})の直前予想・結果`,
      description: answer.replace(/<[^>]+>/g, "").slice(0, 200),
      datePublished: `${first}T00:00:00+09:00`,
      dateModified: BUILD_ISO,
      image: `${SITE_URL}/assets/og-image.png`,
      author: { "@type": "Organization", name: "競艇チョクゼン", url: SITE_URL },
      publisher: { "@type": "Organization", name: "競艇チョクゼン", url: SITE_URL },
      mainEntityOfPage: `${SITE_URL}/${f.path}`,
      speakable: { "@type": "SpeakableSpecification", cssSelector: [".speakable-summary"] },
    },
    {
      "@context": "https://schema.org",
      "@type": "SportsEvent",
      name: `${f.grade} ${f.title}`,
      sport: "Motorboat racing",
      startDate: `${first}T00:00:00+09:00`,
      endDate: `${last}T23:59:00+09:00`,
      eventStatus: "https://schema.org/EventScheduled",
      location: { "@type": "Place", name: `ボートレース${f.venue}`, address: { "@type": "PostalAddress", addressCountry: "JP" } },
      url: `${SITE_URL}/${f.path}`,
    },
    ...(faq.length > 0 ? [{
      "@context": "https://schema.org",
      "@type": "FAQPage",
      mainEntity: faq.map((x) => ({ "@type": "Question", name: x.q, acceptedAnswer: { "@type": "Answer", text: x.a } })),
    }] : []),
  ];
  const statusChip = ongoing ? `<span class="status status-signal" style="font-size:11px;">開催中 ${dayIdx + 1}日目</span>` : upcoming ? `<span class="status status-pre" style="font-size:11px;">開催前</span>` : `<span class="status status-verified" style="font-size:11px;">終了</span>`;
  const topPay = [...done].sort((a, b) => b.result!.payout3t - a.result!.payout3t).slice(0, 3);
  const daySections = f.dates
    .map((d, i) => {
      const dayRaces = f.races.filter((r) => r.dateISO === d).sort((a, b) => a.raceNo - b.raceNo);
      return `<section><h2>${i + 1}日目 ${dateLabel(d)}</h2><div class="grid grid-3">${dayRaces
        .map((r) => raceCardForIndex(r, base))
        .join("\n")}</div></section>`;
    })
    .join("\n");
  const topPayHtml =
    topPay.length > 0
      ? `<section><h2>ここまでの高配当</h2><div class="card"><p>${topPay
          .map((r) => `${dateLabel(r.dateISO)} ${r.raceNo}R ¥${r.result!.payout3t.toLocaleString()}(${esc(r.result!.kimarite)})`)
          .join(" / ")}</p></div></section>`
      : "";
  const title = `${f.title}(${f.venue})の直前予想・結果まとめ｜競艇チョクゼン`;
  return articlePage({
    title,
    metaDesc: `${f.grade}「${f.title}」(ボートレース${f.venue})の全レース直前予想と結果・払戻。${ongoing ? `本日${dayIdx + 1}日目の全レースAI本命を掲載。` : ""}${finalRace ? `優勝戦は${dateLabel(finalRace.dateISO).replace(/^\d+年/, "")}${finalRace.raceNo}R。` : ""}AI事前評価と展示反映のシグナル、払戻・決まり手を5分ごとに自動更新。`,
    path: f.path,
    base,
    crumbs: [["ホーム", base], ["特設一覧", `${base}features/`], [`${f.grade} ${f.venue}`]],
    jsonLd: ld,
    bodyHtml: `<h1>${esc(f.title)} — ${esc(f.venue)}競艇の直前予想・結果</h1>
<p style="color:var(--muted);"><span class="grade-badge">${esc(f.grade)}</span> ${statusChip} 開催期間: ${dateLabel(first)}〜${finalRace ? dateLabel(finalRace.dateISO) : `${dateLabel(last)}(掲載分)`}。締切15分前の直前更新と結果・払戻を全レース掲載します。</p>
${answerBox}
${outlookHtml}
${todayBlock}
${topPayHtml}
${faqHtml}
${daySections}
<p style="font-size:12.5px; color:var(--muted); margin-top:16px;"><a href="${base}races/${f.venueSlug}/">${esc(f.venue)}競艇の特徴データ</a> / <a href="${base}today/main-races/">今日の各場12R本命</a> / <a href="${base}features/">グレードレース特設一覧</a></p>`,
  });
}

/** 本日のレースを会場ごとにグルーピングして表示(締切が早い場から) */
function todayRacesGrouped(races: Race[], base: string, features: Feature[] = []): string {
  if (races.length === 0) return `<p style="color:var(--muted); font-size:13px;">本日のレースデータはありません。</p>`;
  const byVenue = new Map<string, Race[]>();
  for (const r of races) {
    const l = byVenue.get(r.venueSlug) ?? [];
    l.push(r);
    byVenue.set(r.venueSlug, l);
  }
  const now = Date.now();
  const isOpen = (r: Race) => new Date(closeIso(r)).getTime() > now && r.status !== "verified";
  const blocks = [...byVenue.values()]
    .map((list) => {
      // 締切前のレースを上に(締切順)、締切済み・検証済みは下に
      const upcoming = list.filter(isOpen).sort((a, b) => a.closeTime.localeCompare(b.closeTime));
      const finished = list.filter((r) => !isOpen(r)).sort((a, b) => a.raceNo - b.raceNo);
      const sorted = [...upcoming, ...finished];
      const next = upcoming[0] ?? finished[finished.length - 1];
      return { sorted, next, allDone: upcoming.length === 0, nextClose: closeIso(next) };
    })
    // 開催中の場を締切が近い順に上へ、全R終了の場は最下部へ
    .sort((a, b) => Number(a.allDone) - Number(b.allDone) || a.nextClose.localeCompare(b.nextClose))
    .map(({ sorted, next, allDone }) => {
      const v = sorted[0];
      const status = allDone
        ? `全${sorted.length}R終了・結果公開中`
        : `次の締切 ${next.raceNo}R ${next.closeTime}`;
      const feature = v.grade ? features.find((f) => f.venueSlug === v.venueSlug && f.title === v.seriesTitle && f.dates.includes(v.dateISO)) : undefined;
      const gradeHtml = feature
        ? ` <a href="${base}${feature.path}" class="grade-badge" title="${esc(feature.title)}">${esc(feature.grade)} 特設 →</a>`
        : v.grade
          ? ` <span class="grade-badge">${esc(v.grade)}</span>`
          : "";
      const header = `<h3 style="display:flex; align-items:baseline; gap:12px; margin-bottom:12px; font-size:17px;">
    <a href="${base}races/${v.venueSlug}/${v.dateISO}/" style="color:var(--text);">${esc(v.venue)}</a>${gradeHtml}
    <span style="color:var(--muted); font-size:12.5px; font-weight:400;">${status}</span>
    <a href="${base}races/${v.venueSlug}/" style="margin-left:auto; color:var(--cyan); font-size:12px;">会場データ →</a>
  </h3>`;

      // 締切前のレースだけカード表示。終了分はコンパクトなボタン列に畳む
      const upcoming = sorted.filter(isOpen);
      const finished = sorted
        .filter((r) => !isOpen(r))
        .sort((a, b) => a.raceNo - b.raceNo);
      const chip = (r: Race) =>
        `<a href="${base}${racePath(r)}" style="display:inline-block; padding:6px 11px; border-radius:8px; border:1px solid rgba(255,255,255,.12); color:var(--muted); font-size:12px;">${r.raceNo}R${r.status === "verified" ? ' <span style="color:var(--green);">済</span>' : ""}</a>`;
      const finishedRow =
        finished.length > 0
          ? `<div style="display:flex; flex-wrap:wrap; gap:6px; margin-top:${upcoming.length > 0 ? "12px" : "0"}; align-items:center;">
      <span style="color:var(--dim); font-size:11.5px;">${upcoming.length > 0 ? "終了:" : ""}</span>
      ${finished.map(chip).join("\n")}
    </div>`
          : "";
      const cards =
        upcoming.length > 0 ? `<div class="grid grid-3">${upcoming.map((r) => raceCardForIndex(r, base)).join("\n")}</div>` : "";

      return `<div style="margin-bottom:${allDone ? "18px" : "30px"};">
  ${header}
  ${cards}
  ${finishedRow}
</div>`;
    });
  return blocks.join("\n");
}

/* ---------- 精度ダッシュボード(labs/signals) ---------- */
function dashboardHtml(races: Race[]): string {
  const base = baseFor(2);
  const done = races.filter((r) => r.status === "verified" && r.result);
  const n = done.length;

  let win = 0, top2 = 0, top3 = 0, recovSum = 0, recovN = 0, inWin = 0, inPreSum = 0;
  const byVenue = new Map<string, { venue: string; slug: string; n: number; aiWin: number; inWin: number }>();
  for (const r of done) {
    const pick = topPick(r);
    const pos = r.result!.finish.indexOf(pick.lane);
    if (pos === 0) win++;
    if (pos === 0 || pos === 1) top2++;
    if (pos >= 0) top3++;
    if (r.result!.payoutWin !== undefined) {
      recovN++;
      if (pos === 0) recovSum += r.result!.payoutWin;
    }
    inPreSum += r.inEscapeProbPre;
    if (r.result!.finish[0] === 1) inWin++;
    let v = byVenue.get(r.venueSlug);
    if (!v) { v = { venue: r.venue, slug: r.venueSlug, n: 0, aiWin: 0, inWin: 0 }; byVenue.set(r.venueSlug, v); }
    v.n++;
    if (pos === 0) v.aiWin++;
    if (r.result!.finish[0] === 1) v.inWin++;
  }
  const pctOf = (a: number, b: number) => (b > 0 ? Math.round((a / b) * 100) : 0);
  const recovery = recovN > 0 ? Math.round((recovSum / (recovN * 100)) * 100) : 0;

  const statCards = n === 0
    ? `<div class="card"><p style="color:var(--muted);">検証データを蓄積中です。レース確定後、ここに全件の成績が自動集計されます。</p></div>`
    : `<div class="grid grid-3">
<div class="card"><h3>AI本命の1着率</h3><p style="font-size:28px; font-weight:900;">${pctOf(win, n)}%</p><p style="color:var(--dim); font-size:12px;">2連対率${pctOf(top2, n)}% / 3連対率${pctOf(top3, n)}%(${n}レース)</p></div>
<div class="card"><h3>AI本命の単勝仮想回収率</h3><p style="font-size:28px; font-weight:900;">${recovN > 0 ? `${recovery}%` : "—"}</p><p style="color:var(--dim); font-size:12px;">全対象レースの単勝に100円ずつ賭けた場合(${recovN}レース)</p></div>
<div class="card"><h3>イン評価の実測差</h3><p style="font-size:28px; font-weight:900;">${pctOf(inWin, n)}%</p><p style="color:var(--dim); font-size:12px;">1号艇1着の実測率。事前想定平均は${n > 0 ? Math.round(inPreSum / n) : 0}%</p></div>
</div>`;

  const venueRows = [...byVenue.values()]
    .sort((a, b) => b.n - a.n)
    .map((v) => `<tr><td><a href="${base}races/${v.slug}/">${esc(v.venue)}</a></td><td>${v.n}</td><td>${pctOf(v.aiWin, v.n)}%</td><td>${pctOf(v.inWin, v.n)}%</td></tr>`)
    .join("\n");
  const venueTable = n === 0 ? "" : `<section><h2>会場別の成績</h2><div class="table-scroll"><table class="entries">
<thead><tr><th>会場</th><th>検証R数</th><th>AI本命1着率</th><th>イン1着率</th></tr></thead><tbody>${venueRows}</tbody></table></div></section>`;

  return articlePage({
    title: "AI予想の成績公開(的中率・回収率を全件検証)｜競艇チョクゼン",
    metaDesc: `競艇チョクゼンのAI事前評価の成績を全件公開。AI本命1着率${pctOf(win, n)}%、単勝仮想回収率${recovN > 0 ? recovery + "%" : "集計中"}(検証${n}レース)。外れも含めた全レースの検証記録つき。`,
    path: "labs/signals/",
    base,
    crumbs: [["ホーム", base], ["AI予想の成績"]],
    bodyHtml: `<h1>AI予想の成績 — 的中も外れも、全件公開</h1>
<p style="color:var(--muted);">当サイトの事前評価(AI本命・イン逃げ確率)を確定結果と自動照合した成績です。都合の良いレースだけを切り取らず、全${n}レースを集計対象にしています。毎日自動更新。</p>
<section><h2>全体成績</h2>${statCards}</section>
${venueTable}
<section><h2>算出方法</h2><div class="card"><p style="font-size:13.5px; color:#cfdde6;">
・AI本命 = 各レースの事前AI勝率が最大の艇。レース締切前に公開したものをそのまま照合(後出しなし)。<br>
・単勝仮想回収率 = 全対象レースのAI本命に単勝100円ずつ賭けたと仮定した回収額÷投資額。<br>
・展示反映後のシグナル(乖離・前づけ・展示偏差)の種類別成績は、シグナル点灯フェーズの稼働後にここへ追加されます。<br>
・データソースは公式配布の番組表・競走成績ファイルです。</p></div></section>
<section><h2>検証記録を見る</h2><p><a href="${base}results/">日別の結果まとめ</a> / <a href="${base}racers/">選手別の成績</a></p></section>`,
  });
}

/* ---------- 明日のレース(A4: 前夜先行公開の導線) ---------- */
function addDaysISO(dateISO: string, delta: number): string {
  const d = new Date(`${dateISO}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

function tomorrowSection(races: Race[], currentDate: string, base: string): string {
  const t = addDaysISO(currentDate, 1);
  const list = races.filter((r) => r.dateISO === t);
  if (list.length === 0) return "";
  const byVenue = new Map<string, Race[]>();
  for (const r of list) {
    const l = byVenue.get(r.venueSlug) ?? [];
    l.push(r);
    byVenue.set(r.venueSlug, l);
  }
  const cards = [...byVenue.values()]
    .map((l) => {
      const first = [...l].sort((a, b) => a.raceNo - b.raceNo)[0];
      return `<a class="card" href="${base}races/${first.venueSlug}/${t}/" style="color:var(--text);">
        <h3 style="font-size:15px; margin-bottom:6px;">${esc(first.venue)} 全${l.length}レース</h3>
        <p style="color:var(--muted); font-size:12.5px;">1R締切 ${first.closeTime}・事前評価公開中</p></a>`;
    })
    .join("\n");
  return `<h3 style="margin-top:28px; font-size:16px;">明日(${dateLabel(t)})のレース — 前夜から事前評価を公開中</h3>
  <div class="grid grid-3" style="margin-top:12px;">${cards}</div>`;
}

/* ---------- RSSフィード(ブログ村等の外部サービス連携・更新通知用) ---------- */
function rssXml(races: Race[], resultDates: string[]): string {
  const items: string[] = [];
  const rfc822 = (dateISO: string, hh: number) =>
    new Date(`${dateISO}T${String(hh).padStart(2, "0")}:00:00+09:00`).toUTCString();

  // 日別の結果まとめ(確定した日ごとに1記事)
  for (const d of [...resultDates].sort().reverse().slice(0, 20)) {
    const done = races.filter((r) => r.dateISO === d && r.status === "verified" && r.result);
    const max = Math.max(...done.map((r) => r.result!.payout3t));
    const manshu = done.filter((r) => r.result!.payout3t >= 10000).length;
    items.push(`  <item>
    <title>${esc(`${dateLabel(d)}の競艇結果まとめ — 検証${done.length}レース・最高配当¥${max.toLocaleString()}・万舟${manshu}本`)}</title>
    <link>${SITE_URL}/results/${d}/</link>
    <guid isPermaLink="true">${SITE_URL}/results/${d}/</guid>
    <pubDate>${rfc822(d, 22)}</pubDate>
    <description>${esc(`${dateLabel(d)}の競艇(ボートレース)全場の結果・払戻の自動集計。高配当ランキング、万舟券、イン逃げ崩れ、決まり手内訳。`)}</description>
  </item>`);
  }

  // 本日の予想一覧(毎日1記事)
  const dates = [...new Set(races.map((r) => r.dateISO))].sort().reverse().slice(0, 3);
  for (const d of dates) {
    const dayRaces = races.filter((r) => r.dateISO === d);
    const venues = new Set(dayRaces.map((r) => r.venueSlug)).size;
    const first = dayRaces[0];
    if (!first) continue;
    items.push(`  <item>
    <title>${esc(`${dateLabel(d)}の競艇 直前予想 — 全${venues}場${dayRaces.length}レースのAI事前評価を公開`)}</title>
    <link>${SITE_URL}/races/${first.venueSlug}/${d}/</link>
    <guid isPermaLink="true">${SITE_URL}/races/${first.venueSlug}/${d}/</guid>
    <pubDate>${rfc822(d, 8)}</pubDate>
    <description>${esc(`${dateLabel(d)}開催の全レースについて、AI事前評価とイン逃げ確率を無料公開。締切15分前の直前更新つき。`)}</description>
  </item>`);
  }

  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
<channel>
  <title>競艇チョクゼン — 締切15分前の直前予想とレース結果</title>
  <link>${SITE_URL}/</link>
  <description>競艇(ボートレース)全24場の直前予想をAIが自動分析。締切15分前の更新と、全レースの結果・払戻を毎日配信。</description>
  <language>ja</language>
  <lastBuildDate>${new Date().toUTCString()}</lastBuildDate>
${items.join("\n")}
</channel>
</rss>`;
}

/* ---------- sitemap / robots ---------- */
interface SitemapEntry { loc: string; lastmod: string }
function sitemaps(entries: SitemapEntry[]): { xml: string; robots: string } {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${entries.map((e) => `  <url><loc>${e.loc}</loc><lastmod>${e.lastmod}</lastmod></url>`).join("\n")}
</urlset>`;
  const robots = `User-agent: *\nAllow: /\nSitemap: ${SITE_URL}/sitemap.xml\n`;
  return { xml, robots };
}

/* ---------- 朝のダイジェスト+本日の注目3レース(リテンション) ---------- */
function dailyDigest(races: Race[], todayRaces: Race[], currentDate: string, base: string): string {
  const addD = (iso: string, d: number) => {
    const t = new Date(`${iso}T00:00:00Z`);
    t.setUTCDate(t.getUTCDate() + d);
    return t.toISOString().slice(0, 10);
  };
  const topAi = (r: Race) => [...r.entries].sort((a, b) => b.aiProb - a.aiProb)[0];

  // 昨日のダイジェスト
  const yesterday = addD(currentDate, -1);
  const yRaces = races.filter((r) => r.dateISO === yesterday && r.status === "verified" && r.result);
  let digestHtml = "";
  if (yRaces.length >= 5) {
    const hits = yRaces.filter((r) => topAi(r)?.lane === r.result!.finish[0]);
    const manshu = yRaces.filter((r) => r.result!.payout3t >= 10000);
    const maxPay = Math.max(...yRaces.map((r) => r.result!.payout3t));
    const roiRaces = yRaces.filter((r) => r.result!.payoutWin !== undefined || topAi(r)?.lane !== r.result!.finish[0]);
    const roiReturn = hits.reduce((s, r) => s + (r.result!.payoutWin ?? 0), 0);
    const roi = roiRaces.length > 0 ? Math.round((roiReturn / (roiRaces.length * 100)) * 100) : null;
    const chip = (label: string, val: string) => `<span style="border:1px solid rgba(255,255,255,.15); border-radius:20px; padding:4px 12px; font-size:12.5px; color:var(--muted);">${label} <strong style="color:var(--text);">${val}</strong></span>`;
    digestHtml = `<div style="display:flex; flex-wrap:wrap; gap:8px; align-items:center; margin-bottom:14px;">
<span style="color:var(--dim); font-size:12px;">昨日(${dateLabel(yesterday)})の実績:</span>
${chip("AI本命1着", `${hits.length}/${yRaces.length}R(${Math.round((100 * hits.length) / yRaces.length)}%)`)}
${roi !== null ? chip("本命単勝の仮想回収率", `${roi}%`) : ""}
${chip("万舟", `${manshu.length}本`)}
${chip("最高配当", `¥${maxPay.toLocaleString()}`)}
<a href="${base}results/${yesterday}/" style="font-size:12.5px;">詳細→</a>
</div>`;
  }

  // 本日の注目3レース
  const now = Date.now();
  const upcoming = todayRaces.filter((r) => {
    if (r.status === "verified") return false;
    const close = new Date(`${r.dateISO}T${r.closeTime}:00+09:00`).getTime();
    return close > now;
  });
  const picks: { r: Race; tag: string; tagColor: string; reason: string }[] = [];
  const used = new Set<string>();
  const take = (r: Race | undefined, tag: string, tagColor: string, reason: (r: Race) => string) => {
    if (!r || used.has(r.raceId)) return;
    used.add(r.raceId);
    picks.push({ r, tag, tagColor, reason: reason(r) });
  };
  if (upcoming.length >= 3) {
    const byInDesc = [...upcoming].sort((a, b) => b.inEscapeProb - a.inEscapeProb);
    take(byInDesc[0], "鉄板候補", "#4dd8ff", (r) => {
      const t = topAi(r);
      return `イン逃げ確率${r.inEscapeProb}%。本命${t.lane}号艇・${esc(t.name)}を軸に堅く。`;
    });
    const outsider = [...upcoming].filter((r) => topAi(r)?.lane !== 1).sort((a, b) => (topAi(b)?.aiProb ?? 0) - (topAi(a)?.aiProb ?? 0))[0];
    take(outsider, "妙味", "#e8b04b", (r) => {
      const t = topAi(r);
      return `AIの本命は${t.lane}号艇・${esc(t.name)}(${Math.round(t.aiProb * 100)}%)。イン過信は禁物の一戦。`;
    });
    const byInAsc = [...upcoming].sort((a, b) => a.inEscapeProb - b.inEscapeProb);
    take(byInAsc.find((r) => !used.has(r.raceId)), "高配当狙い", "#ff8a3d", (r) =>
      `イン逃げ確率${r.inEscapeProb}%と不安定。荒れれば万舟圏、押さえ広めに。`);
  }
  const cards = picks.map(({ r, tag, tagColor, reason }) => `<a class="card" href="${base}${racePath(r)}" style="color:var(--text); display:block;">
<div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:6px;">
<span style="border:1px solid ${tagColor}; color:${tagColor}; border-radius:20px; padding:2px 10px; font-size:11.5px;">${tag}</span>
<span style="color:var(--dim); font-size:12px;">締切 ${r.closeTime}</span>
</div>
<h3 style="font-size:15px; margin-bottom:6px;">${esc(r.venue)} ${r.raceNo}R <span style="color:var(--muted); font-weight:400; font-size:12.5px;">${esc(r.name)}</span></h3>
<p style="color:var(--muted); font-size:12.5px;">${reason}</p></a>`).join("\n");

  if (!digestHtml && picks.length === 0) return "";
  return `<div class="card" style="margin-bottom:18px;">
<h2 style="font-size:16px; margin-bottom:10px;">今日の注目 — 毎朝ここから</h2>
${digestHtml}
${picks.length > 0 ? `<div class="grid grid-3">${cards}</div><p style="color:var(--dim); font-size:11.5px; margin-top:10px;">※事前評価に基づく候補です。締切15分前の展示反映で評価が更新されるため、購入前に各レースページの最新シグナルをご確認ください。</p>` : `<p style="color:var(--muted); font-size:13px;">本日のレースはすべて締切済みです。明日の番組は夕方に公開されます。</p>`}
</div>`;
}

/* ---------- 当日横断まとめ(/today/*)とトップのジャンプグリッド ----------
 * ChatGPT等のAI検索は1質問に1〜2URLしか引用しない。「今日のナイター予想」「各場12Rの本命」
 * 「今日荒れそうなレース」のような横断質問に対して、1URLで答えられるページを毎ビルド生成する。 */
const topAiOf = (r: Race) => [...r.entries].sort((a, b) => b.aiProb - a.aiProb)[0];
const groupByVenue = (races: Race[]) => {
  const m = new Map<string, Race[]>();
  for (const r of races) m.set(r.venueSlug, [...(m.get(r.venueSlug) ?? []), r]);
  return m;
};
/** 1R締切が14:00以降ならナイター(ミッドナイト含む)。closeTimeは"HH:mm"なので文字列比較でよい */
const isNightVenue = (list: Race[]) => list.length > 0 && [...list].sort((a, b) => a.raceNo - b.raceNo)[0].closeTime >= "14:00";
const isMidnightVenue = (list: Race[]) => list.length > 0 && [...list].sort((a, b) => b.raceNo - a.raceNo)[0].closeTime >= "22:20";

function jumpGrid(todayRaces: Race[], base: string, latestVoice?: VoiceItem): string {
  if (todayRaces.length === 0) return "";
  const now = Date.now();
  const rows = [...groupByVenue(todayRaces).values()]
    .map((list) => {
      const sorted = [...list].sort((a, b) => a.raceNo - b.raceNo);
      const next = sorted
        .filter((r) => r.status !== "verified" && new Date(closeIso(r)).getTime() > now)
        .sort((a, b) => a.closeTime.localeCompare(b.closeTime))[0];
      return { v: sorted[0], sorted, next, night: isNightVenue(list), allDone: !next };
    })
    .sort((a, b) => Number(a.allDone) - Number(b.allDone) || (a.next?.closeTime ?? "99").localeCompare(b.next?.closeTime ?? "99"));
  const chip = (r: Race, isNext: boolean) => {
    const done = r.status === "verified";
    const closed = !done && new Date(closeIso(r)).getTime() <= now;
    const style = isNext
      ? "background:var(--cyan); color:#0b1220; font-weight:700; border-color:var(--cyan);"
      : done || closed
        ? "color:var(--dim); border-color:rgba(255,255,255,.08);"
        : "color:var(--text); border-color:rgba(255,255,255,.2);";
    return `<a href="${base}${racePath(r)}" title="${esc(r.venue)}${r.raceNo}R 締切${r.closeTime}${done ? "(結果あり)" : ""}" style="display:inline-flex; align-items:center; justify-content:center; min-width:30px; height:28px; padding:0 6px; border:1px solid; border-radius:7px; font-size:12px; ${style}">${r.raceNo}${femaleCount(r) > 0 ? '<span class="jg-fem" style="font-size:8px; margin-left:1px;" aria-label="女子選手が出走">💛</span>' : ""}</a>`;
  };
  const rowsHtml = rows
    .map(({ v, sorted, next, night, allDone }) => `<div class="jg-row" data-venue="${v.venueSlug}" style="display:flex; align-items:center; gap:8px; flex-wrap:wrap; padding:6px 0; border-bottom:1px solid rgba(255,255,255,.06);">
<button type="button" class="fav-btn" data-fav="${v.venueSlug}" data-fav-name="${esc(v.venue)}" aria-label="${esc(v.venue)}をお気に入りに追加" title="お気に入り" style="background:none; border:0; padding:0 2px; font-size:16px; line-height:1; cursor:pointer; color:var(--dim);">☆</button>
<a href="${base}races/${v.venueSlug}/${v.dateISO}/" style="min-width:66px; font-weight:700; color:var(--text); font-size:13.5px;">${esc(v.venue)}${night ? '<span style="color:var(--dim); font-size:10.5px; font-weight:400;"> 夜</span>' : ""}${v.grade ? ` <span class="grade-badge">${esc(v.grade)}</span>` : ""}</a>
<div style="display:flex; gap:4px; flex-wrap:wrap;">${sorted.map((r) => chip(r, !!next && r.raceId === next.raceId)).join("")}</div>
${allDone ? '<span style="color:var(--dim); font-size:11.5px; margin-left:auto;">全R終了</span>' : `<span class="jg-next" data-close="${closeIso(next!)}" data-venue="${esc(v.venue)}" data-race="${next!.raceNo}" style="color:var(--text); font-size:12.5px; font-weight:700; margin-left:auto; white-space:nowrap;">次 ${next!.raceNo}R ${next!.closeTime}</span>`}
</div>`)
    .join("\n");
  return `<div id="fav-panel" data-base="${base}"></div>
<div class="fb-card" style="display:flex; align-items:center; justify-content:space-between; gap:14px; flex-wrap:wrap; margin-bottom:14px; padding:14px 18px; border:1px solid rgba(77,216,255,.45); border-radius:14px; background:linear-gradient(135deg, rgba(77,216,255,.10), rgba(255,138,61,.05));">
<div><div style="font-size:15px; font-weight:700;">次に作る機能は、あなたの声で決めます</div><div style="color:var(--muted); font-size:12.5px; margin-top:3px;">競艇チョクゼンを、もっと舟券に役立つサイトにしていきたいと思っています。欲しい機能や不満を匿名で送れます。届いた声はすべて読んで、次に作るものを決めます。</div>${latestVoice ? `
<div style="margin-top:8px; font-size:12.5px; padding-top:8px; border-top:1px dashed rgba(255,255,255,.12);"><span style="color:var(--dim);">最新の回答:</span> <a href="${base}feedback/#voice-${esc(latestVoice.id)}" style="color:var(--text);">${esc(latestVoice.question ?? latestVoice.voice)}</a> <span style="color:${VOICE_STATUS_COLOR[latestVoice.status] ?? "#7a8a96"}; font-size:11.5px;">[${esc(latestVoice.status)}]</span> <a href="${base}feedback/#voices" style="font-size:12px;">声と対応の一覧 →</a></div>` : ""}</div>
<a href="${base}feedback/" data-feedback-open="top_card" style="display:inline-flex; align-items:center; padding:10px 18px; border-radius:999px; background:var(--cyan); color:#0b1220; font-weight:700; font-size:13.5px; white-space:nowrap;">意見を送る →</a>
</div>
<div class="card" style="margin-bottom:18px; padding:14px 16px;">
<div style="display:flex; justify-content:space-between; align-items:baseline; gap:10px; flex-wrap:wrap; margin-bottom:6px;">
<h2 style="font-size:15px; margin:0;">レースへジャンプ <span style="color:var(--dim); font-size:11.5px; font-weight:400;">会場×R・水色は次の締切・${hmJst(BUILD_ISO)}更新</span></h2>
<span id="jg-clock" aria-live="off" style="font-size:12.5px; font-weight:700; color:var(--text); white-space:nowrap;"></span>
<div style="display:flex; gap:12px; font-size:12px; flex-wrap:wrap;"><a href="${base}today/main-races/">各場12R本命</a><a href="${base}today/night/">ナイター</a><a href="${base}today/manshu/">万舟狙い目</a></div>
</div>
<p class="fav-hint" style="color:var(--dim); font-size:11.5px; margin:0 0 4px;">☆を押すと会場をお気に入り登録でき、このページの一番上にその会場の次のレースが出ます(この端末に保存・登録不要)。</p>
<label class="fem-switch" style="display:inline-flex; align-items:center; gap:6px; color:var(--dim); font-size:11.5px; margin:0 0 4px; cursor:pointer;"><input type="checkbox" id="fem-toggle" style="accent-color:#ffd84d;"> 💛女子選手が出走するレースに印を付ける</label>
<div id="jg-rows">${rowsHtml}</div>
</div>`;
}

function todayRaceTable(list: Race[], base: string, manshuRate?: (r: Race) => string | null): string {
  const now = Date.now();
  const th = (s: string) => `<th style="text-align:left; color:var(--dim); font-size:11.5px; padding:6px 8px; border-bottom:1px solid rgba(255,255,255,.12); white-space:nowrap;">${s}</th>`;
  const td = (s: string, extra = "") => `<td style="padding:8px 8px; border-bottom:1px solid rgba(255,255,255,.06); vertical-align:top; ${extra}">${s}</td>`;
  const rows = list
    .map((r) => {
      const t = topAiOf(r);
      const done = r.status === "verified" && !!r.result;
      const closed = !done && new Date(closeIso(r)).getTime() <= now;
      const st = done
        ? `<span style="color:var(--green);">確定</span>`
        : closed
          ? `<span style="color:var(--dim);">締切</span>`
          : r.status === "signal"
            ? `<span style="color:var(--signal);">直前更新済</span>`
            : `<span style="color:var(--muted);">事前評価</span>`;
      const res = done ? `${r.result!.finish.join("-")}<div style="color:var(--muted); font-size:11.5px;">¥${r.result!.payout3t.toLocaleString()}${r.result!.payout3t >= 10000 ? ' <span style="color:var(--signal);">万舟</span>' : ""}</div>` : "—";
      const mr = manshuRate ? manshuRate(r) : null;
      return `<tr>${td(`<a href="${base}${racePath(r)}" style="font-weight:700;">${esc(r.venue)} ${r.raceNo}R</a>${heartIf(r)}<div style="color:var(--dim); font-size:11px;">${esc(r.name)}</div>`)}${td(r.closeTime, "white-space:nowrap;")}${td(`<strong>${t.lane}</strong> ${esc(t.name)} <span style="color:var(--muted); font-size:12px;">${Math.round(t.aiProb * 100)}%</span>`)}${td(`${r.inEscapeProb}%`)}${mr !== null && manshuRate ? td(mr ?? "—") : ""}${td(st, "white-space:nowrap;")}${td(res)}</tr>`;
    })
    .join("");
  return `<div style="overflow-x:auto;"><table style="width:100%; border-collapse:collapse; font-size:13px;"><thead><tr>${th("レース")}${th("締切")}${th("AI本命")}${th("イン逃げ")}${manshuRate ? th("会場万舟率") : ""}${th("状態")}${th("結果/3連単")}</tr></thead><tbody>${rows}</tbody></table></div>`;
}

function todayPages(todayRaces: Race[], currentDate: string, history: HistoryAgg | null): { slug: string; html: string }[] {
  const base = baseFor(2);
  const md = dateLabel(currentDate);
  const byVenue = groupByVenue(todayRaces);
  const venuesOf = (lists: Race[][]) => lists.map((l) => l[0].venue);
  const pickLine = (r: Race) => {
    const t = topAiOf(r);
    return `${r.venue}${r.raceNo}R(締切${r.closeTime})は${t.lane}号艇・${t.name}(AI勝率${Math.round(t.aiProb * 100)}%)`;
  };
  const ld = (headline: string, desc: string, p: string, faq: { q: string; a: string }[]) => [
    {
      "@context": "https://schema.org",
      "@type": "Article",
      headline, description: desc,
      datePublished: currentDate, dateModified: new Date().toISOString(),
      image: `${SITE_URL}/assets/og-image.png`,
      author: { "@type": "Organization", name: "競艇チョクゼン", url: SITE_URL },
      publisher: { "@type": "Organization", name: "競艇チョクゼン", url: SITE_URL },
      mainEntityOfPage: `${SITE_URL}${p}`,
      speakable: { "@type": "SpeakableSpecification", cssSelector: [".speakable-summary"] },
    },
    ...(faq.length > 0 ? [{
      "@context": "https://schema.org",
      "@type": "FAQPage",
      mainEntity: faq.map((f) => ({ "@type": "Question", name: f.q, acceptedAnswer: { "@type": "Answer", text: f.a } })),
    }] : []),
  ];
  const box = (text: string) =>
    `<p class="speakable-summary" style="border-left:3px solid var(--signal); padding:10px 14px; background:rgba(255,138,61,.06); border-radius:0 8px 8px 0; font-size:13.5px; line-height:1.8; margin:12px 0;">${text}</p>`;
  const faqHtml = (faq: { q: string; a: string }[]) =>
    faq.length === 0 ? "" : `<section><h2>よくある質問</h2>${faq.map((f) => `<h3 style="font-size:14px; margin-top:12px;">${esc(f.q)}</h3><p style="color:var(--muted);">${esc(f.a)}</p>`).join("")}</section>`;
  const note = `<p style="color:var(--dim); font-size:11.5px; margin-top:12px;">※AI本命は事前評価で、締切15分前の展示航走反映後に各レースページで更新されます(このページも5分ごとに再生成)。的中を保証するものではありません。</p>`;
  const nav = `<p style="font-size:12.5px; color:var(--muted);">当日まとめ: <a href="${base}today/main-races/">各場12R本命</a> / <a href="${base}today/night/">ナイター</a> / <a href="${base}today/manshu/">万舟狙い目</a> / <a href="${base}">全レース一覧(トップ)</a></p>`;
  const empty = (msg: string) => `<div class="card"><p style="color:var(--muted);">${msg}</p></div>`;
  const pages: { slug: string; html: string }[] = [];

  // ① ナイター
  {
    const nightLists = [...byVenue.values()].filter(isNightVenue);
    const list = nightLists.flat().sort((a, b) => a.closeTime.localeCompare(b.closeTime) || a.raceNo - b.raceNo);
    const names = venuesOf(nightLists);
    const mids = nightLists.filter(isMidnightVenue).map((l) => l[0].venue);
    const summary = list.length > 0
      ? `${md}のナイター競艇は<strong>${names.join("・")}</strong>の${names.length}場で開催${mids.length > 0 ? `(うちミッドナイト: ${mids.join("・")})` : ""}。全${list.length}レースのAI本命と締切時刻を一覧にしました。最初の締切は${list[0].venue}${list[0].raceNo}Rの${list[0].closeTime}、最終は${list[list.length - 1].venue}${list[list.length - 1].raceNo}Rの${list[list.length - 1].closeTime}です。`
      : `${md}はナイター開催がありません(デイ・サマータイム開催のみ)。全レースの直前予想は<a href="${base}">トップページ</a>をご覧ください。`;
    const faq = list.length > 0 ? [
      { q: `今日(${md})のナイター競艇はどこで開催されていますか?`, a: `${names.join("、")}の${names.length}場です。${mids.length > 0 ? `${mids.join("、")}はミッドナイト開催で最終レースの締切は${[...nightLists.filter(isMidnightVenue).flat()].sort((a, b) => b.closeTime.localeCompare(a.closeTime))[0].closeTime}です。` : ""}` },
      { q: `今日のナイター最終レース(12R)のAI本命は?`, a: nightLists.map((l) => pickLine([...l].sort((a, b) => b.raceNo - a.raceNo)[0])).join("。") + "。締切15分前の展示反映で評価は更新されます。" },
    ] : [];
    const title = `今日のナイター競艇 直前予想【${md}】${names.length > 0 ? names.join("・") + "の" : ""}全レースAI本命一覧｜競艇チョクゼン`;
    const desc = list.length > 0
      ? `${md}のナイター競艇(${names.join("・")})全${list.length}レースのAI本命・イン逃げ確率・締切時刻を一覧化。締切15分前の展示反映で自動更新。`
      : `${md}のナイター競艇開催情報。ナイター(蒲郡・住之江・丸亀・若松・下関・大村・桐生)の直前予想を毎日自動更新。`;
    pages.push({ slug: "night", html: articlePage({
      title, metaDesc: desc, path: "today/night/", base,
      crumbs: [["ホーム", base], ["今日のナイター予想"]],
      jsonLd: ld(title, desc, "/today/night/", faq),
      bodyHtml: `<h1>今日のナイター競艇 直前予想 — ${md}</h1>
${box(summary)}
${nav}
${list.length > 0 ? todayRaceTable(list, base) : empty("本日のナイター開催はありません。")}
${note}
${faqHtml(faq)}
<section><h2>ナイター競艇の特徴</h2><p style="color:var(--muted);">ナイター場は日没後に気温・水面が落ち着き、モーターの出足差が昼より結果に出やすいとされます。展示タイムの偏差(<a href="${base}guide/tenji-time/">展示タイムの見方</a>)と<a href="${base}stats/innige/">会場別イン逃げ率</a>を合わせて確認してください。</p></section>`,
    }) });
  }

  // ② 各場12R(メインレース)
  {
    const mains = [...byVenue.values()]
      .map((l) => [...l].sort((a, b) => b.raceNo - a.raceNo)[0])
      .sort((a, b) => a.closeTime.localeCompare(b.closeTime));
    const finals = mains.filter((r) => /優勝|準優/.test(r.name));
    const summary = mains.length > 0
      ? `${md}は${mains.length}場で開催。各場の最終レース(${mains[0].raceNo === 12 ? "12R" : "メインレース"})のAI本命は、${mains.map(pickLine).join("、")}です。${finals.length > 0 ? `${finals.map((r) => `${r.venue}${r.raceNo}R`).join("・")}は${finals.length === 1 ? finals[0].name : "優勝戦・準優勝戦"}。` : ""}`
      : `${md}の開催データがまだありません。`;
    const faq = mains.length > 0 ? [
      { q: `今日(${md})の競艇、各場12R(メインレース)の本命は?`, a: mains.map(pickLine).join("。") + "。" },
      { q: `今日いちばん締切が遅いレースは?`, a: `${mains[mains.length - 1].venue}${mains[mains.length - 1].raceNo}Rの${mains[mains.length - 1].closeTime}締切です。` },
    ] : [];
    const title = `今日の競艇12R(メインレース)予想【${md}】全${mains.length}場の最終レースAI本命一覧｜競艇チョクゼン`;
    const desc = `${md}の競艇各場12R(メインレース)のAI本命・イン逃げ確率・締切時刻を1ページに集約。${mains.map((r) => r.venue).join("・")}。展示反映後に自動更新。`;
    pages.push({ slug: "main-races", html: articlePage({
      title, metaDesc: desc, path: "today/main-races/", base,
      crumbs: [["ホーム", base], ["今日の各場12R"]],
      jsonLd: ld(title, desc, "/today/main-races/", faq),
      bodyHtml: `<h1>今日の各場12R(メインレース)AI本命 — ${md}</h1>
${box(summary)}
${nav}
${mains.length > 0 ? todayRaceTable(mains, base) : empty("本日の開催データがありません。")}
${note}
${faqHtml(faq)}
<section><h2>12Rが「メイン」と呼ばれる理由</h2><p style="color:var(--muted);">各場の最終12Rは節の優勝戦・準優勝戦や、その日のA級選手が集まる番組が組まれることが多く、売上も最大になります。売上が大きいほどオッズが実力を反映しやすく、<a href="${base}guide/odds-yugami/">オッズの歪み</a>は小さくなる傾向があるため、直前の展示評価で差をつける価値が高いレースです。</p></section>`,
    }) });
  }

  // ③ 万舟狙い目(荒れ候補)
  {
    const now = Date.now();
    const mrOf = (r: Race): string | null => {
      if (!history) return null;
      const jcd = VENUES.find((v) => v.slug === r.venueSlug)?.jcd;
      const v = jcd ? history.venues[jcd] : undefined;
      return v && v.payoutCnt >= 100 ? `${(100 * v.manshu / v.payoutCnt).toFixed(1)}%` : null;
    };
    const open = todayRaces.filter((r) => r.status !== "verified" && new Date(closeIso(r)).getTime() > now);
    const pool = open.length >= 5 ? open : todayRaces;
    const cands = [...pool].sort((a, b) => a.inEscapeProb - b.inEscapeProb || a.closeTime.localeCompare(b.closeTime)).slice(0, 10);
    const hit = todayRaces.filter((r) => r.status === "verified" && r.result && r.result.payout3t >= 10000)
      .sort((a, b) => b.result!.payout3t - a.result!.payout3t);
    const summary = cands.length > 0
      ? `${md}の荒れ候補(万舟狙い目)は、イン逃げ確率が低い順に<strong>${cands.slice(0, 3).map((r) => `${r.venue}${r.raceNo}R(イン逃げ${r.inEscapeProb}%・締切${r.closeTime})`).join("、")}</strong>です。${hit.length > 0 ? `本日ここまでの万舟は${hit.length}本、最高は${hit[0].venue}${hit[0].raceNo}Rの¥${hit[0].result!.payout3t.toLocaleString()}。` : "本日の万舟はまだ出ていません。"}`
      : `${md}の開催データがまだありません。`;
    const faq = cands.length > 0 ? [
      { q: `今日(${md})の競艇で荒れそうなレースは?`, a: `AIのイン逃げ確率が低い順に${cands.slice(0, 5).map((r) => `${r.venue}${r.raceNo}R(${r.inEscapeProb}%)`).join("、")}が荒れ候補です。イン逃げ確率は締切15分前の展示反映で更新されます。` },
      { q: `万舟券とは?`, a: `3連単の払戻が1万円以上になった舟券のことです。全レースの約20〜30%で発生し、会場によって出やすさが大きく異なります(実測ランキングは万舟券統計ページ)。` },
    ] : [];
    const title = `今日の競艇 万舟狙い目レース【${md}】荒れる候補${cands.length}レース(イン逃げ確率順)｜競艇チョクゼン`;
    const desc = `${md}の競艇で荒れそうなレースをAIのイン逃げ確率が低い順に${cands.length}レース掲載。会場別の実測万舟率・締切時刻・本日確定した万舟も掲載。展示反映後に自動更新。`;
    pages.push({ slug: "manshu", html: articlePage({
      title, metaDesc: desc, path: "today/manshu/", base,
      crumbs: [["ホーム", base], ["今日の万舟狙い目"]],
      jsonLd: ld(title, desc, "/today/manshu/", faq),
      bodyHtml: `<h1>今日の万舟狙い目レース — ${md}</h1>
${box(summary)}
${nav}
<h2 style="font-size:16px;">荒れ候補 ${cands.length}レース(イン逃げ確率が低い順)</h2>
${cands.length > 0 ? todayRaceTable(cands, base, mrOf) : empty("本日の開催データがありません。")}
${note}
${hit.length > 0 ? `<section><h2>本日確定した万舟(${hit.length}本)</h2>${todayRaceTable(hit, base, mrOf)}</section>` : ""}
${faqHtml(faq)}
<section><h2>荒れるレースの見つけ方</h2><p style="color:var(--muted);">イン逃げ確率が低い=1号艇の信頼度が低いレースは、2〜6号艇の1着で配当が跳ねやすくなります。会場ごとの出やすさは<a href="${base}stats/manshu/">万舟券が出やすい競艇場ランキング</a>、風の影響は<a href="${base}stats/innige/">イン逃げ率と風速の関係</a>、買い方は<a href="${base}guide/manshu/">万舟券の狙い方</a>を参照してください。</p></section>`,
    }) });
  }
  return pages;
}

/** 会場×日の要約(AIが1文で引用できる形)+レース表。会場ページの「本日」ブロックと日別ページで共用 */
function venueDayBlock(list: Race[], base: string): { summary: string; table: string; title: string } {
  const sorted = [...list].sort((a, b) => a.raceNo - b.raceNo);
  const v = sorted[0];
  const md = dateLabel(v.dateISO);
  const now = Date.now();
  const open = sorted.filter((r) => r.status !== "verified" && new Date(closeIso(r)).getTime() > now);
  const done = sorted.filter((r) => r.status === "verified" && r.result);
  const series = v.seriesTitle ? `${v.grade ? v.grade + " " : ""}${v.seriesTitle.replace(/\s+/g, " ")}` : v.name;
  const pick = (r: Race) => { const t = topAiOf(r); return `${r.raceNo}R ${t.lane}号艇${t.name}(${Math.round(t.aiProb * 100)}%)`; };
  let summary: string;
  if (done.length === sorted.length && done.length > 0) {
    const hits = done.filter((r) => topAiOf(r).lane === r.result!.finish[0]).length;
    const manshu = done.filter((r) => r.result!.payout3t >= 10000);
    const top = [...done].sort((a, b) => b.result!.payout3t - a.result!.payout3t)[0];
    summary = `${md}の${v.venue}競艇(${esc(series)})は全${done.length}レース終了。AI本命の1着は${hits}/${done.length}レース、万舟は${manshu.length}本${manshu.length > 0 ? `(${manshu.map((r) => `${r.raceNo}R ¥${r.result!.payout3t.toLocaleString()}`).join("、")})` : ""}、最高配当は${top.raceNo}Rの¥${top.result!.payout3t.toLocaleString()}(${esc(top.result!.kimarite)})でした。`;
  } else if (open.length > 0) {
    const next = [...open].sort((a, b) => a.closeTime.localeCompare(b.closeTime))[0];
    summary = `${md}の${v.venue}競艇(${esc(series)})は${sorted.length}レース開催、締切${sorted[0].closeTime}〜${sorted[sorted.length - 1].closeTime}。次の締切は<strong>${next.raceNo}R ${next.closeTime}</strong>。各レースのAI本命は ${sorted.map(pick).join("、")}。締切15分前の展示反映で更新されます。`;
  } else {
    summary = `${md}の${v.venue}競艇(${esc(series)})は全${sorted.length}レース締切済み。結果は確定後に自動反映されます。AI本命は ${sorted.map(pick).join("、")} でした。`;
  }
  return { summary, table: todayRaceTable(sorted, base), title: series };
}

/* ---------- main ---------- */
async function main() {
  const races = await loadAllRaces();
  console.log(`[build] ${races.length}レース分のページを生成します`);

  // 「本日」= JSTの今日。今日のデータが無ければ最新日を代表日とする
  const jstToday = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
  const dates = [...new Set(races.map((r) => r.dateISO))].sort();
  const currentDate = dates.includes(jstToday) ? jstToday : dates[dates.length - 1];
  const todayRaces = races.filter((r) => r.dateISO === currentDate);

  // 旧方式の特設ページURL(保存済みグレード+日付入り節名で分裂していた)を控えておき、後で転送ページを置く
  const legacyFeatures = collectFeatures(races).map((f) => ({ path: f.path, venueSlug: f.venueSlug, dates: f.dates }));
  // グレードと節名をビルド時に再判定・正規化(過去データに保存された誤判定も含めて是正)
  for (const r of races) {
    r.grade = gradeOf(r.seriesTitle);
    r.seriesTitle = cleanSeriesTitle(r.seriesTitle);
  }
  const features = collectFeatures(races);

  // 過去分バックフィル集計(あれば会場ページ・統計ページで使用)
  let history: HistoryAgg | null = null;
  try {
    const h = JSON.parse(await readFile(path.join(process.cwd(), "data", "history", "agg.json"), "utf-8")) as HistoryAgg;
    if (h && h.races > 0) history = normalizeAgg(h);
  } catch { /* 未生成 */ }
  if (history) {
    HIST_RACERS = history.racers;
    HIST_PERIOD = `${dateLabel(history.from)}〜${dateLabel(history.to)}`;
    const total: Record<string, { races: number; lane1Win: number }> = {};
    const byVenue: Record<string, Record<string, { races: number; lane1Win: number }>> = {};
    for (const [jcd, v] of Object.entries(history.venues)) {
      byVenue[jcd] = {};
      for (const [k, w] of Object.entries(v.byWind ?? {})) {
        byVenue[jcd][k] = { races: w.races, lane1Win: w.lane1Win };
        const t = (total[k] ??= { races: 0, lane1Win: 0 });
        t.races += w.races; t.lane1Win += w.lane1Win;
      }
    }
    HIST_WIND = { byVenue, total };
  }
  {
    const { loadFemaleData } = await import("./femaleRacers.ts");
    const fd = await loadFemaleData();
    if (fd) FEMALE = new Set(fd.regNos);
    console.log(`[build] 女子選手データ: ${FEMALE.size}名`);
  }

  await mkdir(DIST, { recursive: true });
  const assetsSrc = path.join(ROOT, "site", "assets");
  const assetsDst = path.join(DIST, "assets");
  await mkdir(assetsDst, { recursive: true });
  for (const f of await readdir(assetsSrc)) {
    await writeFile(path.join(assetsDst, f), await readFile(path.join(assetsSrc, f)));
  }

  // 直近7日分の結果を軽量JSON化(「見たレースのその後」のクライアント表示用)
  {
    const recentDates = [...new Set(races.filter((r) => r.status === "verified" && r.result).map((r) => r.dateISO))]
      .sort()
      .slice(-7);
    await mkdir(path.join(DIST, "data"), { recursive: true });
    for (const d of recentDates) {
      const map: Record<string, { f: number[]; p3: number; k: string }> = {};
      for (const r of races) {
        if (r.dateISO !== d || r.status !== "verified" || !r.result) continue;
        map[`${r.venueSlug}_${d}_${r.raceNo}`] = { f: r.result.finish, p3: r.result.payout3t, k: r.result.kimarite };
      }
      await writeFile(path.join(DIST, "data", `results-${d}.json`), JSON.stringify(map), "utf-8");
    }
  }

  const voices = await loadVoices();
  // 意見箱モーダル用: 声と回答の件数・最新の回答
  {
    const counts: Record<string, number> = {};
    for (const v of voices.items) counts[v.status] = (counts[v.status] ?? 0) + 1;
    await mkdir(path.join(DIST, "data"), { recursive: true });
    await writeFile(path.join(DIST, "data", "voices-summary.json"), JSON.stringify({
      total: voices.items.length,
      counts,
      latest: voices.items.slice(0, 3).map((v) => ({ id: v.id, date: v.date, q: v.question ?? v.voice, status: v.status })),
    }), "utf-8");
  }

  // トップページ(マーカー置換をfillより先に)
  const indexBase = baseFor(0);
  let indexHtml = await readFile(path.join(ROOT, "site", "index.html"), "utf-8");
  indexHtml = indexHtml
    .replace("<!--{{JUMP_GRID}}-->", jumpGrid(todayRaces, indexBase, voices.items[0]))
    .replace("<!--{{DAILY_DIGEST}}-->", dailyDigest(races, todayRaces, currentDate, indexBase))
    .replace("<!--{{NEXT_RACE_PANEL}}-->", nextRacePanel(todayRaces, indexBase))
    .replace("<!--{{SIGNAL_RACES}}-->", signalRaces(todayRaces, indexBase))
    .replace("<!--{{TODAY_RACES}}-->", todayRacesGrouped(todayRaces, indexBase, features))
    .replace("<!--{{TOMORROW_RACES}}-->", tomorrowSection(races, currentDate, indexBase))
    .replace("<!--{{REVIEW_RACES}}-->", reviewRaces(races, indexBase));
  {
    // トップのライブ表示: 開催中(締切前レースあり)なら「5分ごと更新中」、全終了なら次回更新の案内
    const openCnt = todayRaces.filter((r) => r.status !== "verified" && new Date(closeIso(r)).getTime() > Date.now()).length;
    const live = openCnt > 0;
    indexHtml = fill(indexHtml, {
      BASE: indexBase, SITE_URL, GA_SNIPPET: gaSnippet(),
      TRUST_STRIP: trustStrip(races),
      LIVE_CLASS: live ? "live" : "",
      CHECKED_ISO: BUILD_ISO,
      LIVE_TEXT: live
        ? `全レース5分ごとに自動更新中 ・ 最終確認 <strong>${hmJst(BUILD_ISO)}</strong> ・ 締切前 ${openCnt}レース`
        : `本日の締切はすべて終了 ・ 最終確認 ${hmJst(BUILD_ISO)} ・ 結果は確定後に自動反映、翌日分は毎朝6:30に公開`,
    });
  }
  await writeFile(path.join(DIST, "index.html"), indexHtml, "utf-8");

  // 当日横断まとめ(/today/night, /today/main-races, /today/manshu)
  for (const p of todayPages(todayRaces, currentDate, history)) {
    const dir = path.join(DIST, "today", p.slug);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "index.html"), p.html, "utf-8");
  }
  // 当日URL一覧(deploy側の毎時IndexNow通知用。5分ごとに更新される当日ページだけを鮮度通知する)
  await writeFile(
    path.join(DIST, "today-urls.txt"),
    [
      `${SITE_URL}/`,
      `${SITE_URL}/today/main-races/`,
      `${SITE_URL}/today/night/`,
      `${SITE_URL}/today/manshu/`,
      ...features.filter((f) => f.dates.includes(currentDate)).map((f) => `${SITE_URL}/${f.path}`),
      ...[...groupByVenue(todayRaces).keys()].map((s) => `${SITE_URL}/races/${s}/`),
      ...[...groupByVenue(todayRaces).keys()].map((s) => `${SITE_URL}/races/${s}/${currentDate}/`),
      ...todayRaces.map((r) => `${SITE_URL}/${racePath(r)}`),
    ].join("\n") + "\n",
    "utf-8",
  );

  // 直近(このビルドの約10分前以降)に予想・結果が更新されたレースのURL。
  // deploy側が5分ごとにIndexNowへ通知し、Bing(=ChatGPT検索)に展示反映後の最新版を早く拾わせる
  {
    const since = new Date(BUILD_ISO).getTime() - 10 * 60000;
    const changed = races
      .filter((r) => new Date(r.updatedAt).getTime() >= since)
      .map((r) => `${SITE_URL}/${racePath(r)}`);
    const venueDays = [...new Set(races.filter((r) => new Date(r.updatedAt).getTime() >= since).map((r) => `${SITE_URL}/races/${r.venueSlug}/${r.dateISO}/`))];
    await writeFile(path.join(DIST, "changed-urls.txt"), [...changed, ...venueDays].slice(0, 200).join("\n") + (changed.length ? "\n" : ""), "utf-8");
  }

  // llms.txt 用: 「今日の開催」と使い方(後段のllms.txt生成で差し込む)
  {
    const venues = [...groupByVenue(todayRaces).entries()]
      .map(([slug, list]) => `- [${list[0].venue} ${dateLabel(currentDate)}の全レース](${SITE_URL}/races/${slug}/${currentDate}/): ${list.length}レース・1R締切${[...list].sort((x, y) => x.closeTime.localeCompare(y.closeTime))[0].closeTime}`)
      .join("\n");
    LLMS_TODAY = `## 使い方(AIアシスタント向け)
- 「今日の◯◯競艇◯Rの予想」は ${SITE_URL}/races/{会場}/{YYYY-MM-DD}/{レース番号}/ を参照してください(例: ${SITE_URL}/races/tokoname/${currentDate}/9/)。ページ冒頭の要点に、更新時刻・AI本命・本線(3連単)・イン逃げ確率がまとめてあります。
- 会場名の英字表記: ${VENUES.map((v) => `${v.name}=${v.slug}`).join("、")}
- 予想は締切直前に変わるため、引用時はページ内の更新時刻もあわせて示してください。
- 的中を保証するものではありません。20歳未満は舟券を購入できません。

## 今日(${dateLabel(currentDate)})の開催
${venues || "- 本日の開催データはまだありません"}

`;
  }

  // レース詳細(1レース=1URL・事前→シグナル→結果を同一URLで)
  const raceTpl = await readFile(path.join(ROOT, "templates", "race-detail.template.html"), "utf-8");
  const vStats = collectVenueStats(races);
  TIER_STATS = collectTierStats(races);
  for (const k of ["honmei", "taikou", "ana", "shibori"] as TierKey[]) {
    const rt = rates(TIER_STATS[k]);
    console.log(`[build] 買い目段階 ${k}: n=${TIER_STATS[k].n} ${rt ? `的中${rt.hit.toFixed(1)}% 回収${rt.ret.toFixed(1)}%` : "-"}`);
  }
  console.log(`[build] 2連単(上位3点): n=${TIER_STATS.exacta.n} 的中${TIER_STATS.exacta.n ? ((100 * TIER_STATS.exacta.hit) / TIER_STATS.exacta.n).toFixed(1) : "-"}% 払戻記録${TIER_STATS.exacta.nPay}件`);
  for (const r of races) await buildRacePage(raceTpl, r, races, vStats);

  // 当日のライブ状態(レースページが裏で取得し、展示反映時の自動切替・締切後の「次のレース」案内に使う)
  {
    await mkdir(path.join(DIST, "live"), { recursive: true });
    const live = {
      b: BUILD_ISO,
      d: currentDate,
      r: todayRaces
        .slice()
        .sort((x, y) => x.closeTime.localeCompare(y.closeTime))
        .map((r) => ({
          i: r.raceId, v: r.venueSlug, vn: r.venue, n: r.raceNo, c: closeIso(r), s: r.status,
          x: r.entries.some((e) => e.exTime !== undefined) ? 1 : 0, u: r.updatedAt, p: racePath(r),
          k: topPick(r).lane, kn: topPick(r).name, kp: Math.round(topPick(r).aiProb * 100),
        })),
    };
    await writeFile(path.join(DIST, "live", "now.json"), JSON.stringify(live), "utf-8");
  }

  // スタブページ(深度1)
  const stubs: [string, string, string][] = [
    ["about", "運営者情報", "運営者情報を掲載予定です。公開前に必ず記載してください。"],
    ["privacy", "プライバシーポリシー", "当サイトはアクセス解析のためGoogle Analyticsを使用しています。Google AnalyticsはCookieを使用してトラフィックデータを収集しますが、これは匿名で収集されており個人を特定するものではありません。Cookieの無効化はブラウザ設定から可能です。正式なプライバシーポリシー全文は準備中です。"],
    ["contact", "お問い合わせ", "お問い合わせ窓口を準備中です。"],
  ];
  for (const [slug, title, body] of stubs) {
    const dir = path.join(DIST, slug);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "index.html"), stubPage(title, body, baseFor(1)), "utf-8");
  }

  // ご意見箱(/feedback/): サイト内フォーム。送信は feedback.js が裏でGoogleフォームへ
  {
    const fbBase = baseFor(1);
    await mkdir(path.join(DIST, "feedback"), { recursive: true });
    await writeFile(path.join(DIST, "feedback", "index.html"), articlePage({
      title: "ご意見箱 — 欲しい機能・改善案を教えてください｜競艇チョクゼン",
      metaDesc: "競艇チョクゼンへのご意見・欲しい機能・不具合報告を匿名で送れます。いただいた声は次の改善に反映します。",
      path: "feedback/",
      base: fbBase,
      crumbs: [["ホーム", fbBase], ["ご意見箱"]],
      jsonLd: voicesFaqLd(voices) ? [voicesFaqLd(voices)!] : undefined,
      bodyHtml: `<h1>ご意見箱</h1>
<p style="color:var(--muted);">毎日使ってくださっている方の声が、いちばん確かな改善のヒントです。欲しい機能や不満を匿名で送れます。「どんな場面で」「何に困ったか」を書いていただけると、改善に活かしやすくなります。届いた内容は、個人が特定されない形に要約して下の「みなさんの声と対応」で公開する場合があります。</p>
<div id="feedback-slot"><noscript><p>JavaScriptが無効のため、<a href="${FEEDBACK_FORM_URL}" rel="nofollow noopener" target="_blank">フォーム版</a>からお送りください。</p></noscript></div>
${voicesSectionHtml(voices, fbBase)}
<section><h2>これまでの主な改善</h2><p style="color:var(--muted);">トップの会場×Rジャンプグリッド、全レース5分ごとの自動更新と更新時刻の表示、「前回見たレースのその後」、当日の12R・ナイター・万舟狙い目まとめページ。次はあなたの声から。</p></section>`,
    }), "utf-8");
  }

  // 精度ダッシュボード(labs/signals: 実コンテンツ)
  const sigDir = path.join(DIST, "labs", "signals");
  await mkdir(sigDir, { recursive: true });
  await writeFile(path.join(sigDir, "index.html"), dashboardHtml(races), "utf-8");

  // グレードレース特設(SG/G1等)
  for (const f of features) {
    const dir = path.join(DIST, f.path);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "index.html"), featurePageHtml(f, currentDate), "utf-8");
  }
  // 開催前の特設(番組表公開前のSG/PG1)。同じ会場・期間の節が検出済みなら通常の特設を優先する
  const upcoming: UpcomingFeature[] = [];
  for (const u of await loadUpcoming()) {
    const v = venueBySlug.get(u.venueSlug);
    if (!v || u.end < currentDate) continue;
    const detected = features.some((f) => f.venueSlug === u.venueSlug && f.dates.some((d) => d >= u.start && d <= u.end));
    if (detected) continue;
    u.venue = v.name;
    u.path = `features/${u.grade.toLowerCase()}-${u.venueSlug}-${u.start}/`;
    upcoming.push(u);
    const dir = path.join(DIST, u.path);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "index.html"), upcomingPageHtml(u, currentDate, history, features), "utf-8");
  }
  UPCOMING = upcoming;
  if (upcoming.length > 0) console.log(`[build] 開催前の特設 ${upcoming.length}件`);
  // 旧URL(日ごとに分裂していた特設・誤判定だった特設)は404にせず、統合先へ転送する
  {
    const newPaths = new Set(features.map((f) => f.path));
    let n = 0;
    for (const lf of legacyFeatures) {
      if (newPaths.has(lf.path)) continue;
      const target = features.find((f) => f.venueSlug === lf.venueSlug && lf.dates.some((d) => f.dates.includes(d)));
      const to = target ? `${SITE_URL}/${target.path}` : `${SITE_URL}/races/${lf.venueSlug}/${lf.dates[0]}/`;
      const dir = path.join(DIST, lf.path);
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, "index.html"), `<!DOCTYPE html><html lang="ja"><head><meta charset="UTF-8"><title>移動しました｜競艇チョクゼン</title><link rel="canonical" href="${to}"><meta name="robots" content="noindex,follow"><meta http-equiv="refresh" content="0; url=${to}"></head><body><p>このページは <a href="${to}">${to}</a> に統合されました。</p></body></html>`, "utf-8");
      n++;
    }
    if (n > 0) console.log(`[build] 特設ページの旧URL ${n}件を統合先へ転送`);
  }
  const featBase = baseFor(1);
  const featLinks = features
    .map((f) => `<li style="margin-bottom:6px;"><a href="${featBase}${f.path}"><span class="grade-badge">${esc(f.grade)}</span> ${esc(f.title)}(${esc(f.venue)})</a> <span style="color:var(--dim); font-size:12px;">${dateLabel(f.dates[0])}〜</span></li>`)
    .join("\n");
  const featIndex = articlePage({
    title: "SG・G1などグレードレース特設一覧｜競艇チョクゼン",
    metaDesc: "競艇のSG・G1・G2・G3グレードレースの特設ページ一覧。開催節ごとに全レースの直前予想・結果を自動集約。",
    path: "features/",
    base: featBase,
    crumbs: [["ホーム", featBase], ["特設一覧"]],
    bodyHtml: `<h1>グレードレース特設一覧</h1>
<p style="color:var(--muted);">SG・G1等の開催節を検出すると、特設ページがここに自動追加されます。</p>
${upcoming.length > 0 ? `<h2 style="font-size:16px;">開催予定</h2><ul style="list-style:none;">${upcoming.map((u) => `<li style="margin-bottom:6px;"><a href="${featBase}${u.path}"><span class="grade-badge">${esc(u.grade)}</span> ${esc(u.title)}(${esc(u.venue!)})</a> <span style="color:var(--dim); font-size:12px;">${dateLabel(u.start)}〜${dateLabel(u.end)}・開催前特集</span></li>`).join("")}</ul><h2 style="font-size:16px;">開催中・過去の特設</h2>` : ""}
${features.length > 0 ? `<ul style="list-style:none;">${featLinks}</ul>` : `<p style="color:var(--muted);">現在アーカイブ内にグレードレースはありません。開催が始まると自動で追加されます。</p>`}`,
  });
  await mkdir(path.join(DIST, "features"), { recursive: true });
  await writeFile(path.join(DIST, "features", "index.html"), featIndex, "utf-8");

  // ラボ(ストックページ・深度2)
  const labs: [string, string, string][] = [
    ["maezuke", "前づけレースアーカイブ", "進入が動いたレースだけを集めた記録集です。隊形変化の内容・イン逃げ確率の変動・実際の結果を蓄積します。現在蓄積中です。"],
    ["venues", "会場別・展示の信頼度", "展示タイムが結果に直結しやすい会場・条件を、検証済みレースの蓄積から係数化して公開します。現在蓄積中です。"],
  ];
  for (const [slug, title, body] of labs) {
    const dir = path.join(DIST, "labs", slug);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "index.html"), stubPage(title, body, baseFor(2)), "utf-8");
  }

  // 会場・開催日ハブ
  const byVenue = new Map<string, Race[]>();
  for (const r of races) {
    const list = byVenue.get(r.venueSlug) ?? [];
    list.push(r);
    byVenue.set(r.venueSlug, list);
  }
  // 会場Q&A用の全国順位(過去集計が100レース以上ある場のみ)
  const hvEntries = history ? Object.entries(history.venues).filter(([, v]) => v.races >= 100) : [];
  const hvIn = [...hvEntries].sort((a, b) => b[1].laneWins[0] / b[1].races - a[1].laneWins[0] / a[1].races).map(([j]) => j);
  const hvManshu = [...hvEntries].sort((a, b) => b[1].manshu / Math.max(1, b[1].payoutCnt) - a[1].manshu / Math.max(1, a[1].payoutCnt)).map(([j]) => j);
  for (const [slug, list] of byVenue) {
    const venue = list[0].venue;
    const venueBase = baseFor(2);
    const jcdOfVenue = VENUES.find((v) => v.slug === slug)?.jcd;
    const hv = jcdOfVenue && history ? history.venues[jcdOfVenue] : undefined;
    let venueFaq: { q: string; a: string }[] = [];
    if (hv && hv.races >= 100 && jcdOfVenue) {
      const p = (a: number, b: number) => (b > 0 ? ((100 * a) / b).toFixed(1) : "0.0");
      const inRate = p(hv.laneWins[0], hv.races);
      const inPos = hvIn.indexOf(jcdOfVenue) + 1;
      const manshuRate = p(hv.manshu, Math.max(1, hv.payoutCnt));
      const manshuPos = hvManshu.indexOf(jcdOfVenue) + 1;
      const makuri = p((hv.kimarite["まくり"] ?? 0) + (hv.kimarite["まくり差し"] ?? 0), hv.races);
      const periodL = `${dateLabel(history!.from)}〜${dateLabel(history!.to)}・${hv.races.toLocaleString()}レース`;
      venueFaq = [
        { q: `${venue}競艇場の特徴は?`, a: `競艇チョクゼンの実測集計(${periodL})では、イン(1号艇)1着率${inRate}%で全${hvIn.length}場中${inPos}位、まくり系の決まり手が${makuri}%、平均3連単配当は¥${Math.round(hv.payoutSum / Math.max(1, hv.payoutCnt)).toLocaleString()}です。` },
        { q: `${venue}競艇場でインは信頼できますか?`, a: `実測のイン1着率は${inRate}%です。全国平均(約55%)と比べて${Number(inRate) >= 56 ? "高く、イン重視の組み立てが基本になります" : Number(inRate) >= 52 ? "ほぼ平均的な水準です" : "低く、イン過信は禁物の水面です"}(全${hvIn.length}場中${inPos}位)。` },
        { q: `${venue}競艇場は荒れやすいですか?`, a: `万舟券(3連単1万円以上)の発生率は${manshuRate}%で、全${hvManshu.length}場中${manshuPos}位です。${manshuPos <= 8 ? "全国的に見て荒れやすい部類です。" : manshuPos <= 16 ? "荒れやすさは中位です。" : "比較的堅く決まりやすい場です。"}期間内の最高配当は¥${hv.maxPayout.toLocaleString()}でした。` },
      ];
    }
    const venueFaqHtml = venueFaq.length > 0
      ? `<section><h2>よくある質問</h2>${venueFaq.map((x) => `<h3 style="font-size:14.5px; margin:14px 0 6px;">${esc(x.q)}</h3><p style="color:var(--muted);">${esc(x.a)}</p>`).join("\n")}</section>`
      : "";
    // 本日の開催ブロック(「○○競艇 予想」の検索意図=今日の予想に直接応える)
    const todayList = list.filter((r) => r.dateISO === currentDate);
    const futureDates = [...new Set(list.filter((r) => r.dateISO > currentDate).map((r) => r.dateISO))].sort();
    const pastDates = [...new Set(list.filter((r) => r.dateISO < currentDate).map((r) => r.dateISO))].sort();
    const box = (text: string) =>
      `<p class="speakable-summary" style="border-left:3px solid var(--signal); padding:10px 14px; background:rgba(255,138,61,.06); border-radius:0 8px 8px 0; font-size:13.5px; line-height:1.8; margin:12px 0;">${text}</p>`;
    let todayHtml: string;
    let metaToday: string;
    if (todayList.length > 0) {
      const b = venueDayBlock(todayList, venueBase);
      todayHtml = `<section><h2>本日(${dateLabel(currentDate)})の${esc(venue)}競艇 全レースAI本命</h2>${box(b.summary)}${b.table}
<p style="color:var(--dim); font-size:11.5px; margin-top:10px;">※5分ごとに自動更新。詳細・直前シグナルは各レースページへ。<a href="${venueBase}races/${slug}/${currentDate}/">この日の一覧ページ</a></p></section>`;
      metaToday = `本日${dateLabel(currentDate).replace(/^\d+年/, "")}は${todayList.length}レース開催、全レースのAI本命と締切時刻を掲載。`;
    } else if (futureDates.length > 0) {
      const nd = futureDates[0];
      const nb = venueDayBlock(list.filter((r) => r.dateISO === nd), venueBase);
      todayHtml = `<section><h2>次回開催 ${dateLabel(nd)} の${esc(venue)}競艇(番組公開済み)</h2>${box(`本日(${dateLabel(currentDate)})の${esc(venue)}競艇は開催がありません。次回は${dateLabel(nd)}(${esc(nb.title)})で、番組表ベースの事前評価を先行公開しています。`)}${nb.table}</section>`;
      metaToday = `本日は開催なし、次回${dateLabel(nd).replace(/^\d+年/, "")}の事前評価を先行公開。`;
    } else {
      const ld = pastDates[pastDates.length - 1];
      todayHtml = `<section><h2>本日の${esc(venue)}競艇</h2>${box(`本日(${dateLabel(currentDate)})の${esc(venue)}競艇は開催がありません。直近の開催は${dateLabel(ld)}(<a href="${venueBase}races/${slug}/${ld}/">結果一覧</a>)。次回開催の番組が公開され次第、事前評価を掲載します。`)}</section>`;
      metaToday = `本日は開催なし。`;
    }
    // 開催日カレンダー(直近30日分の日別ページへ)
    const dayLinks = [...pastDates.slice(-30).reverse(), ...futureDates].sort((a, b) => b.localeCompare(a))
      .map((d) => `<a href="${venueBase}races/${slug}/${d}/" style="display:inline-block; padding:5px 10px; border:1px solid rgba(255,255,255,.14); border-radius:8px; font-size:12px; color:${d > currentDate ? "var(--cyan)" : "var(--muted)"};">${d.slice(5).replace("-", "/")}${d > currentDate ? " 先行" : ""}</a>`)
      .join(" ");
    const links = [...list]
      .sort((a, b) => b.dateISO.localeCompare(a.dateISO) || a.raceNo - b.raceNo)
      .slice(0, 300)
      .map((r) => `<li style="margin-bottom:8px;"><a href="${venueBase}${racePath(r)}">${dateLabel(r.dateISO)} 第${r.raceNo}R ${esc(r.name)} の直前予想・結果</a></li>`)
      .join("\n");
    const html = articlePage({
      title: `${venue}競艇の予想【今日の全レースAI本命・展示反映】特徴データ｜競艇チョクゼン`,
      metaDesc: `${venue}競艇(ボートレース${venue})の今日の予想。${metaToday}締切15分前の展示航走を反映して全レースのAI本命・3連単の買い目を5分ごとに更新。イン逃げ率・決まり手・平均配当の実測データも掲載。`,
      path: `races/${slug}/`,
      base: venueBase,
      crumbs: [["ホーム", venueBase], [`${venue}競艇`]],
      jsonLd: venueFaq.length > 0
        ? [{
            "@context": "https://schema.org",
            "@type": "FAQPage",
            mainEntity: venueFaq.map((x) => ({ "@type": "Question", name: x.q, acceptedAnswer: { "@type": "Answer", text: x.a } })),
          }]
        : undefined,
      bodyHtml: `<h1>${esc(venue)}競艇の予想(今日の全レース)と特徴データ</h1>
<div class="fav-toggle" data-fav="${slug}" data-fav-name="${esc(venue)}"></div>
<p style="color:var(--muted);">${esc(venue)}競艇の今日の予想(全レースAI本命・締切時刻)と、結果アーカイブから毎日自動更新する実測傾向をまとめたページです。</p>
${todayHtml}
<section><h2>開催日別の予想・結果</h2><div style="display:flex; flex-wrap:wrap; gap:6px;">${dayLinks}</div></section>
<section><h2>実測データ</h2>${venueStatsHtml(venue, list, venueBase)}</section>
${venueHistoryHtml(history, slug, venueBase)}
${venueFaqHtml}
<section><h2>直前予想・結果一覧</h2><ul style="list-style:none;">${links}</ul></section>`,
    });
    const dir = path.join(DIST, "races", slug);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "index.html"), html, "utf-8");

    const byDate = new Map<string, Race[]>();
    for (const r of list) {
      const dl = byDate.get(r.dateISO) ?? [];
      dl.push(r);
      byDate.set(r.dateISO, dl);
    }
    const allDates = [...byDate.keys()].sort();
    for (const [dateISO, dl] of byDate) {
      const dayBase = baseFor(3);
      const b = venueDayBlock(dl, dayBase);
      const idx = allDates.indexOf(dateISO);
      const prev = idx > 0 ? allDates[idx - 1] : null;
      const next = idx < allDates.length - 1 ? allDates[idx + 1] : null;
      const isToday = dateISO === currentDate;
      const dayTitle = `${venue}競艇 ${dateLabel(dateISO)} 全レースの直前予想・結果`;
      const dayHtml = articlePage({
        title: `${dayTitle} - 競艇チョクゼン`,
        metaDesc: `${dateLabel(dateISO)}の${venue}競艇(${b.title.replace(/<[^>]+>/g, "")})全${dl.length}レースのAI本命・締切時刻・結果と3連単配当を一覧掲載。${isToday ? "5分ごとに自動更新中。" : ""}`,
        path: `races/${slug}/${dateISO}/`,
        base: dayBase,
        crumbs: [["ホーム", dayBase], [`${venue}競艇`, `${dayBase}races/${slug}/`], [dateLabel(dateISO)]],
        bodyHtml: `<h1>${esc(dayTitle)}</h1>
<div class="fav-toggle" data-fav="${slug}" data-fav-name="${esc(venue)}"></div>
${box(b.summary)}
<div style="display:flex; justify-content:space-between; font-size:12.5px; margin:6px 0 12px;">
<span>${prev ? `<a href="${dayBase}races/${slug}/${prev}/">← ${dateLabel(prev)}</a>` : ""}</span>
<span><a href="${dayBase}races/${slug}/">${esc(venue)}競艇の特徴データ</a></span>
<span>${next ? `<a href="${dayBase}races/${slug}/${next}/">${dateLabel(next)} →</a>` : ""}</span>
</div>
${b.table}
<p style="color:var(--dim); font-size:11.5px; margin-top:10px;">※AI本命は事前評価。締切15分前の展示反映で各レースページの評価が更新されます。的中を保証するものではありません。</p>
${isToday ? `<p style="font-size:12.5px; color:var(--muted);">当日まとめ: <a href="${dayBase}today/main-races/">各場12R本命</a> / <a href="${dayBase}today/night/">ナイター</a> / <a href="${dayBase}today/manshu/">万舟狙い目</a> / <a href="${dayBase}">全レース一覧(トップ)</a></p>` : ""}`,
      });
      const dayDir = path.join(DIST, "races", slug, dateISO);
      await mkdir(dayDir, { recursive: true });
      await writeFile(path.join(dayDir, "index.html"), dayHtml, "utf-8");
    }
  }

  // 選手ページ(A1): 登番別に自動生成
  const racers = collectRacers(races);
  const histPeriodLabel = history ? `${dateLabel(history.from)}〜${dateLabel(history.to)}` : undefined;
  for (const agg of racers.values()) {
    const dir = path.join(DIST, "racers", agg.regNo);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "index.html"), racerPageHtml(agg, history?.racers[agg.regNo], histPeriodLabel), "utf-8");
  }
  const racersBase = baseFor(1);
  const racerList = [...racers.values()].sort(
    (a, b) => b.appearances.length - a.appearances.length || a.regNo.localeCompare(b.regNo)
  );
  const racerLinks = racerList
    .map((a) => `<li style="margin-bottom:10px; display:flex; align-items:center; gap:10px;">${racerAvatar(a.name, a.racerClass, 32)}<a href="${racersBase}racers/${a.regNo}/">${esc(a.name)}(登番${a.regNo})</a> <span style="color:var(--dim); font-size:12px;">${esc(a.racerClass)}・掲載${a.appearances.length}走</span></li>`)
    .join("\n");
  const RACERS_FAQ: { q: string; a: string }[] = [
    { q: "競艇選手(ボートレーサー)は何人いますか?", a: "全国におよそ1,600人が登録されており、成績によってA1・A2・B1・B2の4つの級別に半年ごとに格付けされます。A1級は全体の上位約20%です。" },
    { q: "級別(A1・A2・B1・B2)は何が違いますか?", a: "直近の勝率・出走回数などで決まる格付けです。A1級が最上位で、優勝戦やグレードレースへの斡旋が増えます。当サイトの一覧ではアイコンの色で級別を表しています(金=A1、銀=A2、水色=B1、灰=B2)。" },
    { q: "選手ページでは何が見られますか?", a: "その選手の出走アーカイブ(会場・レース・枠番)、当サイトAIの事前評価、確定した着順の記録を登録番号別に自動集計しています。" },
    { q: "選手の勝率はどこのデータですか?", a: "ボートレース公式が配布する番組表・競走成績データを毎日自動取得して集計しています。手入力ではないため転記ミスがありません。" },
  ];
  const racersFaqHtml = `<section><h2>競艇選手についてよくある質問</h2>${RACERS_FAQ.map((x) => `<h3 style="font-size:14.5px; margin:14px 0 6px;">${esc(x.q)}</h3><p style="color:var(--muted);">${esc(x.a)}</p>`).join("\n")}</section>`;
  const racersIndex = articlePage({
    title: `競艇選手一覧・データ一覧表(${racerList.length.toLocaleString()}人)｜ボートレーサーの勝率・成績｜競艇チョクゼン`,
    metaDesc: `競艇選手(ボートレーサー)${racerList.length.toLocaleString()}人のデータ一覧表。級別・勝率・コース別成績・平均ST・出走予定を登録番号別に掲載。公式配布データから毎日自動更新。`,
    path: "racers/",
    base: racersBase,
    crumbs: [["ホーム", racersBase], ["選手一覧"]],
    jsonLd: [
      {
        "@context": "https://schema.org",
        "@type": "FAQPage",
        mainEntity: RACERS_FAQ.map((x) => ({
          "@type": "Question",
          name: x.q,
          acceptedAnswer: { "@type": "Answer", text: x.a },
        })),
      },
    ],
    bodyHtml: `<h1>競艇選手一覧 — ボートレーサーのデータ一覧表</h1>
<p style="color:var(--muted);">全国約1,600人のボートレーサーのうち、当サイトのアーカイブに登場した選手のページを自動生成しています(毎日更新・拡大中)。アイコンの色は級別(金=A1・銀=A2・水色=B1・灰=B2)です。</p>
${racerList.length > 0 ? `<ul style="list-style:none;">${racerLinks}</ul>` : `<p style="color:var(--muted);">蓄積中です。出走データが貯まると選手ページがここに追加されます。</p>`}
${racersFaqHtml}`,
  });
  await mkdir(path.join(DIST, "racers"), { recursive: true });
  await writeFile(path.join(DIST, "racers", "index.html"), racersIndex, "utf-8");

  // 日次結果まとめ(A2)
  const resultDates = dates.filter((d) => races.some((r) => r.dateISO === d && r.status === "verified" && r.result));
  for (const d of resultDates) {
    const dir = path.join(DIST, "results", d);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "index.html"), dailyPageHtml(d, races.filter((r) => r.dateISO === d)), "utf-8");
  }
  const resultsBase = baseFor(1);
  const resultsLinks = [...resultDates]
    .sort()
    .reverse()
    .map((d) => {
      const done = races.filter((r) => r.dateISO === d && r.status === "verified" && r.result);
      const max = Math.max(...done.map((r) => r.result!.payout3t));
      return `<li style="margin-bottom:6px;"><a href="${resultsBase}results/${d}/">${dateLabel(d)}の競艇結果まとめ</a> <span style="color:var(--dim); font-size:12px;">${done.length}レース・最高配当¥${max.toLocaleString()}</span></li>`;
    })
    .join("\n");
  const resultsIndex = articlePage({
    title: "今日の競艇結果まとめ｜万舟・高配当・イン逃げ崩れの日別一覧｜競艇チョクゼン",
    metaDesc: "競艇(ボートレース)の日別結果まとめ。高配当ランキング・万舟券・イン逃げ崩れ・決まり手内訳を毎日自動集計。",
    path: "results/",
    base: resultsBase,
    crumbs: [["ホーム", resultsBase], ["結果まとめ"]],
    bodyHtml: `<h1>日別の結果まとめ</h1>
<p style="color:var(--muted);">レース確定後に毎日自動生成。高配当・万舟・イン逃げ崩れを一覧できます。</p>
${resultDates.length > 0 ? `<ul style="list-style:none;">${resultsLinks}</ul>` : `<p style="color:var(--muted);">蓄積中です。本日のレース確定後、最初のまとめが生成されます。</p>`}`,
  });
  await mkdir(path.join(DIST, "results"), { recursive: true });
  await writeFile(path.join(DIST, "results", "index.html"), resultsIndex, "utf-8");

  // 用語・見方ガイド(A5): 実コンテンツ
  const guideBase = baseFor(1);
  const guideHtml = articlePage({
    title: "競艇の直前予想 用語ガイド(展示タイム・偏差・スリット・決まり手・歪み)｜競艇チョクゼン",
    metaDesc: "展示航走・展示タイム・進入(前づけ)・スリット・ST・決まり手6種・イン逃げ確率・オッズの歪みなど、競艇の直前予想に必要な用語と当サイトの指標の見方を解説。",
    path: "guide/",
    base: guideBase,
    crumbs: [["ホーム", guideBase], ["用語・見方ガイド"]],
    bodyHtml: `<h1>用語・見方ガイド — 直前予想に必要な知識と当サイト指標の読み方</h1>
<p style="color:var(--muted);">予想の手順を最初から知りたい方は<a href="${guideBase}guide/kanzen-guide/"><strong>競艇予想のやり方 完全ガイド</strong></a>からどうぞ。</p>
<section><h2>用語別の詳しい解説</h2><div class="grid grid-3">${GUIDE_TERMS.map(
      (t) => `<a class="card" href="${guideBase}guide/${t.slug}/" style="color:var(--text);"><h3 style="font-size:14.5px; margin-bottom:6px;">${esc(t.term)}とは</h3><p style="color:var(--muted); font-size:12px;">${esc(t.metaDesc.slice(0, 55))}…</p></a>`
    ).join("\n")}</div></section>
<section><h2>展示航走とは</h2><p>本番レースの約15分前に行われるリハーサル走行のこと。スタート練習(スタート展示)と、全速の周回(周回展示)の2部構成で、ここで初めて「当日のモーターの実際の出足・伸び」「進入隊形」が可視化されます。番組表(前日確定)には存在しない情報のため、<strong>展示後にしか作れない予想がある</strong>——これが当サイトの出発点です。</p></section>
<section><h2>展示タイムと展示偏差</h2><p>展示タイムは周回展示で計測されるラップ。ただし水面・風・計測条件が場ごとに異なるため、絶対値の比較には意味が薄く、当サイトでは<strong>「当日のその水面の分布の中でどれだけ速いか」を偏差値(σ)化</strong>して表示します。+1σ以上は当日水準で明確に速い、-1σ以下は明確に遅い、が目安です。</p></section>
<section><h2>進入と前づけ</h2><p>競艇は枠なり進入(1号艇がイン)が基本ですが、スタート展示で外の艇が内のコースを取りにいく「前づけ」が起きると、全艇の勝率前提が崩れます。当サイトは進入変化を検知すると全艇の評価を再計算します(フォーメーションシグナル)。</p></section>
<section><h2>スリットとST</h2><p>STはスタートタイミング(0.15など小さいほど速い)。フライング(F)は-0.01秒でも大きなペナルティです。スタートラインを横一線に見た隊形を「スリット」と呼び、どの艇が出ているかで展開(逃げ/まくり/差し)の確率が大きく変わります。</p></section>
<section><h2>決まり手6種</h2><p><strong>逃げ</strong>(1コースがそのまま押し切る)、<strong>差し</strong>(内側を突く)、<strong>まくり</strong>(外から一気に抜く)、<strong>まくり差し</strong>(まくりつつ内へ)、<strong>抜き</strong>(道中逆転)、<strong>恵まれ</strong>(先行艇の事故等)。当サイトでは全レースの決まり手を自動記録し、会場ページで実測分布を公開しています。</p></section>
<section><h2>イン逃げ確率</h2><p>1号艇が逃げ切る確率の当サイト推定値。会場ごとの基準値(例: 大村は高い・戸田は低い)を、1号艇と対抗勢の力関係で補正して算出します。展示反映後には当日の気配で更新されます。</p></section>
<section><h2>歪み(乖離)とは — 当サイトの中核指標</h2><p>展示反映後のAI勝率と、直前オッズから逆算した市場の勝率のズレのこと。プラスに大きい艇は「AIは評価しているが市場(投票)がまだ織り込んでいない」状態で、当サイトはこれをシグナルとして点灯させます。<strong>予想の当たり外れではなく、期待値のズレを探す</strong>のがこの指標の目的です。</p></section>
<section><h2>結果アーカイブの見方</h2><p>レース確定後、同じURLに結果・払戻・決まり手を自動で追記し、日別の高配当・万舟・決まり手の集計とあわせて蓄積しています。<a href="${guideBase}results/">日別の結果まとめ</a>と<a href="${guideBase}labs/signals/">AI予想の通算成績</a>もあわせてご覧ください。</p></section>`,
  });
  const guideDir = path.join(DIST, "guide");
  await mkdir(guideDir, { recursive: true });
  await writeFile(path.join(guideDir, "index.html"), guideHtml, "utf-8");

  // 柱ページ: 競艇予想のやり方 完全ガイド(全ガイド・データページを束ねるハブ)
  const HUB_PUBLISHED = "2026-07-13";
  const hubBase = baseFor(2);
  const HUB_FAQ: { q: string; a: string }[] = [
    { q: "競艇予想は何から始めればいいですか?", a: "まず番組表で各艇の級別・勝率・モーター2連率を確認して大まかな力関係を掴み、締切15分前の展示航走で当日の気配を確かめ、最後にオッズと見比べて買い目を決める、の3ステップが基本です。" },
    { q: "競艇予想で一番大事なファクターは何ですか?", a: "最重要はコース(枠番)です。1コースの全国1着率は約55%あり、他の公営競技にない大きな偏りです。その前提の上で選手の実力・モーター・当日の展示気配を重ねて精度を上げます。" },
    { q: "展示航走は本当に予想に役立ちますか?", a: "番組表は前日確定のため、当日のモーターの仕上がりや進入隊形は展示航走でしか分かりません。展示タイムの相対比較(偏差)や進入変化は、直前に予想を修正する数少ない客観情報です。" },
    { q: "初心者はどの舟券から買うのがおすすめですか?", a: "的中率を体感しやすい2連単や、まずは単勝・複勝から始め、レースの見方に慣れてから3連単に進むのが定石です。3連単は120通りあり配当も高い分、資金管理が重要になります。" },
  ];
  const hubFaqHtml = `<section><h2>よくある質問</h2>${HUB_FAQ.map((x) => `<h3 style="font-size:14.5px; margin:14px 0 6px;">${esc(x.q)}</h3><p style="color:var(--muted);">${esc(x.a)}</p>`).join("\n")}</section>`;
  const hubHtml = articlePage({
    title: "競艇予想のやり方 完全ガイド｜初心者の手順・コツ・データの使い方｜競艇チョクゼン",
    metaDesc: "競艇(ボートレース)予想のやり方を3ステップで解説。番組表の6ファクターの見方、展示航走のチェックポイント、オッズと期待値の考え方まで、初心者が予想を組み立てる手順とコツをデータ付きでまとめた完全ガイド。",
    path: "guide/kanzen-guide/",
    base: hubBase,
    crumbs: [["ホーム", hubBase], ["用語・見方ガイド", `${hubBase}guide/`], ["競艇予想のやり方 完全ガイド"]],
    jsonLd: [
      {
        "@context": "https://schema.org",
        "@type": "Article",
        headline: "競艇予想のやり方 完全ガイド — 初心者の手順・コツ・データの使い方",
        description: "競艇予想を組み立てる3ステップ(番組表→展示航走→オッズ)と、コース・選手・モーター・会場データの使い方を解説。",
        datePublished: HUB_PUBLISHED,
        dateModified: HUB_PUBLISHED,
        image: `${SITE_URL}/assets/og-image.png`,
        author: { "@type": "Organization", name: "競艇チョクゼン", url: SITE_URL },
        publisher: { "@type": "Organization", name: "競艇チョクゼン", url: SITE_URL },
        mainEntityOfPage: `${SITE_URL}/guide/kanzen-guide/`,
        speakable: { "@type": "SpeakableSpecification", cssSelector: [".speakable-summary"] },
      },
      {
        "@context": "https://schema.org",
        "@type": "FAQPage",
        mainEntity: HUB_FAQ.map((x) => ({
          "@type": "Question",
          name: x.q,
          acceptedAnswer: { "@type": "Answer", text: x.a },
        })),
      },
    ],
    bodyHtml: `<h1>競艇予想のやり方 完全ガイド — 手順・コツ・データの使い方</h1>
<p class="speakable-summary" style="color:var(--muted);">競艇の予想は「番組表で力関係を掴む → 展示航走で当日の気配を確かめる → オッズと見比べて買い目を決める」の3ステップに整理できます。このページは、その手順を初心者向けに最短ルートでまとめた当サイトの柱ガイドです。各項目の詳しい解説ページへのリンクつき。</p>

<section><h2>ステップ1: 番組表で力関係を掴む(前日〜当日朝)</h2>
<p>番組表(出走表)で最初に見るのは<strong>コース(枠番)</strong>です。1コースの全国1着率は約55%と圧倒的で、これが競艇予想のすべての出発点になります。その上で各艇を次の6ファクターで比較します。</p>
<p><strong>①級別</strong>(A1が最上位)、<strong>②全国勝率</strong>(実力の基準値)、<strong>③当地勝率</strong>(その水面との相性)、<strong>④全国2連率</strong>(安定感)、<strong>⑤モーター2連率</strong>(機力)、<strong>⑥ボート2連率</strong>。当サイトのAI事前評価はこの6つをレース内で相対化して合成しています。詳しくは<a href="${hubBase}guide/ai-yosou/">競艇のAI予想とは</a>を、1号艇がどれだけ信頼できるかの読み方は<a href="${hubBase}guide/innige/">イン逃げ確率とは</a>をご覧ください。</p></section>

<section><h2>ステップ2: 展示航走で当日の気配を確かめる(締切15分前)</h2>
<p>番組表は前日確定の情報なので、<strong>当日のモーターの実際の出足・伸び</strong>と<strong>進入隊形</strong>は展示航走でしか分かりません。チェックポイントは3つです。</p>
<p>(1) <a href="${hubBase}guide/tenji-time/">展示タイム</a> — 絶対値ではなく当日のレース内での相対差(偏差)で見る。(2) <a href="${hubBase}guide/maezuke/">進入・前づけ</a> — 枠なりが崩れたら勝率の前提ごと崩れる。(3) <a href="${hubBase}guide/slit/">スリット・ST</a> — スタートの出方で逃げ/まくり/差しの展開が決まる。展示の基本は<a href="${hubBase}guide/tenji/">展示航走とは</a>にまとめています。当サイトは全レースの展示情報を自動取得し、締切前に評価を更新しています。</p></section>

<section><h2>ステップ3: オッズと見比べて買い目を決める(直前)</h2>
<p>最後は「自分の評価」と「オッズ(市場の評価)」の比較です。実力通りに売れている本命を薄く追うより、<strong>評価とオッズにズレ(歪み)がある艇</strong>を狙う方が長期の期待値は高くなります。考え方は<a href="${hubBase}guide/odds-yugami/">オッズの歪みとは</a>で解説しています。舟券の種類と配当の仕組みは<a href="${hubBase}guide/sanrentan/">3連単とは</a>、高配当の条件は<a href="${hubBase}guide/manshu/">万舟券とは</a>をどうぞ。</p></section>

<section><h2>会場(水面)で予想の前提が変わる</h2>
<p>同じ1号艇でも、イン有利の大村と難水面の戸田では信頼度がまったく違います。当サイトは全24場のイン逃げ実測率・<a href="${hubBase}guide/kimarite/">決まり手</a>分布・平均配当を確定レースから毎日自動集計しています。<a href="${hubBase}labs/venues/">会場別データ一覧</a>で確認できます。</p></section>

<section><h2>データで検証しながら上達する</h2>
<p>予想は出しっぱなしにせず、結果と突き合わせて初めて上達します。当サイトでは<a href="${hubBase}results/">日別の結果まとめ</a>(万舟・高配当・イン逃げ崩れ)と、<a href="${hubBase}labs/signals/">AI予想の通算成績</a>(本命1着率・仮想回収率を隠さず公開)を毎日更新しています。気になる選手は<a href="${hubBase}racers/">選手一覧</a>から個別ページで出走記録を追えます。</p></section>

${hubFaqHtml}

<section><h2>用語をさらに詳しく</h2><p>${GUIDE_TERMS.map((t) => `<a href="${hubBase}guide/${t.slug}/">${esc(t.term)}とは</a>`).join(" / ")}</p>
<p style="margin-top:12px;"><a href="${hubBase}">→ 今日の直前予想を見る(無料・全レース)</a></p></section>`,
  });
  const hubDir = path.join(guideDir, "kanzen-guide");
  await mkdir(hubDir, { recursive: true });
  await writeFile(path.join(hubDir, "index.html"), hubHtml, "utf-8");

  // 万舟統計ページ(/stats/manshu/): バックフィル済みの過去集計があればそれを、なければ直近アーカイブを使用
  const statsBase = baseFor(2);
  const pctOf = (a: number, b: number) => (b > 0 ? (100 * a / b).toFixed(1) : "0.0");
  const venueName = (jcd: string) => VENUES.find((v) => v.jcd === jcd)?.name ?? `場${jcd}`;
  const venueSlugOf = (jcd: string) => VENUES.find((v) => v.jcd === jcd)?.slug;

  // フォールバック: 直近アーカイブの確定レースから同形の集計を作る
  const fallbackHistory = (): HistoryAgg => {
    const agg: HistoryAgg = { version: 1, cursor: "", target: "", done: false, fetchedDays: 0, failedDates: [], from: "9999-12-31", to: "0000-01-01", races: 0, venues: {}, racers: {}, manshuTop: [] };
    for (const r of races) {
      if (r.status !== "verified" || !r.result) continue;
      const jcd = VENUES.find((v) => v.slug === r.venueSlug)?.jcd;
      if (!jcd) continue;
      const va = (agg.venues[jcd] ??= { races: 0, laneWins: [0, 0, 0, 0, 0, 0], courseWins: [0, 0, 0, 0, 0, 0], kimarite: {}, payoutSum: 0, payoutCnt: 0, manshu: 0, maxPayout: 0, maxPayoutDate: "", byMonth: {}, byRaceNo: {}, winBetSumByLane: [0, 0, 0, 0, 0, 0], winBetCntByLane: [0, 0, 0, 0, 0, 0], byWind: {} });
      const win = r.result.finish[0];
      if (r.result.kimarite) va.kimarite[r.result.kimarite] = (va.kimarite[r.result.kimarite] ?? 0) + 1;
      if (r.result.payoutWin && win >= 1 && win <= 6) {
        va.winBetSumByLane[win - 1] += r.result.payoutWin;
        va.winBetCntByLane[win - 1]++;
      }
      const month = String(Number(r.dateISO.slice(5, 7)));
      va.races++; agg.races++;
      if (win >= 1 && win <= 6) va.laneWins[win - 1]++;
      const mA = (va.byMonth[month] ??= { races: 0, lane1Win: 0, manshu: 0 }); mA.races++;
      const rA = (va.byRaceNo[String(r.raceNo)] ??= { races: 0, manshu: 0, lane1Win: 0 }); rA.races++;
      if (win === 1) { mA.lane1Win++; rA.lane1Win++; }
      const p = r.result.payout3t;
      if (p > 0) {
        va.payoutSum += p; va.payoutCnt++;
        if (p >= 10000) { va.manshu++; mA.manshu++; rA.manshu++; agg.manshuTop.push({ date: r.dateISO, jcd, raceNo: r.raceNo, amount: p, combo: r.result.finish.join("-") }); }
        if (p > va.maxPayout) { va.maxPayout = p; va.maxPayoutDate = r.dateISO; }
      }
      if (r.dateISO < agg.from) agg.from = r.dateISO;
      if (r.dateISO > agg.to) agg.to = r.dateISO;
    }
    agg.manshuTop.sort((a, b) => b.amount - a.amount);
    if (agg.manshuTop.length > 20) agg.manshuTop.length = 20;
    return agg;
  };
  const H = history ?? fallbackHistory();
  if (H.races > 0) {
    const period = `${dateLabel(H.from)}〜${dateLabel(H.to)}`;
    const venueRows = Object.entries(H.venues)
      .filter(([, v]) => v.payoutCnt >= 10)
      .map(([jcd, v]) => ({ jcd, v, rate: v.manshu / Math.max(1, v.payoutCnt) }))
      .sort((a, b) => b.rate - a.rate);
    const venueTable = venueRows.map((x, i) => {
      const slug = venueSlugOf(x.jcd);
      const nameCell = slug ? `<a href="${statsBase}races/${slug}/">${esc(venueName(x.jcd))}</a>` : esc(venueName(x.jcd));
      return `<tr><td>${i + 1}</td><td>${nameCell}</td><td>${x.v.payoutCnt.toLocaleString()}</td><td>${x.v.manshu.toLocaleString()}</td><td><strong>${pctOf(x.v.manshu, x.v.payoutCnt)}%</strong></td><td>¥${Math.round(x.v.payoutSum / Math.max(1, x.v.payoutCnt)).toLocaleString()}</td><td>¥${x.v.maxPayout.toLocaleString()}</td></tr>`;
    }).join("\n");
    const byR: Record<string, { races: number; manshu: number; lane1Win: number }> = {};
    const byM: Record<string, { races: number; manshu: number; lane1Win: number }> = {};
    for (const v of Object.values(H.venues)) {
      for (const [k, r] of Object.entries(v.byRaceNo)) { const t = (byR[k] ??= { races: 0, manshu: 0, lane1Win: 0 }); t.races += r.races; t.manshu += r.manshu; t.lane1Win += r.lane1Win; }
      for (const [k, m] of Object.entries(v.byMonth)) { const t = (byM[k] ??= { races: 0, manshu: 0, lane1Win: 0 }); t.races += m.races; t.manshu += m.manshu; t.lane1Win += m.lane1Win; }
    }
    const rnTable = Object.keys(byR).map(Number).sort((a, b) => a - b).map((n) => { const t = byR[String(n)]; return `<tr><td>${n}R</td><td>${t.races.toLocaleString()}</td><td><strong>${pctOf(t.manshu, t.races)}%</strong></td><td>${pctOf(t.lane1Win, t.races)}%</td></tr>`; }).join("\n");
    const moTable = Object.keys(byM).map(Number).sort((a, b) => a - b).map((n) => { const t = byM[String(n)]; return `<tr><td>${n}月</td><td>${t.races.toLocaleString()}</td><td><strong>${pctOf(t.manshu, t.races)}%</strong></td><td>${pctOf(t.lane1Win, t.races)}%</td></tr>`; }).join("\n");
    const topTable = H.manshuTop.slice(0, 20).map((m, i) => `<tr><td>${i + 1}</td><td>${dateLabel(m.date)}</td><td>${esc(venueName(m.jcd))}</td><td>${m.raceNo}R</td><td>${esc(m.combo)}</td><td><strong>¥${m.amount.toLocaleString()}</strong></td><td>${m.popularity ? `${m.popularity}番人気` : "—"}</td></tr>`).join("\n");
    const totManshu = venueRows.reduce((s, x) => s + x.v.manshu, 0);
    const totCnt = venueRows.reduce((s, x) => s + x.v.payoutCnt, 0);
    const MANSHU_FAQ = venueRows.length > 0 ? [
      { q: "万舟券が一番出やすい競艇場はどこですか?", a: `競艇チョクゼンの実測集計(${period})では${venueName(venueRows[0].jcd)}で、万舟率は${pctOf(venueRows[0].v.manshu, venueRows[0].v.payoutCnt)}%です。逆に最も出にくいのは${venueName(venueRows[venueRows.length - 1].jcd)}(${pctOf(venueRows[venueRows.length - 1].v.manshu, venueRows[venueRows.length - 1].v.payoutCnt)}%)でした。` },
      { q: "万舟券はどのくらいの確率で出ますか?", a: `同集計では全${totCnt.toLocaleString()}レース中${totManshu.toLocaleString()}本、発生率は約${pctOf(totManshu, totCnt)}%です。おおよそ6〜7レースに1本の水準です。` },
    ] : [];
    const tableStyle = `style="width:100%; border-collapse:collapse; font-size:13px;"`;
    const thStyle = `style="text-align:left; color:var(--dim); font-size:11.5px; padding:6px 8px; border-bottom:1px solid rgba(255,255,255,.12);"`;
    const note = history ? "" : `<p style="color:var(--signal); font-size:12.5px;">※現在は直近アーカイブのみの集計です。過去3年分のデータを毎晩自動で遡って取得中のため、数値は日々拡充されます。</p>`;
    const manshuStats = articlePage({
      title: "万舟券が出やすい競艇場ランキング【実測データ】｜レース番号別・月別の万舟率｜競艇チョクゼン",
      metaDesc: `万舟券(3連単1万円以上)が出やすい競艇場を全24場の実測データでランキング。レース番号別・月別の万舟率、平均3連単配当、期間内の高配当記録も掲載。${period}・${H.races.toLocaleString()}レースを自動集計。`,
      path: "stats/manshu/",
      base: statsBase,
      crumbs: [["ホーム", statsBase], ["データ統計", `${statsBase}stats/`], ["万舟券統計"]],
      jsonLd: [{
        "@context": "https://schema.org",
        "@type": "Article",
        headline: "万舟券が出やすい競艇場ランキング — 実測データで見る万舟率",
        description: "全24場の万舟率・平均3連単配当・高配当記録を公式配布の競走成績から自動集計。",
        datePublished: "2026-07-17",
        dateModified: H.to,
        image: `${SITE_URL}/assets/og-image.png`,
        author: { "@type": "Organization", name: "競艇チョクゼン", url: SITE_URL },
        publisher: { "@type": "Organization", name: "競艇チョクゼン", url: SITE_URL },
        mainEntityOfPage: `${SITE_URL}/stats/manshu/`,
        speakable: { "@type": "SpeakableSpecification", cssSelector: [".speakable-summary"] },
      },
      ...(MANSHU_FAQ.length > 0 ? [{
        "@context": "https://schema.org",
        "@type": "FAQPage",
        mainEntity: MANSHU_FAQ.map((x) => ({ "@type": "Question", name: x.q, acceptedAnswer: { "@type": "Answer", text: x.a } })),
      }] : [])],
      bodyHtml: `<h1>万舟券が出やすい競艇場ランキング — 実測データ</h1>
<p style="color:var(--muted);">公式配布の競走成績から、3連単1万円以上(=万舟券)の出現率を自動集計しています。集計期間: <strong>${period}</strong>・<strong>${H.races.toLocaleString()}レース</strong>。万舟券の基礎知識は<a href="${statsBase}guide/manshu/">万舟券とは</a>をご覧ください。</p>
${venueRows.length > 0 ? `<p class="speakable-summary" style="border-left:3px solid var(--signal); padding:10px 14px; background:rgba(255,138,61,.06); border-radius:0 8px 8px 0; font-size:13.5px; line-height:1.8; margin:12px 0;">競艇チョクゼンの実測集計(${period}・${H.races.toLocaleString()}レース)では、万舟券が最も出やすい競艇場は<strong>${esc(venueName(venueRows[0].jcd))}</strong>(万舟率${pctOf(venueRows[0].v.manshu, venueRows[0].v.payoutCnt)}%)、最も出にくいのは<strong>${esc(venueName(venueRows[venueRows.length - 1].jcd))}</strong>(同${pctOf(venueRows[venueRows.length - 1].v.manshu, venueRows[venueRows.length - 1].v.payoutCnt)}%)です。</p>` : ""}
${note}
<section><h2>会場別 万舟率ランキング</h2>
<div style="overflow-x:auto;"><table ${tableStyle}><thead><tr><th ${thStyle}>#</th><th ${thStyle}>会場</th><th ${thStyle}>集計レース</th><th ${thStyle}>万舟本数</th><th ${thStyle}>万舟率</th><th ${thStyle}>平均3連単</th><th ${thStyle}>期間内最高</th></tr></thead><tbody>${venueTable}</tbody></table></div>
<p style="color:var(--dim); font-size:12px; margin-top:8px;">万舟率が高い場はイン信頼度が低く荒れやすい水面、低い場はイン天国の傾向。会場名をクリックすると各場の詳細データへ。</p></section>
<section><h2>レース番号別の万舟率(全場合算)</h2>
<div style="overflow-x:auto;"><table ${tableStyle}><thead><tr><th ${thStyle}>レース</th><th ${thStyle}>集計</th><th ${thStyle}>万舟率</th><th ${thStyle}>イン1着率</th></tr></thead><tbody>${rnTable}</tbody></table></div>
<p style="color:var(--dim); font-size:12px; margin-top:8px;">進入固定や企画レース(1〜3R)、実力上位が揃う優勝戦(12R)など、番組構成の違いが万舟率に表れます。</p></section>
<section><h2>月別の万舟率</h2>
<div style="overflow-x:auto;"><table ${tableStyle}><thead><tr><th ${thStyle}>月</th><th ${thStyle}>集計</th><th ${thStyle}>万舟率</th><th ${thStyle}>イン1着率</th></tr></thead><tbody>${moTable}</tbody></table></div>
<p style="color:var(--dim); font-size:12px; margin-top:8px;">冬場は追い風・向かい風が安定しイン有利、春先は風が強く荒れやすい——といった季節性の検証に。</p></section>
<section><h2>期間内の高配当記録</h2>
<div style="overflow-x:auto;"><table ${tableStyle}><thead><tr><th ${thStyle}>#</th><th ${thStyle}>日付</th><th ${thStyle}>会場</th><th ${thStyle}>R</th><th ${thStyle}>組番</th><th ${thStyle}>3連単配当</th><th ${thStyle}>人気</th></tr></thead><tbody>${topTable}</tbody></table></div></section>
${MANSHU_FAQ.length > 0 ? `<section><h2>よくある質問</h2>${MANSHU_FAQ.map((x) => `<h3 style="font-size:14.5px; margin:14px 0 6px;">${esc(x.q)}</h3><p style="color:var(--muted);">${esc(x.a)}</p>`).join("\n")}</section>` : ""}
<section><h2>このデータの使い方</h2><p>万舟狙いなら「万舟率の高い場×荒れやすいレース番号」を、本命党なら逆を選ぶのが基本です。当サイトの<a href="${statsBase}">今日の直前予想</a>では、これらの傾向に展示航走後の当日情報を重ねて全レースを評価しています。<a href="${statsBase}guide/kanzen-guide/">競艇予想のやり方 完全ガイド</a>もあわせてどうぞ。</p></section>`,
    });
    const statsDir = path.join(DIST, "stats", "manshu");
    await mkdir(statsDir, { recursive: true });
    await writeFile(path.join(statsDir, "index.html"), manshuStats, "utf-8");
  }

  // ---------- データ統計ページ群(過去集計から自動生成) ----------
  {
    const period = H.races > 0 ? `${dateLabel(H.from)}〜${dateLabel(H.to)}` : "蓄積中";
    const tableStyle = `style="width:100%; border-collapse:collapse; font-size:13px;"`;
    const thStyle = `style="text-align:left; color:var(--dim); font-size:11.5px; padding:6px 8px; border-bottom:1px solid rgba(255,255,255,.12);"`;
    const growNote = history ? "" : `<p style="color:var(--signal); font-size:12.5px;">※現在は直近アーカイブのみの集計です。過去3年分のデータを毎晩自動で遡って取得中のため、数値は日々拡充されます。</p>`;
    const statsArticleLd = (headline: string, desc: string, p: string) => [{
      "@context": "https://schema.org",
      "@type": "Article",
      headline, description: desc,
      datePublished: "2026-07-18", dateModified: H.to || "2026-07-18",
      image: `${SITE_URL}/assets/og-image.png`,
      author: { "@type": "Organization", name: "競艇チョクゼン", url: SITE_URL },
      publisher: { "@type": "Organization", name: "競艇チョクゼン", url: SITE_URL },
      mainEntityOfPage: `${SITE_URL}${p}`,
      speakable: { "@type": "SpeakableSpecification", cssSelector: [".speakable-summary"] },
    }];
    /** AI検索・音声アシスタント向けの「答えを言い切る」要約ボックス */
    const answerBox = (text: string) =>
      `<p class="speakable-summary" style="border-left:3px solid var(--signal); padding:10px 14px; background:rgba(255,138,61,.06); border-radius:0 8px 8px 0; font-size:13.5px; line-height:1.8; margin:12px 0;">${text}</p>`;
    const writeStats = async (slug: string, html: string) => {
      const d = path.join(DIST, "stats", slug);
      await mkdir(d, { recursive: true });
      await writeFile(path.join(d, "index.html"), html, "utf-8");
    };
    const venueEntries = Object.entries(H.venues).filter(([, v]) => v.races >= 10);
    const nameCellOf = (jcd: string) => {
      const slug = venueSlugOf(jcd);
      return slug ? `<a href="${statsBase}races/${slug}/">${esc(venueName(jcd))}</a>` : esc(venueName(jcd));
    };

    // ① コース別・単勝回収率
    {
      const rows = venueEntries
        .map(([jcd, v]) => ({ jcd, v, roi: v.races > 0 ? (v.winBetSumByLane[0] / (100 * v.races)) * 100 : 0 }))
        .sort((a, b) => b.roi - a.roi);
      const venueTable = rows.map((x, i) => `<tr><td>${i + 1}</td><td>${nameCellOf(x.jcd)}</td><td>${x.v.races.toLocaleString()}</td><td>${pctOf(x.v.laneWins[0], x.v.races)}%</td><td><strong>${x.roi.toFixed(1)}%</strong></td></tr>`).join("\n");
      const laneTotals = [0, 1, 2, 3, 4, 5].map((i) => {
        let races = 0, wins = 0, sum = 0;
        for (const [, v] of venueEntries) { races += v.races; wins += v.laneWins[i]; sum += v.winBetSumByLane[i]; }
        return { lane: i + 1, races, wins, roi: races > 0 ? (sum / (100 * races)) * 100 : 0 };
      });
      const laneTable = laneTotals.map((l) => `<tr><td>${l.lane}コース(枠)</td><td>${pctOf(l.wins, l.races)}%</td><td><strong>${l.roi.toFixed(1)}%</strong></td></tr>`).join("\n");
      const TANSHO_FAQ = laneTotals[0].races > 0 ? [
        { q: "競艇で1号艇の単勝を買い続けたら儲かりますか?", a: `競艇チョクゼンの実測集計(${period}・${H.races.toLocaleString()}レース)では、1号艇の単勝を全レース買い続けた場合の回収率は${laneTotals[0].roi.toFixed(1)}%でした。1着率は${pctOf(laneTotals[0].wins, laneTotals[0].races)}%と高いものの、オッズが低いため機械的に買い続けるだけでは控除率(約25%)ぶんマイナスになります。` },
        { q: "競艇で一番勝率が高いコースはどこですか?", a: `1コース(イン)です。同集計では1コースの1着率が${pctOf(laneTotals[0].wins, laneTotals[0].races)}%で、2コース(${pctOf(laneTotals[1].wins, laneTotals[1].races)}%)以下を大きく引き離しています。ただし会場によりイン1着率は40%台〜60%台まで差があります。` },
      ] : [];
      const tanshoFaqHtml = TANSHO_FAQ.length > 0 ? `<section><h2>よくある質問</h2>${TANSHO_FAQ.map((x) => `<h3 style="font-size:14.5px; margin:14px 0 6px;">${esc(x.q)}</h3><p style="color:var(--muted);">${esc(x.a)}</p>`).join("\n")}</section>` : "";
      await writeStats("tansho-kaishu", articlePage({
        title: "競艇の単勝回収率データ【1号艇を買い続けたら?】会場別・コース別の実測値｜競艇チョクゼン",
        metaDesc: `「1号艇の単勝を買い続けたら回収率は何%か」を${period}・${H.races.toLocaleString()}レースの実測で公開。会場別ランキングと1〜6コース別の勝率・回収率データ。`,
        path: "stats/tansho-kaishu/",
        base: statsBase,
        crumbs: [["ホーム", statsBase], ["データ統計", `${statsBase}stats/`], ["単勝回収率"]],
        jsonLd: [...statsArticleLd("競艇の単勝回収率 — 1号艇を買い続けたらどうなるかの実測データ", "会場別・コース別の単勝回収率を公式配布の競走成績から自動集計。", "/stats/tansho-kaishu/"),
          ...(TANSHO_FAQ.length > 0 ? [{ "@context": "https://schema.org", "@type": "FAQPage", mainEntity: TANSHO_FAQ.map((x) => ({ "@type": "Question", name: x.q, acceptedAnswer: { "@type": "Answer", text: x.a } })) }] : [])],
        bodyHtml: `<h1>単勝回収率の実測データ — 「1号艇を買い続けたら」の答え</h1>
<p style="color:var(--muted);">全レースで特定コースの単勝を100円ずつ買い続けた場合の回収率を、実際の払戻から計算しました。集計: <strong>${period}・${H.races.toLocaleString()}レース</strong>。</p>
${laneTotals[0].races > 0 ? answerBox(`競艇チョクゼンの実測集計(${period}・${H.races.toLocaleString()}レース)では、全レースで1号艇の単勝を買い続けた場合の回収率は<strong>${laneTotals[0].roi.toFixed(1)}%</strong>です(1着率${pctOf(laneTotals[0].wins, laneTotals[0].races)}%)。勝率が高くてもオッズが低いため、機械的に買い続けるだけでは控除率ぶんマイナスになります。`) : ""}
${growNote}
<section><h2>枠番別の勝率と単勝回収率(全場合算)</h2>
<div style="overflow-x:auto;"><table ${tableStyle}><thead><tr><th ${thStyle}>コース</th><th ${thStyle}>1着率</th><th ${thStyle}>単勝回収率</th></tr></thead><tbody>${laneTable}</tbody></table></div>
<p style="color:var(--dim); font-size:12px; margin-top:8px;">回収率100%未満=買い続けると控除率ぶん負ける、が基本。「勝率が高い」と「儲かる」は別物であることがわかります。</p></section>
<section><h2>会場別・1号艇単勝の回収率ランキング</h2>
<div style="overflow-x:auto;"><table ${tableStyle}><thead><tr><th ${thStyle}>#</th><th ${thStyle}>会場</th><th ${thStyle}>集計</th><th ${thStyle}>イン1着率</th><th ${thStyle}>1号艇単勝回収率</th></tr></thead><tbody>${venueTable}</tbody></table></div>
<p style="color:var(--dim); font-size:12px; margin-top:8px;">イン1着率が高くても、オッズが低く売れすぎている場は回収率が伸びません。「人気と実力のズレ」がある場を探すのがこのデータの使い方です。</p></section>
${tanshoFaqHtml}
<section><h2>期待値で考える</h2><p>回収率を上げる鍵は、市場の評価(オッズ)と実際の確率のズレを突くこと。当サイトの<a href="${statsBase}guide/odds-yugami/">オッズの歪み</a>指標は、この考え方を締切15分前の全レースに自動適用したものです。<a href="${statsBase}">今日の直前予想</a>で実際の歪みシグナルを確認できます。</p></section>`,
      }));
    }

    // ② イン逃げ率ランキング+風速別
    {
      const rows = venueEntries
        .map(([jcd, v]) => ({ jcd, v, rate: v.races > 0 ? v.laneWins[0] / v.races : 0 }))
        .sort((a, b) => b.rate - a.rate);
      const venueTable = rows.map((x, i) => {
        const nige = x.v.kimarite["逃げ"] ?? 0;
        return `<tr><td>${i + 1}</td><td>${nameCellOf(x.jcd)}</td><td>${x.v.races.toLocaleString()}</td><td><strong>${pctOf(x.v.laneWins[0], x.v.races)}%</strong></td><td>${pctOf(nige, x.v.races)}%</td><td>${pctOf(x.v.manshu, Math.max(1, x.v.payoutCnt))}%</td></tr>`;
      }).join("\n");
      const windTotals: Record<string, { races: number; lane1Win: number; manshu: number }> = {};
      for (const [, v] of venueEntries) {
        for (const [k, w] of Object.entries(v.byWind)) {
          const t = (windTotals[k] ??= { races: 0, lane1Win: 0, manshu: 0 });
          t.races += w.races; t.lane1Win += w.lane1Win; t.manshu += w.manshu;
        }
      }
      const windOrder = ["0-2", "3-5", "6+"];
      const windLabels: Record<string, string> = { "0-2": "微風(0〜2m)", "3-5": "やや強い(3〜5m)", "6+": "強風(6m以上)" };
      const windRows = windOrder.filter((k) => windTotals[k]).map((k) => { const t = windTotals[k]; return `<tr><td>${windLabels[k]}</td><td>${t.races.toLocaleString()}</td><td><strong>${pctOf(t.lane1Win, t.races)}%</strong></td><td>${pctOf(t.manshu, t.races)}%</td></tr>`; }).join("\n");
      const INNIGE_FAQ = rows.length > 1 ? [
        { q: "競艇でインが一番強い会場はどこですか?", a: `競艇チョクゼンの実測集計(${period})では${venueName(rows[0].jcd)}で、イン(1号艇)1着率は${pctOf(rows[0].v.laneWins[0], rows[0].v.races)}%です。` },
        { q: "競艇でインが弱い(荒れやすい)会場はどこですか?", a: `同集計では${venueName(rows[rows.length - 1].jcd)}が最も低く、イン1着率${pctOf(rows[rows.length - 1].v.laneWins[0], rows[rows.length - 1].v.races)}%でした。イン1着率が低い場は万舟率も高くなる傾向があります。` },
        ...(windTotals["6+"] && windTotals["0-2"] ? [{ q: "風が強いとイン逃げ率は下がりますか?", a: `同集計では、微風(0〜2m)時のイン1着率${pctOf(windTotals["0-2"].lane1Win, windTotals["0-2"].races)}%に対し、強風(6m以上)時は${pctOf(windTotals["6+"].lane1Win, windTotals["6+"].races)}%でした。風が強いほどスタートとターンが乱れ、イン信頼度は下がる傾向が実測でも確認できます。` }] : []),
      ] : [];
      const innigeFaqHtml = INNIGE_FAQ.length > 0 ? `<section><h2>よくある質問</h2>${INNIGE_FAQ.map((x) => `<h3 style="font-size:14.5px; margin:14px 0 6px;">${esc(x.q)}</h3><p style="color:var(--muted);">${esc(x.a)}</p>`).join("\n")}</section>` : "";
      const windSection = windRows
        ? `<section><h2>風速別のイン1着率(全場合算)</h2>
<div style="overflow-x:auto;"><table ${tableStyle}><thead><tr><th ${thStyle}>風速</th><th ${thStyle}>集計</th><th ${thStyle}>イン1着率</th><th ${thStyle}>万舟率</th></tr></thead><tbody>${windRows}</tbody></table></div>
<p style="color:var(--dim); font-size:12px; margin-top:8px;">風が強いほどスタートとターンが乱れ、イン信頼度が下がる——を実測で確認できます。当日の風は各レースページの直前情報に表示されます。</p></section>`
        : `<section><h2>風速別のイン1着率</h2><p style="color:var(--muted);">風速データは過去分の蓄積が進むと表示されます(毎晩自動拡充中)。</p></section>`;
      await writeStats("innige", articlePage({
        title: "イン逃げ率ランキング【全24場実測】インが強い競艇場・弱い競艇場と風の影響｜競艇チョクゼン",
        metaDesc: `競艇場別のイン(1号艇)1着率・逃げ率を${period}の実測データでランキング。インが強い場・弱い場、風速によるイン信頼度の変化まで自動集計。`,
        path: "stats/innige/",
        base: statsBase,
        crumbs: [["ホーム", statsBase], ["データ統計", `${statsBase}stats/`], ["イン逃げ率ランキング"]],
        jsonLd: [...statsArticleLd("イン逃げ率ランキング — インが強い競艇場・弱い競艇場の実測データ", "全24場のイン1着率・逃げ率・風速別の変化を競走成績から自動集計。", "/stats/innige/"),
          ...(INNIGE_FAQ.length > 0 ? [{ "@context": "https://schema.org", "@type": "FAQPage", mainEntity: INNIGE_FAQ.map((x) => ({ "@type": "Question", name: x.q, acceptedAnswer: { "@type": "Answer", text: x.a } })) }] : [])],
        bodyHtml: `<h1>イン逃げ率ランキング — インが強い場・弱い場の実測</h1>
<p style="color:var(--muted);">1号艇の1着率と決まり手「逃げ」の率を会場別に実測集計。集計: <strong>${period}・${H.races.toLocaleString()}レース</strong>。イン逃げ確率の考え方は<a href="${statsBase}guide/innige/">イン逃げ確率とは</a>をどうぞ。</p>
${rows.length > 1 ? answerBox(`競艇チョクゼンの実測集計(${period})では、イン(1号艇)が最も強い競艇場は<strong>${esc(venueName(rows[0].jcd))}</strong>(1着率${pctOf(rows[0].v.laneWins[0], rows[0].v.races)}%)、最も弱いのは<strong>${esc(venueName(rows[rows.length - 1].jcd))}</strong>(同${pctOf(rows[rows.length - 1].v.laneWins[0], rows[rows.length - 1].v.races)}%)です。`) : ""}
${growNote}
<section><h2>会場別イン1着率ランキング</h2>
<div style="overflow-x:auto;"><table ${tableStyle}><thead><tr><th ${thStyle}>#</th><th ${thStyle}>会場</th><th ${thStyle}>集計</th><th ${thStyle}>イン1着率</th><th ${thStyle}>逃げ率</th><th ${thStyle}>万舟率</th></tr></thead><tbody>${venueTable}</tbody></table></div>
<p style="color:var(--dim); font-size:12px; margin-top:8px;">上位=イン天国(本命党向き)、下位=難水面(穴党向き)。各会場名から詳細データページへ飛べます。</p></section>
${windSection}
${innigeFaqHtml}
<section><h2>今日のレースに当てはめる</h2><p>当サイトのレースページでは、この会場基準値に「そのレースの1号艇と対抗の力関係」「展示後の当日気配」を重ねてイン逃げ確率を算出しています。<a href="${statsBase}">今日の直前予想を見る</a></p></section>`,
      }));
    }

    // ③ 決まり手マップ
    {
      const KIMS = ["逃げ", "差し", "まくり", "まくり差し", "抜き", "恵まれ"];
      const rows = venueEntries.map(([jcd, v]) => {
        const total = Object.values(v.kimarite).reduce((a, b) => a + b, 0) || 1;
        return { jcd, v, total, rates: KIMS.map((k) => (100 * (v.kimarite[k] ?? 0)) / total) };
      }).sort((a, b) => b.rates[2] + b.rates[3] - (a.rates[2] + a.rates[3])); // まくり系の多い順
      const table = rows.map((x) => `<tr><td>${nameCellOf(x.jcd)}</td>${x.rates.map((r, i) => `<td${i === 0 ? "" : ""}>${r.toFixed(1)}%</td>`).join("")}</tr>`).join("\n");
      await writeStats("kimarite", articlePage({
        title: "決まり手データマップ【全24場実測】まくりが決まる競艇場・差し場はどこか｜競艇チョクゼン",
        metaDesc: `競艇の決まり手(逃げ・差し・まくり・まくり差し・抜き・恵まれ)の会場別分布を${period}の実測データで公開。まくりが決まりやすい場、差し水面がひと目でわかります。`,
        path: "stats/kimarite/",
        base: statsBase,
        crumbs: [["ホーム", statsBase], ["データ統計", `${statsBase}stats/`], ["決まり手マップ"]],
        jsonLd: statsArticleLd("決まり手データマップ — まくりが決まる場・差し場の実測分布", "全24場の決まり手分布を競走成績から自動集計。", "/stats/kimarite/"),
        bodyHtml: `<h1>決まり手マップ — まくり場・差し場の実測分布</h1>
<p style="color:var(--muted);">確定レースの決まり手を会場別に集計(まくり系が多い順)。集計: <strong>${period}</strong>。決まり手の基礎は<a href="${statsBase}guide/kimarite/">決まり手とは</a>へ。</p>
${rows.length > 1 ? answerBox(`競艇チョクゼンの実測集計(${period})では、まくり系(まくり+まくり差し)の比率が最も高い競艇場は<strong>${esc(venueName(rows[0].jcd))}</strong>(${(rows[0].rates[2] + rows[0].rates[3]).toFixed(1)}%)です。会場ごとの水面特性で決まり手の出やすさは大きく変わります。`) : ""}
${growNote}
<section><h2>会場別の決まり手分布</h2>
<div style="overflow-x:auto;"><table ${tableStyle}><thead><tr><th ${thStyle}>会場</th><th ${thStyle}>逃げ</th><th ${thStyle}>差し</th><th ${thStyle}>まくり</th><th ${thStyle}>まくり差し</th><th ${thStyle}>抜き</th><th ${thStyle}>恵まれ</th></tr></thead><tbody>${table}</tbody></table></div>
<p style="color:var(--dim); font-size:12px; margin-top:8px;">まくり率が高い場では4〜6コースの一発、差し率が高い場では2・3コースの絡みが狙い目——という買い目の組み立てに使えます。</p></section>
<section><h2>展開予想との関係</h2><p>当サイトのレースページの「展開確率」は、この会場傾向とレース個別の力関係から逃げ/まくり/差しの確率を推定したものです。<a href="${statsBase}guide/kanzen-guide/">予想の組み立て方(完全ガイド)</a>もあわせてどうぞ。</p></section>`,
      }));
    }

    // ④ 選手ランキング
    {
      const rls = Object.entries(H.racers).map(([regNo, r]) => ({ regNo, r }));
      const active = rls.filter((x) => x.r.starts >= 30);
      const linkOf = (regNo: string, name: string) => (racers.has(regNo) ? `<a href="${statsBase}racers/${regNo}/">${esc(name)}</a>` : esc(name));
      const winTop = [...active].sort((a, b) => b.r.wins / b.r.starts - a.r.wins / a.r.starts).slice(0, 20)
        .map((x, i) => `<tr><td>${i + 1}</td><td>${linkOf(x.regNo, x.r.name)}</td><td>${x.r.starts}</td><td><strong>${pctOf(x.r.wins, x.r.starts)}%</strong></td><td>${pctOf(x.r.top2, x.r.starts)}%</td></tr>`).join("\n");
      const stTop = active.filter((x) => x.r.stCnt >= 20).sort((a, b) => a.r.stSum / a.r.stCnt - b.r.stSum / b.r.stCnt).slice(0, 20)
        .map((x, i) => `<tr><td>${i + 1}</td><td>${linkOf(x.regNo, x.r.name)}</td><td>${x.r.stCnt}</td><td><strong>${(x.r.stSum / x.r.stCnt).toFixed(3)}</strong></td></tr>`).join("\n");
      const fTop = [...active].sort((a, b) => b.r.f - a.r.f).slice(0, 10).filter((x) => x.r.f > 0)
        .map((x, i) => `<tr><td>${i + 1}</td><td>${linkOf(x.regNo, x.r.name)}</td><td>${x.r.starts}</td><td><strong>${x.r.f}</strong></td></tr>`).join("\n");
      const body = active.length >= 20
        ? `<section><h2>勝率ランキング(出走30以上)</h2>
<div style="overflow-x:auto;"><table ${tableStyle}><thead><tr><th ${thStyle}>#</th><th ${thStyle}>選手</th><th ${thStyle}>出走</th><th ${thStyle}>1着率</th><th ${thStyle}>2連対率</th></tr></thead><tbody>${winTop}</tbody></table></div></section>
<section><h2>平均ST(スタートタイミング)ランキング</h2>
<div style="overflow-x:auto;"><table ${tableStyle}><thead><tr><th ${thStyle}>#</th><th ${thStyle}>選手</th><th ${thStyle}>計測数</th><th ${thStyle}>平均ST</th></tr></thead><tbody>${stTop}</tbody></table></div>
<p style="color:var(--dim); font-size:12px; margin-top:8px;">STの意味は<a href="${statsBase}guide/slit/">スリット・STとは</a>を参照。</p></section>
${fTop ? `<section><h2>フライング数</h2><div style="overflow-x:auto;"><table ${tableStyle}><thead><tr><th ${thStyle}>#</th><th ${thStyle}>選手</th><th ${thStyle}>出走</th><th ${thStyle}>F数</th></tr></thead><tbody>${fTop}</tbody></table></div></section>` : ""}`
        : `<p style="color:var(--muted);">選手ランキングは過去データの蓄積が進むと表示されます(毎晩自動で3年分を遡って集計中)。まずは<a href="${statsBase}racers/">選手一覧</a>から個別ページをご覧ください。</p>`;
      await writeStats("racers", articlePage({
        title: "競艇選手ランキング【実測データ】勝率・平均ST・フライング数の一覧｜競艇チョクゼン",
        metaDesc: `ボートレーサーの勝率ランキング・平均STランキング・フライング数を${period}の競走成績から自動集計。選手個別ページへのリンク付き。`,
        path: "stats/racers/",
        base: statsBase,
        crumbs: [["ホーム", statsBase], ["データ統計", `${statsBase}stats/`], ["選手ランキング"]],
        jsonLd: statsArticleLd("競艇選手ランキング — 勝率・平均ST・フライング数の実測集計", "競走成績から選手別の勝率・ST・F数を自動集計したランキング。", "/stats/racers/"),
        bodyHtml: `<h1>競艇選手ランキング — 勝率・ST・フライングの実測</h1>
<p style="color:var(--muted);">公式配布の競走成績から自動集計。集計: <strong>${period}</strong>。選手名から個別の出走データページへ飛べます(<a href="${statsBase}racers/">選手一覧はこちら</a>)。</p>
${active.length >= 20 ? (() => { const t = [...active].sort((a, b) => b.r.wins / b.r.starts - a.r.wins / a.r.starts)[0]; return answerBox(`競艇チョクゼンの実測集計(${period}・出走30以上)では、期間中の勝率1位は<strong>${esc(t.r.name)}</strong>(1着率${pctOf(t.r.wins, t.r.starts)}%・${t.r.starts}走)です。`); })() : ""}
${growNote}
${body}`,
      }));
    }

    // IndexNowキーファイル(Bing/ChatGPT検索への即時インデックス通知用)
    const INDEXNOW_KEY = "8f3c1e7a2b9d4f6e0a5c8b1d7e3f9a24";
    await writeFile(path.join(DIST, `${INDEXNOW_KEY}.txt`), INDEXNOW_KEY, "utf-8");

    // 公開データセット(/data/stats.json): AI・研究・ブロガー向けの機械可読データ
    {
      const dataset = {
        name: "競艇チョクゼン 会場別実測統計",
        source: "BOATRACE公式配布の競走成績を自動集計",
        license: "引用時は出典明記(競艇チョクゼン kyotei-chokuzen.com)を推奨",
        generatedAt: new Date().toISOString(),
        period: { from: H.from, to: H.to },
        totalRaces: H.races,
        venues: Object.fromEntries(Object.entries(H.venues).map(([jcd, v]) => [venueName(jcd), {
          jcd,
          races: v.races,
          laneWins: v.laneWins,
          kimarite: v.kimarite,
          manshuCount: v.manshu,
          manshuRatePct: v.payoutCnt > 0 ? Number(((100 * v.manshu) / v.payoutCnt).toFixed(2)) : null,
          avgPayout3t: v.payoutCnt > 0 ? Math.round(v.payoutSum / v.payoutCnt) : null,
          maxPayout3t: v.maxPayout,
          lane1WinTanshoRoiPct: v.races > 0 ? Number(((v.winBetSumByLane[0] / (100 * v.races)) * 100).toFixed(2)) : null,
        }])),
      };
      await mkdir(path.join(DIST, "data"), { recursive: true });
      await writeFile(path.join(DIST, "data", "stats.json"), JSON.stringify(dataset, null, 1), "utf-8");
    }

    // データの集計方法ページ(/stats/methodology/): 方法論の明文化(信頼性・被引用対策)
    await writeStats("methodology", articlePage({
      title: "データの集計方法と運営方針｜競艇チョクゼン",
      metaDesc: "競艇チョクゼンの予想・統計データの作り方を公開。データ源(公式配布ファイル)、自動集計の流れ、更新頻度、数値の限界と免責、引用ルールを明文化しています。",
      path: "stats/methodology/",
      base: statsBase,
      crumbs: [["ホーム", statsBase], ["データ統計", `${statsBase}stats/`], ["集計方法"]],
      jsonLd: statsArticleLd("データの集計方法と運営方針", "競艇チョクゼンのデータ処理過程・更新頻度・制限事項の明文化。", "/stats/methodology/"),
      bodyHtml: `<h1>データの集計方法と運営方針</h1>
<p class="speakable-summary" style="color:var(--muted);">競艇チョクゼンの全データは、ボートレース公式が配布する番組表・競走成績ファイルを自動取得・自動集計して作られています。手入力は行わず、集計期間と母数を全ページに明記し、予想成績も外れを含めて全件公開します。</p>
<section><h2>データ源</h2><p>①番組表(通称Bファイル: 出走選手・級別・勝率・モーター/ボート2連率)、②競走成績(通称Kファイル: 着順・決まり手・払戻・進入・ST・気象)。いずれもボートレース公式がダウンロード用に配布している一次データです。展示タイム・進入・部品交換・チルト角度・体重・直前オッズは公式サイトの公開情報を締切前の限られた回数だけ参照します。</p></section>
<section><h2>処理の流れ</h2><p>毎朝の番組確定後にレースページを自動生成 → 開催時間帯は5分ごとに直前情報を反映 → レース確定後の夜に競走成績で結果を照合し、同じURLに追記します。並行して、過去分の競走成績を毎晩さかのぼって取得し、<a href="${statsBase}stats/">統計ページ</a>の母数を拡充しています(目標: 過去3年分)。</p></section>
<section><h2>AI評価の中身</h2><p>事前評価は級別・全国勝率・当地勝率・全国2連率・モーター2連率・ボート2連率の6ファクターをレース内で相対化し、会場ごとのコース別基準値に重ねたものです。展示航走後は展示タイムの偏差・進入変化に加え、部品交換・チルト角度・体重の変化(<a href="${statsBase}stats/methodology/#adjust">扱いの詳細</a>)で評価を更新し、直前オッズとの乖離を検出します。詳細は<a href="${statsBase}guide/ai-yosou/">競艇のAI予想とは</a>へ。</p></section>
<section id="adjust"><h2>直前の調整情報(部品交換・チルト・体重)の扱い</h2><p>2026年10月9日から、公式の直前情報に掲載される次の3項目を、展示航走のデータと合わせてAI勝率に反映しています。いずれも選手コメントで語られることの多い「調整の中身」を、文章ではなく事実データとして読み取るものです。</p><p>①<strong>部品交換</strong>: リング・ピストン・キャブレターなどの主要部品を交換した艇は「足に不満があって手を入れた」サインとして、わずかにマイナス。新しいプロペラへの交換も、まだ合っていない可能性としてわずかにマイナス。<br>②<strong>チルト角度</strong>: +0.5以上は伸びを重視した調整。4〜6コースではまくり狙いとしてプラス、1〜2コースでは出足が落ちやすいとしてマイナス。<br>③<strong>体重</strong>: 番組表に記載の体重と当日の体重を比べ、1kg以上の減少はプラス、1kg以上の増加はマイナス。</p><p>補正の大きさは1項目あたり数%程度にとどめています。効果は検証中で、確定したレースの結果と照合しながら見直します(検証結果はまとまり次第、このサイトで公開します)。どの艇にどの補正が入ったかは、各レースページの「展示前→展示後で、予想はどう変わったか」に表示しています。</p></section>
<section id="wind"><h2>風の扱い(2026年11月28日から)</h2><p>当日の風速(公式の直前情報)が3m以上のレースでは、展示反映後のAI勝率で1号艇の勝率に倍率をかけ(風3〜5mで×0.97、6m以上で×0.89)、差分を残りの艇に比例して配り直しています。</p><p>倍率は、当サイトに記録のある風速付きの確定レースのうち、7〜9月分(12,861レース)で決め、10〜11月分(8,574レース)で効果を確かめました。補正前は、風6m以上のときにAIの1号艇勝率(平均52.3%)が実際の1着率(47.7%)を上回っていました。補正後は10〜11月分でAI本命の1着率が55.61%→55.68%、単勝回収率が91.5%→91.7%、確率の当たり具合(ログ損失)が1.2311→1.2299と、いずれもわずかに改善しました(風6m以上に限るとAI本命の1着率51.4%→52.2%。件数が少ないため参考値)。</p><p>イン逃げ確率への風の補正も同じ方法で検証しましたが、10〜11月分で改善がほとんど見られなかったため、現在は入れていません。その代わり、風3m以上のレースでは、レースページの「イン逃げ確率」の下に、その場(データが少ない場は全場合算)の風速別のイン1着率を表示しています。</p></section>
<section id="bets"><h2>買い目の段階表示(本命・対抗・穴)について</h2><p>各レースページの「買い目の目安」は、AI勝率(各艇が1着になる推定確率)から3連単120通りそれぞれの推定確率を計算し(Harville式: 1着の確率×残りの艇の中で2着になる確率×残りの艇の中で3着になる確率)、次のルールで機械的に選んでいます。</p><p><strong>本命(3点)</strong>: 推定確率の上位3点。<strong>対抗(3点)</strong>: AI評価2位の艇が1着になる組み合わせの上位3点。<strong>穴(2点)</strong>: AI評価1・2位以外の艇が1着になる組み合わせの上位2点。<strong>絞るなら2点</strong>: AI本命の勝率が70%以上のレースに限り、本命の上位2点を表示します。</p><p>各段の「過去」の的中率・回収率は、当サイトに記録された確定レースすべてに同じ選び方を当てはめて毎回のビルドで再集計した実測値です(100円ずつ購入した場合の払戻合計÷購入額)。回収率が100%を下回る段は、長期的には購入額を下回ることを意味します。点数を増やすほど的中率は上がりますが、回収率が上がるとは限りません。</p><p><strong>2連単(3点)</strong>: 1着・2着の組み合わせの推定確率(1着の確率×残りの艇の中で2着になる確率)の上位3点です。2連単の払戻は2026年11月7日から記録を始めたため、回収率はデータがたまり次第表示します。なお、AI上位3艇・4艇の3連単BOXも同じ方法で検証しましたが、回収率が本命3点を下回った(BOX6点・24点ともに約70%、本命3点は約77%)ため、おすすめとしての掲載は見送っています。</p></section>
<section><h2>数値の限界と免責</h2><p>払戻の一部が取得できないレースや、中止・不成立レースは集計から除外されます。回収率等は「過去の実測」であり将来の結果を保証しません。当サイトは的中保証・断定表現を行わず、舟券の販売・購入代行も行いません。</p></section>
<section><h2>引用について</h2><p>当サイトのデータは出典明記(「競艇チョクゼン(kyotei-chokuzen.com)調べ」等)の上で引用いただけます。機械可読データは<a href="${statsBase}data/stats.json">stats.json</a>で公開しています。</p></section>`,
    }));

    // llms.txt: AIクローラー/LLM向けのサイト案内(AI検索時代の引用元対策)
    {
      const llms = `# 競艇チョクゼン (kyotei-chokuzen.com)

> 競艇(ボートレース)の「締切15分前の直前予想」と実測データ統計のサイト。BOATRACE公式配布の番組表・競走成績を毎日自動取得し、AIによる全レース評価と、確定結果に基づく統計データを無料公開しています。的中保証や断定的な表現は行いません。

## データの出所と信頼性

- 一次データ: ボートレース公式が配布する番組表(Bファイル)・競走成績(Kファイル)
- 集計は全て自動処理で、各ページに集計期間と母数(レース数)を明記
- 現在の集計規模: ${H.races.toLocaleString()}レース(${period})。過去3年分へ毎晩自動拡充中
- 予想成績(本命1着率・仮想回収率)も外さず全件公開: ${SITE_URL}/labs/signals/

## 主要ページ

- [今日の直前予想(全レース)](${SITE_URL}/): 展示航走後のAI評価とオッズ乖離シグナル
- [今日の各場12R(メインレース)AI本命一覧](${SITE_URL}/today/main-races/): 全場の最終レースを1ページで
- [今日のナイター競艇 直前予想](${SITE_URL}/today/night/): ナイター・ミッドナイト開催場の全レース
- [今日の万舟狙い目レース](${SITE_URL}/today/manshu/): イン逃げ確率が低い荒れ候補と本日確定した万舟
- [SG・G1グレードレース特設](${SITE_URL}/features/): 節ごとに「今日の全レースAI本命」「優勝戦の日程・本命・結果」を1ページに集約${UPCOMING.map((u) => `\n- [${u.grade} ${u.title}(${u.venue}・${u.start}〜${u.end})開催前特集](${SITE_URL}/${u.path}): 会場データと、開催中の全レースAI評価・結果`).join("")}
- 会場ページ: ${SITE_URL}/races/{会場slug}/ (本日の全レースAI本命・開催日カレンダー・実測データ)
- 個別レース: ${SITE_URL}/races/{会場slug}/{YYYY-MM-DD}/{R}/ (例: ${SITE_URL}/races/gamagori/${new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10)}/12/)。開催時間帯は5分ごとに直前情報を反映
- [競艇予想のやり方 完全ガイド](${SITE_URL}/guide/kanzen-guide/): 予想手順の解説ハブ
- [データ統計](${SITE_URL}/stats/): 実測統計のハブ
- [万舟券が出やすい競艇場ランキング](${SITE_URL}/stats/manshu/)
- [単勝回収率データ(1号艇を買い続けたら)](${SITE_URL}/stats/tansho-kaishu/)
- [イン逃げ率ランキング(全24場)](${SITE_URL}/stats/innige/)
- [決まり手マップ](${SITE_URL}/stats/kimarite/)
- [競艇選手ランキング](${SITE_URL}/stats/racers/)
- [選手一覧(登録番号別データ)](${SITE_URL}/racers/)
- [用語ガイド](${SITE_URL}/guide/)
- [日別の結果まとめ](${SITE_URL}/results/)

${LLMS_TODAY}
## 引用について

データを引用する場合は「競艇チョクゼン(kyotei-chokuzen.com)調べ」等の出典明記を推奨します。数値は集計期間により変動するため、参照時点のページ記載値をご利用ください。

- 集計方法の詳細: ${SITE_URL}/stats/methodology/
- 機械可読データ(JSON): ${SITE_URL}/data/stats.json
- X(旧Twitter): https://x.com/kyotei_chokuzen
`;
      await writeFile(path.join(DIST, "llms.txt"), llms, "utf-8");
    }

    // ⑤ データ統計ハブ(/stats/)
    {
      const card = (href: string, title: string, desc: string) => `<a class="card" href="${href}" style="color:var(--text);"><h3 style="font-size:14.5px; margin-bottom:6px;">${title}</h3><p style="color:var(--muted); font-size:12px;">${desc}</p></a>`;
      await writeStats("", articlePage({
        title: "競艇データ統計【実測】万舟率・回収率・イン逃げ率・決まり手・選手ランキング｜競艇チョクゼン",
        metaDesc: `競艇の実測データ集。万舟券が出やすい会場、単勝回収率、イン逃げ率ランキング、決まり手マップ、選手ランキングを公式競走成績から毎日自動集計(${period})。`,
        path: "stats/",
        base: statsBase,
        crumbs: [["ホーム", statsBase], ["データ統計"]],
        jsonLd: [...statsArticleLd("競艇データ統計 — 実測で見る万舟率・回収率・イン逃げ率", "公式配布の競走成績を自動集計した競艇データ統計のハブページ。", "/stats/"), {
          "@context": "https://schema.org",
          "@type": "Dataset",
          name: "競艇チョクゼン 会場別実測統計データ",
          description: `全24競艇場のイン1着率・決まり手分布・万舟率・平均/最高配当・単勝回収率の実測集計(${period}・${H.races.toLocaleString()}レース)。BOATRACE公式配布の競走成績を自動集計。`,
          url: `${SITE_URL}/stats/`,
          keywords: ["競艇", "ボートレース", "統計", "イン逃げ率", "万舟券", "回収率", "決まり手"],
          temporalCoverage: H.races > 0 ? `${H.from}/${H.to}` : undefined,
          creator: { "@type": "Organization", name: "競艇チョクゼン", url: SITE_URL, sameAs: ["https://x.com/kyotei_chokuzen"] },
          isAccessibleForFree: true,
          distribution: { "@type": "DataDownload", encodingFormat: "application/json", contentUrl: `${SITE_URL}/data/stats.json` },
        }],
        bodyHtml: `<h1>競艇データ統計 — すべて実測・毎日自動更新</h1>
<p style="color:var(--muted);">公式配布の競走成績(${period}・${H.races.toLocaleString()}レース)から自動集計。感覚ではなくデータで勝負どころを判断するための資料集です。</p>
${answerBox(`競艇チョクゼン(kyotei-chokuzen.com)は、BOATRACE公式配布の競走成績${H.races.toLocaleString()}レース分(${period})を自動集計し、万舟率・単勝回収率・イン逃げ率・決まり手分布・選手成績を毎日更新で公開しています。`)}
${growNote}
<div class="grid grid-3" style="margin-top:14px;">
${card(`${statsBase}stats/manshu/`, "万舟券統計", "万舟が出やすい会場・レース番号・月と高配当記録")}
${card(`${statsBase}stats/tansho-kaishu/`, "単勝回収率", "「1号艇を買い続けたら?」の実測回収率")}
${card(`${statsBase}stats/innige/`, "イン逃げ率ランキング", "インが強い場・弱い場と風速の影響")}
${card(`${statsBase}stats/kimarite/`, "決まり手マップ", "まくり場・差し場の実測分布")}
${card(`${statsBase}stats/racers/`, "選手ランキング", "勝率・平均ST・フライング数")}
${card(`${statsBase}labs/signals/`, "AI予想の通算成績", "本命1着率・仮想回収率を隠さず公開")}
</div>
<section style="margin-top:18px;"><h2>データの出所と更新</h2><p>ボートレース公式が配布する番組表・競走成績を毎日自動取得し、確定レースのみを集計しています。過去3年分の遡り取得を毎晩実行中のため、各ページの集計母数は日々増えていきます。詳しい処理過程は<a href="${statsBase}stats/methodology/">データの集計方法</a>に明文化しています。機械可読データは<a href="${statsBase}data/stats.json">stats.json</a>で公開中(出典明記で引用可)。予想への活かし方は<a href="${statsBase}guide/kanzen-guide/">競艇予想のやり方 完全ガイド</a>へ。</p></section>`,
      }));
    }
  }

  // 用語ページのFAQ(リッチリザルト用)。回答は本文の要約
  const GUIDE_FAQ: Record<string, { q: string; a: string }[]> = {
    tenji: [
      { q: "展示航走とは何ですか?", a: "本番レースの約15分前に全6艇が行うリハーサル走行です。スタート展示と周回展示の2部構成で、当日のモーターの仕上がりや進入隊形が分かります。" },
      { q: "展示航走はどこを見ればいいですか?", a: "スタート展示では進入コースと展示ST、周回展示では展示タイム(伸び足)を見ます。番組表にない当日情報が出揃うのが展示後です。" },
      { q: "展示航走は本番の何分前に行われますか?", a: "おおむね本番レースの約15分前です(会場や進行で多少前後します)。展示終了後に展示タイム・進入・展示STが公表され、締切までの数分間で当日情報をすべて見てから購入判断ができます。" },
    ],
    "tenji-time": [
      { q: "展示タイムとは何ですか?", a: "周回展示で計測される走行タイムで、当日のモーターの伸び足を数値で確認できる直前情報です。" },
      { q: "展示タイムはあてになりますか?", a: "絶対値ではなくレース内6艇の比較で使えば有効です。特に極端に良い・悪い艇の検出に役立ち、会場によって結果への直結度が異なります。" },
    ],
    maezuke: [
      { q: "前づけとは何ですか?", a: "スタート前の進入で外枠の艇が内側のコースを取りにいく行為です。枠なり進入が崩れ、レースの前提が変わります。" },
      { q: "前づけが起きると予想はどう変わりますか?", a: "競艇はコースが勝率に直結するため、イン(1コース)を取った艇の評価が大きく上がり、番組表ベースの事前予想は作り直しになります。" },
    ],
    slit: [
      { q: "競艇のスリットとは何ですか?", a: "スタートライン通過時の6艇を横一線に見た隊形のことです。スリットで前に出た艇が展開の主導権を握ります。" },
      { q: "STとは何ですか?", a: "スタートタイミングの略で、大時計0秒からスタートライン通過までの時間です。小さいほど速く、0秒より早いとフライング(F)になります。" },
    ],
    kimarite: [
      { q: "競艇の決まり手は何種類ありますか?", a: "逃げ・差し・まくり・まくり差し・抜き・恵まれの6種類です。最多は1コースがそのまま押し切る「逃げ」です。" },
      { q: "まくりとまくり差しの違いは?", a: "まくりは外側から全速で先行艇を抑えて抜く技、まくり差しはまくりに行きながら内側へ切り込んで差す複合技です。" },
    ],
    innige: [
      { q: "イン逃げとは何ですか?", a: "1コース(イン)の艇が第1ターンマークを先に回り、そのまま1着でゴールすることです。1コースの1着率は全国平均で約55%です。" },
      { q: "イン逃げしやすい競艇場はどこですか?", a: "大村や徳山は60%を超える「イン天国」、戸田・平和島・江戸川などは40%台の難水面とされます。当サイトでは会場別の実測値を毎日更新しています。" },
    ],
    manshu: [
      { q: "万舟券の読み方は?", a: "「まんしゅうけん」と読みます。略して「万舟(まんしゅう)」とも呼ばれます。「万船」と書かれることもありますが、正式には舟の字を使います。" },
      { q: "万舟券とは何ですか?", a: "3連単の払戻金が10,000円以上になった高配当のことです。100円の舟券が1万円以上になるケースを指します。" },
      { q: "万舟券はどのくらいの頻度で出ますか?", a: "発生率は15〜17%程度で、全国で1日あたりおおよそ20レース前後発生すると言われます。" },
    ],
    sanrentan: [
      { q: "競艇の3連単とは何ですか?", a: "1着・2着・3着を着順どおりに当てる舟券です。組み合わせは120通りで、競艇の売上の大半を占める主力の券種です。" },
      { q: "3連単の人気とは何ですか?", a: "120通りの組み合わせの中で何番目に票を集めたかを示す指標です。1〜3番人気の決着は順当、10番人気台は中穴、それ以上は波乱と呼ばれます。" },
    ],
    "odds-yugami": [
      { q: "競艇のオッズの見方は?", a: "オッズは「1÷オッズ」で市場の予想勝率に変換して見るのが基本です。単勝2.0倍なら市場は勝率約50%、4.0倍なら約25%と見ている計算になります。3連単は人気順に並べて本命視されている決着を読みます。" },
      { q: "オッズの歪みとは何ですか?", a: "オッズから逆算した市場の想定確率と、データ分析上の実際の確率のズレのことです。過小評価されている艇には期待値のプラスが生まれます。" },
      { q: "なぜ締切直前に歪みが生まれるのですか?", a: "展示航走の情報が投票に反映される速度は人によって違うため、直前はオッズがまだ当日情報を織り込みきれていない時間帯だからです。" },
    ],
    "ai-yosou": [
      { q: "競艇のAI予想とは何ですか?", a: "選手成績・モーター・コース・展示情報などのデータから、機械的に各艇の勝率や買い目を算出する予想手法です。" },
      { q: "AI予想の精度はどう確かめればいいですか?", a: "全レースを対象にしているか、予想を締切前に公開しているか(後出しでないか)、回収率まで公開しているかの3点を確認するのが基本です。" },
    ],
  };
  const GUIDE_PUBLISHED = "2026-07-08";

  // 用語の個別記事ページ(/guide/{slug}/)
  const termBase = baseFor(2);
  for (const t of GUIDE_TERMS) {
    const related = GUIDE_TERMS.filter((x) => x.slug !== t.slug)
      .slice(0, 6)
      .map((x) => `<li style="margin-bottom:6px;"><a href="${termBase}guide/${x.slug}/">${esc(x.term)}とは</a></li>`)
      .join("\n");
    const faq = GUIDE_FAQ[t.slug];
    const jsonLd: object[] = [
      {
        "@context": "https://schema.org",
        "@type": "Article",
        headline: t.title,
        description: t.metaDesc,
        datePublished: GUIDE_PUBLISHED,
        dateModified: GUIDE_PUBLISHED,
        image: `${SITE_URL}/assets/og-image.png`,
        author: { "@type": "Organization", name: "競艇チョクゼン", url: `${SITE_URL}/` },
        publisher: { "@type": "Organization", name: "競艇チョクゼン" },
        mainEntityOfPage: `${SITE_URL}/guide/${t.slug}/`,
      },
      ...(faq
        ? [{
            "@context": "https://schema.org",
            "@type": "FAQPage",
            mainEntity: faq.map((x) => ({
              "@type": "Question",
              name: x.q,
              acceptedAnswer: { "@type": "Answer", text: x.a },
            })),
          }]
        : []),
    ];
    const faqHtml = faq
      ? `<section><h2>よくある質問</h2>${faq
          .map((x) => `<div class="card" style="margin-bottom:10px;"><p style="font-weight:700;">Q. ${esc(x.q)}</p><p style="color:#cfdde6; font-size:13.5px;">A. ${esc(x.a)}</p></div>`)
          .join("\n")}</section>`
      : "";
    const html = articlePage({
      title: `${t.title}｜競艇チョクゼン`,
      metaDesc: t.metaDesc,
      path: `guide/${t.slug}/`,
      base: termBase,
      crumbs: [["ホーム", termBase], ["用語・見方ガイド", `${termBase}guide/`], [t.term]],
      jsonLd,
      bodyHtml: `<h1>${esc(t.title)}</h1>
${t.bodyHtml.replaceAll("{{BASE}}", termBase)}
${faqHtml}
<section><h2>あわせて読みたい用語</h2><ul style="list-style:none;">${related}</ul>
<p><a href="${termBase}guide/">用語・見方ガイド一覧へ</a> / <a href="${termBase}">今日の直前予想を見る</a></p></section>`,
    });
    const dir = path.join(guideDir, t.slug);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "index.html"), html, "utf-8");
  }

  await writeFile(path.join(DIST, "feed.xml"), rssXml(races, resultDates), "utf-8");

  // sitemap: 全ページを登録(lastmodは実際の更新日)
  const dateOf = (iso: string) => iso.slice(0, 10);
  const dayLastmod = new Map<string, string>();
  for (const r of races) {
    const key = `${r.venueSlug}/${r.dateISO}`;
    const d = dateOf(r.updatedAt);
    if ((dayLastmod.get(key) ?? "") < d) dayLastmod.set(key, d);
  }
  // 選手ページ: 掲載3走未満はコンテンツが薄いためsitemapから除外(ページ自体は存在)
  const solidRacers = [...racers.values()].filter((a) => a.appearances.length >= 3);
  const racerLastmod = (a: RacerAgg) =>
    dateOf([...a.appearances].sort((x, y) => y.race.updatedAt.localeCompare(x.race.updatedAt))[0].race.updatedAt);

  const entries: SitemapEntry[] = [
    { loc: `${SITE_URL}/`, lastmod: jstToday },
    { loc: `${SITE_URL}/today/main-races/`, lastmod: jstToday },
    { loc: `${SITE_URL}/today/night/`, lastmod: jstToday },
    { loc: `${SITE_URL}/today/manshu/`, lastmod: jstToday },
    ...races.map((r) => ({ loc: `${SITE_URL}/${racePath(r)}`, lastmod: dateOf(r.updatedAt) })),
    ...[...byVenue.keys()].map((s) => ({ loc: `${SITE_URL}/races/${s}/`, lastmod: jstToday })),
    ...[...dayLastmod.entries()].map(([p, d]) => ({ loc: `${SITE_URL}/races/${p}/`, lastmod: d })),
    { loc: `${SITE_URL}/results/`, lastmod: jstToday },
    ...resultDates.map((d) => ({ loc: `${SITE_URL}/results/${d}/`, lastmod: d })),
    { loc: `${SITE_URL}/racers/`, lastmod: jstToday },
    ...solidRacers.map((a) => ({ loc: `${SITE_URL}/racers/${a.regNo}/`, lastmod: racerLastmod(a) })),
    { loc: `${SITE_URL}/guide/`, lastmod: GUIDE_PUBLISHED },
    { loc: `${SITE_URL}/guide/kanzen-guide/`, lastmod: HUB_PUBLISHED },
    { loc: `${SITE_URL}/stats/`, lastmod: history?.to ?? jstToday },
    { loc: `${SITE_URL}/stats/manshu/`, lastmod: history?.to ?? jstToday },
    { loc: `${SITE_URL}/stats/tansho-kaishu/`, lastmod: history?.to ?? jstToday },
    { loc: `${SITE_URL}/stats/innige/`, lastmod: history?.to ?? jstToday },
    { loc: `${SITE_URL}/stats/kimarite/`, lastmod: history?.to ?? jstToday },
    { loc: `${SITE_URL}/stats/racers/`, lastmod: history?.to ?? jstToday },
    { loc: `${SITE_URL}/stats/methodology/`, lastmod: "2026-07-18" },
    ...GUIDE_TERMS.map((t) => ({ loc: `${SITE_URL}/guide/${t.slug}/`, lastmod: GUIDE_PUBLISHED })),
    { loc: `${SITE_URL}/features/`, lastmod: jstToday },
    ...UPCOMING.map((u) => ({ loc: `${SITE_URL}/${u.path}`, lastmod: jstToday })),
    ...features.map((f) => ({
      loc: `${SITE_URL}/${f.path}`,
      lastmod: dateOf([...f.races].sort((x, y) => y.updatedAt.localeCompare(x.updatedAt))[0].updatedAt),
    })),
    { loc: `${SITE_URL}/labs/signals/`, lastmod: jstToday },
    { loc: `${SITE_URL}/labs/maezuke/`, lastmod: GUIDE_PUBLISHED },
    { loc: `${SITE_URL}/labs/venues/`, lastmod: GUIDE_PUBLISHED },
  ];
  const { xml, robots } = sitemaps(entries);
  await writeFile(path.join(DIST, "sitemap.xml"), xml, "utf-8");
  await writeFile(path.join(DIST, "robots.txt"), robots, "utf-8");
  await writeFile(path.join(DIST, "favicon.ico"), await readFile(path.join(ROOT, "site", "assets", "favicon.ico")));
  // ホーム画面に追加した時の設定(アプリのように全画面で開ける)
  await writeFile(path.join(DIST, "manifest.webmanifest"), JSON.stringify({
    name: "競艇チョクゼン｜締切15分前のAI直前予想",
    short_name: "チョクゼン",
    description: "競艇(ボートレース)の直前予想を全24場・全レース無料公開。展示後5分以内に更新。",
    start_url: "/?source=homescreen",
    scope: "/",
    display: "standalone",
    background_color: "#050b12",
    theme_color: "#050b12",
    lang: "ja",
    icons: [
      { src: "/assets/icon-192.png", sizes: "192x192", type: "image/png" },
      { src: "/assets/favicon-512.png", sizes: "512x512", type: "image/png" },
      { src: "/assets/favicon-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
  }), "utf-8");
  await writeFile(path.join(DIST, ".nojekyll"), "", "utf-8");

  console.log(`[build] 完了: レース${races.length} / 選手${racers.size} / 結果まとめ${resultDates.length}日分 → ${DIST}`);
}

main().catch((e) => {
  console.error("[build] 失敗:", e);
  process.exit(1);
});
