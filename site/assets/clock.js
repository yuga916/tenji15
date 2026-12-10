/* トップ「レースへジャンプ」の締切表示を見やすく(意見箱の要望・2026-11-28)
 * - 各会場の「次 nR HH:MM」に残り時間を付け、10分前は黄・5分前は赤で強調
 * - 横幅の広い画面(1600px以上・本文の右の余白)では右側に大きな時計(現在時刻と、全場で一番近い締切)を表示 */
(function () {
  var els = document.querySelectorAll(".jg-next[data-close]");
  // 画面幅を問わず「レースへジャンプ」の見出し横に小さな時計を出す(大時計は幅1600px以上のみ。2026-12-10)
  var inline = document.getElementById("jg-clock");
  if (!els.length && !inline) return;
  var pad = function (n) { return String(n).padStart(2, "0"); };
  var clock = null;
  if (window.matchMedia && window.matchMedia("(min-width: 1600px)").matches) {
    clock = document.createElement("div");
    clock.id = "big-clock";
    clock.setAttribute("aria-live", "off");
    clock.style.cssText = "position:fixed; right:24px; top:96px; width:190px; padding:14px 16px; border:1px solid rgba(255,255,255,.12); border-radius:14px; background:rgba(5,11,18,.85); backdrop-filter:blur(8px); z-index:40; text-align:center;";
    document.body.appendChild(clock);
  }
  function tick() {
    var now = Date.now();
    var best = null;
    els.forEach(function (el) {
      var close = new Date(el.getAttribute("data-close")).getTime();
      var diff = close - now;
      var base = "次 " + el.getAttribute("data-race") + "R " + el.getAttribute("data-close").slice(11, 16);
      if (diff <= 0) { if (el.textContent !== base + "(締切)") { el.textContent = base + "(締切)"; el.style.color = "var(--dim)"; } return; }
      var m = Math.floor(diff / 60000);
      var txt = base + (m < 60 ? "(あと" + m + "分)" : "");
      if (el.textContent !== txt) el.textContent = txt;
      var c = diff <= 5 * 60000 ? "#ff5a5a" : diff <= 10 * 60000 ? "#ffd84d" : "var(--text)";
      if (el.getAttribute("data-col") !== c) { el.setAttribute("data-col", c); el.style.color = c; }
      if (!best || diff < best.diff) best = { diff: diff, el: el };
    });
    var jn = new Date(now + 9 * 3600000);
    var hm = pad(jn.getUTCHours()) + ":" + pad(jn.getUTCMinutes());
    if (inline) {
      var itxt, icol = "var(--text)";
      if (best) {
        var bm = Math.floor(best.diff / 60000);
        itxt = "🕒 " + hm + " ・ 次の締切 " + best.el.getAttribute("data-venue") + best.el.getAttribute("data-race") + "R " + (bm >= 1 ? "あと" + bm + "分" : "まもなく");
        icol = best.diff <= 5 * 60000 ? "#ff5a5a" : best.diff <= 10 * 60000 ? "#ffd84d" : "var(--text)";
      } else {
        itxt = "🕒 " + hm + " ・ 本日の締切はすべて終了";
      }
      if (inline.textContent !== itxt) inline.textContent = itxt;
      if (inline.getAttribute("data-col") !== icol) { inline.setAttribute("data-col", icol); inline.style.color = icol; }
    }
    if (clock) {
      // 毎秒の書き換えで数字がちらつくという声(2026-12-09)を受け、秒は出さず「分」単位で表示。
      // 要素は最初に1回だけ作り、文字が変わったときだけ差し替える
      if (!clock.firstChild) {
        clock.innerHTML = '<div style="font-size:11px; color:var(--dim);">現在時刻</div><div class="bc-now" style="font-family:var(--font-display); font-size:34px; font-weight:700; letter-spacing:.04em;"></div><div class="bc-nx"><div style="margin-top:10px; font-size:12px; color:var(--muted);">次の締切</div><div class="bc-race" style="font-size:14px; font-weight:700;"></div><div class="bc-left" style="font-family:var(--font-display); font-size:22px; font-weight:700;"></div></div>';
      }
      var j = new Date(now + 9 * 3600000);
      var setText = function (sel, txt) { var el = clock.querySelector(sel); if (el && el.textContent !== txt) el.textContent = txt; };
      setText(".bc-now", pad(j.getUTCHours()) + ":" + pad(j.getUTCMinutes()));
      var nxBox = clock.querySelector(".bc-nx");
      if (best) {
        nxBox.style.display = "";
        var m = Math.floor(best.diff / 60000);
        setText(".bc-race", best.el.getAttribute("data-venue") + " " + best.el.getAttribute("data-race") + "R " + best.el.getAttribute("data-close").slice(11, 16));
        setText(".bc-left", m >= 1 ? "あと " + m + "分" : "まもなく締切");
        var col = best.diff <= 5 * 60000 ? "#ff5a5a" : best.diff <= 10 * 60000 ? "#ffd84d" : "var(--cyan)";
        var left = clock.querySelector(".bc-left");
        if (left.getAttribute("data-col") !== col) { left.setAttribute("data-col", col); left.style.color = col; }
      } else {
        nxBox.style.display = "none";
      }
    }
  }
  tick();
  setInterval(tick, 1000);
})();

/* ジャンプ表の💛(女子選手出走)表示の切り替え。初期はオフ、設定はこの端末に保存 */
(function () {
  var box = document.getElementById("fem-toggle");
  var rows = document.getElementById("jg-rows");
  if (!box || !rows) return;
  var on = false;
  try { on = localStorage.getItem("kc_show_fem") === "1"; } catch (e) {}
  box.checked = on;
  rows.classList.toggle("show-fem", on);
  box.addEventListener("change", function () {
    rows.classList.toggle("show-fem", box.checked);
    try { localStorage.setItem("kc_show_fem", box.checked ? "1" : "0"); } catch (e) {}
    if (typeof window.gtag === "function") window.gtag("event", "toggle_female_mark", { on: box.checked ? 1 : 0 });
  });
})();
