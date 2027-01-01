(() => {
  ModAPI.meta.title("Bots");
  ModAPI.meta.version("v1.4");
  ModAPI.meta.description("Options > Bots. Add bots with names and skins, then play as them.");
  ModAPI.meta.credits("Made with Claude");
  ModAPI.require("player");

  const BUTTON_ID = 9635401;
  const SAVE_KEY = "efbots_v1";
  let bots = [];          // {id, name, skin, pos, entity, loc}
  let body = null;        // your own body, left behind while you play as a bot
  let playing = null;     // bot you are currently controlling
  let pending = null;     // teleport waiting to be confirmed
  let world = null;
  let request = null;     // switch asked for from the menu
  const removals = [];
  const skins = new Map(); // bot entity -> texture location
  const patched = new WeakSet(); // entities and chat messages already handled

  try {
    bots = JSON.parse(localStorage.getItem(SAVE_KEY) || "[]")
      .map((b, i) => ({ id: i + 1, name: b.name, skin: b.skin }));
  } catch (e) {}
  let nextId = bots.length + 1;

  function save() {
    try {
      localStorage.setItem(SAVE_KEY, JSON.stringify(bots.map(b => ({ name: b.name, skin: b.skin }))));
    } catch (e) { alert("Bots: storage is full, this list will not be saved."); }
  }

  // ---- helpers for game objects ----
  const key = (o, n) => ModAPI.util.getNearestProperty(o, "$" + n);
  const get = (o, n) => o[key(o, n)];
  function call(o, n, ...args) {
    if (typeof o["$" + n] !== "function") throw new Error("Bots: missing game method " + n);
    return o["$" + n](...args);
  }
  function make(classId, argCount) {
    const c = ModAPI.reflect.getClassById(classId).constructors.find(x => x.length === argCount);
    if (!c) throw new Error("Bots: no constructor for " + classId);
    return c;
  }
  function randomUUID() {
    const c = ModAPI.reflect.getClassById("net.lax1dude.eaglercraft.v1_8.EaglercraftUUID");
    const random = c && c.staticMethods.randomUUID;
    return random ? random.method() : call(me(), "getUniqueID"); // fallback: borrow yours
  }
  const posOf = e => ({
    x: get(e, "posX"), y: get(e, "posY"), z: get(e, "posZ"),
    yaw: get(e, "rotationYaw"), pitch: get(e, "rotationPitch")
  });
  const me = () => ModAPI.javaClient.$thePlayer;

  // Some builds inline EntityOtherPlayerMP's constructor, so build the object by hand
  function createOtherPlayer(profile) {
    const type = ModAPI.reflect.getClassById("net.minecraft.client.entity.EntityOtherPlayerMP");
    const direct = type.constructors.find(c => c.length === 2);
    if (direct) return direct(world, profile);
    let parent = type.superclass;
    let init = null;
    while (parent && !init) {
      init = parent.internalConstructors.find(c => c.length === 3); // (self, world, profile)
      if (!init) parent = parent.superclass;
    }
    if (!type.class || !init) throw new Error("this build has no usable player constructor");
    const e = new type.class();
    init(e, world, profile);
    e[key(e, "stepHeight")] = 0;
    e[key(e, "noClip")] = 1;
    e[key(e, "renderDistanceWeight")] = 10;
    return e;
  }

  // ---- skins ----
  function loadSkin(bot) {
    if (!bot.skin || bot.loc || bot.loading) return;
    bot.loading = true;
    const img = new Image();
    img.onload = () => { bot.image = img; };
    img.src = bot.skin;
  }

  function uploadSkin(bot) {
    if (bot.loc || !bot.image) return;
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 64;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(bot.image, 0, 0); // 64x32 skins keep their top half
    const pixels = ctx.getImageData(0, 0, 64, 64).data;
    const tex = make("net.minecraft.client.renderer.texture.DynamicTexture", 2)(64, 64);
    get(tex, "dynamicTextureData").data.set(new Int32Array(pixels.buffer));
    call(tex, "updateDynamicTexture");
    const manager = get(ModAPI.javaClient, "renderEngine");
    bot.loc = call(manager, "getDynamicTextureLocation", ModAPI.util.str("efbot" + bot.id), tex);
    if (bot.entity) skins.set(bot.entity, bot.loc);
  }

  // While you play as a bot, "you" wear the bot's skin (its own, or the default it spawned with)
  function skinFor(player) {
    if (playing && player === me()) return playing.loc || playing.defaultLoc;
    return skins.get(player);
  }

  // Override on the object too, in case the build skips the global hooks
  function patchSkin(player) {
    if (patched.has(player)) return;
    const original = player.$getLocationSkin;
    if (typeof original !== "function") return;
    patched.add(player);
    player.$getLocationSkin = function (...args) {
      return skinFor(this) || original.apply(this, args);
    };
  }

  function hookSkin(className, methodName, playerArg) {
    const prefix = ModAPI.util.getCompiledName(className) + "_" + methodName;
    Object.keys(ModAPI.hooks.methods)
      .filter(k => k.startsWith(prefix) && /^\d*$/.test(k.slice(prefix.length)))
      .forEach(k => {
        const original = ModAPI.hooks.methods[k];
        ModAPI.hooks.methods[k] = function (...args) {
          return (args.length === playerArg + 1 && skinFor(args[playerArg])) || original.apply(this, args);
        };
      });
  }
  hookSkin("net.minecraft.client.entity.AbstractClientPlayer", "getLocationSkin", 0);
  hookSkin("net.minecraft.client.renderer.entity.RenderPlayer", "getEntityTexture", 1);

  // ---- spawning ----
  function spawn(bot) {
    if (!bot.pos) {
      const p = posOf(me());
      p.x += 2 + (bot.id % 4);
      p.z += Math.floor(bot.id / 4) % 4;
      bot.pos = p;
    }
    const profile = make("net.lax1dude.eaglercraft.v1_8.mojang.authlib.GameProfile", 2)(randomUUID(), ModAPI.util.str(bot.name));
    const e = createOtherPlayer(profile);
    const p = bot.pos;
    call(e, "setPositionAndRotation", p.x, p.y, p.z, p.yaw, p.pitch);
    e[key(e, "rotationYawHead")] = p.yaw;
    if (typeof world.$addEntityToWorld === "function") call(world, "addEntityToWorld", -900000 - bot.id, e);
    else call(world, "spawnEntityInWorld", e);
    bot.entity = e;
    patchSkin(e);
    if (bot.loc) skins.set(e, bot.loc);
  }

  function despawn(bot) {
    if (!bot.entity) return;
    call(world, "removeEntityFromWorld", -900000 - bot.id);
    skins.delete(bot.entity);
    bot.entity = null;
  }

  // ---- possessing ----
  function teleport(p) {
    const f = n => n.toFixed(2);
    call(me(), "sendChatMessage", ModAPI.util.str(`/tp ${f(p.x)} ${f(p.y)} ${f(p.z)} ${f(p.yaw)} ${f(p.pitch)}`));
  }

  function switchTo(target) {
    if (pending || target === playing || (!target && !playing)) return;
    const destination = target ? target.pos : body.pos;
    const from = playing;
    const here = posOf(me());
    teleport(destination);
    pending = { target, from, here, destination, ticks: 0 };
  }

  function finishSwitch() {
    const { target, from, here, destination } = pending;
    const p = posOf(me());
    const arrived = Math.hypot(p.x - destination.x, p.z - destination.z) < 3;
    if (!arrived) {
      if (++pending.ticks > 40) {
        pending = null;
        ModAPI.displayToChat({ msg: "Bots: teleport failed. Turn on cheats (or get op) and try again." });
      }
      return;
    }
    pending = null;
    if (from) from.pos = here;
    else {
      // leave a stand-in of you where you were
      const real = call(me(), "getLocationSkin");
      body = { id: 0, name: ModAPI.util.unstr(call(me(), "getName")), pos: here, loc: real };
    }
    // remember the bot's default look before its entity goes away
    if (target && target.entity && !target.loc) target.defaultLoc = call(target.entity, "getLocationSkin");
    playing = target;
    if (target) despawn(target);
  }

  function reset() {
    skins.clear();
    bots.forEach(b => { b.entity = null; b.pos = null; b.active = false; });
    body = playing = pending = request = null;
    removals.length = 0;
  }

  // runs every game tick, so all game changes happen on the game thread
  let ticks = 0;
  let lastError = "";
  function attempt(step, fn) {
    try { fn(); return true; }
    catch (err) {
      const text = step + ": " + ((err && err.message) || String(err));
      if (text !== lastError) {
        lastError = text;
        console.error("[Bots] " + text, err);
        ModAPI.displayToChat({ msg: "Bots error - " + text });
      }
      return false;
    }
  }

  ModAPI.addEventListener("update", () => {
    ticks++;
    if (!me() || !ModAPI.javaClient.$theWorld) return;
    attempt("your skin", () => patchSkin(me()));
    if (world !== ModAPI.javaClient.$theWorld) {
      reset();
      world = ModAPI.javaClient.$theWorld;
    }
    attempt("remove", () => removals.splice(0).forEach(despawn));
    if (request) { const r = request; request = null; attempt("switch", () => switchTo(r.target)); }
    if (pending) attempt("teleport", finishSwitch);
    bots.forEach(b => {
      if (ticks >= (b.retry || 0) && b.active && b !== playing && !b.entity) {
        if (!attempt("spawn " + b.name, () => spawn(b))) b.retry = ticks + 100;
      }
      if (!b.skinFailed) b.skinFailed = !attempt("skin " + b.name, () => { loadSkin(b); uploadSkin(b); });
    });
    if (body) attempt("your body", () => {
      if (playing && !body.entity) spawn(body);
      if (!playing && body.entity) despawn(body);
    });
  });

  function status(bot) {
    if (bot === playing) return "you";
    if (!ticks) return "waiting for game";
    if (!bot.entity) return "not spawned";
    return "at " + [bot.pos.x, bot.pos.y, bot.pos.z].map(Math.round).join(" ");
  }

  // ---- menu ----
  function el(tag, text, css, parent) {
    const n = document.createElement(tag);
    if (text) n.textContent = text;
    n.style.cssText = css || "";
    if (parent) parent.appendChild(n);
    return n;
  }
  const BTN = "font:14px monospace;color:#fff;background:#6f6f6f;border:2px solid;border-color:#aaa #333 #333 #aaa;padding:6px 10px;cursor:pointer;";

  function openMenu() {
    document.getElementById("efbots")?.remove();
    const wrap = el("div", "", "position:fixed;inset:0;z-index:99999;background:rgba(0,0,0,.75);display:flex;align-items:center;justify-content:center;color:#fff;font:14px monospace;", document.body);
    wrap.id = "efbots";
    ["mousedown", "mouseup", "click", "wheel", "keydown", "keyup"].forEach(t => wrap.addEventListener(t, ev => ev.stopPropagation()));
    const box = el("div", "", "background:#2b2b2b;border:3px solid #000;padding:16px;width:min(460px,92vw);max-height:85vh;overflow:auto;", wrap);
    el("h2", "Bots", "margin:0 0 6px;font-size:20px;", box);
    el("p", "Press Spawn, then Back to Game.", "margin:0 0 12px;color:#bbb;", box);

    if (lastError) el("p", "Last error - " + lastError, "color:#ff8080;word-break:break-word;", box);
    const list = el("div", "", "", box);
    if (!bots.length) el("p", "No bots yet. Press Add bot.", "color:#bbb;", list);
    bots.forEach(bot => {
      const row = el("div", "", "display:flex;gap:6px;align-items:center;margin-bottom:6px;", list);
      el("span", bot.name + " (" + status(bot) + ")", "flex:1;overflow:hidden;", row);
      if (bot !== playing) el("button", bot.active ? "Despawn" : "Spawn", BTN, row).onclick = () => {
        bot.active = !bot.active;
        if (bot.active) { bot.pos = null; bot.retry = 0; lastError = ""; }
        else removals.push(bot);
        wrap.remove(); // back to the game so it happens straight away
      };
      if (bot.entity) el("button", "Play as", BTN, row).onclick = () => { request = { target: bot }; wrap.remove(); };
      el("button", "Skin", BTN, row).onclick = () => pickSkin(bot);
      el("button", "Remove", BTN, row).onclick = () => {
        if (bot === playing) return alert("Switch back to yourself first.");
        bots.splice(bots.indexOf(bot), 1);
        removals.push(bot);
        save();
        openMenu();
      };
    });

    const bar = el("div", "", "display:flex;gap:6px;flex-wrap:wrap;margin-top:12px;", box);
    el("button", "Add bot", BTN, bar).onclick = () => {
      const name = (prompt("Bot name (up to 16 characters)") || "").trim().slice(0, 16);
      if (!name) return;
      bots.push({ id: nextId++, name, skin: null });
      save();
      openMenu();
    };
    if (playing) el("button", "Return to my body", BTN, bar).onclick = () => { request = { target: null }; wrap.remove(); };
    el("button", "Close", BTN, bar).onclick = () => wrap.remove();
  }

  function pickSkin(bot) {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "image/png";
    input.onchange = () => {
      const file = input.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        const img = new Image();
        img.onload = () => {
          if (img.width !== 64 || (img.height !== 64 && img.height !== 32)) return alert("Skin must be 64x64 or 64x32.");
          bot.skin = reader.result;
          bot.loc = null;
          bot.skinFailed = false;
          bot.image = img;
          bot.loading = true;
          save();
          alert("Skin set for " + bot.name);
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    };
    input.click();
  }

  // ---- chat shows the bot's name instead of yours ----
  function renameInChat(packet) {
    if (!playing || !me()) return;
    const message = get(packet, "chatComponent");
    if (!message || patched.has(message)) return;
    const host = ModAPI.util.unstr(call(me(), "getName"));
    const text = ModAPI.util.unstr(call(message, "getFormattedText"));
    const escaped = host.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // whole name only; "§x" colour codes may sit right in front of it
    const pattern = new RegExp("(^|§.|[^A-Za-z0-9_§])" + escaped + "(?![A-Za-z0-9_])", "g");
    const renamed = text.replace(pattern, (m, before) => before + playing.name);
    if (renamed === text) return;
    const replacement = make("net.minecraft.util.ChatComponentText", 1)(ModAPI.util.str(renamed));
    patched.add(replacement);
    packet[key(packet, "chatComponent")] = replacement;
  }
  // Hook the packet: the compiler can merge handleChat into processPacket, so hooking handleChat misses it
  const chatPrefix = ModAPI.util.getCompiledName("net.minecraft.network.play.server.S02PacketChat") + "_processPacket";
  const chatHooks = Object.keys(ModAPI.hooks.methods)
    .filter(k => k.startsWith(chatPrefix) && /^\d*$/.test(k.slice(chatPrefix.length)));
  chatHooks.forEach(k => {
    const original = ModAPI.hooks.methods[k];
    ModAPI.hooks.methods[k] = function (...args) {
      attempt("chat name", () => renameInChat(args[0]));
      return original.apply(this, args);
    };
  });
  if (!chatHooks.length) console.error("[Bots] chat hook not found; chat will show your own name");

  // ---- Bots button in Options ----
  const method = n => ModAPI.util.getMethodFromPackage("net.minecraft.client.gui.GuiOptions", n);
  const init = ModAPI.hooks.methods[method("initGui")];
  ModAPI.hooks.methods[method("initGui")] = function (...args) {
    const out = init.apply(this, args);
    const gui = args[0];
    const button = ModAPI.reflect.getClassById("net.minecraft.client.gui.GuiButton").constructors.find(c => c.length === 6);
    gui.$buttonList.$add(button(BUTTON_ID, get(gui, "width") - 101, get(gui, "height") - 21, 100, 20, ModAPI.util.str("Bots")));
    return out;
  };
  const action = ModAPI.hooks.methods[method("actionPerformed")];
  ModAPI.hooks.methods[method("actionPerformed")] = function (...args) {
    if (args[1] && get(args[1], "id") === BUTTON_ID) openMenu();
    return action.apply(this, args);
  };
})();
