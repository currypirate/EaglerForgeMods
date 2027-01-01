/*
 * Split Screen - a client-side EaglerForge mod for EaglercraftX 1.8.
 *
 * The game window is divided into two panes:
 *   - Left pane:  your normal first-person view, unchanged.
 *   - Right pane: a second camera that looks at the same world from another angle.
 *
 * Keys:     F6 = split view on/off       F7 = next camera mode
 *           Arrow keys = steer the second camera
 *           R / F = zoom (ORBIT), height (TOP), fly forward/back (FREE)
 * Menu:     Settings -> "Split Screen..." button (split view on/off and camera mode)
 */
(function SplitScreen() {
    "use strict";

    var TITLE = "Split Screen";
    try {
        ModAPI.meta.title(TITLE);
        ModAPI.meta.description("Splits the game view in two: your normal view on the left, a second camera on the right. Turn it on or off and pick the camera in Settings > Split Screen. F6 toggles it, F7 changes the camera.");
        ModAPI.meta.credits("Split Screen mod");
    } catch (e) {
        /* metadata is optional */
    }

    var ER = "net.minecraft.client.renderer.EntityRenderer";
    var GLSM = "net.lax1dude.eaglercraft.v1_8.opengl.GlStateManager";

    function methodKey(pkg, name) {
        try {
            var k = ModAPI.util.getMethodFromPackage(pkg, name);
            if (k && typeof ModAPI.hooks.methods[k] === "function") {
                return k;
            }
        } catch (e) {
            /* ignore */
        }
        return null;
    }

    // Methods this mod hooks or calls. The names come from the game itself, so the
    // mod keeps working when the injector renames a compiled method.
    var K = {
        renderWorld: methodKey(ER, "renderWorld"),
        renderWorldPass: methodKey(ER, "renderWorldPass"),
        setupCameraTransform: methodKey(ER, "setupCameraTransform"),
        renderHand: methodKey(ER, "renderHand"),
        renderWorldDirections: methodKey(ER, "renderWorldDirections"),
        viewport: methodKey(GLSM, "viewport"),
        matrixMode: methodKey(GLSM, "matrixMode"),
        loadIdentity: methodKey(GLSM, "loadIdentity"),
        rotate: methodKey(GLSM, "rotate"),
        translate: methodKey(GLSM, "translate"),
        colorMask: methodKey(GLSM, "colorMask"),
        clearColor: methodKey(GLSM, "clearColor"),
        clear: methodKey(GLSM, "clear")
    };

    var required = ["renderWorld", "renderWorldPass", "setupCameraTransform", "viewport", "matrixMode",
        "loadIdentity", "rotate", "translate", "colorMask", "clearColor", "clear"];

    for (var r = 0; r < required.length; r++) {
        if (!K[required[r]]) {
            console.error("[SplitScreen] Missing method: " + required[r] + ". The mod is disabled.", K);
            return;
        }
    }

    // ------------------------------------------------------------------ state

    var MODES = ["orbit", "rear", "top", "free"];
    var MODE_INFO = {
        orbit: "camera circles your character. Arrows rotate/tilt, R/F zoom.",
        rear: "looks behind you, like turning your head around.",
        top: "bird's-eye view above you. Arrows spin/tilt, R/F zoom.",
        free: "detached camera. Arrows look around, R/F fly."
    };

    var state = {
        enabled: true,
        mode: "orbit",
        orbitYaw: 160,     // degrees around the player, relative to the player's yaw
        orbitPitch: 14,    // degrees above the horizon
        orbitDist: 5,      // blocks
        topSpin: 0,        // degrees, rotation of the bird's-eye view
        topHeight: 10,     // blocks above the player's eye
        free: { x: 0, y: 0, z: 0, yaw: 0, pitch: 0, ready: false }
    };

    // Shared between the frame hooks. Only read while secondPass is true.
    var secondPass = false;
    var pending = false; // true while the second pass is suspended by an async load
    var cam = { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 };
    var pane = {
        x: 0, fullW: 0, fullH: 0, feetX: 0, feetY: 0, feetZ: 0,
        prevDisplayWidth: 0, prevThirdPerson: 0
    };

    var pressed = {};
    var lastFrameTime = 0;
    var warnedShaders = false;
    var brokenCount = 0;
    var resumedOnce = false;

    // ------------------------------------------------------------------ helpers

    function DEG(d) {
        return d * Math.PI / 180;
    }

    function clamp(v, lo, hi) {
        return v < lo ? lo : (v > hi ? hi : v);
    }

    function wrapDeg(d) {
        d = d % 360;
        if (d > 180) d -= 360;
        if (d <= -180) d += 360;
        return d;
    }

    function lerpAngle(a, b, t) {
        return a + wrapDeg(b - a) * t;
    }

    // True when EaglercraftX suspended the game thread to wait for an async task
    // (for example a picture that is still being decoded).
    function suspending() {
        try {
            return !!ModAPI.hooks._teavm.$rt_suspending();
        } catch (e) {
            return false;
        }
    }

    function notify(text) {
        console.log("[SplitScreen] " + text);
        try {
            ModAPI.displayToChat({ msg: "[Split Screen] " + text });
        } catch (e) {
            /* not in a world yet */
        }
    }

    function inWorld() {
        var mc = ModAPI.mcinstance;
        return !!(mc && mc.$theWorld && mc.$thePlayer && mc.$renderViewEntity);
    }

    function canControl() {
        var mc = ModAPI.mcinstance;
        return !!(state.enabled && mc && mc.$theWorld && mc.$thePlayer && mc.$currentScreen === null);
    }

    var rawGL = null;
    function getGL() {
        if (rawGL) return rawGL;
        try {
            var cv = document.getElementById("_eaglercraftX_canvas") || document.querySelector("canvas");
            if (!cv) return null;
            rawGL = cv.getContext("webgl2") || cv.getContext("webgl") || cv.getContext("experimental-webgl");
        } catch (e) {
            rawGL = null;
        }
        return rawGL;
    }

    // ------------------------------------------------------------------ hooks

    // GlStateManager.viewport: during the second pass the game is told that the
    // display is only as wide as the right pane, so every viewport call is moved
    // to the right half of the window.
    var origViewport = ModAPI.hooks.methods[K.viewport];
    ModAPI.hooks.methods[K.viewport] = function ($x, $y, $w, $h) {
        if (secondPass) {
            $x = $x + pane.x;
        }
        return origViewport.call(this, $x, $y, $w, $h);
    };

    // setupCameraTransform: let the game build its projection (FOV, pane aspect),
    // then replace the modelview matrix with the second camera.
    var origSetupCameraTransform = ModAPI.hooks.methods[K.setupCameraTransform];
    ModAPI.hooks.methods[K.setupCameraTransform] = function ($this, $partialTicks, $pass) {
        var result = origSetupCameraTransform.apply(this, arguments);
        if (secondPass && !suspending()) {
            applySecondCamera();
        }
        return result;
    };

    // The first-person hand would hang in front of the second camera. Skip it.
    if (K.renderHand) {
        var origRenderHand = ModAPI.hooks.methods[K.renderHand];
        ModAPI.hooks.methods[K.renderHand] = function () {
            if (secondPass) return;
            return origRenderHand.apply(this, arguments);
        };
    }
    if (K.renderWorldDirections) {
        var origRenderDirections = ModAPI.hooks.methods[K.renderWorldDirections];
        ModAPI.hooks.methods[K.renderWorldDirections] = function () {
            if (secondPass) return;
            return origRenderDirections.apply(this, arguments);
        };
    }

    // renderWorld: after the normal frame (world + hand) is done, draw the right pane.
    //
    // EaglercraftX loads pictures asynchronously. If such a load starts during the
    // second pass (for example, your skin is drawn for the first time), the game
    // thread suspends, and TeaVM later re-enters renderWorld from the top to resume
    // it. The wrapper below mirrors that: while "pending" is set, it re-issues the
    // nested render and only restores the GL state when the pass really finished.
    var origRenderWorld = ModAPI.hooks.methods[K.renderWorld];
    ModAPI.hooks.methods[K.renderWorld] = function ($this, $partialTicks, $finishTimeNano) {
        if (pending) {
            try {
                ModAPI.hooks.methods[K.renderWorldPass]($this, 0, $partialTicks, $finishTimeNano);
            } catch (err) {
                console.error("[SplitScreen] Second pane failed while resuming.", err);
                endSecondPass();
                return;
            }
            if (suspending()) return; // suspended again, wait for the next resume
            endSecondPass();
            if (!resumedOnce) {
                resumedOnce = true;
                console.log("[SplitScreen] Camera 2 resumed after an async game load.");
            }
            return;
        }

        var result = origRenderWorld.apply(this, arguments);
        if (suspending() || !state.enabled) {
            return result;
        }
        try {
            beginSecondPass($this, $partialTicks, $finishTimeNano);
        } catch (err) {
            brokenCount++;
            console.error("[SplitScreen] Second pane failed, skipping this frame.", err);
            if (brokenCount === 1) {
                notify("Camera 2 hit an error. See the console (F12).");
            }
        }
        return result;
    };

    // Build the modelview matrix for camera 2. The world is drawn in coordinates
    // relative to the player, so rotate first and then translate the world by
    // (playerFeet - cameraPosition):
    //     view = R_x(pitch) * R_y(yaw + 180) * (worldPoint - cameraPosition)
    function applySecondCamera() {
        var gm = ModAPI.hooks.methods;
        gm[K.matrixMode](5888); // GL_MODELVIEW
        gm[K.loadIdentity]();
        gm[K.rotate](cam.pitch, 1, 0, 0);
        gm[K.rotate](cam.yaw + 180, 0, 1, 0);
        gm[K.translate](pane.feetX - cam.x, pane.feetY - cam.y, pane.feetZ - cam.z);
    }

    // ------------------------------------------------------------------ camera 2

    // Unit vector of where a camera with this yaw/pitch looks.
    function lookVector(yaw, pitch) {
        var y = DEG(yaw);
        var p = DEG(pitch);
        return [-Math.sin(y) * Math.cos(p), -Math.sin(p), Math.cos(y) * Math.cos(p)];
    }

    function computeCamera(eyeX, eyeY, eyeZ, yaw, pitch) {
        if (state.mode === "rear") {
            // Look behind the player. Step 0.6 blocks out of the head so the camera
            // does not sit inside the player model.
            var ry = yaw + 180;
            var lv = lookVector(ry, pitch);
            cam.x = eyeX + lv[0] * 0.6;
            cam.y = eyeY + lv[1] * 0.6;
            cam.z = eyeZ + lv[2] * 0.6;
            cam.yaw = ry;
            cam.pitch = pitch;
        } else if (state.mode === "top") {
            cam.x = eyeX;
            cam.y = eyeY + state.topHeight;
            cam.z = eyeZ;
            cam.yaw = yaw + state.topSpin;
            cam.pitch = 90;
        } else if (state.mode === "free") {
            var f = state.free;
            if (!f.ready) {
                // Start just in front of the player's face (not inside the head).
                var flv = lookVector(yaw, pitch);
                f.x = eyeX + flv[0] * 0.6;
                f.y = eyeY + flv[1] * 0.6;
                f.z = eyeZ + flv[2] * 0.6;
                f.yaw = yaw;
                f.pitch = pitch;
                f.ready = true;
            }
            cam.x = f.x;
            cam.y = f.y;
            cam.z = f.z;
            cam.yaw = f.yaw;
            cam.pitch = f.pitch;
        } else {
            // ORBIT: camera on a sphere around the player's eye, looking at the eye.
            var a = DEG(yaw + state.orbitYaw);
            var p = DEG(state.orbitPitch);
            var d = state.orbitDist;
            cam.x = eyeX + Math.sin(a) * Math.cos(p) * d;
            cam.y = eyeY + Math.sin(p) * d;
            cam.z = eyeZ - Math.cos(a) * Math.cos(p) * d;
            cam.yaw = yaw + state.orbitYaw;
            cam.pitch = state.orbitPitch;
        }
    }

    // Set up state and start the second pass. If the pass suspends, everything
    // stays in place until TeaVM re-enters the renderWorld hook (see above).
    function beginSecondPass(er, partialTicks, finishTimeNano) {
        var mc = ModAPI.mcinstance;
        if (!inWorld() || mc.$skipRenderWorld) return;

        var gs = mc.$gameSettings;
        if (gs.$shaders) {
            if (!warnedShaders) {
                warnedShaders = true;
                notify("Camera 2 is paused while shaders are on.");
            }
            return;
        }

        var fullW = mc.$displayWidth | 0;
        var fullH = mc.$displayHeight | 0;
        if (fullW < 64 || fullH < 64) return;

        var gl = getGL();
        if (!gl) return;

        var p = mc.$thePlayer;
        var eyeHeight = (typeof p.$getEyeHeight === "function") ? p.$getEyeHeight() : 1.62;
        var feetX = p.$prevPosX + (p.$posX - p.$prevPosX) * partialTicks;
        var feetY = p.$prevPosY + (p.$posY - p.$prevPosY) * partialTicks;
        var feetZ = p.$prevPosZ + (p.$posZ - p.$prevPosZ) * partialTicks;
        var yaw = lerpAngle(p.$prevRotationYaw, p.$rotationYaw, partialTicks);
        var pitch = p.$prevRotationPitch + (p.$rotationPitch - p.$prevRotationPitch) * partialTicks;

        computeCamera(feetX, feetY + eyeHeight, feetZ, yaw, pitch);

        var splitX = Math.floor(fullW / 2);
        var paneW = fullW - splitX;
        if (paneW < 32) return;

        pane.x = splitX;
        pane.fullW = fullW;
        pane.fullH = fullH;
        pane.feetX = feetX;
        pane.feetY = feetY;
        pane.feetZ = feetZ;
        pane.prevDisplayWidth = mc.$displayWidth;
        pane.prevThirdPerson = gs.$thirdPersonView;

        secondPass = true;
        pending = true;
        mc.$displayWidth = paneW; // the game builds its projection for the half-width pane
        if (!gs.$thirdPersonView) {
            // Makes RenderGlobal draw your own character (it is hidden in first person).
            gs.$thirdPersonView = 1;
        }

        gl.enable(gl.SCISSOR_TEST);
        gl.scissor(splitX, 0, paneW, fullH);
        try {
            ModAPI.hooks.methods[K.renderWorldPass](er, 0, partialTicks, finishTimeNano);
        } catch (err) {
            pending = false;
            endSecondPass();
            throw err;
        }
        if (suspending()) {
            return; // resumed later through the pending branch of the hook
        }
        pending = false;
        endSecondPass();
    }

    function endSecondPass() {
        pending = false;
        secondPass = false;
        var mc = ModAPI.mcinstance;
        if (rawGL) rawGL.disable(rawGL.SCISSOR_TEST);
        if (mc) {
            mc.$displayWidth = pane.prevDisplayWidth;
            if (mc.$gameSettings) mc.$gameSettings.$thirdPersonView = pane.prevThirdPerson;
        }
        origViewport(0, 0, pane.fullW, pane.fullH); // back to the whole window for the HUD
        drawDivider(rawGL, pane.x, pane.fullW, pane.fullH);
    }

    // A thin dark bar between the two panes, drawn with a scissored clear.
    function drawDivider(gl, splitX, fullW, fullH) {
        if (!gl) return;
        var w = 4;
        var x = clamp(splitX - (w >> 1), 0, fullW - w);
        var gm = ModAPI.hooks.methods;
        gl.enable(gl.SCISSOR_TEST);
        gl.scissor(x, 0, w, fullH);
        gm[K.colorMask](true, true, true, true);
        gm[K.clearColor](0.06, 0.06, 0.06, 1.0);
        gm[K.clear](16384); // GL_COLOR_BUFFER_BIT
        gl.disable(gl.SCISSOR_TEST);
    }

    // ------------------------------------------------------------------ controls

    function updateControls(dt) {
        var k = pressed;
        if (state.mode === "orbit") {
            if (k.ArrowLeft) state.orbitYaw -= 110 * dt;
            if (k.ArrowRight) state.orbitYaw += 110 * dt;
            if (k.ArrowUp) state.orbitPitch = clamp(state.orbitPitch + 75 * dt, -80, 80);
            if (k.ArrowDown) state.orbitPitch = clamp(state.orbitPitch - 75 * dt, -80, 80);
            if (k.KeyR) state.orbitDist = clamp(state.orbitDist - 9 * dt, 2, 16);
            if (k.KeyF) state.orbitDist = clamp(state.orbitDist + 9 * dt, 2, 16);
            state.orbitYaw = wrapDeg(state.orbitYaw);
        } else if (state.mode === "top") {
            if (k.ArrowLeft) state.topSpin -= 110 * dt;
            if (k.ArrowRight) state.topSpin += 110 * dt;
            if (k.ArrowUp) state.topHeight = clamp(state.topHeight + 10 * dt, 4, 32);
            if (k.ArrowDown) state.topHeight = clamp(state.topHeight - 10 * dt, 4, 32);
            if (k.KeyR) state.topHeight = clamp(state.topHeight - 10 * dt, 4, 32);
            if (k.KeyF) state.topHeight = clamp(state.topHeight + 10 * dt, 4, 32);
            state.topSpin = wrapDeg(state.topSpin);
        } else if (state.mode === "free") {
            var f = state.free;
            if (!f.ready) return;
            if (k.ArrowLeft) f.yaw -= 110 * dt;
            if (k.ArrowRight) f.yaw += 110 * dt;
            if (k.ArrowUp) f.pitch = clamp(f.pitch - 80 * dt, -89, 89);
            if (k.ArrowDown) f.pitch = clamp(f.pitch + 80 * dt, -89, 89);
            f.yaw = wrapDeg(f.yaw);
            var cy = Math.cos(DEG(f.yaw));
            var sy = Math.sin(DEG(f.yaw));
            var cp = Math.cos(DEG(f.pitch));
            var sp = Math.sin(DEG(f.pitch));
            var speed = 14 * dt;
            var mx = -sy * cp * speed;
            var my = -sp * speed;
            var mz = cy * cp * speed;
            if (k.KeyR) {
                f.x += mx; f.y += my; f.z += mz;
            }
            if (k.KeyF) {
                f.x -= mx; f.y -= my; f.z -= mz;
            }
        }
    }

    function keyName(ev) {
        if (ev.code) return ev.code;
        switch (ev.keyCode) {
            case 37: return "ArrowLeft";
            case 38: return "ArrowUp";
            case 39: return "ArrowRight";
            case 40: return "ArrowDown";
            case 82: return "KeyR";
            case 70: return "KeyF";
            case 117: return "F6";
            case 118: return "F7";
            default: return "";
        }
    }

    var CONTROL_KEYS = { ArrowLeft: 1, ArrowRight: 1, ArrowUp: 1, ArrowDown: 1, KeyR: 1, KeyF: 1 };

    function onKeyDown(ev) {
        var key = keyName(ev);
        if (!key) return;
        if (key === "F6") {
            ev.preventDefault();
            if (!ev.repeat) setEnabled(!state.enabled);
            return;
        }
        if (key === "F7") {
            ev.preventDefault();
            if (!ev.repeat && inWorld()) setMode(MODES[(MODES.indexOf(state.mode) + 1) % MODES.length]);
            return;
        }
        if (CONTROL_KEYS[key]) {
            if (canControl()) {
                if (!ev.repeat) pressed[key] = true;
                ev.preventDefault();
            }
        }
    }

    function onKeyUp(ev) {
        var key = keyName(ev);
        if (key) delete pressed[key];
    }

    function clearKeys() {
        pressed = {};
    }

    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("blur", clearKeys);

    // Per-frame update of camera 2 controls.
    ModAPI.addEventListener("frame", function () {
        var now = (typeof performance !== "undefined" && performance.now) ? performance.now() : Date.now();
        var dt = lastFrameTime ? clamp((now - lastFrameTime) / 1000, 0, 0.1) : 0;
        lastFrameTime = now;
        if (!state.enabled || !inWorld()) {
            clearKeys();
            return;
        }
        if (ModAPI.mcinstance.$currentScreen !== null) {
            clearKeys();
            return;
        }
        updateControls(dt);
    });

    // ------------------------------------------------------------------ state changes

    function applyEnabled(on) {
        state.enabled = !!on;
        clearKeys();
        if (state.enabled && state.mode === "free") state.free.ready = false;
    }

    function applyMode(mode) {
        state.mode = mode;
        state.free.ready = false;
        clearKeys();
        state.enabled = true;
    }

    function setEnabled(on) {
        applyEnabled(on);
        notify(state.enabled ? ("ON - camera 2: " + state.mode.toUpperCase() + " - " + MODE_INFO[state.mode]) : "OFF");
    }

    function setMode(mode) {
        if (MODES.indexOf(mode) === -1) return;
        applyMode(mode);
        notify(mode.toUpperCase() + " - " + MODE_INFO[mode]);
    }

    // ------------------------------------------------------------------ settings menu

    // Button ids. 21331 and up are far above the ids that the game's Settings screen uses.
    var OPTIONS_BUTTON_ID = 21331;
    var DONE_BUTTON_ID = 200;
    var BTN_TOGGLE = 21332;
    var BTN_DONE = 21337;
    var BTN_MODE = { 21333: "orbit", 21334: "rear", 21335: "top", 21336: "free" };
    var BTN_MODE_ID = { orbit: 21333, rear: 21334, top: 21335, free: 21336 };
    var MODE_LABEL = { orbit: "Orbit", rear: "Rear", top: "Top", free: "Free" };

    var GUI = {
        optionsInitGui: methodKey("net.minecraft.client.gui.GuiOptions", "initGui"),
        optionsAction: methodKey("net.minecraft.client.gui.GuiOptions", "actionPerformed"),
        screenDraw: methodKey("net.minecraft.client.gui.GuiScreen", "drawScreen"),
        screenBg: methodKey("net.minecraft.client.gui.GuiScreen", "drawDefaultBackground")
    };

    // The game adds numbers to some field names (for example $width13), so the
    // mod looks up the real name instead of using a fixed one.
    function prop(obj, base) {
        try {
            var p = ModAPI.util.getNearestProperty(obj, base);
            if (p) return p;
        } catch (e) {
            /* ignore */
        }
        return base;
    }

    function getField(obj, base) {
        return obj[prop(obj, base)];
    }

    function setField(obj, base, value) {
        obj[prop(obj, base)] = value;
    }

    function jstr(text) {
        return ModAPI.util.str(String(text));
    }

    var guiRefs = null;
    var guiRefsFailed = false;

    // Game classes and constructors that the settings menu needs.
    function getGuiRefs() {
        if (guiRefs) return guiRefs;
        if (guiRefsFailed) return null;
        try {
            var screenRef = ModAPI.reflect.getClassById("net.minecraft.client.gui.GuiScreen");
            var buttonRef = ModAPI.reflect.getClassById("net.minecraft.client.gui.GuiButton");
            var buttonCtor = null;
            var ctors = buttonRef ? buttonRef.constructors : null;
            if (ctors) {
                for (var i = 0; i < ctors.length; i++) {
                    // arguments: (buttonId, x, y, width, height, text)
                    if (ctors[i].length === 6) {
                        buttonCtor = ctors[i];
                        break;
                    }
                }
            }
            if (!screenRef || !buttonRef || !buttonCtor) {
                throw new Error("GuiScreen, GuiButton or the GuiButton constructor was not found.");
            }
            guiRefs = {
                screenRef: screenRef,
                screenProto: screenRef.class.prototype,
                buttonCtor: buttonCtor,
                superInit: ModAPI.reflect.getSuper(screenRef, function (c) { return c.length === 1; })
            };
            return guiRefs;
        } catch (e) {
            guiRefsFailed = true;
            console.warn("[SplitScreen] The Split Screen menu is not available in this game build.", e);
            return null;
        }
    }

    function makeButton(id, x, y, w, h, text) {
        var g = getGuiRefs();
        if (!g) return null;
        return g.buttonCtor(id | 0, x | 0, y | 0, w | 0, h | 0, jstr(text));
    }

    function buttonsOf(list) {
        var out = [];
        if (!list) return out;
        var n = getField(list, "$size") | 0;
        for (var i = 0; i < n; i++) {
            var b = list.$get(i);
            if (b) out.push(b);
        }
        return out;
    }

    // Add the "Split Screen..." button to the game's Settings screen. The Done
    // button moves to the left half of that row, the new button takes the right half.
    function addSettingsButton(screen) {
        if (!getGuiRefs()) return;
        var list = screen.$buttonList;
        if (!list) return;
        var w = getField(screen, "$width") | 0;
        var h = getField(screen, "$height") | 0;
        var cx = (w / 2) | 0;
        var rowY = ((h / 6) | 0) + 168;

        var buttons = buttonsOf(list);
        var done = null;
        for (var i = 0; i < buttons.length; i++) {
            var id = getField(buttons[i], "$id");
            if (id === OPTIONS_BUTTON_ID) return; // already there
            if (id === DONE_BUTTON_ID) done = buttons[i];
        }
        if (done) {
            setField(done, "$xPosition", cx - 155);
            setField(done, "$width", 150);
            setField(done, "$yPosition", rowY);
        }
        var btn = makeButton(OPTIONS_BUTTON_ID, cx + 5, rowY, 150, 20, "Split Screen...");
        if (btn) list.$add(btn);
    }

    function modeLabel(mode) {
        return MODE_LABEL[mode] + (state.mode === mode ? " (current)" : "");
    }

    function describeMode(mode) {
        var s = MODE_INFO[mode] || "";
        return s.charAt(0).toUpperCase() + s.slice(1);
    }

    function drawCentered(screen, text, x, y, color) {
        var fr = getField(screen, "$fontRendererObj");
        if (fr && typeof screen.$drawCenteredString === "function") {
            screen.$drawCenteredString(fr, jstr(text), x | 0, y | 0, color);
        }
    }

    function rebuildMenu(screen) {
        var list = screen.$buttonList;
        if (list && typeof list.$clear === "function") list.$clear();
        screen.$initGui();
    }

    // The "Split Screen" menu: a small screen with the on/off button, the four
    // camera modes and a Done button that goes back to the Settings screen.
    var SettingsScreen = null;

    function getSettingsScreen() {
        if (SettingsScreen) return SettingsScreen;
        var g = getGuiRefs();
        if (!g) return null;

        function SplitScreenMenu(parent) {
            g.superInit(this);
            this.$splitScreenParent = parent || null;
        }
        ModAPI.reflect.prototypeStack(g.screenRef, SplitScreenMenu);

        SplitScreenMenu.prototype.$initGui = function () {
            var list = this.$buttonList;
            if (!list) return;
            var cx = ((getField(this, "$width") | 0) / 2) | 0;
            var cy = ((getField(this, "$height") | 0) / 2) | 0;

            list.$add(makeButton(BTN_TOGGLE, cx - 100, cy - 62, 200, 20, state.enabled ? "Split view: ON" : "Split view: OFF"));
            list.$add(makeButton(BTN_MODE_ID.orbit, cx - 155, cy - 24, 150, 20, modeLabel("orbit")));
            list.$add(makeButton(BTN_MODE_ID.rear, cx + 5, cy - 24, 150, 20, modeLabel("rear")));
            list.$add(makeButton(BTN_MODE_ID.top, cx - 155, cy, 150, 20, modeLabel("top")));
            list.$add(makeButton(BTN_MODE_ID.free, cx + 5, cy, 150, 20, modeLabel("free")));
            list.$add(makeButton(BTN_DONE, cx - 100, cy + 60, 200, 20, "Done"));
        };

        SplitScreenMenu.prototype.$drawScreen = function (mouseX, mouseY, partialTicks) {
            var cx = ((getField(this, "$width") | 0) / 2) | 0;
            var cy = ((getField(this, "$height") | 0) / 2) | 0;

            ModAPI.hooks.methods[GUI.screenBg](this);
            drawCentered(this, "Split Screen", cx, cy - 86, 0xFFFFFF);
            drawCentered(this, "Camera 2 mode", cx, cy - 38, 0xA0A0A0);
            drawCentered(this, describeMode(state.mode), cx, cy + 28, 0xA0A0A0);
            drawCentered(this, "F6 = split view on/off. F7 = next camera mode.", cx, cy + 40, 0xA0A0A0);
            ModAPI.hooks.methods[GUI.screenDraw](this, mouseX, mouseY, partialTicks);
        };

        SplitScreenMenu.prototype.$actionPerformed = function (button) {
            if (!button) return;
            var id = getField(button, "$id");
            if (id === BTN_TOGGLE) {
                applyEnabled(!state.enabled);
                rebuildMenu(this);
            } else if (BTN_MODE[id]) {
                applyMode(BTN_MODE[id]);
                rebuildMenu(this);
            } else if (id === BTN_DONE) {
                ModAPI.mcinstance.$displayGuiScreen(this.$splitScreenParent);
            }
        };

        // Esc goes back to the Settings screen, like Done.
        SplitScreenMenu.prototype.$keyTyped = function (ch, keyCode) {
            if (keyCode === 1) {
                ModAPI.mcinstance.$displayGuiScreen(this.$splitScreenParent);
                return;
            }
            g.screenProto.$keyTyped.call(this, ch, keyCode);
        };

        SettingsScreen = SplitScreenMenu;
        return SettingsScreen;
    }

    function openSplitScreenSettings(parent) {
        try {
            var Menu = getSettingsScreen();
            if (!Menu) return;
            ModAPI.mcinstance.$displayGuiScreen(new Menu(parent));
        } catch (e) {
            console.error("[SplitScreen] Could not open the Split Screen menu.", e);
        }
    }

    if (GUI.optionsInitGui && GUI.optionsAction && GUI.screenDraw && GUI.screenBg) {
        var origOptionsInitGui = ModAPI.hooks.methods[GUI.optionsInitGui];
        ModAPI.hooks.methods[GUI.optionsInitGui] = function ($this) {
            var result = origOptionsInitGui.apply(this, arguments);
            try {
                addSettingsButton($this);
            } catch (e) {
                console.error("[SplitScreen] Could not add the settings button.", e);
            }
            return result;
        };

        var origOptionsAction = ModAPI.hooks.methods[GUI.optionsAction];
        ModAPI.hooks.methods[GUI.optionsAction] = function ($this, $button) {
            if ($button && getField($button, "$id") === OPTIONS_BUTTON_ID) {
                openSplitScreenSettings($this);
                return;
            }
            return origOptionsAction.apply(this, arguments);
        };
    } else {
        console.warn("[SplitScreen] The Split Screen button is not available in this game build.");
    }

    console.log("[SplitScreen] Loaded. Open Settings > Split Screen to change the split view and camera 2. F6 toggles the split view, F7 changes the camera mode.");
})();
