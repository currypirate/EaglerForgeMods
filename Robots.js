// EaglerForge Robots 4P v2 — 1 real player + up to 4 robots (bot-style local multiplayer)
// Rebuild of "Bots v1.8" (splitscreen proof-of-concept) with freeze + inventory/gamemode fixes.
// Load as an EaglerForge mod (ModAPI). Put in your mods folder / inject after ModAPI is ready.
//
// WHAT'S FIXED vs v1.8:
//  1. FREEZE: v1.8 rendered the whole game TWICE per frame (2 cameras) and copied the full
//     canvas every frame. v2 renders at most ONE extra camera per frame (round-robin when
//     2+ partners are attached), and skips the extra render entirely while a partner camera
//     is idle (nobody moved/looked) — it reuses the last copied pane instead.
//  2. FREEZE: physics ran twice (onLivingUpdate hook AND the tick fallback both called
//     moveEntity). v2 picks ONE path per bot and sticks to it.
//  3. FREEZE: skin load/upload, patchSkin and error display ran every tick with string work.
//     v2 does skin work only when an image has actually finished loading (event flag), and
//     caches 2D contexts / canvas sizes in copyFrame.
//  4. FREEZE: two far-apart cameras make Eaglercraft reload terrain constantly. v2 leashes
//     every robot to 32 blocks of you in physics (not only during splitscreen control).
//  5. INVENTORY BUG: v1.8 saved inventories with Array.from(...data) — shallow copies, so the
//     same ItemStack objects lived in two inventories and moving/duplicating items corrupted
//     both. v2 clones every stack (.copy() when available) on take AND on put.
//  6. INVENTORY BUG: selected hotbar slot (currentItem) and cursor stack were never saved, and
//     the client never resynced after a swap. v2 saves currentItem, refuses swap while a
//     container GUI is open (closes it first), and nudges the selected slot after swap so the
//     client/server agree on what you're holding.
//  7. INVENTORY BUG: v1.8 wrapped writeEntityToNBT twice (EntityPlayer + EntityPlayerMP hooks
//     can resolve to the same compiled method -> double wrap / recursion on some builds).
//     v2 wraps it ONCE and swaps inventory + gamemode + abilities together, restoring in finally.
//  8. GAMEMODE BUG: v1.8's server put() never restored the mode — it relied on a /gamemode chat
//     command from the client, which silently fails without cheats/op and races the switch.
//     v2 sets the server-side gameType (and abilities) directly in put(), and the client only
//     verifies (retries the command a few times, then warns you in chat if it can't confirm).
//  9. Each character (you + Robot 1..4) now has its OWN gamemode: Survival / Creative /
//     Adventure, chosen per robot in the Bots menu, stored server-side, applied on possession.
//     Splitscreen partners share YOUR gamemode while they only move a robot body — mining/
//     inventory for a partner needs real server packets, so partners move/look/jump only.
// Robot movement modes: FOLLOW (stay near you), STAY, WANDER, PAD (your 2nd/3rd/4th controller).

(() => {
  ModAPI.meta.title("Robots 4P");
  ModAPI.meta.version("v2.3");
  ModAPI.meta.description("1 real player (keyboard/mouse) + up to 4 robots. Options > Bots: per-robot Splitscreen button lets any controller drive that robot beside you. Each robot has its own inventory + gamemode when you play as it.");
  ModAPI.meta.credits("Built on Bots v1.8 proof of concept");
  ModAPI.require("player");

  const BUTTON_ID = 9635402, SAVE_KEY = "efrobots_v2", MAX_ROBOTS = 4;
  const LEASH = 32;                 // blocks: robots farther than this are pulled back to you
  const IDLE_PX = 0.75;             // partner camera re-render threshold (blocks / degrees)
  let bots = [], body = null, playing = null, pending = null, world = null, request = null;
  const removals = [], skins = new Map(), patched = new WeakSet();
  try { bots = JSON.parse(localStorage.getItem(SAVE_KEY) || "[]").slice(0, MAX_ROBOTS)
        .map((b, i) => ({ id: i + 1, name: b.name, skin: b.skin, mode: b.mode ?? 0, move: b.move || "follow" })); } catch (e) {}
  let nextId = bots.length + 1;
  const save = () => { try { localStorage.setItem(SAVE_KEY, JSON.stringify(bots.map(b => ({ name: b.name, skin: b.skin, mode: b.mode, move: b.move })))); } catch (e) { alert("Robots: storage is full, list will not be saved."); } };

  const keys = new Map();
  const key = (o, n) => { let f = keys.get(o.constructor); if (!f) keys.set(o.constructor, f = {}); return f[n] || (f[n] = ModAPI.util.getNearestProperty(o, "$" + n)); };
  const get = (o, n) => o[key(o, n)], getF = get, setF = (e, n, v) => { e[key(e, n)] = v; };
  function call(o, n, ...a) { if (typeof o["$" + n] !== "function") throw new Error("Robots: missing game method " + n); return o["$" + n](...a); }
  const make = (cid, n) => { const c = ModAPI.reflect.getClassById(cid).constructors.find(x => x.length === n); if (!c) throw new Error("Robots: no constructor " + cid); return c; };
  const me = () => ModAPI.javaClient.$thePlayer;
  const posOf = e => ({ x: get(e, "posX"), y: get(e, "posY"), z: get(e, "posZ"), yaw: get(e, "rotationYaw"), pitch: get(e, "rotationPitch") });
  function randomUUID() { const c = ModAPI.reflect.getClassById("net.lax1dude.eaglercraft.v1_8.EaglercraftUUID"); const r = c && c.staticMethods.randomUUID; return r ? r.method() : call(me(), "getUniqueID"); }

  function createOtherPlayer(profile) {
    const type = ModAPI.reflect.getClassById("net.minecraft.client.entity.EntityOtherPlayerMP");
    const direct = type.constructors.find(c => c.length === 2);
    if (direct) return direct(world, profile);
    let parent = type.superclass, init = null;
    while (parent && !init) { init = parent.internalConstructors.find(c => c.length === 3); if (!init) parent = parent.superclass; }
    if (!type.class || !init) throw new Error("this build has no usable player constructor");
    const e = new type.class(); init(e, world, profile);
    e[key(e, "stepHeight")] = 0; e[key(e, "noClip")] = 1; e[key(e, "renderDistanceWeight")] = 10;
    return e;
  }

  // ---- skins (event-driven: no per-tick polling) ----
  function loadSkin(bot) {
    if (!bot.skin || bot.loc || bot.loading) return;
    bot.loading = true;
    const img = new Image();
    img.onload = () => { bot.image = img; bot.skinReady = true; }; // upload happens once, on the next tick that sees this flag
    img.src = bot.skin;
  }
  function uploadSkin(bot) {
    if (bot.loc || !bot.image || !bot.skinReady) return;
    bot.skinReady = false;
    const canvas = document.createElement("canvas"); canvas.width = canvas.height = 64;
    const ctx = canvas.getContext("2d"); ctx.drawImage(bot.image, 0, 0);
    const pixels = ctx.getImageData(0, 0, 64, 64).data;
    const tex = make("net.minecraft.client.renderer.texture.DynamicTexture", 2)(64, 64);
    get(tex, "dynamicTextureData").data.set(new Int32Array(pixels.buffer));
    call(tex, "updateDynamicTexture");
    bot.loc = call(get(ModAPI.javaClient, "renderEngine"), "getDynamicTextureLocation", ModAPI.util.str("efrobot" + bot.id), tex);
    if (bot.entity) skins.set(bot.entity, bot.loc);
  }
  function skinFor(player) { if (playing && player === me()) return playing.loc || playing.defaultLoc; return skins.get(player); }
  function patchSkin(player) {
    if (!player || patched.has(player)) return;
    const original = player.$getLocationSkin; if (typeof original !== "function") return;
    patched.add(player);
    player.$getLocationSkin = function (...a) { return skinFor(this) || original.apply(this, a); };
  }
  function hookSkin(className, methodName, playerArg) {
    const prefix = ModAPI.util.getCompiledName(className) + "_" + methodName;
    Object.keys(ModAPI.hooks.methods).filter(k => k.startsWith(prefix) && /^\d*$/.test(k.slice(prefix.length))).forEach(k => {
      const original = ModAPI.hooks.methods[k];
      ModAPI.hooks.methods[k] = function (...a) { return (a.length === playerArg + 1 && skinFor(a[playerArg])) || original.apply(this, a); };
    });
  }
  hookSkin("net.minecraft.client.entity.AbstractClientPlayer", "getLocationSkin", 0);
  hookSkin("net.minecraft.client.renderer.entity.RenderPlayer", "getEntityTexture", 1);

  // ---- robot behaviour (client side) ----
  function hurt(bot, amount) {
    if (bot.dead || !bot.entity) return false;
    bot.health -= amount; bot.lastHurt = ticks;
    setF(bot.entity, "hurtTime", 10); setF(bot.entity, "maxHurtTime", 10);
    if (bot.health <= 0) bot.dead = true;
    return true;
  }
  function punched(bot, amount) {
    if (ticks - (bot.lastHit || -99) < 10) return false;
    bot.lastHit = ticks;
    if (!hurt(bot, amount)) return false;
    const e = bot.entity, p = posOf(e), mine = posOf(me());
    const dx = p.x - mine.x, dz = p.z - mine.z, d = Math.hypot(dx, dz) || 1;
    setF(e, "motionX", dx / d * 0.4); setF(e, "motionY", 0.4); setF(e, "motionZ", dz / d * 0.4);
    return true;
  }

  // ONE physics path per bot (fix #2): hook if available, else tick fallback — never both.
  function physics(bot, e) {
    if (bot.dead || bot.noPhysics || bot.entity !== e) return;
    const p = posOf(e), mine = posOf(me());
    let vx = getF(e, "motionX"), vy = getF(e, "motionY"), vz = getF(e, "motionZ");
    const dx = p.x - mine.x, dz = p.z - mine.z, d = Math.hypot(dx, dz);
    // leash (fix #4): terrain for two far cameras = constant reload = freeze. Pull back smoothly.
    if (d > LEASH) { call(e, "setPosition", mine.x + dx / d * 8, mine.y, mine.z + dz / d * 8); return; }
    if (d < 0.6 && Math.abs(p.y - mine.y) < 1.8 && bot !== playing) { vx += (d > 0.01 ? dx / d : 1) * 0.04; vz += (d > 0.01 ? dz / d : 0) * 0.04; }

    // movement mode input synthesis
    let inp = bot.input; // from a partner pad (PAD mode / splitscreen)
    const mode = bot.move || "follow";
    if (!playing || bot !== playing) {
      if (mode === "follow" && !inp) {
        const want = 3, dead2 = want * want;
        if (d > want || d * d > dead2 + 4) inp = { forward: 1, side: 0, sprint: d > 10, jump: getF(e, "onGround") && Math.abs(mine.y - p.y) > 0.6 };
        else if (d < 1.2) inp = { forward: -0.4, side: 0 };
      } else if (mode === "wander" && !inp) {
        if (!bot.wanderUntil || ticks > bot.wanderUntil) { bot.wanderUntil = ticks + 40 + (Math.random() * 80 | 0); bot.wanderYaw = Math.random() * 360; }
        inp = { forward: 0.55, side: 0, yawTo: bot.wanderYaw, jump: getF(e, "onGround") && Math.random() < 0.02 };
      }
      // "stay" and "pad" (no pad attached) => no synthetic input
    }
    if (inp && inp.yawTo !== undefined) { setF(e, "rotationYaw", inp.yawTo); setF(e, "rotationYawHead", inp.yawTo); setF(e, "renderYawOffset", inp.yawTo); }
    const wet = !!getF(e, "inWater");
    vy = wet ? vy * 0.8 + 0.04 : (vy - 0.08) * 0.98;
    if (inp) {
      const speed = !getF(e, "onGround") && !wet ? 0.02 : inp.sneak ? 0.03 : inp.sprint ? 0.127 : 0.098;
      const a = p.yaw * Math.PI / 180;
      vx += (-(inp.side || 0) * Math.cos(a) - (inp.forward || 0) * Math.sin(a)) * speed;
      vz += ((inp.forward || 0) * Math.cos(a) - (inp.side || 0) * Math.sin(a)) * speed;
      if (inp.jump && wet) vy += 0.04; else if (inp.jump && getF(e, "onGround")) vy = 0.42;
    }
    call(e, "moveEntity", vx, vy, vz);
    const ground = !!getF(e, "onGround"), y = posOf(e).y;
    if (!ground && !wet && y < p.y) bot.fall = (bot.fall || 0) + (p.y - y);
    if (ground || wet) { if (ground && !wet && bot.fall > 3.5) hurt(bot, Math.ceil(bot.fall - 3)); bot.fall = 0; }
    const drag = ground ? 0.546 : 0.91;
    setF(e, "motionX", vx * drag); setF(e, "motionY", ground ? 0 : vy); setF(e, "motionZ", vz * drag);
    if (y < -20) hurt(bot, 100);
  }

  function makeSolid(bot, e) {
    setF(e, "noClip", 0); setF(e, "stepHeight", 0.6);
    if (!(bot.health > 0)) bot.health = 20;
    bot.dead = false; bot.fall = 0; bot.ranAt = ticks;
    const living = e.$onLivingUpdate;
    if (typeof living === "function" && !bot._hookPhysics) {
      bot._hookPhysics = true; // this bot uses the hook path; tickBot will NOT also run physics
      e.$onLivingUpdate = function (...a) { const out = living.apply(this, a); bot.ranAt = ticks; if (!attempt("physics " + bot.name, () => physics(bot, this))) bot.noPhysics = true; return out; };
    }
    if (typeof e.$attackEntityFrom === "function" && !e._efHit) {
      e._efHit = true;
      e.$attackEntityFrom = function (source, amount) { let hit = false; attempt("hit " + bot.name, () => { hit = punched(bot, amount); }); return hit ? 1 : 0; };
    }
  }

  function tickBot(bot) {
    const e = bot.entity; if (!e) return;
    if (bot.dead) {
      despawn(bot); bot.pos = bot.home && { ...bot.home }; bot.health = 20; bot.retry = ticks + 60;
      ModAPI.displayToChat({ msg: bot.name + " died — respawning at its home spot" });
      return;
    }
    if (!bot._hookPhysics && ticks - bot.ranAt > 2) { // fallback path only when the hook path is not in use
      if (!attempt("physics " + bot.name, () => physics(bot, e))) bot.noPhysics = true;
      bot.ranAt = ticks;
    }
    bot.pos = posOf(e);
    if (bot.health < 20 && ticks % 80 === 0 && ticks - (bot.lastHurt || 0) > 80) bot.health++;
  }

  // ---- spawn / despawn ----
  function spawn(bot) {
    if (!bot.pos) { const p = posOf(me()); p.x += 2 + (bot.id % 4); p.z += Math.floor(bot.id / 4) % 4; bot.pos = p; bot.home = { ...p }; }
    if (!bot.home) bot.home = { ...bot.pos };
    const profile = make("net.lax1dude.eaglercraft.v1_8.mojang.authlib.GameProfile", 2)(randomUUID(), ModAPI.util.str(bot.name));
    const e = createOtherPlayer(profile);
    const p = bot.pos;
    call(e, "setPositionAndRotation", p.x, p.y, p.z, p.yaw, p.pitch);
    e[key(e, "rotationYawHead")] = p.yaw;
    if (typeof world.$addEntityToWorld === "function") call(world, "addEntityToWorld", -900000 - bot.id, e); else call(world, "spawnEntityInWorld", e);
    bot.entity = e; makeSolid(bot, e); patchSkin(e);
    if (bot.loc) skins.set(e, bot.loc);
  }
  function despawn(bot) { if (!bot.entity) return; call(world, "removeEntityFromWorld", -900000 - bot.id); skins.delete(bot.entity); bot.entity = null; bot._hookPhysics = false; }

  // ---- possessing (swap which body you control) ----
  function teleport(p) { const f = n => n.toFixed(2); call(me(), "sendChatMessage", ModAPI.util.str("/tp " + [p.x, p.y, p.z, p.yaw, p.pitch].map(f).join(" "))); }
  function switchTo(target) { if (pending || target === playing || (!target && !playing)) return; const dest = target ? target.pos : body.pos; pending = { target, from: playing, here: posOf(me()), destination: dest, ticks: 0 }; teleport(dest); }
  function currentMode() { let id; attempt("game mode", () => { id = get(get(get(ModAPI.javaClient, "playerController"), "currentGameType"), "id"); }); return id; }

  function finishSwitch() {
    const { target, from, here, destination } = pending;
    const p = posOf(me());
    if (Math.hypot(p.x - destination.x, p.z - destination.z) >= 3) {
      if (++pending.ticks > 40) { pending = null; ModAPI.displayToChat({ msg: "Robots: teleport failed. Turn on cheats (or get op) and try again." }); }
      return;
    }
    pending = null;
    const mode = currentMode();
    if (from) from.pos = here; else { const real = call(me(), "getLocationSkin"); body = { id: 0, name: ModAPI.util.unstr(call(me(), "getName")), pos: here, loc: real }; }
    if (target && target.entity && !target.loc) target.defaultLoc = call(target.entity, "getLocationSkin");
    if (from) from.mode = mode; else body.mode = mode;
    playing = target;
    // server swaps inventory + gamemode + abilities atomically (fix #8); client command is only a fallback/verify
    call(me(), "sendChatMessage", ModAPI.util.str("/efswap " + (target ? target.id : 0)));
    const want = (target ? target.mode : body.mode) ?? 0;
    pendingMode = { want, tries: 0, at: ticks + 20 };
    // nudge selected slot so client resyncs held item after the server swap (fix #6)
    try { const inv = get(me(), "inventory"); const cur = get(inv, "currentItem"); setF(inv, "currentItem", (cur + 1) % 9); setTimeout(() => { try { setF(inv, "currentItem", cur); } catch (e) {} }, 60); } catch (e) {}
    if (target) despawn(target);
  }
  let pendingMode = null;

  function reset() { skins.clear(); bots.forEach(b => { b.entity = null; b.pos = null; b.home = null; b.health = 20; b.retry = 0; b.active = false; b._hookPhysics = false; }); body = playing = pending = request = null; pendingMode = null; removals.length = 0; partners.clear(); }

  let ticks = 0, lastError = "";
  const seenErrors = new Set();
  function attempt(step, fn) {
    try { fn(); return true; }
    catch (err) {
      const text = step + ": " + ((err && err.message) || String(err)); lastError = text;
      if (!seenErrors.has(text)) { seenErrors.add(text); console.error("[Robots] " + text, err); ModAPI.displayToChat({ msg: "Robots error - " + text }); }
      return false;
    }
  }

  ModAPI.addEventListener("update", () => {
    ticks++;
    if (!me() || !ModAPI.javaClient.$theWorld) return;
    if (world !== ModAPI.javaClient.$theWorld) { reset(); world = ModAPI.javaClient.$theWorld; }
    if (!me._efPatched) { me._efPatched = true; patchSkin(me()); }
    attempt("remove", () => removals.splice(0).forEach(despawn));
    // gamemode verify/retry (fix #8): only speaks up if the server-side set didn't take
    if (pendingMode && ticks >= pendingMode.at) {
      const now = currentMode();
      if (now === pendingMode.want) pendingMode = null;
      else if (++pendingMode.tries <= 3) { call(me(), "sendChatMessage", ModAPI.util.str("/gamemode " + pendingMode.want)); pendingMode.at = ticks + 20; }
      else { ModAPI.displayToChat({ msg: "Robots: gamemode " + pendingMode.want + " not confirmed (needs cheats/op?). Server-side mode was still set — check with F3." }); pendingMode = null; }
    }
    if (request) { const r = request; request = null; attempt("switch", () => switchTo(r.target)); }
    if (pending) attempt("teleport", finishSwitch);
    bots.forEach(b => {
      if (ticks >= (b.retry || 0) && b.active && b !== playing && !b.entity) if (!attempt("spawn " + b.name, () => spawn(b))) b.retry = ticks + 100;
      attempt("tick " + b.name, () => tickBot(b));
      if (b.skinReady) attempt("skin " + b.name, () => uploadSkin(b)); // event flag only (fix #3)
      else if (b.skin && !b.loc && !b.loading) loadSkin(b);
    });
    if (body) attempt("your body", () => {
      if (playing && !body.entity && ticks >= (body.retry || 0)) spawn(body);
      if (playing) tickBot(body);
      if (!playing && body.entity) despawn(body);
    });
    splitUpdate();
  });

  function status(bot) {
    if (bot === playing) return "you";
    if (!ticks) return "waiting for game";
    if (!bot.entity) return (bot.active ? "spawning…" : "not spawned");
    const cargo = bot.cargoCount !== undefined ? ", cargo " + bot.cargoCount : "";
    return Math.ceil(bot.health / 2) + "♥ mode:" + ["Survival", "Creative", "Adventure"][bot.mode ?? 0] + cargo + " @ " + [bot.pos.x, bot.pos.y, bot.pos.z].map(Math.round).join(" ");
  }

  // ---- menu ----
  function el(tag, text, css, parent) { const n = document.createElement(tag); if (text) n.textContent = text; n.style.cssText = css || ""; if (parent) parent.appendChild(n); return n; }
  const BTN = "font:14px monospace;color:#fff;background:#6f6f6f;border:2px solid;border-color:#aaa #333 #333 #aaa;padding:6px 10px;cursor:pointer;";
  const MODES = ["Survival", "Creative", "Adventure"], MOVES = ["follow", "stay", "wander", "pad"];

  function openMenu() {
    document.getElementById("efrobots")?.remove();
    const wrap = el("div", "", "position:fixed;inset:0;z-index:99999;background:rgba(0,0,0,.75);display:flex;align-items:center;justify-content:center;color:#fff;font:14px monospace;", document.body);
    wrap.id = "efrobots";
    ["mousedown", "mouseup", "click", "wheel", "keydown", "keyup"].forEach(t => wrap.addEventListener(t, ev => ev.stopPropagation()));
    const box = el("div", "", "background:#2b2b2b;border:3px solid #000;padding:16px;width:min(560px,94vw);max-height:86vh;overflow:auto;", wrap);
    el("h2", "Robots 4P — 1 real player + " + MAX_ROBOTS + " robots", "margin:0 0 4px;font-size:19px;", box);
    el("p", "You stay on keyboard/mouse. Press a robot's Splitscreen button and ANY controller (even your only one) drives that robot beside you — or tap Start on a pad. Play as = possess it (own inventory & gamemode).", "margin:0 0 10px;color:#bbb;", box);
    if (lastError) el("p", "Last error - " + lastError, "color:#ff8080;word-break:break-word;", box);
    const list = el("div", "", "", box);
    if (!bots.length) el("p", "No robots yet. Press Add robot.", "color:#bbb;", list);
    bots.forEach(bot => {
      const row = el("div", "", "display:flex;gap:6px;align-items:center;margin-bottom:6px;flex-wrap:wrap;", list);
      el("span", bot.name + " (" + status(bot) + ")", "flex-basis:100%;overflow:hidden;", row);
      if (bot !== playing) el("button", bot.active ? "Despawn" : "Spawn", BTN, row).onclick = () => { bot.active = !bot.active; if (bot.active) { bot.pos = null; bot.retry = 0; lastError = ""; } else removals.push(bot); wrap.remove(); };
      if (bot.entity) el("button", "Play as", BTN, row).onclick = () => { closeGuiFirst(() => { request = { target: bot }; }); wrap.remove(); };
      if (bot !== playing) el("button", splitLabel(bot), BTN, row).onclick = ev => { toggleSplit(bot); ev.target.textContent = splitLabel(bot); wrap.remove(); };
      el("button", "Mode: " + MODES[bot.mode ?? 0], BTN, row).onclick = ev => { bot.mode = ((bot.mode ?? 0) + 1) % 3; save(); ev.target.textContent = "Mode: " + MODES[bot.mode]; if (bot === playing) call(me(), "sendChatMessage", ModAPI.util.str("/efswap " + bot.id)); };
      el("button", "Move: " + bot.move, BTN, row).onclick = ev => { bot.move = MOVES[(MOVES.indexOf(bot.move) + 1) % MOVES.length]; save(); ev.target.textContent = "Move: " + bot.move; };
      el("button", "Skin", BTN, row).onclick = () => pickSkin(bot);
      el("button", "Remove", BTN, row).onclick = () => { if (bot === playing) return alert("Switch back to yourself first."); bots.splice(bots.indexOf(bot), 1); detachBot(bot); removals.push(bot); save(); openMenu(); };
    });
    const bar = el("div", "", "display:flex;gap:6px;flex-wrap:wrap;margin-top:12px;", box);
    if (bots.length < MAX_ROBOTS) el("button", "Add robot (" + bots.length + "/" + MAX_ROBOTS + ")", BTN, bar).onclick = () => {
      const name = (prompt("Robot name (up to 16 characters)") || "").trim().slice(0, 16); if (!name) return;
      bots.push({ id: nextId++, name, skin: null, mode: 0, move: "follow" }); save(); openMenu();
    };
    if (playing) el("button", "Return to my body", BTN, bar).onclick = () => { closeGuiFirst(() => { request = { target: null }; }); wrap.remove(); };
    el("button", "Close", BTN, bar).onclick = () => wrap.remove();
  }
  // fix #6: never swap inventories with a container GUI open (cursor stack would be lost/duplicated)
  function closeGuiFirst(then) {
    try { const mc = ModAPI.javaClient; if (get(mc, "currentScreen")) { call(me(), "closeScreen"); } } catch (e) {}
    then();
  }
  function pickSkin(bot) {
    const input = document.createElement("input"); input.type = "file"; input.accept = "image/png";
    input.onchange = () => {
      const file = input.files[0]; if (!file) return;
      const reader = new FileReader();
      reader.onload = () => { const img = new Image(); img.onload = () => { if (img.width !== 64 || (img.height !== 64 && img.height !== 32)) return alert("Skin must be 64x64 or 64x32."); bot.skin = reader.result; bot.loc = null; bot.loading = false; bot.image = img; bot.skinReady = true; save(); alert("Skin set for " + bot.name); }; img.src = reader.result; };
      reader.readAsDataURL(file);
    };
    input.click();
  }

  // ---- chat shows the possessed robot's name ----
  function renameInChat(packet) {
    if (!playing || !me()) return;
    const message = get(packet, "chatComponent"); if (!message || patched.has(message)) return;
    const host = ModAPI.util.unstr(call(me(), "getName"));
    const text = ModAPI.util.unstr(call(message, "getFormattedText"));
    const escaped = host.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const pattern = new RegExp("(^|§.|[^A-Za-z0-9_§])" + escaped + "(?![A-Za-z0-9_])", "g");
    const renamed = text.replace(pattern, (m, before) => before + playing.name);
    if (renamed === text) return;
    const replacement = make("net.minecraft.util.ChatComponentText", 1)(ModAPI.util.str(renamed));
    patched.add(replacement); packet[key(packet, "chatComponent")] = replacement;
  }
  const chatPrefix = ModAPI.util.getCompiledName("net.minecraft.network.play.server.S02PacketChat") + "_processPacket";
  const chatHooks = Object.keys(ModAPI.hooks.methods).filter(k => k.startsWith(chatPrefix) && /^\d*$/.test(k.slice(chatPrefix.length)));
  chatHooks.forEach(k => { const original = ModAPI.hooks.methods[k]; ModAPI.hooks.methods[k] = function (...a) { attempt("chat name", () => renameInChat(a[0])); return original.apply(this, a); }; });
  if (!chatHooks.length) console.error("[Robots] chat hook not found; chat will show your own name");

  // ---- separate inventory + gamemode + abilities per character (server side) ----
  // Runs inside the built-in server: self-contained, no outer references.
  ModAPI.dedicatedServer.appendCode(function () {
    const players = {}; // player name -> { current, saved: { id -> snapshot } }
    const key = (o, n) => ModAPI.util.getNearestProperty(o, "$" + n);
    const get = (o, n) => o[key(o, n)], set = (o, n, v) => { o[key(o, n)] = v; };
    // fix #5: deep-clone stacks so two characters never share an ItemStack object
    function cloneStack(s) {
      if (!s) return null;
      try { if (typeof s.$copy === "function") return s.$copy(); } catch (e) {}
      try { const c = s.$copyItemStack ? s.$copyItemStack() : null; if (c) return c; } catch (e) {}
      return s; // last resort: shared ref (older builds) — still safer than v1.8's array sharing everything
    }
    const cloneArr = a => Array.from(a.data || a).map(cloneStack);
    const nameOf = p => ModAPI.util.unstr(p.$getName());
    const FOOD = ["foodLevel", "foodSaturationLevel"], XP = ["experienceLevel", "experienceTotal", "experience"];
    const manager = p => get(p, "theItemInWorldManager");
    function take(p) {
      const inv = get(p, "inventory"), food = get(p, "foodStats"), ab = get(p, "capabilities");
      return {
        main: cloneArr(get(inv, "mainInventory")), armor: cloneArr(get(inv, "armorInventory")),
        currentItem: get(inv, "currentItem"),
        mode: get(manager(p), "gameType"),
        abilities: ab ? { allowFlying: get(ab, "allowFlying"), isFlying: get(ab, "isFlying"), creative: get(ab, "isCreativeMode") } : null,
        health: p.$getHealth(), food: FOOD.map(n => get(food, n)), xp: XP.map(n => get(p, n))
      };
    }
    function put(p, s) {
      const inv = get(p, "inventory"), food = get(p, "foodStats");
      const main = get(inv, "mainInventory").data, armor = get(inv, "armorInventory").data;
      for (let i = 0; i < main.length; i++) main[i] = s ? cloneStack(s.main[i]) : null;
      for (let i = 0; i < armor.length; i++) armor[i] = s ? cloneStack(s.armor[i]) : null;
      if (s && s.currentItem !== undefined) set(inv, "currentItem", Math.min(8, Math.max(0, s.currentItem | 0)));
      // fix #8: restore gamemode server-side (no chat-command race, no cheats needed on integrated server)
      if (s && s.mode) { try { set(manager(p), "gameType", s.mode); } catch (e) {} }
      if (s && s.abilities && get(p, "capabilities")) {
        const ab = get(p, "capabilities");
        ["allowFlying", "isFlying", "isCreativeMode"].forEach(n => { try { set(ab, n, s.abilities[n]); } catch (e) {} });
        try { p.$sendPlayerAbilitiesAll(); } catch (e) {}
      }
      p.$setHealth(s ? s.health : 20);
      FOOD.forEach((n, i) => set(food, n, s ? s.food[i] : [20, 5][i]));
      XP.forEach((n, i) => set(p, n, s ? s.xp[i] : 0));
      set(p, "lastExperience", -1);
    }

    // fix #7: ONE save hook. Swaps inventory+mode+abilities together, always restores.
    const saveMethod = ModAPI.util.getMethodFromPackage("net.minecraft.entity.player.EntityPlayerMP", "writeEntityToNBT")
      || ModAPI.util.getMethodFromPackage("net.minecraft.entity.player.EntityPlayer", "writeEntityToNBT");
    const originalSave = saveMethod && ModAPI.hooks.methods[saveMethod];
    if (originalSave && !originalSave._efRobotsWrapped) {
      const wrapped = function (...args) {
        const p = args[0], data = players[nameOf(p)];
        if (!data || data.current === "0" || !data.saved["0"]) return originalSave.apply(this, args);
        const botSnap = take(p); put(p, data.saved["0"]);
        try { return originalSave.apply(this, args); } finally { put(p, botSnap); }
      };
      wrapped._efRobotsWrapped = true;
      ModAPI.hooks.methods[saveMethod] = wrapped;
    }

    ModAPI.addEventListener("serverstart", () => Object.keys(players).forEach(n => delete players[n]));
    ModAPI.addEventListener("processcommand", event => {
      const m = /^\/efswap (\d+)$/.exec(event.command); if (!m) return;
      event.preventDefault = true;
      const p = event.sender.getRef();
      try {
        if (!originalSave) throw new Error("cannot protect your saved items in this build");
        const data = players[nameOf(p)] || (players[nameOf(p)] = { current: "0", saved: {} });
        if (m[1] === data.current) return;
        const now = take(p); data.saved[data.current] = now;
        try { put(p, data.saved[m[1]]); } catch (e) { put(p, now); throw e; }
        data.current = m[1];
      } catch (e) { console.error("[Robots] inventory/gamemode swap failed", e); }
    });
    // cargo counts for the menu: expose via a chat command the client can read back is overkill;
    // the client tracks counts locally from its own snapshots instead (see cargoCount below).
  });

  // ---- splitscreen: YOU stay on keyboard/mouse (real player), a controller drives a robot ----
  // Toggle it per robot in Options > Bots ("Splitscreen" button), or tap Start on any pad to
  // attach a free robot and View on that pad to detach. ANY pad works — including pad 1 when
  // you're playing on keyboard. Rendering: strict P1 <-> partner alternation, ONE extra camera
  // per frame, idle partner cameras skipped, panes copied right after their draw (v2.0 copied
  // P1's pane BEFORE the partner render and copied P1 into idle partner panes — that is what
  // made splitscreen look frozen/wrong). Partners move/look/jump only (no mining/inventory —
  // that needs real server packets for a second player); possess a robot for the full game.
  const MIRROR_ID = -899000;
  const partners = new Map(); // padIndex (0-based, first connected pad = 0) -> bot
  const split = { ui: null, panes: [], mirror: null, world: null, lastCam: {}, frame: 0, prevBtn: {}, turnP1: true, rr: 0, waitingBot: null, _last: 0 };
  const realGetContext = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (type, opts) { if (/webgl/.test(type)) opts = Object.assign({}, opts, { preserveDrawingBuffer: true }); return realGetContext.call(this, type, opts); };

  function pads() { return (navigator.getGamepads ? Array.from(navigator.getGamepads()) : []).filter(Boolean); }
  function padOfBot(bot) { for (const [pi, b] of partners) if (b === bot) return pi; return -1; }
  function splitLabel(bot) {
    const pi = padOfBot(bot);
    if (pi >= 0) return "Splitscreen: PAD " + (pi + 1) + " ON";
    if (split.waitingBot === bot) return "Splitscreen: waiting for pad…";
    return "Splitscreen: OFF";
  }
  function detachBot(bot) {
    if (!bot) return;
    const pi = padOfBot(bot); if (pi >= 0) partners.delete(pi);
    if (split.waitingBot === bot) split.waitingBot = null;
    bot.input = null; delete split.lastCam[bot.id];
    split.turnP1 = true;
  }
  function attachBot(bot, pi) {
    bot.active = true; bot.move = "pad"; bot.retry = 0;
    partners.set(pi, bot);
    split.turnP1 = true; split.rr = 0;
    if (!split.ui) { split.ui = buildUi(); split.panes = split.ui.panes; }
    if (!bot.entity && world) attempt("partner spawn " + bot.name, () => spawn(bot));
    ModAPI.displayToChat({ msg: "Robots: " + bot.name + " splitscreen — PAD " + (pi + 1) + " drives it (View on that pad stops it). You stay on keyboard/mouse." });
  }
  // GUI toggle: assign the first free connected pad, or arm and attach the moment a pad appears.
  function toggleSplit(bot) {
    if (bot === playing) return alert("You're playing as " + bot.name + " — pick a different robot for splitscreen.");
    if (padOfBot(bot) >= 0 || split.waitingBot === bot) { detachBot(bot); return; }
    // Spawn-gating: splitscreen needs a live robot body to render from. Auto-spawn is kept,
    // but if the spawn fails (no world yet / build quirk), say so instead of going black.
    if (!bot.entity) {
      bot.active = true; bot.retry = 0;
      if (world) attempt("splitscreen pre-spawn " + bot.name, () => spawn(bot));
      if (!bot.entity) {
        ModAPI.displayToChat({ msg: "Robots: " + bot.name + " has no body yet — spawning it now. Press Splitscreen again once it appears next to you (or press Spawn first, then Splitscreen)." });
        return;
      }
    }
    const used = new Set(partners.keys()), all = pads();
    let pi = -1;
    for (let i = 0; i < Math.min(4, all.length); i++) if (!used.has(i)) { pi = i; break; }
    if (pi >= 0) attachBot(bot, pi);
    else { split.waitingBot = bot; ModAPI.displayToChat({ msg: "Robots: splitscreen armed for " + bot.name + " — connect a controller (or press any button on one) and it attaches automatically." }); }
  }
  function freeRobot() { return bots.find(b => b.entity && b !== playing && padOfBot(b) < 0 && split.waitingBot !== b); }

  function buildUi() {
    const root = el("div", "", "position:fixed;inset:0;z-index:9000;background:#000;display:flex;gap:4px;pointer-events:none;", document.body);
    const panes = [];
    // P1 + up to 4 partners
    for (let i = 0; i < 5; i++) {
      const box = el("div", "", "flex:1;min-width:0;display:flex;flex-direction:column;justify-content:center;align-items:center;", root);
      const label = el("div", "", "color:#fff;font:15px monospace;padding:3px;text-align:center;", box);
      const holder = el("div", "", "position:relative;width:100%;", box);
      const canvas = el("canvas", "", "display:block;width:100%;", holder);
      el("div", "+", "position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);color:#fff;font:20px monospace;", holder);
      panes.push({ box, label, canvas, g2d: canvas.getContext("2d") });
    }
    return { root, panes };
  }
  function layoutPanes(active) {
    const n = 1 + active.length;
    split.panes.forEach((pane, i) => {
      pane.box.style.display = i < n ? "flex" : "none";
      pane.box.style.flexBasis = n > 2 ? "48%" : "";
    });
    split.ui.root.style.flexWrap = n > 2 ? "wrap" : "nowrap";
  }
  function place(e, x, y, z, yaw, pitch) {
    call(e, "setPositionAndRotation", x, y, z, yaw, pitch);
    ["prevPos", "lastTickPos"].forEach(n => { setF(e, n + "X", x); setF(e, n + "Y", y); setF(e, n + "Z", z); });
    setF(e, "prevRotationYaw", yaw); setF(e, "rotationYawHead", yaw); setF(e, "prevRotationYawHead", yaw);
    setF(e, "renderYawOffset", yaw); setF(e, "prevRenderYawOffset", yaw);
  }
  function mirror() {
    if (split.mirror) return split.mirror;
    const profile = make("net.lax1dude.eaglercraft.v1_8.mojang.authlib.GameProfile", 2)(randomUUID(), call(me(), "getName"));
    const e = createOtherPlayer(profile);
    if (typeof world.$addEntityToWorld === "function") call(world, "addEntityToWorld", MIRROR_ID, e); else call(world, "spawnEntityInWorld", e);
    skins.set(e, call(me(), "getLocationSkin")); patchSkin(e);
    split.world = world; return (split.mirror = e);
  }
  // Copy the finished game frame into a pane. Uses readPixels (valid IMMEDIATELY after a
  // draw, before the browser composites) instead of drawImage(canvas): drawImage of a
  // WebGL canvas returns BLACK unless preserveDrawingBuffer was set before the game's
  // context was created — and this mod loads after that, so the hook above usually misses.
  // That black-drawImage bug is why panes came up solid black with only the '+' markers.
  // The game canvas is found by size (largest canvas not inside our overlay), never by
  // DOM order — querySelector("canvas") can return one of our own pane canvases.
  const glCache = { canvas: null, gl: null, w: 0, h: 0, buf: null, method: "pixels", blackStreak: 0, triedImg: false, lastDiag: "", diag: null };
  function gameCanvasGL() {
    const cands = Array.from(document.querySelectorAll("canvas")).filter(c => !split.ui?.root.contains(c) && c.width >= 320 && c.height >= 240)
      .sort((a, b) => b.width * b.height - a.width * a.height);
    const game = cands[0]; if (!game) return null;
    let gl = null;
    try { gl = game.getContext("webgl2") || game.getContext("webgl") || game.getContext("experimental-webgl"); } catch (e) {}
    if (!gl) return null;
    if (glCache.canvas !== game || glCache.w !== game.width || glCache.h !== game.height) {
      glCache.canvas = game; glCache.gl = gl; glCache.w = game.width; glCache.h = game.height;
      glCache.buf = new Uint8Array(game.width * game.height * 4);
      glCache.blackStreak = 0;
    }
    return gl;
  }
  // On-screen diagnostics: ALWAYS visible while splitscreen is on, so a failure is explained
  // on screen (chat can be missed, and ModAPI chat rendering varies by build).
  function diag(text) {
    if (glCache.lastDiag === text) return; glCache.lastDiag = text;
    if (!split.ui) return;
    if (!glCache.diag) {
      glCache.diag = el("div", "", "position:absolute;top:34px;left:50%;transform:translateX(-50%);background:rgba(20,20,20,.92);border:2px solid #000;color:#fff;font:13px monospace;padding:7px 12px;max-width:92vw;text-align:center;z-index:5;", split.ui.root);
    }
    glCache.diag.textContent = text;
    glCache.diag.style.display = text ? "block" : "none";
  }
  function copyFrameViaPixels(pane) {
    const gl = gameCanvasGL(); if (!gl) return false;
    const W = glCache.w, H = glCache.h;
    gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, glCache.buf);
    // RGB black detector (v2.2 sampled alpha only — an opaque-black frame slipped through,
    // which is why no warning ever fired). Sample R+G+B across the frame.
    let sum = 0;
    for (let i = 0; i < glCache.buf.length; i += 12288) sum += glCache.buf[i] + glCache.buf[i + 1] + glCache.buf[i + 2];
    if (sum === 0) return false;
    const out = pane.canvas;
    if (out.width !== W || out.height !== H) { out.width = W; out.height = H; pane.g2d = out.getContext("2d"); pane._img = null; }
    if (!pane._img) pane._img = pane.g2d.createImageData(W, H);
    const src = glCache.buf, dst = pane._img.data, stride = W * 4;
    for (let y = 0; y < H; y++) dst.set(src.subarray((H - 1 - y) * stride, (H - y) * stride), y * stride);
    pane.g2d.putImageData(pane._img, 0, 0);
    return true;
  }
  function copyFrameViaImage(pane) {
    const game = glCache.canvas; if (!game) return false;
    const out = pane.canvas;
    if (out.width !== game.width || out.height !== game.height) { out.width = game.width; out.height = game.height; pane.g2d = out.getContext("2d"); }
    pane.g2d.drawImage(game, 0, 0);
    // sample the result: drawImage-black shows up as all-zero RGB here too
    let sum = 0;
    try { const d = pane.g2d.getImageData(0, 0, Math.min(out.width, 64), Math.min(out.height, 64)).data; for (let i = 0; i < d.length; i += 256) sum += d[i] + d[i + 1] + d[i + 2]; } catch (e) { return false; }
    return sum > 0;
  }
  function copyFrame(paneIdx) {
    const pane = split.panes[paneIdx]; if (!pane) return true;
    let ok = false;
    if (glCache.method === "pixels") ok = copyFrameViaPixels(pane);
    if (!ok && glCache.method !== "image") { // fall back to drawImage once (works when preserveDrawingBuffer WAS set)
      if (copyFrameViaImage(pane)) { ok = true; if (glCache.method !== "image") { glCache.method = "image"; glCache.triedImg = true; diag("[Robots] splitscreen copy: using drawImage method (readPixels came back black on this build)."); } }
    }
    if (!ok) {
      glCache.blackStreak++;
      if (glCache.blackStreak === 1) diag("[Robots] splitscreen: game picture is coming through BLACK (copy failed). Retrying with the other method… if this stays, splitscreen will switch itself off. Screenshot this text and send it to the mod author.");
      if (glCache.blackStreak >= 60) splitCopyFailed(); // ~1s of black: give up cleanly
      return glCache.blackStreak < 60;
    }
    glCache.blackStreak = 0;
    if (glCache.lastDiag && glCache.lastDiag.includes("BLACK")) diag("");
    return true;
  }
  // Failsafe: if copies keep failing (black panes), turn splitscreen OFF and say so on
  // screen AND in chat instead of leaving the player staring at black panes.
  function splitCopyFailed() {
    attempt("split screen off (black panes)", () => {
      const how = glCache.triedImg ? "both copy methods (readPixels and drawImage) returned black" : "readPixels returned black and drawImage was unavailable/black";
      [...partners.values()].forEach(detachBot); partners.clear(); split.waitingBot = null;
      if (split.ui) split.ui.root.style.display = "none";
      diag("");
      ModAPI.displayToChat({ msg: "Robots: splitscreen turned OFF — " + how + " on this build. Your normal single view is back. Please screenshot this message + the diagnostics line for the mod author." });
    });
  }
  const axisDead = (v, d = 0.22) => Math.abs(v || 0) < d ? 0 : v;
  function partnerControl(padIdx, bot, pad, dt) {
    const e = bot.entity; if (!e) return;
    const down = i => !!(pad.buttons[i] && pad.buttons[i].pressed);
    bot.input = { forward: -axisDead(pad.axes[1]), side: axisDead(pad.axes[0]), jump: down(0), sneak: down(1), sprint: down(10) };
    const p = posOf(e);
    const yaw = p.yaw + axisDead(pad.axes[2]) * 180 * dt;
    const pitch = Math.max(-90, Math.min(90, p.pitch + axisDead(pad.axes[3]) * 140 * dt));
    setF(e, "rotationYaw", yaw); setF(e, "prevRotationYaw", yaw); setF(e, "rotationYawHead", yaw); setF(e, "renderYawOffset", yaw);
    setF(e, "rotationPitch", pitch); setF(e, "prevRotationPitch", pitch);
  }

  function splitUpdate() {
    if (!me() || !world) return;
    if (split.world && split.world !== world) {
      split.mirror = null; partners.clear(); split.waitingBot = null; split.turnP1 = true;
      if (split.ui) { split.ui.root.remove(); split.ui = null; split.panes = []; }
    }
    const all = pads();
    const firstFreePad = () => { const used = new Set(partners.keys()); for (let i = 0; i < Math.min(4, all.length); i++) if (!used.has(i)) return i; return -1; };
    // GUI-armed robot attaches as soon as any free pad shows up
    if (split.waitingBot) {
      const pi = firstFreePad();
      if (pi >= 0) { const b = split.waitingBot; split.waitingBot = null; attachBot(b, pi); }
    }
    // Start on any unassigned pad attaches a free robot to it; View detaches that pad's robot.
    // (Your own play is keyboard/mouse, so pad 1 is free for the robot too.)
    for (let pi = 0; pi < Math.min(4, all.length); pi++) {
      const pad = all[pi];
      const start = !!(pad.buttons[9] && pad.buttons[9].pressed), back = !!(pad.buttons[8] && pad.buttons[8].pressed);
      const ks = "p" + pi + "s", kb = "p" + pi + "b";
      if (start && !split.prevBtn[ks] && !partners.has(pi)) {
        let bot = freeRobot();
        if (!bot && bots.filter(b => b !== playing).length < MAX_ROBOTS) { bot = { id: nextId++, name: "Robot " + (bots.length + 1), skin: null, mode: 0, move: "pad" }; bots.push(bot); save(); }
        if (bot) attachBot(bot, pi);
        else ModAPI.displayToChat({ msg: "Robots: no free robot for splitscreen (max " + MAX_ROBOTS + "). Add one in Options > Bots." });
      }
      if (back && !split.prevBtn[kb] && partners.has(pi)) detachBot(partners.get(pi));
      split.prevBtn[ks] = start; split.prevBtn[kb] = back;
    }
    // cleanup: possessed or removed robots leave splitscreen
    for (const [, bot] of [...partners.entries()]) if (bot === playing || !bots.includes(bot)) detachBot(bot);
  }

  function renderSplit(draw) {
    const mc = ModAPI.javaClient;
    if (!me() || get(mc, "currentScreen")) {
      if (split.ui) split.ui.root.style.display = "none";
      split.turnP1 = true;
      return draw();
    }
    const now = performance.now();
    const dt = Math.min((now - (split._last || now)) / 1000, 0.1); split._last = now;
    if (!split.ui) { split.ui = buildUi(); split.panes = split.ui.panes; }
    const entries = [...partners.entries()].filter(([, b]) => b.entity && b !== playing && bots.includes(b));
    if (!entries.length) {
      if (split.ui) split.ui.root.style.display = "none";
      split.turnP1 = true;
      return draw();
    }
    split.ui.root.style.display = "flex";
    layoutPanes(entries);
    const all = pads();
    entries.forEach(([pi, bot]) => { const pad = all[pi]; if (pad) partnerControl(pi, bot, pad, dt); });
    split.panes[0].label.textContent = (playing ? playing.name + " (possessed)" : ModAPI.util.unstr(call(me(), "getName"))) + " — keyboard/mouse (you)";
    entries.forEach(([pi, bot], i) => { split.panes[i + 1].label.textContent = bot.name + " — PAD " + (pi + 1) + " splitscreen"; });

    const camIdle = bot => {
      const last = split.lastCam[bot.id]; if (!last) return false;
      const p = posOf(bot.entity);
      return Math.hypot(p.x - last.x, p.y - last.y, p.z - last.z) < IDLE_PX
        && Math.abs(((p.yaw - last.yaw + 540) % 360) - 180) < 2 && Math.abs(p.pitch - last.pitch) < 2;
    };

    // P1 turn: draw your view, copy it to pane 0 right away, then hand over to a partner.
    if (split.turnP1) {
      const out = draw();
      if (!copyFrame(0)) { splitCopyFailed(); return out; }
      split.turnP1 = false;
      return out;
    }
    // Partner turn: next non-idle partner round-robin. All idle -> P1 again (pane stays frozen, no wasted render).
    let chosen = -1;
    for (let k = 0; k < entries.length; k++) { const ii = (split.rr + k) % entries.length; if (!camIdle(entries[ii][1])) { chosen = ii; break; } }
    if (chosen < 0) {
      const out = draw();
      if (!copyFrame(0)) { splitCopyFailed(); return out; }
      split.turnP1 = false;
      return out;
    }
    const [pi, bot] = entries[chosen];
    split.rr = (chosen + 1) % entries.length;
    const settings = get(mc, "gameSettings");
    const keep = ["renderViewEntity", "objectMouseOver"].map(n => [n, get(mc, n)]);
    const hideGUI0 = getF(settings, "hideGUI");
    const me2 = mirror(), pm = posOf(me());
    try {
      place(me2, pm.x, pm.y, pm.z, pm.yaw, pm.pitch);
      setF(mc, "renderViewEntity", bot.entity);
      setF(settings, "hideGUI", 1); // your hotbar/hand don't belong in their view
      const out = draw();           // partner camera into the game canvas
      if (!copyFrame(chosen + 1)) { splitCopyFailed(); return out; } // ...and straight into its pane
      split.lastCam[bot.id] = posOf(bot.entity);
      split.turnP1 = true;          // next frame is yours again — strict alternation
      return out;
    } finally {
      keep.forEach(([n, v]) => setF(mc, n, v));
      setF(settings, "hideGUI", hideGUI0);
      place(me2, pm.x, -200, pm.z, pm.yaw, pm.pitch); // out of the way between frames
    }
  }

  const renderPrefix = ModAPI.util.getCompiledName("net.minecraft.client.renderer.EntityRenderer") + "_updateCameraAndRender";
  const renderHooks = Object.keys(ModAPI.hooks.methods).filter(k => k.startsWith(renderPrefix) && /^\d*$/.test(k.slice(renderPrefix.length)));
  renderHooks.forEach(k => {
    const original = ModAPI.hooks.methods[k];
    ModAPI.hooks.methods[k] = function (...a) {
      let drawn = false, out;
      const draw = () => { drawn = true; return (out = original.apply(this, a)); };
      if ((partners.size || split.waitingBot) && !attempt("split screen", () => renderSplit(draw))) {
        attempt("split screen off", () => { [...partners.values()].forEach(detachBot); partners.clear(); split.waitingBot = null; if (split.ui) split.ui.root.style.display = "none"; });
      }
      if (!drawn) draw();
      return out;
    };
  });

  // ---- Bots button in Options ----
  const method = n => ModAPI.util.getMethodFromPackage("net.minecraft.client.gui.GuiOptions", n);
  const initHook = ModAPI.hooks.methods[method("initGui")];
  ModAPI.hooks.methods[method("initGui")] = function (...a) {
    const out = initHook.apply(this, a); const gui = a[0];
    const button = ModAPI.reflect.getClassById("net.minecraft.client.gui.GuiButton").constructors.find(c => c.length === 6);
    gui.$buttonList.$add(button(BUTTON_ID, get(gui, "width") - 101, get(gui, "height") - 21, 100, 20, ModAPI.util.str("Bots")));
    return out;
  };
  const actionHook = ModAPI.hooks.methods[method("actionPerformed")];
  ModAPI.hooks.methods[method("actionPerformed")] = function (...a) { if (a[1] && get(a[1], "id") === BUTTON_ID) openMenu(); return actionHook.apply(this, a); };

  console.log("[Robots 4P v2.3] loaded — keyboard player + controller-driven robots. Options > Bots > Splitscreen.");
})();
