"use strict";
// Google login is registered for "localhost", so never stay on 127.0.0.1.
if (location.hostname === "127.0.0.1") location.hostname = "localhost";
const $ = (id) => document.getElementById(id);
const DAY = 86400000;
const OTHER = "Other songs";

let state = { videos: [], plays: [], folder: "", path: "" };
let lastPayload = "";
let poll = null;
let range = localStorage.getItem("range") || "7";
let bucket = "date";
let current = null; // { video, playId, seconds, last }

// ---------- small helpers
function el(tag, props = {}, ...kids) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...kids);
  return node;
}
function svg(tag, attrs = {}, text) {
  const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  if (text !== undefined) node.textContent = text;
  return node;
}
async function api(path, body) {
  const res = await fetch(path, body === undefined ? {} : { method: "POST", body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || "Something went wrong."), { status: res.status });
  return data;
}
const songName = (file) => file.replace(/\.[^.]+$/, "");
const fmt = (opts) => { const f = new Intl.DateTimeFormat("en-IN", opts); return (d) => f.format(d); };
const fDate = fmt({ day: "2-digit", month: "short", year: "numeric" });
const fDay = fmt({ day: "numeric", month: "short" });
const fTime = fmt({ hour: "numeric", minute: "2-digit", hour12: true });
const fMonth = fmt({ month: "long", year: "numeric" });
const fMonthShort = fmt({ month: "short", year: "2-digit" });
const hourLabel = (h) => `${h % 12 || 12} ${h % 24 < 12 ? "AM" : "PM"}`;
const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
function duration(s) {
  s = Math.round(s);
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min ${s % 60} s`;
  return `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
}
const fileSize = (b) => (b < 1e6 ? `${Math.max(1, Math.round(b / 1e3))} KB` : b < 1e9 ? `${(b / 1e6).toFixed(1)} MB` : `${(b / 1e9).toFixed(2)} GB`);
const count = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

// ---------- day / night mode
function setTheme(theme) {
  document.documentElement.dataset.theme = theme;
  document.querySelectorAll(".theme-toggle").forEach((b) => { b.textContent = theme === "dark" ? "☀ Day mode" : "☾ Night mode"; });
}
setTheme(localStorage.getItem("theme") || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"));
document.querySelectorAll(".theme-toggle").forEach((b) => b.addEventListener("click", () => {
  const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  localStorage.setItem("theme", next);
  setTheme(next);
}));

// ---------- login
async function start() {
  const me = await api("/api/me");
  $("login").hidden = !!me.user;
  $("app").hidden = !me.user;
  if (me.user) {
    $("user-name").textContent = me.user.guest ? "Not signed in with Google" : me.user.name;
    $("user-name").title = me.user.email;
    $("logout").textContent = me.user.guest ? "Go to login" : "Sign out";
    $("user-pic").hidden = !me.user.picture;
    if (me.user.picture) $("user-pic").src = me.user.picture;
    lastPayload = "";
    await refresh();
    clearInterval(poll);
    poll = setInterval(refresh, 3000);
    return;
  }
  clearInterval(poll);
  $("setup").hidden = $("guest").hidden = me.hasOwner;
  $("setup").open = !me.clientId;
  $("origin").textContent = `http://localhost:${location.port}`;
  $("login-hint").textContent = me.hasOwner
    ? "Use the Google account that owns this dashboard."
    : me.clientId
      ? "The first Google account to sign in becomes the owner. After that, only it can open the dashboard."
      : "Google login needs a free client ID from your own Google account.";
  if (me.clientId) showGoogleButton(me.clientId);
}
function showGoogleButton(clientId) {
  const draw = () => {
    google.accounts.id.initialize({
      client_id: clientId,
      callback: async ({ credential }) => {
        $("login-error").textContent = "";
        try { await api("/api/login", { credential }); await start(); }
        catch (e) { $("login-error").textContent = e.message; }
      },
    });
    $("google-button").replaceChildren();
    google.accounts.id.renderButton($("google-button"), { theme: "filled_blue", size: "large", text: "signin_with", width: 280 });
  };
  if (window.google?.accounts) return draw();
  const script = el("script", { src: "https://accounts.google.com/gsi/client", async: true });
  script.onload = draw;
  script.onerror = () => { $("login-error").textContent = "Could not load Google sign-in. Check your internet connection and reload."; };
  document.head.append(script);
}
$("setup-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("login-error").textContent = "";
  try { await api("/api/setup", { clientId: $("client-id").value }); location.reload(); }
  catch (err) { $("login-error").textContent = err.message; }
});
$("guest").addEventListener("click", async () => {
  try { await api("/api/guest", {}); await start(); }
  catch (e) { $("login-error").textContent = e.message; }
});
$("logout").addEventListener("click", async () => {
  $("video").pause();
  beat(false);
  await api("/api/logout", {});
  location.reload();
});

// ---------- sync with the server and folder
async function refresh() {
  let next;
  try { next = await api("/api/state"); }
  catch (e) {
    if (e.status === 401) { $("video").pause(); clearInterval(poll); await start(); }
    else $("folder-count").textContent = "Not connected. Is the dashboard window still running?";
    return;
  }
  const payload = JSON.stringify(next);
  const minute = Math.floor(Date.now() / 60000);
  if (payload + minute === lastPayload) return;
  lastPayload = payload + minute;
  const listChanged = JSON.stringify(next.videos) !== JSON.stringify(state.videos) || !$("library").children.length;
  state = next;
  $("folder-name").textContent = state.folder;
  $("folder-name").title = state.path;
  const bytes = state.videos.reduce((s, v) => s + v.size, 0);
  $("folder-count").textContent = count(state.videos.length, "video") + (bytes ? `, ${fileSize(bytes)}` : "");
  if (listChanged) drawLibrary();
  draw();
}
function drawLibrary() {
  if (!state.videos.length) {
    $("library").replaceChildren(el("li", { className: "empty", textContent: "No videos yet. Click Browse videos, or drop video files here." }));
    return;
  }
  $("library").replaceChildren(...state.videos.map((v) => {
    const button = el("button", { className: "song", type: "button", title: v.file },
      el("video", { src: `/media/${v.id}#t=1`, preload: "metadata", muted: true, tabIndex: -1 }),
      el("span", {}, el("b", { textContent: songName(v.file) }),
        el("span", { className: "muted", textContent: `${fileSize(v.size)}, added ${fDate(new Date(v.added * 1000))}` })));
    button.dataset.id = v.id;
    button.addEventListener("click", () => playSong(v));
    return el("li", {}, button);
  }));
  markCurrent();
}
function markCurrent() {
  document.querySelectorAll(".song").forEach((b) => b.setAttribute("aria-current", String(current?.video.id === Number(b.dataset.id))));
}
$("open-folder").addEventListener("click", () => api("/api/open-folder", {}).catch((e) => alert(e.message)));

// ---------- uploads
const queue = [];
let uploading = false;
$("browse").addEventListener("click", () => $("file-input").click());
$("file-input").addEventListener("change", (e) => { addFiles(e.target.files); e.target.value = ""; });
const folder = $("folder");
addEventListener("dragover", (e) => e.preventDefault());
addEventListener("drop", (e) => e.preventDefault());
folder.addEventListener("dragover", () => folder.classList.add("drop"));
folder.addEventListener("dragleave", (e) => { if (!folder.contains(e.relatedTarget)) folder.classList.remove("drop"); });
folder.addEventListener("drop", (e) => { folder.classList.remove("drop"); addFiles(e.dataTransfer.files); });

function addFiles(files) {
  for (const file of files) {
    const text = el("span", { textContent: `${file.name}: waiting` });
    const row = el("li", {}, text);
    $("uploads").append(row);
    if (!/\.(mp4|m4v|mov|webm|mkv|ogv|avi|3gp|wmv|mpe?g)$/i.test(file.name)) finish(row, text, `${file.name} is not a supported video file.`, true);
    else queue.push({ file, row, text });
  }
  nextUpload();
}
function finish(row, text, message, bad) {
  row.querySelector("progress")?.remove();
  text.textContent = message;
  text.className = bad ? "error" : "";
  setTimeout(() => row.remove(), bad ? 12000 : 5000);
}
function nextUpload() {
  if (uploading || !queue.length) return;
  uploading = true;
  const { file, row, text } = queue.shift();
  const bar = el("progress", { max: 1, value: 0 });
  bar.setAttribute("aria-label", `Uploading ${file.name}`);
  row.append(bar);
  const xhr = new XMLHttpRequest();
  xhr.open("POST", "/api/upload");
  xhr.setRequestHeader("X-File-Name", encodeURIComponent(file.name));
  xhr.upload.onprogress = (e) => {
    bar.value = e.loaded / e.total;
    text.textContent = `${file.name}: ${Math.floor((e.loaded / e.total) * 100)}%`;
  };
  xhr.onloadend = () => {
    let res = {};
    try { res = JSON.parse(xhr.responseText); } catch { /* connection lost */ }
    if (xhr.status !== 200) finish(row, text, `${file.name} was not uploaded. ${res.error || "The connection was lost."}`, true);
    else if (res.duplicate) finish(row, text, `${file.name} is already in the folder as ${res.file}.`);
    else finish(row, text, `${res.file} uploaded.`);
    uploading = false;
    refresh();
    nextUpload();
  };
  xhr.send(file);
}
addEventListener("beforeunload", (e) => { if (uploading) e.preventDefault(); });

// ---------- player and live tracking
const video = $("video");
function playSong(v) {
  beat(false);
  current = { video: v, playId: null, seconds: 0, last: null };
  $("screen-empty").hidden = true;
  video.hidden = false;
  video.src = `/media/${v.id}`;
  $("now").textContent = songName(v.file);
  markCurrent();
  video.play().catch(() => { /* the error event or the controls cover this */ });
}
function beat(playing) {
  if (!current?.playId) return;
  navigator.sendBeacon("/api/beat", JSON.stringify({ id: current.playId, seconds: current.seconds, playing }));
}
video.addEventListener("playing", async () => {
  const c = current;
  c.last = video.currentTime;
  $("now").textContent = `Playing: ${songName(c.video.file)}`;
  if (c.playId || c.starting) return beat(true);
  c.starting = true;
  try {
    c.playId = (await api("/api/play", { video: c.video.id })).id;
    if (current === c) { beat(!video.paused); refresh(); }
    else navigator.sendBeacon("/api/beat", JSON.stringify({ id: c.playId, seconds: c.seconds, playing: false }));
  } catch { /* playback carries on without tracking */ }
  c.starting = false;
});
video.addEventListener("timeupdate", () => {
  if (!current) return;
  const step = video.currentTime - (current.last ?? video.currentTime);
  if (step > 0 && step < 2) current.seconds += step;
  current.last = video.currentTime;
});
video.addEventListener("pause", () => {
  if (!current) return;
  $("now").textContent = `Paused: ${songName(current.video.file)}`;
  beat(false);
  setTimeout(refresh, 200);
});
video.addEventListener("ended", () => {
  beat(false);
  $("now").textContent = `Finished: ${songName(current.video.file)}`;
  current = { video: current.video, playId: null, seconds: 0, last: null }; // a replay counts as a new play
});
video.addEventListener("error", () => {
  if (current) $("now").textContent = `Your browser cannot play ${current.video.file}. Convert it to MP4 (H.264) and upload it again.`;
});
setInterval(() => { if (!video.paused && !video.ended) beat(true); }, 3000);
addEventListener("pagehide", () => beat(false));

// ---------- charts
function press(group, value) {
  document.querySelectorAll(`#${group} button`).forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.v === value)));
}
$("range").addEventListener("click", (e) => {
  if (!e.target.dataset.v) return;
  range = e.target.dataset.v;
  localStorage.setItem("range", range);
  bucket = { today: "time", 365: "month" }[range] || "date";
  draw();
});
$("bucket").addEventListener("click", (e) => { if (e.target.dataset.v) { bucket = e.target.dataset.v; draw(); } });
if (!["today", "7", "30", "365"].includes(range)) range = "7";
bucket = { today: "time", 365: "month" }[range] || "date";

const tip = $("tip");
function hover(node, text) {
  const show = (x, y) => {
    tip.textContent = text;
    tip.hidden = false;
    const box = tip.getBoundingClientRect();
    tip.style.left = `${Math.max(8, Math.min(x + 14, innerWidth - box.width - 8))}px`;
    tip.style.top = `${y - box.height - 12 < 8 ? y + 16 : y - box.height - 12}px`;
  };
  node.addEventListener("pointermove", (e) => show(e.clientX, e.clientY));
  node.addEventListener("pointerleave", () => { tip.hidden = true; });
}

function draw() {
  tip.hidden = true;
  press("range", range);
  press("bucket", bucket);
  $("bucket").querySelector('[data-v="date"]').disabled = range === "365";
  const today = startOfDay(new Date());
  const days = range === "today" ? 1 : Number(range);
  const from = range === "365" ? new Date(today.getFullYear(), today.getMonth() - 11, 1) : addDays(today, 1 - days);
  const plays = state.plays.map((p) => ({ ...p, at: new Date(p.started * 1000), name: songName(p.file) })).filter((p) => p.at >= from);

  // The three most played songs in this period get blue, orange and bottle green; the rest are grey.
  const totals = new Map();
  for (const p of plays) totals.set(p.video, { name: p.name, n: (totals.get(p.video)?.n || 0) + 1 });
  const ranked = [...totals].sort((a, b) => b[1].n - a[1].n || a[0] - b[0]);
  const groups = ranked.slice(0, 3).map(([id, t], i) => ({ id, name: t.name, n: t.n, color: `var(--c${i + 1})` }));
  const rest = ranked.slice(3).reduce((s, [, t]) => s + t.n, 0);
  if (rest) groups.push({ id: "other", name: ranked.length === 4 ? ranked[3][1].name : OTHER, n: rest, color: "var(--c0)" });
  for (const p of plays) p.group = groups.find((g) => g.id === p.video) || groups.at(-1);

  const live = plays.filter((p) => p.live);
  $("t-live").textContent = live.length || "None";
  $("t-plays").textContent = plays.length.toLocaleString("en-IN");
  $("t-time").textContent = duration(plays.reduce((s, p) => s + p.seconds, 0));
  $("t-top").textContent = groups[0]?.name || "No plays yet";
  $("legend").replaceChildren(...groups.map(key));

  drawDots(plays, groups, from, today);
  drawPie(groups, plays.length);
  drawBars(plays, groups, from, today);
  drawLog(plays);
}
function key(g) {
  const node = el("span", { className: "key", textContent: g.name });
  node.style.setProperty("--k", g.color);
  return node;
}
function empty(id) {
  $(id).replaceChildren(el("p", { className: "empty", textContent: "Nothing played in this period yet. Play a song and it appears here." }));
}
const playText = (p) => `${p.name}\n${fDate(p.at)}, ${fTime(p.at)}\n${p.live ? "Playing now" : `Watched ${duration(p.seconds)}`}`;

function drawDots(plays, groups, from, today) {
  const byHour = range === "today";
  $("dots-note").textContent = byHour ? "Across: time today. One dot per play." : "Across: date. Down: time of day. One dot per play.";
  if (!plays.length) return empty("dots");
  const W = Math.max(280, $("dots").clientWidth), left = byHour ? 12 : 52, right = 16, top = byHour ? 28 : 10;
  const H = byHour ? Math.max(160, groups.length * 62 + top + 28) : 320, bottom = H - 28;
  const root = svg("svg", { width: W, height: H, role: "img", "aria-label": "Dot plot of plays by date and time. The play history table lists the same plays." });
  const hourOf = (d) => d.getHours() + d.getMinutes() / 60 + d.getSeconds() / 3600;
  const every = W < 480 ? 6 : 3;
  let place;
  if (byHour) {
    const x = (h) => left + 8 + (h / 24) * (W - left - right - 16);
    for (let h = 0; h <= 24; h += every) {
      root.append(svg("line", { class: "grid", x1: x(h), x2: x(h), y1: 6, y2: bottom }),
        svg("text", { x: x(h), y: H - 8, "text-anchor": h === 0 ? "start" : h === 24 ? "end" : "middle" }, hourLabel(h)));
    }
    const y = (g) => top + 18 + groups.indexOf(g) * 62;
    const fits = Math.floor((W - 40) / 7);
    for (const g of groups) root.append(svg("text", { class: "value", x: left + 12, y: y(g) - 16 }, g.name.length > fits ? `${g.name.slice(0, fits)}…` : g.name));
    place = (p) => [x(hourOf(p.at)), y(p.group)];
  } else {
    const total = Math.round((addDays(today, 1) - from) / DAY);
    const slot = (W - left - right) / total;
    const x = (d) => left + (Math.round((startOfDay(d) - from) / DAY) + 0.5) * slot;
    const y = (h) => top + (h / 24) * (bottom - top);
    for (let h = 0; h <= 24; h += 6) {
      root.append(svg("line", { class: "grid", x1: left, x2: W - right, y1: y(h), y2: y(h) }),
        svg("text", { x: left - 8, y: y(h) + 4, "text-anchor": "end" }, hourLabel(h)));
    }
    const step = Math.ceil(total / Math.max(2, Math.floor((W - left) / 76)));
    for (let i = total - 1; i >= 0; i -= step) {
      const d = addDays(from, i);
      root.append(svg("text", { x: Math.min(x(d), W - 22), y: H - 8, "text-anchor": "middle" }, fDay(d)));
    }
    place = (p) => [x(p.at), y(hourOf(p.at))];
  }
  for (const p of [...plays].sort((a, b) => a.live - b.live || a.started - b.started)) {
    const [cx, cy] = place(p);
    if (p.live) root.append(svg("circle", { class: "halo", cx, cy, r: 11 }));
    root.append(svg("circle", { class: "mark", cx, cy, r: p.live ? 7 : 5.5, style: `fill:${p.group.color}` }));
    const hit = svg("circle", { class: "hit", cx, cy, r: 11 });
    hover(hit, playText(p));
    root.append(hit);
  }
  $("dots").replaceChildren(root);
}

function drawPie(groups, total) {
  if (!total) return empty("pie");
  const size = 220, r = 104, c = size / 2;
  const root = svg("svg", { viewBox: `0 0 ${size} ${size}`, width: size, height: size, style: "margin:0 auto", role: "img", "aria-label": "Pie chart of plays by song, listed below." });
  const point = (a) => `${c + r * Math.sin(a)} ${c - r * Math.cos(a)}`;
  const percent = (n) => { const v = (n / total) * 100; return v < 1 ? "<1%" : `${Math.round(v)}%`; };
  let angle = 0;
  for (const g of groups) {
    const end = angle + (g.n / total) * Math.PI * 2;
    const slice = groups.length === 1
      ? svg("circle", { class: "mark", cx: c, cy: c, r, style: `fill:${g.color}` })
      : svg("path", { class: "mark", d: `M${c} ${c}L${point(angle)}A${r} ${r} 0 ${end - angle > Math.PI ? 1 : 0} 1 ${point(end)}Z`, style: `fill:${g.color}` });
    hover(slice, `${g.name}\n${count(g.n, "play")} (${percent(g.n)})`);
    root.append(slice);
    angle = end;
  }
  $("pie").replaceChildren(root, el("ul", { className: "pie-list" }, ...groups.map((g) => el("li", {}, key(g), el("span", { textContent: `${count(g.n, "play")}, ${percent(g.n)}` })))));
}

function drawBars(plays, groups, from, today) {
  if (!plays.length) return empty("bars");
  const slots = [];
  if (bucket === "time") for (let h = 0; h < 24; h++) slots.push({ label: hourLabel(h), full: `${hourLabel(h)} to ${hourLabel(h + 1)}`, test: (d) => d.getHours() === h });
  else if (bucket === "month") {
    for (let m = new Date(from.getFullYear(), from.getMonth(), 1); m <= today; m = new Date(m.getFullYear(), m.getMonth() + 1, 1)) {
      const at = m;
      slots.push({ label: fMonthShort(at), full: fMonth(at), test: (d) => d.getMonth() === at.getMonth() && d.getFullYear() === at.getFullYear() });
    }
  } else for (let d = from; d <= today; d = addDays(d, 1)) { const at = +d; slots.push({ label: fDay(d), full: fDate(d), test: (x) => +startOfDay(x) === at }); }
  for (const s of slots) {
    const mine = plays.filter((p) => s.test(p.at));
    s.total = mine.length;
    s.parts = groups.map((g) => ({ g, n: mine.filter((p) => p.group === g).length })).filter((x) => x.n);
  }
  const W = Math.max(280, $("bars").clientWidth), H = 250, left = 36, top = 22, bottom = H - 28;
  const max = Math.max(...slots.map((s) => s.total));
  const step = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000].find((n) => max / n <= 4) || 10000;
  const ceiling = Math.ceil(max / step) * step;
  const y = (n) => bottom - (n / ceiling) * (bottom - top);
  const root = svg("svg", { width: W, height: H, role: "img", "aria-label": `Bar chart of number of plays by ${bucket}. The play history table lists the same plays.` });
  for (let n = 0; n <= ceiling; n += step) {
    root.append(svg("line", { class: "grid", x1: left, x2: W, y1: y(n), y2: y(n) }), svg("text", { x: left - 8, y: y(n) + 4, "text-anchor": "end" }, n));
  }
  const slot = (W - left) / slots.length, bw = Math.min(24, slot * 0.7);
  const skip = Math.ceil(slots.length / Math.max(2, Math.floor((W - left) / 58)));
  slots.forEach((s, i) => {
    const mid = left + (i + 0.5) * slot, x = mid - bw / 2;
    if ((slots.length - 1 - i) % skip === 0) root.append(svg("text", { x: mid, y: H - 8, "text-anchor": "middle" }, s.label));
    if (!s.total) return;
    let base = 0;
    s.parts.forEach(({ g, n }, j) => {
      const lo = y(base) - (j ? 2 : 0), hi = y(base + n), last = j === s.parts.length - 1;
      const h = Math.max(1, lo - hi), rr = last ? Math.min(4, h, bw / 2) : 0;
      root.append(svg("path", { style: `fill:${g.color}`, d: `M${x} ${lo}V${lo - h + rr}Q${x} ${lo - h} ${x + rr} ${lo - h}H${x + bw - rr}Q${x + bw} ${lo - h} ${x + bw} ${lo - h + rr}V${lo}Z` }));
      base += n;
    });
    if (s.total === max) root.append(svg("text", { class: "value", x: mid, y: y(s.total) - 6, "text-anchor": "middle" }, s.total));
    const hit = svg("rect", { class: "hit", x: mid - slot / 2, y: top, width: slot, height: bottom - top });
    hover(hit, [s.full, count(s.total, "play"), ...s.parts.map(({ g, n }) => `${g.name}: ${n}`)].join("\n"));
    root.append(hit);
  });
  $("bars").replaceChildren(root);
}

function drawLog(plays) {
  const shown = plays.slice(0, 200);
  $("log").replaceChildren(...shown.map((p) => el("tr", {},
    el("td", { textContent: p.name }), el("td", { textContent: state.folder }), el("td", { textContent: fDate(p.at) }),
    el("td", { textContent: fTime(p.at) }), el("td", { textContent: fMonth(p.at) }),
    el("td", { className: "num" }, p.live ? el("span", { className: "live-tag", textContent: "Playing now" }) : duration(p.seconds)))));
  $("log-note").textContent = !plays.length ? "No plays in this period." : plays.length > shown.length ? `Showing the latest 200 of ${plays.length} plays.` : "";
}
let resizing;
addEventListener("resize", () => { clearTimeout(resizing); resizing = setTimeout(() => { if (!$("app").hidden) draw(); }, 120); });

start().catch((e) => { $("login").hidden = false; $("login-error").textContent = e.message; });
